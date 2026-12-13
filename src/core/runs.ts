import { EventEmitter } from "node:events";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { ansiStripper, readJson, stripAnsi, writeFileAtomic } from "../util.js";
import type { StageState } from "./scheduler.js";

export type RunStatus = "running" | "merged" | "passed" | "failed" | "error" | "cancelled" | "superseded" | "stale" | "conflict" | "requeued";

/** One step of a command stage, for the UI. */
/** `cpuMs`: the processor time its processes used (Linux only), once it ended. */
export type StepRun = { name: string; state: StageState; startedAt?: number; finishedAt?: number; cpuMs?: number };

/** How far an AI review got, for the UI. Lines count the batch diffs (what the model must read). */
export type ReviewProgress = {
  batches: number;
  /** Batches finished (or reviewed earlier in the run); equals `batches` when done. */
  batchesDone: number;
  /** The batches being reviewed now (1-based); batches run in parallel within the review memory budget. */
  reviewing: number[];
  lines: number;
  /** Lines of the batches whose every line was read. */
  linesRead: number;
  files: number;
  skippedFiles: number;
  /**
   * The first part of an incremental retry: only the batches with files that failed last time run,
   * this many with these lines (batchesDone and linesRead count them). Gone once the rest runs.
   */
  retry?: { batches: number; lines: number };
  /** The rest of a review: batches already reviewed earlier in the run (batchesDone counts them). */
  earlier?: number;
  /**
   * Who reviewed each batch, once it is done (by provider name): with a review order of more than one
   * provider, and the providers that could not review it first, with why. Batch order.
   */
  reviewedBy?: { batch: number; provider: string; handedOver?: { provider: string; reason: string }[] }[];
  verdict?: string;
  blocking?: number;
  comments?: number;
  posted?: boolean;
};

export type StageRun = {
  id: string;
  name: string;
  kind: string;
  /** The stage's group (src/core/scheduler.ts). Runs from before groups have `mode` instead. */
  group?: number;
  mode?: "sync" | "async";
  state: StageState;
  description: string;
  startedAt?: number;
  finishedAt?: number;
  steps?: StepRun[];
  review?: ReviewProgress;
  /**
   * Runs of earlier versions only: an incremental retry's first part of a review stage (its batches
   * that failed last time), once the rest ran apart (startedAt and finishedAt are then the rest's).
   * A review now goes on with its other batches in the same stage run.
   */
  firstPart?: { startedAt: number; finishedAt: number; batches: number };
  /** A command stage: when it got its room here (src/core/stage-slots.ts); it waited from startedAt until then. */
  slotAt?: number;
  /** A command stage that went to a helper (src/helpers/); `fellBack`: why it then ran here after all. */
  where?: { helperId: string; helper: string; fellBack?: string };
  /** A command stage: the most memory its processes took together, in MB (Linux only). */
  peakMemoryMb?: number;
  /** A stage split into shards (src/core/shards.ts): how it was split, and each shard. */
  split?: SplitRun;
  shards?: ShardRun[];
};

/** How a stage was split, for the UI. */
export type SplitRun = {
  /** Test files listed, and of them without a learned time (counted at the median). */
  files: number;
  newFiles: number;
  /** When the shards should all end, ms after the stage started. */
  plannedMs: number;
  /** Places it could have used and did not (their setup costs more than they save). */
  unused: number;
  /** The time a file without a learned time counted (the median of the known ones), ms. */
  medianMs?: number;
  /**
   * What the plan counted on, per machine: the rooms free there when the stage started, its speed
   * (time there / time here), its setup and sending its files; `measured`: how many earlier shards
   * there it learned from (0: guessed). `cores`: its cores; `wants`: the cores one shard of the
   * stage keeps busy there; `busy`: the cores the stages running there kept busy when the stage
   * started; `alpha`: how steeply its tests slow down once more is wanted than it has (src/core/shards.ts).
   * Runs from before the cores were counted have `crowd` (a slowdown per other shard or stage) instead.
   */
  places?: { where: string; helperId?: string; rooms: number; factor: number; setupMs: number; sendMs: number | null; waitMs?: number; measured: number; cores?: number; wants?: number; busy?: number; alpha?: number; crowd?: number }[];
  /** The layouts the plan weighed, best first (the chosen one first): shards per place (by key: `here`, `helper:<id>`), when it would end, the slowdown at each place. */
  layouts?: { counts: Record<string, number>; finishMs: number; slowdown: Record<string, number>; chosen?: true }[];
  /**
   * Planned together with the other split stages of its group (src/core/shards.ts planGroup): their
   * ids, when the group's last shard should end (ms after the stages started), and the layouts the
   * plan weighed: each stage's shards per place, when each stage and the group would end.
   */
  group?: { stages: string[]; plannedMs: number; layouts: { counts: Record<string, Record<string, number>>; finishMs: number; ends: Record<string, number>; chosen?: true }[] };
};

