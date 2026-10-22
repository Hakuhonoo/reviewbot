import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// The bot posts "Queued" statuses itself; nothing here may reach GitHub.
vi.mock("../src/core/github.js", async (original) => ({ ...(await original<typeof import("../src/core/github.js")>()), setStatus: async () => undefined }));

const { Bot } = await import("../src/core/bot.js");
const { ConfigStore } = await import("../src/config/store.js");
const { RunStore } = await import("../src/core/runs.js");
const { loadEnv } = await import("../src/env.js");
import type { StageContext, StageOutcome } from "../src/stages/types.js";

const REPO = "acme/app";
const tick = () => new Promise((r) => setTimeout(r, 10));
const pr = (number: number, sha: string) => ({ repo: REPO, number, state: "open", draft: false, headSha: sha, headRepo: REPO, baseRef: "main", labels: [], title: `PR ${number}` });

/** A bot whose one stage per job waits until the test opens it (or the job is aborted). */
function setup(maxParallelRuns: number) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rb-bot-"));
  writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ settings: { maxParallelRuns }, repos: [{ repo: REPO, merge: false, postReport: false, stages: [{ id: "unit", kind: "command", steps: [{ name: "x", run: "true" }] }] }] })
  );
  const config = new ConfigStore(path.join(dir, "config.json"));
  const gates = new Map<string, (o: StageOutcome) => void>();
  const slots = new Map<string, number>();
  const ended: string[] = [];
  const env = { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false };
  const bot = new Bot(env, config, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), (t) => t, {
    stageRunner: (ctx: StageContext) =>
      new Promise<StageOutcome>((resolve) => {
        const key = `${ctx.job.number}@${ctx.job.sha}`;
        slots.set(key, ctx.job.slot);
        gates.set(key, resolve);
        ctx.signal.addEventListener("abort", () => resolve({ state: "failure", description: "killed" }));
      }).then((o) => {
        ended.push(`${ctx.job.number}@${ctx.job.sha}:${ctx.signal.aborted ? String(ctx.signal.reason) : o.state}`);
        return o;
      }),
    github: {
      setStatus: async () => undefined,
      testMerge: async () => ({ kind: "merge", mergeSha: "m", baseSha: "b" }),
      prepare: async () => ({ tree: dir }),
      removeWorkspace: async () => undefined,
      getPullRequest: async (_repo, number) => pr(number, "x"),
      getBranchSha: async () => "b",
      lastReport: async () => null,
    },
  }, () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as unknown as ChildProcess);
  const open = (key: string) => gates.get(key)?.({ state: "success", description: "ok" });
  return { bot, config, open, ended, slots };
}

describe("bot with parallel runs", () => {
  it("checks up to maxParallelRuns pull requests at once and shows each with its run id", async () => {
    const { bot, open, slots } = setup(2);
    for (const n of [1, 2, 3]) bot.offer(pr(n, `s${n}`), "test");
    await tick();
    const status = bot.status();
    expect(status.maxParallelRuns).toBe(2);
    expect(status.running.map((j) => j.number)).toEqual([1, 2]);
    expect(status.running.every((j) => typeof j.runId === "string" && j.runId.length > 0)).toBe(true);
    expect(new Set(status.running.map((j) => j.runId)).size).toBe(2);
    expect(status.running[0].title).toBe("PR 1");
    expect(status.waiting.map((j) => j.number)).toEqual([3]);
    open("1@s1");
    await tick();
    expect(bot.status().running.map((j) => j.number)).toEqual([2, 3]);
    // Each run's stages get its slot; #3 took the slot #1 left.
    expect(Object.fromEntries(slots)).toEqual({ "1@s1": 0, "2@s2": 1, "3@s3": 0 });
    open("2@s2");
    open("3@s3");
    await bot.queue.idle();
    expect(bot.status().running).toEqual([]);
  });

  it("cancel and a newer commit stop only their own pull request's run", async () => {
    const { bot, open, ended } = setup(3);
    for (const n of [1, 2, 3]) bot.offer(pr(n, `s${n}`), "test");
    await tick();
    expect(bot.cancel(REPO, 2)).toMatch(/cancelling/);
    bot.offer(pr(3, "s3b"), "push");
    await tick();
    expect(ended).toEqual(expect.arrayContaining(["2@s2:cancelled", "3@s3:superseded"]));
    expect(ended.some((e) => e.startsWith("1@"))).toBe(false);
    // The newer commit of #3 starts once its old run ended; #1 still runs.
    expect(bot.status().running.map((j) => `${j.number}@${j.sha}`)).toEqual(["1@s1", "3@s3b"]);
    open("1@s1");
    open("3@s3b");
    await bot.queue.idle();
  });

  it("a raised maxParallelRuns starts the waiting pull requests at once", async () => {
    const { bot, config, open } = setup(1);
    for (const n of [1, 2, 3]) bot.offer(pr(n, `s${n}`), "test");
    await tick();
    expect(bot.status().running).toHaveLength(1);
    config.update((c) => {
      c.settings.maxParallelRuns = 3;
    });
    await tick();
    expect(bot.status().running.map((j) => j.number)).toEqual([1, 2, 3]);
    for (const n of [1, 2, 3]) open(`${n}@s${n}`);
    await bot.queue.idle();
  });
});
