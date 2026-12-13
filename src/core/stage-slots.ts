import { ReviewSlots } from "./review-slots.js";

/**
 * Every command stage of every run takes its room here from this one pool before it starts: the
 * same fair pool as AI review batches (src/core/review-slots.ts), bounded by `maxParallelStages`
 * (0: no count) and `stageMemoryBudgetMb`, each stage counted with its learned estimate
 * (src/core/stage-stats.ts). Runs share it evenly; a stage that started is never stopped to make
 * room, and with nothing running a stage always starts, so a stage larger than the budget still runs.
 */
export const stageSlots = new ReviewSlots();

/** `maxParallelStages` as the pool's count: 0 means no count. */
export const stageCount = (setting: number) => (setting > 0 ? setting : Number.MAX_SAFE_INTEGER);

/**
 * When the stages running here are expected to end (each its usual time after it got its room): how
 * long a stage that waits for room would wait, for the choice between here and a helper.
 */
export class LocalEnds {
  private readonly ends = new Map<object, number>();
  constructor(private readonly now: () => number = Date.now) {}

  /** A stage got its room here and usually takes `usualMs`; returns the function for its end. */
  hold(usualMs: number): () => void {
    const key = {};
    this.ends.set(key, this.now() + usualMs);
    return () => this.ends.delete(key);
  }

  /** How long until the first of them ends (at least 5 s once one is overdue); 0 with none. */
  freeInMs(): number {
    let first = Infinity;
    for (const at of this.ends.values()) first = Math.min(first, at);
    return first === Infinity ? 0 : Math.max(5_000, first - this.now());
  }
}

export const localEnds = new LocalEnds();
