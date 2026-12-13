import { errorMessage, log, readJson, writeFileAtomic } from "../util.js";
import type { JobEvents } from "./protocol.js";

/**
 * A helper's own record of its last days, for its Overview (the Activity panel): the stages it ran
 * (which pull request and stage, from when to when, how they ended) and the periods it was in touch
 * with the main ReviewBot (its reports went through), so a quiet stretch reads as idle and a gap as
 * offline. Kept in /data/helper-journal.json, the last JOURNAL_DAYS only. No log, no description,
 * nothing secret: names, times and outcomes.
 */

export const JOURNAL_DAYS = 7;
const KEEP_MS = JOURNAL_DAYS * 86_400_000;
/** Far more stages than a helper runs in a week; the oldest go first. */
const MAX_STAGES = 20_000;
const MAX_ONLINE = 5_000;
/** A report this long after the one before starts a new period: in between, the helper counts as offline. */
export const ONLINE_GAP_MS = 60_000;
/** While nothing else changes, the end of the current period is written this often. */
const SAVE_ONLINE_MS = 60_000;

/**
 * How a stage ended here: passed, failed, cancelled (the main ReviewBot called it off), or dropped (the
 * helper could not prepare or run it, so it went back and ran again on the main computer).
 */
export type HelperStageOutcome = "passed" | "failed" | "cancelled" | "dropped";
export type HelperStageEntry = { repo: string; number: number; stage: string; startedAt: number; endedAt: number; outcome: HelperStageOutcome };
export type HelperOnline = { from: number; to: number };
/** What GET /api/helper-mode/activity answers: the record plus what the client needs to draw it. */
export type HelperActivity = { now: number; capacity: number; stages: HelperStageEntry[]; online: HelperOnline[] };

const OUTCOMES = new Set<HelperStageOutcome>(["passed", "failed", "cancelled", "dropped"]);

/** The outcome of a job's result; `cancelled`: its stop switch was pulled (any error then is the cancel's). */
export function journalOutcome(result: NonNullable<JobEvents["result"]>, cancelled: boolean): HelperStageOutcome {
  if (cancelled || (result.state === "failure" && result.description === "Cancelled")) return "cancelled";
  if (result.state === "success") return "passed";
  if (result.state === "failure") return "failed";
  return "dropped";
}

const time = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const name = (v: unknown): v is string => typeof v === "string" && v.length <= 200;

function parseStage(v: unknown): HelperStageEntry | null {
  const e = v as Partial<HelperStageEntry> | null;
  if (!e || typeof e !== "object") return null;
  if (!name(e.repo) || !name(e.stage) || !Number.isInteger(e.number) || (e.number as number) < 0) return null;
  if (!time(e.startedAt) || !time(e.endedAt) || e.endedAt < e.startedAt || !OUTCOMES.has(e.outcome as HelperStageOutcome)) return null;
  return { repo: e.repo, number: e.number as number, stage: e.stage, startedAt: e.startedAt, endedAt: e.endedAt, outcome: e.outcome as HelperStageOutcome };
}

function parseOnline(v: unknown): HelperOnline | null {
  const o = v as Partial<HelperOnline> | null;
  if (!o || typeof o !== "object" || !time(o.from) || !time(o.to) || o.to < o.from) return null;
  return { from: o.from, to: o.to };
}

export class HelperJournal {
  private stages: HelperStageEntry[] = [];
  private periods: HelperOnline[] = [];
  private savedAt = 0;
  private stopped = false;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now
  ) {
    try {
      const stored = readJson<{ stages?: unknown; online?: unknown }>(file);
      if (stored && typeof stored === "object") {
        this.stages = (Array.isArray(stored.stages) ? stored.stages : []).map(parseStage).filter((e): e is HelperStageEntry => !!e);
        this.periods = (Array.isArray(stored.online) ? stored.online : []).map(parseOnline).filter((e): e is HelperOnline => !!e);
      }
    } catch (error) {
      // A damaged file: the record starts again (it is only for the Overview).
      log(`the helper's activity record could not be read (it starts again): ${errorMessage(error)}`);
    }
    this.prune();
  }

  /** A stage that ended here. */
  recordStage(entry: HelperStageEntry): void {
    const e = parseStage({ ...entry, repo: entry.repo.slice(0, 200), stage: entry.stage.slice(0, 200) });
    if (!e || this.stopped) return;
    this.stages.push(e);
    this.save();
  }

  /** A report went through: the helper is in touch with the main ReviewBot now. */
  reported(): void {
    if (this.stopped) return;
    const now = this.now();
    // The period that reached furthest (by its end, not its start: the clock may have been ahead).
    const last = this.periods.reduce<HelperOnline | undefined>((a, p) => (!a || p.to > a.to ? p : a), undefined);
    if (last && now < last.to) {
      // The clock went back: the period goes on from now (what lay ahead of now was never real), no new
      // one for each report until the clock catches up.
      last.to = now;
      if (now < last.from) last.from = now;
      if (now - this.savedAt >= SAVE_ONLINE_MS || now < this.savedAt) this.save();
      return;
    }
    if (last && now - last.to <= ONLINE_GAP_MS) {
      last.to = now;
      if (now - this.savedAt >= SAVE_ONLINE_MS) this.save();
      return;
    }
    this.periods.push({ from: now, to: now });
    this.save();
  }

  /** The record of the last JOURNAL_DAYS, oldest first. */
  snapshot(): { stages: HelperStageEntry[]; online: HelperOnline[] } {
    this.prune();
    return { stages: this.stages.map((e) => ({ ...e })), online: this.periods.map((o) => ({ ...o })) };
  }

  /** Leaving helper mode: nothing more is written. */
  stop(): void {
    this.stopped = true;
  }

  private prune() {
    const from = this.now() - KEEP_MS;
    this.stages = this.stages.filter((e) => e.endedAt >= from).sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_STAGES);
    this.periods = this.periods.filter((o) => o.to >= from).sort((a, b) => a.from - b.from).slice(-MAX_ONLINE);
  }

  private save() {
    this.prune();
    this.savedAt = this.now();
    try {
      writeFileAtomic(this.file, `${JSON.stringify({ stages: this.stages, online: this.periods })}\n`, 0o600);
    } catch (error) {
      // Only the Overview loses: the stage itself is not affected.
      log(`the helper's activity record could not be written: ${errorMessage(error)}`);
    }
  }
}
