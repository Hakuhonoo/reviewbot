import { spawn, type ChildProcess } from "node:child_process";
import { rmdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { activeStages, type Config, type RepoConfig } from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import type { Env } from "../env.js";
import { errorMessage, log, shortSha } from "../util.js";
import { isEligiblePullRequest, needsRun, neverSeen, statusContext, type PullRequestSummary } from "./decisions.js";
import { executeJob, type AbortReason, type ExecutorDeps } from "./executor.js";
import { getPullRequest, getStatuses, listOpenPullRequests, setStatus } from "./github.js";
import { JobQueue, jobKey, type Job } from "./queue.js";
import { repoDir, withRepoLock } from "./git.js";
import { describeProcs } from "./processes.js";
import { pruneRepoCache, repoCacheDir } from "./repo-cache.js";
import type { RunStore } from "./runs.js";

type Forwarder = {
  repo: string;
  child: ChildProcess | null;
  /** This forwarder's webhook secret, new for every start; null while it is down. */
  secret: string | null;
  up: boolean;
  since: number;
  attempt: number;
  timer: NodeJS.Timeout | null;
  lastScan: number;
  /** It stopped since the last scan: events sent meanwhile went to a webhook that is gone. */
  missed: boolean;
};

export type SpawnForwarder = (args: string[]) => ChildProcess;

const spawnGh: SpawnForwarder = (args) => spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"] });

/** How long an event may still be on its way before a head nobody heard of counts as missed. */
export const MISSED_EVENT_GRACE_MS = 2 * 60_000;
/** The heads remembered as queued; the oldest are forgotten first. */
const HEARD_LIMIT = 10_000;
/** How many heads' statuses a scan reads at the same time. */
const SCAN_PARALLEL = 5;
/**
 * A head whose check ended in an error is queued again by scans at most this many times (a start
 * counts as the first), each after twice the pause before: an error that stays (no AI key, a broken
 * stage) does not run a whole check every few minutes. rerun_pr and a new commit always run it.
 */
const ERROR_RETRY_LIMIT = 3;
const ERROR_RETRY_PAUSE_MS = 15 * 60_000;
/** A scan that did not get through is done again after this, doubled each time, up to the most. */
const RESCAN_FIRST_MS = 30_000;
const RESCAN_MOST_MS = 30 * 60_000;

/**
 * Deletes what the work volume holds of a repository removed from the configuration: its clone (the
 * bot's own, under the clone's lock) and its cache folder (moved away and deleted as the runner, as
 * a cache over its limit is: src/core/repo-cache.ts). Returns false when it deleted nothing because
 * `idle` said no once the clone's lock was held.
 */
export async function removeRepoFiles(env: Env, repo: string, idle: () => boolean): Promise<boolean> {
  const dir = repoDir(env, repo);
  // Asked again under the lock: a run that started, or the repository added back, keeps the clone.
  let kept = false;
  await withRepoLock(dir, async () => {
    if (idle()) rmSync(dir, { recursive: true, force: true });
    else kept = true;
  });
  if (kept) return false;
  // Any cache of more than 1 MB goes; then the empty folder left in its place.
  await pruneRepoCache(env, repo, 1, idle);
  try {
    rmdirSync(repoCacheDir(env, repo));
  } catch {
    // Gone already, or a cache under 1 MB is left: nothing worth more work.
  }
  return true;
}

/** Runs `fn` for every item, at most `limit` at the same time. */
async function eachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const headKey = (pr: { repo: string; number: number; headSha: string }) => `${jobKey(pr)}@${pr.headSha}`;

/**
 * ReviewBot's runtime: one queue for every configured repository, `gh webhook forward` per
 * repository (events arrive over an outgoing connection, no public address needed), catch-up scans
 * at start, after a forwarder restart and periodically for every repository.
 */
export class Bot extends EventEmitter {
  readonly queue: JobQueue;
  /** The running jobs' controllers and run ids, by pull request (jobKey). */
  private readonly controllers = new Map<string, AbortController>();
  private readonly runIds = new Map<string, string>();
  private readonly forwarders = new Map<string, Forwarder>();
  private readonly meta = new Map<string, { title?: string; author?: string }>();
  /** Heads queued since start (headKey): a scan never counts them as missed, even without a status. */
  private readonly heard = new Set<string>();
  /** The last head queued for each pull request (jobKey), and when: newer than what a scan listed earlier. */
  private readonly lastQueued = new Map<string, { sha: string; at: number }>();
  /** Heads that had a status of ReviewBot (headKey): statuses do not go away, so a missed-event scan does not read them again. */
  private readonly known = new Set<string>();
  /** The heads with an error that scans queued again (headKey): how often, and when last. */
  private readonly errorRetries = new Map<string, { count: number; at: number }>();
  /** Repositories removed from the configuration whose clone and cache are still to be deleted: lower-case name → name as configured. */
  private readonly removed = new Map<string, string>();
  /** The repositories configured at the last configuration change: lower-case name → name as configured. */
  private configured = new Map<string, string>();
  /** Repositories whose last scan did not get through: when it is done again. */
  private readonly rescans = new Map<string, { attempt: number; timer: NodeJS.Timeout | null }>();
  private stopping = false;
  private fallbackTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly env: Env,
    private readonly config: ConfigStore,
    private readonly runs: RunStore,
    private readonly redact: (text: string) => string,
    private readonly executorOverrides: Partial<ExecutorDeps> = {},
    private readonly spawnForwarder: SpawnForwarder = spawnGh
  ) {
    super();
    this.setMaxListeners(100);
    this.queue = new JobQueue((job) => this.execute(job), log, () => this.emit("queue"), () => this.config.get().settings.maxParallelRuns);
    this.queue.setPaused(config.get().settings.paused);
    runs.on("run", (run: { id: string; status: string; repo: string; number: number }) => {
      if (run.status === "running" && this.controllers.has(jobKey(run))) this.runIds.set(jobKey(run), run.id);
    });
    this.configured = new Map(config.get().repos.map((r) => [r.repo.toLowerCase(), r.repo]));
    config.on("change", (next: Config) => {
      // A repository removed (not only disabled: that one may come back): its clone and cache go.
      const now = new Map(next.repos.map((r) => [r.repo.toLowerCase(), r.repo]));
      for (const [key, name] of this.configured) if (!now.has(key)) this.removed.set(key, name);
      this.configured = now;
      void this.cleanRemoved();
      this.queue.setPaused(this.inert || next.settings.paused);
      // A raised maxParallelRuns starts more at once; a lowered one lets the running jobs finish.
      this.queue.pump();
      this.reconcileForwarders();
      this.emit("queue");
    });
  }

  /**
   * Helper mode (src/helpers/mode.ts): this ReviewBot checks no pull requests of its own. No forwarder
   * starts (not even on a configuration change), no scan runs, and nothing is queued: a webhook, a
   * rerun or a scan result is refused. Set before anything else, for the whole process.
   */
  private inert = false;

  holdForHelperMode(): void {
    this.inert = true;
    this.queue.setPaused(true);
  }

  /**
   * Becoming a helper did not happen after all (the main ReviewBot could not be reached): back to
   * normal. What arrived meanwhile was refused, so the open pull requests are looked at again.
   */
  releaseHelperHold(): void {
    this.inert = false;
    this.queue.setPaused(this.config.get().settings.paused);
    this.queue.pump();
    if (this.started) void this.catchUp("helper mode not entered");
  }

  start(): void {
    this.reconcileForwarders();
    void this.catchUp("startup");
    // Every minute: each repository gets a scan every fallbackPollMinutes.
    this.fallbackTimer = setInterval(() => this.fallbackScans(), 60_000);
  }

  /**
   * A forwarder that is down gets a full scan. One that is up can still lose a delivery: GitHub's
   * relay can answer 404 while `gh webhook forward` stays connected, and GitHub never resends it.
   * Its scan queues only the pushes whose event never arrived, and reconnects a forwarder that lost one.
   */
  private fallbackScans(): void {
    const minutes = this.config.get().settings.fallbackPollMinutes;
    if (!minutes) return;
    for (const f of this.forwarders.values()) {
      if (Date.now() - f.lastScan < minutes * 60_000) continue;
      if (!f.up) {
        void this.catchUpRepo(f.repo, "fallback scan");
        continue;
      }
      const child = f.child;
      void this.missedEvents(f.repo).then((queued) => {
        if (!queued || !child || f.child !== child) return;
        log(`forwarder ${f.repo} did not deliver ${queued} event${queued > 1 ? "s" : ""}; reconnecting it`);
        // Its exit restarts it, with a scan now and another once it forwards again.
        child.kill("SIGINT");
      });
    }
  }

  /**
   * Stops: nothing new starts, the running checks are told to stop and the forwarders end. With
   * `waitMs`, resolves once the running checks ended (their final statuses posted) and the forwarders
   * exited (their webhooks removed), or after `waitMs`.
   */
  async shutdown(waitMs = 0): Promise<void> {
    this.stopping = true;
    this.queue.stop();
    if (this.fallbackTimer) clearInterval(this.fallbackTimer);
    for (const r of this.rescans.values()) if (r.timer) clearTimeout(r.timer);
    for (const c of this.controllers.values()) c.abort("shutdown" satisfies AbortReason);
    // A forwarder removes its webhook as it exits: waited for too, or the webhook stays registered.
    const exits: Promise<void>[] = [];
    for (const f of this.forwarders.values()) {
      const child = f.child;
      if (child && child.exitCode === null && child.signalCode === null) exits.push(new Promise<void>((resolve) => child.once("exit", () => resolve())));
      this.stopForwarder(f);
    }
    if (waitMs > 0 && (this.queue.running.length || exits.length)) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all([this.queue.idle(), ...exits]), new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
      clearTimeout(timer);
    }
  }

  /** The secrets of the running forwarders: a webhook delivery must be signed with one of them. */
  webhookSecrets(): string[] {
    return [...this.forwarders.values()].flatMap((f) => (f.child && f.secret ? [f.secret] : []));
  }

  status() {
    const settings = this.config.get().settings;
    return {
      version: this.env.version,
      paused: settings.paused,
      maxParallelRuns: settings.maxParallelRuns,
      running: this.queue.running.map((j) => ({ ...j, runId: this.runIds.get(jobKey(j)) ?? null, ...this.meta.get(jobKey(j)) })),
      waiting: this.queue.waiting.map((j) => ({ ...j, ...this.meta.get(jobKey(j)) })),
      forwarders: [...this.forwarders.values()].map((f) => ({ repo: f.repo, up: f.up, since: f.since })),
    };
  }

  /**
   * A pull request event or scan result: queue it when it is eligible for a configured repository.
   * One that is not (closed, a draft, moved off the base branch) leaves the queue, and its running
   * check stops: nothing it finds could merge.
   */
  offer(pr: PullRequestSummary, why: string): boolean {
    const repo = this.config.repo(pr.repo);
    if (!repo?.enabled) return false;
    if (!isEligiblePullRequest(pr, repo.repo, repo.baseBranch)) {
      this.withdraw(repo, pr);
      return false;
    }
    return this.enqueue(repo, pr, why);
  }

  /** Queues the commit being checked again when the pull request's head is that commit now (the branch went back to it). */
  private async wentBack(repo: RepoConfig, pr: PullRequestSummary, why: string): Promise<void> {
    try {
      const now = await getPullRequest(repo.repo, pr.number);
      if (now.headSha !== pr.headSha) return;
      const current = this.config.repo(repo.repo);
      if (!current?.enabled || !isEligiblePullRequest(now, current.repo, current.baseBranch)) return;
      this.enqueue(current, now, `${why}; the branch went back to this commit`, true);
    } catch (error) {
      log(`${repo.repo}#${pr.number}: could not read the pull request: ${errorMessage(error)}`);
    }
  }

  private withdraw(repo: RepoConfig, pr: PullRequestSummary): void {
    const key = jobKey({ repo: repo.repo, number: pr.number });
    const what = pr.state !== "open" ? "closed" : pr.draft ? "turned into a draft" : `no longer into ${repo.baseBranch}`;
    const waiting = this.queue.waiting.find((j) => jobKey(j) === key);
    if (waiting && this.queue.remove(repo.repo, pr.number)) {
      log(`${repo.repo}#${pr.number} ${what}: removed from the queue`);
      // Not left "Queued": an error, so a scan after it is reopened checks it.
      for (const s of activeStages(repo)) setStatus(repo.repo, waiting.sha, statusContext(s.id), "error", `Not checked: the pull request was ${what}`).catch(() => undefined);
    }
    if (this.queue.runningFor({ repo: repo.repo, number: pr.number })) {
      log(`${repo.repo}#${pr.number} ${what}: stopping its check`);
      this.controllers.get(key)?.abort("withdrawn" satisfies AbortReason);
    }
  }

  /** `headNow`: `pr` was just read from GitHub, so its head is the pull request's head now. */
  private enqueue(repo: RepoConfig, pr: PullRequestSummary, why: string, headNow = false): boolean {
    if (this.inert) return false;
    const key = jobKey({ repo: repo.repo, number: pr.number });
    this.meta.set(key, { title: pr.title, author: pr.author });
    this.heard.add(headKey(pr));
    if (this.heard.size > HEARD_LIMIT) this.heard.delete(this.heard.values().next().value!);
    const queued = this.queue.enqueue({ repo: repo.repo, number: pr.number, sha: pr.headSha, reason: why }, why, headNow);
    if (!queued) {
      // The commit being checked while a newer one waits: a revert to it, or only a repeated or late
      // event? GitHub says which.
      const waiting = this.queue.waiting.find((j) => jobKey(j) === key);
      if (!headNow && waiting && waiting.sha !== pr.headSha && this.queue.runningFor(pr)?.sha === pr.headSha) void this.wentBack(repo, pr, why);
      return false;
    }
    this.lastQueued.delete(key);
    this.lastQueued.set(key, { sha: pr.headSha, at: Date.now() });
    if (this.lastQueued.size > HEARD_LIMIT) this.lastQueued.delete(this.lastQueued.keys().next().value!);
    // A newer commit of a pull request in work: stop that run now.
    const running = this.queue.runningFor(pr);
    if (running && this.queue.isSuperseded(running)) this.controllers.get(key)?.abort("superseded" satisfies AbortReason);
    const position = this.queue.waiting.findIndex((j) => jobKey(j) === key) + 1;
    for (const stage of activeStages(repo)) {
      setStatus(repo.repo, pr.headSha, statusContext(stage.id), "pending", `Queued${position > 1 ? ` (position ${position})` : ""}`).catch((e) =>
        log(`status for ${repo.repo}#${pr.number} failed: ${errorMessage(e)}`)
      );
    }
    return true;
  }

  /** Runs a pull request's current head again, whatever its statuses say. */
  async rerun(repoName: string, number: number): Promise<string> {
    if (this.inert) throw new Error("This ReviewBot works as a helper: it checks no pull requests of its own (Settings → Work as a helper)");
    const repo = this.config.repo(repoName);
    if (!repo) throw new Error(`${repoName} is not configured`);
    if (!repo.enabled) throw new Error(`${repo.repo} is disabled`);
    const pr = await getPullRequest(repo.repo, number);
    if (!isEligiblePullRequest(pr, repo.repo, repo.baseBranch)) {
      throw new Error(`#${number} is not eligible (must be open, not a draft, from a branch of ${repo.repo}, into ${repo.baseBranch})`);
    }
    if (this.queue.runningFor(pr)?.sha === pr.headSha) return `#${number} @ ${shortSha(pr.headSha)} is running right now`;
    return this.enqueue(repo, pr, "rerun") ? `queued #${number} @ ${shortSha(pr.headSha)}` : `#${number} @ ${shortSha(pr.headSha)} is already queued`;
  }

  /** Moves a waiting pull request to `position` in the queue (1 = the next to start). */
  move(repoName: string, number: number, position: number): string {
    if (!Number.isInteger(position) || position < 1) throw new Error("position must be a whole number from 1 (the next to start)");
    const repo = this.config.repo(repoName)?.repo ?? repoName;
    const at = this.queue.move(repo, number, position - 1);
    if (at === null) {
      return this.queue.runningFor({ repo, number }) ? `#${number} is being checked right now, not waiting` : `#${number} is not in the queue`;
    }
    return `#${number} is now ${at + 1} of ${this.queue.waiting.length} in the queue`;
  }

  /** Drops a waiting pull request or stops its running check. */
  cancel(repoName: string, number: number): string {
    const repo = this.config.repo(repoName)?.repo ?? repoName;
    const waiting = this.queue.waiting.find((j) => jobKey(j) === jobKey({ repo, number }));
    if (waiting && this.queue.remove(repo, number)) {
      const stages = activeStages(this.config.repo(repo) ?? ({ stages: [] } as unknown as RepoConfig));
      for (const s of stages) setStatus(repo, waiting.sha, statusContext(s.id), "failure", "Cancelled by admin").catch(() => undefined);
      return `removed #${number} from the queue`;
    }
    if (this.queue.runningFor({ repo, number })) {
      this.controllers.get(jobKey({ repo, number }))?.abort("cancelled" satisfies AbortReason);
      return `cancelling the running check of #${number}`;
    }
    return `#${number} is neither queued nor running`;
  }

  private async execute(job: Job): Promise<void> {
    const repo = this.config.repo(job.repo);
    if (!repo?.enabled) {
      log(`${job.repo}#${job.number}: repository is not configured or disabled; skipped`);
      return;
    }
    const key = jobKey(job);
    const controller = new AbortController();
    this.controllers.set(key, controller);
    try {
      const settings = this.config.get().settings;
      const run = await executeJob(
        {
          env: this.env,
          runs: this.runs,
          redact: this.redact,
          requeue: (j, why, delayMs) => setTimeout(() => this.queue.requeue(j, why), delayMs ?? 0),
          offer: (pr, why) => setTimeout(() => this.offer(pr, why), 0),
          // The merge gate reads the configuration again right before merging.
          current: () => ({ repo: this.config.repo(job.repo), settings: this.config.get().settings }),
          ...this.executorOverrides,
        },
        repo,
        settings,
        job,
        controller.signal,
        this.meta.get(jobKey(job))
      );
      log(`${job.repo}#${job.number} @ ${shortSha(job.sha)}: ${run.status} (${run.outcome})`);
      this.runs.prune(settings.historyLimit);
    } finally {
      this.controllers.delete(key);
      this.runIds.delete(key);
    }
    await this.stopIdle(job);
    // Not awaited: measuring a large cache takes a while, and the slot is free for the next job now.
    this.inBackground(this.pruneCache(job));
    this.inBackground(this.cleanRemoved(job));
  }

  /** Work of ended runs still going (as the runner: du, rm): the idle stop leaves it alone. */
  private readonly background = new Set<Promise<void>>();
  private inBackground(work: Promise<void>): void {
    this.background.add(work);
    void work.finally(() => this.background.delete(work));
  }

  /**
   * With no other run active, every process of the unprivileged users goes, as at the start: one
   * that dropped its tag (env -u REVIEWBOT_PROCESS) in a session of its own escapes every cleanup by
   * tag. `ending`: the job whose end calls this (still counted as running by the queue).
   */
  private async stopIdle(ending: Job): Promise<void> {
    const processes = this.executorOverrides.processes;
    // Not while the cleanup of an earlier run (a cache measured or deleted as the runner) goes on: the next idle moment does it.
    if (!this.env.dropPrivileges || !processes || this.background.size || this.queue.running.some((j) => j !== ending)) return;
    try {
      const stopped = await processes.stopAll();
      if (stopped.length) log(this.redact(`stopped ${stopped.length} process${stopped.length > 1 ? "es" : ""} left by finished runs: ${describeProcs(stopped)}`));
    } catch (error) {
      log(`could not stop the processes left by finished runs: ${errorMessage(error)}`);
    }
  }

  /**
   * Deletes the files of the removed repositories that no run uses any more (a running one finishes
   * first). `ending`: the job whose end calls this (still counted as running by the queue).
   */
  private async cleanRemoved(ending?: Job): Promise<void> {
    // A snapshot: an entry put back below (its clone was kept) waits for the next call.
    for (const [key, name] of [...this.removed]) {
      if (this.configured.has(key)) {
        // Added back before it was cleaned: it keeps its files.
        this.removed.delete(key);
        continue;
      }
      const idle = () => !this.queue.running.some((j) => j !== ending && j.repo.toLowerCase() === key);
      if (!idle()) continue;
      this.removed.delete(key);
      try {
        if (await (this.executorOverrides.removeRepoFiles ?? removeRepoFiles)(this.env, name, () => idle() && !this.configured.has(key))) {
          log(`${name} was removed from the configuration: its clone and cache folder are deleted`);
        } else if (!this.configured.has(key)) {
          // A run of it started meanwhile: tried again when that run ends.
          this.removed.set(key, name);
        }
      } catch (error) {
        log(`${name}: could not delete its clone and cache folder: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * The repository's cache folder over `repoCacheMaxMb` goes, but only while no other run of the
   * repository is active (none can be reading or writing it then).
   */
  private async pruneCache(job: Job): Promise<void> {
    const repo = job.repo.toLowerCase();
    // Every run but this one (the queue's own object): a newer commit of the same pull request,
    // started while the folder is measured, counts too.
    const idle = () => !this.queue.running.some((j) => j !== job && j.repo.toLowerCase() === repo);
    const maxMb = this.config.get().settings.repoCacheMaxMb;
    try {
      const result = await (this.executorOverrides.pruneCache ?? pruneRepoCache)(this.env, job.repo, maxMb, idle);
      if (result.removed) log(`${job.repo}: the cache folder had ${result.sizeMb} MB, more than repoCacheMaxMb (${maxMb} MB): deleted, the next runs fill it again`);
    } catch (error) {
      log(`${job.repo}: could not check the size of the cache folder: ${errorMessage(error)}`);
    }
  }

  /** Open pull requests of every enabled repository whose head has no finished result yet. */
  async catchUp(reason: string): Promise<void> {
    if (this.inert) return;
    await Promise.all(this.config.get().repos.filter((r) => r.enabled).map((repo) => this.catchUpRepo(repo.repo, reason)));
  }

  /**
   * Queues the open pull requests whose head has no final status of every stage. `unfinishedOnly`:
   * only heads without any status or with a pending one (a forwarder that keeps exiting must not run
   * the heads with an error again at every exit). A scan that did not get through (a gh call failed)
   * goes on with the other pull requests and is done again later (scheduleRescan).
   */
  private async catchUpRepo(repoName: string, reason: string, opts: { unfinishedOnly?: boolean } = {}): Promise<void> {
    const f = this.forwarders.get(repoName.toLowerCase());
    if (f) f.lastScan = Date.now();
    const repo = this.config.repo(repoName);
    if (!repo?.enabled) {
      this.scheduleRescan(repoName, true);
      return;
    }
    let complete = true;
    try {
      const stageIds = activeStages(repo).map((s) => s.id);
      const listedAt = Date.now();
      // Another head of it was queued after the list was read (an event): the list is the older news.
      const newerQueued = (pr: PullRequestSummary) => {
        const last = this.lastQueued.get(jobKey(pr));
        return !!last && last.at >= listedAt && last.sha !== pr.headSha;
      };
      const open = (await listOpenPullRequests(repo.repo)).filter(
        (pr) => isEligiblePullRequest(pr, repo.repo, repo.baseBranch) && this.queue.runningFor(pr)?.sha !== pr.headSha && !newerQueued(pr)
      );
      await eachLimited(open, SCAN_PARALLEL, async (pr) => {
        try {
          const statuses = await getStatuses(repo.repo, pr.headSha);
          if (!neverSeen(statuses, stageIds)) this.remember(this.known, headKey(pr));
          if (!needsRun(statuses, stageIds) || newerQueued(pr) || this.queue.runningFor(pr)?.sha === pr.headSha) return;
          const states = stageIds.map((id) => statuses.get(statusContext(id)));
          const unfinished = states.some((s) => s === undefined || s === "pending");
          if (opts.unfinishedOnly && !unfinished) return;
          if (!unfinished && !this.mayRetryError(pr)) return;
          if (this.enqueue(repo, pr, reason)) {
            if (!unfinished) this.countErrorRetry(pr);
          }
        } catch (error) {
          complete = false;
          log(`catch-up of ${repo.repo}#${pr.number} failed: ${errorMessage(error)}`);
        }
      });
    } catch (error) {
      complete = false;
      log(`catch-up of ${repo.repo} failed: ${errorMessage(error)}`);
    }
    this.scheduleRescan(repo.repo, complete);
  }

  /** Whether a scan may queue a head whose check ended in an error again now. */
  private mayRetryError(pr: PullRequestSummary): boolean {
    const last = this.errorRetries.get(headKey(pr));
    return !last || (last.count < ERROR_RETRY_LIMIT && Date.now() - last.at >= ERROR_RETRY_PAUSE_MS * 2 ** (last.count - 1));
  }

  /** A head with an error that a scan did queue again: one of its retries is used. */
  private countErrorRetry(pr: PullRequestSummary): void {
    const key = headKey(pr);
    const last = this.errorRetries.get(key);
    this.errorRetries.delete(key);
    this.errorRetries.set(key, { count: (last?.count ?? 0) + 1, at: Date.now() });
    if (this.errorRetries.size > HEARD_LIMIT) this.errorRetries.delete(this.errorRetries.keys().next().value!);
  }

  private remember(set: Set<string>, key: string): void {
    set.add(key);
    if (set.size > HEARD_LIMIT) set.delete(set.values().next().value!);
  }

  /** A scan that did not get through is done again, sooner first; one that did clears that. */
  private scheduleRescan(repoName: string, complete: boolean): void {
    const key = repoName.toLowerCase();
    const previous = this.rescans.get(key);
    if (previous?.timer) clearTimeout(previous.timer);
    if (complete || this.stopping) {
      this.rescans.delete(key);
      return;
    }
    const attempt = (previous?.attempt ?? 0) + 1;
    const delay = Math.min(RESCAN_MOST_MS, RESCAN_FIRST_MS * 2 ** (attempt - 1));
    log(`the scan of ${repoName} did not get through; it runs again in ${Math.round(delay / 1000)} s`);
    const timer = setTimeout(() => {
      const current = this.rescans.get(key);
      if (current) current.timer = null;
      void this.catchUpRepo(repoName, "scan again");
    }, delay);
    timer.unref?.();
    this.rescans.set(key, { attempt, timer });
  }

  /**
   * The scan of a repository whose forwarder is up: queues the heads that have no status and that
   * nothing queued since start, and still so after MISSED_EVENT_GRACE_MS (an event can be on its
   * way). Returns how many it queued.
   */
  private async missedEvents(repoName: string): Promise<number> {
    const f = this.forwarders.get(repoName.toLowerCase());
    if (f) f.lastScan = Date.now();
    const repo = this.config.repo(repoName);
    if (!repo?.enabled) return 0;
    try {
      const first = new Set((await this.unheardHeads(repo)).map(headKey));
      if (!first.size) return 0;
      await new Promise((resolve) => setTimeout(resolve, MISSED_EVENT_GRACE_MS));
      if (this.stopping) return 0;
      let queued = 0;
      for (const pr of await this.unheardHeads(repo)) if (first.has(headKey(pr)) && this.enqueue(repo, pr, "missed webhook")) queued++;
      return queued;
    } catch (error) {
      log(`scan of ${repo.repo} for missed events failed: ${errorMessage(error)}`);
      return 0;
    }
  }

  private async unheardHeads(repo: RepoConfig): Promise<PullRequestSummary[]> {
    const stageIds = activeStages(repo).map((s) => s.id);
    const heads: PullRequestSummary[] = [];
    // A head known to have a status is not read again: statuses do not go away.
    const open = (await listOpenPullRequests(repo.repo)).filter((pr) => isEligiblePullRequest(pr, repo.repo, repo.baseBranch) && !this.heard.has(headKey(pr)) && !this.known.has(headKey(pr)));
    await eachLimited(open, SCAN_PARALLEL, async (pr) => {
      if (neverSeen(await getStatuses(repo.repo, pr.headSha), stageIds)) heads.push(pr);
      else this.remember(this.known, headKey(pr));
    });
    // In the order GitHub listed them.
    return open.filter((pr) => heads.includes(pr));
  }

  /** One forwarder per enabled repository; started and stopped as the configuration changes. */
  private reconcileForwarders(): void {
    if (this.stopping || this.inert) return;
    const wanted = new Set(this.config.get().repos.filter((r) => r.enabled).map((r) => r.repo.toLowerCase()));
    for (const [key, f] of this.forwarders) {
      if (!wanted.has(key)) {
        this.stopForwarder(f);
        this.forwarders.delete(key);
      }
    }
    for (const key of wanted) {
      if (this.forwarders.has(key)) continue;
      const repo = this.config.repo(key)!;
      const f: Forwarder = { repo: repo.repo, child: null, secret: null, up: false, since: Date.now(), attempt: 0, timer: null, lastScan: 0, missed: false };
      this.forwarders.set(key, f);
      this.startForwarder(f);
      // A repository added while running gets its first scan now.
      if (this.started) void this.catchUpRepo(repo.repo, "repository added");
    }
    this.started = true;
  }

  private started = false;

  /**
   * `gh webhook forward` takes its secret only as an argument, and every user in the container can
   * read command lines from /proc, pull request code included. So the secret is a random one per
   * start, never a configured one; it only lets the server match deliveries to a live forwarder.
   * What keeps pull request code from posting deliveries is the server's check that the connection
   * comes from the bot's own user (src/web/server.ts, `forwarderConnection`).
   */
  private startForwarder(f: Forwarder): void {
    if (this.stopping) return;
    const secret = randomBytes(32).toString("hex");
    let child: ChildProcess;
    try {
      child = this.spawnForwarder(["webhook", "forward", `--repo=${f.repo}`, "--events=pull_request", `--url=http://127.0.0.1:${this.env.port}/webhook`, `--secret=${secret}`]);
    } catch (error) {
      // Down as after an exit: restarted later, with a scan now.
      log(`forwarder ${f.repo} could not start: ${errorMessage(error)}`);
      f.since = Date.now();
      this.forwarderEnded(f, null);
      return;
    }
    const relay = (d: Buffer) => {
      for (const line of d.toString().split("\n")) {
        if (!line.trim()) continue;
        log(`forwarder ${f.repo}: ${this.redact(line.trim())}`);
        // Its new webhook exists from here on. GitHub sent what happened while it was away to the old
        // one (or not at all), and the scan when it stopped can come before GitHub shows a push.
        if (f.missed && line.includes("Forwarding Webhook events")) {
          f.missed = false;
          void this.catchUpRepo(f.repo, "forwarder reconnected");
        }
      }
    };
    child.stdout?.on("data", relay);
    child.stderr?.on("data", relay);
    f.child = child;
    f.secret = secret;
    f.up = true;
    f.since = Date.now();
    this.emit("queue");
    // Once per child: its exit, or an error that means it never ran (spawn failed: no exit follows).
    let ended = false;
    const end = (code: number | string | null) => {
      if (ended || f.child !== child) return;
      ended = true;
      this.forwarderEnded(f, code);
    };
    child.on("error", (e) => {
      log(`forwarder ${f.repo}: ${errorMessage(e)}`);
      if (child.pid === undefined) end("did not start");
    });
    child.on("exit", (code) => end(code));
  }

  /** A forwarder is down (it exited or never started): restarted after a pause, with a scan now. */
  private forwarderEnded(f: Forwarder, code: number | string | null): void {
    const upFor = Date.now() - f.since;
    f.up = false;
    f.child = null;
    f.secret = null;
    f.since = Date.now();
    this.emit("queue");
    if (this.stopping || this.forwarders.get(f.repo.toLowerCase()) !== f) return;
    f.attempt = upFor > 5 * 60_000 ? 0 : f.attempt + 1;
    const delay = Math.min(5 * 60_000, 5_000 * 2 ** f.attempt);
    log(`forwarder ${f.repo} exited (${code}); restarting in ${Math.round(delay / 1000)} s`);
    // Events may have been missed while it was down: a scan now, and another once it is back. When it
    // keeps exiting, the scan looks only for heads it may have missed (no status, or pending), not
    // for heads with an error (the start and the fallback scans retry those).
    f.missed = true;
    void this.catchUpRepo(f.repo, "forwarder restart", { unfinishedOnly: f.attempt > 0 });
    f.timer = setTimeout(() => this.startForwarder(f), delay);
  }

  private stopForwarder(f: Forwarder): void {
    if (f.timer) clearTimeout(f.timer);
    // The forwarder removes its webhook on exit.
    f.child?.kill("SIGINT");
  }
}
