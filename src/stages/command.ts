import type { CommandStage, Step } from "../config/schema.js";
import { paths } from "../env.js";
import { changedFilesPath } from "../core/git.js";
import { PROCESS_TAG } from "../core/processes.js";
import { repoCacheDir } from "../core/repo-cache.js";
import { run } from "../core/run.js";
import type { StepRun } from "../core/runs.js";
import type { StageContext, StageOutcome } from "./types.js";

/**
 * A command stage: shell steps in order, as the unprivileged runner user, with an allowlisted
 * environment (no GitHub token, no AI credentials). Stops at the first failing step.
 */
export async function runCommandStage(ctx: StageContext, stage: CommandStage): Promise<StageOutcome> {
  const started = Date.now();
  const steps: StepRun[] = stage.steps.map((step) => ({ name: step.name, state: "pending" }));
  const mark = (index: number, state: StepRun["state"]) => {
    const now = Date.now();
    steps[index] = { ...steps[index], state, ...(state === "running" ? { startedAt: now } : { finishedAt: now }) };
    ctx.detail({ steps });
  };
  ctx.detail({ steps });
  const workspace = stage.workspace === "own" ? await ctx.createWorkspace(stage.id) : ctx.tree;
  for (const [index, step] of stage.steps.entries()) {
    if (ctx.signal.aborted) return { state: "failure", description: "Cancelled" };
    mark(index, "running");
    await ctx.progress(`Running: ${step.name} (${index + 1}/${stage.steps.length})`);
    ctx.log(`\n━━ ${step.name} ━━\n$ ${step.run}\n`);
    const stepStarted = Date.now();
    const result = await run("sh", ["-c", step.run], {
      cwd: workspace,
      env: commandEnv(ctx, workspace, step),
      timeoutMs: step.timeoutMinutes * 60_000,
      signal: ctx.signal,
      onOutput: ctx.log,
      // Only the exit code is read: the output is in the log.
      keepNone: true,
      ...(ctx.env.dropPrivileges ? { uid: ctx.env.runnerUid, gid: ctx.env.runnerGid } : {}),
    });
    const seconds = Math.round((Date.now() - stepStarted) / 1000);
    if (result.aborted) {
      mark(index, "cancelled");
      return { state: "failure", description: `Cancelled during ${step.name}` };
    }
    mark(index, result.timedOut || result.code !== 0 ? "failure" : "success");
    if (result.timedOut) {
      ctx.log(`\n✗ ${step.name} timed out after ${step.timeoutMinutes} min\n`);
      return { state: "failure", description: `${step.name} timed out after ${step.timeoutMinutes} min` };
    }
    if (result.code !== 0) {
      ctx.log(`\n✗ ${step.name} failed with exit code ${result.code} (${seconds} s)\n`);
      return { state: "failure", description: `${step.name} failed (exit ${result.code})` };
    }
    ctx.log(`\n✓ ${step.name} (${seconds} s)\n`);
  }
  const minutes = Math.max(1, Math.round((Date.now() - started) / 60_000));
  return { state: "success", description: `Passed in ${minutes} min` };
}

/** The first port of a run's slot: ports 30000 + 10 × slot … + 9 belong to that run alone. */
export const slotPort = (slot: number, index = 0) => 30_000 + slot * 10 + index;

/** Where runner commands run: a stage's steps. */
export type RunnerScope = Pick<StageContext, "env" | "repo" | "job"> & { stageId: string };

/** The only environment pull request code gets. */
export function commandEnv(ctx: Pick<StageContext, "env" | "repo" | "stage" | "job" | "databaseEnv" | "processTag">, workspace: string, step: Pick<Step, "env">): NodeJS.ProcessEnv {
  // The databases' addresses are between the repository env and the step's: a step can still override them.
  const env = runnerEnv({ ...ctx, stageId: ctx.stage.id }, workspace, [ctx.databaseEnv ?? {}, step.env]);
  // Last, so no env setting replaces it: the bot finds what this stage left running by it (src/core/processes.ts).
  if (ctx.processTag) env[PROCESS_TAG] = ctx.processTag;
  return env;
}

/**
 * The allowlisted environment of a runner command: the basics, the `REVIEWBOT_*` values, the
 * repository env and then `layers` (later wins), with `${REVIEWBOT_*}` placeholders expanded.
 */
export function runnerEnv(scope: RunnerScope, workspace: string, layers: readonly Record<string, string>[], extraVars: Record<string, string> = {}): NodeJS.ProcessEnv {
  const vars: Record<string, string> = {
    REVIEWBOT_REPO: scope.job.repo,
    REVIEWBOT_PR: String(scope.job.number),
    REVIEWBOT_SHA: scope.job.sha,
    REVIEWBOT_BASE_SHA: scope.job.baseSha,
    // The test merge (HEAD of the workspace): its first parent is REVIEWBOT_BASE_SHA.
    REVIEWBOT_MERGE_SHA: scope.job.mergeSha,
    REVIEWBOT_STAGE: scope.stageId,
    REVIEWBOT_SLOT: String(scope.job.slot),
    REVIEWBOT_PORT: String(slotPort(scope.job.slot)),
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`REVIEWBOT_PORT_${i + 1}`, String(slotPort(scope.job.slot, i + 1))])),
    REVIEWBOT_WORKSPACE: workspace,
    // What the test merge changes against the base, one path per line (src/core/git.ts changedFiles).
    REVIEWBOT_CHANGED_FILES: changedFilesPath(workspace),
    // Kept from run to run, shared by the runs of this repository (src/core/repo-cache.ts).
    REVIEWBOT_CACHE_DIR: repoCacheDir(scope.env, scope.job.repo),
    ...extraVars,
  };
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: scope.env.runnerHome,
    LANG: "C.UTF-8",
    CI: "true",
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    npm_config_cache: paths(scope.env).npmCache,
    ...vars,
  };
  // A shard's own values (src/core/executor.ts, runSplit) come in the step's env: they expand in the other values too.
  for (const layer of layers) for (const [name, value] of Object.entries(layer)) if (/^REVIEWBOT_SHARD(_[A-Z]+)?$/.test(name)) vars[name] = expandVars(value, vars);
  for (const layer of [scope.repo.env, ...layers]) for (const [name, value] of Object.entries(layer)) base[name] = expandVars(value, vars);
  for (const key of Object.keys(base)) if (base[key] === undefined) delete base[key];
  return base;
}

/** `${REVIEWBOT_*}` placeholders in env values (`${REVIEWBOT_PORT_1}` too); anything else is left as written. */
export function expandVars(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{(REVIEWBOT_[A-Z0-9_]+)\}/g, (match, name: string) => vars[name] ?? match);
}
