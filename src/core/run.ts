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
  /** Every output chunk, stdout and stderr together (log files, live tail). */
  onOutput?: (chunk: string) => void;
  /** Kills the whole process group. */
  signal?: AbortSignal;
  /** The pid of the started process, the leader of its own process group (not on Windows). */
  onSpawn?: (pid: number) => void;
};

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
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    const keep = (current: string, chunk: string) => (current + chunk).slice(-200_000);
    // A character split between two chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      stdout = options.keepAll ? stdout + text : keep(stdout, text);
      options.onOutput?.(text);
    });
    child.stderr.on("data", (text: string) => {
      stderr = keep(stderr, text);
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
    const stop = () => {
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 10_000).unref();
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
    const finish = (code: number) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    };
    child.on("error", (error) => {
      stderr = `${stderr}${error.message}`;
      finish(127);
    });
    child.on("close", (code, signal) => finish(code ?? (signal ? 128 : 1)));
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
