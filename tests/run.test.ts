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
