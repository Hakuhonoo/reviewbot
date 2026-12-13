import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// The open pull requests and their heads' statuses, as the catch-up scans read them.
const github = vi.hoisted(() => ({ open: [] as PullRequestSummary[], statuses: new Map<string, Map<string, string>>() }));

// The bot posts "Queued" statuses itself; nothing here may reach GitHub.
vi.mock("../src/core/github.js", async (original) => ({
  ...(await original<typeof import("../src/core/github.js")>()),
  setStatus: async () => undefined,
  listOpenPullRequests: async () => github.open,
  getStatuses: async (_repo: string, sha: string) => github.statuses.get(sha) ?? new Map(),
}));

const { Bot, MISSED_EVENT_GRACE_MS } = await import("../src/core/bot.js");
const { ConfigStore } = await import("../src/config/store.js");
const { RunStore } = await import("../src/core/runs.js");
const { loadEnv } = await import("../src/env.js");
import type { PullRequestSummary } from "../src/core/decisions.js";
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
  const forwarders: ChildProcess[] = [];
  const prunes: { repo: string; maxMb: number; idle: boolean }[] = [];
  const idles: (() => boolean)[] = [];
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
    pruneCache: async (_env, repo, maxMb, idle) => {
      prunes.push({ repo, maxMb, idle: idle() });
      idles.push(idle);
      return { sizeMb: 1, removed: false };
    },
    github: {
      setStatus: async () => undefined,
      testMerge: async () => ({ kind: "merge", mergeSha: "m", baseSha: "b" }),
      prepare: async () => ({ tree: dir }),
      removeWorkspace: async () => undefined,
      getPullRequest: async (_repo, number) => pr(number, "x"),
      getBranchSha: async () => "b",
      lastReport: async () => null,
    },
  }, () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true) }) as unknown as ChildProcess;
    forwarders.push(child);
    return child;
  });
  const open = (key: string) => gates.get(key)?.({ state: "success", description: "ok" });
  return { bot, config, open, ended, slots, forwarders, prunes, idles };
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

  it("after a run, checks the repository's cache folder against repoCacheMaxMb only while no other run of it is active", async () => {
    const { bot, open, prunes } = setup(2);
    for (const n of [1, 2]) bot.offer(pr(n, `s${n}`), "test");
    await tick();
    open("1@s1");
    await tick();
    open("2@s2");
    await bot.queue.idle();
    // #1 ended while #2 still ran: the folder may be in use. #2 ended last: nothing else ran.
    expect(prunes).toEqual([
      { repo: REPO, maxMb: 10_240, idle: false },
      { repo: REPO, maxMb: 10_240, idle: true },
    ]);
  });

  it("a newer commit of the same pull request that starts while the cache is measured keeps the cache", async () => {
    const { bot, open, idles } = setup(1);
    bot.offer(pr(1, "s1"), "test");
    await tick();
    bot.offer(pr(1, "s2"), "push");
    await tick();
    // s1 was superseded and ended; s2 of the same pull request runs now.
    expect(bot.status().running.map((j) => j.sha)).toEqual(["s2"]);
    expect(idles[0]()).toBe(false);
    open("1@s2");
    await bot.queue.idle();
    expect(idles[0]()).toBe(true);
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

describe("catch-up scans", () => {
  /** A bot whose queue is paused: what the scans queue waits, so only the queue is looked at. */
  function paused() {
    const s = setup(1);
    s.config.update((c) => {
      c.settings.paused = true;
    });
    return s;
  }
  const waiting = (bot: InstanceType<typeof Bot>) => bot.status().waiting.map((j) => `${j.number}:${j.reason}`);

  it("count as missed only the heads without a status that nothing queued, still so after the grace period", async () => {
    vi.useFakeTimers();
    try {
      const { bot } = paused();
      // #1: its event never arrived; #2: an error (retried at start, not here); #3: finished;
      // #4: its event arrives during the grace period; #5: queued, but its "Queued" status was never posted.
      github.open = [pr(1, "a1"), pr(2, "a2"), pr(3, "a3"), pr(4, "a4"), pr(5, "a5")];
      github.statuses = new Map([
        ["a2", new Map([["reviewbot/unit", "error"]])],
        ["a3", new Map([["reviewbot/unit", "failure"]])],
      ]);
      bot.offer(pr(5, "a5"), "webhook");
      bot.queue.remove(REPO, 5);
      const scan = (bot as unknown as { missedEvents: (repo: string) => Promise<number> }).missedEvents(REPO);
      await vi.advanceTimersByTimeAsync(MISSED_EVENT_GRACE_MS / 2);
      expect(waiting(bot)).toEqual([]);
      bot.offer(pr(4, "a4"), "webhook");
      await vi.advanceTimersByTimeAsync(MISSED_EVENT_GRACE_MS / 2);
      expect(await scan).toBe(1);
      expect(waiting(bot)).toEqual(["4:webhook", "1:missed webhook"]);
      await bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("run every fallbackPollMinutes, and a forwarder that is up but lost an event is reconnected", async () => {
    vi.useFakeTimers();
    try {
      const { bot, forwarders } = paused();
      github.open = [pr(2, "b2")];
      github.statuses = new Map([["b2", new Map([["reviewbot/unit", "error"]])]]);
      bot.start();
      await vi.advanceTimersByTimeAsync(0);
      // The startup scan retries the error.
      expect(waiting(bot)).toEqual(["2:startup"]);
      bot.queue.remove(REPO, 2);
      expect(forwarders).toHaveLength(1);
      forwarders[0].stdout!.emit("data", Buffer.from("Forwarding Webhook events from GitHub...\n"));

      // A push just before the scan, its event on its way: the scan leaves it to the event and the
      // forwarder stays.
      github.open = [pr(2, "b2"), pr(3, "c3")];
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      bot.offer(pr(3, "c3"), "webhook");
      await vi.advanceTimersByTimeAsync(MISSED_EVENT_GRACE_MS);
      expect(waiting(bot)).toEqual(["3:webhook"]);
      expect(forwarders[0].kill).not.toHaveBeenCalled();
      bot.queue.remove(REPO, 3);

      // A push whose event never arrived: queued at the next scan once the grace period is over.
      github.open = [pr(1, "a1"), pr(2, "b2"), pr(3, "c3")];
      await vi.advanceTimersByTimeAsync(15 * 60_000 - MISSED_EVENT_GRACE_MS);
      expect(waiting(bot)).toEqual([]);
      await vi.advanceTimersByTimeAsync(MISSED_EVENT_GRACE_MS);
      expect(waiting(bot)).toEqual(["1:missed webhook"]);
      expect(forwarders[0].kill).toHaveBeenCalledWith("SIGINT");

      // Its exit restarts it with a new webhook.
      forwarders[0].emit("exit", null);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(forwarders).toHaveLength(2);
      await bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});
