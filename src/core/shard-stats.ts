import { errorMessage, log, readJson, writeFileAtomic } from "../util.js";
import { clampAlpha, coreSlowdown, MAX_FILE_MS, median } from "./shards.js";

/**
 * What stages split into shards (src/core/shards.ts) plan with, learned from their successful
 * shards, per repository and stage (`stageKey`): the time of each test file (in time here on a quiet
 * computer: a file measured on a helper counts divided by that helper's factor, and a file measured
 * while other shards or stages ran at that place counts divided by their slowdown), and per place the
 * shard's setup (the steps before its tests), sending its files (helpers), its factor (time there /
 * time here, both quiet), the cores one shard keeps busy there (`wants`: its processor time over its
 * quiet duration) and how it slowed down with others running there (`points`: the cores wanted over
 * the cores there, and how many times slower it ran than quiet). From the points comes `alpha`: tests
 * wanting x times the cores there run x^alpha times as long (src/core/shards.ts coreSlowdown).
 *
 * A helper's factor is learned only from files whose time was measured here (`hereMs`): a file that
 * only ever ran on that helper has its time here derived from the factor itself, so it would only
 * repeat the factor it was derived with. The dealing swaps a few files between the helpers and here
 * (src/core/shards.ts crossFiles) so that the helpers run files measured here.
 * Kept in /data/shard-stats.json; it holds file paths and times, no secrets.
 */

const KEEP = 15;
/** A file's time follows its new measurements: this weight for the newest. */
const FILE_WEIGHT = 0.5;
/** Files kept per stage, at most (the ones seen last stay). */
const MAX_FILES = 20_000;
/**
 * A file no list printed for this long is forgotten. Never sooner: one pull request's list (an old
 * base, deleted tests, its own list command) must not wipe what the others learned.
 */
const FORGET_MS = 30 * 24 * 3600_000;
/** How old a file's seen time gets before a list that printed it saves it again. */
const SEEN_STEP_MS = 24 * 3600_000;
/** Points needed before a place's alpha is fitted from them (before: the one fitted here, else 1). */
export const MIN_ALPHA_POINTS = 5;
/** A shard busy on this share of its cores (REVIEWBOT_SHARD_CPUS) or more is held back by them. */
const SATURATED = 0.9;
/** A point is kept within this slowdown: a test run that waited on something else says nothing about cores. */
const MAX_SLOWDOWN = 8;

/** `points`: [cores wanted / cores there, times slower than quiet]. */
type PlaceSamples = { setupMs: number[]; sendMs: number[]; factor: number[]; wants: number[]; points: [number, number][] };
/**
 * `files`: each file's time here, from wherever it ran; `hereMs`: the same, but only from runs here
 * (what a helper's factor is measured against); `seen`: when a list last printed each file.
 */
type StageSamples = { files: Record<string, number>; hereMs: Record<string, number>; seen: Record<string, number>; places: Record<string, PlaceSamples> };

/** Records keyed by names read from disk or from pull request code: no prototype, so `__proto__` is just a name. */
const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** `here`, or `helper:<id>`. */
export type PlaceKey = string;
export const placeKey = (place: { kind: "here" } | { kind: "helper"; id: string }): PlaceKey => (place.kind === "here" ? "here" : `helper:${place.id}`);

export type PlaceLearned = { setupMs: number | null; sendMs: number | null; factor: number | null; wants: number | null; alpha: number | null; points: [number, number][]; measured: number };

const pointsOf = (list: unknown): [number, number][] =>
  Array.isArray(list)
    ? list
        .filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0) && p[1] <= MAX_SLOWDOWN)
        .map(([x, r]) => [x, r] as [number, number])
        .slice(-KEEP)
    : [];

/**
 * The alpha that fits the points best (least squares of log slowdown = alpha × log(wanted / cores),
 * over the points where more was wanted than there was); null with fewer than MIN_ALPHA_POINTS.
 */
export function fitAlpha(points: readonly [number, number][]): number | null {
  const short = points.filter(([x]) => x > 1.05);
  if (short.length < MIN_ALPHA_POINTS) return null;
  let xy = 0;
  let xx = 0;
  for (const [x, r] of short) {
    xy += Math.log(x) * Math.log(Math.max(r, 1));
    xx += Math.log(x) ** 2;
  }
  return Math.round(clampAlpha(xy / xx) * 100) / 100;
}

