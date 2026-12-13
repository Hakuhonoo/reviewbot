/**
 * Stages split into shards (a command stage with `split`, src/config/schema.ts): which places get a
 * shard, how big each shard's part is, which test files each one gets, and what its JUnit report
 * says. Pure, so it is unit-tested; the executor runs the shards (src/core/executor.ts) and
 * src/core/shard-stats.ts learns the times these functions plan with.
 *
 * The model: a place p (a room here, a room on a helper) finishes a part s of the tests, which take
 * W ms on one shard here, after `overheadMs` (sending the files to a helper, then the shard's setup)
 * plus s × W × `factor` (its time there / time here). The parts are chosen so every shard ends at the
 * same time T: s_p = (T − o_p) / (f_p × W), with Σ s_p = 1, so T = (W + Σ o_p / f_p) / Σ (1 / f_p).
 * Of the places sorted by when each alone would end, the prefix with the smallest T is used, but a
 * shard more must win back at least half of the setup time it adds (it ties up a place), and a place
 * whose part would be tiny is left out.
 *
 * Shards at one place slow each other down when its cores run short: each shard of a stage keeps
 * `wants` cores busy, the stages running there already `busy` cores, and a computer of `cores` cores
 * runs every one of them at factor × max(1, wanted / cores)^alpha (nonlinear: two light shards do
 * not slow each other at all, a third heavy one slows them all). The factors and file times are
 * learned as on a quiet place (src/core/shard-stats.ts). The shards on one helper share one sending
 * of the workspace. The plan tries every count of shards per computer (here, each helper). */

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";

/** The most shards a stage may be split into (each gets `REVIEWBOT_SHARD_PORT` from the slot's nine ports). */
export const MAX_SHARDS = 8;
/** One shard's part is at least this share of the tests: smaller parts are not worth a place. */
const MIN_SHARE = 0.03;
/** One shard more must end the stage sooner by at least this share of the setup it adds. */
const WORTH = 0.5;

export type ShardPlace = { kind: "here" } | { kind: "helper"; id: string; name: string };

export type PlaceCost = {
  place: ShardPlace;
  /** Time there / time here for this stage's tests (1 here), on a quiet place (nothing else running there). */
  factor: number;
  /** Before its tests start: sending its files (a helper), waiting for room, the shard's setup. */
  overheadMs: number;
  /**
   * The part of overheadMs that is the workspace's sending: the shards on one helper share one
   * sending (the helper downloads it once), so a second shard there does not add it again.
   */
  sendMs?: number;
  /** The cores of the computer of the place (here, or the helper). Leave out for no slowdown. */
  cores?: number;
  /** The cores one shard of this stage keeps busy there (its processor time / its quiet duration). */
  wants?: number;
  /** The cores the stages already running there keep busy. */
  busy?: number;
  /** How steeply tests slow down once the cores run short (1: in proportion to what is wanted). */
  alpha?: number;
};

/** The places of one computer (here, or one helper) share its cores and its sending. */
export const groupOf = (p: PlaceCost) => (p.place.kind === "here" ? "here" : `helper:${p.place.id}`);

/** α is kept within this: below, more wanted than there is would make tests faster; above, one sample decides too much. */
export const ALPHA_RANGE = [0.5, 2.5] as const;
export const clampAlpha = (alpha: number) => Math.min(ALPHA_RANGE[1], Math.max(ALPHA_RANGE[0], Number.isFinite(alpha) ? alpha : 1));

/** How much slower tests run at a computer of `cores` cores when `wanted` cores are wanted there at once. */
export const coreSlowdown = (wanted: number, cores: number, alpha = 1) => (cores > 0 && wanted > cores ? (wanted / cores) ** clampAlpha(alpha) : 1);

/** The cores wanted at a place running `count` shards of this stage. */
const wantedAt = (p: PlaceCost, count: number) => Math.max(0, p.busy ?? 0) + count * Math.max(0, p.wants ?? 0);

/**
 * The places of a candidate set with their factors as crowded as the set makes them; `extra`: the
 * cores the other stages of its group want at each computer (their shards planned there).
 */
