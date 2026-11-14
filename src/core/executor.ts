import { activeStages, stageLabel, type RepoConfig, type Settings, type Stage } from "../config/schema.js";
import type { Env } from "../env.js";
import { runCommandStage } from "../stages/command.js";
import { runReviewStage } from "../stages/review/review.js";
import type { ReviewVerdict } from "../stages/review/verdict.js";
import type { StageContext, StageOutcome } from "../stages/types.js";
import { errorMessage, serialized, shortSha } from "../util.js";
import { gateChecks, mergeDecision, statusContext } from "./decisions.js";
import { addWorktree, buildTestMerge, removeWorktree, type TestMerge } from "./git.js";
import { getBranchSha, getPullRequest, lastReport, mergePullRequest, postReport, setStatus, type CommitState } from "./github.js";
import { buildReport, failureExcerpt, type StageReportInput } from "./report.js";
import type { Job } from "./queue.js";
import { formatMarker, parseMarker, pathHash, planFocus, workflowHash, type FailedUnit, type Focus } from "./retry.js";
import type { BatchResult } from "../stages/review/plan.js";
import { RunStore, type RunRecord } from "./runs.js";
import { isFailed, isJobDone, jobSucceeded, stagesToStart, type StageState } from "./scheduler.js";
import { databaseName, type DatabaseOps } from "./databases.js";
import { databaseMode, type Database } from "../config/schema.js";
import { describeProcs, noReaper, processTag, runTagPrefix, slotTagPrefix, type ProcessReaper } from "./processes.js";
import { slotPort } from "../stages/command.js";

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
  /** Makes and drops the repository's databases (src/core/databases.ts). */
  databases?: DatabaseOps;
  github?: Partial<GitHubOps>;
  /** Stops what pull request code left running and checks the slot's ports (src/core/processes.ts); none when left out. */
  processes?: ProcessReaper;
};

type GitHubOps = {
  setStatus: typeof setStatus;
  getPullRequest: typeof getPullRequest;
  getBranchSha: typeof getBranchSha;
  mergePullRequest: typeof mergePullRequest;
  postReport: typeof postReport;
  /** ReviewBot's last report on the pull request (its incremental-retry marker). */
  lastReport: typeof lastReport;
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
  lastReport,
  testMerge: (env, repo, job) => buildTestMerge(env, repo.repo, repo.baseBranch, job.number, job.sha),
  prepare: async (env, repo, job, mergeSha) => ({ tree: await addWorktree(env, repo.repo, worktreeName(job), mergeSha) }),
  addWorkspace: addWorktree,
  removeWorkspace: removeWorktree,
};

