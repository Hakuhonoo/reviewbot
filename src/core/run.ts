import { spawn } from "node:child_process";

export type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean; aborted: boolean };

export type RunOptions = {
  cwd?: string;
  /** Replaces the environment entirely, so pull request code never sees tokens. */
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  uid?: number;
  gid?: number;
  /** Keep all of stdout (an event stream parsed afterwards) instead of the last 200 KB. */
  keepAll?: boolean;
  /** Keep no stdout or stderr at all: for callers that only read `onOutput` and the exit code. */
  keepNone?: boolean;
  /** Every output chunk, stdout and stderr together (log files, live tail). */
  onOutput?: (chunk: string) => void;
  /** Kills the whole process group. */
  signal?: AbortSignal;
  /** The pid of the started process, the leader of its own process group (not on Windows). */
  onSpawn?: (pid: number) => void;
};

/** How much of stdout and stderr a result keeps (the end of it). */
const TAIL_CHARS = 200_000;
/**
 * After the process exits, how long its pipes may still deliver output. A process it left behind
 * (a server started with `&`, in its own session or not) may hold them open for ever: the result
 * does not wait for it, the caller stops what is left by its tag.
 */
export const DRAIN_MS = 2_000;
/** After the SIGKILL of a stopped command, how long until the result is given without its exit. */
const KILLED_MS = 3_000;

/** The end of a text built from many chunks, without copying the whole tail for each chunk. */
class Tail {
  private parts: string[] = [];
  private length = 0;
  constructor(private readonly limit: number) {}
  add(chunk: string): void {
    this.parts.push(chunk);
    this.length += chunk.length;
    if (this.length > 2 * this.limit) {
      const kept = this.parts.join("").slice(-this.limit);
      this.parts = [kept];
      this.length = kept.length;
    }
  }
  text(): string {
    return this.parts.join("").slice(-this.limit);
  }
}

/**
 * Runs a command without a shell. The child gets its own process group, so a timeout or abort
 * stops everything it started (npm, a dev server, browsers), not only the first process.
 */
export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ code: 130, stdout: "", stderr: "aborted", timedOut: false, aborted: true });
      return;
    }
    const isWindows = process.platform === "win32";
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
      // Another user than the bot: the code can't read the bot's environment from /proc.
      ...(options.uid !== undefined ? { uid: options.uid, gid: options.gid } : {}),
    });
    if (child.pid) options.onSpawn?.(child.pid);
    const all: string[] = [];
    const stdoutTail = new Tail(TAIL_CHARS);
    const stderrTail = new Tail(TAIL_CHARS);
    let extraStderr = "";
    let timedOut = false;
    let aborted = false;
    // A character split between two chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      if (options.keepAll) all.push(text);
      else if (!options.keepNone) stdoutTail.add(text);
      options.onOutput?.(text);
    });
    child.stderr.on("data", (text: string) => {
      if (!options.keepNone) stderrTail.add(text);
      options.onOutput?.(text);
    });
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (!isWindows && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    let done = false;
    let exitCode: number | null = null;
    let drain: NodeJS.Timeout | null = null;
    const stop = () => {
      killGroup("SIGTERM");
      setTimeout(() => {
        killGroup("SIGKILL");
        // Something outside the group (its own session) may hold the pipes: give the result anyway.
        setTimeout(() => finish(exitCode ?? 137), KILLED_MS).unref();
      }, 10_000).unref();
    };
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, options.timeoutMs)
      : null;
    const onAbort = () => {
      aborted = true;
      stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    function finish(code: number) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (drain) clearTimeout(drain);
      options.signal?.removeEventListener("abort", onAbort);
      // Output that comes later is not read (a process left behind still writing).
      child.stdout.destroy();
      child.stderr.destroy();
      const stdout = options.keepAll ? all.join("") : stdoutTail.text();
      resolve({ code, stdout, stderr: `${stderrTail.text()}${extraStderr}`, timedOut, aborted });
    }
    child.on("error", (error) => {
      extraStderr = error.message;
      finish(127);
    });
    // Normally the pipes close right after the exit; a process left behind may keep them open.
    child.on("exit", (code, signal) => {
      exitCode = code ?? (signal ? 128 : 1);
      drain = setTimeout(() => finish(exitCode ?? 1), DRAIN_MS);
    });
    child.on("close", (code, signal) => finish(exitCode ?? code ?? (signal ? 128 : 1)));
    child.stdin.on("error", () => undefined);
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

/** Runs a command and throws with its stderr when it fails. */
export async function runOk(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.slice(0, 4).join(" ")} failed (${result.code}): ${result.stderr.slice(-1500)}`);
  }
  return result.stdout;
}
