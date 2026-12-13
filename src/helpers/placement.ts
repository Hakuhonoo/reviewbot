/**
 * Where a ready command stage runs: here, or on a helper, whichever finishes it sooner (pure, so it
 * is unit-tested). Expected finish here: the wait for room (none when there is room now) plus the
 * stage's usual time. On a helper: sending its files (and its node_modules when the helper does not
 * have that set yet) plus the usual time times the helper's speed. A helper must beat here by
 * MARGIN, so a stage does not travel for a few seconds' gain; a stage with no usual time yet stays
 * here (there is nothing to compare).
 */

export const MARGIN = 0.85;
/** Until a helper has run a stage, it counts as this much slower than here. */
export const DEFAULT_SPEED = 1.5;
/** Until a transfer was measured, this many bytes per millisecond (~30 MB/s). */
export const DEFAULT_RATE = 30_000;
/** Unpacking and linking a node_modules set on the helper, on top of sending it. */
const DEPS_SETUP_MS = 30_000;

export type HelperCandidate = {
  id: string;
  /** Time there / time here, learned from its stages; null until measured. */
  speed: number | null;
  /** Bytes per millisecond, learned from its downloads; null until measured. */
  rate: number | null;
  /** It has the stage's node_modules set already (or the stage needs none apart). */
  depsCached: boolean;
};

export type PlaceInput = {
  /** The stage's usual time here, ms; null when not measured yet. */
  usualMs: number | null;
  /** Room here now. */
  roomNow: boolean;
  /** Without room: when the next stage here is expected to end, ms from now. */
  freeInMs: number;
  /** The bytes to send: the workspace, and node_modules apart. */
  bundleBytes: number;
  depsBytes: number;
  helpers: readonly HelperCandidate[];
};

export type Place = { where: "here"; finishMs: number } | { where: "helper"; id: string; finishMs: number; hereMs: number };

export function helperFinishMs(h: HelperCandidate, usualMs: number, bundleBytes: number, depsBytes: number): number {
  const rate = h.rate ?? DEFAULT_RATE;
  const send = bundleBytes / rate + (h.depsCached ? 0 : depsBytes / rate + DEPS_SETUP_MS);
  return send + usualMs * (h.speed ?? DEFAULT_SPEED);
}

export function choosePlace(input: PlaceInput): Place {
  if (input.usualMs === null || !input.helpers.length) return { where: "here", finishMs: input.usualMs ?? 0 };
  const hereMs = (input.roomNow ? 0 : Math.max(0, input.freeInMs)) + input.usualMs;
  let best: { id: string; finishMs: number } | null = null;
  for (const h of input.helpers) {
    const finishMs = helperFinishMs(h, input.usualMs, input.bundleBytes, input.depsBytes);
    if (!best || finishMs < best.finishMs) best = { id: h.id, finishMs };
  }
  if (best && best.finishMs < hereMs * MARGIN) return { where: "helper", id: best.id, finishMs: best.finishMs, hereMs };
  return { where: "here", finishMs: hereMs };
}