function crowded(used: readonly PlaceCost[], extra: ReadonlyMap<string, number> = new Map()): PlaceCost[] {
  const count = new Map<string, number>();
  for (const p of used) count.set(groupOf(p), (count.get(groupOf(p)) ?? 0) + 1);
  return used.map((p) => (p.cores ? { ...p, factor: p.factor * coreSlowdown(wantedAt(p, count.get(groupOf(p))!) + (extra.get(groupOf(p)) ?? 0), p.cores, p.alpha) } : p));
}

/** What a set of shards ties up before their tests: each one's setup, and each helper's sending once. */
function tiedUp(list: readonly PlaceCost[]): number {
  const sent = new Set<string>();
  let total = 0;
  for (const p of list) {
    const send = Math.min(p.sendMs ?? 0, p.overheadMs);
    total += p.overheadMs - send;
    if (!sent.has(groupOf(p))) total += send;
    sent.add(groupOf(p));
  }
  return total;
}

/** One way of laying the shards out that the plan weighed: the shards per computer, and when it would end. */
export type ShardLayout = { counts: Record<string, number>; finishMs: number; slowdown: Record<string, number>; chosen?: true };

export type ShardPlan = {
  /** The places that get a shard, in shard order, with their part of the tests. */
  shards: { place: PlaceCost; share: number; plannedMs: number }[];
  /** When they all should end, from the start of the stage. */
  finishMs: number;
  /** The best layouts it weighed (the chosen one first), at most LAYOUTS_KEPT. */
  layouts: ShardLayout[];
};

/** Layouts kept for the run page. */
const LAYOUTS_KEPT = 6;
/** Past this many layouts the counts per computer are tried greedily (one shard more where it helps most). */
const MAX_LAYOUTS = 20_000;

/** `totalMs`: the stage's tests on one shard here. A group of this one stage (planGroup). */
export function planShares(totalMs: number, places: readonly PlaceCost[], maxShards: number): ShardPlan {
  const sorted = [...places].sort((a, b) => a.overheadMs + totalMs * a.factor - (b.overheadMs + totalMs * b.factor) || a.overheadMs - b.overheadMs);
  return planGroup([{ id: "stage", totalMs, places: sorted, maxShards }]).plans.stage;
}

/**
 * One split stage of a group, for planGroup. `places`: every room it could use, the rooms of one
 * computer in the same order for every stage of the group (the k-th room of a computer is the same
 * room for all of them: the stages share it), the cheaper first.
 */
export type GroupStage = { id: string; totalMs: number; places: readonly PlaceCost[]; maxShards: number };

/** One way of dealing the group's places that the plan weighed: each stage's shards per computer, when each stage and the group would end. */
export type GroupLayout = { counts: Record<string, Record<string, number>>; finishMs: number; ends: Record<string, number>; chosen?: true };

export type GroupPlan = {
  /** Each stage's shards, by stage id. */
  plans: Record<string, ShardPlan>;
  /** When the group's last shard should end, from the start of the stages. */
  finishMs: number;
  /** The best layouts it weighed (the chosen one first), at most LAYOUTS_KEPT. */
  layouts: GroupLayout[];
};

/**
 * Plans the split stages of one group together: their shards share the places free (a room is one
 * stage's shard), and so many shards per stage and computer are chosen that the group ends as soon
 * as it can: the stage that would end last gets more places, one that ends sooner anyway fewer. Each
 * stage's parts are then the ones that end its shards together (planShares). The score is the
 * group's end plus WORTH of the setup every shard ties up, so a shard more must win back that much
 * for the group. Shards of other stages at a computer count as cores wanted there (its slowdown).
 */
