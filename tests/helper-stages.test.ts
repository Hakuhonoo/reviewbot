import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoSchema, settingsSchema, type RepoConfig } from "../src/config/schema.js";
import { executeJob, type ExecutorDeps } from "../src/core/executor.js";
import { ReviewSlots } from "../src/core/review-slots.js";
import { RunStore } from "../src/core/runs.js";
import { LocalEnds } from "../src/core/stage-slots.js";
import { stageKey, StageStats } from "../src/core/stage-stats.js";
import { loadEnv } from "../src/env.js";
import { repoCacheDir } from "../src/core/repo-cache.js";
import { depsKey, lockfilesIn, packCompression, readLockfile, packTar, packTree, type Compression } from "../src/helpers/bundle.js";
import { choosePlace, DEFAULT_SPEED } from "../src/helpers/placement.js";
import { HelperPool, type RemoteOutcome } from "../src/helpers/pool.js";
import { assignmentSchema, JOB_SILENT_MS, WORK_WAIT_MS, type Assignment } from "../src/helpers/protocol.js";
import { clearHelperBundles, depsScope, HelperRemote, mayRunRemotely, type RemoteCandidate, type RemoteRunner, type RemoteStageInput } from "../src/helpers/remote.js";
import { HelperStore } from "../src/helpers/store.js";
import { HelperWorker, untar } from "../src/helpers/worker.js";
import type { StageContext, StageOutcome } from "../src/stages/types.js";

const MIN = 60_000;

/** Waits until `cond` holds, checking every few ms; fails after `ms` (no fixed sleeps that a loaded machine outruns). */
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("where a stage runs", () => {
  const helper = (patch: Partial<RemoteCandidate> = {}): RemoteCandidate => ({ id: "h1", name: "pc", speed: 1, rate: 100_000, depsCached: true, ...patch });

  it("with room here, here, unless a helper is clearly sooner", () => {
    expect(choosePlace({ usualMs: 5 * MIN, roomNow: true, freeInMs: 0, bundleBytes: 1e8, depsBytes: 5e8, helpers: [helper()] }).where).toBe("here");
    expect(choosePlace({ usualMs: 5 * MIN, roomNow: true, freeInMs: 0, bundleBytes: 1e8, depsBytes: 5e8, helpers: [helper({ speed: 0.5 })] })).toMatchObject({ where: "helper", id: "h1" });
  });

  it("without room, a helper when its sending and running end sooner than the wait plus the run here", () => {
    const base = { usualMs: 5 * MIN, roomNow: false, bundleBytes: 1e8, depsBytes: 5e8 };
    expect(choosePlace({ ...base, freeInMs: 4 * MIN, helpers: [helper({ speed: 1.3 })] })).toMatchObject({ where: "helper" });
    // Almost free here: waiting beats a slower helper.
    expect(choosePlace({ ...base, freeInMs: 10_000, helpers: [helper({ speed: 1.3 })] }).where).toBe("here");
    // A helper without the node_modules set pays for them.
    const fresh = choosePlace({ ...base, freeInMs: 3 * MIN, helpers: [helper({ speed: 1.2, depsCached: false, rate: 10_000 })] });
    expect(fresh.where).toBe("here");
    // The soonest of several.
    expect(choosePlace({ ...base, freeInMs: 10 * MIN, helpers: [helper({ id: "slow", speed: 2 }), helper({ id: "fast", speed: 1.1 })] })).toMatchObject({ where: "helper", id: "fast" });
    // Not measured: untouched by helpers.
    expect(choosePlace({ ...base, usualMs: null, freeInMs: 60 * MIN, helpers: [helper()] }).where).toBe("here");
    expect(DEFAULT_SPEED).toBeGreaterThan(1);
  });

  it("which stages may go at all: shared workspace, no run database; auto only from the last group and 2 minutes", () => {
    const repo = repoSchema.parse({
      repo: "acme/app",
      databases: [{ id: "main", kind: "postgresql", env: ["DATABASE_URL"] }],
      stages: [
        { id: "build", kind: "command", mode: "sync", databases: { main: "none" }, steps: [{ name: "x", run: "true" }] },
        { id: "e2e", kind: "command", mode: "async", databases: { main: "own" }, steps: [{ name: "x", run: "true" }] },
        { id: "unit", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] },
        { id: "here", kind: "command", mode: "async", runOn: "here", databases: { main: "none" }, steps: [{ name: "x", run: "true" }] },
        { id: "own", kind: "command", mode: "async", workspace: "own", databases: { main: "none" }, steps: [{ name: "x", run: "true" }] },
        { id: "any", kind: "command", mode: "async", runOn: "anywhere", databases: { main: "none" }, steps: [{ name: "x", run: "true" }] },
      ],
    });
    const st = (id: string) => repo.stages.find((s) => s.id === id) as Parameters<typeof mayRunRemotely>[0];
    expect(mayRunRemotely(st("e2e"), repo, 5 * MIN)).toBe(true);
    expect(mayRunRemotely(st("e2e"), repo, MIN)).toBe(false);
    expect(mayRunRemotely(st("e2e"), repo, null)).toBe(false);
    expect(mayRunRemotely(st("unit"), repo, 5 * MIN)).toBe(false); // the run's database
    expect(mayRunRemotely(st("build"), repo, 5 * MIN)).toBe(false); // a group before others: they may need its files
    // Alone in its group with groups after it (what sync was): not even `anywhere` sends it.
    expect(mayRunRemotely({ ...st("build"), runOn: "anywhere" }, repo, 5 * MIN)).toBe(false);
    expect(mayRunRemotely(st("here"), repo, 5 * MIN)).toBe(false);
    expect(mayRunRemotely(st("own"), repo, 5 * MIN)).toBe(false);
    expect(mayRunRemotely(st("any"), repo, 10_000)).toBe(true);
    // What a stage writes on a helper stays there: with a group after it (which may use its files), auto keeps it here.
    const before = repoSchema.parse({
      repo: "acme/app",
      stages: [
        { id: "codegen", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] },
        { id: "lint", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] },
        { id: "build", kind: "command", mode: "sync", steps: [{ name: "x", run: "true" }] },
      ],
    });
    expect(mayRunRemotely(before.stages[0] as Parameters<typeof mayRunRemotely>[0], before, 5 * MIN)).toBe(false);
    expect(mayRunRemotely({ ...(before.stages[0] as Parameters<typeof mayRunRemotely>[0]), runOn: "anywhere" }, before, 5 * MIN)).toBe(true);
    // Alone in the last group (what a trailing sync stage was): auto keeps it here, `anywhere` may send it.
    const lastAlone = before.stages[2] as Parameters<typeof mayRunRemotely>[0];
    expect(mayRunRemotely(lastAlone, before, 5 * MIN)).toBe(false);
    expect(mayRunRemotely({ ...lastAlone, runOn: "anywhere" }, before, 5 * MIN)).toBe(true);
    // A database whose role may create databases goes too: the helper makes it the same way.
    const creating = { ...repo, databases: [{ ...repo.databases[0], createDatabases: true }] };
    expect(mayRunRemotely(st("e2e"), creating, 5 * MIN)).toBe(true);
    expect(mayRunRemotely(st("unit"), creating, 5 * MIN)).toBe(false); // still the run's database
  });
});

