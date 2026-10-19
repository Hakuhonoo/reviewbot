import { activeStages, stageLabel, type RepoConfig, type Settings, type Stage } from "../config/schema.js";
import type { Env } from "../env.js";
import { runCommandStage } from "../stages/command.js";
import { runReviewStage } from "../stages/review/review.js";
import type { ReviewVerdict } from "../stages/review/verdict.js";
import type { StageContext, StageOutcome } from "../stages/types.js";
import { errorMessage, shortSha } from "../util.js";
import { gateChecks, mergeDecision, statusContext } from "./decisions.js";
import { addWorktree, buildTestMerge, removeWorktree, type TestMerge } from "./git.js";
import { getBranchSha, getPullRequest, mergePullRequest, postReport, setStatus, type CommitState } from "./github.js";
import { buildReport, logTail, type StageReportInput } from "./report.js";
import type { Job } from "./queue.js";
import { RunStore, type RunRecord } from "./runs.js";
import { isFailed, isJobDone, jobSucceeded, stagesToStart, type StageState } from "./scheduler.js";

/** Why a job was stopped from outside. */
export type AbortReason = "superseded" | "cancelled" | "shutdown";

export type ExecutorDeps = {
  env: Env;
  runs: RunStore;
  redact: (text: string) => string;
  /** Stored API keys of the AI providers (review stages only). */
  aiKey?: (providerId: string) => string | undefined;
  /** Queues the same head again after the job (the base branch moved). */
  requeue: (job: Job, why: string) => void;
  /** Overridable for tests. */
  stageRunner?: (ctx: StageContext, stage: Stage) => Promise<StageOutcome>;
  github?: Partial<GitHubOps>;
};

type GitHubOps = {
  setStatus: typeof setStatus;
  getPullRequest: typeof getPullRequest;
  getBranchSha: typeof getBranchSha;
  mergePullRequest: typeof mergePullRequest;
  postReport: typeof postReport;
  /** The head merged into the current tip of the base branch (built locally, see buildTestMerge). */
  testMerge: (env: Env, repo: RepoConfig, job: Job) => Promise<TestMerge>;
  /** The job's worktree of the test merge. */
  prepare: (env: Env, repo: RepoConfig, job: Job, mergeSha: string) => Promise<{ tree: string }>;
  addWorkspace: (env: Env, repo: string, name: string, mergeSha: string) => Promise<string>;
  removeWorkspace: (env: Env, repo: string, tree: string) => Promise<void>;
};

const defaultGitHub: GitHubOps = {
  setStatus,
  getPullRequest,
  getBranchSha,
  mergePullRequest,
  postReport,
  testMerge: (env, repo, job) => buildTestMerge(env, repo.repo, repo.baseBranch, job.number, job.sha),
  prepare: async (env, repo, job, mergeSha) => ({ tree: await addWorktree(env, repo.repo, worktreeName(job), mergeSha) }),
  addWorkspace: addWorktree,
  removeWorkspace: removeWorktree,
};

const worktreeName = (job: Job) => `${job.repo.replace("/", "-").toLowerCase()}-${job.number}-${job.sha.slice(0, 12)}`;

const defaultStageRunner = (ctx: StageContext, stage: Stage) => (stage.kind === "command" ? runCommandStage(ctx, stage) : runReviewStage(ctx, stage));

/**
 * Runs one job: the test merge, the stages in the order and concurrency the scheduler allows, one
 * commit status per stage (`reviewbot/<stage-id>`), and the merge when every stage passed and
 * nothing moved. After the first failure nothing new starts; the stages still running finish and
 * report (the default), or are stopped with `onFailure: cancel`.
 */
