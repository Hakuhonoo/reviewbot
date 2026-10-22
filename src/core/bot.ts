import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { activeStages, type Config, type RepoConfig } from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import type { Env } from "../env.js";
import { errorMessage, log, shortSha } from "../util.js";
import { isEligiblePullRequest, needsRun, statusContext, type PullRequestSummary } from "./decisions.js";
import { executeJob, type AbortReason, type ExecutorDeps } from "./executor.js";
import { getPullRequest, getStatuses, listOpenPullRequests, setStatus } from "./github.js";
import { JobQueue, jobKey, type Job } from "./queue.js";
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

/**
 * ReviewBot's runtime: one queue for every configured repository, `gh webhook forward` per
 * repository (events arrive over an outgoing connection, no public address needed), catch-up scans
 * at start, after a forwarder restart and periodically while a forwarder is down.
 */
export class Bot extends EventEmitter {
  readonly queue: JobQueue;
  /** The running jobs' controllers and run ids, by pull request (jobKey). */
  private readonly controllers = new Map<string, AbortController>();
  private readonly runIds = new Map<string, string>();
  private readonly forwarders = new Map<string, Forwarder>();
  private readonly meta = new Map<string, { title?: string; author?: string }>();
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
    config.on("change", (next: Config) => {
      this.queue.setPaused(next.settings.paused);
      // A raised maxParallelRuns starts more at once; a lowered one lets the running jobs finish.
      this.queue.pump();
      this.reconcileForwarders();
      this.emit("queue");
    });
  }

  start(): void {
    this.reconcileForwarders();
    void this.catchUp("startup");
    // Every minute: repositories whose forwarder is down get a scan every fallbackPollMinutes.
    this.fallbackTimer = setInterval(() => {
      const minutes = this.config.get().settings.fallbackPollMinutes;
      if (!minutes) return;
      for (const f of this.forwarders.values()) {
        if (!f.up && Date.now() - f.lastScan >= minutes * 60_000) void this.catchUpRepo(f.repo, "fallback scan");
      }
    }, 60_000);
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.queue.stop();
    if (this.fallbackTimer) clearInterval(this.fallbackTimer);
    for (const c of this.controllers.values()) c.abort("shutdown" satisfies AbortReason);
    for (const f of this.forwarders.values()) this.stopForwarder(f);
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

  /** A pull request event or scan result: queue it when it is eligible for a configured repository. */
  offer(pr: PullRequestSummary, why: string): boolean {
    const repo = this.config.repo(pr.repo);
    if (!repo?.enabled || !isEligiblePullRequest(pr, repo.repo, repo.baseBranch)) return false;
    return this.enqueue(repo, pr, why);
  }

  private enqueue(repo: RepoConfig, pr: PullRequestSummary, why: string): boolean {
    const key = jobKey({ repo: repo.repo, number: pr.number });
    this.meta.set(key, { title: pr.title, author: pr.author });
    const queued = this.queue.enqueue({ repo: repo.repo, number: pr.number, sha: pr.headSha, reason: why });
    if (!queued) return false;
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
        { env: this.env, runs: this.runs, redact: this.redact, requeue: (j, why) => setTimeout(() => this.queue.requeue(j, why), 0), ...this.executorOverrides },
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
  }

  /** Open pull requests of every enabled repository whose head has no finished result yet. */
  async catchUp(reason: string): Promise<void> {
    for (const repo of this.config.get().repos.filter((r) => r.enabled)) await this.catchUpRepo(repo.repo, reason);
  }

  private async catchUpRepo(repoName: string, reason: string): Promise<void> {
    const f = this.forwarders.get(repoName.toLowerCase());
    if (f) f.lastScan = Date.now();
    const repo = this.config.repo(repoName);
    if (!repo?.enabled) return;
    try {
      const stageIds = activeStages(repo).map((s) => s.id);
      for (const pr of await listOpenPullRequests(repo.repo)) {
        if (!isEligiblePullRequest(pr, repo.repo, repo.baseBranch)) continue;
        if (this.queue.runningFor(pr)?.sha === pr.headSha) continue;
        if (needsRun(await getStatuses(repo.repo, pr.headSha), stageIds)) this.enqueue(repo, pr, reason);
      }
    } catch (error) {
      log(`catch-up of ${repo.repo} failed: ${errorMessage(error)}`);
    }
  }

  /** One forwarder per enabled repository; started and stopped as the configuration changes. */
  private reconcileForwarders(): void {
    if (this.stopping) return;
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
    const child = this.spawnForwarder(["webhook", "forward", `--repo=${f.repo}`, "--events=pull_request", `--url=http://127.0.0.1:${this.env.port}/webhook`, `--secret=${secret}`]);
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
    child.on("error", (e) => log(`forwarder ${f.repo}: ${errorMessage(e)}`));
    child.on("exit", (code) => {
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
      // Events may have been missed while it was down: a scan now, and another once it is back.
      f.missed = true;
      void this.catchUpRepo(f.repo, "forwarder restart");
      f.timer = setTimeout(() => this.startForwarder(f), delay);
    });
  }

  private stopForwarder(f: Forwarder): void {
    if (f.timer) clearTimeout(f.timer);
    // The forwarder removes its webhook on exit.
    f.child?.kill("SIGINT");
  }
}
