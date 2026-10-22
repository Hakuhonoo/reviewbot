import { createHash } from "node:crypto";
import { activeStages, type RepoConfig, type Settings, type Stage } from "../config/schema.js";
import { DEFAULT_MIN_SEVERITY } from "../stages/review/verdict.js";

/**
 * Incremental retries. Every report ends with a marker (an HTML comment, so GitHub does not show it)
 * holding JSON: the hash of the workflow the run checked and the units that failed, a unit being a
 * stage or one batch of an AI review stage. The next run of the pull request reads the marker of
 * ReviewBot's last report and, when the workflow is still the same, checks those units first. Only
 * when they all pass does the rest run, in the same job, on the same head and test merge.
 *
 * The marker decides only the order, never what has to pass: a run merges only when every stage
 * (and every batch of every review) passed on the head being merged, as without it. A forged or
 * stale marker can at worst make a run check things in a worse order. Pure, so it is unit-tested.
 */

export const MARKER_PREFIX = "reviewbot-retry";
/** File hashes kept per failed batch; a batch is retried first when any of its files is listed. */
const MAX_FILES_PER_BATCH = 40;
const MAX_UNITS = 200;
const MAX_MARKER = 32_000;

/** One failed check: a stage, or one batch of an AI review stage (by the hashes of its files). */
export type FailedUnit = { stage: string; batch?: number; files?: string[] };
export type RetryMarker = { workflow: string; failed: FailedUnit[] };

/** What a run checks first. Review stages named in `files` review only their batches with those files first. */
export type Focus = { stages: Set<string>; files: Map<string, Set<string>> };

/** A short, stable name of a changed file (paths are not repeated in the marker). */
export const pathHash = (path: string) => createHash("sha256").update(path).digest("hex").slice(0, 8);

/** JSON with sorted keys: equal objects give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The workflow a run checks: the enabled stages as configured, the environment of the pull request
 * code and the AI providers the review stages use. Any change to these runs everything again. Not
 * ReviewBot's version: most updates do not change what a pipeline checks.
 */
export function workflowHash(repo: RepoConfig, settings: Settings): string {
  const stages = activeStages(repo);
  const providers = stages
    .filter((s) => s.kind === "ai-review")
    .map((s) => settings.aiProviders.find((p) => p.id === ((s as { provider?: string }).provider || settings.defaultAiProvider)) ?? null);
  // Databases count only when there are any, and a stage's `databases` only when it says something:
  // adding these fields changed no existing hash (no full run of every pull request after the update).
  const databases = repo.databases.length ? { databases: repo.databases } : {};
  // The same for the minimum severity of review findings: it counts only when it is not the default.
  const severity = stages.some((s) => s.kind === "ai-review") && settings.minSeverity !== DEFAULT_MIN_SEVERITY ? { minSeverity: settings.minSeverity } : {};
  const hashed = stages.map((s) => {
    if (s.kind !== "command" || Object.keys(s.databases).length) return s;
    const { databases: _none, ...rest } = s;
    return rest;
  });
  return createHash("sha256").update(canonical({ env: repo.env, stages: hashed, providers, ...databases, ...severity })).digest("hex").slice(0, 12);
}

/**
 * The marker as the last line of a report, as compact as JSON gets (one line, no spaces, short keys):
 * `<!-- reviewbot-retry {"wf":"<hash>","f":[{"s":"unit"},{"s":"review","b":3,"h":["<file hash>"]}]} -->`.
 */
export function formatMarker(marker: RetryMarker): string {
  const failed = marker.failed
    .slice(0, MAX_UNITS)
    .map((u) => ({ s: u.stage, ...(u.batch !== undefined ? { b: u.batch } : {}), ...(u.files?.length ? { h: u.files.slice(0, MAX_FILES_PER_BATCH) } : {}) }));
  return `<!-- ${MARKER_PREFIX} ${JSON.stringify({ wf: marker.workflow, f: failed })} -->`;
}

const STAGE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FILE_HASH = /^[0-9a-f]{8}$/;

/** One unit as read from the JSON; null when anything in it is not what ReviewBot writes. */
function readUnit(value: unknown): FailedUnit | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { s: stage, b: batch, h: files, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || typeof stage !== "string" || !STAGE_ID.test(stage)) return null;
  if (batch !== undefined && !(Number.isInteger(batch) && (batch as number) >= 1 && (batch as number) <= 99_999)) return null;
  if (files !== undefined && !(Array.isArray(files) && files.length <= 100 && files.every((f) => typeof f === "string" && FILE_HASH.test(f)))) return null;
  return { stage, ...(batch !== undefined ? { batch: batch as number } : {}), ...(files !== undefined ? { files: files as string[] } : {}) };
}

/**
 * Reads the marker of a report body (the last one in it); null when there is none or it is
 * malformed. Everything in it is data from a pull request review: only a workflow hash, stage ids,
 * batch numbers and file hashes are accepted.
 */
export function parseMarker(body: string | null | undefined): RetryMarker | null {
  if (!body) return null;
  const all = [...body.matchAll(new RegExp(`<!-- ${MARKER_PREFIX} (\\{[^<>]{0,${MAX_MARKER}}\\}) -->`, "g"))];
  const match = all[all.length - 1];
  if (!match) return null;
  let json: unknown;
  try {
    json = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const { wf, f: failed, ...rest } = (json ?? {}) as Record<string, unknown>;
  if (Object.keys(rest).length || typeof wf !== "string" || !/^[0-9a-f]{12}$/.test(wf) || !Array.isArray(failed) || failed.length > MAX_UNITS) return null;
  const units = failed.map(readUnit);
  return units.every((u): u is FailedUnit => u !== null) ? { workflow: wf, failed: units } : null;
}

/**
 * What to check first, from the marker of the last report; null runs everything (no marker, another
 * workflow, nothing failed that still exists).
 *
 * A failed command stage is retried with every command stage before it: an earlier stage may prepare
 * what it needs (installed packages, a build, a database), and the order of the stages is the only
 * dependency ReviewBot knows. A review stage prepares nothing for others: its failed batches alone
 * are retried, or the whole stage when the marker names no batch of it (it could not run, or the
 * lockfile check failed).
 */
export function planFocus(stages: readonly Stage[], marker: RetryMarker | null, workflow: string): Focus | null {
  if (!marker || marker.workflow !== workflow || !marker.failed.length) return null;
  const byId = new Map(stages.map((s, i) => [s.id, i]));
  const focus: Focus = { stages: new Set(), files: new Map() };
  const whole = new Set<string>();
  let lastCommand = -1;
  for (const unit of marker.failed) {
    const index = byId.get(unit.stage);
    if (index === undefined) continue;
    const stage = stages[index];
    focus.stages.add(stage.id);
    if (stage.kind === "command") lastCommand = Math.max(lastCommand, index);
    else if (unit.batch === undefined || !unit.files?.length) whole.add(stage.id);
    else {
      const files = focus.files.get(stage.id) ?? new Set<string>();
      for (const f of unit.files) files.add(f);
      focus.files.set(stage.id, files);
    }
  }
  for (const id of whole) focus.files.delete(id);
  for (let i = 0; i < lastCommand; i++) if (stages[i].kind === "command") focus.stages.add(stages[i].id);
  return focus.stages.size ? focus : null;
}
