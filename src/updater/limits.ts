import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { errorMessage, writeFileAtomic } from "../util.js";
import type { Docker } from "./docker.js";
import { MAX_TEXT, readTail } from "./protocol.js";

/**
 * The cores and memory of the bot's container, changed from the admin UI (Helpers → Resources),
 * through the shared volume like the other updater files:
 *
 * - `limits.json` (bot → updater): the cores and memory the bot wants its container to have; null
 *   gives back that limit as the container had it before the first change (as installed);
 * - `limits-status.json` (updater → bot): what it applied last, the limits it had before, or why it
 *   could not;
 * - `limits-original.json` (updater only): the container's limits before the first change, kept
 *   until it has them again.
 *
 * The updater applies them to the running container (`docker update`): nothing restarts, and a
 * later switch to another version copies them with the rest of the container's settings. Only
 * these two numbers are read from the file, each within its bounds; nothing else of the container
 * can be changed through it. Each side parses what the other wrote as data.
 */

export const LIMITS_FILES = { wanted: "limits.json", status: "limits-status.json", original: "limits-original.json" } as const;
/** How long the bot holds new stages back for less memory without a status from the updater (it may be stopped). */
export const LIMITS_HOLD_MS = 60_000;
/** The longest new stages wait for less memory even while the updater keeps answering. */
export const LIMITS_HOLD_MAX_MS = 10 * 60_000;
export const LIMITS_TICK_MS = 5_000;
/** The least a container may be given: below this a stage does not start. */
export const MIN_LIMIT_MEMORY_MB = 1024;

export const wantedLimitsSchema = z.object({
  cpus: z.number().min(0.5).max(1024).nullable(),
  memoryMb: z.number().int().min(MIN_LIMIT_MEMORY_MB).max(16_777_216).nullable(),
});
export type WantedLimits = z.infer<typeof wantedLimitsSchema>;

const text = (max: number) => z.string().max(max).catch("");
export const limitsStatusSchema = z.object({
  at: text(40),
  /** What the container has now (null: no limit). */
  cpus: z.number().min(0).nullable().catch(null),
  memoryMb: z.number().min(0).nullable().catch(null),
  /** The limits before the first change, what a null gives back (null: none, or no change yet). */
  originalCpus: z.number().min(0).nullable().catch(null).default(null),
  originalMemoryMb: z.number().min(0).nullable().catch(null).default(null),
  error: text(MAX_TEXT + 100),
});
export type LimitsStatus = z.infer<typeof limitsStatusSchema>;