export function planGroup(stages: readonly GroupStage[]): GroupPlan {
  if (!stages.length) throw new Error("no stage to plan");
  type Stage = { id: string; W: number; max: number; rooms: Map<string, PlaceCost[]> };
  const list: Stage[] = stages.map((s) => {
    const rooms = new Map<string, PlaceCost[]>();
    for (const p of s.places) if (p.factor > 0) rooms.set(groupOf(p), [...(rooms.get(groupOf(p)) ?? []), p]);
    if (!rooms.size) throw new Error("no place to run the shards");
    return { id: s.id, W: Math.max(s.totalMs, 1), max: Math.max(1, Math.min(MAX_SHARDS, Math.floor(s.maxShards))), rooms };
  });
  // The computers, the cheapest (for any stage, its first room alone) first; the rooms of each.
  const alone = (s: Stage, g: string) => {
    const p = s.rooms.get(g)?.[0];
    return p ? p.overheadMs + s.W * p.factor : Infinity;
  };
  const names = [...new Set(list.flatMap((s) => [...s.rooms.keys()]))].sort((a, b) => Math.min(...list.map((s) => alone(s, a))) - Math.min(...list.map((s) => alone(s, b))));
  const capacity = names.map((g) => Math.max(...list.map((s) => s.rooms.get(g)?.length ?? 0)));
  const wantsAt = (s: Stage, g: string) => Math.max(0, s.rooms.get(g)?.[0]?.wants ?? 0);

  type Part = { used: PlaceCost[]; finish: number; tied: number; counts: number[]; extra: Map<string, number> };
  type Tried = { parts: Part[]; finish: number; score: number; total: number };
  const tried = new Map<string, Tried>();
  /** A layout: so many shards of each stage on each computer; a stage's places whose part would be tiny are left out. */
  const evaluate = (counts: readonly (readonly number[])[]): Tried | null => {
    const used = names.map((_, j) => counts.reduce((a, c) => a + c[j], 0));
    if (used.some((n, j) => n > capacity[j])) return null;
    const parts: Part[] = [];
    for (const [i, s] of list.entries()) {
      const total = counts[i].reduce((a, b) => a + b, 0);
      if (total < 1 || total > s.max) return null;
      // Its rooms at each computer come after the ones the stages before it take there.
      let picked: PlaceCost[] = [];
      const extra = new Map<string, number>();
      for (const [j, g] of names.entries()) {
        const before = counts.slice(0, i).reduce((a, c) => a + c[j], 0);
        const mine = (s.rooms.get(g) ?? []).slice(before, before + counts[i][j]);
        if (mine.length < counts[i][j]) return null;
        picked.push(...mine);
        extra.set(g, list.reduce((a, t, k) => (k === i ? a : a + counts[k][j] * wantsAt(t, g)), 0));
      }
      for (;;) {
        const crowd = crowded(picked, extra);
        const finish = finishOf(s.W, crowd);
        const shares = crowd.map((p) => (finish - p.overheadMs) / (p.factor * s.W));
        const worst = shares.reduce((k, x, n) => (x < shares[k] ? n : k), 0);
        if (crowd.length > 1 && shares[worst] < MIN_SHARE) {
          picked = picked.filter((_, n) => n !== worst);
          continue;
        }
        parts.push({ used: crowd, finish, tied: tiedUp(crowd), counts: names.map((g) => crowd.filter((p) => groupOf(p) === g).length), extra });
        break;
      }
    }
    // A stage left a tiny shard out: the others were counted with its cores there. The layout as it
    // really is (fewer shards) is weighed instead, each stage crowded by the shards that stay.
    if (parts.some((p, i) => p.counts.some((n, j) => n !== counts[i][j]))) return evaluate(parts.map((p) => p.counts));
    const key = parts.map((p) => p.counts.join(",")).join(";");
    const finish = Math.max(...parts.map((p) => p.finish));
    // A shard more ties up one more place for its setup (and a helper more for its sending): it must
    // win back at least WORTH of that, so the plan weighs the group's end and what it ties up together.
    const t: Tried = { parts, finish, score: finish + parts.reduce((a, p) => a + p.tied, 0) * WORTH, total: parts.reduce((a, p) => a + p.used.length, 0) };
    if (!tried.has(key)) tried.set(key, t);
    return t;
  };

  // Every layout when there are few enough, else greedily.
  const per = list.map((s) => names.reduce((n, g) => n * (Math.min(s.max, s.rooms.get(g)?.length ?? 0) + 1), 1));
  if (per.reduce((a, b) => a * b, 1) <= MAX_LAYOUTS) {
    const options = list.map((s) => {
      const out: number[][] = [];
      const c = names.map(() => 0);
      const top = names.map((g) => Math.min(s.max, s.rooms.get(g)?.length ?? 0));
      for (;;) {
        const total = c.reduce((a, b) => a + b, 0);
        if (total >= 1 && total <= s.max) out.push([...c]);
        let j = 0;
        while (j < c.length && c[j] === top[j]) c[j++] = 0;
        if (j === c.length) break;
        c[j]++;
      }
      return out;
    });
    const walk = (i: number, chosen: number[][]) => {
      if (i === list.length) {
        evaluate(chosen);
        return;
      }
      for (const o of options[i]) walk(i + 1, [...chosen, o]);
    };
    walk(0, []);
  } else {
    // Greedy: each stage one shard where it alone would end soonest (a room still free there), then
    // one shard more wherever it lowers the score most.
    let counts = list.map(() => names.map(() => 0));
    for (const [i, s] of list.entries()) {
      const free = names.map((g, j) => ({ j, cost: alone(s, g), left: capacity[j] - counts.reduce((a, c) => a + c[j], 0) })).filter((x) => x.left > 0 && Number.isFinite(x.cost));
      if (!free.length) throw new Error("no place to run the shards");
      counts[i][free.reduce((a, b) => (b.cost < a.cost ? b : a)).j] = 1;
    }
    let current = evaluate(counts);
    if (!current) throw new Error("no place to run the shards");
    for (;;) {
      let next: { t: Tried; counts: number[][] } | null = null;
      for (let i = 0; i < list.length; i++)
        for (let j = 0; j < names.length; j++) {
          const c = counts.map((row, k) => (k === i ? row.map((x, n) => (n === j ? x + 1 : x)) : row));
          const t = evaluate(c);
          if (t && (!next || t.score < next.t.score)) next = { t, counts: c };
        }
      if (!next || next.t.score >= current.score) break;
      current = next.t;
      counts = next.t.parts.map((p) => p.counts);
    }
  }
  if (!tried.size) throw new Error("no place to run the shards");
  const ranked = [...tried.values()].sort((a, b) => a.score - b.score || a.total - b.total);
  const best = ranked[0];
  const slowdownOf = (s: Stage, p: Part) => {
    const out: Record<string, number> = {};
    for (const [j, g] of names.entries()) {
      if (!p.counts[j]) continue;
      const room = s.rooms.get(g)![0];
      out[g] = Math.round((room.cores ? coreSlowdown(wantedAt(room, p.counts[j]) + (p.extra.get(g) ?? 0), room.cores, room.alpha) : 1) * 100) / 100;
    }
    return out;
  };
  const countsOf = (p: Part) => Object.fromEntries(names.map((g, j) => [g, p.counts[j]]));
  const plans: Record<string, ShardPlan> = {};
  for (const [i, s] of list.entries()) {
    const { used, finish } = best.parts[i];
    const raw = used.map((p) => Math.max(0, (finish - p.overheadMs) / (p.factor * s.W)));
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    // Its own layouts: the group's best ones as this stage would have its shards in them.
    const seen = new Set<string>();
    const layouts: ShardLayout[] = [];
    for (const t of ranked) {
      const p = t.parts[i];
      const key = p.counts.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      layouts.push({ counts: countsOf(p), finishMs: Math.round(p.finish), slowdown: slowdownOf(s, p), ...(t === best ? { chosen: true as const } : {}) });
      if (layouts.length === LAYOUTS_KEPT) break;
    }
    plans[s.id] = {
      shards: used.map((p, k) => ({ place: p, share: raw[k] / sum, plannedMs: Math.round(p.overheadMs + (raw[k] / sum) * s.W * p.factor) })),
      finishMs: Math.round(finish),
      layouts,
    };
  }
  return {
    plans,
    finishMs: Math.round(best.finish),
    layouts: ranked.slice(0, LAYOUTS_KEPT).map((t) => ({
      counts: Object.fromEntries(list.map((s, i) => [s.id, countsOf(t.parts[i])])),
      finishMs: Math.round(t.finish),
      ends: Object.fromEntries(list.map((s, i) => [s.id, Math.round(t.parts[i].finish)])),
      ...(t === best ? { chosen: true as const } : {}),
    })),
  };
}

