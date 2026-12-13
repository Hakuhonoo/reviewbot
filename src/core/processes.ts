import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createServer } from "node:net";

/**
 * Finds and stops the processes pull request code left behind. Killing a stage's process group
 * (src/core/run.ts) is not enough: a program can start its children in a session of their own
 * (Playwright's `webServer` does), and those outlive the group. Every runner command carries
 * `REVIEWBOT_PROCESS=<slot>:<run id>:<stage id>` in its environment, and its children inherit it,
 * so the bot finds them in /proc whatever their process group or parent is.
 */
export const PROCESS_TAG = "REVIEWBOT_PROCESS";

/** The tag of a stage's commands; its prefixes name the run (`<slot>:<run id>:`) and the slot (`<slot>:`). */
export const processTag = (slot: number, runId: string, stageId: string) => `${slot}:${runId}:${stageId}`;
export const runTagPrefix = (slot: number, runId: string) => `${slot}:${runId}:`;
export const slotTagPrefix = (slot: number) => `${slot}:`;
/** A prefix (ending with `:`) matches the tags that start with it; a stage's tag only itself (`e2e-1` is not `e2e-10`). */
export const matchesTag = (tag: string, tagOrPrefix: string) => (tagOrPrefix.endsWith(":") ? tag.startsWith(tagOrPrefix) : tag === tagOrPrefix);

/** `cpuMs`: the processor time it used so far (user + system), when it could be read. */
export type Proc = { pid: number; uid: number; starttime: string; command: string; tag?: string; rssKb?: number; cpuMs?: number };
export type PortUse = { port: number; pid?: number; command?: string };

/** What the reaper reads: /proc on Linux, a fake in the tests. */
export type ProcSource = {
  /**
   * The processes now. Tags the bot could not read itself come from the last `refresh`: a process
   * started since then has none yet.
   */
  list(): Proc[];
  /**
   * Reads the tags `list` could not read itself (another user's environ, through ReadAs), without
   * blocking. Throws when they could not be read: "no tag" and "not read" are not the same.
   */
  refresh?(): Promise<void>;
  /** The start time of a process (to tell a pid from a new process that reused it), null when it is gone or a zombie. */
  alive(pid: number): string | null;
  /** The pids that listen on a TCP port; throws when they could not be read. */
  listeners(port: number): number[] | Promise<number[]>;
};

export type ProcessReaper = {
  /**
   * Stops the processes of a stage's tag (exactly that tag), or of a run's or slot's prefix (it
   * ends with `:` and matches every tag that starts with it); returns what it stopped.
   */
  stopTagged(tagOrPrefix: string): Promise<Proc[]>;
  /** Stops every process of the unprivileged users (at startup, when no run is active). */
  stopAll(): Promise<Proc[]>;
  /**
   * Stops the processes of the unprivileged users that listen on one of `ports`, tagged or not;
   * returns what it stopped. A slot's ports belong to the run in that slot alone, so whatever of
   * runner or reviewer still listens on them between two runs is a leftover (a server that lost
   * its tag, or one an older version could not read the tag of).
   */
  freePorts(ports: readonly number[]): Promise<Proc[]>;
  /** The ports of `ports` that something listens on, with the process when it is known. */
  busyPorts(ports: readonly number[]): Promise<PortUse[]>;
  /**
   * The memory (resident) of the unprivileged users' processes whose tag starts with `prefix`, in
   * MB per tag; empty where processes cannot be read. Tagged, so a server in a session of its own
   * counts for its stage too.
   */
  memoryByTag(prefix: string): Map<string, number>;
  /**
   * The processor time used so far by each of those processes (user + system), per tag and process
   * (`<pid>@<start time>`, so a reused pid is another process). The caller adds up what grew between
   * two readings; a process that ends between them loses its last part.
   */
  cpuByTag?(prefix: string): Map<string, Map<string, number>>;
  /** Both of the above from one reading of the processes, for the sampler that wants both. */
  sampleByTag?(prefix: string): { memory: Map<string, number>; cpu: Map<string, Map<string, number>> };
};