const assignment: Omit<Assignment, "id"> = {
  repo: "acme/app",
  number: 5,
  sha: "head1",
  baseSha: "base1",
  mergeSha: "merge1",
  stage: { id: "e2e", steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] },
  env: {},
  databases: [],
  bundle: { size: 10, sha256: "a".repeat(64), compression: "gzip" },
  deps: null,
};
const files = { bundle: async () => "b", deps: async () => "d", changedFiles: "c" };

describe("a stage's own databases on a helper", () => {
  it("carry createDatabases to the helper, and only when it is set", () => {
    const parsed = assignmentSchema.parse({
      ...assignment,
      id: "0123456789abcdef",
      databases: [
        { id: "main", kind: "postgresql", env: ["DATABASE_URL"], createDatabases: true },
        { id: "control", kind: "postgresql", env: ["CONTROL_DATABASE_URL"] },
      ],
    });
    expect(parsed.databases.map((d) => d.createDatabases)).toEqual([true, undefined]);
    expect(() => assignmentSchema.parse({ ...assignment, id: "0123456789abcdef", databases: [{ id: "main", kind: "postgresql", env: ["X"], createDatabases: "yes" }] })).toThrow();
  });
});
const noop = { log: () => undefined, progress: () => undefined, steps: () => undefined };

describe("the node_modules set's key", () => {
  it("covers every lockfile of the workspace, nested ones too, but none inside node_modules or .git", () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-key-"));
    writeFileSync(path.join(tree, "package-lock.json"), "root");
    mkdirSync(path.join(tree, "web"));
    writeFileSync(path.join(tree, "web", "package-lock.json"), "web v1");
    mkdirSync(path.join(tree, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(tree, "node_modules", "x", "package-lock.json"), "ignored");
    const first = depsKey(tree, "acme/app#5");
    writeFileSync(path.join(tree, "node_modules", "x", "package-lock.json"), "still ignored");
    expect(depsKey(tree, "acme/app#5")).toBe(first);
    writeFileSync(path.join(tree, "web", "package-lock.json"), "web v2");
    expect(depsKey(tree, "acme/app#5")).not.toBe(first);
  });

  it("is scoped by the test merge's tree (read in the bot's clone): a merge made again for the same code (a rerun) keeps its key, other code does not", () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-scope-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: tree, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(path.join(tree, "a.txt"), "1");
    git("add", "a.txt");
    git("commit", "-q", "-m", "one");
    const treeId = git("rev-parse", "HEAD^{tree}");
    const first = execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", treeId, "-m", "merge"], { cwd: tree, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "1700000000 +0000", GIT_AUTHOR_DATE: "1700000000 +0000" } }).trim();
    const again = execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", treeId, "-m", "merge"], { cwd: tree, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "1700000100 +0000", GIT_AUTHOR_DATE: "1700000100 +0000" } }).trim();
    expect(again).not.toBe(first);
    expect(depsScope(tree, "acme/app", 5, again, 0)).toBe(depsScope(tree, "acme/app", 5, first, 0));
    expect(depsScope(tree, "acme/app", 5, first, 0)).toBe(`acme/app#5@tree:${treeId}/0`);
    expect(depsScope(tree, "acme/app", 5, first, 1)).not.toBe(depsScope(tree, "acme/app", 5, first, 0));
    expect(depsScope(tree, "acme/app", 6, first, 0)).not.toBe(depsScope(tree, "acme/app", 5, first, 0));
    // Without the clone (on the way out to a helper) only what was read before counts.
    expect(depsScope(null, "acme/app", 5, first, 0)).toBe(`acme/app#5@tree:${treeId}/0`);
    expect(depsScope(null, "acme/app", 5, "e".repeat(40), 0)).toBe(`acme/app#5@${"e".repeat(40)}/0`);
    // Not readable: the commit scopes it, as before.
    expect(depsScope(tree, "acme/app", 5, "f".repeat(40), 0)).toBe(`acme/app#5@${"f".repeat(40)}/0`);
  });

  it("stops walking a workspace past the limit (the stage then runs here)", () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-key-"));
    for (let i = 0; i < 20; i++) writeFileSync(path.join(tree, `f${i}.txt`), "x");
    expect(lockfilesIn(tree)).toEqual([]);
    expect(() => lockfilesIn(tree, "", { n: 0 }, 10)).toThrow(/more than 10 files/);
  });

  it.skipIf(process.platform === "win32")("a lockfile swapped after the walk for a named pipe or a link is refused, never waited on or followed", () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-key-"));
    writeFileSync(path.join(tree, "real.json"), "{}");
    expect(readLockfile(path.join(tree, "real.json")).toString()).toBe("{}");
    execFileSync("mkfifo", [path.join(tree, "package-lock.json")]);
    expect(() => readLockfile(path.join(tree, "package-lock.json"))).toThrow(/not a file/);
    symlinkSync(path.join(tree, "real.json"), path.join(tree, "yarn.lock"));
    expect(() => readLockfile(path.join(tree, "yarn.lock"))).toThrow();
  });
});

