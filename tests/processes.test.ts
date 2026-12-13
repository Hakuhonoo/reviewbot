import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canBind, CpuMeter, createReaper, parseRead, procSource, processTag, readAsUsers, runTagPrefix, slotTagPrefix, stepCpu, systemReaper, type Proc, type ProcSource, type ReadAs } from "../src/core/processes.js";
import { run } from "../src/core/run.js";

/** A process table the test changes: a kill takes the process away unless it ignores that signal. */
function fakeTable(procs: (Proc & { ignores?: NodeJS.Signals[] })[], listeners: Record<number, number[]> = {}) {
  const live = new Map(procs.map((p) => [p.pid, p]));
  const signals: string[] = [];
  const source: ProcSource = {
    list: () => [...live.values()],
    alive: (pid) => live.get(pid)?.starttime ?? null,
    listeners: (port) => listeners[port] ?? [],
  };
  const kill = (pid: number, signal: NodeJS.Signals) => {
    signals.push(`${pid}:${signal}`);
    if (!live.get(pid)?.ignores?.includes(signal)) live.delete(pid);
  };
  return { source, kill, signals, live };
}

const RUNNER = 1500;
const proc = (pid: number, tag?: string, patch: Partial<Proc & { ignores: NodeJS.Signals[] }> = {}) => ({ pid, uid: RUNNER, starttime: `t${pid}`, command: `cmd ${pid}`, ...(tag ? { tag } : {}), ...patch });