export type ReaperOptions = {
  source: ProcSource;
  /** The users whose processes may be stopped (runner, reviewer); nothing else is ever signalled. */
  uids: readonly number[];
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** How long a SIGTERM may take before SIGKILL. */
  graceMs?: number;
  /** Whether a port can be bound right now (a real bind, so it is also right without /proc). */
  portFree?: (port: number) => Promise<boolean>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createReaper(options: ReaperOptions): ProcessReaper {
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  /**
   * Stops the processes of a tag with every tag read: what is stopped by its tag must not be
   * missed. When the tags could not all be read, what is known still goes, and the error follows.
   */
  const stopByTag = async (tagOrPrefix: string) => {
    let failure: unknown = null;
    try {
      await options.source.refresh?.();
    } catch (error) {
      failure = error;
    }
    const stopped = await stop(options.source.list().filter((p) => ours(p) && p.tag !== undefined && matchesTag(p.tag, tagOrPrefix)));
    if (failure) throw Object.assign(failure as Error, { stopped });
    return stopped;
  };
  /** A reading of the tags in the background, for the sampler; one at a time. */
  let refreshing: Promise<void> | null = null;
  const refreshLater = () => {
    if (refreshing || !options.source.refresh) return;
    refreshing = options.source
      .refresh()
      .catch(() => undefined)
      .finally(() => (refreshing = null));
  };
  const graceMs = options.graceMs ?? 5_000;
  const portFree = options.portFree ?? canBind;
  const uids = new Set(options.uids);
  const ours = (p: Proc) => uids.has(p.uid) && p.pid !== 1 && p.pid !== process.pid;

  const stop = async (procs: Proc[]): Promise<Proc[]> => {
    if (!procs.length) return [];
    const signal = (p: Proc, sig: NodeJS.Signals) => {
      // A pid that now belongs to another process is left alone.
      if (options.source.alive(p.pid) !== p.starttime) return;
      try {
        kill(p.pid, sig);
      } catch {
        // Already gone.
      }
    };
    for (const p of procs) signal(p, "SIGTERM");
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && procs.some((p) => options.source.alive(p.pid) === p.starttime)) await sleep(100);
    for (const p of procs) signal(p, "SIGKILL");
    // Gone, so their ports are free for what comes next.
    const killed = Date.now() + 2_000;
    while (Date.now() < killed && procs.some((p) => options.source.alive(p.pid) === p.starttime)) await sleep(50);
    return procs;
  };

  /** The memory (MB) and the processor time (per process) of the tagged processes, from one reading. */
  // From the tags read so far: the sampler never waits for a reader (a process of an untrusted user).
  const sampleByTag = (prefix: string) => {
    const memory = new Map<string, number>();
    const cpu = new Map<string, Map<string, number>>();
    refreshLater();
    for (const p of options.source.list()) {
      if (!ours(p) || p.tag === undefined || !p.tag.startsWith(prefix)) continue;
      if (p.rssKb) memory.set(p.tag, (memory.get(p.tag) ?? 0) + p.rssKb / 1024);
      if (p.cpuMs !== undefined) {
        const procs = cpu.get(p.tag) ?? new Map<string, number>();
        procs.set(`${p.pid}@${p.starttime}`, p.cpuMs);
        cpu.set(p.tag, procs);
      }
    }
    return { memory, cpu };
  };
  return {
    stopTagged: stopByTag,
    stopAll: async () => stop(options.source.list().filter(ours)),
    async freePorts(ports) {
      const busy: number[] = [];
      for (const port of ports) if (!(await portFree(port))) busy.push(port);
      if (!busy.length) return [];
      const procs = options.source.list();
      const holders = new Map<number, Proc>();
      for (const port of busy) {
        for (const pid of await options.source.listeners(port)) {
          const proc = procs.find((p) => p.pid === pid);
          if (proc && ours(proc)) holders.set(pid, proc);
        }
      }
      return stop([...holders.values()]);
    },
    async busyPorts(ports) {
      const busy: PortUse[] = [];
      for (const port of ports) {
        if (await portFree(port)) continue;
        // The holder may be unknown (its fds could not be read): the port is busy all the same.
        const pid = (await Promise.resolve(options.source.listeners(port)).catch((): number[] => []))[0];
        const proc = pid === undefined ? undefined : options.source.list().find((p) => p.pid === pid);
        busy.push({ port, ...(pid !== undefined ? { pid } : {}), ...(proc ? { command: proc.command } : {}) });
      }
      return busy;
    },
    memoryByTag(prefix) {
      return sampleByTag(prefix).memory;
    },
    cpuByTag(prefix) {
      return sampleByTag(prefix).cpu;
    },
    sampleByTag,
  };
}

/** A reaper that does nothing: no /proc (Windows, macOS) or a test that does not care. */
export const noReaper: ProcessReaper = { stopTagged: async () => [], stopAll: async () => [], freePorts: async () => [], busyPorts: async () => [], memoryByTag: () => new Map() };

