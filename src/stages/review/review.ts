import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { AiProvider, ReviewStage } from "../../config/schema.js";
import type { AiProviderModule } from "../../ai/provider.js";
import { providerModule } from "../../ai/registry.js";
import { apiReviewBatch } from "./api-review.js";
import { readTreeFile, treeEntryExists } from "./tree-file.js";
import { paths } from "../../env.js";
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
import { redactVerdict } from "./verdict.js";

/**
 * An AI provider (src/ai/providers/) reviews the change in batches of about `batchLines` diff
 * lines. Each batch's diff is prepared as a file. A batch counts only when the provider proved that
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
  try {
    const tools = module.tools ? await module.tools() : null;
    tools?.prepare?.(ctx, change.dir);
    ctx.log(`review by ${provider.name} (${stage.model || provider.model}): ${change.files} changed files, ${change.batches.length} batches, ${change.skipped.length} skipped\n`);
    const progress: ReviewProgress = {
      batches: change.batches.length,
      batch: 0,
      lines: change.batches.reduce((sum, b) => sum + b.lines, 0),
      linesRead: 0,
      files: change.files,
      skippedFiles: change.skipped.length,
    };
    ctx.detail({ review: progress });
    const results: BatchResult[] = [];
    for (const batch of change.batches) {
      if (ctx.signal.aborted) return { state: "failure", description: "Cancelled" };
      progress.batch = batch.index;
      ctx.detail({ review: progress });
      await ctx.progress(`${provider.name} is reviewing batch ${batch.index}/${change.batches.length}`);
      const model = stage.model || provider.model;
      const result = tools
        ? await tools.reviewBatch({ ctx, stage, provider, key, model, changeDir: change.dir, batches: change.batches.length, batch })
        : await apiReviewBatch(ctx, { provider, key, model, instructions: stage.instructions, timeoutMinutes: stage.timeoutMinutes, batch, batches: change.batches.length });
      results.push(result);
      if (result.fullyRead) progress.linesRead += batch.lines;
      ctx.detail({ review: progress });
    }
    if (ctx.signal.aborted) return { state: "failure", description: "Cancelled" };
    let review = combineBatchResults(results, change.skipped);
    if (stage.lockfileCheck && change.skipped.includes("package-lock.json")) {
      // Read like any file of the untrusted tree (no links, bounded); one that cannot be read that way fails closed.
      const lockText = readTreeFile(ctx.tree, "package-lock.json", 64 * 1024 * 1024);
      review = withLockfileFindings(
        review,
        lockText === null && treeEntryExists(ctx.tree, "package-lock.json") ? ["package-lock.json is not a regular file of the repository"] : lockfileRegistryIssues(lockText)
      );
    }
    review = redactVerdict(review, ctx.redact);
    ctx.log(`\nverdict: ${review.verdict}, ${review.blockingIssues} blocking, ${review.comments.length} comments\n\n${review.summary}\n`);
    for (const c of review.comments) ctx.log(`- ${c.path}:${c.line} ${c.body}\n`);
    Object.assign(progress, { verdict: review.verdict, blocking: review.blockingIssues, comments: review.comments.length });
    ctx.detail({ review: progress });
    if (review.verdict === "not_reviewed") {
      const unread = review.summary.split("\n").find((l) => l.startsWith("Not fully reviewed")) ?? review.summary;
      return { state: "error", description: `Review incomplete: ${unread}`, review };
    }
    const approved = review.verdict === "approve" && review.blockingIssues === 0;
    // The findings go into the run report, which ReviewBot posts once every stage is done.
    return approved
      ? { state: "success", description: `Approved (${change.batches.length} batch${change.batches.length === 1 ? "" : "es"})`, review }
      : { state: "failure", description: `Changes requested · ${review.blockingIssues} blocking`, review };
  } finally {
    rmSync(change.dir, { recursive: true, force: true });
  }
}