describe("stopping what pull request code left running", () => {
  it("tags name the slot, the run and the stage; a slot prefix never matches another slot (1 is not 10)", () => {
    const tag = processTag(1, "20261113T132009-acme-app-5-abc", "e2e-1");
    expect(tag).toBe("1:20261113T132009-acme-app-5-abc:e2e-1");
    expect(tag.startsWith(runTagPrefix(1, "20261113T132009-acme-app-5-abc"))).toBe(true);
    expect(tag.startsWith(slotTagPrefix(1))).toBe(true);
    expect(processTag(10, "r", "s").startsWith(slotTagPrefix(1))).toBe(false);
  });

  it("stops only the processes with the tag, of the unprivileged users: SIGTERM, then SIGKILL for one that ignores it", async () => {
    const t = fakeTable([
      proc(10, "0:run-a:e2e-1"),
      proc(11, "0:run-a:e2e-1", { ignores: ["SIGTERM"] }),
      proc(12, "0:run-a:e2e-2"),
      proc(13, "1:run-b:e2e-1"),
      proc(14),
      proc(15, "0:run-a:e2e-1", { uid: 0 }),
    ]);
    const reaper = createReaper({ source: t.source, kill: t.kill, uids: [RUNNER], graceMs: 50 });
    const stopped = await reaper.stopTagged("0:run-a:e2e-1");
    expect(stopped.map((p) => p.pid)).toEqual([10, 11]);
    expect(t.signals).toEqual(["10:SIGTERM", "11:SIGTERM", "11:SIGKILL"]);
    expect([...t.live.keys()]).toEqual([12, 13, 14, 15]);
    // The whole run, then the whole slot.
    expect((await reaper.stopTagged(runTagPrefix(0, "run-a"))).map((p) => p.pid)).toEqual([12]);
    expect((await reaper.stopTagged(slotTagPrefix(1))).map((p) => p.pid)).toEqual([13]);
    expect([...t.live.keys()]).toEqual([14, 15]);
  });

  it("a stage's tag matches only that stage: when e2e-1 ends, e2e-10 of the same run keeps running", async () => {
    const t = fakeTable([proc(50, "0:run-a:e2e-1"), proc(51, "0:run-a:e2e-10"), proc(52, "0:run-a:e2e-11")]);
    const reaper = createReaper({ source: t.source, kill: t.kill, uids: [RUNNER], graceMs: 20 });
    expect((await reaper.stopTagged(processTag(0, "run-a", "e2e-1"))).map((p) => p.pid)).toEqual([50]);
    expect([...t.live.keys()]).toEqual([51, 52]);
    expect((await reaper.stopTagged(runTagPrefix(0, "run-a"))).map((p) => p.pid)).toEqual([51, 52]);
  });

  it("never signals a pid that a new process took over meanwhile", async () => {
    const t = fakeTable([proc(20, "0:r:s", { ignores: ["SIGTERM"] })]);
    const source: ProcSource = { ...t.source, alive: (pid) => (t.signals.length ? "reused" : t.source.alive(pid)) };
    await createReaper({ source, kill: t.kill, uids: [RUNNER], graceMs: 20 }).stopTagged("0:");
    expect(t.signals).toEqual(["20:SIGTERM"]);
  });

  it("at startup stops every process of the unprivileged users, tagged or not, and nothing else (never PID 1)", async () => {
    const t = fakeTable([proc(1), proc(30), proc(31, "0:r:s"), proc(32, undefined, { uid: 1501 }), proc(33, undefined, { uid: 0 }), proc(34, undefined, { uid: 999 })]);
    const stopped = await createReaper({ source: t.source, kill: t.kill, uids: [RUNNER, 1501], graceMs: 20 }).stopAll();
    expect(stopped.map((p) => p.pid)).toEqual([30, 31, 32]);
    expect([...t.live.keys()]).toEqual([1, 33, 34]);
  });

  it("frees a slot's ports: stops the runner's listeners on them, tagged or not, and nothing of another user or on a free port", async () => {
    const t = fakeTable(
      [
        proc(60, undefined, { command: "next-server (v15.5.28)" }),
        proc(61, "0:old-run:e2e-1"),
        proc(62, undefined, { uid: 0, command: "root's server" }),
        proc(63, undefined, { command: "listens on a port that is free again" }),
        proc(64, undefined, { command: "not listening" }),
      ],
      { 30001: [60], 30002: [61, 62], 30003: [63] }
    );
    const reaper = createReaper({ source: t.source, kill: t.kill, uids: [RUNNER], graceMs: 20, portFree: async (port) => ![30001, 30002].includes(port) });
    const stopped = await reaper.freePorts([30000, 30001, 30002, 30003]);
    expect(stopped.map((p) => p.pid).sort()).toEqual([60, 61]);
    expect([...t.live.keys()]).toEqual([62, 63, 64]);
    // Nothing to do when every port is free: no process is even listed.
    expect(await createReaper({ source: { ...t.source, list: () => { throw new Error("listed"); } }, uids: [RUNNER], portFree: async () => true }).freePorts([30000])).toEqual([]);
  });

  it("sums the memory of a run's processes per stage tag: only the unprivileged users', only that run's, a server in a session of its own too", () => {
    const t = fakeTable([
      proc(70, "0:run-a:e2e-1", { rssKb: 1024 * 300 }),
      proc(71, "0:run-a:e2e-1", { rssKb: 1024 * 200, command: "next-server (its own session)" }),
      proc(72, "0:run-a:lint", { rssKb: 1024 * 50 }),
      proc(73, "0:run-b:e2e-1", { rssKb: 1024 * 999 }),
      proc(74, "0:run-a:e2e-1", { uid: 0, rssKb: 1024 * 999 }),
      proc(75, "0:run-a:typecheck"),
    ]);
    const reaper = createReaper({ source: t.source, kill: t.kill, uids: [RUNNER] });
    expect(Object.fromEntries(reaper.memoryByTag(runTagPrefix(0, "run-a")))).toEqual({ "0:run-a:e2e-1": 500, "0:run-a:lint": 50 });
    // The sampler gets the memory and the processor time from one reading of the processes.
    let lists = 0;
    const counted = createReaper({ source: { ...t.source, list: () => (lists++, t.source.list()) }, kill: t.kill, uids: [RUNNER] });
    const sample = counted.sampleByTag!(runTagPrefix(0, "run-a"));
    expect(lists).toBe(1);
    expect(Object.fromEntries(sample.memory)).toEqual({ "0:run-a:e2e-1": 500, "0:run-a:lint": 50 });
  });

  it("names the process that holds a busy port", async () => {
    const t = fakeTable([proc(40, undefined, { command: "next-server (v15.5.28)" })], { 30001: [40] });
    const reaper = createReaper({ source: t.source, kill: t.kill, uids: [RUNNER], portFree: async (port) => port !== 30001 && port !== 30002 });
    expect(await reaper.busyPorts([30000, 30001, 30002])).toEqual([
      { port: 30001, pid: 40, command: "next-server (v15.5.28)" },
      { port: 30002 },
    ]);
  });

  it("a port something listens on cannot be bound; once it is closed it can", async () => {
    const server: Server = createServer();
    const port = await new Promise<number>((resolve) => server.listen(0, () => resolve((server.address() as { port: number }).port)));
    expect(await canBind(port)).toBe(false);
    await new Promise((resolve) => server.close(resolve));
    expect(await canBind(port)).toBe(true);
  });
});

