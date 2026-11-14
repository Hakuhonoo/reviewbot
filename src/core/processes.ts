import { spawnSync } from "node:child_process";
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

export type Proc = { pid: number; uid: number; starttime: string; command: string; tag?: string };
export type PortUse = { port: number; pid?: number; command?: string };

/** What the reaper reads: /proc on Linux, a fake in the tests. */
export type ProcSource = {
  list(): Proc[];
  /** The start time of a process (to tell a pid from a new process that reused it), null when it is gone or a zombie. */
  alive(pid: number): string | null;
  /** The pids that listen on a TCP port. */
  listeners(port: number): number[];
};

export type ProcessReaper = {
  /**
   * Stops the processes of a stage's tag (exactly that tag), or of a run's or slot's prefix (it
   * ends with `:` and matches every tag that starts with it); returns what it stopped.
   */
  stopTagged(tagOrPrefix: string): Promise<Proc[]>;
  /** Stops every process of the unprivileged users (at startup, when no run is active). */
  stopAll(): Promise<Proc[]>;
  /** The ports of `ports` that something listens on, with the process when it is known. */
  busyPorts(ports: readonly number[]): Promise<PortUse[]>;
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

  return {
    stopTagged: (tagOrPrefix) => stop(options.source.list().filter((p) => ours(p) && p.tag !== undefined && matchesTag(p.tag, tagOrPrefix))),
    stopAll: () => stop(options.source.list().filter(ours)),
    async busyPorts(ports) {
      const busy: PortUse[] = [];
      for (const port of ports) {
        if (await portFree(port)) continue;
        const pid = options.source.listeners(port)[0];
        const proc = pid === undefined ? undefined : options.source.list().find((p) => p.pid === pid);
        busy.push({ port, ...(pid !== undefined ? { pid } : {}), ...(proc ? { command: proc.command } : {}) });
      }
      return busy;
    },
  };
}

/** A reaper that does nothing: no /proc (Windows, macOS) or a test that does not care. */
export const noReaper: ProcessReaper = { stopTagged: async () => [], stopAll: async () => [], busyPorts: async () => [] };

/** The reaper for this machine: /proc on Linux, nothing elsewhere. */
export function systemReaper(uids: readonly number[], procRoot = "/proc", readAs?: ReadAs): ProcessReaper {
  if (process.platform !== "linux" || !existsSync(procRoot)) return noReaper;
  return createReaper({ source: procSource(procRoot, readAs), uids });
}

/**
 * Reads /proc entries as the user that owns them. Root in a container has no CAP_SYS_PTRACE, and
 * without it the kernel hides another user's /proc/<pid>/environ and /proc/<pid>/fd even from root:
 * the tag of a process and the sockets it holds can only be read as its own user. `paths` are
 * environ files (their contents) and fd directories (ending with `/fd`: their link targets); what
 * cannot be read is missing from the result.
 */
export type ReadAs = (uid: number, paths: readonly string[]) => Map<string, string | string[]>;

/** Run as the user with an empty environment: prints the files and fd links of its arguments as JSON. */
const READER = `const fs=require("fs");const out={};for(const p of process.argv.slice(1)){try{out[p]=p.endsWith("/fd")?fs.readdirSync(p).map((f)=>{try{return fs.readlinkSync(p+"/"+f)}catch{return ""}}):fs.readFileSync(p,"utf8")}catch{}}process.stdout.write(JSON.stringify(out))`;

/**
 * A ReadAs that starts a short Node process as each of `users` (one per call): only those users,
 * never root. Its output comes from a process of an untrusted user, so it is parsed as data: only
 * the paths asked for, only strings.
 */
export function readAsUsers(users: readonly { uid: number; gid: number }[]): ReadAs {
  return (uid, paths) => {
    const user = users.find((u) => u.uid === uid);
    if (!user || !paths.length) return new Map();
    const child = spawnSync(process.execPath, ["-e", READER, ...paths], {
      uid: user.uid,
      gid: user.gid,
      env: {},
      cwd: "/",
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (child.status !== 0 || !child.stdout) return new Map();
    return parseRead(child.stdout, paths);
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
    return { state: rest[0], starttime: rest[19] };
  };
  const alive = (pid: number) => {
    const s = stat(pid);
    return s && s.state !== "Z" && s.state !== "X" ? s.starttime : null;
  };
  const uidOf = (pid: number) => {
    const line = read(`${root}/${pid}/status`)?.toString("utf8").match(/^Uid:\s+(\d+)/m);
    return line ? Number(line[1]) : null;
  };
  const tagIn = (environ: string) =>
    environ
      .split("\0")
      .find((entry) => entry.startsWith(`${PROCESS_TAG}=`))
      ?.slice(PROCESS_TAG.length + 1);
  const add = (byUid: Map<number, string[]>, uid: number, p: string) => byUid.set(uid, [...(byUid.get(uid) ?? []), p]);
  /** The paths, grouped by their user, read as that user. */
  const readBatched = (byUid: Map<number, string[]>) => {
    const all = new Map<string, string | string[]>();
    if (readAs) for (const [uid, paths] of byUid) for (const [p, value] of readAs(uid, paths)) all.set(p, value);
    return all;
  };
  return {
    alive,
    list() {
      const procs: Proc[] = [];
      const unread = new Map<number, string[]>();
      for (const pid of pids()) {
        const starttime = alive(pid);
        const uid = uidOf(pid);
        if (!starttime || uid === null) continue;
        const environ = read(`${root}/${pid}/environ`);
        if (environ === null) add(unread, uid, `${root}/${pid}/environ`);
        const tag = environ === null ? undefined : tagIn(environ.toString("utf8"));
        const command = (read(`${root}/${pid}/cmdline`)?.toString("utf8") ?? "").split("\0").filter(Boolean).join(" ");
        procs.push({ pid, uid, starttime, command, ...(tag !== undefined ? { tag } : {}) });
      }
      // Another user's environ, read as that user.
      const late = readBatched(unread);
      for (const p of procs) {
        const environ = late.get(`${root}/${p.pid}/environ`);
        const tag = typeof environ === "string" ? tagIn(environ) : undefined;
        if (tag !== undefined) p.tag = tag;
      }
      return procs;
    },
    listeners(port) {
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
      for (const [p, targets] of readBatched(unread)) {
        const pid = Number(p.slice(root.length + 1, -"/fd".length));
        if (Array.isArray(targets) && Number.isInteger(pid) && holds(targets)) holders.push(pid);
      }
      return holders;
    },
  };
}
