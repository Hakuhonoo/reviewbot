/**
 * Which stages of a job start when. Pure, so it is unit-tested.
 *
 * The list runs top to bottom. Neighbouring async stages form a group that runs in parallel. A sync
 * stage is a step of its own: it starts only after every stage before it succeeded, and nothing
 * after it starts until it succeeded. So `async async sync async` runs as [0 ∥ 1] → [2] → [3].
 * After the first failure nothing new starts.
 */
export type StageState = "pending" | "running" | "success" | "failure" | "error" | "cancelled" | "skipped";
export type StageMode = "sync" | "async";

export const isFinished = (s: StageState) => s !== "pending" && s !== "running";
export const isFailed = (s: StageState) => s === "failure" || s === "error" || s === "cancelled";

/** Indexes of the stages that should start now. */
export function stagesToStart(modes: readonly StageMode[], states: readonly StageState[]): number[] {
  if (states.some(isFailed)) return [];
  const start: number[] = [];
  for (let i = 0; i < modes.length; i++) {
    if (modes[i] === "async") {
      if (states[i] === "pending") start.push(i);
      continue;
    }
    if (states[i] === "pending" && states.slice(0, i).every((s) => s === "success")) start.push(i);
    // The stages after a sync stage wait until it succeeded.
    if (states[i] !== "success") break;
  }
  return start;
}

/**
 * The job is over when nothing runs and nothing more can start. Stages that never started after a
 * failure are then reported as skipped.
 */
export function isJobDone(modes: readonly StageMode[], states: readonly StageState[]): boolean {
  if (states.some((s) => s === "running")) return false;
  return stagesToStart(modes, states).length === 0;
}

export function jobSucceeded(states: readonly StageState[]): boolean {
  return states.length > 0 && states.every((s) => s === "success");
}