/** The reaper for this machine: /proc on Linux, nothing elsewhere. */
export function systemReaper(uids: readonly number[], procRoot = "/proc", readAs?: ReadAs): ProcessReaper {
  if (process.platform !== "linux" || !existsSync(procRoot)) return noReaper;
  return createReaper({ source: procSource(procRoot, readAs), uids });
}

/**
 * Reads /proc entries as the user that owns them. Root in a container has no CAP_SYS_PTRACE, and
 * without it the kernel hides another user's /proc/<pid>/environ and /proc/<pid>/fd even from root:
 * the tag of a process and the sockets it holds can only be read as its own user. `paths` are
 * environ files (their contents) and fd directories (ending with `/fd`: their link targets); a path
 * that cannot be read (its process is gone) is missing from the result. Rejects when the reading
 * itself failed (the reader was killed, stopped or timed out): nothing is known then.
 */
export type ReadAs = (uid: number, paths: readonly string[]) => Promise<Map<string, string | string[]>>;

/** How long a reader may take before it is killed. */
const READ_TIMEOUT_MS = 2_000;
/** The most a reader may print. */
const READ_MAX_BYTES = 64 * 1024 * 1024;

/** Run as the user with an empty environment: prints the files and fd links of its arguments as JSON. */
const READER = `const fs=require("fs");const out={};for(const p of process.argv.slice(1)){try{out[p]=p.endsWith("/fd")?fs.readdirSync(p).map((f)=>{try{return fs.readlinkSync(p+"/"+f)}catch{return ""}}):fs.readFileSync(p,"utf8")}catch{}}process.stdout.write(JSON.stringify(out))`;

/**
 * A ReadAs that starts a short Node process as each of `users` (one per call): only those users,
 * never root. Its output comes from a process of an untrusted user, so it is parsed as data: only
 * the paths asked for, only strings.
 */
export function readAsUsers(users: readonly { uid: number; gid: number }[], timeoutMs = READ_TIMEOUT_MS): ReadAs {
  return async (uid, paths) => {
    const user = users.find((u) => u.uid === uid);
    if (!user || !paths.length) return new Map();
    // Never synchronous: the reader runs as an untrusted user, whose code can stop it (SIGSTOP),
    // and the bot must not wait for it. It is killed with SIGKILL, which a stopped process gets too.
    const text = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", READER, ...paths], { uid: user.uid, gid: user.gid, env: {}, cwd: "/", stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let failed: string | null = null;
      const fail = (why: string) => {
        failed ??= why;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => fail(`it took more than ${timeoutMs} ms`), timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > READ_MAX_BYTES) fail("its output was too long");
        else chunks.push(chunk);
      });
      child.on("error", (error) => fail(error.message));
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (failed) reject(new Error(`could not read /proc as user ${uid}: ${failed}`));
        else if (code !== 0) reject(new Error(`could not read /proc as user ${uid}: the reader ended with ${signal ?? `exit ${code}`}`));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    return parseRead(text, paths);
  };
}

/** The reader's JSON, keeping only the paths asked for with values of the right shape. */
export function parseRead(text: string, paths: readonly string[]): Map<string, string | string[]> {
  const result = new Map<string, string | string[]>();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return result;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return result;
  for (const p of paths) {
    const value = Object.hasOwn(data, p) ? (data as Record<string, unknown>)[p] : undefined;
    const ok = p.endsWith("/fd") ? Array.isArray(value) && value.every((x) => typeof x === "string") : typeof value === "string";
    if (ok) result.set(p, value as string | string[]);
  }
  return result;
}

let ticksPerSecond: number | null = null;
/** The clock ticks per second of /proc/<pid>/stat (`getconf CLK_TCK`, 100 on every common Linux). */
function clockTicks(): number {
  if (ticksPerSecond === null) {
    const out = spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 5_000 });
    const n = Number(out.stdout?.trim());
    ticksPerSecond = Number.isInteger(n) && n > 0 ? n : 100;
  }
  return ticksPerSecond;
}

/** Tries to listen on the port on every address, as a server would. */
export function canBind(port: number): Promise<boolean> {
  const attempt = (host: string) =>
    new Promise<"free" | "busy" | "unsupported">((resolve) => {
      const server = createServer();
      server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE" || error.code === "EACCES" ? "busy" : "unsupported"));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve("free")));
    });
  return attempt("::").then(async (result) => (result === "unsupported" ? (await attempt("0.0.0.0")) !== "busy" : result === "free"));
}