const parse = <T>(schema: z.ZodType<T>, raw: string | null): T | null => {
  if (!raw) return null;
  try {
    const result = schema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
};
export const parseWantedLimits = (raw: string | null) => parse(wantedLimitsSchema, raw);

/** The container's limits before the first change: the fields of its host configuration a change touches. */
const originalSchema = z.object({
  NanoCpus: z.number().int().min(0),
  CpuQuota: z.number().int().min(-1),
  CpuPeriod: z.number().int().min(0),
  Memory: z.number().int().min(0),
  MemorySwap: z.number().int().min(-1),
});
export type OriginalLimits = z.infer<typeof originalSchema>;
const parseOriginal = (raw: string | null) => parse(originalSchema, raw);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
export const originalOf = (hostConfig: Record<string, unknown>): OriginalLimits => ({
  NanoCpus: num(hostConfig.NanoCpus),
  CpuQuota: num(hostConfig.CpuQuota),
  CpuPeriod: num(hostConfig.CpuPeriod),
  Memory: num(hostConfig.Memory),
  MemorySwap: num(hostConfig.MemorySwap),
});
export const parseLimitsStatus = (raw: string | null) => parse(limitsStatusSchema, raw);

const MB = 1024 * 1024;
const NANO = 1e9;
/** Docker's CPU period when none is set, µs. */
const DEFAULT_CPU_PERIOD = 100_000;
/** The cores a host configuration gives: NanoCpus, else quota over period; null with neither. */
export const cpusOfHost = (hostConfig: Record<string, unknown>): number | null => {
  const nano = num(hostConfig.NanoCpus);
  const quota = num(hostConfig.CpuQuota);
  return nano ? nano / NANO : quota > 0 ? quota / (num(hostConfig.CpuPeriod) || DEFAULT_CPU_PERIOD) : null;
};

/**
 * What `docker update` must change so the container has `wanted`; null when it has it already. A
 * null field gives back the limit of `original` (the container before the first change); without
 * one, or when it had no limit then (an update cannot take a limit away), that limit stays.
 */
export function limitsUpdate(hostConfig: Record<string, unknown>, wanted: WantedLimits, original: OriginalLimits | null = null): Record<string, number> | null {
  const update: Record<string, number> = {};
  if (original && wanted.cpus === null) {
    if (original.NanoCpus > 0 && original.NanoCpus !== num(hostConfig.NanoCpus)) update.NanoCpus = original.NanoCpus;
    else if (original.NanoCpus === 0 && original.CpuQuota > 0 && (original.CpuQuota !== num(hostConfig.CpuQuota) || original.CpuPeriod !== num(hostConfig.CpuPeriod))) {
      update.CpuQuota = original.CpuQuota;
      update.CpuPeriod = original.CpuPeriod;
    }
  }
  if (original && wanted.memoryMb === null && original.Memory > 0 && original.Memory !== num(hostConfig.Memory)) {
    update.Memory = original.Memory;
    // 0 (never set): Docker's own default, twice the memory; -1 stays unlimited.
    update.MemorySwap = original.MemorySwap === 0 ? original.Memory * 2 : original.MemorySwap;
  }
  const nano = num(hostConfig.NanoCpus);
  if (wanted.cpus !== null) {
    // A container limited by quota and period (not --cpus) keeps that form: Docker refuses NanoCpus
    // beside a quota, and an update cannot clear the quota (0 means "no change").
    if (!nano && num(hostConfig.CpuQuota) > 0) {
      const period = num(hostConfig.CpuPeriod) || DEFAULT_CPU_PERIOD;
      const quota = Math.round(wanted.cpus * period);
      if (quota !== num(hostConfig.CpuQuota) || period !== num(hostConfig.CpuPeriod)) {
        update.CpuQuota = quota;
        update.CpuPeriod = period;
      }
    } else if (Math.round(wanted.cpus * NANO) !== nano) update.NanoCpus = Math.round(wanted.cpus * NANO);
  }
  const memory = typeof hostConfig.Memory === "number" ? hostConfig.Memory : 0;
  if (wanted.memoryMb !== null && wanted.memoryMb * MB !== memory) {
    update.Memory = wanted.memoryMb * MB;
    // The swap limit counts memory and swap together and may not be below the memory: the swap the
    // container had stays (none when it had none; -1, unlimited, stays unlimited).
    const swap = typeof hostConfig.MemorySwap === "number" ? hostConfig.MemorySwap : 0;
    if (swap === -1) update.MemorySwap = -1;
    else update.MemorySwap = update.Memory + (swap > 0 && memory > 0 ? Math.max(0, swap - memory) : 0);
  }
  return Object.keys(update).length ? update : null;
}

export type LimitsDeps = {
  docker: Docker;
  stateDir: string;
  /** The bot's container. */
  container: string;
  now: () => number;
  log: (level: "info" | "ok" | "error", text: string) => void;
};

/** The updater's side: applies what the bot wants to its container. */
export class LimitsKeeper {
  private lastKey = "";
  private lastError = "";

  constructor(private readonly d: LimitsDeps) {}

  async tick(): Promise<void> {
    const wanted = parseWantedLimits(readTail(path.join(this.d.stateDir, LIMITS_FILES.wanted)));
    const originalFile = path.join(this.d.stateDir, LIMITS_FILES.original);
    let original = parseOriginal(readTail(originalFile));
    if (!wanted || (wanted.cpus === null && wanted.memoryMb === null && !original)) return;
    const info = await this.d.docker.inspectContainer(this.d.container);
    if (!info) return;
    const update = limitsUpdate(info.HostConfig ?? {}, wanted, original);
    let error = "";
    if (update) {
      const key = JSON.stringify(update);
      try {
        // What it had before the first change, so a null can give it back later.
        if (!original) {
          original = originalOf(info.HostConfig ?? {});
          writeFileAtomic(originalFile, `${JSON.stringify(original)}\n`, 0o600);
        }
        await this.d.docker.update(info.Id, update);
        this.d.log("ok", `limits of ${this.d.container}: ${describe(wanted)}`);
        this.lastError = "";
      } catch (e) {
        error = `could not change the limits of ${this.d.container}: ${errorMessage(e)}`.replace(/[\u0000-\u001f]+/g, " ").slice(0, MAX_TEXT);
        // Logged once per change asked: the next ticks try again quietly.
        if (key !== this.lastKey || error !== this.lastError) this.d.log("error", error);
        this.lastError = error;
      }
      this.lastKey = key;
    }
    const now = update && !error ? ((await this.d.docker.inspectContainer(this.d.container)) ?? info) : info;
    const memory = typeof now.HostConfig?.Memory === "number" ? now.HostConfig.Memory : 0;
    // Both given back: nothing left to give back later (a container recreated by hand starts over).
    if (wanted.cpus === null && wanted.memoryMb === null && !error && original && !limitsUpdate(now.HostConfig ?? {}, wanted, original)) {
      rmSync(originalFile, { force: true });
      original = null;
    }

    const status: LimitsStatus = {
      at: new Date(this.d.now()).toISOString(),
      cpus: cpusOfHost(now.HostConfig ?? {}),
      memoryMb: memory ? Math.round(memory / MB) : null,
      originalCpus: original ? cpusOfHost(original) : null,
      originalMemoryMb: original && original.Memory ? Math.round(original.Memory / MB) : null,
      error,
    };
    writeFileAtomic(path.join(this.d.stateDir, LIMITS_FILES.status), `${JSON.stringify(status)}\n`, 0o600);
  }
}

const describe = (l: WantedLimits) => [l.cpus !== null ? `${l.cpus} cores` : "", l.memoryMb !== null ? `${Math.round((l.memoryMb / 1024) * 10) / 10} GB` : ""].filter(Boolean).join(", ") || "as before the first change";

/**
 * The bot's side: the limits it wants for its container, written for the updater. More memory or
 * any number of cores goes at once; less memory (also giving back a lower one it had before) waits
 * until nothing runs here (`busy`), and once written, `holding()` keeps new stages back until the
 * container has it, so a stage is never cut off by a limit below what it holds. The hold ends sooner
 * when the updater reports an error, or has written no status for LIMITS_HOLD_MS (no updater
 * running); never later than LIMITS_HOLD_MAX_MS.
 */
export class LimitsWriter {
  private wanted: WantedLimits | null = null;
  private written = "";
  /** The file's content last written, so an unchanged one is not written again every tick. */
  private file = "";
  /** Less memory written and not applied yet: new stages wait for it. */
  private lower: { memoryMb: number; at: number } | null = null;

  constructor(
    private readonly dir: string,
    private readonly opts: { busy: () => boolean; current: () => { memoryMb: number | null }; now?: () => number }
  ) {}

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  /** What to have from now on; null fields (or null) give a limit back as it was before the first change. */
  want(limits: WantedLimits | null): void {
    const next = limits ?? { cpus: null, memoryMb: null };
    // Another value replaces what an earlier lower one held for: flush() holds again if this one is lower.
    if (JSON.stringify(next) !== JSON.stringify(this.wanted)) this.lower = null;
    this.wanted = next;
    this.flush();
  }

  /** The memory a wanted value means: a null is the limit before the first change, when known. */
  private targetMb(w: WantedLimits): number | null {
    return w.memoryMb ?? this.status()?.originalMemoryMb ?? null;
  }

  /** What still waits (less memory while stages run), for the admin UI; "" when nothing does. */
  waiting(): string {
    const w = this.wanted;
    if (!w || JSON.stringify(w) === this.written) return "";
    const target = this.targetMb(w);
    return target !== null ? `${Math.round((target / 1024) * 10) / 10} GB of memory once the running stages end` : "";
  }

  /** Whether new stages should wait: less memory was written and the container does not have it yet. */
  holding(): boolean {
    if (!this.lower) return false;
    const now = this.opts.current().memoryMb;
    const t = this.now();
    const since = t - this.lower.at;
    const status = this.status();
    const statusAt = status ? Date.parse(status.at) : NaN;
    // Applied (within 1 MB: the limit of before is kept in whole MB); or the updater could not (its
    // error is shown); or it has not answered for a while.
    const failed = !!status?.error && statusAt > this.lower.at;
    const silent = since > LIMITS_HOLD_MS && !(statusAt > t - LIMITS_HOLD_MS);
    // No limit yet (null) is not the lower one applied: it holds on like any other.
    if ((now !== null && now < this.lower.memoryMb + 1) || failed || silent || since > LIMITS_HOLD_MAX_MS) {
      this.lower = null;
      return false;
    }
    return true;
  }

  /** Writes what is wanted when it may go now; called again every few seconds. */
  flush(): void {
    const w = this.wanted;
    if (!w) return;
    const key = JSON.stringify(w);
    if (key === this.written) return;
    // No updater volume (a ReviewBot run by hand): nothing applies them; the UI says so (no status).
    if (!existsSync(this.dir)) return;
    const now = this.opts.current().memoryMb;
    const target = this.targetMb(w);
    // No limit at all (null) is more than any limit.
    const less = target !== null && (now === null || target < now);
    // Less memory waits for no stage running; the cores go at once, with the memory it has now (not
    // null, which gives back the memory of before), rounded and at least MIN_LIMIT_MEMORY_MB so the
    // updater still reads the file. A container with no limit keeps none: null changes nothing then
    // (there is no lower limit of before to give back).
    const keep = now === null ? null : Math.max(MIN_LIMIT_MEMORY_MB, Math.round(now));
    const out: WantedLimits = less && this.opts.busy() ? { cpus: w.cpus, memoryMb: keep } : w;
    try {
      const content = `${JSON.stringify(out)}\n`;
      if (content !== this.file) writeFileAtomic(path.join(this.dir, LIMITS_FILES.wanted), content, 0o600);
      this.file = content;
      if (out === w) {
        this.written = key;
        // Written while nothing runs: no stage starts until the container has it.
        if (less) this.lower = { memoryMb: target, at: this.now() };
      }
    } catch {
      // Tried again at the next flush.
    }
  }

  status(): LimitsStatus | null {
    return parseLimitsStatus(readTail(path.join(this.dir, LIMITS_FILES.status)));
  }
}
