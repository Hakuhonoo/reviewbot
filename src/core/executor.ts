import { activeStages, stageLabel, type RepoConfig, type Settings, type Stage } from "../config/schema.js";
import type { Env } from "../env.js";
import { runCommandStage } from "../stages/command.js";
import { runReviewStage } from "../stages/review/review.js";
import type { ReviewVerdict } from "../stages/review/verdict.js";
import type { StageContext, StageOutcome } from "../stages/types.js";
import { errorMessage, serialized, shortSha, sleep } from "../util.js";
import { gateChecks, isEligiblePullRequest, mergeDecision, statusContext, type PullRequestSummary } from "./decisions.js";
import { addWorktree, buildTestMerge, removeWorktree, repoDir, type TestMerge } from "./git.js";
import { getBranchSha, getPullRequest, lastReport, mergePullRequest, postReport, setStatus, type CommitState } from "./github.js";
import { buildReport, failureExcerpt, type StageReportInput } from "./report.js";
import type { Job } from "./queue.js";
import { formatMarker, parseMarker, pathHash, planFocus, workflowHash, type FailedUnit, type Focus } from "./retry.js";
import type { BatchResult } from "../stages/review/plan.js";
import { RunStore, type RunRecord } from "./runs.js";
import { isFailed, isFinished, isJobDone, jobSucceeded, stagesToStart, type StageState } from "./scheduler.js";
import { databaseName, type DatabaseOps } from "./databases.js";
import { databaseMode, type Database } from "../config/schema.js";
import { CpuMeter, describeProcs, noReaper, processTag, runTagPrefix, slotTagPrefix, stepCpu, type ProcessReaper } from "./processes.js";
import { slotPort } from "../stages/command.js";
import type { pruneRepoCache } from "./repo-cache.js";
import type { ReviewSlots } from "./review-slots.js";
import { localEnds, stageCount, stageSlots, type LocalEnds } from "./stage-slots.js";
import { depsScope, mayRunRemotely, type RemoteCandidate, type RemoteRunner, type Reservation } from "../helpers/remote.js";
import { choosePlace } from "../helpers/placement.js";
import type { CommandStage } from "../config/schema.js";
import { containerCpus, stageBudgetMb, stageKey, stageStats, type StageStats } from "./stage-stats.js";
import { assignFiles, crossFiles, groupOf, MAX_SHARDS, median, parseTestList, reportTimes, planGroup, readShardReport, shardCpus, writeInside, type GroupLayout, type PlaceCost, type ShardPlan } from "./shards.js";
import { placeKey, shardStats, type ShardStats } from "./shard-stats.js";
import { DEFAULT_SPEED, helperFinishMs } from "../helpers/placement.js";
import { run as runProcess } from "./run.js";
import { commandEnv } from "../stages/command.js";
import type { ShardRun, SplitRun, StepRun } from "./runs.js";

/** How often the memory of the running command stages is measured. */
const MEMORY_SAMPLE_MS = 5_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** The cores a stage keeps busy before it was measured (its processor time is learned from its first run). */
const DEFAULT_STAGE_CORES = 1;
/** The cores one shard keeps busy before any shard of its stage was measured: test runners start several workers. */
const DEFAULT_SHARD_CORES = 2;

/** The most a split stage's list command may print (stdout and stderr): far above any real list of test files. */
const LIST_MAX_BYTES = 16 * 1024 * 1024;
/** A stage waiting for room here asks this often whether a helper would finish it sooner now. */
const PLACE_RECHECK_MS = 3_000;

/** How many times a final status (success, failure, error) is posted before it is given up. */
const FINAL_STATUS_ATTEMPTS = 3;
/** The pause before the second attempt of a final status; the third waits twice as long. */
const STATUS_RETRY_MS = 2_000;

/** Why a head is checked again when GitHub's refs/pull/N/head had not caught up with it yet. */
export const REF_LAG_REASON = "refs/pull/N/head lagged behind the head";
/** How long that second check waits for GitHub to update the ref. */
const REF_LAG_DELAY_MS = 30_000;

/** How many times the merge gate reads the pull request or the base branch before it gives up. */
const GATE_READ_ATTEMPTS = 3;
const GATE_RETRY_MS = 3_000;

/**
 * Why a job was stopped from outside. `withdrawn`: the pull request was closed, turned into a draft
 * or moved off the base branch: there is nothing left to merge.
 */
export type AbortReason = "superseded" | "cancelled" | "shutdown" | "withdrawn";

/** The run's status once it was stopped for `reason`. */
const stoppedStatus = (reason: AbortReason): RunRecord["status"] =>
  reason === "superseded" ? "superseded" : reason === "cancelled" ? "cancelled" : reason === "withdrawn" ? "stale" : "error";