type Instance = Database & { name: string };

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
  const instance = (db: Database, stageId?: string): Instance => ({ ...db, name: databaseName(job.repo, job.number, db.id, stageId) });
  const jobLog = (text: string) => deps.runs.appendLog(run.id, "job", `[${new Date().toISOString()}] ${text}\n`);
  const targetUrl = settings.publicUrl ? `${settings.publicUrl.replace(/\/$/, "")}/#/runs/${run.id}` : undefined;
  const status = (stageId: string, state: CommitState, text: string) =>
    gh.setStatus(job.repo, job.sha, statusContext(stageId), state, deps.redact(text), targetUrl).catch((e) => jobLog(`status ${stageId} failed: ${errorMessage(e)}`));
  const statusAll = (state: CommitState, text: string) => Promise.all(stages.map((s) => status(s.id, state, text)));
  const verdicts: Record<string, ReviewVerdict> = {};
  /** The batch results of each AI review stage, for the incremental-retry marker. */
  const batchResults: Record<string, BatchResult[]> = {};
  // Incremental retries need the report: it carries what failed to the next run.
  const retries = repo.postReport && repo.incrementalRetries;
  const workflow = workflowHash(repo, settings);
  /** What failed in this run: whole stages, or the failing batches of a review stage. */
  const failedUnits = (): FailedUnit[] =>
    run.stages.flatMap((s, i): FailedUnit[] => {
      if (s.state !== "failure" && s.state !== "error") return [];
      const bad = (batchResults[s.id] ?? []).filter((r) => !r.fullyRead || r.review.verdict !== "approve" || r.review.blockingIssues > 0);
      return stages[i].kind === "ai-review" && bad.length ? bad.map((r) => ({ stage: s.id, batch: r.batch.index, files: r.batch.files.map(pathHash) })) : [{ stage: s.id }];
    });
  // The keys as they are now, next to the settings copied for this job: a key entered later (for a
  // provider whose address changed meanwhile) must not travel to the address this job still uses.
  const aiKeys = new Map(settings.aiProviders.map((p) => [p.id, deps.aiKey?.(p.id)]));
  /**
   * One report on the pull request once the stages are done: the end of the log of a stage that
   * failed, and the findings of a failed review as one list. Everything is redacted;
   * a failure to post is logged and changes nothing about the run.
   */
  const report = async () => {
    if (!repo.postReport || !run.stages.some((s) => s.startedAt)) return;
    const details: Record<string, StageReportInput> = {};
    for (const [i, s] of run.stages.entries()) {
      details[s.id] = { review: verdicts[s.id] };
      if ((s.state === "failure" || s.state === "error") && !verdicts[s.id]) {
        const stage = stages[i];
        const failedStep = s.steps?.find((x) => x.state === "failure" || x.state === "error");
        const step = stage.kind === "command" && failedStep ? stage.steps.find((x) => x.name === failedStep.name) : undefined;
        details[s.id].logTail = failureExcerpt(deps.runs.readLog(run.id, s.id, 64 * 1024).text, step);
      }
    }
    // Every report carries the marker, also with nothing failed: the next run finds ReviewBot's last
    // report by it, and an empty list there means "check everything".
    const marker = retries ? formatMarker({ workflow, failed: failedUnits() }) : undefined;
    const { body } = buildReport(run, details, { runUrl: targetUrl, baseBranch: repo.baseBranch, marker });
    try {
      await gh.postReport(job.repo, job.number, job.sha, deps.redact(body));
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
  jobLog(`checking ${job.repo}#${job.number} @ ${shortSha(job.sha)} (${job.reason}) in slot ${job.slot ?? 0}; stages: ${stages.map((s) => `${s.id}(${s.mode})`).join(", ") || "none"}`);
  if (!stages.length) {
    await statusAll("error", "No stages are configured");
    return finish("error", "No stages are configured for this repository");
  }

  const trees: string[] = [];
  const procs = deps.processes ?? noReaper;
  /** Stops the processes with this tag (prefix) that are still running, and says so in the log. */
  const stopLeft = async (prefix: string, log: (text: string) => void) => {
    try {
      const stopped = await procs.stopTagged(prefix);
      if (stopped.length) log(deps.redact(`\n[${new Date().toISOString()}] stopped ${stopped.length} process${stopped.length > 1 ? "es" : ""} left running: ${describeProcs(stopped)}\n`));
    } catch (error) {
      jobLog(`could not stop the processes left running: ${errorMessage(error)}`);
    }
  };
  // Databases (src/core/databases.ts): the run's, made before the first stage when a command stage
  // uses them, and dropped in `finally` whatever happened; a stage's own ones around that stage.
  const runDatabases = repo.databases.filter((db) => stages.some((s) => databaseMode(s, db.id) === "run"));
  /** Databases whose making started (a failed one may exist): each is dropped. */
  const runMade: Instance[] = [];
  let stageJob: StageContext["job"] | null = null;
  const dbOps = () => {
    if (!deps.databases) throw new Error("databases are not available in this ReviewBot");
    return deps.databases;
  };
  /** Makes `list` in order; returns why one failed, or null. */
  const makeDatabases = async (list: readonly Instance[], made: Instance[], signal: AbortSignal, progress: (text: string) => void, log: (text: string) => void) => {
    for (const db of list) {
      made.push(db);
      try {
        log(`[${new Date().toISOString()}] database ${db.id}: making ${db.name}\n`);
        await dbOps().create(db.kind, db.name, signal, progress);
        log(`[${new Date().toISOString()}] database ${db.id}: ${db.name} is ready\n`);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        return `database ${db.id}: ${errorMessage(error)}`;
      }
    }
    return null;
  };
  /** Drops `made` in reverse order; a failure is logged and changes nothing about the run. */
  const dropDatabases = async (made: readonly Instance[], log: (text: string) => void) => {
    for (const db of [...made].reverse()) {
      try {
        await dbOps().drop(db.kind, db.name);
        log(`[${new Date().toISOString()}] database ${db.id}: dropped ${db.name}\n`);
      } catch (error) {
        jobLog(`database ${db.name} may be left behind (dropped at the next start): ${deps.redact(errorMessage(error))}`);
      }
    }
  };
  /** The env a command stage gets for its databases (the run's or its own). */
  const databaseEnv = (stage: Stage, own: readonly Instance[]) => {
    const env: Record<string, string> = {};
    for (const db of repo.databases) {
      const mode = databaseMode(stage, db.id);
      const instance = mode === "own" ? own.find((x) => x.id === db.id) : mode === "run" ? runMade.find((x) => x.id === db.id) : undefined;
      if (instance) for (const name of db.env) env[name] = dbOps().url(db.kind, instance.name);
    }
    return env;
  };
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
    stageJob = { repo: job.repo, number: job.number, sha: job.sha, baseSha: target.baseSha, mergeSha: target.mergeSha, slot: job.slot ?? 0 };
    // The slot is this run's now, and nothing of it runs yet: whatever an earlier run in the slot
    // left running goes, and the slot's ports must be free before a stage can listen on them.
    const slot = stageJob.slot;
    const leftovers = await procs.stopTagged(slotTagPrefix(slot));
    if (leftovers.length) jobLog(deps.redact(`stopped ${leftovers.length} process${leftovers.length > 1 ? "es" : ""} an earlier run in slot ${slot} left running: ${describeProcs(leftovers)}`));
    const busy = await procs.busyPorts(Array.from({ length: 10 }, (_, i) => slotPort(slot, i)));
    if (busy.length) {
      // The command line stays in the job log (redacted): the error goes to GitHub, and a command line can hold anything.
      for (const b of busy) if (b.command) jobLog(deps.redact(`port ${b.port} is held by pid ${b.pid}: ${b.command.slice(0, 200)}`));
      const what = busy.map((b) => `${b.port}${b.pid !== undefined ? ` (pid ${b.pid})` : ""}`).join(", ");
      throw new Error(`port${busy.length > 1 ? "s" : ""} ${what} of slot ${slot} still in use by a process that is not this run's; stop it and check again`);
    }
    if (runDatabases.length) {
      const list = runDatabases.map((db) => instance(db));
      run.databases = { names: list.map((x) => x.name), state: "running", description: "Making the databases", startedAt: Date.now() };
      save();
      await statusAll("pending", "Making the databases");
      let said = "";
      const progress = (text: string) => {
        if (text === said) return;
        said = text;
        run.databases!.description = text;
        save();
        void statusAll("pending", text);
      };
      const failed = await makeDatabases(list, runMade, jobSignal, progress, (text) => deps.runs.appendLog(run.id, "job", text));
      Object.assign(run.databases, { state: failed ? "error" : "success", description: failed ?? "Ready", finishedAt: Date.now() });
      save();
      if (failed) throw new Error(failed);
    }
    for (const s of stages) await status(s.id, "pending", "Waiting for earlier stages");

    // The stages.
    const controllers = stages.map(() => new AbortController());
    const onJobAbort = () => controllers.forEach((c) => c.abort(jobSignal.reason));
    jobSignal.addEventListener("abort", onJobAbort, { once: true });
    const states = () => run.stages.map((s) => s.state);
    let firstFailure: string | null = null;

    // Incremental retries (src/core/retry.ts): what failed in the last report first, the rest once
    // that passes. Either way every stage has to pass on this head before anything merges.
    let focus: Focus | null = null;
    if (retries) {
      try {
        focus = planFocus(stages, parseMarker(await gh.lastReport(job.repo, job.number)), workflow);
      } catch (error) {
        jobLog(`last report not read, everything runs: ${deps.redact(errorMessage(error))}`);
      }
    }
    let part: "first" | "rest" | "all" = focus ? "first" : "all";
    /** A review stage whose batches that failed last time run first, and its other batches with the rest. */
    const split = (id: string) => !!focus?.files.has(id);

    const start = (i: number, tick: () => void) => {
      const stage = stages[i];
      const record = run.stages[i];
      // A review whose failing batches ran in the first part goes on with the others: the same stage,
      // with a start of its own for the rest (the first part is kept in `firstPart`).
      const resumes = part === "rest" && !!record.firstPart;
      record.state = "running";
      record.startedAt = Date.now();
      delete record.finishedAt;
      record.description = resumes ? "Reviewing the other batches" : "Starting";
      save();
      jobLog(resumes ? `stage ${stage.id} goes on with the other batches` : `stage ${stage.id} started`);
      const ctx: StageContext = {
        env: deps.env,
        repo,
        settings,
        stage,
        job: stageJob!,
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
        ...(stage.kind === "command" ? { processTag: processTag(stageJob!.slot, run.id, stage.id) } : {}),
        focus:
          part === "first" && split(stage.id)
            ? { files: focus!.files.get(stage.id) }
            : part === "rest" && batchResults[stage.id]
              ? { earlier: batchResults[stage.id] }
              : undefined,
      };
      void (async () => {
        let outcome: StageOutcome;
        // A command stage's own databases are made right before it and dropped right after it.
        const own = repo.databases.filter((db) => databaseMode(stage, db.id) === "own").map((db) => instance(db, stage.id));
        const made: Instance[] = [];
        try {
          const failed = await makeDatabases(own, made, controllers[i].signal, (text) => void ctx.progress(text), ctx.log);
          if (failed) outcome = { state: "error", description: failed };
          else {
            if (stage.kind === "command") ctx.databaseEnv = databaseEnv(stage, own);
            outcome = await runStage(ctx, stage);
            if (outcome.review) verdicts[stage.id] = outcome.review;
            if (outcome.batches) batchResults[stage.id] = outcome.batches;
          }
        } catch (error) {
          outcome = { state: "error", description: `Stage error: ${errorMessage(error)}` };
          ctx.log(`\n${deps.redact(errorMessage(error))}\n`);
        }
        // Passed, failed, timed out or cancelled: nothing the stage started outlives it (a server
        // in a session of its own escapes the kill of the process group).
        if (ctx.processTag) await stopLeft(ctx.processTag, ctx.log);
        await dropDatabases(made, ctx.log);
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
        } else if (part === "first" && split(stage.id) && state === "success") {
          // Only part of the review ran: never a success on GitHub until the rest passed too.
          commit = "pending";
          description = `${description}; the other batches run next`;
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

    /** Runs the stages `members` (indexes in list order) in the order and concurrency the scheduler allows. */
    const runPart = (members: number[]) =>
      new Promise<void>((resolve) => {
        const modes = members.map((i) => stages[i].mode);
        const partStates = () => members.map((i) => run.stages[i].state);
        const tick = () => {
          // With incremental retries a full run and a retry of what failed let the stages already
          // running finish, whatever `onFailure` says: their results are what the next run starts from
          // (every failure of a full run, and which of the old failures are fixed now).
          const mayCancel = !retries || part === "rest";
          if (firstFailure && settings.onFailure === "cancel" && mayCancel) {
            controllers.forEach((c, i) => {
              if (run.stages[i].state === "running" && !c.signal.aborted) c.abort("after-failure");
            });
          }
          if (!jobSignal.aborted) for (const k of stagesToStart(modes, partStates())) start(members[k], tick);
          const running = states().some((s) => s === "running");
          if (!running && (jobSignal.aborted || isJobDone(modes, partStates()))) resolve();
        };
        tick();
      });

    const everything = stages.map((_, i) => i);
    if (focus) {
      const first = everything.filter((i) => focus!.stages.has(stages[i].id));
      jobLog(`incremental retry: first what failed last time: ${first.map((i) => (split(stages[i].id) ? `${stages[i].id} (its failing batches)` : stages[i].id)).join(", ")}`);
      await runPart(first);
      const passed = !jobSignal.aborted && first.every((i) => run.stages[i].state === "success");
      // A review stage of which only some batches ran is not done: it runs again with the rest, or is not run.
      // When the rest runs, the first part is kept apart and the rest gets a start of its own, so the UI
      // closes the first part's bar and opens one for the rest, at the same time as the other stages.
      for (const i of first) {
        const record = run.stages[i];
        if (!split(stages[i].id) || record.state !== "success") continue;
        Object.assign(record, { state: "pending", description: "The batches that failed last time pass; the other batches run next" });
        if (passed && record.startedAt && record.finishedAt) {
          record.firstPart = { startedAt: record.startedAt, finishedAt: record.finishedAt, batches: record.review?.retry?.batches ?? 0 };
          delete record.startedAt;
          delete record.finishedAt;
        }
      }
      if (passed) {
        part = "rest";
        jobLog("what failed last time passes now; checking the rest");
        await runPart(everything.filter((i) => run.stages[i].state === "pending"));
      }
    } else {
      await runPart(everything);
    }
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

    // Merge. The gate and the merge are one step per repository: with parallel runs, two pull
    // requests checked on the same base must not both read that base and both merge (the second
    // would land on a base it was never checked with). The second one reads the moved base here.
    const result = await serialized(`merge:${job.repo.toLowerCase()}`, async (): Promise<{ status: "requeued" | "passed" | "merged"; outcome: string }> => {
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
      if (decision.recheck) return { status: "requeued", outcome: decision.reason };
      if (!decision.merge) return { status: "passed", outcome: `Not merged: ${decision.reason}` };
      if (!repo.merge || !settings.mergeEnabled) return { status: "passed", outcome: "Every stage passed; merging is turned off" };
      await gh.mergePullRequest(job.repo, job.number, job.sha, repo.mergeMethod);
      return { status: "merged", outcome: decision.reason };
    });
    if (result.status === "requeued") {
      // Pending again, so a restart before the recheck still picks it up.
      await statusAll("pending", `${repo.baseBranch} moved; queued to check again`);
      deps.requeue(job, `${repo.baseBranch} moved`);
      return finish("requeued", result.outcome);
    }
    return finishWithReport(result.status, result.outcome);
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
    // Before the databases go: a server still running would keep its connections open.
    if (stageJob) await stopLeft(runTagPrefix(stageJob.slot, run.id), (text) => deps.runs.appendLog(run.id, "job", text));
    if (runMade.length) {
      if (run.databases) Object.assign(run.databases, { dropStartedAt: Date.now() });
      save();
      await dropDatabases(runMade, (text) => deps.runs.appendLog(run.id, "job", text));
      if (run.databases) Object.assign(run.databases, { dropFinishedAt: Date.now() });
      save();
    }
    for (const tree of trees) await gh.removeWorkspace(deps.env, job.repo, tree).catch(() => undefined);
  }
}
