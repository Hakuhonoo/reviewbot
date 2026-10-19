import type { CommandStage, Step } from "../config/schema.js";
import { paths } from "../env.js";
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

/** The only environment pull request code gets. */
export function commandEnv(ctx: Pick<StageContext, "env" | "repo" | "stage" | "job">, workspace: string, step: Pick<Step, "env">): NodeJS.ProcessEnv {
  const vars: Record<string, string> = {
    REVIEWBOT_REPO: ctx.job.repo,
    REVIEWBOT_PR: String(ctx.job.number),
    REVIEWBOT_SHA: ctx.job.sha,
    REVIEWBOT_BASE_SHA: ctx.job.baseSha,
    REVIEWBOT_STAGE: ctx.stage.id,
    REVIEWBOT_WORKSPACE: workspace,
  };
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: ctx.env.runnerHome,
    LANG: "C.UTF-8",
    CI: "true",
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    npm_config_cache: paths(ctx.env).npmCache,
    ...vars,
  };
  for (const [name, value] of Object.entries({ ...ctx.repo.env, ...step.env })) base[name] = expandVars(value, vars);
  for (const key of Object.keys(base)) if (base[key] === undefined) delete base[key];
  return base;
}

/** `${REVIEWBOT_*}` placeholders in env values; anything else is left as written. */
export function expandVars(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{(REVIEWBOT_[A-Z_]+)\}/g, (match, name: string) => vars[name] ?? match);
}
