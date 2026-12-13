import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { stageProviderIds, type AiProvider, type ReviewStage } from "../../config/schema.js";
import { DEFAULT_TOOL_BATCH_MEMORY_MB, type AiProviderModule, type ToolReviewer } from "../../ai/provider.js";
import { providerCooldowns } from "../../core/provider-cooldowns.js";
import { providerModule } from "../../ai/registry.js";
import { apiReviewBatch, guidance } from "./api-review.js";
import { paths } from "../../env.js";
import { readCommitFile, repoDir } from "../../core/git.js";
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
  unknownBinaries,
  withLockfileFindings,
  withUnknownBinaries,
  type Batch,
  type BatchResult,
} from "./plan.js";
import { gradeVerdict, redactVerdict } from "./verdict.js";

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
/** `unknownBinary`: changed files git treats as binary that nothing reads (unknownBinaries). */
type PreparedChange = { dir: string; batches: PreparedBatch[]; skipped: string[]; unknownBinary: string[]; files: number };

/**
 * The change is read from the bot's own clone (root's), by the two commit ids, never through the
 * pull request's tree: that tree is the runner's, and its code can replace the tree's `.git` (another
 * HEAD, a diff command in its config) to run code as the bot or to show the review another change.
 * The clone's config and attributes are the bot's; no external diff or textconv ever runs.
 */
