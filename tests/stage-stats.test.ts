import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { containerCpus, containerLimitMb, stageBudgetMb, stageKey, StageStats } from "../src/core/stage-stats.js";

describe("the learned time and memory of command stages", () => {
  it("counts with 0 MB and no usual time until measured; then the median time, and the memory once five peaks are known", () => {
    const stats = new StageStats();
    const key = stageKey("Acme/App", "e2e-1");
    expect(key).toBe("acme/app/e2e-1");
    expect(stats.estimate(key)).toEqual({ memoryMb: 0, durationMs: null, measured: 0, cores: null });
    stats.record(key, 60_000, 3000);
    stats.record(key, 80_000, null);
    expect(stats.estimate(key)).toEqual({ memoryMb: 0, durationMs: 70_000, measured: 2, cores: null });
    for (const peak of [3100, 3200, 3300, 3400]) stats.record(key, 70_000, peak);
    // The 90th percentile of the five peaks (3400) plus 10%.
    expect(stats.estimate(key)).toEqual({ memoryMb: 3740, durationMs: 70_000, measured: 6, cores: null });
    // With its processor time: the cores it keeps busy, the median of its runs.
    stats.record(key, 60_000, null, 120_000);
    stats.record(key, 60_000, null, 30_000);
    stats.record(key, 60_000, null, 60_000);
    expect(stats.estimate(key).cores).toBe(1);
  });

  it("the cores of the container: its processor quota within the processors it may use", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-cgroup-"));
    expect(containerCpus(dir, () => 16)).toBe(16);
    writeFileSync(path.join(dir, "cpu.max"), "600000 100000\n");
    expect(containerCpus(dir, () => 16)).toBe(6);
    expect(containerCpus(dir, () => 4)).toBe(4);
    writeFileSync(path.join(dir, "cpu.max"), "max 100000\n");
    expect(containerCpus(dir, () => 8)).toBe(8);
    writeFileSync(path.join(dir, "cpu.max"), "150000 100000\n");
    expect(containerCpus(dir, () => 8)).toBe(1.5);
  });

  it("keeps the samples in its file and reads them back; what is not a positive number is dropped, a broken file starts over", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-stats-"));
    const file = path.join(dir, "stage-stats.json");
    const stats = new StageStats();
    stats.load(file);
    stats.record("acme/app/lint", 30_000, 500);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "acme/app/lint": { peaksMb: [500], durationsMs: [30_000] } });

    writeFileSync(file, JSON.stringify({ "acme/app/lint": { peaksMb: [500, -1, "x", null], durationsMs: [30_000, 0] }, broken: 5 }));
    const again = new StageStats();
    again.load(file);
    expect(again.estimate("acme/app/lint")).toEqual({ memoryMb: 0, durationMs: 30_000, measured: 1, cores: null });

    writeFileSync(file, "{not json");
    const fresh = new StageStats();
    fresh.load(file);
    expect(fresh.estimate("acme/app/lint").measured).toBe(0);
  });

  it("the budget: the setting, or with 0 85% of the container's limit, of the machine's memory without one", () => {
    expect(stageBudgetMb(12_000, () => 32_000, () => 64_000)).toBe(12_000);
    expect(stageBudgetMb(0, () => 20_000, () => 64_000)).toBe(17_000);
    expect(stageBudgetMb(0, () => null, () => 10_000)).toBe(8500);
  });

  it("reads the container's limit from cgroup v2 or v1; none when unlimited", () => {
    const v2 = mkdtempSync(path.join(os.tmpdir(), "reviewbot-cg-"));
    writeFileSync(path.join(v2, "memory.max"), `${8 * 1024 * 1024 * 1024}\n`);
    expect(containerLimitMb(v2)).toBe(8192);
    writeFileSync(path.join(v2, "memory.max"), "max\n");
    expect(containerLimitMb(v2)).toBeNull();
    const none = mkdtempSync(path.join(os.tmpdir(), "reviewbot-cg-"));
    expect(containerLimitMb(none)).toBeNull();
  });
});
