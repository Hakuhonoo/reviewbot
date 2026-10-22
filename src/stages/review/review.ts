import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { AiProvider, ReviewStage } from "../../config/schema.js";
import { DEFAULT_TOOL_BATCH_MEMORY_MB, type AiProviderModule } from "../../ai/provider.js";
import { providerModule } from "../../ai/registry.js";
import { apiReviewBatch } from "./api-review.js";
import { readTreeFile, treeEntryExists } from "./tree-file.js";
import { paths } from "../../env.js";
import { pathHash } from "../../core/retry.js";
import { MIN_SAMPLES, PeakSampler, memoryKey, reviewMemory } from "../../core/review-memory.js";
import { reviewSlots } from "../../core/review-slots.js";
import { runOk } from "../../core/run.js";
import type { ReviewProgress } from "../../core/runs.js";
import type { StageContext, StageOutcome } from "../types.js";
import {
  combineBatchResults,
  countLines,
  isReviewed,
  lockfileRegistryIssues,
  parseNumstat,
  planBatches,
  skipMatchers,
  withLockfileFindings,
  type Batch,
  type BatchResult,
} from "./plan.js";
import { gradeVerdict, redactVerdict, severityRank } from "./verdict.js";

/**
 * An AI provider (src/ai/providers/) reviews the change in batches of about `batchLines` diff
 * lines, in parallel as far as the review memory budget allows (src/core/review-slots.ts). Each
 * batch's diff is prepared as a file. A batch counts only when the provider proved that
 * all of it reached the model: an HTTP API model returns every checkpoint placed through the diff
 * (api-review.ts); a provider with its own tools proves it its own way (see its folder). Otherwise the review is "not_reviewed" and nothing merges. The model never gets the
 * GitHub token: ReviewBot posts the comments and decides about the merge.
 */

/** The change could not be prepared (git failure); reported as an error, not as a review. */
export class ReviewUnavailable extends Error {}

type PreparedBatch = Batch & { patch: string; lines: number };
type PreparedChange = { dir: string; batches: PreparedBatch[]; skipped: string[]; files: number };