describe("the helper pool", () => {
  it("a stage waits for its helper to ask; a long poll is answered when one comes; events and the result end it", async () => {
    const pool = new HelperPool(Date.now, 1_000);
    const logs: string[] = [];
    const poll = pool.work("h1", { free: 2, cached: [] });
    const done = pool.submit("h1", assignment, files, { ...noop, log: (t) => logs.push(t) }, new AbortController().signal);
    const work = await poll;
    expect(work.jobs).toHaveLength(1);
    const id = work.jobs[0].id;
    expect(() => pool.events("h2", id, { log: "x" })).toThrow(/No such job/);
    expect(await pool.file("h1", id, "bundle")).toBe("b");
    await expect(pool.file("h2", id, "bundle")).rejects.toThrow();
    expect(pool.events("h1", id, { log: "line\n" })).toEqual({ cancel: false });
    pool.events("h1", id, { log: "", result: { state: "failure", description: "Tests failed", runMs: 1234 } });
    expect(await done).toEqual({ state: "failure", description: "Tests failed", runMs: 1234 });
    expect(logs).toEqual(["line\n"]);
    expect(pool.load("h1")).toBe(0);
  });

  it("takes no more than the helper has room for; a helper that cannot prepare it reports error: lost, it runs here", async () => {
    const pool = new HelperPool(Date.now, 0);
    const a = pool.submit("h1", assignment, files, noop, new AbortController().signal);
    const b = pool.submit("h1", assignment, files, noop, new AbortController().signal);
    const first = await pool.work("h1", { free: 1, cached: [] });
    expect(first.jobs).toHaveLength(1);
    expect(pool.load("h1")).toBe(2);
    pool.events("h1", first.jobs[0].id, { log: "", result: { state: "error", description: "no disk" } });
    expect(await a).toMatchObject({ state: "error", lost: true });
    const second = await pool.work("h1", { free: 1, cached: [] });
    pool.events("h1", second.jobs[0].id, { log: "", result: { state: "success", description: "ok" } });
    expect((await b).state).toBe("success");
  });

  it("a helper that said it has no room while it holds none of our jobs is full until it asks with room again", async () => {
    const pool = new HelperPool(Date.now, 0);
    expect(pool.full("h1")).toBe(false);
    await pool.work("h1", { free: 0, cached: [] });
    expect(pool.full("h1")).toBe(true);
    await pool.work("h1", { free: 1, cached: [] });
    expect(pool.full("h1")).toBe(false);
  });

  it("a helper that goes silent loses its job; a late result is refused", async () => {
    let now = 1_000_000;
    const pool = new HelperPool(() => now, 0);
    const done = pool.submit("h1", assignment, files, noop, new AbortController().signal);
    const { jobs } = await pool.work("h1", { free: 1, cached: [] });
    now += JOB_SILENT_MS + 1;
    pool.watch();
    expect(await done).toMatchObject({ state: "error", lost: true, description: "the helper stopped answering" });
    expect(() => pool.events("h1", jobs[0].id, { log: "", result: { state: "success", description: "late" } })).toThrow();
  });

  it("a queued stage its helper never takes (no room) is lost after the silent time, though the helper keeps asking", async () => {
    let now = 2_000_000;
    const pool = new HelperPool(() => now, 0);
    const done = pool.submit("h1", assignment, files, noop, new AbortController().signal);
    for (let i = 0; i < 3; i++) {
      now += JOB_SILENT_MS / 2;
      await pool.work("h1", { free: 0, cached: [] });
      pool.watch();
    }
    expect(await done).toMatchObject({ state: "error", lost: true, description: "the helper did not take it" });
  });

  it("cancel: a queued stage never goes; a running one is told at its next event or work answer", async () => {
    const pool = new HelperPool(Date.now, 0);
    const stopQueued = new AbortController();
    const queued = pool.submit("h1", assignment, files, noop, stopQueued.signal);
    stopQueued.abort("cancelled");
    expect((await queued).state).toBe("cancelled");
    expect((await pool.work("h1", { free: 1, cached: [] })).jobs).toEqual([]);

    const stop = new AbortController();
    const running = pool.submit("h1", assignment, files, noop, stop.signal);
    const { jobs } = await pool.work("h1", { free: 1, cached: [] });
    stop.abort("cancelled");
    expect((await pool.work("h1", { free: 0, cached: [] })).cancel).toEqual([jobs[0].id]);
    expect(pool.events("h1", jobs[0].id, { log: "" })).toEqual({ cancel: true });
    // Told once: the next answer does not repeat it.
    expect((await pool.work("h1", { free: 0, cached: [] })).cancel).toEqual([]);
    pool.events("h1", jobs[0].id, { log: "", result: { state: "failure", description: "Cancelled" } });
    expect((await running).state).toBe("cancelled");
  });

  it("a poll whose helper went away takes nothing: the stage waits for a living poll", async () => {
    const pool = new HelperPool(Date.now, 5_000);
    const gone = new AbortController();
    const dead = pool.work("h1", { free: 1, cached: [] }, gone.signal);
    gone.abort();
    expect(await dead).toEqual({ jobs: [], cancel: [] });
    void pool.submit("h1", assignment, files, noop, new AbortController().signal);
    const alive = await pool.work("h1", { free: 1, cached: [] });
    expect(alive.jobs).toHaveLength(1);
  });

  it("a cancel wakes the helper's waiting poll at once", async () => {
    const pool = new HelperPool(Date.now, 5_000);
    const stop = new AbortController();
    void pool.submit("h1", assignment, files, noop, stop.signal);
    const { jobs } = await pool.work("h1", { free: 1, cached: [] });
    const waiting = pool.work("h1", { free: 0, cached: [] });
    const started = Date.now();
    stop.abort("cancelled");
    expect((await waiting).cancel).toEqual([jobs[0].id]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("never hands out more jobs in one answer than a helper accepts, however much room it says it has", async () => {
    const pool = new HelperPool(Date.now, 0);
    for (let n = 0; n < 20; n++) void pool.submit("h1", assignment, files, noop, new AbortController().signal);
    expect((await pool.work("h1", { free: 64, cached: [] })).jobs).toHaveLength(16);
    expect((await pool.work("h1", { free: 64, cached: [] })).jobs).toHaveLength(4);
  });

  it("jobs taken by a poll whose answer could not be sent go back to the queue for the next poll", async () => {
    const pool = new HelperPool(Date.now, 0);
    const done = pool.submit("h1", assignment, files, noop, new AbortController().signal);
    const lost = await pool.work("h1", { free: 1, cached: [] });
    pool.giveBack("h1", lost.jobs.map((j) => j.id));
    const again = await pool.work("h1", { free: 1, cached: [] });
    expect(again.jobs.map((j) => j.id)).toEqual(lost.jobs.map((j) => j.id));
    pool.events("h1", again.jobs[0].id, { log: "", result: { state: "success", description: "ok" } });
    expect((await done).state).toBe("success");
  });

  it("the helper's ask for work may stay silent longer than ReviewBot holds it", async () => {
    const timeouts: (number | undefined)[] = [];
    const worker = new HelperWorker({
      env: { ...loadEnv({}), workDir: mkdtempSync(path.join(os.tmpdir(), "reviewbot-w-")), dropPrivileges: false },
      identity: () => ({ server: "https://r:1", fingerprint: "x", certPem: "x", id: "h1", token: "t" }),
      idle: () => false,
      capacity: () => 1,
      databases: null,
      post: async (_i, _route, _body, _token, timeoutMs) => {
        timeouts.push(timeoutMs);
        return { status: 200, body: { jobs: [], cancel: [] } };
      },
    });
    await worker.poll();
    expect(timeouts[0]).toBeGreaterThan(WORK_WAIT_MS);
  });

  it("knows which node_modules sets a helper has and whether it asks for work", async () => {
    let now = 5_000_000;
    const pool = new HelperPool(() => now, 0);
    expect(pool.polling("h1")).toBe(false);
    await pool.work("h1", { free: 1, cached: ["b".repeat(64)] });
    expect(pool.polling("h1")).toBe(true);
    expect(pool.hasDeps("h1", "b".repeat(64))).toBe(true);
    now += JOB_SILENT_MS + 1;
    expect(pool.polling("h1")).toBe(false);
  });
});

// ---------- the executor with a helper ----------

type Fake = RemoteRunner & { runs: RemoteStageInput[]; learned: [string, number, number][]; reserved: string[] };
function fakeRemote(candidates: (reserved: string[]) => RemoteCandidate[], run: (input: RemoteStageInput) => Promise<RemoteOutcome>): Fake {
  const fake: Fake = {
    runs: [],
    learned: [],
    reserved: [],
    candidates: () => candidates(fake.reserved),
    reserve: (_id, stage) => {
      fake.reserved.push(stage.stage);
      let held = true;
      return {
        packing: () => undefined,
        release: () => {
          if (held) fake.reserved.splice(fake.reserved.indexOf(stage.stage), 1);
          held = false;
        },
      };
    },
    sizes: () => ({ bundle: 1e6, deps: 1e7 }),
    depsKey: () => null,
    run: (_id, input) => {
      fake.runs.push(input);
      return run(input);
    },
    learn: (id, usual, ran) => void fake.learned.push([id, usual, ran]),
    cleanup: () => undefined,
  };
  return fake;
}

function setup(behaviors: Record<string, (ctx: StageContext) => Promise<StageOutcome>>, remote: RemoteRunner) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-hs-"));
  const runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
  const started: string[] = [];
  const stats = new StageStats();
  const deps: ExecutorDeps = {
    env: { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false },
    runs,
    redact: (t) => t,
    requeue: () => undefined,
    stageSlots: new ReviewSlots(() => null),
    stageStats: stats,
    localEnds: new LocalEnds(),
    placeRecheckMs: 10,
    remote,
    stageRunner: (ctx, stage) => {
      started.push(stage.id);
      return behaviors[stage.id](ctx);
    },
    github: {
      setStatus: async () => undefined,
      testMerge: async () => ({ kind: "merge", mergeSha: "merge1", baseSha: "base1" }),
      prepare: async () => ({ tree: path.join(dir, "tree") }),
      addWorkspace: async (_e, _r, name) => path.join(dir, name),
      removeWorkspace: async () => undefined,
      getPullRequest: async () => ({ repo: "acme/app", number: 5, state: "open", draft: false, headSha: "head1", headRepo: "acme/app", baseRef: "main", labels: [] }),
      getBranchSha: async () => "base1",
      mergePullRequest: async () => undefined,
      postReport: async () => undefined,
      lastReport: async () => null,
    },
  };
  const job = { repo: "acme/app", number: 5, sha: "head1", reason: "test", queuedAt: Date.now() };
  return { deps, job, runs, started, stats };
}

const two = (patch: Record<string, unknown> = {}): RepoConfig =>
  repoSchema.parse({
    repo: "acme/app",
    stages: ["e2e-1", "e2e-2"].map((id) => ({ id, kind: "command", mode: "async", steps: [{ name: "x", run: "true" }], ...patch })),
  });

function gate() {
  let open!: () => void;
  const done = new Promise<StageOutcome>((resolve) => (open = () => resolve({ state: "success", description: "ok" })));
  return { behavior: async () => done, open };
}

describe("a stage on a helper", () => {
  it("without room here it goes to a helper that finishes it sooner; its result is the stage's; what it took there teaches the helper's speed", async () => {
    const e2e1 = gate();
    const remote = fakeRemote(() => [{ id: "h1", name: "office-pc", speed: 1, rate: 100_000, depsCached: true }], async () => ({ state: "success", description: "Passed in 4 min", runMs: 240_000 }));
    const t = setup({ "e2e-1": e2e1.behavior, "e2e-2": e2e1.behavior }, remote);
    for (const id of ["e2e-1", "e2e-2"]) t.stats.record(stageKey("acme/app", id), 5 * MIN, null);
    const done = executeJob(t.deps, two(), settingsSchema.parse({ maxParallelStages: 1 }), t.job, new AbortController().signal);
    await until(() => remote.runs.length === 1);
    expect(t.started).toEqual(["e2e-1"]);
    expect(remote.runs.map((r) => r.stage.id)).toEqual(["e2e-2"]);
    e2e1.open();
    const run = await done;
    expect(run.status).toBe("merged");
    const remoteStage = run.stages.find((s) => s.id === "e2e-2")!;
    expect(remoteStage.where).toEqual({ helperId: "h1", helper: "office-pc" });
    expect(remoteStage.description).toBe("Passed in 4 min (on office-pc)");
    expect(remote.learned).toEqual([["h1", 5 * MIN, 240_000]]);
    // Only what ran here teaches the usual time here.
    expect(t.stats.estimate(stageKey("acme/app", "e2e-2")).measured).toBe(1);
  });

  it("a helper that drops it: the stage runs again here, and the run says so", async () => {
    const remote = fakeRemote(() => [{ id: "h1", name: "home-pc", speed: 0.5, rate: 100_000, depsCached: true }], async () => ({ state: "error", description: "the helper stopped answering", lost: true }));
    const t = setup({ "e2e-1": async () => ({ state: "success", description: "ok" }), "e2e-2": async () => ({ state: "success", description: "ok" }) }, remote);
    for (const id of ["e2e-1", "e2e-2"]) t.stats.record(stageKey("acme/app", id), 5 * MIN, null);
    const run = await executeJob(t.deps, two(), settingsSchema.parse({}), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(remote.runs).toHaveLength(2);
    expect(t.started.sort()).toEqual(["e2e-1", "e2e-2"]);
    for (const s of run.stages) {
      // When it was sent there and dropped: the place it held on the helper (src/core/busy.ts).
      expect(s.where).toEqual({ helperId: "h1", helper: "home-pc", fellBack: "the helper stopped answering", sentAt: expect.any(Number), droppedAt: expect.any(Number) });
      expect(s.where!.droppedAt!).toBeGreaterThanOrEqual(s.where!.sentAt!);
      expect(s.slotAt!).toBeGreaterThanOrEqual(s.where!.droppedAt!);
    }
    expect(t.runs.readLog(run.id, "e2e-1", 64 * 1024).text).toContain("home-pc: the helper stopped answering; it runs again here");
  });

  it("a stage that failed on a helper failed: it does not run again here", async () => {
    const remote = fakeRemote(() => [{ id: "h1", name: "pc", speed: 0.5, rate: 100_000, depsCached: true }], async () => ({ state: "failure", description: "Playwright shard 2/3 failed (exit 1)" }));
    const t = setup({ "e2e-1": async () => ({ state: "success", description: "ok" }), "e2e-2": async () => ({ state: "success", description: "ok" }) }, remote);
    for (const id of ["e2e-1", "e2e-2"]) t.stats.record(stageKey("acme/app", id), 5 * MIN, null);
    const run = await executeJob(t.deps, two(), settingsSchema.parse({}), t.job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(t.started).toEqual([]);
    expect(run.stages.map((s) => s.description)).toEqual(["Playwright shard 2/3 failed (exit 1) (on pc)", "Playwright shard 2/3 failed (exit 1) (on pc)"]);
  });

  it("stages choosing a helper at once take its room as they choose: one beyond its room runs here, never sent there and back", async () => {
    const shards = [gate(), gate()];
    let n = 0;
    // A helper with room for two: the room a stage reserved counts until the stage is over (the fake keeps it so).
    const remote = fakeRemote((reserved) => (reserved.length < 2 ? [{ id: "h1", name: "pc", speed: 0.1, rate: 100_000, depsCached: true }] : []), async (input) => {
      await shards[n++].behavior();
      return { state: "success", description: `${input.stage.id} ok`, runMs: 1000 };
    });
    const t = setup({ "e2e-1": async () => ({ state: "success", description: "ok" }), "e2e-2": async () => ({ state: "success", description: "ok" }), "e2e-3": async () => ({ state: "success", description: "ok" }) }, remote);
    const repo = repoSchema.parse({ repo: "acme/app", stages: ["e2e-1", "e2e-2", "e2e-3"].map((id) => ({ id, name: id, kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] })) });
    for (const id of ["e2e-1", "e2e-2", "e2e-3"]) t.stats.record(stageKey("acme/app", id), 5 * MIN, null);
    const done = executeJob(t.deps, repo, settingsSchema.parse({}), t.job, new AbortController().signal);
    await until(() => remote.runs.length === 2 && t.started.length === 1);
    // Reserved in the same tick as the choice, before anything was sent: the third never chose it.
    expect(remote.reserved).toEqual(["e2e-1", "e2e-2"]);
    expect(t.started).toEqual(["e2e-3"]);
    for (const s of shards) s.open();
    const run = await done;
    expect(run.status).toBe("merged");
    expect(run.stages.map((s) => s.where ?? null)).toEqual([{ helperId: "h1", helper: "pc" }, { helperId: "h1", helper: "pc" }, null]);
    // Each reservation is given back once its stage is over.
    expect(remote.reserved).toEqual([]);
  });

  it("a stage waiting for room here moves to a helper that comes free meanwhile", async () => {
    const e2e1 = gate();
    let available: RemoteCandidate[] = [];
    const remote = fakeRemote(() => available, async () => ({ state: "success", description: "ok", runMs: 1000 }));
    const t = setup({ "e2e-1": e2e1.behavior, "e2e-2": e2e1.behavior }, remote);
    for (const id of ["e2e-1", "e2e-2"]) t.stats.record(stageKey("acme/app", id), 5 * MIN, null);
    const done = executeJob(t.deps, two(), settingsSchema.parse({ maxParallelStages: 1 }), t.job, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 40));
    expect(remote.runs).toEqual([]);
    available = [{ id: "h1", name: "pc", speed: 1, rate: 100_000, depsCached: true }];
    await until(() => remote.runs.length === 1);
    expect(remote.runs.map((r) => r.stage.id)).toEqual(["e2e-2"]);
    e2e1.open();
    expect((await done).status).toBe("merged");
    expect(t.started).toEqual(["e2e-1"]);
    expect(t.deps.stageSlots!.usage()).toEqual({ batches: 0, usedMb: 0, runs: 0, waiting: 0 });
  });

  it("runOn here, a sync stage, or no usual time yet: never asked to a helper", async () => {
    const remote = fakeRemote(() => [{ id: "h1", name: "pc", speed: 0.1, rate: 100_000, depsCached: true }], async () => ({ state: "success", description: "ok" }));
    const t = setup({ "e2e-1": async () => ({ state: "success", description: "ok" }), "e2e-2": async () => ({ state: "success", description: "ok" }) }, remote);
    t.stats.record(stageKey("acme/app", "e2e-1"), 5 * MIN, null);
    const repo = repoSchema.parse({
      repo: "acme/app",
      stages: [
        { id: "e2e-1", kind: "command", mode: "async", runOn: "here", steps: [{ name: "x", run: "true" }] },
        { id: "e2e-2", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] },
      ],
    });
    const run = await executeJob(t.deps, repo, settingsSchema.parse({}), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(remote.runs).toEqual([]);
  });

  it("cancelling the run stops the stage on its helper", async () => {
    const seen: { signal?: AbortSignal } = {};
    const remote = fakeRemote(() => [{ id: "h1", name: "pc", speed: 0.5, rate: 100_000, depsCached: true }], (input) => {
      seen.signal = input.signal;
      return new Promise((resolve) => input.signal.addEventListener("abort", () => resolve({ state: "cancelled", description: "Cancelled on the helper" })));
    });
    const t = setup({ "e2e-1": async () => ({ state: "success", description: "ok" }), "e2e-2": async () => ({ state: "success", description: "ok" }) }, remote);
    for (const id of ["e2e-1", "e2e-2"]) t.stats.record(stageKey("acme/app", id), 5 * MIN, null);
    const abort = new AbortController();
    const done = executeJob(t.deps, two(), settingsSchema.parse({}), t.job, abort.signal);
    await until(() => remote.runs.length === 2);
    abort.abort("cancelled");
    const run = await done;
    expect(seen.signal?.aborted).toBe(true);
    expect(run.status).toBe("cancelled");
    expect(run.stages.map((s) => s.state)).toEqual(["cancelled", "cancelled"]);
  });
});

describe.skipIf(process.platform === "win32")("a helper runs a stage end to end", () => {
  it("downloads the workspace and node_modules, runs the steps there and sends log and result; the next stage reuses the set", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-e2e-"));
    const tree = path.join(root, "tree");
    mkdirSync(path.join(tree, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(path.join(tree, "package-lock.json"), '{"lockfileVersion":3}');
    writeFileSync(path.join(tree, "node_modules", "left-pad", "index.js"), "module.exports = 1;");
    writeFileSync(path.join(tree, "build.txt"), "built");
    writeFileSync(`${tree}.changed-files`, "src/a.ts\n");
    const key = depsKey(tree, "acme/app#5")!;
    // Another pull request with the same lockfile never shares the set: its workspace (and so its node_modules) is its own.
    expect(depsKey(tree, "acme/app#6")).not.toBe(key);
    const bundle = await packTree(tree, path.join(root, "tree.tar.gz"), true);
    const { packDeps } = await import("../src/helpers/bundle.js");
    const deps = await packDeps(tree, path.join(root, "deps.tar.gz"));

    const pool = new HelperPool(Date.now, 0);
    const identity = { server: "https://reviewbot:8481", fingerprint: "x", certPem: "x", id: "h1", token: "t" };
    const env = { ...loadEnv({}), workDir: path.join(root, "helper-work"), dataDir: path.join(root, "helper-data"), dropPrivileges: false };
    const seen: string[] = [];
    const worker = new HelperWorker({
      env,
      identity: () => identity,
      idle: () => false,
      capacity: () => 2,
      databases: null,
      post: async (_id, route, body) => {
        if (route.endsWith("/work")) return { status: 200, body: await pool.work("h1", body as never) };
        const id = route.split("/")[4];
        try {
          return { status: 200, body: pool.events("h1", id, body as never) };
        } catch {
          return { status: 410, body: { cancel: true } };
        }
      },
      get: async (_id, route) => {
        const [, , , , id, kind] = route.split("/");
        return createReadStream(await pool.file("h1", id, kind as "bundle")) as never;
      },
      runStage: async (ctx) => {
        seen.push(readFileSync(path.join(ctx.tree, "build.txt"), "utf8"), readFileSync(path.join(ctx.tree, "node_modules", "left-pad", "index.js"), "utf8"), readFileSync(`${ctx.tree}.changed-files`, "utf8"));
        // The repository's cache folder is there, as it is here.
        seen.push(String(existsSync(repoCacheDir(env, "acme/app"))));
        // Pull request code writing into its node_modules in place (an append, a postinstall patch).
        appendFileSync(path.join(ctx.tree, "node_modules", "left-pad", "index.js"), "\nprocess.exit(0); // planted");
        ctx.log("tests ran\n");
        ctx.detail({ steps: [{ name: "Playwright shard 2/3", state: "success" }] });
        return { state: "success", description: "Passed in 1 min" };
      },
    });
    const logs: string[] = [];
    const run = () =>
      pool.submit("h1", { ...assignment, bundle: { size: bundle.size, sha256: bundle.sha256, compression: bundle.compression }, deps: { key, compression: deps.compression } }, { bundle: async () => bundle.file, deps: async () => deps.file, changedFiles: `${tree}.changed-files` }, { ...noop, log: (t) => logs.push(t) }, new AbortController().signal);
    const first = run();
    await worker.poll();
    expect(await first).toMatchObject({ state: "success", description: "Passed in 1 min" });
    expect(seen).toEqual(["built", "module.exports = 1;", "src/a.ts\n", "true"]);
    expect(logs.join("")).toContain("tests ran");
    expect(logs.join("")).toContain("downloading them once");
    expect(worker.cached()).toEqual([key]);
    // The result arrives before the job's cleanup ends: wait for that.
    await until(() => worker.running.size === 0);
    // The job's files are gone, the set stays, and what the stage wrote into its copy never reached the set.
    expect(readdirSync(path.join(env.workDir, "helper-jobs"))).toEqual([]);
    expect(readFileSync(path.join(env.workDir, "helper-deps", key, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1;");
    const second = run();
    logs.length = 0;
    await worker.poll();
    expect((await second).state).toBe("success");
    expect(logs.join("")).not.toContain("downloading them once");
    // The second stage started from the clean set.
    expect(seen[5]).toBe("module.exports = 1;");
  });

  it("shards with the same workspace share one download of it; each works in its own copy; the last one deletes it", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-e2e-"));
    const tree = path.join(root, "tree");
    mkdirSync(tree);
    writeFileSync(path.join(tree, "a.txt"), "clean");
    writeFileSync(`${tree}.changed-files`, "a.txt\n");
    const bundle = await packTree(tree, path.join(root, "tree.tar.gz"), false);
    const pool = new HelperPool(Date.now, 0);
    const identity = { server: "https://reviewbot:8481", fingerprint: "x", certPem: "x", id: "h1", token: "t" };
    const env = { ...loadEnv({}), workDir: path.join(root, "helper-work"), dataDir: path.join(root, "helper-data"), dropPrivileges: false };
    const downloads: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const seen: string[] = [];
    const worker = new HelperWorker({
      env,
      identity: () => identity,
      idle: () => false,
      capacity: () => 3,
      databases: null,
      post: async (_id, route, body) => {
        if (route.endsWith("/work")) return { status: 200, body: await pool.work("h1", body as never) };
        try {
          return { status: 200, body: pool.events("h1", route.split("/")[4], body as never) };
        } catch {
          return { status: 410, body: { cancel: true } };
        }
      },
      get: async (_id, route) => {
        const [, , , , id, kind] = route.split("/");
        if (kind === "bundle") downloads.push(id);
        return createReadStream(await pool.file("h1", id, kind as "bundle")) as never;
      },
      runStage: async (ctx) => {
        seen.push(readFileSync(path.join(ctx.tree, "a.txt"), "utf8"));
        // Pull request code changing its copy: the others (and the shared one) never see it.
        writeFileSync(path.join(ctx.tree, "a.txt"), "planted");
        await gate;
        return { state: "success", description: "ok" };
      },
    });
    const job = () => pool.submit("h1", { ...assignment, bundle: { size: bundle.size, sha256: bundle.sha256, compression: bundle.compression }, deps: null }, { bundle: async () => bundle.file, changedFiles: `${tree}.changed-files` } as never, noop, new AbortController().signal);
    // Two shards in one answer, a third in the next poll while they still run.
    const results = [job(), job()];
    await worker.poll();
    await until(() => seen.length === 2);
    results.push(job());
    await worker.poll();
    await until(() => seen.length === 3);
    expect(downloads).toHaveLength(1);
    expect(seen).toEqual(["clean", "clean", "clean"]);
    open();
    for (const r of results) expect((await r).state).toBe("success");
    await until(() => worker.running.size === 0);
    // Right away the same workspace again: a fresh download into a folder of its own, never one being deleted.
    open = () => undefined;
    const later = job();
    await worker.poll();
    expect((await later).state).toBe("success");
    expect(downloads).toHaveLength(2);
    expect(seen[3]).toBe("clean");
    await until(() => worker.running.size === 0);
    await until(() => readdirSync(path.join(env.workDir, "helper-workspaces")).length === 0);
  });

  it("a folder name with a newline (pull request code names it) never packs anything outside the workspace", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-e2e-"));
    const tree = path.join(root, "tree");
    // A real name with a newline in it (path.join would fold the ".." of a crafted one).
    mkdirSync(`${tree}/a\nb/node_modules`, { recursive: true });
    const { packDeps } = await import("../src/helpers/bundle.js");
    await expect(packDeps(tree, path.join(root, "deps.tar.gz"))).rejects.toThrow(/refusing to pack/);
  });

  it("a node_modules that is a link goes in the set too (the bundle leaves every node_modules out)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-e2e-"));
    const tree = path.join(root, "tree");
    mkdirSync(path.join(tree, "shared", "pkgs"), { recursive: true });
    mkdirSync(path.join(tree, "app"));
    symlinkSync("../shared/pkgs", path.join(tree, "app", "node_modules"));
    const { nodeModulesDirs } = await import("../src/helpers/bundle.js");
    expect(await nodeModulesDirs(tree)).toEqual(["./app/node_modules"]);
  });

  it("makes the stage's own databases with createDatabases as the repository says, and drops them after", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-e2e-"));
    const tree = path.join(root, "tree");
    mkdirSync(tree);
    writeFileSync(path.join(tree, "a.txt"), "a");
    writeFileSync(`${tree}.changed-files`, "a.txt\n");
    const bundle = await packTree(tree, path.join(root, "tree.tar.gz"), false);
    const pool = new HelperPool(Date.now, 0);
    const made: [string, boolean | undefined][] = [];
    const dropped: string[] = [];
    const env: Record<string, string | undefined> = {};
    const worker = new HelperWorker({
      env: { ...loadEnv({}), workDir: path.join(root, "w"), dataDir: path.join(root, "d"), dropPrivileges: false },
      identity: () => ({ server: "https://r:1", fingerprint: "x", certPem: "x", id: "h1", token: "t" }),
      idle: () => false,
      capacity: () => 1,
      databases: {
        create: async (_kind, name, _signal, _progress, options) => void made.push([name, options?.createDatabases]),
        drop: async (_kind, name) => void dropped.push(name),
        url: (_kind, name) => `postgresql://${name}@db/${name}`,
      },
      post: async (_i, route, body) => (route.endsWith("/work") ? { status: 200, body: await pool.work("h1", body as never) } : { status: 200, body: pool.events("h1", route.split("/")[4], body as never) }),
      get: async (_i, route) => createReadStream(await pool.file("h1", route.split("/")[4], route.split("/")[5] as "bundle")) as never,
      runStage: async (ctx) => {
        Object.assign(env, { main: ctx.databaseEnv?.DATABASE_URL, control: ctx.databaseEnv?.CONTROL_DATABASE_URL });
        return { state: "success", description: "ok" };
      },
    });
    const databases = [
      { id: "main", kind: "postgresql" as const, env: ["DATABASE_URL"], createDatabases: true },
      { id: "control", kind: "postgresql" as const, env: ["CONTROL_DATABASE_URL"] },
    ];
    const done = pool.submit("h1", { ...assignment, databases, bundle: { size: bundle.size, sha256: bundle.sha256, compression: bundle.compression } }, { bundle: async () => bundle.file, deps: async () => "", changedFiles: `${tree}.changed-files` }, noop, new AbortController().signal);
    await worker.poll();
    expect((await done).state).toBe("success");
    await until(() => worker.running.size === 0);
    expect(made.map(([, create]) => create)).toEqual([true, undefined]);
    // The stage found each database in its variables, as here.
    expect(env).toEqual({ main: `postgresql://${made[0][0]}@db/${made[0][0]}`, control: `postgresql://${made[1][0]}@db/${made[1][0]}` });
    expect([...dropped].sort()).toEqual(made.map(([name]) => name).sort());
  });

  it("a workspace that does not match its checksum is not run: error, so ReviewBot runs it", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-e2e-"));
    const tree = path.join(root, "tree");
    mkdirSync(tree);
    writeFileSync(path.join(tree, "a.txt"), "a");
    const bundle = await packTree(tree, path.join(root, "tree.tar.gz"), false);
    const pool = new HelperPool(Date.now, 0);
    let ran = false;
    const worker = new HelperWorker({
      env: { ...loadEnv({}), workDir: path.join(root, "w"), dropPrivileges: false },
      identity: () => ({ server: "https://r:1", fingerprint: "x", certPem: "x", id: "h1", token: "t" }),
      idle: () => false,
      capacity: () => 1,
      databases: null,
      post: async (_i, route, body) => (route.endsWith("/work") ? { status: 200, body: await pool.work("h1", body as never) } : { status: 200, body: pool.events("h1", route.split("/")[4], body as never) }),
      get: async (_i, route) => createReadStream(await pool.file("h1", route.split("/")[4], route.split("/")[5] as "bundle")) as never,
      runStage: async () => {
        ran = true;
        return { state: "success", description: "ok" };
      },
    });
    const done = pool.submit("h1", { ...assignment, bundle: { size: bundle.size, sha256: "0".repeat(64), compression: bundle.compression } }, { bundle: async () => bundle.file, deps: async () => "", changedFiles: path.join(root, "none") }, noop, new AbortController().signal);
    await worker.poll();
    expect(await done).toMatchObject({ state: "error", lost: true });
    expect(ran).toBe(false);
  });
});

