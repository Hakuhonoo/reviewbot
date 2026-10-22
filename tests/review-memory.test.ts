import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_SAMPLES, PeakSampler, ReviewMemory, containerFreeMb, groupsRssMb, learnedEstimate } from "../src/core/review-memory.js";

/** What an AI review batch really takes, measured (src/core/review-memory.ts). */

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "reviewbot-memory-"));

describe("the learned estimate", () => {
  it("is the 90th percentile of the peaks plus 10%, from 5 peaks on", () => {
    expect(learnedEstimate([400, 410, 420, 430])).toBeNull();
    expect(learnedEstimate([400, 410, 420, 430, 1000])).toBe(1100);
    // Ten peaks: the 9th smallest; one outlier above it does not count.
    expect(learnedEstimate([100, 100, 100, 100, 100, 100, 100, 100, 200, 5000])).toBe(220);
  });

  it("keeps the last peaks per kind and model in a file, and the declared estimate until there are enough", () => {
    const file = path.join(tmp(), "review-memory.json");
    const memory = new ReviewMemory();
    memory.load(file);
    expect(memory.estimate("k/m", 512)).toEqual({ mb: 512, measured: 0, learned: false });
    for (let i = 0; i < MAX_SAMPLES + 10; i++) memory.record("k/m", 300);
    memory.record("k/m", 0);
    expect(memory.estimate("k/m", 512)).toEqual({ mb: 330, measured: MAX_SAMPLES, learned: true });
    expect(memory.estimate("k/other", 512).learned).toBe(false);

    // Read back after a restart; anything that is not a peak is dropped.
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), "x/y": [1, "2", -3, null] }));
    const again = new ReviewMemory();
    again.load(file);
    expect(again.estimate("k/m", 512).measured).toBe(MAX_SAMPLES);
    expect(again.estimate("x/y", 512).measured).toBe(1);
  });

  it("is only a cache: a broken file starts over and a failed write keeps the peak, neither throws", () => {
    const dir = tmp();
    const file = path.join(dir, "review-memory.json");
    for (const text of ["{ truncated", "[1, 2]", "null"]) {
      writeFileSync(file, text);
      const memory = new ReviewMemory();
      expect(() => memory.load(file)).not.toThrow();
      expect(memory.estimate("k/m", 512)).toEqual({ mb: 512, measured: 0, learned: false });
    }
    // Its folder is a file: every write fails.
    const blocked = path.join(dir, "not-a-folder");
    writeFileSync(blocked, "x");
    const memory = new ReviewMemory();
    memory.load(path.join(blocked, "review-memory.json"));
    for (let i = 0; i < 5; i++) expect(() => memory.record("k/m", 300)).not.toThrow();
    expect(memory.estimate("k/m", 512)).toEqual({ mb: 330, measured: 5, learned: true });
  });
});

/** A fake /proc: pid → [process group, VmRSS in kB]. */
function fakeProc(processes: Record<number, [number, number]>): string {
  const proc = tmp();
  mkdirSync(path.join(proc, "self"));
  writeFileSync(path.join(proc, "self", "stat"), "1 (node) S 0 1");
  for (const [pid, [pgrp, kb]] of Object.entries(processes)) {
    mkdirSync(path.join(proc, pid));
    // A comm with spaces and parentheses must not shift the fields.
    writeFileSync(path.join(proc, pid, "stat"), `${pid} (we (ird) name) S 1 ${pgrp} ${pgrp} 0 -1`);
    writeFileSync(path.join(proc, pid, "status"), `Name:\tx\nVmPeak:\t 999999 kB\nVmRSS:\t ${kb} kB\n`);
  }
  return proc;
}

describe("measuring a batch's processes", () => {
  it("adds up the memory of every process in the batch's process groups", () => {
    const proc = fakeProc({ 100: [100, 204_800], 101: [100, 102_400], 102: [100, 51_200], 200: [200, 999_999] });
    expect(groupsRssMb(new Set([100]), proc)).toBe(350);
    expect(groupsRssMb(new Set([100, 200]), proc)).toBeCloseTo(350 + 999_999 / 1024);
    expect(groupsRssMb(new Set([300]), proc)).toBe(0);
    // No /proc (not Linux): nothing measured.
    expect(groupsRssMb(new Set([100]), tmp())).toBeNull();
  });

  it("keeps the peak over the batch, of all the processes it started", () => {
    const readings = [100, 400, 250];
    const seen: number[][] = [];
    const sampler = new PeakSampler(60_000, (groups) => {
      seen.push([...groups]);
      return readings.shift() ?? 0;
    });
    sampler.watch(10);
    sampler.watch(11);
    expect(sampler.stop()).toBe(400);
    expect(seen.at(-1)).toEqual([10, 11]);
    expect(new PeakSampler(60_000, () => null).stop()).toBeNull();
    // A reading that fails is skipped, never thrown into the batch.
    const failing = new PeakSampler(60_000, () => {
      throw new Error("EACCES");
    });
    expect(() => failing.watch(1)).not.toThrow();
    expect(failing.stop()).toBeNull();
  });
});

describe("free memory of the container", () => {
  const cgroup = (files: Record<string, string>) => {
    const root = tmp();
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text);
    }
    return root;
  };
  const MB = 1024 * 1024;

  it("cgroup v2: the limit less what is used, reclaimable file cache counted as free", () => {
    expect(containerFreeMb(cgroup({ "memory.max": `${4096 * MB}\n`, "memory.current": `${3000 * MB}\n`, "memory.stat": `anon 1\ninactive_file ${500 * MB}\n` }))).toBe(1596);
    expect(containerFreeMb(cgroup({ "memory.max": "max\n", "memory.current": "1" }))).toBeNull();
  });

  it("cgroup v1, and none at all", () => {
    expect(containerFreeMb(cgroup({ "memory/memory.limit_in_bytes": `${2048 * MB}`, "memory/memory.usage_in_bytes": `${1024 * MB}`, "memory/memory.stat": `total_inactive_file ${24 * MB}` }))).toBe(1048);
    expect(containerFreeMb(cgroup({ "memory/memory.limit_in_bytes": "9223372036854771712", "memory/memory.usage_in_bytes": "1" }))).toBeNull();
    expect(containerFreeMb(tmp())).toBeNull();
  });
});
