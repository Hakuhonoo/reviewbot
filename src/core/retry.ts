import { createHash } from "node:crypto";
import { activeStages, groupSizes, stageProviderIds, type RepoConfig, type Settings, type Stage } from "../config/schema.js";
import { DEFAULT_MIN_SEVERITY } from "../stages/review/verdict.js";

/**
 * Incremental retries. Every report ends with a marker (an HTML comment, so GitHub does not show it)
 * holding JSON: the hash of the workflow the run checked and the units that failed, a unit being a
 * stage or one batch of an AI review stage. The next run of the pull request reads the marker of
 * ReviewBot's last report and, when the workflow is still the same, each AI review stage reviews its
 * batches with a file that failed first (and the others after them, in the same stage run).
 *
 * The stages themselves always run in their groups, as without a marker: a failed stage needs the
 * groups before it, and the stages of its own group and of the groups before run beside those anyway,
 * so checking "what failed first" would only make the rest wait. Failed command stages stay in the
 * marker (they cost a few bytes and the format is unchanged), but nothing reads them.
 *
 * The marker decides only the order of review batches, never what has to pass: a run merges only when
 * every stage (and every batch of every review) passed on the head being merged, as without it. A
 * forged or stale marker can at worst make a review check its batches in a worse order. Pure, so it
 * is unit-tested.
 */

export const MARKER_PREFIX = "reviewbot-retry";
/** File hashes kept per failed batch; a batch is retried first when any of its files is listed. */
const MAX_FILES_PER_BATCH = 40;
const MAX_UNITS = 200;
const MAX_MARKER = 32_000;

/** One failed check: a stage, or one batch of an AI review stage (by the hashes of its files). */
export type FailedUnit = { stage: string; batch?: number; files?: string[] };
export type RetryMarker = { workflow: string; failed: FailedUnit[] };

/** By review stage id: the hashes of the files whose batches that stage reviews first. */
export type Focus = { files: Map<string, Set<string>> };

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
    .map((s) => {
      const found = stageProviderIds(settings, s as { provider?: string }).map((id) => settings.aiProviders.find((p) => p.id === id) ?? null);
      // One provider hashes as before the review order existed: no full run of every pull request after the update.
      return found.length === 1 ? found[0] : found;
    });
  // Databases count only when there are any, and a stage's `databases` only when it says something:
  // adding these fields changed no existing hash (no full run of every pull request after the update).
  const databases = repo.databases.length ? { databases: repo.databases } : {};
  // The same for the minimum severity of review findings: it counts only when it is not the default.
  const severity = stages.some((s) => s.kind === "ai-review") && settings.minSeverity !== DEFAULT_MIN_SEVERITY ? { minSeverity: settings.minSeverity } : {};
  // Where a stage may run (`runOn`) and whether it stops when another fails (`stopIfOthersFail`)
  // change nothing about what it checks: never part of the hash. A stage hashes with the `mode` it
  // would have had before groups (async beside others, sync alone), so the update to groups ran no
  // pull request in full; only where those modes no longer say the groups (two parallel groups in a
  // row) do the groups count as well, so moving a group's border still runs everything.
  const sizes = groupSizes(stages);
  const modes = stages.map((s) => ((sizes.get(s.group) ?? 0) > 1 ? "async" : "sync"));
  const fromModes = modes.map((m, i) => i > 0 && m === "async" && modes[i - 1] === "async");
  const sameGroup = stages.map((s, i) => i > 0 && s.group === stages[i - 1].group);
  const borders = fromModes.some((v, i) => v !== sameGroup[i]) ? { groups: stages.map((s) => s.group) } : {};
  const hashed = stages.map((stage, i) => {
    const { stopIfOthersFail: _stop, group: _group, ...grouped } = stage;
    const s = { ...grouped, mode: modes[i] };
    if (s.kind !== "command") return s;
    const { runOn: _where, ...withoutPlace } = s;
    if (Object.keys(s.databases).length) return withoutPlace;
    const { databases: _none, ...rest } = withoutPlace;
    return rest;
  });
  return createHash("sha256").update(canonical({ env: repo.env, stages: hashed, providers, ...databases, ...severity, ...borders })).digest("hex").slice(0, 12);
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
 * Which batches each review stage reviews first, from the marker of the last report; null when none
 * (no marker, another workflow, no failed review batch named by its files of a stage that still
 * exists). A review stage named without batches (it could not run, or the lockfile check failed)
 * simply runs whole, as do command stages: see the top of this file.
 */
export function planFocus(stages: readonly Stage[], marker: RetryMarker | null, workflow: string): Focus | null {
  if (!marker || marker.workflow !== workflow) return null;
  const reviews = new Set(stages.filter((s) => s.kind === "ai-review").map((s) => s.id));
  const whole = new Set<string>();
  const files = new Map<string, Set<string>>();
  for (const unit of marker.failed) {
    if (!reviews.has(unit.stage)) continue;
    if (unit.batch === undefined || !unit.files?.length) {
      whole.add(unit.stage);
      continue;
    }
    const set = files.get(unit.stage) ?? new Set<string>();
    for (const f of unit.files) set.add(f);
    files.set(unit.stage, set);
  }
  // A stage that failed whole last time has no batch to put first.
  for (const id of whole) files.delete(id);
  return files.size ? { files } : null;
}