function finishOf(W: number, used: readonly PlaceCost[]): number {
  const speed = used.reduce((a, p) => a + 1 / p.factor, 0);
  const overhead = used.reduce((a, p) => a + p.overheadMs / p.factor, 0);
  return (W + overhead) / speed;
}

/** The cores each shard at a computer may use: its cores shared by its shards of this stage (at least 1). */
export const shardCpus = (cores: number, shardsThere: number) => Math.max(1, Math.floor(cores / Math.max(1, shardsThere)));

/**
 * Deals the test files to shards by their parts: the longest file first, each to the shard furthest
 * below its part. A file without a learned time counts as the median of the known ones (all alike
 * when none is known). One entry per share, in order; a shard may end up without a file (the caller
 * leaves it out).
 */
export function assignFiles(files: readonly { path: string; ms: number | null }[], shares: readonly number[]): { files: string[]; ms: number }[] {
  // A known time is at least 1 ms: files a report gave no time (0) are spread like any other, not
  // all dealt to the one shard furthest below its part.
  const known = files.map((f) => f.ms).filter((ms): ms is number => ms !== null && ms >= 0).map((ms) => Math.max(1, ms));
  const fallback = known.length ? median(known) : 1;
  const timed = files.map((f) => ({ path: f.path, ms: f.ms === null || f.ms < 0 ? fallback : Math.max(1, f.ms) })).sort((a, b) => b.ms - a.ms || a.path.localeCompare(b.path));
  const total = timed.reduce((a, f) => a + f.ms, 0);
  const shards = shares.map((share) => ({ target: share * total, files: [] as string[], ms: 0 }));
  for (const f of timed) {
    let k = 0;
    for (let i = 1; i < shards.length; i++) if (shards[i].target - shards[i].ms > shards[k].target - shards[k].ms) k = i;
    shards[k].files.push(f.path);
    shards[k].ms += f.ms;
  }
  return shards.map((s) => ({ files: s.files.sort(), ms: s.ms }));
}