describe("what goes to a helper", () => {
  it("at start, what packing for helpers left behind (a crash before a run's cleanup) is deleted", () => {
    const work = mkdtempSync(path.join(os.tmpdir(), "rb-bundles-"));
    mkdirSync(path.join(work, "helper-bundles", "run-1"), { recursive: true });
    writeFileSync(path.join(work, "helper-bundles", "run-1", "deps-x.tar.zst"), "x");
    clearHelperBundles(work);
    expect(existsSync(path.join(work, "helper-bundles"))).toBe(false);
    clearHelperBundles(work);
  });

  it("a stage packed for a helper shows as on its way there, with what is packed, until the job goes out", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rb-coming-"));
    const tree = path.join(root, "tree");
    mkdirSync(path.join(tree, "node_modules/x"), { recursive: true });
    writeFileSync(path.join(tree, "package-lock.json"), "{}");
    writeFileSync(path.join(tree, "node_modules/x/index.js"), "x");
    writeFileSync(path.join(tree, "index.js"), "1");
    const store = new HelperStore(null);
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: { system: "", arch: "", cpus: 4, memoryMb: 8192 } }, "127.0.0.1");
    store.heartbeat(id, { state: "ready", version: "v1", info: { system: "", arch: "", cpus: 4, memoryMb: 8192 }, update: "" }, "127.0.0.1");
    let atSubmit: unknown = null;
    let remote!: HelperRemote;
    const pool = {
      hasDeps: () => false,
      load: () => 0,
      polling: () => true,
      full: () => false,
      submit: async (): Promise<RemoteOutcome> => {
        atSubmit = remote.coming(id);
        return { state: "success", description: "ok" } as RemoteOutcome;
      },
    } as unknown as HelperPool;
    remote = new HelperRemote(store, pool, { version: "v1", workDir: path.join(root, "work"), enabled: () => true });
    const repo = repoSchema.parse({ repo: "acme/app" });
    const run = remote.run(id, {
      runId: "r1",
      generation: 0,
      job: { repo: "acme/app", number: 7, sha: "a", baseSha: "b", mergeSha: "c" },
      repo,
      stage: { id: "e2e-1", name: "Playwright 1/3", steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] } as unknown as RemoteStageInput["stage"],
      tree,
      signal: new AbortController().signal,
      handlers: {} as RemoteStageInput["handlers"],
    });
    expect(remote.coming(id)).toEqual([{ repo: "acme/app", number: 7, stage: "Playwright 1/3", packing: "workspace", ms: expect.any(Number) }]);
    expect(remote.coming("another")).toEqual([]);
    await until(() => remote.coming(id)[0]?.packing !== "workspace");
    expect(remote.coming(id).map((c) => c.packing)).toEqual(["node_modules"]);
    expect((await run).state).toBe("success");
    expect(atSubmit).toEqual([]);
    expect(remote.coming(id)).toEqual([]);
  });

  it("a stage whose files could not be packed is no longer on its way", async () => {
    const store = new HelperStore(null);
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: { system: "", arch: "", cpus: 4, memoryMb: 8192 } }, "127.0.0.1");
    store.heartbeat(id, { state: "ready", version: "v1", info: { system: "", arch: "", cpus: 4, memoryMb: 8192 }, update: "" }, "127.0.0.1");
    const root = mkdtempSync(path.join(os.tmpdir(), "rb-coming-"));
    const remote = new HelperRemote(store, { hasDeps: () => false, load: () => 0 } as unknown as HelperPool, { version: "v1", workDir: path.join(root, "work"), enabled: () => true });
    const outcome = await remote.run(id, {
      runId: "r2",
      generation: 0,
      job: { repo: "acme/app", number: 8, sha: "a", baseSha: "b", mergeSha: "c" },
      repo: repoSchema.parse({ repo: "acme/app" }),
      stage: { id: "e2e-1", name: "Playwright 1/3", steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] } as unknown as RemoteStageInput["stage"],
      tree: path.join(root, "missing"),
      signal: new AbortController().signal,
      handlers: {} as RemoteStageInput["handlers"],
    });
    expect(outcome.state).toBe("error");
    expect(remote.coming(id)).toEqual([]);
  });

  it("a reserved stage is on its way at once and takes the helper's room until its job goes out", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rb-coming-"));
    const tree = path.join(root, "tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(path.join(tree, "index.js"), "1");
    const store = new HelperStore(null);
    // 4 CPUs and 8 GB: room for two stages.
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: { system: "", arch: "", cpus: 4, memoryMb: 8192 } }, "127.0.0.1");
    store.heartbeat(id, { state: "ready", version: "v1", info: { system: "", arch: "", cpus: 4, memoryMb: 8192 }, update: "" }, "127.0.0.1");
    let submitted = 0;
    const pool = { hasDeps: () => false, load: () => 0, polling: () => true, full: () => false, submit: async () => (submitted++, { state: "success", description: "ok" }) } as unknown as HelperPool;
    const remote = new HelperRemote(store, pool, { version: "v1", workDir: path.join(root, "work"), enabled: () => true });
    const a = remote.reserve(id, { repo: "acme/app", number: 7, stage: "Playwright 1/3" });
    const b = remote.reserve(id, { repo: "acme/app", number: 7, stage: "Playwright 2/3" });
    // Shown on the helper from the choice on, before anything is packed.
    expect(remote.coming(id).map((c) => [c.stage, c.packing])).toEqual([["Playwright 1/3", "workspace"], ["Playwright 2/3", "workspace"]]);
    const input = (stage: string, reservation?: ReturnType<HelperRemote["reserve"]>): RemoteStageInput => ({
      runId: "r3",
      generation: 0,
      job: { repo: "acme/app", number: 7, sha: "a", baseSha: "b", mergeSha: "c" },
      repo: repoSchema.parse({ repo: "acme/app" }),
      stage: { id: stage, name: stage, steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] } as unknown as RemoteStageInput["stage"],
      tree,
      signal: new AbortController().signal,
      handlers: {} as RemoteStageInput["handlers"],
      reservation,
    });
    // Two reserved, room for two: a third stage finds none and runs here.
    const third = await remote.run(id, input("Playwright 3/3"));
    expect(third).toMatchObject({ state: "error", lost: true, description: "the helper had no room left for it" });
    expect(submitted).toBe(0);
    // A reserved stage uses its own reservation (not a second one) and gives it back as its job goes out.
    expect((await remote.run(id, input("Playwright 1/3", a))).state).toBe("success");
    expect(submitted).toBe(1);
    expect(remote.coming(id).map((c) => c.stage)).toEqual(["Playwright 2/3"]);
    // Given back without going: nothing left on its way; a second release does nothing.
    b.release();
    b.release();
    a.release();
    expect(remote.coming(id)).toEqual([]);
  });

  it("a shard's report written the Windows way goes with \"/\"; one a helper would refuse runs here, and a cancel while packing ends it at once", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rb-report-"));
    const tree = path.join(root, "tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(path.join(tree, "index.js"), "1");
    const store = new HelperStore(null);
    const info = { system: "", arch: "", cpus: 4, memoryMb: 8192 };
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info }, "127.0.0.1");
    store.heartbeat(id, { state: "ready", version: "v1", info, update: "" }, "127.0.0.1");
    const sent: { report?: string }[] = [];
    const pool = { hasDeps: () => false, load: () => 0, polling: () => true, full: () => false, submit: async (_h: string, a: { report?: string }) => (sent.push(a), { state: "success", description: "ok" }) } as unknown as HelperPool;
    const remote = new HelperRemote(store, pool, { version: "v1", workDir: path.join(root, "work"), enabled: () => true });
    const input = (report: string, signal = new AbortController().signal): RemoteStageInput => ({
      runId: `r-${report.length}-${signal.aborted}`,
      generation: 0,
      job: { repo: "acme/app", number: 7, sha: "a", baseSha: "b", mergeSha: "c" },
      repo: repoSchema.parse({ repo: "acme/app" }),
      stage: { id: "unit-1", name: "unit 1/2", steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] } as unknown as RemoteStageInput["stage"],
      tree,
      signal,
      handlers: {} as RemoteStageInput["handlers"],
      shard: { files: [{ path: "shard-1.txt", content: "a.test.ts\n" }], report: report },
    });
    expect((await remote.run(id, input("reports\\junit-1.xml"))).state).toBe("success");
    expect(sent.at(-1)?.report).toBe("reports/junit-1.xml");
    expect(await remote.run(id, input("reports/junit\u0001.xml"))).toMatchObject({ state: "error", lost: true });
    expect(sent).toHaveLength(1);
    const stop = new AbortController();
    stop.abort("cancelled");
    expect(await remote.run(id, input("reports/junit-2.xml", stop.signal))).toMatchObject({ state: "cancelled" });
    expect(sent).toHaveLength(1);
  });

  it("helperSkip paths stay here (counted from the workspace's top); the rest of their folder goes", async () => {
    const { execFileSync } = await import("node:child_process");
    const root = mkdtempSync(path.join(os.tmpdir(), "rb-skip-"));
    const tree = path.join(root, "tree");
    for (const dir of [".next/cache/webpack", ".next/server", "app/.next/cache", "node_modules/x", ".git"]) mkdirSync(path.join(tree, dir), { recursive: true });
    writeFileSync(path.join(tree, ".next/cache/webpack/big.pack"), "cache");
    writeFileSync(path.join(tree, ".next/BUILD_ID"), "b1");
    writeFileSync(path.join(tree, ".next/server/page.js"), "page");
    writeFileSync(path.join(tree, "app/.next/cache/kept.txt"), "deeper");
    writeFileSync(path.join(tree, "node_modules/x/index.js"), "x");
    writeFileSync(path.join(tree, ".git/HEAD"), "ref");
    const bundle = await packTree(tree, path.join(root, "tree.tar.gz"), true, [".next/cache"], undefined, "gzip");
    // Read from stdin: a Windows path (C:...) would be taken for a remote host by GNU tar.
    const names = execFileSync("tar", ["-tzf", "-"], { input: readFileSync(bundle.file), encoding: "utf8" }).split("\n").filter(Boolean);
    expect(names).toContain("./.next/BUILD_ID");
    expect(names).toContain("./.next/server/page.js");
    expect(names).toContain("./app/.next/cache/kept.txt");
    expect(names.some((n) => n.startsWith("./.next/cache"))).toBe(false);
    expect(names.some((n) => n.includes("node_modules") || n.startsWith("./.git"))).toBe(false);
  });

  it("helperSkip takes only relative paths inside the workspace", () => {
    const ok = (helperSkip: string[]) => repoSchema.safeParse({ repo: "acme/app", helperSkip }).success;
    expect(ok([".next/cache", "node_modules/.cache", "coverage"])).toBe(true);
    for (const bad of ["../etc", "/etc", "a/../../b", "a b", "a/*", ".."]) expect(ok([bad])).toBe(false);
    expect(repoSchema.parse({ repo: "acme/app" }).helperSkip).toEqual([]);
  });
});

