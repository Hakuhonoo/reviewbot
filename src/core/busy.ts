import type { RunRecord } from "./runs.js";

/**
 * When the places of each computer were busy, for the Today strip of the Helpers page: one span per
 * stage (or shard) that held a place, here or on a helper. `to` null: it still runs. `stage` names
 * the stage (`<run id>/<stage id>`), so the shards of one stage count as one stage.
 */
export type BusySpan = { from: number; to: number | null; stage: string };
export type BusySpans = { here: BusySpan[]; helpers: Record<string, BusySpan[]> };

type Where = { helperId: string; fellBack?: string; sentAt?: number; droppedAt?: number };
type Timed = { state: string; startedAt?: number; slotAt?: number; finishedAt?: number; where?: Where };

/**
 * The places one run's stages held. A place here is held from when the stage (or shard) got its room
 * (`slotAt`) until it ended; on a helper from when it was sent there. A stage a helper dropped held a
 * place there from when it was sent until it was dropped (runs from before that was kept show only
 * the part here). A stage that waited for room and never got it held nothing; AI reviews hold no
 * stage place. One not ended yet runs until now (`to` null) while its run runs, else until its run ended.
 */
export function runSpans(run: RunRecord, out: BusySpans): void {
  const end = (t: Timed) => t.finishedAt ?? (run.status === "running" ? null : run.finishedAt ?? null);
  const add = (list: BusySpan[], from: number | undefined, to: number | null, stage: string) => {
    if (from === undefined || (to !== null && to <= from)) return;
    list.push({ from, to, stage });
  };
  const helper = (id: string) => (out.helpers[id] ??= []);
  const place = (t: Timed, stage: string, helperFrom: number | undefined) => {
    const w = t.where;
    if (w && !w.fellBack) return add(helper(w.helperId), helperFrom, end(t), stage);
    if (w?.fellBack && w.sentAt !== undefined && w.droppedAt !== undefined) add(helper(w.helperId), w.sentAt, w.droppedAt, stage);
    add(out.here, t.slotAt, end(t), stage);
  };
  for (const s of run.stages) {
    const stage = `${run.id}/${s.id}`;
    if (s.shards?.length) {
      // A split stage holds its shards' places; it lists its files here meanwhile, which takes no room.
      for (const sh of s.shards) place(sh, stage, sh.startedAt);
    } else {
      place(s, stage, s.slotAt ?? s.startedAt);
    }
  }
}

/** The spans of these runs that reach past `since`, earliest first. */
export function busySpans(runs: Iterable<RunRecord>, since: number): BusySpans {
  const out: BusySpans = { here: [], helpers: {} };
  for (const run of runs) {
    if (run.finishedAt !== undefined && run.finishedAt < since) continue;
    runSpans(run, out);
  }
  const keep = (list: BusySpan[]) => list.filter((x) => x.to === null || x.to > since).sort((a, b) => a.from - b.from);
  out.here = keep(out.here);
  for (const id of Object.keys(out.helpers)) {
    out.helpers[id] = keep(out.helpers[id]);
    if (!out.helpers[id].length) delete out.helpers[id];
  }
  return out;
}

/** The most spans at one time (at least 1): how many places this computer showed it has, when no count is set. */
export function peakSpans(list: BusySpan[], now: number): number {
  const edges: [number, number][] = [];
  for (const x of list) edges.push([x.from, 1], [x.to ?? now, -1]);
  // An end before a start at the same moment: back to back is not at once.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let at = 0;
  let peak = 1;
  for (const [, d] of edges) peak = Math.max(peak, (at += d));
  return peak;
}
