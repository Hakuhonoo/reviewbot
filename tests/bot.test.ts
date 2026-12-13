import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// The open pull requests and their heads' statuses, as the catch-up scans read them.
const github = vi.hoisted(() => ({ open: [] as PullRequestSummary[], statuses: new Map<string, Map<string, string>>(), reading: null as ((sha: string) => void) | null, failing: new Set<string>(), reads: [] as string[] }));

// The bot posts "Queued" statuses itself; nothing here may reach GitHub.
vi.mock("../src/core/github.js", async (original) => ({
  ...(await original<typeof import("../src/core/github.js")>()),
  setStatus: async () => undefined,
  listOpenPullRequests: async () => github.open,
  getPullRequest: async (_repo: string, number: number) => {
    const found = github.open.find((p) => p.number === number);
    if (!found) throw new Error("gh: HTTP 404");
    return found;
  },
  getStatuses: async (_repo: string, sha: string) => {
    github.reading?.(sha);
    github.reads.push(sha);
    if (github.failing.has(sha)) throw new Error("gh: HTTP 502");
    return github.statuses.get(sha) ?? new Map();
  },
}));

const { Bot, MISSED_EVENT_GRACE_MS, removeRepoFiles } = await import("../src/core/bot.js");
const { repoDir } = await import("../src/core/git.js");
const { ConfigStore } = await import("../src/config/store.js");
const { RunStore } = await import("../src/core/runs.js");
const { loadEnv } = await import("../src/env.js");
import type { ExecutorDeps } from "../src/core/executor.js";
import { noReaper } from "../src/core/processes.js";
import type { PullRequestSummary } from "../src/core/decisions.js";
import type { StageContext, StageOutcome } from "../src/stages/types.js";

const REPO = "acme/app";
const tick = () => new Promise((r) => setTimeout(r, 10));
const pr = (number: number, sha: string) => ({ repo: REPO, number, state: "open", draft: false, headSha: sha, headRepo: REPO, baseRef: "main", labels: [], title: `PR ${number}` });