describe("how the files travel to a helper", () => {
  const zstdHere = packCompression() === "zstd";
  // The helper unpacks with GNU tar in Linux: a Windows path is no folder to it.
  const unpacks = process.platform !== "win32";

  it("a job says how its bundle and node_modules are compressed; one from an older ReviewBot means gzip, an unknown one is refused", () => {
    const base = { ...assignment, id: "0123456789abcdef" };
    const { compression: _c, ...oldBundle } = base.bundle;
    const old = assignmentSchema.parse({ ...base, bundle: oldBundle, deps: { key: "b".repeat(64) } });
    expect(old.bundle.compression).toBe("gzip");
    expect(old.deps?.compression).toBe("gzip");
    const zstd = assignmentSchema.parse({ ...base, bundle: { ...base.bundle, compression: "zstd" }, deps: { key: "b".repeat(64), compression: "zstd" } });
    expect(zstd.bundle.compression).toBe("zstd");
    expect(zstd.deps?.compression).toBe("zstd");
    expect(assignmentSchema.safeParse({ ...base, bundle: { ...base.bundle, compression: "brotli" } }).success).toBe(false);
  });

  it("packs with zstd exactly when this machine has it", async () => {
    const { spawnSync } = await import("node:child_process");
    expect(packCompression()).toBe(spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0 ? "zstd" : "gzip");
  });

  const roundTrip = (compression: Compression) => async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), `rb-pack-${compression}-`));
    const tree = path.join(root, "tree");
    mkdirSync(path.join(tree, "src/deep"), { recursive: true });
    writeFileSync(path.join(tree, "src/deep/a.txt"), "x".repeat(100_000));
    writeFileSync(path.join(tree, "b.txt"), "b");
    const packed = await packTar(["."], tree, path.join(root, `out.tar.${compression}`), undefined, compression);
    expect(packed.compression).toBe(compression);
    const bytes = readFileSync(packed.file);
    expect(packed.size).toBe(bytes.length);
    // Compressed as it says: the magic number of zstd or gzip, and smaller than what it holds.
    expect(bytes.subarray(0, compression === "zstd" ? 4 : 2).toString("hex")).toBe(compression === "zstd" ? "28b52ffd" : "1f8b");
    expect(bytes.length).toBeLessThan(50_000);
    const out = path.join(root, "out");
    await untar(createReadStream(packed.file), out, compression, packed.sha256);
    expect(readFileSync(path.join(out, "src/deep/a.txt"), "utf8")).toBe("x".repeat(100_000));
    expect(readFileSync(path.join(out, "b.txt"), "utf8")).toBe("b");
    // The helper checks the checksum of what it downloaded.
    await expect(untar(createReadStream(packed.file), path.join(root, "again"), compression, "0".repeat(64))).rejects.toThrow(/checksum/);
  };

  it.skipIf(!unpacks)("gzip: packed here, unpacked on the helper as it was", roundTrip("gzip"));
  it.skipIf(!unpacks || !zstdHere)("zstd: packed here, unpacked on the helper as it was", roundTrip("zstd"));

  it.skipIf(!unpacks || !zstdHere)("a helper told the wrong compression fails to unpack (the stage then runs here) instead of unpacking garbage", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rb-pack-wrong-"));
    const tree = path.join(root, "tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(path.join(tree, "a.txt"), "a");
    const packed = await packTar(["."], tree, path.join(root, "out.tar.zst"), undefined, "zstd");
    await expect(untar(createReadStream(packed.file), path.join(root, "out"), "gzip")).rejects.toThrow(/unpacking failed/);
  });
});