/** One shard of a split stage, for the UI. */
export type ShardRun = {
  /** 1-based; the shard's log is the stream `<stage id>--<index>`. */
  index: number;
  state: StageState;
  description: string;
  /** Its part of the tests (0..1) and its test files. */
  share: number;
  files: number;
  /** When it should end, ms after the stage started. */
  plannedMs: number;
  /** On a helper; `fellBack`: why it then ran here after all. */
  where?: { helperId: string; helper: string; fellBack?: string };
  startedAt?: number;
  /** Here: when it got its room. */
  slotAt?: number;
  finishedAt?: number;
  steps?: StepRun[];
  /** Measured: sending its files and preparing on a helper, its setup steps, its tests. */
  sendMs?: number;
  setupMs?: number;
  testsMs?: number;
  /** The shards and stages running at its place during its tests, itself included (1: alone). Older runs only. */
  load?: number;
  /** The cores wanted at its place during its tests, its own included, and the place's cores. */
  wanted?: number;
  cores?: number;
  /** The processor time of its tests, ms (Linux only). */
  cpuMs?: number;
  /** The cores it was given (`REVIEWBOT_SHARD_CPUS`). */
  cpus?: number;
  peakMemoryMb?: number;
};

/**
 * The merge gate as checked before the merge, for the UI. Informational only: the merge itself is
 * decided by `mergeDecision`.
 */
export type GateChecks = { stagesPassed: boolean; open: boolean; headUnchanged: boolean; noLabel: boolean; baseUnchanged: boolean };

/** `not_reviewed`: an AI review stage that could not prove it read every line (the run is an `error`). */
export type RunFilterStatus = RunStatus | "not_reviewed";
export type RunFilter = { repo?: string; number?: number; status?: RunFilterStatus[]; query?: string; limit?: number; offset?: number };

export const isNotReviewed = (run: RunRecord) => run.stages.some((s) => s.review?.verdict === "not_reviewed");

export type RunRecord = {
  id: string;
  repo: string;
  number: number;
  sha: string;
  title?: string;
  author?: string;
  reason: string;
  queuedAt: number;
  startedAt: number;
  finishedAt?: number;
  baseSha?: string;
  mergeSha?: string;
  status: RunStatus;
  mergeMethod?: string;
  gate?: GateChecks;
  /** The run report was posted on the pull request. */
  reportPosted?: boolean;
  /** Why it ended this way (merged, which stage failed, merge refused because ...). */
  outcome: string;
  stages: StageRun[];
  /**
   * Which check of this pull request it is, over all its commits: 1 for the first. A run whose commit
   * was replaced before it started (`stale`) has none. Kept in the run, so it stays when older runs
   * leave the history.
   */
  attempt?: number;
  /**
   * The run's databases (made before the first stage, dropped after the last), for the timeline;
   * absent when it has none. Stages with their own databases show them in their own lane.
   */
  databases?: {
    names: string[];
    state: "running" | "success" | "error";
    description: string;
    startedAt: number;
    finishedAt?: number;
    dropStartedAt?: number;
    dropFinishedAt?: number;
  };
};

