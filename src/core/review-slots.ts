/**
 * Every AI review batch of every run, of any provider, goes through this one pool. Two settings of
 * the asking run bound it:
 * - `maxParallelBatches`: batches running at once, all runs and providers together.
 * - `reviewMemoryBudgetMb`: the memory of the batches that run a process here (a tool provider's,
 *   counted with its estimate, see src/core/review-memory.ts). An API batch counts with 0 MB. This is
 *   planning, not a limit: nothing caps the processes, and a batch larger than the whole budget
 *   still runs, alone.
 *
 * Runs share it evenly: a batch that can start goes to the waiting run with the fewest batches
 * running (the one that waits longest on a tie), and a batch that started is never stopped to make
 * room. So one run alone gets everything, and a run that comes later gets its share as batches
 * finish. Waiters are served in that order only: a smaller batch does not overtake the run whose
 * turn it is.
 *
 * The estimates can be wrong and other stages use memory too, so a batch with an estimate also waits
 * while the container (its cgroup) has less free memory than that, keeping back the estimates of
 * batches started in the last FRESH_MS (they have not grown yet). With no batch running it starts
 * anyway. Without a cgroup limit only the budget counts.
 */

import { containerFreeMb } from "./review-memory.js";

/** A batch started this recently may not have reached its size yet. */
const FRESH_MS = 30_000;

/**
 * What a batch asks for: its memory estimate and the limits of its run's settings. `cores`: the cores
 * it is expected to keep busy (a stage's learned processor time); only counted, never a limit (the
 * shard planner reads the sum to know how crowded the processors here are).
 */
export type SlotRequest = { memoryMb: number; budgetMb: number; maxBatches: number; cores?: number };

type Waiter = SlotRequest & { run: string; seq: number; start: () => void };

export class ReviewSlots {
  private usedMb = 0;
  /** When the running batches started, and their estimates. */
  private readonly started = new Set<{ memoryMb: number; cores: number; at: number }>();
  /** Batches each run has running now, by run key. */
  private readonly held = new Map<string, number>();
  private waiting: Waiter[] = [];
  private seq = 0;
  private recheck: NodeJS.Timeout | null = null;
  /** While true nothing new starts (less memory for the container is being applied). */
  private holdNew: () => boolean = () => false;

  constructor(
    /** Free memory of the container in MB, null without a limit. */
    private readonly freeMb: () => number | null = containerFreeMb,
    /** How often a batch held back by free memory looks again. */
    private readonly recheckMs = 5000
  ) {}

  /**
   * Waits until the batch fits and takes its place for `run`. Resolves with the function that gives
   * it back; rejects when `signal` aborts first. `onWait` is called once when it does not fit at once.
   */
  acquire(run: string, request: SlotRequest, signal?: AbortSignal, onWait?: () => void): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("cancelled"));
      const onAbort = () => {
        this.waiting = this.waiting.filter((w) => w !== waiter);
        reject(new Error("cancelled"));
        // The run whose turn it was may have left: the next one may fit.
        this.pump();
      };
      const waiter: Waiter = {
        ...request,
        run,
        seq: this.seq++,
        start: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.grant(run, request.memoryMb, request.cores ?? 0));
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
      this.pump();
      if (this.waiting.includes(waiter)) onWait?.();
    });
  }

  /**
   * Takes the place now when it fits and nothing waits before it (then it returns the function that
   * gives it back), else null and nothing is taken. Unlike acquire, no tick passes.
   */
  tryAcquire(run: string, request: SlotRequest): (() => void) | null {
    if (this.waiting.length) return null;
    let release: (() => void) | null = null;
    const waiter: Waiter = { ...request, run, seq: this.seq++, start: () => (release = this.grant(run, request.memoryMb, request.cores ?? 0)) };
    this.waiting.push(waiter);
    this.pump();
    if (!release) this.waiting = this.waiting.filter((w) => w !== waiter);
    return release;
  }

  /** Counts a started batch; returns the function that gives its place back (once). */
  private grant(run: string, memoryMb: number, cores: number): () => void {
    this.usedMb += memoryMb;
    this.held.set(run, (this.held.get(run) ?? 0) + 1);
    const grant = { memoryMb, cores: Math.max(0, cores), at: Date.now() };
    this.started.add(grant);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.started.delete(grant);
      this.usedMb -= memoryMb;
      const left = (this.held.get(run) ?? 0) - 1;
      if (left > 0) this.held.set(run, left);
      else this.held.delete(run);
      this.pump();
    };
  }

  /**
   * Holds every new batch back while `hold` says so, even with nothing running: the container is
   * being given less memory (src/updater/limits.ts), and a batch started now could be cut off by it.
   */
  setHold(hold: () => boolean): void {
    this.holdNew = hold;
  }

  /** What is in use and waiting now (for the UI and the logs). */
  usage(): { batches: number; usedMb: number; runs: number; waiting: number } {
    return { batches: this.started.size, usedMb: this.usedMb, runs: this.held.size, waiting: this.waiting.length };
  }

  /** The cores the running batches are expected to keep busy (their requests' `cores`), together. */
  coresInUse(): number {
    return Math.round([...this.started].reduce((sum, g) => sum + g.cores, 0) * 100) / 100;
  }

  private later(): void {
    this.recheck ??= setTimeout(() => {
      this.recheck = null;
      this.pump();
    }, this.recheckMs);
    this.recheck.unref?.();
  }

  private pump(): void {
    if (this.waiting.length && this.holdNew()) return this.later();
    while (this.waiting.length) {
      const next = this.waiting.reduce((best, w) => {
        const a = this.held.get(w.run) ?? 0;
        const b = this.held.get(best.run) ?? 0;
        return a < b || (a === b && w.seq < best.seq) ? w : best;
      });
      if (this.started.size >= Math.max(1, next.maxBatches)) return;
      if (next.memoryMb > 0 && this.started.size) {
        if (this.usedMb + next.memoryMb > next.budgetMb) return;
        if (!this.fitsInContainer(next.memoryMb)) return this.later();
      }
      this.waiting = this.waiting.filter((w) => w !== next);
      next.start();
    }
  }

  private fitsInContainer(memoryMb: number): boolean {
    const free = this.freeMb();
    if (free === null) return true;
    const now = Date.now();
    const growing = [...this.started].filter((g) => now - g.at < FRESH_MS).reduce((sum, g) => sum + g.memoryMb, 0);
    return free - growing >= memoryMb;
  }
}

/** The one pool of this ReviewBot process. */
export const reviewSlots = new ReviewSlots();
