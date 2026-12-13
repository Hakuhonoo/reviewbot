import { describe, expect, it } from "vitest";
import { run } from "../src/core/run.js";

const node = (script: string, keepAll = false) => run(process.execPath, ["-e", script], { keepAll });

describe("running a command", () => {
  it("keeps the last 200 KB of stdout, or all of it with keepAll (JSON that has to parse)", async () => {
    const script = "process.stdout.write(JSON.stringify(['a'.repeat(300000), 'end']))";
    expect((await node(script)).stdout.length).toBe(200_000);
    expect(JSON.parse((await node(script, true)).stdout)).toEqual(["a".repeat(300000), "end"]);
  });

  it("keeps a character whole when the output splits it between two chunks", async () => {
    const script = "const b = Buffer.from('🟡 Medium'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 50)";
    expect((await node(script)).stdout).toBe("🟡 Medium");
  });
});

describe("a process left behind holding the output", () => {
  // A grandchild in its own process group (its own session on Linux) inherits stdout and stays.
  const leaveBehind = (parentAfter: string) =>
    `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); console.log('pid ' + c.pid); c.unref(); ${parentAfter}`;
  const killLeft = (stdout: string) => {
    const pid = Number(stdout.match(/pid (\d+)/)?.[1]);
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {
      // Gone.
    }
  };

  it("does not keep the result waiting after the command exited", async () => {
    const started = Date.now();
    const result = await run(process.execPath, ["-e", leaveBehind("")]);
    killLeft(result.stdout);
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it("gives the result of a timed out command although the pipes stay open", async () => {
    const started = Date.now();
    const result = await run(process.execPath, ["-e", leaveBehind("setInterval(() => {}, 1000)")], { timeoutMs: 500 });
    killLeft(result.stdout);
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it("keeps nothing with keepNone, still passing every chunk on", async () => {
    const seen: string[] = [];
    const result = await run(process.execPath, ["-e", "console.log('out'); console.error('err')"], { keepNone: true, onOutput: (t) => seen.push(t) });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(seen.join("")).toContain("out");
    expect(seen.join("")).toContain("err");
  });
});