export type ExecutorDeps = {
  env: Env;
  runs: RunStore;
  redact: (text: string) => string;
  /** Stored API keys of the AI providers (review stages only). */
  aiKey?: (providerId: string) => string | undefined;
  /** Queues the same head again after the job (the base branch moved), after `delayMs` when given. */
  requeue: (job: Job, why: string, delayMs?: number) => void;
  /**
   * Offers the pull request's head as GitHub has it now, when it is not the head this job was for
   * (the job found itself stale): it is queued when it is eligible and not queued yet.
   */
  offer?: (pr: PullRequestSummary, why: string) => void;
  /** Overridable for tests. */
  stageRunner?: (ctx: StageContext, stage: Stage) => Promise<StageOutcome>;
  /** Makes and drops the repository's databases (src/core/databases.ts). */
  databases?: DatabaseOps;
  github?: Partial<GitHubOps>;
  /** Stops what pull request code left running and checks the slot's ports (src/core/processes.ts); none when left out. */
  processes?: ProcessReaper;
  /** Used by the bot after a job, not here: keeps a repository's cache folder under its limit (src/core/repo-cache.ts). */
  pruneCache?: typeof pruneRepoCache;
  /** Used by the bot, not here: deletes the clone and the cache folder of a repository removed from the configuration. */
  removeRepoFiles?: (env: Env, repo: string, idle: () => boolean) => Promise<boolean>;
  /** The pool every command stage takes its room from (src/core/stage-slots.ts); the process's one when left out. */
  stageSlots?: ReviewSlots;
  /** The learned time and memory of command stages (src/core/stage-stats.ts); the process's one when left out. */
  stageStats?: StageStats;
  /** How often the memory of running command stages is measured; for tests. */
  memorySampleMs?: number;
  /** The cores here (the container's processor quota); for tests. */
  hereCores?: () => number;
  /** Helpers that can run command stages (src/helpers/remote.ts); none when left out. */
  remote?: RemoteRunner;
  /** When the stages running here are expected to end (src/core/stage-slots.ts); the process's one when left out. */
  localEnds?: LocalEnds;
  /** How often a stage waiting for room here asks again where it finishes sooner; for tests. */
  placeRecheckMs?: number;
  /** What split stages learned (src/core/shard-stats.ts); the process's one when left out. */
  shardStats?: ShardStats;
  /** Runs a split stage's list command; for tests. */
  listRunner?: typeof runProcess;
  /** The pause before a failed final status is posted again; for tests. */
  statusRetryMs?: number;
  /**
   * The repository (undefined once removed) and the settings as they are now. The merge gate reads
   * them again right before merging: merging turned off, a repository disabled, a label renamed or
   * a stage turned on while the run ran apply to it. The job's copies when left out.
   */
  current?: () => { repo: RepoConfig | undefined; settings: Settings };
  /** The pause before a failed read of the merge gate is tried again; for tests. */
  gateRetryMs?: number;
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

/** What is free here when the split stages of a group are planned, the same for all of them (src/core/shards.ts planGroup). */
type HereRoom = {
  /** Rooms free here now. */
  freeHere: number;
  /** Rooms here the plan may use: the free ones, then ones that wait `waitMs` for the first stage here to end. */
  capacity: number;
  waitMs: number;
  /** The cores the stages running here keep busy. */
  busy: number;
};
/** A split stage of a group, waiting for its group's plan: its tests, and its places once what is free is known. */
type GroupEntry = { totalMs: number; maxShards: number; memoryMb: number; placesFor: (room: HereRoom) => { places: PlaceCost[]; counted: NonNullable<SplitRun["places"]> } };
/** A split stage's part of its group's plan. */
type Joined = {
  plan: ShardPlan;
  counted: NonNullable<SplitRun["places"]>;
  room: HereRoom;
  /** Places it could use, and the shards of the group's other stages (they took some of them). */
  free: number;
  others: number;
  /** The group's shards per computer (here, helper:<id>), every stage of it. */
  perComputer: Map<string, number>;
  group?: { stages: string[]; plannedMs: number; layouts: GroupLayout[] };
  /** When the plan was made: its times count from then, the stage's from its start. */
  plannedAt: number;
};

/** The ten ports of a slot (see slotPort). */
const slotPorts = (slot: number) => Array.from({ length: 10 }, (_, i) => slotPort(slot, i));

/**
 * The port numbers `n` of REVIEWBOT_PORT_<n> (1…size) the shards running here hold: each takes one no
 * other shard of the run here holds, whatever its stage, and gives it back when it ends. With all
 * taken, the next waits for one.
 */
export function portPool(size: number) {
  const free = Array.from({ length: size }, (_, i) => i + 1);
  const waiting: ((n: number) => void)[] = [];
  return {
    acquire(signal: AbortSignal): Promise<number> {
      if (signal.aborted) return Promise.reject(signal.reason);
      const n = free.shift();
      if (n !== undefined) return Promise.resolve(n);
      return new Promise((resolve, reject) => {
        const take = (k: number) => {
          signal.removeEventListener("abort", onAbort);
          resolve(k);
        };
        const onAbort = () => {
          const at = waiting.indexOf(take);
          if (at >= 0) waiting.splice(at, 1);
          reject(signal.reason);
        };
        waiting.push(take);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    release(n: number): void {
      const next = waiting.shift();
      if (next) return next(n);
      free.push(n);
      free.sort((a, b) => a - b);
    },
  };
}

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
  const slots = deps.stageSlots ?? stageSlots;
  const ends = deps.localEnds ?? localEnds;
  const stats = deps.stageStats ?? stageStats;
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
    stages: stages.map((s) => ({ id: s.id, name: stageLabel(s), kind: s.kind, group: s.group, state: "pending", description: "Waiting" })),
    attempt: deps.runs.nextAttempt(job.repo, job.number),
  };
  const save = () => deps.runs.save(run);
  const instance = (db: Database, stageId?: string): Instance => ({ ...db, name: databaseName(job.repo, job.number, db.id, stageId) });
  const jobLog = (text: string) => deps.runs.appendLog(run.id, "job", `[${new Date().toISOString()}] ${text}\n`);
  const targetUrl = settings.publicUrl ? `${settings.publicUrl.replace(/\/$/, "")}/#/runs/${run.id}` : undefined;
  /**
   * The commit statuses of each context go out one after another, in the order they were asked for:
   * a gh call started earlier can end later, and a progress status landing after the stage's final
   * one would leave the context pending for good. A final status is tried again a few times (a
   * GitHub hiccup must not leave it pending); a progress status is not, and one that says what the
   * last one said is not posted again. A failure is logged; the run goes on.
   */
  const chains = new Map<string, Promise<void>>();
  const asked = new Map<string, string>();
  /** How many statuses each context was asked for: a progress whose turn comes after a newer one was asked is skipped. */
  const askedCount = new Map<string, number>();
  const post = async (stageId: string, state: CommitState, text: string, seq: number) => {
    // GitHub slow or down: only the latest progress matters, so older ones do not queue up behind it.
    if (state === "pending" && askedCount.get(stageId) !== seq) return;
    const attempts = state === "pending" ? 1 : FINAL_STATUS_ATTEMPTS;
    for (let attempt = 1; ; attempt++) {
      try {
        await gh.setStatus(job.repo, job.sha, statusContext(stageId), state, deps.redact(text), targetUrl);
        return;
      } catch (error) {
        if (attempt >= attempts) {
          jobLog(`status ${stageId} failed: ${deps.redact(errorMessage(error))}`);
          return;
        }
        await sleep((deps.statusRetryMs ?? STATUS_RETRY_MS) * attempt);
      }
    }
  };
  const status = (stageId: string, state: CommitState, text: string): Promise<void> => {
    const said = `${state}:${text}`;
    if (state === "pending" && asked.get(stageId) === said) return chains.get(stageId) ?? Promise.resolve();
    asked.set(stageId, said);
    const seq = (askedCount.get(stageId) ?? 0) + 1;
    askedCount.set(stageId, seq);
    const next = (chains.get(stageId) ?? Promise.resolve()).then(() => post(stageId, state, text, seq));
    chains.set(stageId, next);
    return next;
  };
  const statusAll = (state: CommitState, text: string) => Promise.all(stages.map((s) => status(s.id, state, text)));
  /** Resolves when every status asked for so far has been posted (or given up). */
  const statusesPosted = async () => {
    while ([...chains.values()].length) {
      const pending = [...chains.values()];
      await Promise.all(pending);
      if ([...chains.values()].every((c, k) => c === pending[k])) return;
    }
  };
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
   * failed, and every finding of a review as one list. Everything is redacted;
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
    reason === "superseded"
      ? "Superseded by a newer commit"
      : reason === "cancelled"
        ? "Cancelled by admin"
        : reason === "withdrawn"
          ? "Not checked: the pull request was closed, turned into a draft or moved off the base branch"
          : "Interrupted: ReviewBot stopped; runs again on start";

  /**
   * refs/pull/N/head named another commit than this job's. The pull request as GitHub has it now
   * says why, so no head is left unchecked: its head is this one (the ref had not caught up yet: it is
   * checked again shortly, once), or another one (offered to the queue: a stale scan result or an old
   * event may have queued this head after it, or the branch went back to an earlier commit).
   */
  const staleHead = async (): Promise<RunRecord> => {
    let current: PullRequestSummary | null = null;
    try {
      current = await gh.getPullRequest(job.repo, job.number);
    } catch (error) {
      jobLog(`the pull request could not be read after a stale test merge: ${deps.redact(errorMessage(error))}`);
    }
    // Unread, the head may well be this one: it is tried again like a lagging ref, never called changed.
    if (!current) {
      if (job.reason !== REF_LAG_REASON) {
        void statusAll("pending", "The pull request could not be read; checking again shortly");
        deps.requeue(job, REF_LAG_REASON, REF_LAG_DELAY_MS);
        return finish("stale", "The test merge was stale and the pull request could not be read; queued to check again");
      }
      void statusAll("error", "Not checked: the pull request could not be read; rerun_pr checks it again");
      return finish("stale", "The test merge was stale and the pull request still could not be read");
    }
    if (current.headSha === job.sha) {
      if (job.reason !== REF_LAG_REASON) {
        void statusAll("pending", "GitHub had not updated the pull request yet; checking again shortly");
        deps.requeue(job, REF_LAG_REASON, REF_LAG_DELAY_MS);
        return finish("stale", "GitHub's refs/pull/N/head lagged behind this head; queued to check again");
      }
      void statusAll("error", "GitHub did not update refs/pull/N/head to this head; rerun_pr checks it again");
      return finish("stale", "GitHub's refs/pull/N/head still lagged behind this head");
    }
    // Not left pending: this head is not the one to check.
    void statusAll("error", "Not checked: the pull request's head changed");
    deps.offer?.(current, "head changed before a check started");
    return finish("stale", "The pull request's head changed before the run started");
  };

  save();
  jobLog(`checking ${job.repo}#${job.number} @ ${shortSha(job.sha)} (${job.reason}) in slot ${job.slot ?? 0}; stages: ${stages.map((s) => `${s.id}(${s.group})`).join(", ") || "none"}`);
  if (!stages.length) {
    await statusAll("error", "No stages are configured");
    return finish("error", "No stages are configured for this repository");
  }

  const trees: string[] = [];
  const procs = deps.processes ?? noReaper;
  /** The highest memory measured per command stage of this run, in MB. */
  const peaks = new Map<string, number>();
  /** The processor time of the command stages and shards of this run, by process tag. */
  const meter = new CpuMeter();
  let sampler: NodeJS.Timeout | null = null;
  /** Stops the processes with this tag (prefix) that are still running, and says so in the log. */
  const stopLeft = async (prefix: string, log: (text: string) => void) => {
    try {
      const stopped = await procs.stopTagged(prefix);
      if (stopped.length) log(deps.redact(`\n[${new Date().toISOString()}] stopped ${stopped.length} process${stopped.length > 1 ? "es" : ""} left running: ${describeProcs(stopped)}\n`));
    } catch (error) {
      jobLog(`could not stop the processes left running: ${errorMessage(error)}`);
    }
  };
  const freeSlotPorts = async (slot: number, log: (text: string) => void) => {
    try {
      const stopped = await procs.freePorts(slotPorts(slot));
      if (stopped.length) log(deps.redact(`\n[${new Date().toISOString()}] stopped ${stopped.length} process${stopped.length > 1 ? "es" : ""} that still listened on the ports of slot ${slot}: ${describeProcs(stopped)}\n`));
    } catch (error) {
      jobLog(`could not free the ports of slot ${slot}: ${errorMessage(error)}`);
    }
  };
  // Databases (src/core/databases.ts): the run's, made once when the first stage that uses them
  // starts (a run that starts none of them, such as a retry of only an AI review, makes none), and
  // dropped in `finally` whatever happened; a stage's own ones around that stage.
  const runDatabases = repo.databases.filter((db) => stages.some((s) => databaseMode(s, db.id) === "run"));
  /** Databases whose making started (a failed one may exist): each is dropped. */
  const runMade: Instance[] = [];
  /** The making of the run's databases, started by the first stage that needs them: why it failed, or null. */
  let runDatabasesReady: Promise<string | null> | null = null;
  /** The stages waiting for the run's databases: each shows how the making goes. */
  const waitingForDatabases = new Set<StageContext>();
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
        await dbOps().create(db.kind, db.name, signal, progress, { createDatabases: db.createDatabases });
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
        const dropped = await dbOps().drop(db.kind, db.name);
        if (dropped === false) jobLog(`database ${db.name} was not dropped: its server is not running (dropped at the next start)`);
        else log(`[${new Date().toISOString()}] database ${db.id}: dropped ${db.name}\n`);
      } catch (error) {
        jobLog(`database ${db.name} may be left behind (dropped at the next start): ${deps.redact(errorMessage(error))}`);
      }
    }
  };
  /**
   * The run's databases for a stage that uses them: made by the first such stage, the ones starting
   * meanwhile wait for the same making. Returns why it failed (an error of each stage that needs
   * them), or null.
   */
  const runDatabasesFor = async (ctx: StageContext): Promise<string | null> => {
    waitingForDatabases.add(ctx);
    try {
      if (runDatabasesReady) {
        if (run.databases?.state === "running") void ctx.progress(run.databases.description);
        return await runDatabasesReady;
      }
      runDatabasesReady = (async () => {
        const list = runDatabases.map((db) => instance(db));
        run.databases = { names: list.map((x) => x.name), state: "running", description: "Making the databases", startedAt: Date.now() };
        save();
        let said = "";
        const progress = (text: string) => {
          if (text === said) return;
          said = text;
          run.databases!.description = text;
          save();
          for (const waiting of waitingForDatabases) void waiting.progress(text);
        };
        progress("Making the databases");
        const failed = await makeDatabases(list, runMade, jobSignal, progress, (text) => deps.runs.appendLog(run.id, "job", text));
        Object.assign(run.databases, { state: failed ? "error" : "success", description: failed ?? "Ready", finishedAt: Date.now() });
        save();
        return failed;
      })();
      return await runDatabasesReady;
    } finally {
      waitingForDatabases.delete(ctx);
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
    void statusAll("pending", `Preparing the test merge with ${repo.baseBranch}`);
    const target = await gh.testMerge(deps.env, repo, job);
    if (target.kind === "stale") {
      // It never checked anything: the next check of the pull request takes its number.
      delete run.attempt;
      return await staleHead();
    }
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
    // A reading of /proc that failed (pull request code can kill its reader) is logged: the check of
    // the slot's ports below still decides whether the run can use the slot.
    try {
      const leftovers = await procs.stopTagged(slotTagPrefix(slot));
      if (leftovers.length) jobLog(deps.redact(`stopped ${leftovers.length} process${leftovers.length > 1 ? "es" : ""} an earlier run in slot ${slot} left running: ${describeProcs(leftovers)}`));
    } catch (error) {
      jobLog(`could not stop what an earlier run in slot ${slot} left running: ${errorMessage(error)}`);
    }
    // Then whatever of runner or reviewer still listens on the slot's ports, tagged or not.
    // freeSlotPorts (defined above, next to the stage's own port cleanup) catches a failed /proc
    // reader and logs "could not free the ports of slot N", so busyPorts below still decides.
    await freeSlotPorts(slot, jobLog);
    const busy = await procs.busyPorts(slotPorts(slot));
    if (busy.length) {
      // The command line stays in the job log (redacted): the error goes to GitHub, and a command line can hold anything.
      for (const b of busy) if (b.command) jobLog(deps.redact(`port ${b.port} is held by pid ${b.pid}: ${b.command.slice(0, 200)}`));
      const what = busy.map((b) => `${b.port}${b.pid !== undefined ? ` (pid ${b.pid})` : ""}`).join(", ");
      throw new Error(`port${busy.length > 1 ? "s" : ""} ${what} of slot ${slot} still in use by a process that is not this run's; stop it and check again`);
    }
    // Not awaited: each context's statuses keep their order, and the first stage need not wait for GitHub.
    void statusAll("pending", "Waiting for earlier stages");

    // The memory of the command stages, by their process tags (a server in a session of its own counts too).
    const tagPrefix = runTagPrefix(slot, run.id);
    sampler = setInterval(() => {
      // A stage split into shards: its shards here, each by its own tag.
      if (!run.stages.some((s, i) => stages[i].kind === "command" && ((s.state === "running" && s.slotAt) || s.shards?.some((r) => r.state === "running" && r.slotAt)))) return;
      try {
        // One reading of /proc for both, when the reaper can.
        const sample = procs.sampleByTag ? procs.sampleByTag(tagPrefix) : { memory: procs.memoryByTag(tagPrefix), cpu: procs.cpuByTag?.(tagPrefix) };
        for (const [tag, mb] of sample.memory) {
          const id = tag.slice(tagPrefix.length);
          if (mb > (peaks.get(id) ?? 0)) peaks.set(id, mb);
        }
        if (sample.cpu) meter.add(sample.cpu);
      } catch {
        // A measurement only: /proc could not be read this time.
      }
    }, deps.memorySampleMs ?? MEMORY_SAMPLE_MS);
    sampler.unref?.();
    /**
     * Reads the processor time of a tag now (a full reading of the run's processes), for the steps'
     * processor time. A measurement only: when /proc cannot be read it gives what was counted so far,
     * and never throws, so a stage's cleanup after it always runs.
     */
    const cpuNow = (tag: string) => () => {
      try {
        if (procs.cpuByTag) meter.add(procs.cpuByTag(tagPrefix));
      } catch {
        // Counted from the readings before.
      }
      return meter.total(tag);
    };

    // The stages.
    const controllers = stages.map(() => new AbortController());
    const onJobAbort = () => controllers.forEach((c) => c.abort(jobSignal.reason));
    jobSignal.addEventListener("abort", onJobAbort, { once: true });
    const states = () => run.stages.map((s) => s.state);
    let firstFailure: string | null = null;
    // The shards here of every split stage of the run share the slot's nine numbered ports.
    const shardPorts = portPool(9);

    // Incremental retries (src/core/retry.ts): a review stage reviews its batches that failed in the
    // last report first. The stages run in their groups either way, and every stage has to pass on
    // this head before anything merges.
    let focus: Focus | null = null;
    if (retries) {
      try {
        focus = planFocus(stages, parseMarker(await gh.lastReport(job.repo, job.number)), workflow);
      } catch (error) {
        jobLog(`last report not read, everything runs: ${deps.redact(errorMessage(error))}`);
      }
    }
    /**
     * The files of the batches that failed last time, of a review stage that reviews them first; when
     * they pass, it goes on with its other batches at once, in the same stage run (src/stages/review/review.ts).
     */
    const retried = (id: string) => focus?.files.get(id);

    // The split stages of a group are planned together (src/core/shards.ts planGroup): each lists its
    // test files, then waits until every split stage of its group still running has listed too, and
    // one plan deals the places free then between them, so the group ends as soon as it can.
    const groupWaiting = new Map<number, Map<number, { entry: GroupEntry; resolve: (j: Joined) => void; reject: (e: unknown) => void }>>();
    /** The split stages done with their group's plan: planned, or ended before it. */
    const groupDone = new Set<number>();
    const settleGroup = (group: number) => {
      const waiting = groupWaiting.get(group);
      if (!waiting?.size) return;
      const missing = stages.some((s, k) => s.group === group && s.kind === "command" && s.split && run.stages[k].state === "running" && !waiting.has(k) && !groupDone.has(k));
      if (missing) return;
      groupWaiting.delete(group);
      const members = [...waiting.entries()].sort((a, b) => a[0] - b[0]);
      for (const [k] of members) groupDone.add(k);
      try {
        const usage = slots.usage();
        const budgetMb = stageBudgetMb(settings.stageMemoryBudgetMb);
        let freeHere = Math.max(0, stageCount(settings.maxParallelStages) - usage.batches);
        // Counted at the largest shard of them: a room here must hold any of them.
        const memoryMb = Math.max(0, ...members.map(([, m]) => m.entry.memoryMb));
        if (memoryMb > 0) freeHere = Math.min(freeHere, Math.floor(Math.max(0, budgetMb - usage.usedMb) / memoryMb));
        // Every stage gets a place: past the rooms free now, rooms that wait for the first stage here to end.
        const most = members.reduce((a, [, m]) => a + Math.max(1, Math.min(MAX_SHARDS, Math.floor(m.entry.maxShards))), 0);
        const capacity = Math.max(members.length, Math.min(freeHere, most));
        const free = Math.min(freeHere, capacity);
        const waitMs = free < capacity ? ends.freeInMs() : 0;
        // Waiting for room: the stage that ends first takes its cores with it.
        const coresNow = slots.coresInUse();
        const busy = round2(free > 0 ? coresNow : Math.max(0, coresNow - coresNow / Math.max(1, usage.batches)));
        const room: HereRoom = { freeHere: free, capacity, waitMs, busy };
        const built = members.map(([k, m]) => ({ k, m, ...m.entry.placesFor(room) }));
        const planned = planGroup(built.map((b) => ({ id: stages[b.k].id, totalMs: b.m.entry.totalMs, places: b.places, maxShards: b.m.entry.maxShards })));
        const perComputer = new Map<string, number>();
        let total = 0;
        for (const p of Object.values(planned.plans))
          for (const s of p.shards) {
            perComputer.set(groupOf(s.place), (perComputer.get(groupOf(s.place)) ?? 0) + 1);
            total++;
          }
        // The plan's times count from now; the group's from when its first stage started (listing and waiting count).
        const plannedAt = Date.now();
        const groupStart = Math.min(...members.map(([k]) => run.stages[k].startedAt ?? plannedAt));
        const group = members.length > 1 ? { stages: members.map(([k]) => stages[k].id), plannedMs: planned.finishMs + Math.max(0, plannedAt - groupStart), layouts: planned.layouts } : undefined;
        if (group) jobLog(`group ${stages[members[0][0]].group}: ${group.stages.join(" + ")} planned together, ending in ~${Math.round(planned.finishMs / 1000)} s: ${group.stages.map((id) => `${id} ${planned.plans[id].shards.length}`).join(", ")} shards`);
        for (const b of built) {
          const plan = planned.plans[stages[b.k].id];
          b.m.resolve({ plan, counted: b.counted, room, free: b.places.length, others: total - plan.shards.length, perComputer, plannedAt, ...(group ? { group } : {}) });
        }
      } catch (error) {
        for (const [, m] of members) m.reject(error);
      }
    };
    /** Plans split stage i with the other split stages of its group (settleGroup); `onWait` while they still list. */
    const planInGroup = (i: number, entry: GroupEntry, signal: AbortSignal, onWait: () => void) =>
      new Promise<Joined>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const group = stages[i].group;
        const waiting = groupWaiting.get(group) ?? new Map<number, { entry: GroupEntry; resolve: (j: Joined) => void; reject: (e: unknown) => void }>();
        groupWaiting.set(group, waiting);
        const onAbort = () => {
          if (!waiting.delete(i)) return;
          groupDone.add(i);
          reject(signal.reason);
          settleGroup(group);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const off = () => signal.removeEventListener("abort", onAbort);
        waiting.set(i, { entry, resolve: (j) => (off(), resolve(j)), reject: (e) => (off(), reject(e)) });
        settleGroup(group);
        if (groupWaiting.get(group) === waiting && waiting.has(i)) onWait();
      });
    /** A split stage that ended (or got its plan): the others of its group no longer wait for it. */
    const leaveGroup = (i: number) => {
      if (groupDone.has(i)) return;
      groupDone.add(i);
      settleGroup(stages[i].group);
    };

    const start = (i: number, tick: () => void) => {
      const stage = stages[i];
      const record = run.stages[i];
      record.state = "running";
      record.startedAt = Date.now();
      delete record.finishedAt;
      delete record.slotAt;
      record.description = "Starting";
      save();
      jobLog(`stage ${stage.id} started`);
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
        // The step does not wait for GitHub (src/stages/command.ts awaits this before each step).
        // Nothing after the stage's end: a late progress (a shard, a helper) never follows its final status.
        progress: async (description) => {
          if (record.state !== "running") return;
          record.description = description;
          save();
          void status(stage.id, "pending", description);
        },
        detail: (detail) => {
          Object.assign(record, structuredClone(detail));
          save();
        },
        aiKey: (id) => aiKeys.get(id),
        redact: deps.redact,
        ...(stage.kind === "command" ? { processTag: processTag(stageJob!.slot, run.id, stage.id) } : {}),
        focus: retried(stage.id) ? { files: retried(stage.id) } : undefined,
      };
      /** Runs the stage on a helper; null when the helper dropped it (then it runs here). */
      const runOnHelper = async (h: RemoteCandidate, usualMs: number | null, reservation: Reservation): Promise<StageOutcome | null> => {
        const remote = deps.remote!;
        record.where = { helperId: h.id, helper: h.name };
        record.slotAt = Date.now();
        save();
        await ctx.progress(`Sending to ${h.name}`);
        const r = await remote.run(h.id, {
          reservation,
          runId: run.id,
          generation: run.stages.filter((s) => isFinished(s.state)).length,
          job: stageJob!,
          repo,
          stage: stage as CommandStage,
          tree: ctx.tree,
          signal: controllers[i].signal,
          handlers: {
            log: ctx.log,
            progress: (text) => void ctx.progress(text),
            steps: (steps) => ctx.detail({ steps }),
            started: () => void ctx.progress(`Running on ${h.name}`),
          },
        });
        if (r.lost && !controllers[i].signal.aborted) {
          // The helper is gone or could not run it: it runs again here, and what it did there counts for nothing.
          ctx.log(`\n[${new Date().toISOString()}] ${h.name}: ${r.description}; it runs again here, and what it did there is not used\n`);
          // The place it held there, for the Today strip of the Helpers page.
          record.where = { helperId: h.id, helper: h.name, fellBack: r.description, ...(record.slotAt ? { sentAt: record.slotAt } : {}), droppedAt: Date.now() };
          delete record.slotAt;
          save();
          await ctx.progress(`${h.name} dropped it; running it here`);
          return null;
        }
        if (r.state === "success" && r.runMs && usualMs) remote.learn(h.id, usualMs, r.runMs);
        if (r.state === "success" || r.state === "failure") return { state: r.state, description: `${r.description} (on ${h.name})` };
        return { state: "failure", description: r.description };
      };
      /**
       * A stage split into shards (src/core/shards.ts): lists its test files, plans the shards over the
       * places free now (here, helpers), deals the files, runs every shard (each with its room here or
       * on a helper, its own databases when the stage has own ones) and checks each shard's report.
       */
      const runSplit = async (stage: CommandStage, split: NonNullable<CommandStage["split"]>): Promise<StageOutcome> => {
        const signal = controllers[i].signal;
        const key = stageKey(job.repo, stage.id);
        const learned = deps.shardStats ?? shardStats;
        const slot = stageJob!.slot;
        // 1. The test files: the list command, once, here, as the runner.
        await ctx.progress("Listing the test files");
        ctx.log(`\n━━ List the test files ━━\n$ ${split.list}\n`);
        // Pull request code prints it: past LIST_MAX_BYTES it is stopped, so it cannot fill the bot's memory.
        const listStop = new AbortController();
        const stopList = () => listStop.abort();
        signal.addEventListener("abort", stopList, { once: true });
        // Stopped while its progress status was posted: the list command does not start.
        if (signal.aborted) listStop.abort();
        let listBytes = 0;
        const listed = await (deps.listRunner ?? runProcess)("sh", ["-c", split.list], {
          cwd: ctx.tree,
          env: commandEnv(ctx, ctx.tree, { env: {} }),
          timeoutMs: 10 * 60_000,
          signal: listStop.signal,
          keepAll: true,
          onOutput: (chunk) => {
            listBytes += Buffer.byteLength(chunk);
            if (listBytes > LIST_MAX_BYTES) listStop.abort();
          },
          ...(deps.env.dropPrivileges ? { uid: deps.env.runnerUid, gid: deps.env.runnerGid } : {}),
        });
        signal.removeEventListener("abort", stopList);
        if (listed.stderr) ctx.log(listed.stderr.slice(-8000));
        if (listBytes > LIST_MAX_BYTES) return { state: "failure", description: `The list command printed more than ${LIST_MAX_BYTES / 1024 / 1024} MB` };
        if (listed.aborted) return { state: "failure", description: "Cancelled while listing the test files" };
        if (listed.timedOut || listed.code !== 0) return { state: "failure", description: `Listing the test files failed (${listed.timedOut ? "timed out" : `exit ${listed.code}`})` };
        let files: string[];
        try {
          files = parseTestList(listed.stdout);
        } catch (error) {
          return { state: "failure", description: errorMessage(error) };
        }
        ctx.log(`${files.length} test file${files.length === 1 ? "" : "s"}\n`);

        // 2. The places free now and what each costs (learned from earlier shards, else guessed).
        learned.listed(key, files);
        const times = learned.fileTimes(key, files);
        const known = times.map((t) => t.ms).filter((ms): ms is number => ms !== null);
        // The stage's usual time is the whole stage's (its key); one shard's memory and time are under shardKey.
        const shardKey = `${key}--shards`;
        const estimate = stats.estimate(shardKey);
        const totalMs = known.length ? Math.round(known.reduce((a, b) => a + b, 0) + (files.length - known.length) * median(known)) : (stats.estimate(key).durationMs ?? 5 * 60_000);
        const hereLearned = learned.place(key, "here");
        const hereSetup = hereLearned.setupMs ?? 30_000;
        const budgetMb = stageBudgetMb(settings.stageMemoryBudgetMb);
        const hereCores = (deps.hereCores ?? containerCpus)();
        const wantsHere = learned.wants(key, "here") ?? estimate.cores ?? DEFAULT_SHARD_CORES;
        const request = { memoryMb: estimate.memoryMb, budgetMb, maxBatches: stageCount(settings.maxParallelStages), cores: wantsHere };
        // The shards here share its cores with each other and with the stages running here now (src/core/shards.ts).
        const alphaHere = learned.alpha(key, "here");
        let remote = deps.remote && mayRunRemotely(stage, repo, totalMs) ? deps.remote : null;
        let depsKey: string | null = null;
        try {
          depsKey = remote ? remote.depsKey(ctx.tree, depsScope(repoDir(deps.env, job.repo), job.repo, job.number, stageJob!.mergeSha, run.stages.filter((s) => isFinished(s.state)).length)) : null;
        } catch (error) {
          ctx.log(`[${new Date().toISOString()}] not on a helper: ${errorMessage(error)}\n`);
          remote = null;
        }
        /**
         * Its places, once the group's split stages have all listed their files (`room`: what is free
         * here then, the same for all of them): every room here and on each helper, the k-th room of a
         * computer being the same room for every stage of the group (src/core/shards.ts planGroup).
         */
        const placesFor = (room: HereRoom) => {
          const places: PlaceCost[] = [];
          const { freeHere, capacity, waitMs, busy: busyHere } = room;
          // The rooms free here now; past them, ones that wait for the first stage here to end.
          for (let k = 0; k < capacity; k++) places.push({ place: { kind: "here" }, factor: 1, overheadMs: hereSetup + (k >= freeHere ? waitMs : 0), cores: hereCores, wants: wantsHere, busy: busyHere, alpha: alphaHere });
          const counted: NonNullable<SplitRun["places"]> = [
            { where: "here", rooms: Math.min(freeHere, capacity), factor: 1, setupMs: hereSetup, sendMs: null, ...(freeHere < capacity && waitMs ? { waitMs } : {}), measured: hereLearned.measured, cores: hereCores, wants: round2(wantsHere), busy: busyHere, alpha: alphaHere },
          ];
          const helpers = remote ? remote.candidates(repo, depsKey) : [];
          const sizes = remote ? remote.sizes(job.repo) : { bundle: 0, deps: 0 };
          for (const h of helpers) {
            const there = learned.place(key, placeKey({ kind: "helper", id: h.id }));
            const factor = there.factor ?? h.speed ?? DEFAULT_SPEED;
            const sendMs = there.sendMs ?? helperFinishMs(h, 0, sizes.bundle, sizes.deps);
            const setupMs = there.setupMs ?? hereSetup * factor;
            const rooms = Math.max(0, h.room ?? 1);
            const helperKey = placeKey({ kind: "helper", id: h.id });
            const alpha = learned.alpha(key, helperKey);
            const wants = learned.wants(key, helperKey) ?? wantsHere;
            // What runs there already: each stage counted at the cores of a stage not measured.
            const busy = (h.running ?? 0) * DEFAULT_STAGE_CORES;
            const cores = h.cores;
            // Its shards share one sending of the workspace (the helper downloads it once).
            for (let r = 0; r < rooms; r++) places.push({ place: { kind: "helper", id: h.id, name: h.name }, factor, overheadMs: sendMs + setupMs, sendMs, ...(cores ? { cores, wants, busy, alpha } : {}) });
            counted.push({ where: h.name, helperId: h.id, rooms, factor: round2(factor), setupMs: Math.round(setupMs), sendMs: Math.round(sendMs), measured: there.measured, ...(cores ? { cores, wants: round2(wants), busy, alpha } : {}) });
          }
          return { places, counted };
        };
        // The group's other split stages list their files too: the places are dealt between them all at once.
        const joined = await planInGroup(i, { totalMs, maxShards: split.maxShards, memoryMb: estimate.memoryMb, placesFor }, signal, () => void ctx.progress("Waiting for the group's other stages to list their test files"));
        const { plan, counted, room } = joined;
        // A few files swap between the helpers and here, so each helper's factor is measured (src/core/shards.ts crossFiles).
        const dealt = crossFiles(assignFiles(times, plan.shards.map((s) => s.share)), plan.shards.map((s) => s.place.place.kind === "helper"), times);
        const shards = plan.shards.map((s, k) => ({ ...s, files: dealt[k].files })).filter((s) => s.files.length);
        const n = shards.length;
        // Its room on a helper is taken in this same tick, as for a whole stage.
        const label = stage.name || stage.id;
        const reservations = shards.map((s, k) => (s.place.place.kind === "helper" ? remote!.reserve(s.place.place.id, { repo: job.repo, number: job.number, stage: `${label} ${k + 1}/${n}` }) : null));
        // The run page draws the planned times from the stage's start: the time it listed and waited for its group counts too.
        const before = Math.max(0, joined.plannedAt - (record.startedAt ?? joined.plannedAt));
        const records: ShardRun[] = shards.map((s, k) => ({ index: k + 1, state: "pending", description: "Waiting", share: Math.round(s.share * 1000) / 1000, files: s.files.length, plannedMs: s.plannedMs + before }));
        // Keyed by place ("here", "helper:<id>"): names need not be unique; the run page names them from `places`.
        const layouts = plan.layouts;
        record.split = { files: files.length, newFiles: files.length - known.length, plannedMs: plan.finishMs + before, unused: Math.max(0, Math.min(split.maxShards, joined.free - joined.others) - n), ...(known.length ? { medianMs: Math.round(median(known)) } : {}), places: counted, layouts, ...(joined.group ? { group: joined.group } : {}) };
        // The cores each shard may use: its computer's cores shared by the group's shards there (every split stage of it).
        const perPlace = joined.perComputer;
        // A helper that has not reported its cores gives none: its shards get no REVIEWBOT_SHARD_CPUS.
        const cpusOf = (s: (typeof shards)[number]): number | null => {
          const cores = s.place.place.kind === "here" ? (s.place.cores ?? hereCores) : s.place.cores;
          return cores ? shardCpus(cores, perPlace.get(groupOf(s.place)) ?? 1) : null;
        };
        record.shards = records;
        save();
        ctx.log(
          `split into ${n} shard${n === 1 ? "" : "s"}, planned to end together in ~${Math.round(plan.finishMs / 1000)} s: ` +
            shards.map((s, k) => `${k + 1}: ${s.place.place.kind === "helper" ? s.place.place.name : "here"} ${Math.round(s.share * 100)}% (${s.files.length} files)`).join(", ") +
            `; times as on a quiet computer; here ${hereCores} cores, ${room.busy} in use now, a shard wants ${round2(wantsHere)}` +
            `; tests wanting x times the cores of a place run x^alpha times as long (here alpha ${alphaHere})\n`
        );

        // 3. Each shard's files, and the stage as each shard runs it.
        const dir = `.reviewbot/shards`;
        const listRel = (k: number) => `${dir}/${stage.id}-${k}.txt`;
        const reportRel = (k: number) => split.report.replace(/\{shard\}/g, String(k));
        // The id of a split stage is at most 36 characters (src/config/schema.ts).
        const shardId = (k: number) => `${stage.id}--${k}`;
        try {
          for (const [k, s] of shards.entries()) writeInside(ctx.tree, listRel(k + 1), `${s.files.join("\n")}\n`);
        } catch (error) {
          for (const r of reservations) r?.release();
          return { state: "error", description: `could not write the shards' lists of test files: ${errorMessage(error)}` };
        }
        /** Shard k as it runs; `port`: the n of its REVIEWBOT_PORT_<n> (a helper runs it in a slot of its own: k). */
        const shardStage = (k: number, port = k): CommandStage => ({
          ...stage,
          id: shardId(k),
          split: undefined,
          steps: stage.steps.map((step) => ({
            ...step,
            env: { ...step.env, REVIEWBOT_SHARD: `${k}/${n}`, REVIEWBOT_SHARD_FILES: listRel(k), REVIEWBOT_SHARD_REPORT: reportRel(k), REVIEWBOT_SHARD_PORT: `\${REVIEWBOT_PORT_${port}}`, ...(cpusOf(shards[k - 1]) !== null ? { REVIEWBOT_SHARD_CPUS: String(cpusOf(shards[k - 1])) } : {}) },
          })),
        });
        // The step that runs the tests: the first that reads the list (else the last); the ones before it are setup.
        const reads = stage.steps.findIndex((s) => s.run.includes("REVIEWBOT_SHARD_FILES") || Object.values(s.env).some((v) => v.includes("REVIEWBOT_SHARD_FILES")));
        const index = reads >= 0 ? reads : stage.steps.length - 1;
        const testsAt = (steps: readonly StepRun[] | undefined) => {
          const first = steps?.[0]?.startedAt;
          const tests = steps?.[index]?.startedAt;
          const end = steps?.[index]?.finishedAt;
          return first !== undefined && tests !== undefined ? { setupMs: tests - first, testsMs: end !== undefined ? end - tests : undefined } : null;
        };
        const counts = () => {
          const done = records.filter((r) => r.state === "success").length;
          const running = records.filter((r) => r.state === "running").length;
          return `Shards: ${done} of ${n} passed${running ? `, ${running} running` : ""}`;
        };
        const stageStarted = record.startedAt ?? Date.now();
        // The first shard that fails stops the others: the stage cannot pass, so their rooms and databases go back.
        const shardStop = new AbortController();
        const stopShards = () => shardStop.abort();
        signal.addEventListener("abort", stopShards, { once: true });
        if (signal.aborted) shardStop.abort();
        const shardSignal = shardStop.signal;
        let stoppedBy = 0;

        /** The shards of this stage on each helper now, and the peak each of them has seen. */
        const onHelper = new Map<string, { now: number; peaks: Set<{ peak: number }> }>();
        const runShard = async (k: number): Promise<StageOutcome> => {
          const r = records[k - 1];
          const sStage = shardStage(k);
          const stream = shardId(k);
          const log = (text: string) => deps.runs.appendLog(run.id, stream, text);
          const tag = processTag(slot, run.id, sStage.id);
          r.state = "running";
          r.startedAt = Date.now();
          r.description = "Starting";
          save();
          const progress = async (text: string) => {
            r.description = text;
            save();
            await ctx.progress(counts());
          };
          const cpus = cpusOf(shards[k - 1]);
          if (cpus !== null) r.cpus = cpus;
          // Here: the cores wanted here during its tests (the rooms in use when they start and when
          // they end, each at the cores it keeps busy), and each step's processor time.
          const wanted: number[] = [];
          let track: ((steps: StepRun[]) => StepRun[]) | null = null;
          const shardCtx: StageContext = { ...ctx, signal: shardSignal, stage: sStage, log, progress, detail: (d) => {
            if (d.steps) {
              r.steps = track ? track(structuredClone(d.steps)) : structuredClone(d.steps);
              const tests = d.steps[index];
              if (track && tests?.startedAt !== undefined && wanted.length === 0) wanted.push(slots.coresInUse());
              if (track && tests?.finishedAt !== undefined && wanted.length === 1) wanted.push(slots.coresInUse());
            }
            save();
          }, processTag: tag };
          const reservation = reservations[k - 1];
          const place = shards[k - 1].place.place;
          // On a helper.
          if (place.kind === "helper" && reservation) {
            r.where = { helperId: place.id, helper: place.name };
            save();
            const sent = Date.now();
            let outcome: Awaited<ReturnType<RemoteRunner["run"]>>;
            // Its load there: the most shards of this stage running their tests on that helper at once
            // while its own tests ran (sending and setup do not count).
            const together = onHelper.get(place.id) ?? { now: 0, peaks: new Set<{ peak: number }>() };
            onHelper.set(place.id, together);
            const mine = { peak: 0 };
            let testing: "before" | "running" | "after" = "before";
            const leave = () => {
              if (testing !== "running") return;
              testing = "after";
              together.now--;
              together.peaks.delete(mine);
            };
            const onSteps = (steps: StepRun[]) => {
              const tests = steps[index];
              if (testing === "before" && tests?.startedAt !== undefined) {
                testing = "running";
                together.now++;
                together.peaks.add(mine);
                for (const p of together.peaks) p.peak = Math.max(p.peak, together.now);
              }
              if (tests?.finishedAt !== undefined) leave();
              shardCtx.detail({ steps });
            };
            try {
              await progress(`Sending to ${place.name}`);
              outcome = await remote!.run(place.id, {
                reservation,
                runId: run.id,
                generation: run.stages.filter((s) => isFinished(s.state)).length,
                job: stageJob!,
                repo,
                stage: sStage,
                tree: ctx.tree,
                signal: shardSignal,
                handlers: {
                  log,
                  progress: (text) => void progress(text),
                  steps: onSteps,
                  started: () => void progress(`Running on ${place.name}`),
                },
                shard: { files: [{ path: listRel(k), content: `${shards[k - 1].files.join("\n")}\n` }], report: reportRel(k) },
              });
            } finally {
              reservation.release();
              leave();
            }
            if (!(outcome.lost && !shardSignal.aborted)) {
              const measured = testsAt(r.steps);
              if (measured) Object.assign(r, measured);
              if (outcome.runMs) r.sendMs = Math.max(0, Date.now() - sent - outcome.runMs);
              if (outcome.state !== "success") return { state: outcome.state === "cancelled" ? "failure" : outcome.state, description: outcome.description };
              const report = new Map(Object.entries(outcome.files ?? {}));
              // The cores wanted there during its tests: what ran there when the stage was planned, and this stage's shards at once.
              const there = shards[k - 1].place;
              if (there.cores) Object.assign(r, { cores: there.cores, wanted: round2((there.busy ?? 0) + Math.max(1, mine.peak) * (there.wants ?? 0)) });
              const cpuMs = r.steps?.[index]?.cpuMs;
              if (cpuMs !== undefined) r.cpuMs = cpuMs;
              return checked(k, report, placeKey({ kind: "helper", id: place.id }), r.sendMs ?? null, `(on ${place.name})`);
            }
            log(`\n[${new Date().toISOString()}] ${place.name}: ${outcome.description}; it runs again here, and what it did there is not used\n`);
            r.where = { helperId: place.id, helper: place.name, fellBack: outcome.description, sentAt: sent, droppedAt: Date.now() };
            delete r.steps;
            save();
          }
          // Here: its room, its own databases, its steps.
          const estimateNow = stats.estimate(shardKey);
          // Counted at the cores it wants, as the plan counts it (not its share): what was wanted here
          // during its tests is then the same x the plan's slowdown is a function of.
          const req = { ...request, memoryMb: estimateNow.memoryMb, cores: wantsHere };
          track = stepCpu(cpuNow(tag));
          const release = slots.tryAcquire(run.id, req) ?? (await slots.acquire(run.id, req, shardSignal, () => void progress("Waiting for room here")));
          const unhold = ends.hold(shards[k - 1].plannedMs);
          const own = repo.databases.filter((db) => databaseMode(stage, db.id) === "own").map((db) => instance(db, sStage.id));
          const made: Instance[] = [];
          let port: number | null = null;
          try {
            // A port no other shard here holds, of this stage or another split stage of the run.
            port = await shardPorts.acquire(shardSignal);
            const hereStage = shardStage(k, port);
            const hereCtx: StageContext = { ...shardCtx, stage: hereStage };
            r.slotAt = Date.now();
            save();
            const failed = await makeDatabases(own, made, shardSignal, (text) => void progress(text), log);
            if (failed) return { state: "error", description: failed };
            hereCtx.databaseEnv = databaseEnv(stage, own);
            const outcome = await runStage(hereCtx, hereStage);
            // Its processor time before its processes are stopped, as for a stage.
            const cpuAtEnd = cpuNow(tag)();
            await stopLeft(tag, log);
            const measured = testsAt(r.steps);
            if (measured) Object.assign(r, measured);
            if (outcome.state !== "success") return outcome;
            let report: Map<string, number>;
            try {
              report = readShardReport(ctx.tree, reportRel(k));
            } catch (error) {
              return { state: "failure", description: errorMessage(error) };
            }
            if (wanted.length) Object.assign(r, { cores: hereCores, wanted: round2(wanted.reduce((a, b) => a + b, 0) / wanted.length) });
            const cpuMs = r.steps?.[index]?.cpuMs;
            if (cpuMs !== undefined) r.cpuMs = cpuMs;
            const result = checked(k, report, "here", null, "");
            const peak = peaks.get(sStage.id);
            if (peak) r.peakMemoryMb = Math.round(peak);
            if (result.state === "success") stats.record(shardKey, Date.now() - r.slotAt, peak ?? null, cpuAtEnd || null);
            return result;
          } finally {
            await stopLeft(tag, log);
            await dropDatabases(made, log);
            // After its processes stopped: nothing of it listens on the port any more.
            if (port !== null) shardPorts.release(port);
            unhold();
            release();
          }
        };
        /** A shard that passed proves it ran each of its files; then its times are learned. */
        const checked = (k: number, report: Map<string, number>, place: string, sendMs: number | null, where: string): StageOutcome => {
          const timesThere = reportTimes(shards[k - 1].files, report);
          const missing = shards[k - 1].files.filter((f) => timesThere.get(f) === null);
          if (missing.length) {
            const list = missing.slice(0, 5).join(", ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : "");
            return { state: "failure", description: `Its report has no result for ${missing.length} of its files: ${list}` };
          }
          const fileMs = new Map(shards[k - 1].files.map((f) => [f, timesThere.get(f) ?? 0]));
          const r = records[k - 1];
          learned.record(key, place, { setupMs: r.setupMs ?? null, sendMs, fileMs, wanted: r.wanted, cores: r.cores, cpuMs: r.cpuMs ?? null, testsMs: r.testsMs ?? null, cpus: r.cpus ?? null });
          return { state: "success", description: `Passed ${shards[k - 1].files.length} files ${where}`.trim() };
        };

        const outcomes = await Promise.all(
          shards.map(async (_, j) => {
            const k = j + 1;
            let outcome: StageOutcome;
            try {
              outcome = await runShard(k);
            } catch (error) {
              outcome = { state: "error", description: `Shard error: ${errorMessage(error)}` };
            }
            const r = records[j];
            if (outcome.state !== "success" && !shardSignal.aborted) {
              stoppedBy = k;
              shardStop.abort();
            }
            const stopped = shardSignal.aborted && stoppedBy !== k;
            r.state = stopped ? "cancelled" : outcome.state;
            r.description = stopped && !signal.aborted ? `Stopped: shard ${stoppedBy} did not pass` : outcome.description;
            r.finishedAt = Date.now();
            for (const step of r.steps ?? []) if (step.state === "running") Object.assign(step, { state: r.state === "success" ? "error" : r.state, finishedAt: r.finishedAt });
            save();
            ctx.log(`shard ${k}/${n}: ${r.state} (${outcome.description})\n`);
            if (r.state !== "success") ctx.log(deps.runs.readLog(run.id, shardId(k), 8 * 1024).text.replace(/^/, `── the end of shard ${k}'s log ──\n`));
            void ctx.progress(counts());
            return outcome;
          })
        );
        signal.removeEventListener("abort", stopShards);
        const minutes = Math.max(1, Math.round((Date.now() - stageStarted) / 60_000));
        // The shard that stopped the others says why; the ones it stopped do not.
        if (stoppedBy && !signal.aborted) {
          const o = outcomes[stoppedBy - 1];
          return { state: o.state === "error" ? "error" : "failure", description: `Shard ${stoppedBy}/${n}: ${o.description}` };
        }
        const failedAt = outcomes.findIndex((o) => o.state === "failure");
        if (failedAt >= 0) return { state: "failure", description: `Shard ${failedAt + 1}/${n}: ${outcomes[failedAt].description}` };
        const errorAt = outcomes.findIndex((o) => o.state === "error");
        if (errorAt >= 0) return { state: "error", description: `Shard ${errorAt + 1}/${n}: ${outcomes[errorAt].description}` };
        // The whole stage's time, as one shard here would have run it: its usual time, for placing it and for planning without file times.
        const learnedNow = learned.fileTimes(key, files).map((t) => t.ms);
        if (learnedNow.every((ms) => ms !== null)) stats.record(key, (learnedNow as number[]).reduce((a, b) => a + b, 0) + hereSetup, null);
        return { state: "success", description: `Passed in ${minutes} min (${n} shard${n === 1 ? "" : "s"}, ${files.length} files)` };
      };
      void (async () => {
        let outcome: StageOutcome;
        // A command stage's own databases are made right before it and dropped right after it; the
        // run's ones before the first stage that uses them.
        const own = repo.databases.filter((db) => databaseMode(stage, db.id) === "own").map((db) => instance(db, stage.id));
        const usesRun = runDatabases.some((db) => databaseMode(stage, db.id) === "run");
        const made: Instance[] = [];
        /** Gives back the stage's room here (src/core/stage-slots.ts). */
        let release: (() => void) | null = null;
        /** The outcome of a stage that ran on a helper; null when it runs here. */
        let remoteOutcome: StageOutcome | null = null;
        try {
          // A stage split into shards takes its places shard by shard (runSplit), after the run's databases.
          if (stage.kind === "command" && stage.split) {
            try {
              const failed = usesRun ? await runDatabasesFor(ctx) : null;
              if (controllers[i].signal.aborted) throw controllers[i].signal.reason;
              remoteOutcome = failed ? { state: "error", description: failed } : await runSplit(stage, stage.split);
            } finally {
              leaveGroup(i);
            }
          }
          // A command stage first takes its place: room here (the count and memory of the stages running,
          // all runs together), or a helper when it finishes there sooner (src/helpers/placement.ts).
          else if (stage.kind === "command") {
            const estimate = stats.estimate(stageKey(job.repo, stage.id));
            const budgetMb = stageBudgetMb(settings.stageMemoryBudgetMb);
            /** When it began waiting for room here (0: it did not wait). */
            let waitedFrom = 0;
            const request = { memoryMb: estimate.memoryMb, budgetMb, maxBatches: stageCount(settings.maxParallelStages), cores: estimate.cores ?? DEFAULT_STAGE_CORES };
            const onWait = () => {
              waitedFrom = Date.now();
              const { batches, usedMb } = slots.usage();
              const memory = estimate.memoryMb ? `, needs ~${Math.round(estimate.memoryMb)} MB of ${budgetMb} MB (${Math.round(usedMb)} MB planned)` : "";
              const text = `Waiting for room here: ${batches} stage${batches === 1 ? "" : "s"} running${memory}`;
              ctx.log(`[${new Date().toISOString()}] ${text}\n`);
              void ctx.progress(text);
            };
            let remote = deps.remote && mayRunRemotely(stage, repo, estimate.durationMs) ? deps.remote : null;
            let key: string | null = null;
            try {
              key = remote ? remote.depsKey(ctx.tree, depsScope(repoDir(deps.env, job.repo), job.repo, job.number, stageJob!.mergeSha, run.stages.filter((s) => isFinished(s.state)).length)) : null;
            } catch (error) {
              // A lockfile that cannot be read right now: no helper for this stage, it runs here as before.
              ctx.log(`[${new Date().toISOString()}] not on a helper: ${errorMessage(error)}\n`);
              remote = null;
            }
            /**
             * The helper where it finishes sooner than here, or null; its room there is taken at once
             * (the reservation, given back when its job goes out, or it does not go).
             */
            const helperFor = (roomNow: boolean): { helper: RemoteCandidate; reservation: Reservation } | null => {
              if (!remote) return null;
              const candidates = remote.candidates(repo, key);
              if (!candidates.length) return null;
              const sizes = remote.sizes(job.repo);
              const place = choosePlace({ usualMs: estimate.durationMs, roomNow, freeInMs: ends.freeInMs(), bundleBytes: sizes.bundle, depsBytes: sizes.deps, helpers: candidates });
              if (place.where !== "helper") return null;
              ctx.log(`[${new Date().toISOString()}] ${candidates.find((c) => c.id === place.id)!.name} finishes it sooner: ~${Math.round(place.finishMs / 1000)} s there, ~${Math.round(place.hereMs / 1000)} s here\n`);
              // In the same tick as the choice: a neighbouring stage choosing now sees that room taken,
              // and the helper shows this stage as on its way.
              const reservation = remote.reserve(place.id, { repo: job.repo, number: job.number, stage: stage.name || stage.id });
              return { helper: candidates.find((c) => c.id === place.id)!, reservation };
            };
            // With room now it starts in this same tick, as a stage did before there was a pool.
            release = slots.tryAcquire(run.id, request);
            let helper: { helper: RemoteCandidate; reservation: Reservation } | null = null;
            if (release) {
              helper = helperFor(true);
              if (helper) {
                release();
                release = null;
              }
            } else if (!(helper = helperFor(false))) {
              // Waits for room here, asking again every few seconds whether a helper is sooner now.
              const waiting = new AbortController();
              const got = slots.acquire(run.id, request, AbortSignal.any([controllers[i].signal, waiting.signal]), onWait);
              const granted = got.then((fn) => ({ fn }));
              granted.catch(() => undefined);
              for (;;) {
                const next = await Promise.race([granted, new Promise<null>((r) => setTimeout(() => r(null), deps.placeRecheckMs ?? PLACE_RECHECK_MS).unref?.())]);
                if (next) {
                  release = next.fn;
                  break;
                }
                if ((helper = helperFor(false))) {
                  waiting.abort("helper");
                  // Granted at the same moment: given back at once.
                  got.then((fn) => fn(), () => undefined);
                  break;
                }
              }
            }
            if (helper) {
              try {
                remoteOutcome = await runOnHelper(helper.helper, estimate.durationMs, helper.reservation);
              } finally {
                helper.reservation.release();
              }
              // Back here after a helper dropped it: only a wait from now on is a wait for room here.
              waitedFrom = 0;
            }
            if (!remoteOutcome) {
              // Here: right away, or after a helper dropped it.
              release ??= slots.tryAcquire(run.id, request) ?? (await slots.acquire(run.id, request, controllers[i].signal, onWait));
              const unhold = ends.hold(estimate.durationMs ?? 60_000);
              const free = release;
              release = () => {
                unhold();
                free();
              };
              record.slotAt = Date.now();
              save();
              if (waitedFrom) {
                ctx.log(`[${new Date().toISOString()}] got room here after ${Math.round((record.slotAt - waitedFrom) / 1000)} s\n`);
                await ctx.progress("Starting");
              }
            }
          }
          if (remoteOutcome) outcome = remoteOutcome;
          else {
            let failed = usesRun ? await runDatabasesFor(ctx) : null;
            if (controllers[i].signal.aborted) throw controllers[i].signal.reason;
            failed ??= await makeDatabases(own, made, controllers[i].signal, (text) => void ctx.progress(text), ctx.log);
            if (failed) outcome = { state: "error", description: failed };
            else {
              if (stage.kind === "command") ctx.databaseEnv = databaseEnv(stage, own);
              outcome = await runStage(ctx, stage);
              if (outcome.review) verdicts[stage.id] = outcome.review;
              if (outcome.batches) batchResults[stage.id] = outcome.batches;
            }
          }
        } catch (error) {
          outcome = { state: "error", description: `Stage error: ${errorMessage(error)}` };
          ctx.log(`\n${deps.redact(errorMessage(error))}\n`);
        }
        // Passed, failed, timed out or cancelled: nothing the stage started outlives it (a server
        // in a session of its own escapes the kill of the process group).
        // Its processor time, read before what it left running is stopped.
        const cpuMs = ctx.processTag && stage.kind === "command" ? cpuNow(ctx.processTag)() : 0;
        if (ctx.processTag) await stopLeft(ctx.processTag, ctx.log);
        await dropDatabases(made, ctx.log);
        release?.();
        const peak = peaks.get(stage.id);
        if (peak) record.peakMemoryMb = Math.round(peak);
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
        // What a successful command stage took, for the estimates of the next runs (not the time it waited for room).
        if (stage.kind === "command" && state === "success" && record.slotAt && (!record.where || record.where.fellBack)) stats.record(stageKey(job.repo, stage.id), record.finishedAt - record.slotAt, peak ?? null, cpuMs || null);
        save();
        jobLog(`stage ${stage.id}: ${state} (${description})`);
        // Not awaited: the next group starts now; the merge gate waits for every status (statusesPosted).
        void status(stage.id, commit, description);
        tick();
      })();
    };

    /** Runs the stages `members` (indexes in list order) in the order and concurrency the scheduler allows. */
    const runPart = (members: number[]) =>
      new Promise<void>((resolve) => {
        const groups = members.map((i) => stages[i].group);
        const partStates = () => members.map((i) => run.stages[i].state);
        const tick = () => {
          // With incremental retries a run lets the stages already running finish, whatever `onFailure`
          // says: the review batches that fail are what the next run reviews first.
          const mayCancel = !retries;
          // A stage marked `stopIfOthersFail` stops in every run: its user chose to learn the failure
          // sooner over its own result, which the next run checks again (a cancelled stage is not in the marker).
          if (firstFailure) {
            const cancelAll = settings.onFailure === "cancel" && mayCancel;
            controllers.forEach((c, i) => {
              if (run.stages[i].state === "running" && !c.signal.aborted && (cancelAll || stages[i].stopIfOthersFail)) c.abort("after-failure");
            });
          }
          // The longest first (its usual time): they all take their room in this order, so with less room than stages the longest does not start last.
          const usual = (k: number) => stats.estimate(stageKey(job.repo, stages[members[k]].id)).durationMs ?? 0;
          const ready = stagesToStart(groups, partStates()).sort((a, b) => usual(b) - usual(a) || a - b);
          if (!jobSignal.aborted) for (const k of ready) start(members[k], tick);
          const running = states().some((s) => s === "running");
          if (!running && (jobSignal.aborted || isJobDone(groups, partStates()))) resolve();
        };
        tick();
      });

    if (focus) jobLog(`incremental retry: the review batches that failed last time first, in ${[...focus.files.keys()].join(", ")}`);
    await runPart(stages.map((_, i) => i));
    jobSignal.removeEventListener("abort", onJobAbort);

    // Stages that never started.
    for (const [i, s] of run.stages.entries()) {
      if (s.state !== "pending") continue;
      s.state = "skipped";
      s.description = jobSignal.aborted ? abortText(jobSignal.reason) : `Not run: ${firstFailure ?? "an earlier stage"} failed`;
      const commit: CommitState = jobSignal.aborted && jobSignal.reason !== "cancelled" ? "error" : "failure";
      void status(stages[i].id, commit, s.description);
    }
    save();

    if (jobSignal.aborted) {
      const reason = jobSignal.reason as AbortReason;
      return finish(stoppedStatus(reason), abortText(reason));
    }
    if (!jobSucceeded(states())) {
      const failed = run.stages.filter((s) => s.state !== "success" && s.state !== "skipped");
      const onlyErrors = failed.every((s) => s.state === "error");
      return finishWithReport(onlyErrors ? "error" : "failed", failed.map((s) => `${s.id}: ${s.description}`).join("; "));
    }

    // Merge. The gate and the merge are one step per repository: with parallel runs, two pull
    // requests checked on the same base must not both read that base and both merge (the second
    // would land on a base it was never checked with). The second one reads the moved base here.
    // Every stage's final status is on GitHub before the merge (a branch protection may require them).
    await statusesPosted();
    /** A read of the gate, tried again after a failure (it decides nothing: the decision is made on what it read). */
    const gateRead = async <T>(what: string, read: () => Promise<T>): Promise<T> => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await read();
        } catch (error) {
          if (attempt >= GATE_READ_ATTEMPTS || jobSignal.aborted) throw error;
          jobLog(`merge gate: reading ${what} failed (${deps.redact(errorMessage(error))}); trying again`);
          await sleep((deps.gateRetryMs ?? GATE_RETRY_MS) * attempt);
        }
      }
    };
    const readPullRequest = () => gateRead("the pull request", () => gh.getPullRequest(job.repo, job.number));
    const readBase = () => gateRead(repo.baseBranch, () => gh.getBranchSha(job.repo, repo.baseBranch));
    /**
     * A check cancelled (or superseded) while it waited for the gate stops here: nothing merges and
     * nothing is queued again. A shutdown lets a run that passed everything still merge.
     */
    const stopIfAborted = () => {
      if (jobSignal.aborted && jobSignal.reason !== "shutdown") throw jobSignal.reason;
    };
    const result = await serialized(`merge:${job.repo.toLowerCase()}`, async (): Promise<{ status: "requeued" | "passed" | "merged"; outcome: string; why?: string }> => {
      stopIfAborted();
      const [current, currentBaseSha] = await Promise.all([readPullRequest(), readBase()]);
      // The configuration now, not the copy this run started with.
      const now = deps.current ? deps.current() : { repo, settings };
      const mergeInput = {
        stages: run.stages.map((s) => ({ id: s.id, state: s.state })),
        checkedSha: job.sha,
        current,
        checkedBaseSha: target.baseSha,
        currentBaseSha,
        repo: job.repo,
        baseBranch: repo.baseBranch,
        doNotMergeLabel: now.repo?.doNotMergeLabel ?? repo.doNotMergeLabel,
      };
      run.gate = gateChecks(mergeInput);
      const decision = mergeDecision(mergeInput);
      if (decision.recheck) {
        stopIfAborted();
        return { status: "requeued", outcome: decision.reason, why: `${repo.baseBranch} moved` };
      }
      if (!decision.merge) return { status: "passed", outcome: `Not merged: ${decision.reason}` };
      if (!now.repo?.enabled) return { status: "passed", outcome: "Every stage passed; the repository was removed or disabled during the check" };
      if (!now.repo.merge || !now.settings.mergeEnabled) return { status: "passed", outcome: "Every stage passed; merging is turned off" };
      // A stage turned on during the check never ran on this head: it must pass first.
      const added = activeStages(now.repo).filter((s) => !stages.some((x) => x.id === s.id));
      if (added.length) {
        stopIfAborted();
        const names = added.map((s) => s.id).join(", ");
        return { status: "requeued", outcome: `Not merged: ${names} turned on during the check`, why: `${names} turned on` };
      }
      stopIfAborted();
      try {
        await gh.mergePullRequest(job.repo, job.number, job.sha, repo.mergeMethod);
      } catch (error) {
        // The answer was lost, or the base moved in the meantime: what GitHub has now decides.
        const after = await readPullRequest().catch(() => null);
        if (after?.merged && after.headSha === job.sha) {
          jobLog(`merge answered with an error, but the pull request is merged: ${deps.redact(errorMessage(error))}`);
          return { status: "merged", outcome: decision.reason };
        }
        const baseNow = after ? await readBase().catch(() => null) : null;
        if (after && baseNow && baseNow !== target.baseSha && after.headSha === job.sha && isEligiblePullRequest(after, job.repo, repo.baseBranch)) {
          jobLog(`merge refused: ${deps.redact(errorMessage(error))}; ${repo.baseBranch} moved, so it is checked again`);
          return { status: "requeued", outcome: `${repo.baseBranch} moved since the check`, why: `${repo.baseBranch} moved` };
        }
        throw error;
      }
      return { status: "merged", outcome: decision.reason };
    });
    if (result.status === "requeued") {
      const why = result.why ?? result.outcome;
      // Pending again, so a restart before the recheck still picks it up.
      await statusAll("pending", `${why}; queued to check again`);
      deps.requeue(job, why);
      return finish("requeued", result.outcome);
    }
    return finishWithReport(result.status, result.outcome);
  } catch (error) {
    if (jobSignal.aborted) {
      const reason = jobSignal.reason as AbortReason;
      for (const s of run.stages) if (!["success", "failure"].includes(s.state)) Object.assign(s, { state: "cancelled", description: abortText(reason) });
      await statusAll(reason === "cancelled" ? "failure" : "error", abortText(reason));
      return finish(stoppedStatus(reason), abortText(reason));
    }
    const message = deps.redact(errorMessage(error));
    jobLog(`error: ${message}`);
    for (const s of run.stages) if (s.state === "pending" || s.state === "running") Object.assign(s, { state: "error", description: `ReviewBot error: ${message}` });
    await statusAll("error", `ReviewBot error: ${message}`);
    return finish("error", message);
  } finally {
    // Every status asked for is on GitHub (or given up) before the run counts as done.
    await statusesPosted();
    if (sampler) clearInterval(sampler);
    deps.remote?.cleanup(run.id);
    // Before the databases go: a server still running would keep its connections open.
    if (stageJob) {
      const log = (text: string) => deps.runs.appendLog(run.id, "job", text);
      await stopLeft(runTagPrefix(stageJob.slot, run.id), log);
      // The next run in the slot finds its ports free: also a server that lost the run's tag.
      await freeSlotPorts(stageJob.slot, log);
    }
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