/** Files a helper's shard swaps with the shards here per run, at most. */
export const CROSS_SWAPS = 3;
/** Two files are swapped only when their times differ by at most this share of the longer one. */
const CROSS_TOLERANCE = 0.15;

/**
 * Swaps a few files of like time between each helper's shards and the shards here, so a helper's
 * factor can be measured (src/core/shard-stats.ts): it is learned only from files measured here,
 * and the longest-first dealing would otherwise send the same files to the same places every run.
 * Per helper shard, up to CROSS_SWAPS of its files not measured here go here (they get measured
 * here), each in exchange for the file here of the nearest time, one measured here first (the helper
 * measures its factor with it). The parts barely change: the times of a pair differ by at most
 * CROSS_TOLERANCE. Nothing changes without a shard here, or a helper shard.
 */
export function crossFiles(
  dealt: readonly { files: string[]; ms: number }[],
  helper: readonly boolean[],
  times: readonly { path: string; ms: number | null; measuredHere: boolean }[]
): { files: string[]; ms: number }[] {
  const known = times.map((t) => t.ms).filter((ms): ms is number => ms !== null && ms >= 0);
  const fallback = known.length ? median(known) : 1;
  const info = new Map(times.map((t) => [t.path, { ms: t.ms ?? fallback, here: t.measuredHere }]));
  const out = dealt.map((d) => ({ files: [...d.files], ms: d.ms }));
  const hereShards = out.map((_, k) => k).filter((k) => !helper[k]);
  if (!hereShards.length) return out;
  const moved = new Set<string>();
  const msOf = (f: string) => info.get(f)?.ms ?? fallback;
  const hereOf = (f: string) => info.get(f)?.here ?? false;
  for (const [k, shard] of out.entries()) {
    if (!helper[k]) continue;
    // Its files not measured here, the longest first (they tell the most).
    const candidates = shard.files.filter((f) => !hereOf(f)).sort((a, b) => msOf(b) - msOf(a) || a.localeCompare(b));
    let swaps = 0;
    for (const f of candidates) {
      if (swaps >= CROSS_SWAPS) break;
      let best: { j: number; g: string; score: [number, number] } | null = null;
      for (const j of hereShards)
        for (const g of out[j].files) {
          if (moved.has(g)) continue;
          const diff = Math.abs(msOf(g) - msOf(f));
          if (diff > CROSS_TOLERANCE * Math.max(msOf(g), msOf(f))) continue;
          const score: [number, number] = [hereOf(g) ? 0 : 1, diff];
          if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && (score[1] < best.score[1] || (score[1] === best.score[1] && g < best.g)))) best = { j, g, score };
        }
      if (!best) continue;
      const there = out[best.j];
      shard.files[shard.files.indexOf(f)] = best.g;
      there.files[there.files.indexOf(best.g)] = f;
      shard.ms += msOf(best.g) - msOf(f);
      there.ms += msOf(f) - msOf(best.g);
      moved.add(f).add(best.g);
      swaps++;
    }
  }
  return out.map((s) => ({ files: [...s.files].sort(), ms: s.ms }));
}