async function prepareChange(ctx: StageContext, stage: ReviewStage): Promise<PreparedChange> {
  const dir = path.join(paths(ctx.env).reviews, `${ctx.job.number}-${ctx.job.sha.slice(0, 12)}-${stage.id}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const clone = repoDir(ctx.env, ctx.job.repo);
  // The test merge against the base commit it was merged onto: exactly what lands.
  const range = [ctx.job.baseSha, ctx.job.mergeSha];
  const shown = `${ctx.job.baseSha.slice(0, 12)}..${ctx.job.mergeSha.slice(0, 12)}`;
  const git = (args: string[]) => runOk("git", ["-c", "core.fsmonitor=false", ...args], { cwd: clone });
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const out = (name: string) => path.join(dir, name);
  const skip = skipMatchers(stage.skip);
  try {
    // git writes the files itself: a large diff is never cut by an output buffer.
    await git([...diff, "--name-status", `--output=${out("files.txt")}`, ...range]);
    // -z: raw paths; without it git quotes unusual names and they match nothing below.
    await git([...diff, "--numstat", "-z", `--output=${out("numstat.txt")}`, ...range]);
    const changed = parseNumstat(readFileSync(out("numstat.txt"), "utf8"));
    if (!changed.length) throw new ReviewUnavailable(`git diff ${shown} is empty`);
    const batches: PreparedBatch[] = [];
    for (const batch of planBatches(changed, skip, stage.batchLines)) {
      const patch = out(`batch-${batch.index}.patch`);
      // Literal pathspecs: a file name is never read as a glob.
      await git(["--literal-pathspecs", ...diff, `--output=${patch}`, ...range, "--", ...batch.files]);
      // Every planned file must be in its batch's diff: a file that fell out would never be reviewed.
      const listed = out(`batch-${batch.index}.files`);
      await git(["--literal-pathspecs", ...diff, "--name-only", "-z", `--output=${listed}`, ...range, "--", ...batch.files]);
      const found = new Set(readFileSync(listed, "utf8").split("\0").filter(Boolean));
      const missing = batch.files.filter((f) => !found.has(f));
      if (missing.length) throw new ReviewUnavailable(`batch ${batch.index} is missing ${missing.length} changed file(s): ${missing.slice(0, 3).join(", ")}`);
      const lines = countLines(readFileSync(patch, "utf8"));
      if (lines === 0) throw new ReviewUnavailable(`batch ${batch.index} came out empty`);
      batches.push({ ...batch, patch, lines });
    }
    const skipped = changed.filter((f) => !isReviewed(f, skip)).map((f) => f.path);
    return { dir, batches, skipped, unknownBinary: unknownBinaries(changed, skip), files: changed.length };
  } catch (error) {
    if (error instanceof ReviewUnavailable) throw error;
    throw new ReviewUnavailable(`could not read the change: ${(error as Error).message.slice(0, 300)}`);
  }
}

const LOCKFILE_LIMIT = 64 * 1024 * 1024;

/** The lockfile check on package-lock.json as the test merge commit has it. */
async function lockfileIssues(ctx: StageContext): Promise<string[]> {
  const file = await readCommitFile(repoDir(ctx.env, ctx.job.repo), ctx.job.mergeSha, "package-lock.json", LOCKFILE_LIMIT).catch((error: Error) => ({ kind: "error" as const, message: error.message }));
  if (file.kind === "file") return lockfileRegistryIssues(file.text);
  if (file.kind === "missing") return lockfileRegistryIssues(null);
  if (file.kind === "other") return ["package-lock.json is not a regular file of the repository"];
  if (file.kind === "too-large") return [`package-lock.json is larger than ${LOCKFILE_LIMIT / 1024 / 1024} MB`];
  return [`package-lock.json could not be read: ${file.message.slice(0, 200)}`];
}

/** A provider a review stage can try, with what it needs to review. */
type Candidate = { provider: AiProvider; module: AiProviderModule; key?: string; model: string; tools: ToolReviewer | null; memKey: string; memoryMb: number };

/**
 * The providers a review stage tries, first to last: the one it names (alone), else the review order
 * (stageProviderIds). One that does not exist, is not installed or has no key it needs is left out
 * with a line in the log; with none left the review cannot run.
 */
export function stageProviders(ctx: Pick<StageContext, "settings" | "aiKey">, stage: ReviewStage): { usable: { provider: AiProvider; module: AiProviderModule; key?: string }[]; problems: string[] } {
  const usable: { provider: AiProvider; module: AiProviderModule; key?: string }[] = [];
  const problems: string[] = [];
  const ids = stageProviderIds(ctx.settings, stage);
  if (!ids.length) problems.push("the review order names no AI provider (Settings → AI review)");
  for (const id of ids) {
    const provider = ctx.settings.aiProviders.find((p) => p.id === id);
    if (!provider) {
      problems.push(`AI provider "${id}" does not exist`);
      continue;
    }
    const module = providerModule(provider.kind);
    if (!module) {
      problems.push(`${provider.name} is of kind "${provider.kind}", which is not installed (src/ai/providers/)`);
      continue;
    }
    const key = ctx.aiKey(provider.id);
    if (module.needsKey && !key) {
      problems.push(`no API key for ${provider.name} (Settings → AI review)`);
      continue;
    }
    usable.push({ provider, module, key });
  }
  return { usable, problems };
}

export async function runReviewStage(ctx: StageContext, stage: ReviewStage): Promise<StageOutcome> {
  const { usable, problems } = stageProviders(ctx, stage);
  if (!usable.length) return { state: "error", description: `Review could not run: ${problems[0] ?? "no AI provider"}` };
  for (const problem of problems) ctx.log(`left out of the review order: ${problem}\n`);
  await ctx.progress("Preparing the review batches");
  let change: PreparedChange;
  try {
    change = await prepareChange(ctx, stage);
  } catch (error) {
    if (error instanceof ReviewUnavailable) return { state: "error", description: `Review could not run: ${error.message}` };
    throw error;
  }
  // Incremental retries (src/core/retry.ts): the batches with a file that failed last time first. When
  // they all pass, the others follow at once in this same stage run: the review needs nothing from the
  // other stages of the retry, so it never waits for them. When one still fails, the others are not reviewed.
  const retried = ctx.focus?.files;
  const first = retried ? change.batches.filter((b) => b.files.some((f) => retried.has(pathHash(f)))) : [];
  const others = change.batches.filter((b) => !first.includes(b));
  try {
    if (retried && !first.length) ctx.log("none of the batches that failed last time is in this change; the whole review runs\n");
    // Each candidate's tools are loaded and prepared once per review; a tool provider's batch also counts
    // against the review memory budget with what its batches were measured to take (an API batch takes none).
    const candidates: Candidate[] = [];
    const prepared = new Set<ToolReviewer>();
    for (const { provider, module, key } of usable) {
      const tools = module.tools ? await module.tools() : null;
      if (tools && !prepared.has(tools)) {
        tools.prepare?.(ctx, change.dir);
        prepared.add(tools);
      }
      // A stage's own model applies when the stage reviews with one provider (named, or a review order
      // of one, as with the default provider before): with several, model names differ between them.
      const model = usable.length === 1 && stageProviderIds(ctx.settings, stage).length === 1 ? stage.model || provider.model : provider.model;
      const memKey = memoryKey(provider.kind, model);
      const estimate = tools ? reviewMemory.estimate(memKey, module.batchMemoryMb ?? DEFAULT_TOOL_BATCH_MEMORY_MB) : null;
      if (estimate) ctx.log(`${provider.name}: about ${estimate.mb} MB per batch (${estimate.learned ? `learned from ${estimate.measured} measured batches` : `the provider's estimate${estimate.measured ? `, ${estimate.measured} of ${MIN_SAMPLES} batches measured` : ""}`})\n`);
      candidates.push({ provider, module, key, model, tools, memKey, memoryMb: estimate?.mb ?? 0 });
    }
    // An API model cannot open the repository's guidance files itself: read once, from the commit.
    const notes = candidates.some((c) => !c.tools) ? await guidance(repoDir(ctx.env, ctx.job.repo), ctx.job.mergeSha) : "";
    if (stage.model && candidates.length > 1) ctx.log(`the stage's model ${stage.model} is not used: each provider of the review order reviews with its own model (name one provider in the stage to use it)\n`);
    const names = candidates.map((c) => c.provider.name).join(" → ");
    const part = first.length ? `, first the ${first.length} that failed last time` : "";
    ctx.log(`review by ${candidates.length > 1 ? `the review order ${names}` : `${names} (${candidates[0].model})`}: ${change.files} changed files, ${change.batches.length} batches${part}, ${change.skipped.length} skipped\n`);
    const progress: ReviewProgress = {
      batches: change.batches.length,
      batchesDone: 0,
      reviewing: [],
      lines: change.batches.reduce((sum, b) => sum + b.lines, 0),
      linesRead: 0,
      files: change.files,
      skippedFiles: change.skipped.length,
      // While the batches that failed last time are reviewed, the UI counts against them alone.
      ...(first.length ? { retry: { batches: first.length, lines: first.reduce((sum, b) => sum + b.lines, 0) } } : {}),
    };
    ctx.detail({ review: progress });
    /** The batches the review is at now: those that failed last time, then all of them. */
    let goal = first.length || change.batches.length;
    const runKey = `${ctx.job.repo}#${ctx.job.number}`;
    const reviewingText = () =>
      progress.reviewing.length
        ? `${names} ${candidates.length > 1 ? "are" : "is"} reviewing batch${progress.reviewing.length > 1 ? "es" : ""} ${progress.reviewing.join(", ")} of ${change.batches.length}`
        : `${names}: waiting for a free batch slot (${progress.batchesDone}/${goal} ${progress.retry ? "batches that failed last time" : "batches"} done)`;

    /**
     * One provider reviews one batch: it waits for its turn among all batches (src/core/review-slots.ts),
     * then reviews. Null: cancelled while waiting. "cooling": while it waited, the provider hit a limit
     * on another batch, and another provider is left to ask.
     */
    const reviewWith = async (c: Candidate, batch: PreparedBatch, log: (text: string) => void, canHandOver: boolean): Promise<BatchResult | "cooling" | null> => {
      const waitedFrom = Date.now();
      let release: () => void;
      try {
        release = await reviewSlots.acquire(runKey, { memoryMb: c.memoryMb, budgetMb: ctx.settings.reviewMemoryBudgetMb, maxBatches: ctx.settings.maxParallelBatches }, ctx.signal);
      } catch {
        return null;
      }
      if (canHandOver && providerCooldowns.get(c.provider.id)) {
        release();
        return "cooling";
      }
      let sampler: PeakSampler | null = null;
      // From here on the slot is always given back, even when reporting the progress throws.
      try {
        sampler = c.tools ? new PeakSampler() : null;
        // Listed as being reviewed only while it holds a slot.
        progress.reviewing = [...progress.reviewing, batch.index].sort((a, b) => a - b);
        ctx.detail({ review: progress });
        await ctx.progress(reviewingText());
        const waited = Math.round((Date.now() - waitedFrom) / 1000);
        if (waited >= 5) log(`batch ${batch.index}: waited ${waited}s for a free batch slot\n`);
        // Whatever a provider logs (the model's own text included) is redacted: a prompt injection can ask for secrets.
        const batchCtx: StageContext = { ...ctx, log: (text: string) => log(ctx.redact(text)) };
        const result = c.tools
          ? await c.tools.reviewBatch({ ctx: batchCtx, stage, provider: c.provider, key: c.key, model: c.model, changeDir: change.dir, batches: change.batches.length, batch, watchProcess: (pid) => sampler?.watch(pid) })
          : await apiReviewBatch(batchCtx, { provider: c.provider, key: c.key, model: c.model, instructions: stage.instructions, guidance: notes, timeoutMinutes: stage.timeoutMinutes, batch, batches: change.batches.length, canHandOver });
        // Marked before the slot is free: a batch waiting for the slot must already see the cooldown.
        if (result.unavailable && !ctx.signal.aborted) {
          const cooldown = providerCooldowns.mark(c.provider.id, result.unavailable.reason, result.unavailable.retryAfterMs);
          log(`batch ${batch.index}: ${c.provider.name} is skipped until ${new Date(cooldown.until).toISOString().slice(11, 16)} UTC\n`);
        }
        return result;
      } finally {
        release();
        const peak = sampler?.stop() ?? null;
        progress.reviewing = progress.reviewing.filter((i) => i !== batch.index);
        ctx.detail({ review: progress });
        // A cancelled batch was cut short: its peak says nothing about a whole one.
        if (peak !== null && !ctx.signal.aborted) {
          reviewMemory.record(c.memKey, peak);
          log(`batch ${batch.index}: peak memory ${Math.round(peak)} MB (${c.provider.name})\n`);
        }
      }
    };

    /**
     * One batch, through the review order: a provider that could not review it (a limit, an error, no
     * proof it read every line) hands it to the next one. A provider that requested changes never
     * does: findings are a result, and asking on until one approves would weaken the merge gate.
     * Providers cooling down after a limit are skipped while another one is left to ask.
     */
    const reviewOne = async (batch: PreparedBatch): Promise<BatchResult | null> => {
      const lines: string[] = [];
      const log = change.batches.length === 1 ? ctx.log : (text: string) => void lines.push(text);
      try {
        const handedOver: { provider: string; reason: string }[] = [];
        let last: BatchResult | null = null;
        for (let i = 0; i < candidates.length; i++) {
          if (ctx.signal.aborted) return null;
          const c = candidates[i];
          const isLast = i === candidates.length - 1;
          // The last provider is asked even while cooling down: no one is left to hand the batch to.
          const result = isLast || !providerCooldowns.get(c.provider.id) ? await reviewWith(c, batch, log, !isLast) : "cooling";
          if (!result) return null;
          if (result === "cooling") {
            const until = new Date(providerCooldowns.get(c.provider.id)?.until ?? Date.now()).toISOString().slice(11, 16);
            log(`batch ${batch.index}: ${c.provider.name} is limited until ${until} UTC; asking ${candidates[i + 1].provider.name}\n`);
            handedOver.push({ provider: c.provider.id, reason: `limited until ${until} UTC` });
            continue;
          }
          last = { ...result, provider: c.provider.id, ...(handedOver.length ? { handedOver: [...handedOver] } : {}) };
          // Done: a review that read every line and gave a verdict, or requested changes (which never hand over).
          if ((result.fullyRead && result.review.verdict !== "not_reviewed") || result.review.verdict === "request_changes" || ctx.signal.aborted) break;
          const reason = ctx.redact(result.unavailable?.reason ?? (result.review.summary.split("\n")[0] || "not reviewed").slice(0, 300));
          handedOver.push({ provider: c.provider.id, reason });
          if (!isLast) log(`batch ${batch.index}: ${c.provider.name} could not review it; handing it to ${candidates[i + 1].provider.name}\n`);
        }
        if (!last) return null;
        if (candidates.length > 1) {
          const name = (id: string) => candidates.find((x) => x.provider.id === id)?.provider.name ?? id;
          const entry = { batch: batch.index, provider: name(last.provider ?? ""), ...(handedOver.length ? { handedOver: handedOver.map((h) => ({ provider: name(h.provider), reason: h.reason })) } : {}) };
          progress.reviewedBy = [...(progress.reviewedBy ?? []).filter((e) => e.batch !== batch.index), entry].sort((a, b) => a.batch - b.batch);
        }
        // Findings below the minimum severity do not block, but they are kept and posted with their severity.
        if (last.fullyRead) progress.linesRead += batch.lines;
        return { ...last, review: gradeVerdict(last.review, ctx.settings.minSeverity) };
      } finally {
        if (lines.length) ctx.log(lines.join(""));
        progress.batchesDone += 1;
        ctx.detail({ review: progress });
        if (!ctx.signal.aborted && progress.batchesDone < goal) await ctx.progress(reviewingText());
      }
    };
    /** Reviews `batches` at the same time; their results in batch order, whichever finished first. */
    const reviewBatches = async (batches: readonly PreparedBatch[]) => {
      await ctx.progress(reviewingText());
      const settled = await Promise.allSettled(batches.map(reviewOne));
      // A batch that threw is a ReviewBot error: it fails the stage as it did when batches ran one by one.
      const thrown = settled.find((s) => s.status === "rejected");
      if (thrown && !ctx.signal.aborted) throw thrown.reason;
      return settled.flatMap((s) => (s.status === "fulfilled" && s.value ? [s.value] : [])).sort((a, b) => a.batch.index - b.batch.index);
    };
    let results: BatchResult[] = [];
    /** Only the batches that failed last time were reviewed: they still fail, so the others are not. */
    let partial = false;
    if (first.length) {
      results = await reviewBatches(first);
      if (ctx.signal.aborted) return { state: "failure", description: "Cancelled" };
      const passed = results.length === first.length && results.every((r) => r.fullyRead && r.review.verdict === "approve" && r.review.blockingIssues === 0);
      if (passed && others.length) ctx.log("the batches that failed last time pass; reviewing the others\n");
      partial = !passed;
      delete progress.retry;
      goal = change.batches.length;
      ctx.detail({ review: progress });
    }
    if (!partial && others.length) results = [...results, ...(await reviewBatches(others))].sort((a, b) => a.batch.index - b.batch.index);
    if (ctx.signal.aborted) return { state: "failure", description: "Cancelled" };
    // The whole review covers every planned batch; one without a result was not reviewed.
    const all = partial
      ? results
      : change.batches.map(
          (b) =>
            results.find((r) => r.batch.index === b.index) ?? { batch: b, fullyRead: false, review: { verdict: "not_reviewed" as const, blockingIssues: 0, summary: `Batch ${b.index}: not reviewed.`, comments: [] } }
        );
    let review = combineBatchResults(all, partial ? [] : change.skipped);
    // Binary files nothing read keep the whole review from passing (not for the batches retried first).
    if (!partial) review = withUnknownBinaries(review, change.unknownBinary);
    // The lockfile check belongs to the whole review, not to the batches retried first.
    if (!partial && stage.lockfileCheck && change.skipped.includes("package-lock.json")) {
      // Read from the test merge commit, not from the tree a step can rewrite; anything but a regular file fails closed.
      review = withLockfileFindings(review, await lockfileIssues(ctx));
    }
    review = redactVerdict(review, ctx.redact);
    ctx.log(`\nverdict: ${review.verdict}, ${review.blockingIssues} blocking, ${review.comments.length} comments\n\n${review.summary}\n`);
    for (const c of review.comments) ctx.log(`- [${c.severity}] ${c.path}:${c.line} ${c.body}\n`);
    Object.assign(progress, { verdict: review.verdict, blocking: review.blockingIssues, comments: review.comments.length });
    ctx.detail({ review: progress });
    if (review.verdict === "not_reviewed") {
      const unread = review.summary.split("\n").find((l) => l.startsWith("Not fully reviewed")) ?? review.summary;
      const limit = all.some((r) => r.outputLimit) ? " Answers hit the output limit: raise the provider's maxOutputTokens." : "";
      return { state: "error", description: `Review incomplete: ${unread}${limit}`, review, batches: all };
    }
    const approved = review.verdict === "approve" && review.blockingIssues === 0;
    const count = `${all.length} batch${all.length === 1 ? "" : "es"}`;
    // The findings go into the run report, which ReviewBot posts once every stage is done.
    return approved
      ? { state: "success", description: `Approved (${count})`, review, batches: all }
      : { state: "failure", description: `Changes requested · ${review.blockingIssues} finding${review.blockingIssues === 1 ? "" : "s"}`, review, batches: all };
  } finally {
    rmSync(change.dir, { recursive: true, force: true });
  }
}