/** Formats stopped processes for a log line. */
export const describeProcs = (procs: readonly Proc[]) =>
  procs.map((p) => `${p.pid} (${p.command.slice(0, 80)}${p.tag ? `, ${p.tag}` : ""})`).join(", ");

/**
 * Reads processes and sockets from /proc. What the bot cannot read itself (another user's environ
 * and fd, see ReadAs) it reads through `readAs`, in one batch per user.
 */
export function procSource(root = "/proc", readAs?: ReadAs): ProcSource {
  const read = (path: string) => {
    try {
      return readFileSync(path);
    } catch {
      return null;
    }
  };
  const pids = () =>
    readdirSync(root)
      .filter((name) => /^\d+$/.test(name))
      .map(Number);
  /** Field 22 of /proc/<pid>/stat, after the command in parentheses (which may hold spaces). */
  const stat = (pid: number) => {
    const text = read(`${root}/${pid}/stat`)?.toString("utf8");
    if (!text) return null;
    const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
    // utime and stime (fields 14 and 15), in clock ticks.
    const ticks = Number(rest[11]) + Number(rest[12]);
    return { state: rest[0], starttime: rest[19], cpuMs: Number.isFinite(ticks) ? (ticks * 1000) / clockTicks() : undefined };
  };
  const alive = (pid: number) => {
    const s = stat(pid);
    return s && s.state !== "Z" && s.state !== "X" ? s.starttime : null;
  };
  /** The owner and resident memory of a process, from its status (readable by anyone). */
  const statusOf = (pid: number) => {
    const text = read(`${root}/${pid}/status`)?.toString("utf8");
    const uid = text?.match(/^Uid:\s+(\d+)/m);
    const rss = text?.match(/^VmRSS:\s+(\d+) kB/m);
    return { uid: uid ? Number(uid[1]) : null, rssKb: rss ? Number(rss[1]) : undefined };
  };
  const uidOf = (pid: number) => statusOf(pid).uid;
  const tagIn = (environ: string) =>
    environ
      .split("\0")
      .find((entry) => entry.startsWith(`${PROCESS_TAG}=`))
      ?.slice(PROCESS_TAG.length + 1);
  const add = (byUid: Map<number, string[]>, uid: number, p: string) => byUid.set(uid, [...(byUid.get(uid) ?? []), p]);
  /**
   * The paths, grouped by their user, read as that user; a failed reading is tried once more, then
   * it throws (the caller must not take "not read" for "nothing there").
   */
  const readBatched = async (byUid: Map<number, string[]>) => {
    const all = new Map<string, string | string[]>();
    if (!readAs) return all;
    for (const [uid, paths] of byUid) {
      let read: Map<string, string | string[]>;
      try {
        read = await readAs(uid, paths);
      } catch {
        read = await readAs(uid, paths);
      }
      for (const [p, value] of read) all.set(p, value);
    }
    return all;
  };
  /** The tags read as their user, by process (`<pid>@<start time>`: a tag never changes); null: none. */
  const tags = new Map<string, string | null>();
  /** What the last `list` could not read itself and has no tag for yet. */
  let unknown: { key: string; uid: number; path: string }[] = [];
  const list = (): Proc[] => {
    const procs: Proc[] = [];
    const seen = new Set<string>();
    unknown = [];
    for (const pid of pids()) {
      const s = stat(pid);
      const starttime = s && s.state !== "Z" && s.state !== "X" ? s.starttime : null;
      const { uid, rssKb } = statusOf(pid);
      if (!starttime || uid === null) continue;
      const key = `${pid}@${starttime}`;
      seen.add(key);
      const environ = read(`${root}/${pid}/environ`);
      let tag = environ === null ? undefined : tagIn(environ.toString("utf8"));
      if (environ === null) {
        const known = tags.get(key);
        if (known !== undefined) tag = known ?? undefined;
        else if (readAs) unknown.push({ key, uid, path: `${root}/${pid}/environ` });
      }
      const command = (read(`${root}/${pid}/cmdline`)?.toString("utf8") ?? "").split("\0").filter(Boolean).join(" ");
      procs.push({ pid, uid, starttime, command, ...(tag !== undefined ? { tag } : {}), ...(rssKb !== undefined ? { rssKb } : {}), ...(s?.cpuMs !== undefined ? { cpuMs: s.cpuMs } : {}) });
    }
    for (const key of tags.keys()) if (!seen.has(key)) tags.delete(key);
    return procs;
  };
  return {
    alive,
    list,
    async refresh() {
      list();
      if (!unknown.length) return;
      const asked = unknown;
      const byUid = new Map<number, string[]>();
      for (const u of asked) add(byUid, u.uid, u.path);
      // Another user's environ, read as that user.
      const late = await readBatched(byUid);
      for (const u of asked) {
        const environ = late.get(u.path);
        // Missing: the process ended meanwhile (or is not readable even as its user); asked again next time.
        if (typeof environ === "string") tags.set(u.key, tagIn(environ) ?? null);
      }
    },
    async listeners(port) {
      // Sockets in LISTEN (0A) on the port, by inode; then the processes holding them.
      const inodes = new Set<string>();
      for (const file of ["tcp", "tcp6"]) {
        const lines = read(`${root}/net/${file}`)?.toString("utf8").split("\n").slice(1) ?? [];
        for (const line of lines) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 10 || cols[3] !== "0A") continue;
          if (parseInt(cols[1].split(":").pop() ?? "", 16) === port) inodes.add(cols[9]);
        }
      }
      if (!inodes.size) return [];
      const holds = (targets: readonly string[]) =>
        targets.some((target) => {
          const inode = target.match(/^socket:\[(\d+)\]$/)?.[1];
          return !!inode && inodes.has(inode);
        });
      const holders: number[] = [];
      const unread = new Map<number, string[]>();
      for (const pid of pids()) {
        let fds: string[];
        try {
          fds = readdirSync(`${root}/${pid}/fd`);
        } catch {
          // Another user's fds: read as that user below.
          const uid = uidOf(pid);
          if (uid !== null) add(unread, uid, `${root}/${pid}/fd`);
          continue;
        }
        const targets = fds.map((fd) => {
          try {
            return readlinkSync(`${root}/${pid}/fd/${fd}`);
          } catch {
            return "";
          }
        });
        if (holds(targets)) holders.push(pid);
      }
      for (const [p, targets] of await readBatched(unread)) {
        const pid = Number(p.slice(root.length + 1, -"/fd".length));
        if (Array.isArray(targets) && Number.isInteger(pid) && holds(targets)) holders.push(pid);
      }
      return holders;
    },
  };
}