export function median(values: readonly number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** The most test files a list may hold. */
export const MAX_TEST_FILES = 20_000;
/** The longest path of a test file (the helper protocol carries the same limits). */
export const MAX_TEST_PATH = 300;

/**
 * The test files the list command printed: one per line, relative, without `..`; blank lines, the
 * same file twice and anything else are dropped. Throws when nothing is left.
 */
export function parseTestList(output: string): string[] {
  const files = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    const file = normalizePath(raw.trim());
    if (file.length > MAX_TEST_PATH) throw new Error(`the list command printed a test file path longer than ${MAX_TEST_PATH} characters: ${file.slice(0, 80)}…`);
    if (!file || file.startsWith("/") || /^[A-Za-z]:/.test(file) || file.split("/").includes("..") || /[\0-\x1f]/.test(file)) continue;
    files.add(file);
    if (files.size > MAX_TEST_FILES) throw new Error(`the list command printed more than ${MAX_TEST_FILES} test files`);
  }
  if (!files.size) throw new Error("the list command printed no test file (one path per line)");
  return [...files].sort();
}

const normalizePath = (p: string) => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "");

/**
 * The longest time one test file may have (ms). Pull request code writes the report: a longer (or
 * not finite) time counts as none, so one report cannot skew the plans of every other pull request.
 */
export const MAX_FILE_MS = 24 * 3600_000;

/**
 * The time of each test file in a JUnit XML report, ms: Playwright and Vitest write one
 * `<testsuite name="<file>" time="<seconds>">` per file (times of suites with the same name add up).
 * Only read as data: attribute values, nothing else.
 */
export function parseJUnit(xml: string): Map<string, number> {
  const times = new Map<string, number>();
  // A tag ends at the next "<" too (none is valid inside one): every attempt stops there, so a
  // report of "<testsuite " repeated without ">" is read in linear time.
  for (const m of xml.matchAll(/<testsuite\b([^<>]*)>/g)) {
    const attrs = m[1];
    const name = attr(attrs, "name");
    if (!name) continue;
    const ms = Math.round(Number(attr(attrs, "time") ?? "0") * 1000);
    const file = normalizePath(name);
    times.set(file, (times.get(file) ?? 0) + (Number.isFinite(ms) && ms > 0 && ms <= MAX_FILE_MS ? ms : 0));
  }
  for (const [file, ms] of times) if (ms > MAX_FILE_MS) times.set(file, 0);
  return times;
}

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(attrs) ?? new RegExp(`\\s${name}='([^']*)'`).exec(attrs);
  return m ? decodeXml(m[1]) : null;
}

/** A numeric character reference; one that is no character (PR code writes the report) stays as written. */
const codePoint = (n: number, written: string) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : written);

const decodeXml = (s: string) =>
  s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (all, e: string) =>
    e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : e === "amp" ? "&" : codePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)), all)
  );

/**
 * The report's time of each listed file, null for a file it has no result for. A report name stands
 * for a listed file when it is the same path, or when one ends with the other at a folder boundary (a
 * runner may name files from its test folder, the list from the repository root). Each report name
 * proves one file only: a name that several listed files could mean (two `login.spec.ts` in different
 * folders) proves none of them but an exact match, and a file several names could mean is not proven.
 */
