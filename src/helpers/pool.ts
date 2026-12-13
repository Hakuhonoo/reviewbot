import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { StepRun } from "../core/runs.js";
import { JOB_SILENT_MS, MAX_JOBS_PER_ANSWER, WORK_WAIT_MS, type Assignment, type JobEvents, type WorkRequest, type WorkResponse } from "./protocol.js";

/**
 * The stages handed to helpers, on ReviewBot's side. A stage waits in its helper's queue until the
 * helper asks for work (it asks all the time, a long poll), then runs there; its events come back
 * through `events` and its end resolves `submit`. A helper only ever sees, reads and reports its
 * own jobs.
 *
 * Lost: a job queued or running on a helper that stopped asking or reporting for JOB_SILENT_MS
 * ends as `lost`, so the caller runs the stage here. A late result of a lost job is ignored.
 */

export type RemoteOutcome = {
  state: "success" | "failure" | "error" | "cancelled";
  description: string;
  lost?: boolean;
  /** How long its steps took there. */
  runMs?: number;
  /** A shard: the time of each file in its report, ms. */
  files?: Record<string, number>;
};

export type JobHandlers = {
  log: (text: string) => void;
  progress: (text: string) => void;
  steps: (steps: StepRun[]) => void;
  /** The helper took the job (it asked for work and got it). */
  started?: () => void;
};

/** What a helper may download for a job. */
export type JobFiles = {
  bundle: () => Promise<string>;
  deps: () => Promise<string>;
  changedFiles: string;
};

type Job = {
  id: string;
  helperId: string;
  assignment: Assignment;
  files: JobFiles;
  handlers: JobHandlers;
  state: "queued" | "running";
  lastSeen: number;
  cancel: boolean;
  cancelSent?: boolean;
  done: (outcome: RemoteOutcome) => void;
};

