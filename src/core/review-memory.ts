import { existsSync, readdirSync, readFileSync } from "node:fs";
import { errorMessage, log, readJson, writeFileAtomic } from "../util.js";

/**
 * How much memory an AI review batch really takes, learned by measuring. A provider with its own
 * tools runs a process per batch here (an HTTP API batch runs on the provider's machines and takes
 * no budget). Its first estimate is what the provider declares (`batchMemoryMb`); every batch's peak
 * is measured from /proc while it runs, and once there are MIN_SAMPLES peaks for a provider kind
 * and model, the estimate is their 90th percentile plus a margin: an average would be exceeded by
 * every other batch. Outside Linux (no /proc) nothing is measured and the declared estimate stays.
 */

/** Peaks kept per provider kind and model; the oldest go first. */
export const MAX_SAMPLES = 50;
/** Peaks needed before they replace the declared estimate. */
export const MIN_SAMPLES = 5;
/** The 90th percentile is planned with this many percent (in whole numbers: no float rounding up). */
const MARGIN_PERCENT = 110;
const MB = 1024 * 1024;

/** The 90th percentile of the peaks plus the margin, in whole MB; null below MIN_SAMPLES. */
export function learnedEstimate(peaks: readonly number[]): number | null {
  if (peaks.length < MIN_SAMPLES) return null;
  const sorted = [...peaks].sort((a, b) => a - b);
  const p90 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
  return Math.ceil((p90 * MARGIN_PERCENT) / 100);
}

/** The measured peaks per `<kind>/<model>`, kept in /data/review-memory.json (no secrets in it). */
export class ReviewMemory {
  private peaks: Record<string, number[]> = {};
  private file: string | null = null;

  /** Reads and from now on writes the file; without it the peaks live in memory only (tests). */
  /** The file only caches estimates: one that cannot be read is started over, never a failed start. */
  load(file: string): void {
    this.file = file;
    let stored: Record<string, unknown> = {};
    try {
      const read = readJson<unknown>(file);
      if (read && typeof read === "object" && !Array.isArray(read)) stored = read as Record<string, unknown>;
    } catch (error) {
      log(`${file} could not be read (${errorMessage(error)}); the memory of review batches is measured again from scratch`);
    }
    this.peaks = {};
    for (const [key, list] of Object.entries(stored)) {
      if (Array.isArray(list)) this.peaks[key] = list.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0).slice(-MAX_SAMPLES);
    }
  }

  record(key: string, peakMb: number): void {
    if (!(peakMb > 0)) return;
    this.peaks[key] = [...(this.peaks[key] ?? []), Math.round(peakMb)].slice(-MAX_SAMPLES);
    if (!this.file) return;
    // A statistic: a failed write (disk full, read-only volume) keeps the peak in memory and never fails the review.
    try {
      writeFileAtomic(this.file, JSON.stringify(this.peaks, null, 2), 0o644);
    } catch (error) {
      log(`${this.file} could not be written: ${errorMessage(error)}`);
    }
  }

  /** The estimate for a batch: learned from the peaks, else the declared one. */
  estimate(key: string, declaredMb: number): { mb: number; measured: number; learned: boolean } {
    const peaks = this.peaks[key] ?? [];
    const learned = learnedEstimate(peaks);
    return { mb: learned ?? declaredMb, measured: peaks.length, learned: learned !== null };
  }

  forget(): void {
    this.peaks = {};
  }
}

/** The one store of this ReviewBot process (loaded in main.ts). */
export const reviewMemory = new ReviewMemory();

/** The key of a provider kind and model in the store. */
export const memoryKey = (kind: string, model: string) => `${kind}/${model}`;

/**
 * Memory of the processes in the given process groups, in MB (Linux; null elsewhere). A batch's
 * process runs in a group of its own (src/core/run.ts), so its group holds everything it started.
 */
export function groupsRssMb(groups: ReadonlySet<number>, proc = "/proc"): number | null {
  if (!existsSync(`${proc}/self/stat`)) return null;
  let kb = 0;
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // stat: "pid (comm) state ppid pgrp ..."; comm may hold spaces and parentheses.
      const stat = readFileSync(`${proc}/${name}/stat`, "utf8");
      const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      if (!groups.has(pgrp)) continue;
      const rss = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`${proc}/${name}/status`, "utf8"));
      if (rss) kb += Number(rss[1]);
    } catch {
      // The process ended while it was read.
    }
  }
  return kb / 1024;
}

/** Samples the memory of a batch's processes every `everyMs` and keeps the peak. */
export class PeakSampler {
  private readonly groups = new Set<number>();
  private peakMb = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(
    everyMs = 2000,
    private readonly read: (groups: ReadonlySet<number>) => number | null = groupsRssMb
  ) {
    this.timer = setInterval(() => this.sample(), everyMs);
    this.timer.unref();
  }

  /** A process the batch started (the leader of its process group). */
  watch(pid: number): void {
    this.groups.add(pid);
    this.sample();
  }

  /** Stops sampling; the peak in MB, or null when nothing could be measured. */
  stop(): number | null {
    clearInterval(this.timer);
    this.sample();
    return this.peakMb > 0 ? this.peakMb : null;
  }

  private sample(): void {
    if (!this.groups.size) return;
    let mb: number | null;
    try {
      mb = this.read(this.groups);
    } catch {
      return; // a measurement only: /proc could not be read this time
    }
    if (mb !== null && mb > this.peakMb) this.peakMb = mb;
  }
}

/**
 * Memory the container can still use, in MB, from its cgroup (v2, else v1); null without a limit or
 * outside a container. Reclaimable page cache (inactive files) counts as free.
 */
export function containerFreeMb(root = "/sys/fs/cgroup"): number | null {
  const read = (file: string) => {
    try {
      return readFileSync(`${root}/${file}`, "utf8").trim();
    } catch {
      return null;
    }
  };
  const stat = (text: string | null, field: string) => Number(new RegExp(`^${field} (\\d+)$`, "m").exec(text ?? "")?.[1] ?? 0);
  const v2 = read("memory.max");
  if (v2 !== null) {
    const current = Number(read("memory.current"));
    if (v2 === "max" || !Number.isFinite(current)) return null;
    return (Number(v2) - current + stat(read("memory.stat"), "inactive_file")) / MB;
  }
  const limitText = read("memory/memory.limit_in_bytes");
  const usageText = read("memory/memory.usage_in_bytes");
  if (limitText === null || usageText === null) return null;
  const limit = Number(limitText);
  const usage = Number(usageText);
  // v1 without a limit reports a number close to 2^63.
  if (!Number.isFinite(limit) || !Number.isFinite(usage) || limit >= 2 ** 60) return null;
  return (limit - usage + stat(read("memory/memory.stat"), "total_inactive_file")) / MB;
}