export function reportTimes(files: readonly string[], report: ReadonlyMap<string, number>): Map<string, number | null> {
  // The report names that end with a listed file at a folder boundary ("a/b/c.ts" for "b/c.ts"), by
  // that file. A name comes from pull request code and may be megabytes long: only its suffixes no
  // longer than a listed path can be one, and only matches are kept.
  const listed = new Set(files);
  const bySuffix = new Map<string, string[]>();
  for (const name of report.keys()) {
    for (let cut = name.lastIndexOf("/"); cut >= 0 && name.length - cut - 1 <= MAX_TEST_PATH; cut = cut > 0 ? name.lastIndexOf("/", cut - 1) : -1) {
      const suffix = name.slice(cut + 1);
      if (!listed.has(suffix)) continue;
      const list = bySuffix.get(suffix);
      if (list) list.push(name);
      else bySuffix.set(suffix, [name]);
    }
  }
  const chosen = new Map<string, string | null>();
  const claims = new Map<string, number>();
  for (const file of files) {
    let name: string | null = null;
    if (report.has(file)) name = file;
    else {
      const parts = file.split("/");
      const candidates = new Set<string>(bySuffix.get(file) ?? []);
      for (let i = 1; i < parts.length; i++) {
        const suffix = parts.slice(i).join("/");
        if (report.has(suffix)) candidates.add(suffix);
      }
      if (candidates.size === 1) name = [...candidates][0];
    }
    chosen.set(file, name);
    if (name !== null) claims.set(name, (claims.get(name) ?? 0) + 1);
  }
  return new Map(files.map((file) => {
    const name = chosen.get(file) ?? null;
    return [file, name !== null && (name === file || claims.get(name) === 1) ? report.get(name)! : null];
  }));
}

/** The shard's files its report has no result for: the shard proves it ran each of its files. */
export function missingFromReport(files: readonly string[], report: ReadonlyMap<string, number>): string[] {
  const times = reportTimes(files, report);
  return files.filter((f) => times.get(f) === null);
}

/**
 * The workspace belongs to pull request code, which may have put a link anywhere in it: ReviewBot
 * writes and reads the shard files only through real folders inside it, never through a link.
 */
function insideReal(tree: string, rel: string, makeDirs: boolean): string {
  const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length || parts.includes("..") || path.isAbsolute(rel)) throw new Error(`${rel} is not a path inside the workspace`);
  const root = realpathSync(tree);
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      if (!makeDirs) throw Object.assign(new Error(`${rel} does not exist`), { code: "ENOENT" });
      mkdirSync(dir, { mode: 0o755 });
      st = lstatSync(dir);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${rel}: ${part} is not a folder of the workspace`);
  }
  return path.join(dir, parts[parts.length - 1]);
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/**
 * Never wait on a named pipe pull request code may have put at the path: opened without waiting, a
 * pipe is then refused as not a file (a blocking open would freeze the whole process).
 */
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/** Writes a file ReviewBot makes for a shard (its list of test files) into the workspace. */
export function writeInside(tree: string, rel: string, content: string): void {
  const file = insideReal(tree, rel, true);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW | NONBLOCK, 0o644);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${rel} is not a file`);
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/** The most a shard's report may weigh. */
export const MAX_REPORT_BYTES = 8 * 1024 * 1024;

/** A shard's JUnit report, read from the workspace: the time of each file in it (parseJUnit). */
export function readShardReport(tree: string, rel: string): Map<string, number> {
  let fd: number;
  try {
    fd = openSync(insideReal(tree, rel, false), constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? `no test report at ${rel}` : code === "ELOOP" ? `the test report ${rel} is a link` : code === "ENXIO" ? `the test report ${rel} is not a file` : errorText(error, rel));
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`the test report ${rel} is not a file`);
    if (st.size > MAX_REPORT_BYTES) throw new Error(`the test report ${rel} is larger than ${MAX_REPORT_BYTES / 1024 / 1024} MB`);
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (!n) break;
      read += n;
    }
    return parseJUnit(buf.subarray(0, read).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

const errorText = (error: unknown, rel: string) => (error instanceof Error && /not a folder|inside the workspace/.test(error.message) ? error.message : `the test report ${rel} could not be read`);