export class HelperPool extends EventEmitter {
  private readonly jobs = new Map<string, Job>();
  /** Helpers waiting in a long poll for work. */
  private readonly polls = new Map<string, { answer: () => void; timer: NodeJS.Timeout }>();
  /** When each helper last asked for work. */
  private readonly asked = new Map<string, number>();
  private readonly cached = new Map<string, Set<string>>();
  /** The room each helper said it had when it last asked for work. */
  private readonly free = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    // Monotonic: a jump of the system clock must not make every job look silent (lost), nor a dead one alive.
    private readonly now: () => number = () => performance.now(),
    private readonly waitMs = WORK_WAIT_MS
  ) {
    super();
  }

  start(everyMs = 5_000): void {
    this.timer = setInterval(() => this.watch(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** The jobs a helper has now, queued or running. */
  load(helperId: string): number {
    let n = 0;
    for (const j of this.jobs.values()) if (j.helperId === helperId) n++;
    return n;
  }

  /** Whether the helper reported having this node_modules set. */
  hasDeps(helperId: string, key: string): boolean {
    return this.cached.get(helperId)?.has(key) ?? false;
  }

  /** Asked for work within JOB_SILENT_MS: it is there to take a job. */
  polling(helperId: string): boolean {
    const at = this.asked.get(helperId);
    return at !== undefined && this.now() - at < JOB_SILENT_MS;
  }

  /**
   * The helper said it had no room while it has none of our jobs: something else holds its slots (a
   * stage it is still cleaning up, its owner using it). Nothing goes to it until it asks with room again.
   */
  full(helperId: string): boolean {
    return this.free.get(helperId) === 0 && this.load(helperId) === 0;
  }

  /** Hands a stage to a helper; resolves when it ended there, was cancelled, or was lost. */
  submit(helperId: string, assignment: Omit<Assignment, "id">, files: JobFiles, handlers: JobHandlers, signal: AbortSignal): Promise<RemoteOutcome> {
    const id = randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      let finished = false;
      const job: Job = {
        id,
        helperId,
        assignment: { ...assignment, id },
        files,
        handlers,
        state: "queued",
        lastSeen: this.now(),
        cancel: false,
        done: (outcome) => {
          if (finished) return;
          finished = true;
          this.jobs.delete(id);
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
          this.emit("change");
        },
      };
      const onAbort = () => {
        // Not taken yet: it never runs. Taken: the helper is told at its next event and reports the end.
        if (job.state === "queued") job.done({ state: "cancelled", description: "Cancelled before the helper took it" });
        else {
          job.cancel = true;
          job.lastSeen = Math.max(job.lastSeen, this.now() - JOB_SILENT_MS + 20_000);
          // A helper waiting in its long poll hears it now, not when the poll times out.
          this.polls.get(helperId)?.answer();
        }
      };
      if (signal.aborted) return resolve({ state: "cancelled", description: "Cancelled" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.jobs.set(id, job);
      this.emit("change");
      this.polls.get(helperId)?.answer();
    });
  }

  /** A helper asks for work: answers at once when there is some, else when some comes or after the wait. */
  work(helperId: string, request: WorkRequest, gone?: AbortSignal): Promise<WorkResponse> {
    this.asked.set(helperId, this.now());
    this.cached.set(helperId, new Set(request.cached));
    this.free.set(helperId, request.free);
    this.polls.get(helperId)?.answer();
    const take = (): WorkResponse => {
      const jobs: Assignment[] = [];
      const cancel: string[] = [];
      for (const j of this.jobs.values()) {
        if (j.helperId !== helperId) continue;
        // Told once: a helper still cleaning up a cancelled job would otherwise be answered at once, again and again.
        if (j.state === "running" && j.cancel && !j.cancelSent) {
          cancel.push(j.id);
          j.cancelSent = true;
        }
        // Never more in one answer than the helper accepts (it refuses the whole answer otherwise).
        if (j.state === "queued" && jobs.length < Math.min(request.free, MAX_JOBS_PER_ANSWER)) {
          j.state = "running";
          j.lastSeen = this.now();
          jobs.push(j.assignment);
          j.handlers.started?.();
        }
      }
      return { jobs, cancel };
    };
    // Its request closed already: it takes nothing.
    if (gone?.aborted) return Promise.resolve({ jobs: [], cancel: [] });
    const now = take();
    if (now.jobs.length || now.cancel.length || this.waitMs <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (this.polls.get(helperId)?.answer === finish) this.polls.delete(helperId);
        this.asked.set(helperId, this.now());
        resolve(take());
      };
      const timer = setTimeout(finish, this.waitMs);
      timer.unref?.();
      this.polls.set(helperId, { answer: finish, timer });
      // The helper went away (its request closed): this poll takes nothing, so no job goes to a dead connection.
      gone?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          if (this.polls.get(helperId)?.answer === finish) this.polls.delete(helperId);
          resolve({ jobs: [], cancel: [] });
        },
        { once: true }
      );
    });
  }

  /** Jobs taken in a poll whose answer could not be sent: queued again for the helper's next poll. */
  giveBack(helperId: string, ids: readonly string[]): void {
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (!job || job.helperId !== helperId || job.state !== "running") continue;
      if (job.cancel) {
        job.cancelSent = false;
        continue;
      }
      job.state = "queued";
      job.lastSeen = this.now();
      // A cancel that went with the lost answer is told again.
      job.cancelSent = false;
    }
    if (ids.length) this.polls.get(helperId)?.answer();
  }

  /** A job's events from its helper. Throws for a job that is not this helper's (or not running any more). */
  events(helperId: string, jobId: string, events: JobEvents): { cancel: boolean } {
    const job = this.jobs.get(jobId);
    if (!job || job.helperId !== helperId || job.state !== "running") throw new Error("No such job on this helper (it ended, was cancelled, or was lost)");
    job.lastSeen = this.now();
    if (events.log) job.handlers.log(events.log);
    if (events.steps) job.handlers.steps(events.steps as StepRun[]);
    if (events.progress) job.handlers.progress(events.progress);
    if (events.result) {
      const { state, description, runMs, files } = events.result;
      job.done(
        job.cancel
          ? { state: "cancelled", description: `Cancelled on the helper (${description})` }
          : { state, description, ...(runMs !== undefined ? { runMs } : {}), ...(files ? { files } : {}), ...(state === "error" ? { lost: true } : {}) }
      );
    }
    return { cancel: job.cancel };
  }

  /** A file of a job, for its helper only. */
  async file(helperId: string, jobId: string, kind: "bundle" | "deps" | "changed-files"): Promise<string> {
    const job = this.jobs.get(jobId);
    if (!job || job.helperId !== helperId || job.state !== "running") throw new Error("No such job on this helper");
    job.lastSeen = this.now();
    if (kind === "bundle") return job.files.bundle();
    if (kind === "deps") return job.files.deps();
    return job.files.changedFiles;
  }

  /** Keeps a job alive while a long download of its files runs. */
  touch(helperId: string, jobId: string): void {
    const job = this.jobs.get(jobId);
    // A cancelled job is not kept alive by its download: it ends when the helper stops answering for it.
    if (job && job.helperId === helperId && !job.cancel) job.lastSeen = this.now();
  }

  /** Jobs whose helper went silent end as lost; a cancelled one that never confirms ends as cancelled. */
  watch(): void {
    const now = this.now();
    for (const job of [...this.jobs.values()]) {
      // A queued job counts from when it was handed over: a helper that keeps asking with no room
      // does not hold it forever; it runs here instead.
      const silent = now - job.lastSeen;
      if (silent < JOB_SILENT_MS) continue;
      if (job.cancel) job.done({ state: "cancelled", description: "Cancelled; the helper did not confirm" });
      else job.done({ state: "error", description: job.state === "queued" ? "the helper did not take it" : "the helper stopped answering", lost: true });
    }
  }

  /** Every job of a helper that was removed is lost now. */
  dropHelper(helperId: string): void {
    for (const job of [...this.jobs.values()]) if (job.helperId === helperId) job.done({ state: "error", description: "the helper was removed", lost: true });
  }
}