export async function executeJob(deps: ExecutorDeps, repo: RepoConfig, settings: Settings, job: Job, jobSignal: AbortSignal, meta: { title?: string; author?: string } = {}): Promise<RunRecord> {
  const gh: GitHubOps = { ...defaultGitHub, ...deps.github };
  const runStage = deps.stageRunner ?? defaultStageRunner;
  const stages = activeStages(repo);
  const run: RunRecord = {
    id: RunStore.newId(job.repo, job.number, job.sha),
    repo: job.repo,
    number: job.number,
    sha: job.sha,
    title: meta.title,
    author: meta.author,
    reason: job.reason,
    queuedAt: job.queuedAt,
    startedAt: Date.now(),
    status: "running",
    mergeMethod: repo.mergeMethod,
    outcome: "",
    stages: stages.map((s) => ({ id: s.id, name: stageLabel(s), kind: s.kind, mode: s.mode, state: "pending", description: "Waiting" })),
  };
  const save = () => deps.runs.save(run);
  const jobLog = (text: string) => deps.runs.appendLog(run.id, "job", `[${new Date().toISOString()}] ${text}\n`);
  const targetUrl = settings.publicUrl ? `${settings.publicUrl.replace(/\/$/, "")}/#/runs/${run.id}` : undefined;
  const status = (stageId: string, state: CommitState, text: string) =>
    gh.setStatus(job.repo, job.sha, statusContext(stageId), state, deps.redact(text), targetUrl).catch((e) => jobLog(`status ${stageId} failed: ${errorMessage(e)}`));
  const statusAll = (state: CommitState, text: string) => Promise.all(stages.map((s) => status(s.id, state, text)));
  const verdicts: Record<string, ReviewVerdict> = {};
  // The keys as they are now, next to the settings copied for this job: a key entered later (for a
  // provider whose address changed meanwhile) must not travel to the address this job still uses.
  const aiKeys = new Map(settings.aiProviders.map((p) => [p.id, deps.aiKey?.(p.id)]));
  /**
   * One report on the pull request once the stages are done: every stage's result, the end of the
   * log of a stage that failed, the review summaries and their findings. Everything is redacted;
   * a failure to post is logged and changes nothing about the run.
   */
  const report = async () => {
    if (!repo.postReport || !run.stages.some((s) => s.startedAt)) return;
    const details: Record<string, StageReportInput> = {};
    for (const s of run.stages) {
      details[s.id] = { review: verdicts[s.id] };
      if ((s.state === "failure" || s.state === "error") && !verdicts[s.id]) details[s.id].logTail = logTail(deps.runs.readLog(run.id, s.id, 16 * 1024).text);
    }
    const { body, comments } = buildReport(run, details, { runUrl: targetUrl, baseBranch: repo.baseBranch });
    try {
      await gh.postReport(job.repo, job.number, job.sha, deps.redact(body), comments.map((c) => ({ ...c, path: deps.redact(c.path), body: deps.redact(c.body) })));
      run.reportPosted = true;
      save();
      jobLog("report posted on the pull request");
    } catch (error) {
      jobLog(`report not posted: ${deps.redact(errorMessage(error))}`);
    }
  };
  const finishWithReport = async (state: RunRecord["status"], outcome: string) => {
    finish(state, outcome);
    await report();
    return run;
  };
  const finish = (state: RunRecord["status"], outcome: string) => {
    run.status = state;
    run.outcome = outcome;
    run.finishedAt = Date.now();
    jobLog(`finished: ${state} (${outcome})`);
    save();
    return run;
  };
  const abortText = (reason: unknown) =>
    reason === "superseded" ? "Superseded by a newer commit" : reason === "cancelled" ? "Cancelled by admin" : "Interrupted: ReviewBot stopped; runs again on start";

  save();
  jobLog(`checking ${job.repo}#${job.number} @ ${shortSha(job.sha)} (${job.reason}); stages: ${stages.map((s) => `${s.id}(${s.mode})`).join(", ") || "none"}`);
  if (!stages.length) {
    await statusAll("error", "No stages are configured");
    return finish("error", "No stages are configured for this repository");
  }

  const trees: string[] = [];
  try {
    await statusAll("pending", `Preparing the test merge with ${repo.baseBranch}`);
    const target = await gh.testMerge(deps.env, repo, job);
    if (target.kind === "stale") return finish("stale", "A newer commit was pushed before the run started");
    if (target.kind === "conflict") {
      for (const s of run.stages) Object.assign(s, { state: "failure", description: `Conflicts with ${repo.baseBranch}` });
      await statusAll("failure", `Conflicts with ${repo.baseBranch}: merge or rebase it`);
      return finish("conflict", `Conflicts with ${repo.baseBranch}`);
    }
    if (jobSignal.aborted) throw jobSignal.reason;
    const prepared = await gh.prepare(deps.env, repo, job, target.mergeSha);
    trees.push(prepared.tree);
    run.baseSha = target.baseSha;
    run.mergeSha = target.mergeSha;
    save();
    jobLog(`test merge ${shortSha(target.mergeSha)} on ${repo.baseBranch} ${shortSha(target.baseSha)}`);
    for (const s of stages) await status(s.id, "pending", "Waiting for earlier stages");

    // The stages.
    const controllers = stages.map(() => new AbortController());
    const onJobAbort = () => controllers.forEach((c) => c.abort(jobSignal.reason));
    jobSignal.addEventListener("abort", onJobAbort, { once: true });
    const modes = stages.map((s) => s.mode);
    const states = () => run.stages.map((s) => s.state);
    let firstFailure: string | null = null;

    await new Promise<void>((resolve) => {
      const tick = () => {
        if (firstFailure && settings.onFailure === "cancel") {
          controllers.forEach((c, i) => {
            if (run.stages[i].state === "running" && !c.signal.aborted) c.abort("after-failure");
          });
        }
        if (!jobSignal.aborted) for (const i of stagesToStart(modes, states())) start(i);
        const running = states().some((s) => s === "running");
        if (!running && (jobSignal.aborted || isJobDone(modes, states()))) resolve();
      };
      const start = (i: number) => {
        const stage = stages[i];
        const record = run.stages[i];
        record.state = "running";
        record.startedAt = Date.now();
        record.description = "Starting";
        save();
        jobLog(`stage ${stage.id} started`);
        const ctx: StageContext = {
          env: deps.env,
          repo,
          settings,
          stage,
          job: { repo: job.repo, number: job.number, sha: job.sha, baseSha: target.baseSha, mergeSha: target.mergeSha },
          tree: prepared.tree,
          createWorkspace: async (name) => {
            const tree = await gh.addWorkspace(deps.env, job.repo, `${worktreeName(job)}-${name}`, target.mergeSha);
            trees.push(tree);
            return tree;
          },
          signal: controllers[i].signal,
          log: (text) => deps.runs.appendLog(run.id, stage.id, text),
          progress: async (description) => {
            record.description = description;
            save();
            await status(stage.id, "pending", description);
          },
          detail: (detail) => {
            Object.assign(record, structuredClone(detail));
            save();
          },
          aiKey: (id) => aiKeys.get(id),
          redact: deps.redact,
        };
        void (async () => {
          let outcome: StageOutcome;
          try {
            outcome = await runStage(ctx, stage);
            if (outcome.review) verdicts[stage.id] = outcome.review;
          } catch (error) {
            outcome = { state: "error", description: `Stage error: ${errorMessage(error)}` };
            ctx.log(`\n${deps.redact(errorMessage(error))}\n`);
          }
          const signal = controllers[i].signal;
          let state: StageState = outcome.state;
          let description = outcome.description;
          let commit: CommitState = outcome.state;
          if (signal.aborted) {
            state = "cancelled";
            if (signal.reason === "after-failure") {
              description = `Cancelled: ${firstFailure} failed`;
              commit = "failure";
            } else {
              description = abortText(signal.reason);
              commit = signal.reason === "cancelled" ? "failure" : "error";
            }
          }
          record.state = state;
          record.description = description;
          record.finishedAt = Date.now();
          // A step still marked running ended with the stage (cancel, timeout of the stage, a throw).
          for (const step of record.steps ?? []) {
            if (step.state === "running") Object.assign(step, { state: state === "success" ? "error" : state, finishedAt: record.finishedAt });
          }
          if (isFailed(state) && !firstFailure && !signal.aborted) firstFailure = stage.id;
          save();
          jobLog(`stage ${stage.id}: ${state} (${description})`);
          await status(stage.id, commit, description);
          tick();
        })();
      };
      tick();
    });
    jobSignal.removeEventListener("abort", onJobAbort);

    // Stages that never started.
    for (const [i, s] of run.stages.entries()) {
      if (s.state !== "pending") continue;
      s.state = "skipped";
      s.description = jobSignal.aborted ? abortText(jobSignal.reason) : `Not run: ${firstFailure ?? "an earlier stage"} failed`;
      const commit: CommitState = jobSignal.aborted && jobSignal.reason !== "cancelled" ? "error" : "failure";
      await status(stages[i].id, commit, s.description);
    }
    save();

    if (jobSignal.aborted) {
      const reason = jobSignal.reason as AbortReason;
      return finish(reason === "superseded" ? "superseded" : reason === "cancelled" ? "cancelled" : "error", abortText(reason));
    }
    if (!jobSucceeded(states())) {
      const failed = run.stages.filter((s) => s.state !== "success" && s.state !== "skipped");
      const onlyErrors = failed.every((s) => s.state === "error");
      return finishWithReport(onlyErrors ? "error" : "failed", failed.map((s) => `${s.id}: ${s.description}`).join("; "));
    }

    // Merge.
    const [current, currentBaseSha] = await Promise.all([gh.getPullRequest(job.repo, job.number), gh.getBranchSha(job.repo, repo.baseBranch)]);
    const mergeInput = {
      stages: run.stages.map((s) => ({ id: s.id, state: s.state })),
      checkedSha: job.sha,
      current,
      checkedBaseSha: target.baseSha,
      currentBaseSha,
      repo: job.repo,
      baseBranch: repo.baseBranch,
      doNotMergeLabel: repo.doNotMergeLabel,
    };
    run.gate = gateChecks(mergeInput);
    const decision = mergeDecision(mergeInput);
    if (decision.recheck) {
      // Pending again, so a restart before the recheck still picks it up.
      await statusAll("pending", `${repo.baseBranch} moved; queued to check again`);
      deps.requeue(job, `${repo.baseBranch} moved`);
      return finish("requeued", decision.reason);
    }
    if (!decision.merge) return finishWithReport("passed", `Not merged: ${decision.reason}`);
    if (!repo.merge || !settings.mergeEnabled) return finishWithReport("passed", "Every stage passed; merging is turned off");
    await gh.mergePullRequest(job.repo, job.number, job.sha, repo.mergeMethod);
    return finishWithReport("merged", decision.reason);
  } catch (error) {
    if (jobSignal.aborted) {
      const reason = jobSignal.reason as AbortReason;
      for (const s of run.stages) if (!["success", "failure"].includes(s.state)) Object.assign(s, { state: "cancelled", description: abortText(reason) });
      await statusAll(reason === "cancelled" ? "failure" : "error", abortText(reason));
      return finish(reason === "superseded" ? "superseded" : reason === "cancelled" ? "cancelled" : "error", abortText(reason));
    }
    const message = deps.redact(errorMessage(error));
    jobLog(`error: ${message}`);
    for (const s of run.stages) if (s.state === "pending" || s.state === "running") Object.assign(s, { state: "error", description: `ReviewBot error: ${message}` });
    await statusAll("error", `ReviewBot error: ${message}`);
    return finish("error", message);
  } finally {
    for (const tree of trees) await gh.removeWorkspace(deps.env, job.repo, tree).catch(() => undefined);
  }
}