/** A bot whose one stage per job waits until the test opens it (or the job is aborted). */
function setup(maxParallelRuns: number, extra: Partial<ExecutorDeps> = {}, dropPrivileges = false) {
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
  const removedFiles: string[] = [];
  const idles: (() => boolean)[] = [];
  const env = { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges };
  const bot = new Bot(env, config, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), (t) => t, {
    ...extra,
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
    removeRepoFiles: async (_env, repo, idle) => {
      removedFiles.push(`${repo}:${idle()}`);
      return true;
    },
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
  return { bot, config, open, ended, slots, forwarders, prunes, idles, removedFiles };
}

describe("processes left by finished runs", () => {
  it("are all stopped once no run is active, not while another runs", async () => {
    let stops = 0;
    const processes = { ...noReaper, stopAll: async () => (stops++, []) };
    const { bot, open } = setup(2, { processes }, true);
    for (const n of [1, 2]) bot.offer(pr(n, `s${n}`), "test");
    await tick();
    open("1@s1");
    await tick();
    expect(stops).toBe(0);
    open("2@s2");
    await tick();
    expect(stops).toBe(1);
    expect(bot.status().running).toEqual([]);
  });
});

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

  it("a pull request closed or turned into a draft leaves the queue, and its running check stops", async () => {
    const { bot, open, ended } = setup(1);
    bot.offer(pr(1, "s1"), "test");
    bot.offer(pr(2, "s2"), "test");
    bot.offer(pr(3, "s3"), "test");
    await tick();
    expect(bot.status().running.map((j) => j.number)).toEqual([1]);
    bot.offer({ ...pr(2, "s2"), draft: true }, "webhook");
    bot.offer({ ...pr(1, "s1"), state: "closed" }, "webhook");
    await tick();
    expect(ended).toEqual(["1@s1:withdrawn"]);
    expect(bot.status().waiting).toEqual([]);
    expect(bot.status().running.map((j) => j.number)).toEqual([3]);
    // A closed pull request that was never queued changes nothing.
    bot.offer({ ...pr(9, "s9"), state: "closed" }, "webhook");
    expect(bot.status().running.map((j) => j.number)).toEqual([3]);
    open("3@s3");
    await bot.queue.idle();
  });

  it("a stop waits for the running checks to end (their final statuses), within its limit", async () => {
    const { bot, ended } = setup(2);
    bot.offer(pr(1, "s1"), "test");
    await tick();
    await bot.shutdown(5_000);
    expect(ended).toEqual(["1@s1:shutdown"]);
    expect(bot.status().running).toEqual([]);
  });

  it("a repository removed from the configuration loses its clone and cache once its running check ended; a disabled one keeps them", async () => {
    const { bot, config, open, removedFiles } = setup(1);
    bot.offer(pr(1, "s1"), "test");
    await tick();
    config.update((c) => {
      c.repos[0].enabled = false;
    });
    await tick();
    expect(removedFiles).toEqual([]);
    config.update((c) => {
      c.repos = [];
    });
    await tick();
    // Its check still runs: the files wait for it.
    expect(removedFiles).toEqual([]);
    open("1@s1");
    await bot.queue.idle();
    await tick();
    expect(removedFiles).toEqual(["acme/app:true"]);
    await bot.shutdown();
  });

  it("a removed repository's clone is deleted only if nothing uses it once its lock is held", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-removed-"));
    const env = { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false };
    const clone = repoDir(env, "Acme/Gone");
    mkdirSync(clone, { recursive: true });
    writeFileSync(path.join(clone, "HEAD"), "ref: refs/heads/main\n");
    // A run started (or the repository was added back) after the cleanup was decided: it stays.
    await removeRepoFiles(env, "Acme/Gone", () => false);
    expect(existsSync(clone)).toBe(true);
    await removeRepoFiles(env, "Acme/Gone", () => true);
    expect(existsSync(clone)).toBe(false);
  });

  it("a removed repository whose clone was kept (a run of it started meanwhile) is cleaned up again later", async () => {
    const { bot, config } = setup(1);
    const asked: boolean[] = [];
    let keep = true;
    (bot as unknown as { executorOverrides: Record<string, unknown> }).executorOverrides.removeRepoFiles = async () => {
      asked.push(keep);
      return !keep;
    };
    config.update((c) => {
      c.repos.push({ ...c.repos[0], repo: "acme/other" });
    });
    await tick();
    config.update((c) => {
      c.repos = c.repos.filter((r) => r.repo !== "acme/other");
    });
    await tick();
    expect(asked).toEqual([true]);
    // The next chance (a configuration change, or the end of a run) tries again.
    keep = false;
    config.update(() => {});
    await tick();
    expect(asked).toEqual([true, false]);
    config.update(() => {});
    await tick();
    expect(asked).toEqual([true, false]);
    await bot.shutdown();
  });

  it("a removed repository's files are deleted under its name as configured", async () => {
    const { bot, config, removedFiles } = setup(1);
    config.update((c) => {
      c.repos.push({ ...c.repos[0], repo: "Acme/Other" });
    });
    await tick();
    config.update((c) => {
      c.repos = c.repos.filter((r) => r.repo !== "Acme/Other");
    });
    await tick();
    expect(removedFiles).toEqual(["Acme/Other:true"]);
    await bot.shutdown();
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

  it("a head queued by an event during the scan is newer than the scan's list: the listed head does not replace it", async () => {
    const { bot } = paused();
    github.open = [pr(1, "a1"), pr(7, "old7")];
    github.statuses = new Map([["old7", new Map([["reviewbot/unit", "error"]])]]);
    // While the scan reads #1's statuses, a push of #7 arrives.
    github.reading = (sha) => {
      if (sha === "a1") bot.offer(pr(7, "new7"), "webhook");
    };
    try {
      await (bot as unknown as { catchUpRepo: (repo: string, why: string) => Promise<void> }).catchUpRepo(REPO, "startup");
    } finally {
      github.reading = null;
    }
    expect(bot.status().waiting.map((j) => `${j.number}@${j.sha}`)).toEqual(["7@new7", "1@a1"]);
    await bot.shutdown();
  });

  it("an event for the commit being checked while a newer one waits: queued again only when the pull request's head is that commit now", async () => {
    const s = setup(1);
    const bot = s.bot;
    // A stopped check takes a while to end (its commands are killed): r1 stays the running one.
    let finish = () => undefined as void;
    (bot as unknown as { executorOverrides: Record<string, unknown> }).executorOverrides.stageRunner = () =>
      new Promise<StageOutcome>((resolve) => {
        finish = () => resolve({ state: "failure", description: "killed" });
      });
    const jobs = () => [...bot.status().running, ...bot.status().waiting].map((j) => `${j.number}@${j.sha}`);
    bot.offer(pr(4, "r1"), "webhook");
    await tick();
    bot.offer(pr(4, "r2"), "webhook");
    await tick();
    // A late or repeated delivery for r1: the pull request's head is r2, which stays queued.
    github.open = [pr(4, "r2")];
    expect(bot.offer(pr(4, "r1"), "webhook")).toBe(false);
    await tick();
    expect(bot.status().waiting.map((j) => j.sha)).toEqual(["r2"]);
    // The branch went back to r1: GitHub says so, and r1 replaces r2.
    github.open = [pr(4, "r1")];
    bot.offer(pr(4, "r1"), "webhook");
    await tick();
    expect(bot.status().waiting.map((j) => j.sha)).toEqual(["r1"]);
    expect(jobs()).toEqual(["4@r1", "4@r1"]);
    github.open = [];
    finish();
    await tick();
    finish();
    await bot.shutdown();
  });

  it("a check that found its head stale offers the pull request's current head", async () => {
    const s = setup(1);
    const bot = s.bot;
    (bot as unknown as { executorOverrides: { github: Record<string, unknown> } }).executorOverrides.github.testMerge = async (_env: unknown, _repo: unknown, job: { sha: string }) => (job.sha === "b1" ? { kind: "stale" } : { kind: "merge", mergeSha: "m", baseSha: "b" });
    (bot as unknown as { executorOverrides: { github: Record<string, unknown> } }).executorOverrides.github.getPullRequest = async (_repo: string, number: number) => pr(number, "b2");
    bot.offer(pr(2, "b1"), "scan");
    await tick();
    await tick();
    expect([...bot.status().running, ...bot.status().waiting].map((j) => `${j.number}@${j.sha}`)).toEqual(["2@b2"]);
    await bot.shutdown();
  });

  it("a head whose statuses could not be read does not stop the scan: the others are queued, and the scan runs again later", async () => {
    vi.useFakeTimers();
    try {
      const { bot } = paused();
      github.open = [pr(1, "f1"), pr(2, "f2"), pr(3, "f3")];
      github.statuses = new Map();
      github.failing = new Set(["f2"]);
      await (bot as unknown as { catchUpRepo: (repo: string, why: string) => Promise<void> }).catchUpRepo(REPO, "startup");
      expect(waiting(bot)).toEqual(["1:startup", "3:startup"]);
      github.failing = new Set();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(waiting(bot)).toEqual(["1:startup", "3:startup", "2:scan again"]);
      await bot.shutdown();
    } finally {
      github.failing = new Set();
      vi.useRealTimers();
    }
  });

  it("a head whose check keeps ending in an error is queued again by scans at most three times, each after a longer pause", async () => {
    vi.useFakeTimers();
    try {
      const { bot } = paused();
      const scan = () => (bot as unknown as { catchUpRepo: (repo: string, why: string) => Promise<void> }).catchUpRepo(REPO, "fallback scan");
      github.open = [pr(4, "e4"), pr(5, "p5")];
      // #4 ended in an error; #5 was left pending (interrupted): that one is always picked up.
      github.statuses = new Map([
        ["e4", new Map([["reviewbot/unit", "error"]])],
        ["p5", new Map([["reviewbot/unit", "pending"]])],
      ]);
      const queuedNow = async () => {
        await scan();
        const numbers = bot.status().waiting.map((j) => j.number);
        for (const n of numbers) bot.queue.remove(REPO, n);
        return numbers;
      };
      expect(await queuedNow()).toEqual([4, 5]);
      // Too soon: only the pending one.
      expect(await queuedNow()).toEqual([5]);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(await queuedNow()).toEqual([4, 5]);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(await queuedNow()).toEqual([5]);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(await queuedNow()).toEqual([4, 5]);
      // The third time was the last: rerun_pr or a new commit runs it from here.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(await queuedNow()).toEqual([5]);
      await bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a scan that finds the errored head already queued uses none of its retries", async () => {
    vi.useFakeTimers();
    try {
      const { bot } = paused();
      const scan = () => (bot as unknown as { catchUpRepo: (repo: string, why: string) => Promise<void> }).catchUpRepo(REPO, "fallback scan");
      github.open = [pr(4, "e4")];
      github.statuses = new Map([["e4", new Map([["reviewbot/unit", "error"]])]]);
      const day = 24 * 60 * 60_000;
      await scan();
      expect(bot.status().waiting.map((j) => j.number)).toEqual([4]);
      // Still waiting: these scans queue nothing, so they count nothing.
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(day);
        await scan();
      }
      bot.queue.remove(REPO, 4);
      const queuedNow = async () => {
        await vi.advanceTimersByTimeAsync(day);
        await scan();
        const numbers = bot.status().waiting.map((j) => j.number);
        for (const n of numbers) bot.queue.remove(REPO, n);
        return numbers;
      };
      expect(await queuedNow()).toEqual([4]);
      expect(await queuedNow()).toEqual([4]);
      expect(await queuedNow()).toEqual([]);
      await bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a missed-event scan does not read the statuses of a head again once it had one", async () => {
    const { bot } = paused();
    github.open = [pr(6, "k6")];
    github.statuses = new Map([["k6", new Map([["reviewbot/unit", "failure"]])]]);
    github.reads = [];
    const unheard = (bot as unknown as { unheardHeads: (repo: unknown) => Promise<unknown[]> }).unheardHeads.bind(bot);
    const repo = { repo: REPO, baseBranch: "main", stages: [{ id: "unit", kind: "command", enabled: true }] };
    expect(await unheard(repo)).toEqual([]);
    expect(await unheard(repo)).toEqual([]);
    expect(github.reads).toEqual(["k6"]);
    await bot.shutdown();
  });
});

