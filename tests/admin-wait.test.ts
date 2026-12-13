import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KeyStore } from "../src/ai/keys.js";
import { Admin } from "../src/admin.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore, type RunRecord } from "../src/core/runs.js";
import type { Updater } from "../src/updater/channel.js";

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rb-wait-"));
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: [] }));
  const config = new ConfigStore(path.join(dir, "config.json"));
  const runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
  const admin = new Admin(config, {} as Bot, runs, new KeyStore(path.join(dir, "keys.json")), {} as Updater);
  const run: RunRecord = { id: "live", repo: "acme/app", number: 7, sha: "abc", reason: "test", queuedAt: Date.now(), startedAt: Date.now(), status: "running", outcome: "", stages: [] };
  runs.save(run);
  return { admin, runs, run };
}

describe("waiting for a run", () => {
  it("wakes when the run is saved as finished, without polling", async () => {
    const { admin, runs, run } = setup();
    const from = Date.now();
    setTimeout(() => runs.save({ ...run, status: "running", outcome: "" }), 20);
    setTimeout(() => runs.save({ ...run, status: "failed", finishedAt: Date.now() }), 60);
    const done = await admin.waitForRun("live", 10);
    expect(done.status).toBe("failed");
    expect(Date.now() - from).toBeLessThan(1_000);
    // Nothing is left listening for it.
    expect((admin as unknown as { runWaiters: Map<string, unknown> }).runWaiters.size).toBe(0);
  });

  it("gives the run as it is after `seconds`, or as soon as the caller went away", async () => {
    const { admin } = setup();
    expect((await admin.waitForRun("live", 0.05)).status).toBe("running");
    const gone = new AbortController();
    const from = Date.now();
    setTimeout(() => gone.abort(), 30);
    expect((await admin.waitForRun("live", 600, gone.signal)).status).toBe("running");
    expect(Date.now() - from).toBeLessThan(1_000);
    expect((admin as unknown as { runWaiters: Map<string, unknown> }).runWaiters.size).toBe(0);
  });

  it("one listener on the run store, however many wait", async () => {
    const { admin, runs, run } = setup();
    const before = runs.listenerCount("run");
    const waits = Array.from({ length: 20 }, () => admin.waitForRun("live", 10));
    expect(runs.listenerCount("run")).toBe(before + 1);
    runs.save({ ...run, status: "passed", finishedAt: Date.now() });
    expect((await Promise.all(waits)).every((r) => r.status === "passed")).toBe(true);
  });
});
