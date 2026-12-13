import { readFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { errorMessage, log, readJson, writeFileAtomic } from "../util.js";
import { learnedEstimate, MAX_SAMPLES } from "./review-memory.js";

/**
 * How long a command stage takes and how much memory it needs, learned from its successful runs
 * (per repository and stage id). The memory estimate is the 90th percentile of the measured peaks
 * plus a margin, as for AI review batches (src/core/review-memory.ts), once there are enough of them;
 * before that a stage counts with 0 MB. The usual duration is the median: the stages of a run that
 * are ready together start longest first, so the longest does not start last.
 */

/** `cores`: the processor time of a run over its duration (the cores it kept busy), ×100 to keep integers. */
type Samples = { peaksMb: number[]; durationsMs: number[]; cores: number[] };

export type StageEstimate = {
  /** Memory planned for the stage, in MB; 0 until enough peaks were measured. */
  memoryMb: number;
  /** The median duration of its successful runs, in ms; null before the first. */
  durationMs: number | null;
  /** Successful runs measured (the latest MAX_SAMPLES count). */
  measured: number;
  /** The cores it keeps busy (median of its processor time over its duration); null before it was measured. */
  cores: number | null;
};

const median = (list: readonly number[]): number | null => {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

const positive = (list: unknown): number[] =>
  Array.isArray(list) ? list.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0).slice(-MAX_SAMPLES) : [];

export const stageKey = (repo: string, stageId: string) => `${repo.toLowerCase()}/${stageId}`;

/** The measured stages, kept in /data/stage-stats.json (no secrets in it). */
export class StageStats {
  private samples: Record<string, Samples> = {};
  private file: string | null = null;

  /** Reads and from now on writes the file; without it the samples live in memory only (tests). A file that cannot be read starts over. */
  load(file: string): void {
    this.file = file;
    let stored: Record<string, unknown> = {};
    try {
      const read = readJson<unknown>(file);
      if (read && typeof read === "object" && !Array.isArray(read)) stored = read as Record<string, unknown>;
    } catch (error) {
      log(`${file} could not be read (${errorMessage(error)}); the time and memory of stages are measured again from scratch`);
    }
    this.samples = {};
    for (const [key, value] of Object.entries(stored)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      this.samples[key] = { peaksMb: positive(v.peaksMb), durationsMs: positive(v.durationsMs), cores: positive(v.cores) };
    }
  }

  /** A successful run of the stage: how long it took, its peak memory and its processor time (null when not measured). */
  record(key: string, durationMs: number, peakMb: number | null, cpuMs: number | null = null): void {
    const s = (this.samples[key] ??= { peaksMb: [], durationsMs: [], cores: [] });
    if (cpuMs !== null && cpuMs > 0 && durationMs > 0) s.cores = [...s.cores, Math.max(1, Math.round((cpuMs / durationMs) * 100))].slice(-MAX_SAMPLES);
    if (durationMs > 0) s.durationsMs = [...s.durationsMs, Math.round(durationMs)].slice(-MAX_SAMPLES);
    if (peakMb !== null && peakMb > 0) s.peaksMb = [...s.peaksMb, Math.round(peakMb)].slice(-MAX_SAMPLES);
    if (!this.file) return;
    // A statistic: a failed write keeps the samples in memory and never fails the run.
    try {
      // A stage measured before its processor time was keeps the file as it was.
      const stored = Object.fromEntries(Object.entries(this.samples).map(([k, v]) => [k, v.cores.length ? v : { peaksMb: v.peaksMb, durationsMs: v.durationsMs }]));
      writeFileAtomic(this.file, JSON.stringify(stored, null, 2), 0o644);
    } catch (error) {
      log(`${this.file} could not be written: ${errorMessage(error)}`);
    }
  }

  estimate(key: string): StageEstimate {
    const s = this.samples[key];
    if (!s) return { memoryMb: 0, durationMs: null, measured: 0, cores: null };
    const cores = median(s.cores);
    return { memoryMb: learnedEstimate(s.peaksMb) ?? 0, durationMs: median(s.durationsMs), measured: s.durationsMs.length, cores: cores === null ? null : cores / 100 };
  }

  forget(): void {
    this.samples = {};
  }
}

/** The one store of this ReviewBot process (loaded in main.ts). */
export const stageStats = new StageStats();

/** The container's memory limit in MB (cgroup v2, else v1); null without one. */
export function containerLimitMb(root = "/sys/fs/cgroup"): number | null {
  const read = (file: string) => {
    try {
      return readFileSync(`${root}/${file}`, "utf8").trim();
    } catch {
      return null;
    }
  };
  const v2 = read("memory.max");
  if (v2 !== null) return v2 === "max" || !Number.isFinite(Number(v2)) ? null : Number(v2) / (1024 * 1024);
  const v1 = Number(read("memory/memory.limit_in_bytes"));
  // v1 without a limit reports a number close to 2^63.
  return Number.isFinite(v1) && v1 > 0 && v1 < 2 ** 60 ? v1 / (1024 * 1024) : null;
}

/**
 * The cores this container may use: its processor quota (cgroup v2 `cpu.max`, else v1 `cpu.cfs_*`)
 * within the processors it may run on. A container started with `--cpus 6` on a 16-core machine has 6.
 */
export function containerCpus(root = "/sys/fs/cgroup", processors: () => number = availableParallelism): number {
  const read = (file: string) => {
    try {
      return readFileSync(`${root}/${file}`, "utf8").trim();
    } catch {
      return null;
    }
  };
  const all = Math.max(1, processors());
  let quota: number | null = null;
  const v2 = read("cpu.max")?.split(/\s+/);
  if (v2 && v2[0] !== "max" && Number(v2[0]) > 0 && Number(v2[1]) > 0) quota = Number(v2[0]) / Number(v2[1]);
  else if (!v2) {
    const q = Number(read("cpu/cpu.cfs_quota_us"));
    const p = Number(read("cpu/cpu.cfs_period_us"));
    if (q > 0 && p > 0) quota = q / p;
  }
  return quota === null ? all : Math.max(0.1, Math.min(all, Math.round(quota * 10) / 10));
}

/** The share of the memory planned for stages when `stageMemoryBudgetMb` is 0. */
const AUTO_SHARE_PERCENT = 85;

/** The stage memory budget in MB: the setting, or with 0 a share of the container's limit (of the machine's memory without one). */
export function stageBudgetMb(setting: number, limitMb: () => number | null = containerLimitMb, machineMb: () => number = () => totalmem() / (1024 * 1024)): number {
  if (setting > 0) return setting;
  return Math.floor(((limitMb() ?? machineMb()) * AUTO_SHARE_PERCENT) / 100);
}
