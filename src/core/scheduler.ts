/**
 * Which stages of a job start when. Pure, so it is unit-tested.
 *
 * The stages run in groups, one group after another (the list is in group order): every stage of a
 * group starts at once, and the next group starts only when every stage of this one succeeded. So
 * groups `1 1 2 3` run as [0 ∥ 1] → [2] → [3]. After the first failure nothing new starts.
 */
export type StageState = "pending" | "running" | "success" | "failure" | "error" | "cancelled" | "skipped";

export const isFinished = (s: StageState) => s !== "pending" && s !== "running";
export const isFailed = (s: StageState) => s === "failure" || s === "error" || s === "cancelled";

/** Indexes of the stages that should start now; `groups` are the stages' group numbers, in list order. */
export function stagesToStart(groups: readonly number[], states: readonly StageState[]): number[] {
  if (states.some(isFailed)) return [];
  // The first group not yet all passed is the one that runs: the groups before it all succeeded.
  const open = groups.findIndex((_, i) => states[i] !== "success");
  if (open < 0) return [];
  const start: number[] = [];
  for (let i = 0; i < groups.length; i++) if (groups[i] === groups[open] && states[i] === "pending") start.push(i);
  return start;
}

/**
 * The job is over when nothing runs and nothing more can start. Stages that never started after a
 * failure are then reported as skipped.
 */
export function isJobDone(groups: readonly number[], states: readonly StageState[]): boolean {
  if (states.some((s) => s === "running")) return false;
  return stagesToStart(groups, states).length === 0;
}

export function jobSucceeded(states: readonly StageState[]): boolean {
  return states.length > 0 && states.every((s) => s === "success");
}