const numbers = (list: unknown): number[] => (Array.isArray(list) ? list.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0).slice(-KEEP) : []);

export class ShardStats {
  private stages: Record<string, StageSamples> = dict();
  private file: string | null = null;

  load(file: string): void {
    this.file = file;
    this.stages = dict();
    let stored: unknown = {};
    try {
      stored = readJson<unknown>(file) ?? {};
    } catch (error) {
      log(`${file} could not be read (${errorMessage(error)}); the shards are planned from scratch`);
    }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as { files?: unknown; hereMs?: unknown; seen?: unknown; places?: unknown; quiet?: unknown };
      // Kept before the load was: its times were learned under a load nobody knows (the first split
      // runs measured with 5 shards at once), so they and the factors are learned again. Times kept
      // under the older crowd model stay: the cores model refines them run by run.
      const quiet = v.quiet === true;
      const files = dict<number>();
      if (quiet && v.files && typeof v.files === "object") for (const [f, ms] of Object.entries(v.files as Record<string, unknown>)) if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && ms <= MAX_FILE_MS) files[f] = ms;
      // Kept before `hereMs` was: the helpers' factors were measured against times derived from those
      // same factors (they only repeated themselves), so they and their slowdown points are learned again.
      const anchored = !!v.hereMs && typeof v.hereMs === "object";
      const hereMs = dict<number>();
      if (anchored) for (const [f, ms] of Object.entries(v.hereMs as Record<string, unknown>)) if (Object.hasOwn(files, f) && typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && ms <= MAX_FILE_MS) hereMs[f] = ms;
      const seenStored = v.seen && typeof v.seen === "object" ? (v.seen as Record<string, unknown>) : {};
      const seen = dict<number>();
      // A file kept from before `seen` counts as seen now.
      for (const f of Object.keys(files)) seen[f] = typeof seenStored[f] === "number" && Number.isFinite(seenStored[f]) ? (seenStored[f] as number) : Date.now();
      const places = dict<PlaceSamples>();
      if (v.places && typeof v.places === "object")
        for (const [p, s] of Object.entries(v.places as Record<string, unknown>)) {
          const x = (s ?? {}) as Record<string, unknown>;
          const relearn = !quiet || (!anchored && p !== "here");
          places[p] = { setupMs: numbers(x.setupMs), sendMs: numbers(x.sendMs), factor: relearn ? [] : numbers(x.factor).filter((n) => n > 0), wants: numbers(x.wants).filter((n) => n > 0), points: !anchored && p !== "here" ? [] : pointsOf(x.points) };
        }
      this.stages[key] = { files, hereMs, seen, places };
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      const stored = Object.fromEntries(Object.entries(this.stages).map(([k, v]) => [k, { quiet: true, ...v }]));
      writeFileAtomic(this.file, JSON.stringify(stored), 0o644);
    } catch (error) {
      log(`${this.file} could not be written: ${errorMessage(error)}`);
    }
  }

  private stage(key: string): StageSamples {
    return (this.stages[key] ??= { files: dict(), hereMs: dict(), seen: dict(), places: dict() });
  }

  /**
   * The learned time of each file, in time here; null for a file not measured yet. `measuredHere`:
   * it ran here at least once (a helper's factor can be measured with it).
   */
  fileTimes(key: string, files: readonly string[]): { path: string; ms: number | null; measuredHere: boolean }[] {
    const known = this.stages[key]?.files ?? {};
    const here = this.stages[key]?.hereMs ?? {};
    return files.map((path) => ({ path, ms: Object.hasOwn(known, path) ? known[path] : null, measuredHere: Object.hasOwn(here, path) }));
  }

  place(key: string, place: PlaceKey): PlaceLearned {
    const s = this.stages[key]?.places[place];
    if (!s) return { setupMs: null, sendMs: null, factor: null, wants: null, alpha: null, points: [], measured: 0 };
    return {
      setupMs: s.setupMs.length ? median(s.setupMs) : null,
      sendMs: s.sendMs.length ? median(s.sendMs) : null,
      factor: s.factor.length ? median(s.factor) : null,
      wants: s.wants.length ? Math.round(median(s.wants) * 100) / 100 : null,
      alpha: fitAlpha(s.points),
      points: s.points.map(([x, r]) => [x, r]),
      measured: Math.max(s.setupMs.length, s.factor.length),
    };
  }

  /** The alpha to plan with at a place: its own fitted one, else the one fitted here, else 1. */
  alpha(key: string, place: PlaceKey): number {
    return this.place(key, place).alpha ?? this.place(key, "here").alpha ?? 1;
  }

  /** The cores one shard keeps busy at a place: its own measured, else here's; null before either. */
  wants(key: string, place: PlaceKey): number | null {
    return this.place(key, place).wants ?? this.place(key, "here").wants;
  }

  /**
   * A list printed these files now: they are seen. Files no list printed for FORGET_MS are forgotten,
   * so the totals shown and planned with follow the suite without one pull request deciding them.
   */
  listed(key: string, files: readonly string[], now = Date.now()): void {
    const stage = this.stages[key];
    if (!stage) return;
    // Written only when something is forgotten or a file was last seen a day ago or more: a seen
    // time only matters at the scale of FORGET_MS, and the file is rewritten whole.
    let changed = false;
    for (const f of files)
      if (Object.hasOwn(stage.files, f)) {
        if (now - (stage.seen[f] ?? 0) >= SEEN_STEP_MS) changed = true;
        stage.seen[f] = now;
      }
    for (const name of Object.keys(stage.files))
      if (now - (stage.seen[name] ?? now) > FORGET_MS) {
        delete stage.files[name];
        delete stage.hereMs[name];
        delete stage.seen[name];
        changed = true;
      }
    if (changed) this.save();
  }

  /** Forgets the stages whose key `drop` matches (a deleted stage or repository). */
  forgetStages(drop: (key: string) => boolean): void {
    let changed = false;
    for (const key of Object.keys(this.stages))
      if (drop(key)) {
        delete this.stages[key];
        changed = true;
      }
    if (changed) this.save();
  }

  /** Forgets what was learned at a place (a removed helper) in every stage. */
  forgetPlace(place: PlaceKey): void {
    let changed = false;
    for (const stage of Object.values(this.stages))
      if (Object.hasOwn(stage.places, place)) {
        delete stage.places[place];
        changed = true;
      }
    if (changed) this.save();
  }

  /**
   * What is learned for a stage, for the stage editor: its files (how many have a time, their sum
   * and median here) and each place it ran on.
   */
  summary(key: string): { files: number; totalMs: number; medianMs: number | null; places: ({ place: PlaceKey } & PlaceLearned)[] } {
    const s = this.stages[key];
    const times = Object.values(s?.files ?? {});
    return {
      files: times.length,
      totalMs: Math.round(times.reduce((a, b) => a + b, 0)),
      medianMs: times.length ? Math.round(median(times)) : null,
      places: Object.keys(s?.places ?? {})
        .sort((a, b) => (a === "here" ? -1 : b === "here" ? 1 : a.localeCompare(b)))
        .map((place) => ({ place, ...this.place(key, place) })),
    };
  }

  /**
   * A shard that passed: where it ran, its setup and sending, its report's time per file (as
   * measured there), the cores wanted at that place during its tests (its own included) and the
   * place's cores, and its tests' processor time and duration. Its factor (a helper), its point of
   * slowdown and the cores it wants are learned from the files that already had a time.
   */
  record(
    key: string,
    place: PlaceKey,
    shard: { setupMs: number | null; sendMs: number | null; fileMs: ReadonlyMap<string, number>; wanted?: number; cores?: number; cpuMs?: number | null; testsMs?: number | null; cpus?: number | null }
  ): void {
    const stage = this.stage(key);
    const p = (stage.places[place] ??= { setupMs: [], sendMs: [], factor: [], wants: [], points: [] });
    const fileMs = trustedTimes(shard);
    if (shard.setupMs !== null && shard.setupMs >= 0) p.setupMs = [...p.setupMs, Math.round(shard.setupMs)].slice(-KEEP);
    if (shard.sendMs !== null && shard.sendMs >= 0) p.sendMs = [...p.sendMs, Math.round(shard.sendMs)].slice(-KEEP);
    const cores = shard.cores && shard.cores > 0 ? shard.cores : null;
    const wanted = shard.wanted && shard.wanted > 0 ? shard.wanted : null;
    // How much slower it ran than quiet, as the model has it now.
    const slowdown = cores && wanted ? coreSlowdown(wanted, cores, this.alpha(key, place)) : 1;
    // Measured against the files' times here; on a helper only the times measured here count (one
    // derived from its factor would only repeat that factor).
    const hereOf = (file: string): number | null =>
      Object.hasOwn(stage.hereMs, file) ? stage.hereMs[file] : place === "here" && Object.hasOwn(stage.files, file) ? stage.files[file] : null;
    let there = 0;
    let here = 0;
    for (const [file, ms] of fileMs) {
      const h = hereOf(file);
      if (h === null) continue;
      there += ms;
      here += h;
    }
    const round = (n: number) => Math.round(n * 1000) / 1000;
    const factorNow = () => (place === "here" ? 1 : p.factor.length ? median(p.factor) : null);
    if (here > 1000 && there > 0) {
      // The run says how much slower it was than its quiet time there, with what was wanted there.
      const quiet = factorNow();
      if (cores && wanted && quiet !== null) {
        const r = there / (here * quiet);
        if (r > 0 && r <= MAX_SLOWDOWN) p.points = [...p.points, [round(wanted / cores), round(r)] as [number, number]].slice(-KEEP);
      }
      // A helper's quiet factor: its time there without the slowdown of what was wanted there.
      if (place !== "here") p.factor = [...p.factor, round(there / here / slowdown)].slice(-KEEP);
    }
    // The cores it keeps busy when nothing holds it back: its processor time over its quiet duration.
    // A shard that kept its whole share busy (REVIEWBOT_SHARD_CPUS, when its runner honours it) may
    // have wanted more: it counts as at least what was learned before, so the cap never biases it low.
    if (shard.cpuMs && shard.testsMs && shard.cpuMs > 0 && shard.testsMs > 0) {
      let wants = (shard.cpuMs / shard.testsMs) * slowdown;
      if (shard.cpus && wants >= SATURATED * shard.cpus && p.wants.length) wants = Math.max(wants, median(p.wants));
      p.wants = [...p.wants, Math.round(Math.min(cores ?? 256, Math.max(0.05, wants)) * 100) / 100].slice(-KEEP);
    }
    const factor = (factorNow() ?? 1) * slowdown;
    const blend = (times: Record<string, number>, file: string, ms: number) => {
      // At least 1 ms: a time of 0 (a report without times) would make the whole suite take nothing.
      times[file] = Math.max(1, Object.hasOwn(times, file) ? Math.round(times[file] * (1 - FILE_WEIGHT) + ms * FILE_WEIGHT) : Math.round(ms));
    };
    for (const [file, ms] of fileMs) {
      blend(stage.files, file, ms / factor);
      if (place === "here") blend(stage.hereMs, file, ms / factor);
      stage.seen[file] = Date.now();
    }
    // Bounded: the files seen longest ago go first.
    const names = Object.keys(stage.files);
    if (names.length > MAX_FILES)
      for (const name of names.sort((a, b) => (stage.seen[a] ?? 0) - (stage.seen[b] ?? 0)).slice(0, names.length - MAX_FILES)) {
        delete stage.files[name];
        delete stage.hereMs[name];
        delete stage.seen[name];
      }
    this.save();
  }
}

/**
 * The file times of a shard's report that can be learned. Pull request code writes the report:
 * when one of its times is not finite or above MAX_FILE_MS, or they add up to more than its tests
 * could have taken (their duration on every core of the computer, twice over), none of them is learned.
 */
function trustedTimes(shard: { fileMs: ReadonlyMap<string, number>; testsMs?: number | null; cpus?: number | null; cores?: number }): Map<string, number> {
  const times = new Map(shard.fileMs);
  if ([...times.values()].some((ms) => !Number.isFinite(ms) || ms < 0 || ms > MAX_FILE_MS)) return new Map();
  // The computer's cores, not only the shard's share of them: a runner may use more workers.
  const cores = Math.max(shard.cpus ?? 0, shard.cores ?? 0);
  if (shard.testsMs && shard.testsMs > 0 && cores > 0) {
    const sum = [...times.values()].reduce((a, b) => a + b, 0);
    if (sum > shard.testsMs * cores * 2) return new Map();
  }
  return times;
}

/** The one store of this ReviewBot process (loaded in main.ts). */
export const shardStats = new ShardStats();
