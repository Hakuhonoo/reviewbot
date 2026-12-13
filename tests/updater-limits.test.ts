import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContainerInfo, Docker } from "../src/updater/docker.js";
import { cpusOfHost, LIMITS_FILES, LIMITS_HOLD_MAX_MS, LIMITS_HOLD_MS, LimitsKeeper, LimitsWriter, limitsUpdate, originalOf, parseWantedLimits } from "../src/updater/limits.js";

const GB = 1024 * 1024 * 1024;

function fakeDocker(host: Record<string, unknown>, fail = "") {
  const updates: Record<string, number>[] = [];
  const info = (): ContainerInfo => ({ Id: "abc", Name: "/reviewbot", Image: "sha256:1", Config: {}, HostConfig: { ...host } });
  const docker = {
    inspectContainer: async () => info(),
    update: async (_id: string, body: Record<string, number>) => {
      if (fail) throw new Error(fail);
      updates.push(body);
      Object.assign(host, body);
    },
  } as unknown as Docker;
  return { docker, updates };
}

describe("the container's cores and memory (Helpers → Resources)", () => {
  it("changes only what differs; the swap the container had stays on top of the new memory", () => {
    expect(limitsUpdate({ NanoCpus: 6e9, Memory: 10 * GB }, { cpus: 6, memoryMb: 10_240 })).toBeNull();
    expect(limitsUpdate({ NanoCpus: 6e9, Memory: 10 * GB, MemorySwap: 20 * GB }, { cpus: 12, memoryMb: 12_288 })).toEqual({ NanoCpus: 12e9, Memory: 12 * GB, MemorySwap: 22 * GB });
    // No swap limit before: none on top; unlimited stays unlimited; null leaves a limit alone.
    expect(limitsUpdate({ Memory: 8 * GB }, { cpus: null, memoryMb: 4096 })).toEqual({ Memory: 4 * GB, MemorySwap: 4 * GB });
    expect(limitsUpdate({ Memory: 8 * GB, MemorySwap: -1 }, { cpus: null, memoryMb: 4096 })).toEqual({ Memory: 4 * GB, MemorySwap: -1 });
    // A container limited by quota and period keeps that form (Docker refuses NanoCpus beside a quota,
    // and an update cannot clear it): the quota for the new cores in its own period.
    expect(limitsUpdate({ CpuQuota: 400000, CpuPeriod: 100000 }, { cpus: 2.5, memoryMb: null })).toEqual({ CpuQuota: 250000, CpuPeriod: 100000 });
    expect(limitsUpdate({ CpuQuota: 250000, CpuPeriod: 100000 }, { cpus: 2.5, memoryMb: null })).toBeNull();
    // Given back: its quota of before.
    expect(limitsUpdate({ CpuQuota: 250000, CpuPeriod: 100000 }, { cpus: null, memoryMb: null }, { NanoCpus: 0, CpuQuota: 400000, CpuPeriod: 100000, Memory: 0, MemorySwap: 0 })).toEqual({ CpuQuota: 400000, CpuPeriod: 100000 });
    expect(cpusOfHost({ CpuQuota: 250000, CpuPeriod: 100000 })).toBe(2.5);
    expect(cpusOfHost({ NanoCpus: 6e9 })).toBe(6);
    expect(cpusOfHost({})).toBeNull();
  });

  it("reads only the two numbers, each within its bounds", () => {
    expect(parseWantedLimits('{"cpus":4,"memoryMb":8192}')).toEqual({ cpus: 4, memoryMb: 8192 });
    expect(parseWantedLimits('{"cpus":4,"memoryMb":8192,"Privileged":true,"Binds":["/:/host"]}')).toEqual({ cpus: 4, memoryMb: 8192 });
    expect(parseWantedLimits('{"cpus":0,"memoryMb":8192}')).toBeNull();
    expect(parseWantedLimits('{"cpus":4,"memoryMb":100}')).toBeNull();
    expect(parseWantedLimits("not json")).toBeNull();
    expect(parseWantedLimits(null)).toBeNull();
  });

  it("the updater applies what the bot wants to the running container and says what it has; a refusal is said once", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    const logs: string[] = [];
    const host: Record<string, unknown> = { NanoCpus: 6e9, Memory: 10 * GB };
    const { docker, updates } = fakeDocker(host);
    const keeper = new LimitsKeeper({ docker, stateDir: dir, container: "reviewbot", now: () => 0, log: (level, text) => logs.push(`${level} ${text}`) });
    // Nothing asked: nothing changes, nothing written.
    await keeper.tick();
    expect(updates).toEqual([]);
    writeFileSync(path.join(dir, LIMITS_FILES.wanted), JSON.stringify({ cpus: 12, memoryMb: null }));
    await keeper.tick();
    expect(updates).toEqual([{ NanoCpus: 12e9 }]);
    expect(JSON.parse(readFileSync(path.join(dir, LIMITS_FILES.status), "utf8"))).toMatchObject({ cpus: 12, memoryMb: 10_240, error: "" });
    // Applied already: no second update.
    await keeper.tick();
    expect(updates).toHaveLength(1);
    expect(logs).toEqual(["ok limits of reviewbot: 12 cores"]);

    const refused = fakeDocker({ Memory: 8 * GB }, "Minimum memory limit allowed is 6MB");
    // A directory of its own: nothing kept there by the first keeper.
    const dir2 = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    const k2 = new LimitsKeeper({ docker: refused.docker, stateDir: dir2, container: "reviewbot", now: () => 0, log: (level, text) => logs.push(`${level} ${text}`) });
    writeFileSync(path.join(dir2, LIMITS_FILES.wanted), JSON.stringify({ cpus: null, memoryMb: 4096 }));
    await k2.tick();
    await k2.tick();
    expect(refused.updates.every((u) => Object.keys(u).sort().join() === "Memory,MemorySwap")).toBe(true);
    expect(logs.filter((l) => l.startsWith("error"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir2, LIMITS_FILES.status), "utf8")).error).toMatch(/could not change the limits/);
  });

  it("the bot writes more memory and any cores at once; less memory only once no stage runs here", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    let busy = true;
    const writer = new LimitsWriter(dir, { busy: () => busy, current: () => ({ memoryMb: 8192 }) });
    const written = () => JSON.parse(readFileSync(path.join(dir, LIMITS_FILES.wanted), "utf8"));
    writer.want({ cpus: 8, memoryMb: 12_288 });
    expect(written()).toEqual({ cpus: 8, memoryMb: 12_288 });
    expect(writer.waiting()).toBe("");
    // Less memory while a stage runs: the cores go now, the memory stays as it is (not null: that
    // would give back the memory of before).
    writer.want({ cpus: 4, memoryMb: 4096 });
    expect(written()).toEqual({ cpus: 4, memoryMb: 8192 });
    expect(writer.waiting()).toMatch(/4 GB of memory once the running stages end/);
    expect(writer.holding()).toBe(false);
    busy = false;
    writer.flush();
    expect(written()).toEqual({ cpus: 4, memoryMb: 4096 });
    expect(writer.waiting()).toBe("");
    // The memory it keeps while waiting is a whole number of MB, at least the least a limit may be:
    // the updater reads the file (and its cores) as a whole.
    const odd = new LimitsWriter(dir, { busy: () => true, current: () => ({ memoryMb: 900.4 }) });
    odd.want({ cpus: 3, memoryMb: 600 });
    expect(written()).toEqual({ cpus: 3, memoryMb: 1024 });
    expect(parseWantedLimits(readFileSync(path.join(dir, LIMITS_FILES.wanted), "utf8"))).toEqual({ cpus: 3, memoryMb: 1024 });
    const fraction = new LimitsWriter(dir, { busy: () => true, current: () => ({ memoryMb: 8191.6 }) });
    fraction.want({ cpus: 5, memoryMb: 4096 });
    expect(written()).toEqual({ cpus: 5, memoryMb: 8192 });
    // No updater volume: nothing is written and nothing fails.
    const none = new LimitsWriter(path.join(dir, "missing"), { busy: () => false, current: () => ({ memoryMb: null }) });
    expect(() => none.want({ cpus: 2, memoryMb: null })).not.toThrow();
  });

  it("a container with no memory limit gets one only once no stage runs, and holds new stages until it has it", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    let busy = true;
    let memoryMb: number | null = null;
    let now = 0;
    const writer = new LimitsWriter(dir, { busy: () => busy, current: () => ({ memoryMb }), now: () => now });
    const written = () => JSON.parse(readFileSync(path.join(dir, LIMITS_FILES.wanted), "utf8"));
    writer.want({ cpus: 6, memoryMb: 8192 });
    // A stage runs: the cores go now, the memory stays unlimited.
    expect(written()).toEqual({ cpus: 6, memoryMb: null });
    expect(writer.waiting()).toMatch(/8 GB of memory once the running stages end/);
    expect(writer.holding()).toBe(false);
    busy = false;
    writer.flush();
    expect(written()).toEqual({ cpus: 6, memoryMb: 8192 });
    // Not applied yet (still no limit): new stages wait…
    expect(writer.holding()).toBe(true);
    now = 5_000;
    expect(writer.holding()).toBe(true);
    // …until the container has it.
    memoryMb = 8192;
    expect(writer.holding()).toBe(false);
  });

  it("once less memory is written, no new stage starts until the container has it, the updater fails or stops answering", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    let memoryMb = 8192;
    let now = 0;
    const writer = new LimitsWriter(dir, { busy: () => false, current: () => ({ memoryMb }), now: () => now });
    writer.want({ cpus: null, memoryMb: 4096 });
    expect(writer.holding()).toBe(true);
    memoryMb = 4096;
    expect(writer.holding()).toBe(false);
    // An updater that never applies it does not hold the stages forever.
    memoryMb = 8192;
    writer.want({ cpus: null, memoryMb: 2048 });
    expect(writer.holding()).toBe(true);
    now = LIMITS_HOLD_MS + 1;
    expect(writer.holding()).toBe(false);
    // More memory holds nothing.
    writer.want({ cpus: null, memoryMb: 16_384 });
    expect(writer.holding()).toBe(false);
    // While the updater keeps answering (a fresh status), the stages keep waiting past the minute...
    const status = (at: number, error = "") => writeFileSync(path.join(dir, LIMITS_FILES.status), JSON.stringify({ at: new Date(at).toISOString(), cpus: null, memoryMb: 8192, originalCpus: null, originalMemoryMb: null, error }));
    now = 1_000_000;
    writer.want({ cpus: null, memoryMb: 4096 });
    now += LIMITS_HOLD_MS + 1;
    status(now - 1000);
    expect(writer.holding()).toBe(true);
    // ...but not once it reports that it could not apply it (at once, not after the minute),
    status(now + 1, "could not change the limits");
    expect(writer.holding()).toBe(false);
    now += 10;
    writer.want({ cpus: null, memoryMb: 4000 });
    expect(writer.holding()).toBe(true);
    status(now + 1, "could not change the limits");
    expect(writer.holding()).toBe(false);
    // A limit of before kept in whole MB counts as applied when the container's is within 1 MB.
    writer.want({ cpus: null, memoryMb: 3500 });
    memoryMb = 3500.4;
    expect(writer.holding()).toBe(false);
    memoryMb = 8192;
    // A later value that is not lower ends the hold of an earlier lower one, even if no stage asked meanwhile.
    writer.want({ cpus: null, memoryMb: 4096 });
    writer.want({ cpus: null, memoryMb: 16_384 });
    expect(writer.holding()).toBe(false);
    // and never longer than LIMITS_HOLD_MAX_MS.
    writer.want({ cpus: null, memoryMb: 3072 });
    now += LIMITS_HOLD_MAX_MS + 1;
    status(now - 1000);
    expect(writer.holding()).toBe(false);
  });

  it("does not write the same wanted limits again every tick", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    const writer = new LimitsWriter(dir, { busy: () => true, current: () => ({ memoryMb: 8192 }) });
    const file = path.join(dir, LIMITS_FILES.wanted);
    writer.want({ cpus: 4, memoryMb: 4096 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cpus: 4, memoryMb: 8192 });
    // Changed by someone else: an unchanged wish does not write it again.
    writeFileSync(file, "marker");
    writer.flush();
    writer.flush();
    expect(readFileSync(file, "utf8")).toBe("marker");
  });

  it("a null gives back the limits the container had before the first change, and then forgets them", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    const host: Record<string, unknown> = { NanoCpus: 4e9, Memory: 8 * GB, MemorySwap: 16 * GB };
    const { docker, updates } = fakeDocker(host);
    const keeper = new LimitsKeeper({ docker, stateDir: dir, container: "reviewbot", now: () => 0, log: () => undefined });
    // Nothing changed yet: a null asks for nothing.
    writeFileSync(path.join(dir, LIMITS_FILES.wanted), JSON.stringify({ cpus: null, memoryMb: null }));
    await keeper.tick();
    expect(updates).toEqual([]);
    expect(existsSync(path.join(dir, LIMITS_FILES.original))).toBe(false);
    // The first change keeps what it had.
    writeFileSync(path.join(dir, LIMITS_FILES.wanted), JSON.stringify({ cpus: 12, memoryMb: 12_288 }));
    await keeper.tick();
    expect(host).toMatchObject({ NanoCpus: 12e9, Memory: 12 * GB, MemorySwap: 20 * GB });
    expect(JSON.parse(readFileSync(path.join(dir, LIMITS_FILES.status), "utf8"))).toMatchObject({ cpus: 12, memoryMb: 12_288, originalCpus: 4, originalMemoryMb: 8192 });
    // The cores given back, the memory kept.
    writeFileSync(path.join(dir, LIMITS_FILES.wanted), JSON.stringify({ cpus: null, memoryMb: 12_288 }));
    await keeper.tick();
    expect(updates[updates.length - 1]).toEqual({ NanoCpus: 4e9 });
    // Both given back: as installed, and nothing kept any more.
    writeFileSync(path.join(dir, LIMITS_FILES.wanted), JSON.stringify({ cpus: null, memoryMb: null }));
    await keeper.tick();
    expect(updates[updates.length - 1]).toEqual({ Memory: 8 * GB, MemorySwap: 16 * GB });
    expect(host).toMatchObject({ NanoCpus: 4e9, Memory: 8 * GB, MemorySwap: 16 * GB });
    expect(existsSync(path.join(dir, LIMITS_FILES.original))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(dir, LIMITS_FILES.status), "utf8"))).toMatchObject({ originalCpus: null, originalMemoryMb: null });
    // A swap limit never set (0) comes back as Docker's own default, twice the memory.
    expect(limitsUpdate({ Memory: 12 * GB, MemorySwap: 20 * GB }, { cpus: null, memoryMb: null }, { NanoCpus: 0, CpuQuota: 0, CpuPeriod: 0, Memory: 8 * GB, MemorySwap: 0 })).toEqual({ Memory: 8 * GB, MemorySwap: 16 * GB });
    // A container that had no limit keeps the last one: an update cannot take a limit away.
    expect(limitsUpdate({ NanoCpus: 6e9, Memory: 4 * GB }, { cpus: null, memoryMb: null }, originalOf({}))).toBeNull();
  });

  it("the bot gives back a lower memory of before only once no stage runs", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-limits-"));
    writeFileSync(path.join(dir, LIMITS_FILES.status), JSON.stringify({ at: "", cpus: 12, memoryMb: 12_288, originalCpus: 4, originalMemoryMb: 8192, error: "" }));
    let busy = true;
    const writer = new LimitsWriter(dir, { busy: () => busy, current: () => ({ memoryMb: 12_288 }) });
    const written = () => JSON.parse(readFileSync(path.join(dir, LIMITS_FILES.wanted), "utf8"));
    writer.want(null);
    expect(written()).toEqual({ cpus: null, memoryMb: 12_288 });
    expect(writer.waiting()).toMatch(/8 GB of memory/);
    busy = false;
    writer.flush();
    expect(written()).toEqual({ cpus: null, memoryMb: null });
    expect(writer.holding()).toBe(true);
  });
});
