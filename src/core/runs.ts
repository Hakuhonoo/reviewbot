import { EventEmitter } from "node:events";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { readJson, writeFileAtomic } from "../util.js";
import type { StageState } from "./scheduler.js";

export type RunStatus = "running" | "merged" | "passed" | "failed" | "error" | "cancelled" | "superseded" | "stale" | "conflict" | "requeued";

/** One step of a command stage, for the UI. */
export type StepRun = { name: string; state: StageState; startedAt?: number; finishedAt?: number };

/** How far an AI review got, for the UI. Lines count the batch diffs (what the model must read). */
export type ReviewProgress = {
  batches: number;
  /** The batch being reviewed (1-based); equals `batches` when done. */
  batch: number;
  lines: number;
  /** Lines of the batches whose every line was read. */
  linesRead: number;
  files: number;
  skippedFiles: number;
  verdict?: string;
  blocking?: number;
  comments?: number;
  posted?: boolean;
};

export type StageRun = {
  id: string;
  name: string;
  kind: string;
  mode: "sync" | "async";
  state: StageState;
  description: string;
  startedAt?: number;
  finishedAt?: number;
  steps?: StepRun[];
  review?: ReviewProgress;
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
};

const LIVE_TAIL_BYTES = 64 * 1024;

/**
 * Run history and logs in the data volume: one JSON file per run, one log file per stage. Updates
 * and log output are also published on the event bus for the live UI.
 */
export class RunStore extends EventEmitter {
  private readonly runs = new Map<string, RunRecord>();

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

  /** Appends to a stage (or `job`) log and publishes it live. */
  appendLog(runId: string, stream: string, text: string): void {
    if (!text) return;
    const file = this.logFile(runId, stream);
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
    return { text: buffer.toString("utf8"), size, truncated: size > length };
  }

  readFullLog(runId: string, stream: string): string {
    const file = this.logFile(runId, stream);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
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
      removed++;
    }
    return removed;
  }
}