const LIVE_TAIL_BYTES = 64 * 1024;

/**
 * Run history and logs in the data volume: one JSON file per run, one log file per stage. Updates
 * and log output are also published on the event bus for the live UI.
 */
export class RunStore extends EventEmitter {
  private readonly runs = new Map<string, RunRecord>();
  /** Per log being written: its output without terminal escape sequences, even split across chunks. */
  private readonly strippers = new Map<string, (chunk: string) => string>();

  constructor(
    private readonly runsDir: string,
    private readonly logsDir: string
  ) {
    super();
    this.setMaxListeners(100);
    mkdirSync(runsDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    for (const file of readdirSync(runsDir)) {
      if (!file.endsWith(".json")) continue;
      const run = readJson<RunRecord>(path.join(runsDir, file));
      if (!run) continue;
      // A run that was going when the bot stopped is over.
      if (run.status === "running") {
        run.status = "error";
        run.outcome = "Interrupted by a restart";
        run.finishedAt = run.finishedAt ?? Date.now();
        for (const s of run.stages) if (s.state === "running" || s.state === "pending") s.state = s.state === "running" ? "error" : "skipped";
        writeFileAtomic(path.join(runsDir, file), JSON.stringify(run, null, 2));
      }
      this.runs.set(run.id, run);
    }
    // Runs from before attempts were counted get theirs once, in the order they started.
    const counted = new Map<string, number>();
    for (const run of [...this.runs.values()].sort((a, b) => a.startedAt - b.startedAt)) {
      if (run.status === "stale") continue;
      const key = `${run.repo.toLowerCase()}#${run.number}`;
      if (run.attempt === undefined) {
        run.attempt = (counted.get(key) ?? 0) + 1;
        writeFileAtomic(path.join(runsDir, `${run.id}.json`), JSON.stringify(run, null, 2));
      }
      counted.set(key, Math.max(counted.get(key) ?? 0, run.attempt));
    }
  }

  /**
   * The numbered checks of a pull request the history keeps, oldest first: only what tells them
   * apart (the run page's list of earlier checks), not whole run records.
   */
  attempts(repo: string, number: number): { id: string; attempt: number; sha: string; status: RunStatus; startedAt: number }[] {
    const out: { id: string; attempt: number; sha: string; status: RunStatus; startedAt: number }[] = [];
    for (const r of this.runs.values()) {
      if (r.number === number && r.attempt && r.repo.toLowerCase() === repo.toLowerCase()) out.push({ id: r.id, attempt: r.attempt, sha: r.sha, status: r.status, startedAt: r.startedAt });
    }
    return out.sort((a, b) => a.attempt - b.attempt);
  }

  /** The attempt of the next check of a pull request: one more than its highest so far. */
  nextAttempt(repo: string, number: number): number {
    let highest = 0;
    for (const run of this.runs.values()) {
      if (run.number === number && run.repo.toLowerCase() === repo.toLowerCase() && run.attempt) highest = Math.max(highest, run.attempt);
    }
    return highest + 1;
  }

  static newId(repo: string, number: number, sha: string): string {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
    return `${stamp}-${repo.replace("/", "-").toLowerCase()}-${number}-${sha.slice(0, 7)}`;
  }

  save(run: RunRecord): void {
    this.runs.set(run.id, run);
    writeFileAtomic(path.join(this.runsDir, `${run.id}.json`), JSON.stringify(run, null, 2));
    this.emit("run", structuredClone(run));
  }

  get(id: string): RunRecord | undefined {
    const run = this.runs.get(id);
    return run ? structuredClone(run) : undefined;
  }

  /** Newest first. `query` matches the PR number, the title or the start of the head commit. */
  list(filter: RunFilter = {}): RunRecord[] {
    const offset = filter.offset ?? 0;
    return this.matching(filter).slice(offset, offset + (filter.limit ?? 50)).map((r) => structuredClone(r));
  }

  /** How many runs match the filter (all of them without one). */
  count(filter: RunFilter = {}): number {
    return this.matching(filter).length;
  }

  /** Runs started since `since`, by status; `not_reviewed` counts those runs separately too. */
  stats(since: number): Partial<Record<RunFilterStatus, number>> {
    const out: Partial<Record<RunFilterStatus, number>> = {};
    const add = (key: RunFilterStatus) => (out[key] = (out[key] ?? 0) + 1);
    for (const r of this.runs.values()) {
      if (r.startedAt < since) continue;
      add(r.status);
      // A not-reviewed run is one that ended for that reason, not one that was later cancelled.
      if ((r.status === "error" || r.status === "failed") && isNotReviewed(r)) add("not_reviewed");
    }
    return out;
  }

  private matching(filter: RunFilter): RunRecord[] {
    let list = [...this.runs.values()].sort((a, b) => b.startedAt - a.startedAt);
    if (filter.repo) list = list.filter((r) => r.repo.toLowerCase() === filter.repo!.toLowerCase());
    if (filter.number) list = list.filter((r) => r.number === filter.number);
    if (filter.status?.length) {
      const wanted = filter.status;
      // A not-reviewed run is shown as such: it matches "not_reviewed", not the failed or error it ended as.
      const notReviewed = (r: RunRecord) => (r.status === "error" || r.status === "failed") && isNotReviewed(r);
      list = list.filter((r) => (notReviewed(r) ? wanted.includes("not_reviewed") : wanted.includes(r.status)));
    }
    const query = filter.query?.trim().replace(/^#/, "").toLowerCase();
    if (query) {
      list = list.filter(
        (r) => String(r.number) === query || r.sha.toLowerCase().startsWith(query) || (r.title ?? "").toLowerCase().includes(query) || `${r.repo}#${r.number}`.toLowerCase().includes(query)
      );
    }
    return list;
  }

  logFile(runId: string, stream: string): string {
    if (!/^[\w.-]+$/.test(runId) || !/^[\w.-]+$/.test(stream)) throw new Error("bad log name");
    return path.join(this.logsDir, runId, `${stream}.log`);
  }

  /** Appends to a stage (or `job`) log and publishes it live, without terminal colors. */
  appendLog(runId: string, stream: string, output: string): void {
    const file = this.logFile(runId, stream);
    const key = `${runId}/${stream}`;
    let strip = this.strippers.get(key);
    if (!strip) this.strippers.set(key, (strip = ansiStripper()));
    const text = strip(output);
    if (!text) return;
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, text);
    this.emit("log", { runId, stream, text });
  }

  /** The last `bytes` of a log. */
  readLog(runId: string, stream: string, bytes = LIVE_TAIL_BYTES): { text: string; size: number; truncated: boolean } {
    const file = this.logFile(runId, stream);
    if (!existsSync(file)) return { text: "", size: 0, truncated: false };
    const size = statSync(file).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    // Logs written before escape sequences were stripped.
    return { text: stripAnsi(buffer.toString("utf8")), size, truncated: size > length };
  }

  readFullLog(runId: string, stream: string): string {
    const file = this.logFile(runId, stream);
    return existsSync(file) ? stripAnsi(readFileSync(file, "utf8")) : "";
  }

  logStreams(runId: string): string[] {
    const dir = path.join(this.logsDir, runId);
    if (!/^[\w.-]+$/.test(runId) || !existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith(".log")).map((f) => f.slice(0, -4));
  }

  /** Deletes the oldest finished runs and their logs beyond `limit`. */
  prune(limit: number): number {
    const finished = [...this.runs.values()].filter((r) => r.status !== "running").sort((a, b) => b.startedAt - a.startedAt);
    let removed = 0;
    for (const run of finished.slice(limit)) {
      this.runs.delete(run.id);
      rmSync(path.join(this.runsDir, `${run.id}.json`), { force: true });
      rmSync(path.join(this.logsDir, run.id), { recursive: true, force: true });
      for (const key of this.strippers.keys()) if (key.startsWith(`${run.id}/`)) this.strippers.delete(key);
      removed++;
    }
    return removed;
  }
}