/**
 * Adds up the processor time of tagged processes from repeated readings (`cpuByTag`): what each
 * process used since it was last seen (all of it the first time: it started after the last reading).
 */
export class CpuMeter {
  private readonly seen = new Map<string, number>();
  private readonly totals = new Map<string, number>();

  add(reading: ReadonlyMap<string, ReadonlyMap<string, number>>): void {
    for (const [tag, procs] of reading)
      for (const [proc, ms] of procs) {
        const before = this.seen.get(proc) ?? 0;
        if (ms > before) this.totals.set(tag, (this.totals.get(tag) ?? 0) + ms - before);
        this.seen.set(proc, Math.max(ms, before));
      }
  }

  /** The processor time of a tag so far, ms. */
  total(tag: string): number {
    return Math.round(this.totals.get(tag) ?? 0);
  }
}

/**
 * Adds each step's processor time (`cpuMs`) as it ends: `read` takes a reading of the stage's tag
 * now and returns its processor time so far, and is called when a step starts and when it ends.
 * Returns the steps with `cpuMs` on the ones that ended.
 */
export function stepCpu(read: () => number): <S extends { startedAt?: number; finishedAt?: number; cpuMs?: number }>(steps: S[]) => S[] {
  // A reading that failed (null) leaves the step without a time: never the whole total as its own.
  const starts = new Map<number, number | null>();
  const used = new Map<number, number | null>();
  return (steps) =>
    steps.map((step, i) => {
      if (step.startedAt !== undefined && !starts.has(i)) starts.set(i, safe(read));
      if (step.finishedAt !== undefined && starts.has(i) && !used.has(i)) {
        const start = starts.get(i)!;
        const end = safe(read);
        used.set(i, start === null || end === null ? null : Math.max(0, end - start));
      }
      const ms = used.get(i);
      return ms !== undefined && ms !== null ? { ...step, cpuMs: Math.round(ms) } : step;
    });
}

const safe = (read: () => number): number | null => {
  try {
    const n = read();
    return Number.isFinite(n) ? n : null;
  } catch {
    // A measurement only: /proc could not be read this time.
    return null;
  }
};