describe("reading /proc", () => {
  function fakeProc() {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-proc-"));
    const add = (pid: number, p: { comm: string; state: string; uid: number; environ: string[]; cmdline: string[]; rssKb?: number }) => {
      const dir = path.join(root, String(pid));
      mkdirSync(dir);
      // Fields after "(comm)": state is the first, starttime the 20th.
      const after = [p.state, ...Array.from({ length: 18 }, (_, i) => String(i)), `${pid}999`, "rest"];
      writeFileSync(path.join(dir, "stat"), `${pid} (${p.comm}) ${after.join(" ")}`);
      writeFileSync(path.join(dir, "status"), `Name:\t${p.comm}\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\n${p.rssKb !== undefined ? `VmRSS:\t${p.rssKb} kB\n` : ""}`);
      writeFileSync(path.join(dir, "environ"), p.environ.join("\0") + "\0");
      writeFileSync(path.join(dir, "cmdline"), p.cmdline.join("\0") + "\0");
      return dir;
    };
    return { root, add };
  }

  it("reads the user, start time, command and tag; a command with spaces and parentheses does not shift the fields; zombies are gone", () => {
    const { root, add } = fakeProc();
    add(100, { comm: "next-server (v15.5.28)", state: "R", uid: 1500, environ: ["PATH=/bin", "REVIEWBOT_PROCESS=0:run:e2e-1"], cmdline: ["next-server (v15.5.28)"] });
    add(101, { comm: "sh", state: "S", uid: 0, environ: ["PATH=/bin"], cmdline: ["sh", "-c", "true"] });
    add(102, { comm: "npm", state: "Z", uid: 1500, environ: [], cmdline: [] });
    const source = procSource(root);
    expect(source.list()).toEqual([
      { pid: 100, uid: 1500, starttime: "100999", command: "next-server (v15.5.28)", tag: "0:run:e2e-1", cpuMs: expect.any(Number) },
      { pid: 101, uid: 0, starttime: "101999", command: "sh -c true", cpuMs: expect.any(Number) },
    ]);
    expect(source.alive(100)).toBe("100999");
    expect(source.alive(102)).toBeNull();
    expect(source.alive(103)).toBeNull();
  });

  it("reads a process's resident memory when its status has it", () => {
    const { root, add } = fakeProc();
    add(110, { comm: "node", state: "S", uid: 1500, environ: ["REVIEWBOT_PROCESS=0:run:e2e-1"], cmdline: ["node"], rssKb: 204800 });
    expect(procSource(root).list()).toEqual([{ pid: 110, uid: 1500, starttime: "110999", command: "node", tag: "0:run:e2e-1", rssKb: 204800, cpuMs: expect.any(Number) }]);
  });

  it("reads a process's processor time (utime + stime, fields 14 and 15) and adds up what each process used between readings", () => {
    const { root, add } = fakeProc();
    add(120, { comm: "node (worker)", state: "S", uid: 1500, environ: ["REVIEWBOT_PROCESS=0:run:e2e-1"], cmdline: ["node"] });
    // The fake's fields 14 and 15 are "10" and "11": 21 ticks (ms by the clock ticks per second here).
    const [proc] = procSource(root).list();
    expect(proc.cpuMs).toBeGreaterThan(0);
    expect(Number.isInteger(Math.round((proc.cpuMs! * 1000) / 21))).toBe(true);
    const meter = new CpuMeter();
    meter.add(new Map([["a", new Map([["1@5", 1000], ["2@6", 500]])]]));
    meter.add(new Map([["a", new Map([["1@5", 1800], ["3@7", 200]])], ["b", new Map([["4@8", 300]])]]));
    // A reused pid is another process (another start time): counted from 0.
    meter.add(new Map([["a", new Map([["1@9", 100]])]]));
    expect(meter.total("a")).toBe(1800 + 500 + 200 + 100);
    expect(meter.total("b")).toBe(300);
    expect(meter.total("c")).toBe(0);
    // Each step's processor time once it ends: the readings when it starts and ends.
    let now = 0;
    const track = stepCpu(() => now);
    track([{ startedAt: 1 }]);
    now = 400;
    expect(track([{ startedAt: 1, finishedAt: 2 }, { startedAt: 2 }])).toEqual([{ startedAt: 1, finishedAt: 2, cpuMs: 400 }, { startedAt: 2 }]);
    now = 1000;
    expect(track<{ startedAt: number; finishedAt: number; cpuMs?: number }>([{ startedAt: 1, finishedAt: 2 }, { startedAt: 2, finishedAt: 3 }]).map((s) => s.cpuMs)).toEqual([400, 600]);
    // A reading that fails leaves the step without a time, never the whole total as its own.
    let fail = true;
    const shaky = stepCpu(() => {
      if (fail) throw new Error("no /proc");
      return 50_000;
    });
    shaky([{ startedAt: 1 }]);
    fail = false;
    expect(shaky<{ startedAt: number; finishedAt?: number; cpuMs?: number }>([{ startedAt: 1, finishedAt: 2 }])[0].cpuMs).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("finds the process listening on a port by the socket's inode", async () => {
    const { root, add } = fakeProc();
    const dir = add(200, { comm: "node", state: "S", uid: 1500, environ: [], cmdline: ["node"] });
    mkdirSync(path.join(dir, "fd"));
    symlinkSync("socket:[777]", path.join(dir, "fd", "21"));
    mkdirSync(path.join(root, "net"));
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    // 7531 = 30001, state 0A = LISTEN; a connected socket on the same port (01) does not count.
    writeFileSync(path.join(root, "net", "tcp6"), header + "   0: 00000000000000000000000000000000:7531 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1500        0 777 1\n");
    writeFileSync(path.join(root, "net", "tcp"), header + "   0: 0100007F:7531 0100007F:A000 01 00000000:00000000 00:00000000 00000000  1500        0 778 1\n");
    expect(await procSource(root).listeners(30001)).toEqual([200]);
    expect(await procSource(root).listeners(30002)).toEqual([]);
  });

  // The incident: root in the container has no CAP_SYS_PTRACE, so the kernel hides the runner's
  // environ and fds from it; e2e servers outlived their stages and held the slot's ports.
  it("reads another user's environ through readAs, one batch per user, so its tag is still found", async () => {
    const { root, add } = fakeProc();
    add(300, { comm: "next-server", state: "S", uid: 1500, environ: [], cmdline: ["next-server"] });
    add(301, { comm: "sh", state: "S", uid: 1500, environ: [], cmdline: ["sh"] });
    add(302, { comm: "claude", state: "S", uid: 1501, environ: [], cmdline: ["claude"] });
    add(303, { comm: "node", state: "S", uid: 0, environ: ["REVIEWBOT_PROCESS=0:bot:x"], cmdline: ["node"] });
    // Not readable by the bot itself.
    for (const pid of [300, 301, 302]) rmSync(path.join(root, String(pid), "environ"));
    const calls: [number, string[]][] = [];
    const readAs: ReadAs = async (uid, paths) => {
      calls.push([uid, [...paths]]);
      const env: Record<string, string> = {
        [path.join(root, "300", "environ").replaceAll("\\", "/")]: "PORT=30002\0REVIEWBOT_PROCESS=0:run-a:e2e-2\0",
        [path.join(root, "302", "environ").replaceAll("\\", "/")]: "REVIEWBOT_PROCESS=0:run-a:review\0",
      };
      return new Map(paths.filter((p) => env[p.replaceAll("\\", "/")] !== undefined).map((p) => [p, env[p.replaceAll("\\", "/")]]));
    };
    const source = procSource(root, readAs);
    // Before a reading as their users, their tags are not known.
    expect(source.list().find((p) => p.pid === 300)?.tag).toBeUndefined();
    await source.refresh!();
    const procs = source.list();
    expect(procs.map((p) => [p.pid, p.tag])).toEqual([
      [300, "0:run-a:e2e-2"],
      [301, undefined],
      [302, "0:run-a:review"],
      [303, "0:bot:x"],
    ]);
    // Only what the bot could not read, grouped by user.
    expect(calls.map(([uid, paths]) => [uid, paths.map((p) => path.basename(path.dirname(p)))])).toEqual([
      [1500, ["300", "301"]],
      [1501, ["302"]],
    ]);
    // A tag is read once (it never changes); 301, which the reader could not read, is asked for again.
    await source.refresh!();
    expect(calls.slice(2).map(([uid, paths]) => [uid, paths.map((p) => path.basename(path.dirname(p)))])).toEqual([[1500, ["301"]]]);
    // Without readAs the tag stays unknown (the bug).
    expect(procSource(root).list().find((p) => p.pid === 300)?.tag).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("finds the holder of a port among another user's processes through readAs", async () => {
    const { root, add } = fakeProc();
    add(400, { comm: "next-server", state: "S", uid: 1500, environ: [], cmdline: ["next-server"] });
    mkdirSync(path.join(root, "net"));
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    writeFileSync(path.join(root, "net", "tcp6"), header + "   0: 00000000000000000000000000000000:7532 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1500        0 1272506 1\n");
    // No fd directory the bot can read.
    const readAs: ReadAs = async (uid, paths) => new Map(uid === 1500 ? paths.map((p) => [p, ["/dev/null", "socket:[1272506]"]]) : []);
    expect(await procSource(root, readAs).listeners(30002)).toEqual([400]);
    expect(await procSource(root).listeners(30002)).toEqual([]);
  });

  it("parses the reader's output as data: only the paths asked for, only the right shapes", () => {
    const asked = ["/proc/1/environ", "/proc/2/fd", "/proc/3/environ", "/proc/4/fd"];
    const text = JSON.stringify({ "/proc/1/environ": "A=1\0", "/proc/2/fd": ["socket:[1]"], "/proc/3/environ": ["x"], "/proc/4/fd": [1], "/proc/5/environ": "B=2" });
    expect([...parseRead(text, asked)]).toEqual([
      ["/proc/1/environ", "A=1\0"],
      ["/proc/2/fd", ["socket:[1]"]],
    ]);
    expect(parseRead("not json", asked).size).toBe(0);
    expect(parseRead("[]", asked).size).toBe(0);
  });

  it("reads as a user only one of the users it was given, never root", async () => {
    const readAs = readAsUsers([{ uid: 1500, gid: 1500 }]);
    expect((await readAs(0, ["/proc/1/environ"])).size).toBe(0);
    expect((await readAs(1501, ["/proc/1/environ"])).size).toBe(0);
  });

  it("a reader that fails is not taken for \"no processes\": stopping by tag throws, after one more try", async () => {
    const { root, add } = fakeProc();
    add(500, { comm: "server", state: "S", uid: 1500, environ: [], cmdline: ["server"] });
    add(501, { comm: "known", state: "S", uid: 1500, environ: ["REVIEWBOT_PROCESS=0:run:e2e"], cmdline: ["known"] });
    rmSync(path.join(root, "500", "environ"));
    let tries = 0;
    const readAs: ReadAs = async () => {
      tries++;
      throw new Error("reader killed");
    };
    const signalled: number[] = [];
    const reaper = createReaper({ source: procSource(root, readAs), uids: [1500], kill: (pid) => void signalled.push(pid), graceMs: 10 });
    await expect(reaper.stopTagged("0:run:")).rejects.toThrow(/reader killed/);
    expect(tries).toBe(2);
    // What was known still went.
    expect(signalled).toContain(501);
    // The sampler never waits for it and never throws.
    expect(() => reaper.sampleByTag!("0:run:")).not.toThrow();
  });

  // The incident: a stage's command starts a server in a session of its own (as Playwright's
  // webServer does); the kill of the stage's process group misses it, the tag does not.
  it.skipIf(process.platform !== "linux")("a server started with setsid outlives the process group kill; the reaper stops it by its tag", async () => {
    const runId = `test-${process.pid}-${Date.now()}`;
    const tag = processTag(0, runId, "e2e-1");
    // Another stage's server, of the same run: its tag starts with this one's and must stay.
    const other = processTag(0, runId, "e2e-10");
    const abort = new AbortController();
    let sh = 0;
    let out = "";
    const script = 'REVIEWBOT_PROCESS="$OTHER" setsid sleep 301 > /dev/null 2>&1 < /dev/null & echo $!; setsid sleep 300 > /dev/null 2>&1 < /dev/null & echo $!; sleep 30';
    const running = run("sh", ["-c", script], {
      env: { PATH: process.env.PATH, REVIEWBOT_PROCESS: tag, OTHER: other },
      signal: abort.signal,
      onSpawn: (pid) => (sh = pid),
      onOutput: (text) => (out += text),
    });
    // The group is killed once both servers run in sessions of their own (setsid has exec'd sleep),
    // however slow the machine: a fixed timeout could come first and kill them with the group.
    const command = (pid: number) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8");
      } catch {
        return "";
      }
    };
    let pids: number[] = [];
    while (!(pids.length === 2 && command(pids[0]) === "sleep\u0000301\u0000" && command(pids[1]) === "sleep\u0000300\u0000")) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      pids = out.split("\n").filter(Boolean).map(Number);
    }
    const [decoy, server] = pids;
    // The reaper reads a /proc of the test's own processes (links into the real one): a scan of the
    // whole machine's takes seconds on a busy machine running many other processes.
    const view = mkdtempSync(path.join(os.tmpdir(), "reviewbot-proc-"));
    try {
      abort.abort();
      expect((await running).aborted).toBe(true);
      for (const pid of [process.pid, sh, decoy, server]) symlinkSync(`/proc/${pid}`, path.join(view, String(pid)));
      // The shell is gone with its group; what the reaper finds with the tag is the server alone.
      const stopped = await systemReaper([process.getuid!()], view).stopTagged(tag);
      expect(stopped.map((p) => [p.pid, p.command])).toEqual([[server, "sleep 300"]]);
      expect(procSource().alive(server)).toBeNull();
      expect(procSource().alive(decoy)).not.toBeNull();
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(view, { recursive: true, force: true });
    }
  });
});