async function prepareChange(ctx: StageContext, stage: ReviewStage): Promise<PreparedChange> {
  const dir = path.join(paths(ctx.env).reviews, `${ctx.job.number}-${ctx.job.sha.slice(0, 12)}-${stage.id}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  // HEAD is the test merge; against the base commit it was merged onto, this is exactly what lands.
  const range = `${ctx.job.baseSha}..HEAD`;
  const out = (name: string) => path.join(dir, name);
  const skip = skipMatchers(stage.skip);
  try {
    // git writes the files itself: a large diff is never cut by an output buffer.
    await runOk("git", ["diff", "--no-renames", "--name-status", `--output=${out("files.txt")}`, range], { cwd: ctx.tree });
    // -z: raw paths; without it git quotes unusual names and they match nothing below.
    await runOk("git", ["diff", "--no-renames", "--numstat", "-z", `--output=${out("numstat.txt")}`, range], { cwd: ctx.tree });
    const changed = parseNumstat(readFileSync(out("numstat.txt"), "utf8"));
    if (!changed.length) throw new ReviewUnavailable(`git diff ${range} is empty`);
    const batches: PreparedBatch[] = [];
    for (const batch of planBatches(changed, skip, stage.batchLines)) {
      const patch = out(`batch-${batch.index}.patch`);
      // Literal pathspecs: a file name is never read as a glob.
      const scope = ["--literal-pathspecs", "diff", "--no-renames"];
      await runOk("git", [...scope, `--output=${patch}`, range, "--", ...batch.files], { cwd: ctx.tree });
      // Every planned file must be in its batch's diff: a file that fell out would never be reviewed.
      const listed = out(`batch-${batch.index}.files`);
      await runOk("git", [...scope, "--name-only", "-z", `--output=${listed}`, range, "--", ...batch.files], { cwd: ctx.tree });
      const found = new Set(readFileSync(listed, "utf8").split("\0").filter(Boolean));
      const missing = batch.files.filter((f) => !found.has(f));
      if (missing.length) throw new ReviewUnavailable(`batch ${batch.index} is missing ${missing.length} changed file(s): ${missing.slice(0, 3).join(", ")}`);
      const lines = countLines(readFileSync(patch, "utf8"));
      if (lines === 0) throw new ReviewUnavailable(`batch ${batch.index} came out empty`);
      batches.push({ ...batch, patch, lines });
    }
    const skipped = changed.filter((f) => !isReviewed(f, skip)).map((f) => f.path);
    return { dir, batches, skipped, files: changed.length };
  } catch (error) {
    if (error instanceof ReviewUnavailable) throw error;
    throw new ReviewUnavailable(`could not read the change: ${(error as Error).message.slice(0, 300)}`);
  }
}

/** The provider of a review stage: its own, or the default one. */
export function stageProvider(ctx: Pick<StageContext, "settings">, stage: ReviewStage): AiProvider {
  const id = stage.provider || ctx.settings.defaultAiProvider;
  const provider = ctx.settings.aiProviders.find((p) => p.id === id);
  if (!provider) throw new ReviewUnavailable(`AI provider "${id}" does not exist`);
  return provider;
}

export async function runReviewStage(ctx: StageContext, stage: ReviewStage): Promise<StageOutcome> {
  let provider: AiProvider;
  try {
    provider = stageProvider(ctx, stage);
  } catch (error) {
    return { state: "error", description: `Review could not run: ${(error as Error).message}` };
  }
  const module: AiProviderModule | undefined = providerModule(provider.kind);
  if (!module) return { state: "error", description: `Review could not run: ${provider.name} is of kind "${provider.kind}", which is not installed (src/ai/providers/)` };
  const key = ctx.aiKey(provider.id);
  if (module.needsKey && !key) return { state: "error", description: `Review could not run: no API key for ${provider.name} (Settings → AI review)` };
  await ctx.progress("Preparing the review batches");
  let change: PreparedChange;
  try {
    change = await prepareChange(ctx, stage);
  } catch (error) {
    if (error instanceof ReviewUnavailable) return { state: "error", description: `Review could not run: ${error.message}` };
    throw error;
  }
  // Incremental retries: first only the batches that failed last time, then the rest (see src/core/retry.ts).
  const onlyFiles = ctx.focus?.files;
  const earlier = new Map((ctx.focus?.earlier ?? []).map((r) => [r.batch.index, r]));
  /** A result of the first part, for a batch planned exactly the same way again. */
  const reused = (b: Batch) => {
    const r = earlier.get(b.index);
    return r && r.batch.files.length === b.files.length && r.batch.files.every((f, i) => f === b.files[i]) ? r : undefined;
  };
  const todo = onlyFiles ? change.batches.filter((b) => b.files.some((f) => onlyFiles.has(pathHash(f)))) : change.batches.filter((b) => !reused(b));
  try {
    if (onlyFiles && !todo.length) {
      ctx.log("none of the batches that failed last time is in this change; the whole review runs with the rest\n");
      return { state: "success", description: "No earlier failing batch in this change", batches: [] };
    }
    const tools = module.tools ? await module.tools() : null;
    tools?.prepare?.(ctx, change.dir);
    const part = onlyFiles ? `, first the ${todo.length} that failed last time` : todo.length < change.batches.length ? `, ${change.batches.length - todo.length} already reviewed in this run` : "";
    ctx.log(`review by ${provider.name} (${stage.model || provider.model}): ${change.files} changed files, ${change.batches.length} batches${part}, ${change.skipped.length} skipped\n`);
    const progress: ReviewProgress = {
      batches: change.batches.length,
      // Batches reviewed in the first part of the run count as done; the rest of a first part waits for later.
      batchesDone: onlyFiles ? 0 : change.batches.length - todo.length,
      reviewing: [],
      lines: change.batches.reduce((sum, b) => sum + b.lines, 0),
      linesRead: change.batches.reduce((sum, b) => sum + (reused(b)?.fullyRead && !onlyFiles ? b.lines : 0), 0),
      files: change.files,
      skippedFiles: change.skipped.length,
      ...(onlyFiles ? { retry: { batches: todo.length, lines: todo.reduce((sum, b) => sum + b.lines, 0) } } : {}),
      ...(!onlyFiles && todo.length < change.batches.length ? { earlier: change.batches.length - todo.length } : {}),
    };
    ctx.detail({ review: progress });
    /** The batches this part reviews: all, or the first part's. */
    const goal = onlyFiles ? todo.length : change.batches.length;
    const model = stage.model || provider.model;
    // Every batch counts against maxParallelBatches. A tool provider's batch runs a process here, so it
    // also counts against the review memory budget with what such batches were measured to take; an
    // API batch runs on the provider's machines and takes none of it.
    const memKey = memoryKey(provider.kind, model);
    const estimate = tools ? reviewMemory.estimate(memKey, module.batchMemoryMb ?? DEFAULT_TOOL_BATCH_MEMORY_MB) : null;
    const memoryMb = estimate?.mb ?? 0;
    if (estimate) ctx.log(`about ${estimate.mb} MB per batch (${estimate.learned ? `learned from ${estimate.measured} measured batches` : `the provider's estimate${estimate.measured ? `, ${estimate.measured} of ${MIN_SAMPLES} batches measured` : ""}`})\n`);
    const runKey = `${ctx.job.repo}#${ctx.job.number}`;
    const reviewingText = () =>
      progress.reviewing.length
        ? `${provider.name} is reviewing batch${progress.reviewing.length > 1 ? "es" : ""} ${progress.reviewing.join(", ")} of ${change.batches.length}`
        : `${provider.name}: waiting for a free batch slot (${progress.batchesDone}/${goal} ${onlyFiles ? "batches that failed last time" : "batches"} done)`;
    /**
     * One batch: it waits for its turn among all batches (src/core/review-slots.ts), then
     * the provider reviews it. Batches run in parallel, so each one's log is kept and written in one
     * piece when it is done; a review of one batch only writes straight to the log.
     */
    const reviewOne = async (batch: PreparedBatch): Promise<BatchResult | null> => {
      const lines: string[] = [];
      const log = todo.length === 1 ? ctx.log : (text: string) => void lines.push(text);
      const waitedFrom = Date.now();
      let release: () => void;
      try {
        release = await reviewSlots.acquire(runKey, { memoryMb, budgetMb: ctx.settings.reviewMemoryBudgetMb, maxBatches: ctx.settings.maxParallelBatches }, ctx.signal);
      } catch {
        return null; // cancelled while waiting
      }
      const sampler = tools ? new PeakSampler() : null;
      try {
        const waited = Math.round((Date.now() - waitedFrom) / 1000);
        if (waited >= 5) log(`batch ${batch.index}: waited ${waited}s for a free batch slot\n`);
        progress.reviewing = [...progress.reviewing, batch.index].sort((a, b) => a - b);
        ctx.detail({ review: progress });
        await ctx.progress(reviewingText());
        const batchCtx: StageContext = { ...ctx, log };
        const result = tools
          ? await tools.reviewBatch({ ctx: batchCtx, stage, provider, key, model, changeDir: change.dir, batches: change.batches.length, batch, watchProcess: (pid) => sampler?.watch(pid) })
          : await apiReviewBatch(batchCtx, { provider, key, model, instructions: stage.instructions, timeoutMinutes: stage.timeoutMinutes, batch, batches: change.batches.length });
        // Findings below the minimum severity neither block nor get posted; the run log keeps them.
        const below = result.review.verdict === "not_reviewed" ? [] : result.review.comments.filter((c) => severityRank(c.severity) < severityRank(ctx.settings.minSeverity));
        if (below.length) log(`batch ${batch.index}: ${below.length} finding(s) below severity ${ctx.settings.minSeverity}, not posted:\n`);
        for (const c of below) log(`- [${c.severity}] ${ctx.redact(c.path)}:${c.line} ${ctx.redact(c.body)}\n`);
        if (result.fullyRead) progress.linesRead += batch.lines;
        return { ...result, review: gradeVerdict(result.review, ctx.settings.minSeverity) };
      } finally {
        release();
        const peak = sampler?.stop() ?? null;
        // A cancelled batch was cut short: its peak says nothing about a whole one.
        if (peak !== null && !ctx.signal.aborted) {
          reviewMemory.record(memKey, peak);
          log(`batch ${batch.index}: peak memory ${Math.round(peak)} MB\n`);
        }
        if (lines.length) ctx.log(lines.join(""));
        progress.reviewing = progress.reviewing.filter((i) => i !== batch.index);
        progress.batchesDone += 1;
        ctx.detail({ review: progress });
        if (!ctx.signal.aborted && progress.batchesDone < goal) await ctx.progress(reviewingText());
      }
    };
    await ctx.progress(reviewingText());
    const settled = await Promise.allSettled(todo.map(reviewOne));
    if (ctx.signal.aborted) return { state: "failure", description: "Cancelled" };
    // A batch that threw is a ReviewBot error: it fails the stage as it did when batches ran one by one.
    const thrown = settled.find((s) => s.status === "rejected");
    if (thrown) throw thrown.reason;
    // In batch order, whichever finished first.
    const results = settled.flatMap((s) => (s.status === "fulfilled" && s.value ? [s.value] : [])).sort((a, b) => a.batch.index - b.batch.index);
    // The whole review covers every planned batch: reviewed now or, unchanged, in the first part.
    const all = onlyFiles
      ? results
      : change.batches.map(
          (b) =>
            reused(b) ??
            results.find((r) => r.batch.index === b.index) ?? { batch: b, fullyRead: false, review: { verdict: "not_reviewed" as const, blockingIssues: 0, summary: `Batch ${b.index}: not reviewed.`, comments: [] } }
        );
    let review = combineBatchResults(all, onlyFiles ? [] : change.skipped);
    // The lockfile check belongs to the whole review, not to the batches retried first.
    if (!onlyFiles && stage.lockfileCheck && change.skipped.includes("package-lock.json")) {
      // Read like any file of the untrusted tree (no links, bounded); one that cannot be read that way fails closed.
      const lockText = readTreeFile(ctx.tree, "package-lock.json", 64 * 1024 * 1024);
      review = withLockfileFindings(
        review,
        lockText === null && treeEntryExists(ctx.tree, "package-lock.json") ? ["package-lock.json is not a regular file of the repository"] : lockfileRegistryIssues(lockText)
      );
    }
    review = redactVerdict(review, ctx.redact);
    ctx.log(`\nverdict: ${review.verdict}, ${review.blockingIssues} blocking, ${review.comments.length} comments\n\n${review.summary}\n`);
    for (const c of review.comments) ctx.log(`- [${c.severity}] ${c.path}:${c.line} ${c.body}\n`);
    Object.assign(progress, { verdict: review.verdict, blocking: review.blockingIssues, comments: review.comments.length });
    ctx.detail({ review: progress });
    if (review.verdict === "not_reviewed") {
      const unread = review.summary.split("\n").find((l) => l.startsWith("Not fully reviewed")) ?? review.summary;
      return { state: "error", description: `Review incomplete: ${unread}`, review, batches: all };
    }
    const approved = review.verdict === "approve" && review.blockingIssues === 0;
    const count = `${all.length} batch${all.length === 1 ? "" : "es"}`;
    // The findings go into the run report, which ReviewBot posts once every stage is done.
    return approved
      ? { state: "success", description: onlyFiles ? `Earlier failing batches pass (${count})` : `Approved (${count})`, review, batches: all }
      : { state: "failure", description: `Changes requested · ${review.blockingIssues} finding${review.blockingIssues === 1 ? "" : "s"}`, review, batches: all };
  } finally {
    rmSync(change.dir, { recursive: true, force: true });
  }
}
