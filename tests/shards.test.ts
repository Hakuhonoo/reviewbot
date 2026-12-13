import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoSchema, settingsSchema, type CommandStage, type RepoConfig } from "../src/config/schema.js";
import { executeJob, portPool, type ExecutorDeps } from "../src/core/executor.js";
import { ReviewSlots } from "../src/core/review-slots.js";
import type { RunResult } from "../src/core/run.js";
import { RunStore } from "../src/core/runs.js";
import { fitAlpha, MIN_ALPHA_POINTS, ShardStats } from "../src/core/shard-stats.js";
import { assignFiles, coreSlowdown, CROSS_SWAPS, crossFiles, MAX_TEST_PATH, missingFromReport, parseJUnit, parseTestList, planGroup, planShares, readShardReport, reportTimes, shardCpus, writeInside } from "../src/core/shards.js";
import { LocalEnds } from "../src/core/stage-slots.js";
import { stageKey, StageStats } from "../src/core/stage-stats.js";
import { loadEnv } from "../src/env.js";
import type { RemoteOutcome } from "../src/helpers/pool.js";
import { assignmentSchema, jobEventsSchema, MAX_JOBS_PER_ANSWER, MAX_SHARD_LIST_CHARS, workResponseSchema } from "../src/helpers/protocol.js";
import { MAX_ANSWER_BYTES } from "../src/helpers/agent.js";
import { commandEnv, slotPort } from "../src/stages/command.js";
import type { RemoteCandidate, RemoteRunner, RemoteStageInput } from "../src/helpers/remote.js";
import type { StageContext, StageOutcome } from "../src/stages/types.js";

const MIN = 60_000;
const here = { kind: "here" as const };

describe("planning the shards", () => {
  it("equal places get equal parts that end together", () => {
    const plan = planShares(9 * MIN, [0, 1, 2].map(() => ({ place: here, factor: 1, overheadMs: 30_000 })), 3);
    expect(plan.shards).toHaveLength(3);
    for (const s of plan.shards) expect(s.share).toBeCloseTo(1 / 3, 5);
    expect(plan.finishMs).toBe(3 * MIN + 30_000);
  });

  it("a slower helper with sending gets a smaller part, so it ends with the shards here", () => {
    const helper = { kind: "helper" as const, id: "h1", name: "TANYPC" };
    const plan = planShares(13 * MIN, [{ place: here, factor: 1, overheadMs: 50_000 }, { place: helper, factor: 1.8, overheadMs: 40_000 + 85_000 }, { place: helper, factor: 1.8, overheadMs: 40_000 + 85_000 }], 3);
    const [h, a, b] = plan.shards;
    expect(h.place.place.kind).toBe("here");
    expect(h.share).toBeGreaterThan(a.share);
    expect(a.share).toBeCloseTo(b.share, 5);
    // Everyone ends at the planned time: overhead + part × total × factor.
    for (const s of plan.shards) expect(Math.abs(s.plannedMs - plan.finishMs)).toBeLessThan(1000);
    expect(plan.shards.reduce((x, s) => x + s.share, 0)).toBeCloseTo(1, 6);
  });

  it("a place whose overhead costs more than it saves gets no shard; never more than maxShards", () => {
    const far = { place: { kind: "helper" as const, id: "far", name: "far" }, factor: 1, overheadMs: 20 * MIN };
    const plan = planShares(2 * MIN, [{ place: here, factor: 1, overheadMs: 10_000 }, far], 4);
    expect(plan.shards.map((s) => s.place.place.kind)).toEqual(["here"]);
    const many = planShares(60 * MIN, Array.from({ length: 10 }, () => ({ place: here, factor: 1, overheadMs: 1000 })), 4);
    expect(many.shards).toHaveLength(4);
    // A tiny stage stays one shard: the setup of a second would not pay.
    expect(planShares(20_000, [0, 1, 2].map(() => ({ place: here, factor: 1, overheadMs: 60_000 })), 3).shards).toHaveLength(1);
  });

  it("shards slow each other down only once the cores of their place run short: the plan counts it, and they still end together", () => {
    // 6 cores here, a shard wants 3: two fit, the third and fourth make every one slower.
    const rooms = [0, 1, 2, 3].map(() => ({ place: here, factor: 1, overheadMs: 30_000, cores: 6, wants: 3, busy: 0, alpha: 1 }));
    expect(coreSlowdown(6, 6)).toBe(1);
    expect(coreSlowdown(9, 6)).toBe(1.5);
    expect(coreSlowdown(12, 6, 1.5)).toBeCloseTo(2 ** 1.5, 9);
    const plan = planShares(16 * MIN, rooms, 4);
    const n = plan.shards.length;
    const slow = Math.max(1, (n * 3) / 6);
    expect(plan.finishMs).toBe(Math.round(30_000 + (16 * MIN * slow) / n));
    for (const s of plan.shards) expect(s.place.factor).toBeCloseTo(slow, 6);
    for (const s of plan.shards) expect(Math.abs(s.plannedMs - plan.finishMs)).toBeLessThan(1000);
    // Past two shards the end does not come sooner: two shards, both at full speed.
    expect(n).toBe(2);
    expect(plan.layouts[0]).toMatchObject({ counts: { here: 2 }, chosen: true, slowdown: { here: 1 } });
    // Without the cores the same rooms promise far less than they can keep.
    expect(planShares(16 * MIN, rooms.map(({ cores: _c, ...p }) => p), 4).finishMs).toBe(4 * MIN + 30_000);
    // Stages already keeping cores busy here count too.
    const busy = planShares(16 * MIN, rooms.map((p) => ({ ...p, busy: 6 })), 4);
    expect(busy.finishMs).toBeGreaterThan(plan.finishMs);
    // A helper's cores are its own: the shards here do not slow it.
    const helper = { kind: "helper" as const, id: "h1", name: "TANYPC" };
    const mixed = planShares(16 * MIN, [{ place: here, factor: 1, overheadMs: 30_000, cores: 4, wants: 4 }, { place: helper, factor: 1, overheadMs: 30_000, cores: 4, wants: 4 }], 2);
    for (const s of mixed.shards) expect(s.place.factor).toBe(1);
  });

  it("tries every count of shards per computer: 2 here and 2 on the helper beat 3 and 1 when the cores here run short", () => {
    // The case of a real run: 6 cores here, 3 wanted already, 3 per shard; a helper with 8 cores, 4 per shard, 165 s of sending.
    const helper = { kind: "helper" as const, id: "h1", name: "TANYPC" };
    const hereRoom = { place: here, factor: 1, overheadMs: 58_000, cores: 6, wants: 3, busy: 3, alpha: 1.15 };
    const helperRoom = { place: helper, factor: 0.97, overheadMs: 165_000 + 23_000, sendMs: 165_000, cores: 8, wants: 4, busy: 0, alpha: 1.05 };
    const plan = planShares(20 * MIN, [hereRoom, hereRoom, hereRoom, hereRoom, helperRoom, helperRoom, helperRoom], 8);
    expect(plan.layouts[0].counts).toEqual({ here: 2, "helper:h1": 2 });
    expect(plan.shards.map((s) => s.place.place.kind).sort()).toEqual(["helper", "helper", "here", "here"]);
    // A third shard here would end a little sooner, but it ties up a room for its setup and slows the others.
    expect(plan.layouts.find((l) => l.counts.here === 3 && l.counts["helper:h1"] === 2)).toMatchObject({ slowdown: { here: expect.any(Number) } });
    // Here alone, the 4 shards crowd its 6 cores: far later.
    expect(planShares(20 * MIN, [hereRoom, hereRoom, hereRoom, hereRoom], 8).finishMs).toBeGreaterThan(plan.finishMs + MIN);
    expect(plan.layouts.filter((l) => l.chosen)).toHaveLength(1);
    expect(shardCpus(6, 2)).toBe(3);
    expect(shardCpus(4, 8)).toBe(1);
  });

  it("the shards on one helper share its sending: a second room there does not pay for it again", () => {
    const helper = { kind: "helper" as const, id: "h1", name: "TANYPC" };
    const room = { place: helper, factor: 1, overheadMs: 600_000 + 10_000 };
    const places = [{ place: here, factor: 1, overheadMs: 10_000 }, room, room];
    // Each room paying the whole sending: no helper at all.
    expect(planShares(20 * MIN, places, 3).shards).toHaveLength(1);
    // One sending for both rooms: the helper takes two shards.
    const shared = planShares(20 * MIN, places.map((p) => (p.place.kind === "helper" ? { ...p, sendMs: 600_000 } : p)), 3);
    expect(shared.shards.map((s) => s.place.place.kind)).toEqual(["here", "helper", "helper"]);
  });

  it("deals the longest files first by the parts; a new file counts as the median", () => {
    const files = [
      { path: "a.spec.ts", ms: 60_000 },
      { path: "b.spec.ts", ms: 30_000 },
      { path: "c.spec.ts", ms: 30_000 },
      { path: "d.spec.ts", ms: null },
      { path: "e.spec.ts", ms: 10_000 },
    ];
    const dealt = assignFiles(files, [0.5, 0.5]);
    expect(dealt.flatMap((d) => d.files).sort()).toEqual(["a.spec.ts", "b.spec.ts", "c.spec.ts", "d.spec.ts", "e.spec.ts"]);
    expect(dealt[0].files).toContain("a.spec.ts");
    expect(Math.abs(dealt[0].ms - dealt[1].ms)).toBeLessThanOrEqual(30_000);
    // Without any time, all count alike; every share gets its entry, an empty one too.
    expect(assignFiles([{ path: "x", ms: null }], [0.5, 0.5]).map((d) => d.files)).toEqual([["x"], []]);
  });
});

describe("planning a group's split stages together", () => {
  const rooms = (n: number, overheadMs: number, extra: object = {}) => Array.from({ length: n }, () => ({ place: here, factor: 1, overheadMs, ...extra }));

  it("deals the places between the stages so the group ends soonest: the long stage gets more, the short one fewer", () => {
    // The case of a real run: 4 rooms here; Vitest 6m 12s of tests and 41 s of setup, at most 3 shards; Playwright 14m 46s and 51 s, at most 4.
    const g = planGroup([
      { id: "vitest", totalMs: 372_000, places: rooms(4, 41_000), maxShards: 3 },
      { id: "e2e", totalMs: 886_000, places: rooms(4, 51_000), maxShards: 4 },
    ]);
    expect(g.plans.vitest.shards).toHaveLength(1);
    expect(g.plans.e2e.shards).toHaveLength(3);
    expect(g.finishMs).toBe(413_000);
    expect(g.layouts[0]).toMatchObject({ chosen: true, counts: { vitest: { here: 1 }, e2e: { here: 3 } }, finishMs: 413_000, ends: { vitest: 413_000, e2e: 346_333 } });
    expect(g.layouts.filter((l) => l.chosen)).toHaveLength(1);
    // The shards of each stage end together, and parts add up to the whole.
    for (const p of Object.values(g.plans)) {
      for (const s of p.shards) expect(Math.abs(s.plannedMs - p.finishMs)).toBeLessThan(1000);
      expect(p.shards.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1, 6);
    }
    // No layout uses more rooms than there are.
    for (const l of g.layouts) expect(l.counts.vitest.here + l.counts.e2e.here).toBeLessThanOrEqual(4);
    // First come, first served (Vitest's 3 shards leave Playwright one room) ends far later.
    expect(planShares(886_000, rooms(1, 51_000), 4).finishMs).toBeGreaterThan(2 * g.finishMs);
    // Each stage's own layouts are the group's as it would have its shards in them, the chosen one first.
    expect(g.plans.e2e.layouts[0]).toMatchObject({ chosen: true, counts: { here: 3 } });
  });

  it("one stage's shards slow the other's at the same computer: the plan counts the cores of both", () => {
    // 6 cores here; a Vitest shard wants 3, a Playwright shard 3.
    const cores = { cores: 6, wants: 3, busy: 0, alpha: 1 };
    const g = planGroup([
      { id: "vitest", totalMs: 6 * MIN, places: rooms(4, 30_000, cores), maxShards: 3 },
      { id: "e2e", totalMs: 6 * MIN, places: rooms(4, 30_000, cores), maxShards: 3 },
    ]);
    const blind = planGroup([
      { id: "vitest", totalMs: 6 * MIN, places: rooms(4, 30_000), maxShards: 3 },
      { id: "e2e", totalMs: 6 * MIN, places: rooms(4, 30_000), maxShards: 3 },
    ]);
    // Two stages of two shards each want 12 of the 6 cores: every one of them runs twice as long.
    expect(blind.finishMs).toBe(3 * MIN + 30_000);
    expect(g.finishMs).toBeGreaterThan(blind.finishMs);
    const chosen = g.layouts[0];
    const shards = chosen.counts.vitest.here + chosen.counts.e2e.here;
    expect(g.plans.vitest.layouts[0].slowdown.here).toBe(Math.max(1, (shards * 3) / 6));
  });

  it("a stage that leaves a tiny shard out does not slow the others with its cores: each layout is weighed as it really is", () => {
    // 3 rooms here of 4 cores; the third waits 9m 42s for a stage here to end. A shard of either stage wants 4 cores.
    const cores = { cores: 4, wants: 4, busy: 0, alpha: 1 };
    const places = [10_000, 10_000, 582_000].map((overheadMs) => ({ place: here, factor: 1, overheadMs, ...cores }));
    const g = planGroup([
      { id: "a", totalMs: 5 * MIN, places, maxShards: 1 },
      { id: "b", totalMs: 10 * MIN, places, maxShards: 2 },
    ]);
    // Every layout's ends follow from its own shards: a's one shard here, slowed by the shards of b that stay.
    for (const l of g.layouts) {
      const wanted = 4 * (l.counts.a.here + l.counts.b.here);
      expect(l.ends.a).toBe(Math.round(10_000 + 5 * MIN * Math.max(1, wanted / 4)));
    }
    // b's second shard, in the waiting room, would get under 3% of its tests: it is left out.
    expect(g.plans.b.shards).toHaveLength(1);
  });

  it("every stage gets a place even with fewer rooms than stages would like; the rooms of a computer are never taken twice", () => {
    const g = planGroup([
      { id: "a", totalMs: 10 * MIN, places: rooms(2, 10_000), maxShards: 4 },
      { id: "b", totalMs: 10 * MIN, places: rooms(2, 10_000), maxShards: 4 },
    ]);
    expect(g.plans.a.shards).toHaveLength(1);
    expect(g.plans.b.shards).toHaveLength(1);
    // Many helpers and stages: too many layouts to try them all, so it plans greedily, within the rooms.
    const helper = (id: string) => Array.from({ length: 4 }, () => ({ place: { kind: "helper" as const, id, name: id }, factor: 1.2, overheadMs: 40_000, sendMs: 20_000 }));
    const places = [...rooms(4, 30_000), ...helper("h1"), ...helper("h2"), ...helper("h3"), ...helper("h4")];
    const many = planGroup(["a", "b", "c"].map((id, k) => ({ id, totalMs: (k + 1) * 10 * MIN, places, maxShards: 8 })));
    const used = new Map<string, number>();
    for (const p of Object.values(many.plans)) {
      expect(p.shards.length).toBeGreaterThanOrEqual(1);
      for (const s of p.shards) {
        const key = s.place.place.kind === "here" ? "here" : `helper:${s.place.place.id}`;
        used.set(key, (used.get(key) ?? 0) + 1);
      }
    }
    for (const n of used.values()) expect(n).toBeLessThanOrEqual(4);
    // The longest stage gets the most shards.
    expect(many.plans.c.shards.length).toBeGreaterThan(many.plans.a.shards.length);
  });
});

describe("test lists and reports", () => {
  it("the list: one relative file per line; nothing outside the workspace, no duplicates", () => {
    expect(parseTestList("./e2e/a.spec.ts\r\ne2e/b.spec.ts\n\ne2e/a.spec.ts\n/etc/passwd\n../x.ts\nC:/y.ts\n")).toEqual(["e2e/a.spec.ts", "e2e/b.spec.ts"]);
    expect(() => parseTestList("\n\n")).toThrow(/no test file/);
  });

  it("JUnit of Playwright and Vitest: the time of each file; the files a shard has no result for", () => {
    const xml = `<?xml version="1.0"?><testsuites><testsuite name="auth/login.spec.ts" tests="2" time="12.5"><testcase name="a" time="6"/></testsuite>
<testsuite name='billing/pay &amp; go.spec.ts' time='3'></testsuite><testsuite name="auth/login.spec.ts" time="0.5"></testsuite></testsuites>`;
    const report = parseJUnit(xml);
    expect(report.get("auth/login.spec.ts")).toBe(13_000);
    expect(report.get("billing/pay & go.spec.ts")).toBe(3_000);
    // The list names files from the repository root, the runner from its test folder.
    expect(missingFromReport(["e2e/auth/login.spec.ts", "e2e/billing/pay & go.spec.ts", "e2e/other.spec.ts"], report)).toEqual(["e2e/other.spec.ts"]);
  });

  it("ReviewBot writes and reads shard files only through real folders of the workspace, never a link", () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-shard-"));
    const outside = mkdtempSync(path.join(os.tmpdir(), "reviewbot-outside-"));
    writeInside(tree, ".reviewbot/shards/e2e-1.txt", "a.spec.ts\n");
    expect(readFileSync(path.join(tree, ".reviewbot/shards/e2e-1.txt"), "utf8")).toBe("a.spec.ts\n");
    let links = true;
    try {
      symlinkSync(outside, path.join(tree, "evil"), "dir");
      writeFileSync(path.join(outside, "secret.xml"), '<testsuite name="x" time="1">');
      symlinkSync(path.join(outside, "secret.xml"), path.join(tree, "report.xml"));
    } catch {
      links = false; // Windows without the right to make links
    }
    if (links) {
      expect(() => writeInside(tree, "evil/x.txt", "pwned")).toThrow(/not a folder/);
      expect(existsSync(path.join(outside, "x.txt"))).toBe(false);
      expect(() => readShardReport(tree, "evil/secret.xml")).toThrow(/not a folder/);
      expect(() => readShardReport(tree, "report.xml")).toThrow();
    }
    expect(() => writeInside(tree, "../x.txt", "no")).toThrow(/inside the workspace/);
    expect(() => readShardReport(tree, "missing/r.xml")).toThrow();
    mkdirSync(path.join(tree, "test-results"));
    writeFileSync(path.join(tree, "test-results", "junit-1.xml"), '<testsuite name="a.spec.ts" time="2">');
    expect(readShardReport(tree, "test-results/junit-1.xml").get("a.spec.ts")).toBe(2_000);
  });

  it("the helper protocol: a shard's files and report stay inside the workspace; the times come back bounded", () => {
    const base = {
      id: "a".repeat(16),
      repo: "acme/app",
      number: 1,
      sha: "s",
      baseSha: "b",
      mergeSha: "m",
      stage: { id: "e2e--1", steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] },
      env: {},
      databases: [],
      bundle: { size: 1, sha256: "b".repeat(64) },
      deps: null,
    };
    expect(assignmentSchema.safeParse({ ...base, files: [{ path: ".reviewbot/shards/e2e-1.txt", content: "a\n" }], report: "test-results/junit-1.xml" }).success).toBe(true);
    for (const bad of ["../x", "/etc/x", "a/../../x", "a\\b"]) {
      expect(assignmentSchema.safeParse({ ...base, report: bad }).success).toBe(false);
      expect(assignmentSchema.safeParse({ ...base, files: [{ path: bad, content: "" }] }).success).toBe(false);
    }
    expect(jobEventsSchema.safeParse({ log: "", result: { state: "success", description: "ok", files: { "a.spec.ts": 1000 } } }).success).toBe(true);
    expect(jobEventsSchema.safeParse({ log: "", result: { state: "success", description: "ok", files: { "a.spec.ts": -1 } } }).success).toBe(false);
  });

  it("the configuration: a report path with {shard}, inside the workspace", () => {
    const stage = (split: unknown) => repoSchema.safeParse({ repo: "acme/app", stages: [{ id: "e2e", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }], split }] });
    expect(stage({ list: "ls e2e", report: "test-results/junit-{shard}.xml" }).success).toBe(true);
    expect(stage({ list: "ls e2e", report: "test-results/junit.xml" }).success).toBe(false);
    expect(stage({ list: "ls e2e", report: "../junit-{shard}.xml" }).success).toBe(false);
    expect(stage({ list: "ls e2e", report: "r-{shard}.xml", maxShards: 9 }).success).toBe(false);
  });
});

describe("what the shards learn", () => {
  it("file times in time here, the setup and sending of each place, a helper's factor from files it shares with here", () => {
    const s = new ShardStats();
    const key = stageKey("acme/app", "e2e");
    s.record(key, "here", { setupMs: 50_000, sendMs: null, fileMs: new Map([["a", 10_000], ["b", 20_000]]) });
    expect(s.fileTimes(key, ["a", "b", "c"])).toEqual([{ path: "a", ms: 10_000, measuredHere: true }, { path: "b", ms: 20_000, measuredHere: true }, { path: "c", ms: null, measuredHere: false }]);
    // The helper took twice as long for the same files: factor 2, and its files count halved.
    s.record(key, "helper:h1", { setupMs: 90_000, sendMs: 40_000, fileMs: new Map([["a", 20_000], ["b", 40_000], ["c", 8_000]]) });
    expect(s.place(key, "helper:h1")).toMatchObject({ setupMs: 90_000, sendMs: 40_000, factor: 2 });
    expect(s.fileTimes(key, ["c"])[0].ms).toBe(4_000);
    expect(s.place(key, "here")).toMatchObject({ setupMs: 50_000, factor: null });
    // The stage editor's summary: the files with a time, and each place, here first.
    expect(s.summary(key)).toMatchObject({ files: 3, totalMs: 34_000, medianMs: 10_000, places: [{ place: "here", setupMs: 50_000, measured: 1 }, { place: "helper:h1", factor: 2, sendMs: 40_000 }] });
    expect(s.summary(stageKey("acme/app", "other"))).toEqual({ files: 0, totalMs: 0, medianMs: null, places: [] });
  });
});

// The executor: a stage split into shards.

type Fake = RemoteRunner & { runs: RemoteStageInput[]; reserved: string[] };

function fakeRemote(candidates: () => RemoteCandidate[], run: (input: RemoteStageInput) => Promise<RemoteOutcome>): Fake {
  const fake: Fake = {
    runs: [],
    reserved: [],
    candidates,
    reserve: (_id, stage) => {
      fake.reserved.push(stage.stage);
      return { packing: () => undefined, release: () => undefined };
    },
    sizes: () => ({ bundle: 1e6, deps: 0 }),
    depsKey: () => null,
    run: (_id, input) => {
      fake.runs.push(input);
      return run(input);
    },
    learn: () => undefined,
    cleanup: () => undefined,
  };
  return fake;
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false, aborted: false });

function setup(opts: { list: string; shard: (ctx: StageContext) => Promise<StageOutcome>; remote?: RemoteRunner; maxParallelStages?: number; listRunner?: ExecutorDeps["listRunner"]; processes?: ExecutorDeps["processes"]; memorySampleMs?: number }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-split-"));
  const tree = path.join(dir, "tree");
  mkdirSync(tree);
  const runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
  const learned = new ShardStats();
  const deps: ExecutorDeps = {
    hereCores: () => 16,
    env: { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false },
    runs,
    redact: (t) => t,
    requeue: () => undefined,
    stageSlots: new ReviewSlots(() => null),
    stageStats: new StageStats(),
    shardStats: learned,
    localEnds: new LocalEnds(),
    placeRecheckMs: 10,
    remote: opts.remote,
    listRunner: opts.listRunner ?? (async () => ok(opts.list)),
    processes: opts.processes,
    memorySampleMs: opts.memorySampleMs,
    stageRunner: (ctx) => opts.shard(ctx),
    github: {
      setStatus: async () => undefined,
      testMerge: async () => ({ kind: "merge", mergeSha: "merge1", baseSha: "base1" }),
      prepare: async () => ({ tree }),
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
  const settings = settingsSchema.parse({ maxParallelStages: opts.maxParallelStages ?? 0 });
  return { deps, job, runs, tree, learned, settings };
}

const splitRepo = (patch: Partial<CommandStage> = {}): RepoConfig =>
  repoSchema.parse({
    repo: "acme/app",
    stages: [
      {
        id: "e2e",
        name: "Playwright",
        kind: "command",
        mode: "async",
        runOn: "anywhere",
        steps: [
          { name: "Seed", run: "npm run db:seed" },
          { name: "Tests", run: 'npx playwright test $(cat "$REVIEWBOT_SHARD_FILES")' },
        ],
        split: { maxShards: 3, list: "ls e2e", report: "test-results/junit-{shard}.xml" },
        ...patch,
      },
    ],
  });

/** A shard here that writes a JUnit report for its files (or for `only` of them). */
const writesReport = (tree: string, only?: (file: string) => boolean) => async (ctx: StageContext): Promise<StageOutcome> => {
  const step = (ctx.stage as CommandStage).steps[1];
  const files = readFileSync(path.join(tree, step.env.REVIEWBOT_SHARD_FILES), "utf8").trim().split("\n");
  const report = path.join(tree, step.env.REVIEWBOT_SHARD_REPORT);
  mkdirSync(path.dirname(report), { recursive: true });
  writeFileSync(report, files.filter((f) => !only || only(f)).map((f) => `<testsuite name="${f}" time="1.5"></testsuite>`).join("\n"));
  return { state: "success", description: "ok" };
};

describe("a stage split into shards", () => {
  it("lists its files, splits them over the room here, each shard with its own files, report and port; the stage passes when every shard proves its files", async () => {
    const t = setup({ list: "e2e/a.spec.ts\ne2e/b.spec.ts\ne2e/c.spec.ts\ne2e/d.spec.ts\n", shard: async (ctx) => writesReport(t.tree)(ctx) });
    const seen: Record<string, string>[] = [];
    const inner = t.deps.stageRunner!;
    t.deps.stageRunner = (ctx, stage) => {
      seen.push((stage as CommandStage).steps[1].env);
      return inner(ctx, stage);
    };
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    const stage = run.stages[0];
    expect(stage.state).toBe("success");
    // Nothing learned of the cores yet: a shard wants the default, alpha 1, and nothing else ran here.
    expect(stage.split).toMatchObject({ files: 4, newFiles: 4, places: [{ where: "here", rooms: 3, factor: 1, sendMs: null, measured: 0, wants: 2, alpha: 1, busy: 0 }] });
    expect(stage.split!.layouts![0]).toMatchObject({ chosen: true, counts: { here: 3 } });
    expect(stage.shards!.length).toBe(3);
    expect(stage.shards!.reduce((a, s) => a + s.files, 0)).toBe(4);
    expect(new Set(seen.map((e) => e.REVIEWBOT_SHARD))).toEqual(new Set(["1/3", "2/3", "3/3"]));
    expect(seen.map((e) => e.REVIEWBOT_SHARD_PORT).sort()).toEqual(["${REVIEWBOT_PORT_1}", "${REVIEWBOT_PORT_2}", "${REVIEWBOT_PORT_3}"]);
    expect(seen.map((e) => e.REVIEWBOT_SHARD_REPORT).sort()).toEqual(["test-results/junit-1.xml", "test-results/junit-2.xml", "test-results/junit-3.xml"]);
    // Each shard's share of the 16 cores here, shared by the 3 shards here.
    expect(seen.map((e) => e.REVIEWBOT_SHARD_CPUS)).toEqual(["5", "5", "5"]);
    expect(stage.shards!.map((s) => s.cpus)).toEqual([5, 5, 5]);
    // Learned: every file's time, and the setup here.
    const key = stageKey("acme/app", "e2e");
    // The stage's usual time is the whole stage's (its files plus a setup); each shard's run is apart.
    expect(t.deps.stageStats!.estimate(key)).toMatchObject({ durationMs: 4 * 1_500 + 30_000, measured: 1 });
    expect(t.deps.stageStats!.estimate(`${key}--shards`).measured).toBe(3);
    expect(t.learned.fileTimes(key, ["e2e/a.spec.ts"])[0].ms).toBe(1_500);
  });

  it("a shard whose report misses one of its files fails the stage: it never merges", async () => {
    const t = setup({ list: "a.spec.ts\nb.spec.ts\n", shard: async (ctx) => writesReport(t.tree, (f) => f !== "b.spec.ts")(ctx) });
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(run.stages[0].state).toBe("failure");
    expect(run.stages[0].description).toMatch(/no result for 1 of its files: b\.spec\.ts/);
  });

  it("a shard that fails, or no report at all, fails the stage; an empty list fails it", async () => {
    const failing = setup({ list: "a.spec.ts\n", shard: async () => ({ state: "failure", description: "Tests failed (exit 1)" }) });
    expect((await executeJob(failing.deps, splitRepo(), failing.settings, failing.job, new AbortController().signal)).stages[0].description).toMatch(/Shard 1\/1: Tests failed/);
    const silent = setup({ list: "a.spec.ts\n", shard: async () => ({ state: "success", description: "ok" }) });
    const run = await executeJob(silent.deps, splitRepo(), silent.settings, silent.job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(run.stages[0].description).toMatch(/no test report/);
    const empty = setup({ list: "\n", shard: async () => ({ state: "success", description: "ok" }) });
    expect((await executeJob(empty.deps, splitRepo(), empty.settings, empty.job, new AbortController().signal)).stages[0].description).toMatch(/no test file/);
  });

  it("a helper takes a shard when it pays; the shard's list goes with it, its report's times come back; a dropped shard runs here", async () => {
    const helper: RemoteCandidate = { id: "h1", name: "TANYPC", speed: 1, rate: 1e9, depsCached: true, room: 1 };
    let dropped = false;
    const remote = fakeRemote(
      () => [helper],
      async (input) => {
        expect(input.shard!.files[0].path).toBe(".reviewbot/shards/e2e-" + input.stage.id.split("--")[1] + ".txt");
        if (dropped) return { state: "error", description: "the helper went away", lost: true };
        const files = input.shard!.files[0].content.trim().split("\n");
        return { state: "success", description: "Passed", runMs: 1000, files: Object.fromEntries(files.map((f) => [f, 3000])) };
      }
    );
    const files = Array.from({ length: 12 }, (_, k) => `t${k}.spec.ts`).join("\n");
    // One place here only (maxParallelStages 1): the helper is the second place.
    const t = setup({ list: files, shard: async (ctx) => writesReport(t.tree)(ctx), remote, maxParallelStages: 1 });
    // Known times, so the split is worth it.
    for (let k = 0; k < 12; k++) t.learned.record(stageKey("acme/app", "e2e"), "here", { setupMs: 1000, sendMs: null, fileMs: new Map([[`t${k}.spec.ts`, 60_000]]) });
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(remote.runs).toHaveLength(1);
    expect(run.stages[0].shards!.some((s) => s.where?.helper === "TANYPC")).toBe(true);
    expect(remote.reserved[0]).toMatch(/^Playwright \d\/\d$/);
    // What the plan counted on, for the run page: the room here, and the helper's guessed speed and sending.
    expect(run.stages[0].split!.places).toEqual([
      expect.objectContaining({ where: "here", rooms: 1, factor: 1, setupMs: 1000, measured: 12 }),
      expect.objectContaining({ where: "TANYPC", helperId: "h1", rooms: 1, factor: 1, measured: 0 }),
    ]);
    expect(run.stages[0].split!.medianMs).toBe(60_000);
    expect(t.learned.place(stageKey("acme/app", "e2e"), "helper:h1").factor).toBeCloseTo(0.05, 2);

    // Two rooms there whose tests run at the same time: each counts a load of 2 (sending does not count).
    const pair: RemoteCandidate = { ...helper, room: 2, cores: 4 };
    let inTests = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const two = fakeRemote(
      () => [pair],
      async (input) => {
        const t0 = Date.now();
        input.handlers.steps?.([{ name: "Setup", state: "success", startedAt: t0, finishedAt: t0 }, { name: "Playwright", state: "running", startedAt: t0 }]);
        if (++inTests === 2) release();
        await both;
        input.handlers.steps?.([{ name: "Setup", state: "success", startedAt: t0, finishedAt: t0 }, { name: "Playwright", state: "success", startedAt: t0, finishedAt: Date.now() }]);
        const files = input.shard!.files[0].content.trim().split("\n");
        return { state: "success", description: "Passed", runMs: 1000, files: Object.fromEntries(files.map((f) => [f, 3000])) };
      }
    );
    const paired = setup({ list: files, shard: async (ctx) => writesReport(paired.tree)(ctx), remote: two, maxParallelStages: 1 });
    for (let k = 0; k < 12; k++) paired.learned.record(stageKey("acme/app", "e2e"), "here", { setupMs: 1000, sendMs: null, fileMs: new Map([[`t${k}.spec.ts`, 60_000]]) });
    const run3 = await executeJob(paired.deps, splitRepo(), paired.settings, paired.job, new AbortController().signal);
    expect(run3.status).toBe("merged");
    const there = run3.stages[0].shards!.filter((s) => s.where?.helper === "TANYPC");
    expect(there).toHaveLength(2);
    // The cores wanted there during its tests: both shards of the stage at once, 2 cores each, on its 4.
    for (const s of there) expect(s).toMatchObject({ wanted: 4, cores: 4, cpus: 2 });
    // The layouts are keyed by place, not by name (two helpers may share one, or be named "here").
    for (const l of run3.stages[0].split!.layouts!) for (const k of Object.keys(l.counts)) expect(["here", "helper:h1"]).toContain(k);
    // A helper that has not reported its cores: no REVIEWBOT_SHARD_CPUS from this computer's cores.
    const envs: Record<string, string>[] = [];
    const quiet = fakeRemote(
      () => [{ ...helper, room: 2 }],
      async (input) => {
        envs.push(input.stage.steps[0].env);
        const files = input.shard!.files[0].content.trim().split("\n");
        return { state: "success", description: "Passed", runMs: 1000, files: Object.fromEntries(files.map((f) => [f, 3000])) };
      }
    );
    const nocores = setup({ list: files, shard: async (ctx) => writesReport(nocores.tree)(ctx), remote: quiet, maxParallelStages: 1 });
    for (let k = 0; k < 12; k++) nocores.learned.record(stageKey("acme/app", "e2e"), "here", { setupMs: 1000, sendMs: null, fileMs: new Map([[`t${k}.spec.ts`, 60_000]]) });
    const run4 = await executeJob(nocores.deps, splitRepo(), nocores.settings, nocores.job, new AbortController().signal);
    expect(run4.status).toBe("merged");
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) expect(env.REVIEWBOT_SHARD_CPUS).toBeUndefined();
    for (const s of run4.stages[0].shards!.filter((x) => x.where)) expect(s.cpus).toBeUndefined();

    dropped = true;
    const again = setup({ list: files, shard: async (ctx) => writesReport(again.tree)(ctx), remote, maxParallelStages: 1 });
    for (let k = 0; k < 12; k++) again.learned.record(stageKey("acme/app", "e2e"), "here", { setupMs: 1000, sendMs: null, fileMs: new Map([[`t${k}.spec.ts`, 60_000]]) });
    const run2 = await executeJob(again.deps, splitRepo(), again.settings, again.job, new AbortController().signal);
    expect(run2.status).toBe("merged");
    const fell = run2.stages[0].shards!.find((s) => s.where);
    expect(fell?.where?.fellBack).toMatch(/went away/);
    expect(fell!.where!.droppedAt!).toBeGreaterThanOrEqual(fell!.where!.sentAt!);
    expect(fell?.state).toBe("success");
  });
});

describe("the split stages of a group", () => {
  it("are planned together once each has listed its files: the first to list does not take every room; the cores are shared by all their shards", async () => {
    const t = setup({ list: "a.spec.ts\nb.spec.ts\nc.spec.ts\nd.spec.ts\n", shard: async (ctx) => writesReport(t.tree)(ctx), maxParallelStages: 4 });
    // The second stage lists slower: the first waits for it.
    const progress: string[] = [];
    t.deps.listRunner = async (_cmd, args) => {
      if (String(args[1]).includes("slow")) await sleep(300);
      return ok("a.spec.ts\nb.spec.ts\nc.spec.ts\nd.spec.ts\n");
    };
    const seen: Record<string, string>[] = [];
    const inner = t.deps.stageRunner!;
    t.deps.stageRunner = (ctx, stage) => {
      seen.push((stage as CommandStage).steps[1].env);
      return inner(ctx, stage);
    };
    const stage = (id: string, list: string) => ({
      id,
      kind: "command",
      group: 1,
      runOn: "anywhere",
      steps: [
        { name: "Seed", run: "npm run db:seed" },
        { name: "Tests", run: 'npx playwright test $(cat "$REVIEWBOT_SHARD_FILES")' },
      ],
      split: { maxShards: 4, list, report: `test-results/${id}-{shard}.xml` },
    });
    const repo = repoSchema.parse({ repo: "acme/app", stages: [stage("fast", "ls fast"), stage("slow", "ls slow")] });
    const runs = t.runs;
    const save = runs.save.bind(runs);
    runs.save = (r) => {
      const fast = r.stages.find((s) => s.id === "fast");
      if (fast?.description) progress.push(fast.description);
      save(r);
    };
    const run = await executeJob(t.deps, repo, t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    const [fast, slow] = run.stages;
    // 4 rooms here, two stages alike: two shards each (first come, the fast one would have taken all 4).
    expect(fast.shards).toHaveLength(2);
    expect(slow.shards).toHaveLength(2);
    expect(progress).toContain("Waiting for the group's other stages to list their test files");
    for (const s of [fast, slow]) {
      expect(s.split!.group).toMatchObject({ stages: ["fast", "slow"] });
      expect(s.split!.group!.layouts[0]).toMatchObject({ chosen: true, counts: { fast: { here: 2 }, slow: { here: 2 } } });
      expect(s.split!.places![0]).toMatchObject({ where: "here", rooms: 4 });
      // The rooms the other stage took are not "unused".
      expect(s.split!.unused).toBe(0);
    }
    // The planned times count from the stages' start: the 300 ms the fast one waited for the slow one's list count too.
    const plannedAfter = (s: typeof fast) => s.split!.plannedMs - s.split!.layouts![0].finishMs;
    expect(plannedAfter(fast)).toBeGreaterThanOrEqual(250);
    expect(fast.split!.group!.plannedMs - fast.split!.group!.layouts[0].finishMs).toBeGreaterThanOrEqual(250);
    for (const sh of fast.shards!) expect(sh.plannedMs).toBeGreaterThanOrEqual(fast.split!.layouts![0].finishMs + 250 - 1000);
    // The 16 cores here, shared by the group's 4 shards.
    expect(seen.map((e) => e.REVIEWBOT_SHARD_CPUS)).toEqual(["4", "4", "4", "4"]);
  });

  it("a split stage that ends before it listed (its list failed) does not keep the others of its group waiting", async () => {
    const t = setup({ list: "", shard: async (ctx) => writesReport(t.tree)(ctx), maxParallelStages: 4 });
    t.deps.listRunner = async (_cmd, args) => (String(args[1]).includes("broken") ? { code: 1, stdout: "", stderr: "boom", timedOut: false, aborted: false } : (await sleep(30), ok("a.spec.ts\nb.spec.ts\n")));
    const stage = (id: string, list: string) => ({
      id,
      kind: "command",
      group: 1,
      runOn: "anywhere",
      steps: [{ name: "Tests", run: 'npx vitest $(cat "$REVIEWBOT_SHARD_FILES")' }],
      split: { maxShards: 2, list, report: `test-results/${id}-{shard}.xml` },
    });
    t.deps.stageRunner = async (ctx) => {
      const step = (ctx.stage as CommandStage).steps[0];
      const files = readFileSync(path.join(t.tree, step.env.REVIEWBOT_SHARD_FILES), "utf8").trim().split("\n");
      const report = path.join(t.tree, step.env.REVIEWBOT_SHARD_REPORT);
      mkdirSync(path.dirname(report), { recursive: true });
      writeFileSync(report, files.map((f) => `<testsuite name="${f}" time="1"></testsuite>`).join("\n"));
      return { state: "success", description: "ok" };
    };
    const repo = repoSchema.parse({ repo: "acme/app", stages: [stage("good", "ls good"), stage("bad", "ls broken")] });
    const run = await executeJob(t.deps, repo, t.settings, t.job, new AbortController().signal);
    expect(run.stages[1]).toMatchObject({ state: "failure", description: expect.stringMatching(/Listing the test files failed/) });
    expect(run.stages[0].state).toBe("success");
    // Planned alone after all: no group.
    expect(run.stages[0].split!.group).toBeUndefined();
  });
});

describe("review findings on shards", () => {
  it("a report name proves one listed file only: two files with the same name in different folders need their full paths", () => {
    const report = new Map([["login.spec.ts", 1000], ["e2e/billing/pay.spec.ts", 2000]]);
    const files = ["e2e/auth/login.spec.ts", "e2e/admin/login.spec.ts", "billing/pay.spec.ts"];
    expect(missingFromReport(files, report)).toEqual(["e2e/auth/login.spec.ts", "e2e/admin/login.spec.ts"]);
    expect(reportTimes(["e2e/auth/login.spec.ts"], report).get("e2e/auth/login.spec.ts")).toBe(1000);
    // An exact name proves its file; the same name cannot also prove another by its suffix.
    const exact = new Map([["a/x.spec.ts", 5]]);
    expect(missingFromReport(["a/x.spec.ts", "b/a/x.spec.ts"], exact)).toEqual(["b/a/x.spec.ts"]);
    // A file two names could mean is not proven.
    expect(missingFromReport(["x.spec.ts"], new Map([["a/x.spec.ts", 1], ["b/x.spec.ts", 2]]))).toEqual(["x.spec.ts"]);
  });

  it("a test file path longer than the helper protocol carries is refused with a clear message", () => {
    expect(() => parseTestList(`${"a/".repeat(MAX_TEST_PATH)}x.spec.ts\n`)).toThrow(/longer than 300/);
    // The helper protocol carries as many files as a list may hold, each path as long.
    const files = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`${"d/".repeat(140)}${i}.spec.ts`, 10]));
    expect(jobEventsSchema.safeParse({ log: "", result: { state: "success", description: "ok", files } }).success).toBe(true);
  });

  it.skipIf(process.platform === "win32")("a named pipe at the report path is refused at once, never waited on", () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-fifo-"));
    mkdirSync(path.join(tree, "test-results"));
    execFileSync("mkfifo", [path.join(tree, "test-results", "junit-1.xml")]);
    expect(() => readShardReport(tree, "test-results/junit-1.xml")).toThrow(/not a file/);
  });

  it("the configuration: a stage split into shards runs in the shared workspace", () => {
    expect(() => splitRepo({ workspace: "own" })).toThrow(/shared workspace/);
    expect(splitRepo({ workspace: "shared" }).stages[0]).toMatchObject({ workspace: "shared" });
  });

  it("a list command that prints without end is stopped and fails the stage", async () => {
    const t = setup({
      list: "",
      shard: async () => ({ state: "success", description: "ok" }),
      listRunner: async (_cmd, _args, options) => {
        const chunk = "x".repeat(1024 * 1024);
        for (let i = 0; i < 20 && !options?.signal?.aborted; i++) options?.onOutput?.(chunk);
        return { code: 130, stdout: "", stderr: "", timedOut: false, aborted: !!options?.signal?.aborted };
      },
    });
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(run.stages[0].description).toMatch(/printed more than 16 MB/);
  });

  it("one pull request's list forgets no learned time (only a month unlisted does); each shard's memory is measured by its own tag", async () => {
    const key = stageKey("acme/app", "e2e");
    const t = setup({
      list: "a.spec.ts\n",
      shard: async (ctx) => {
        await new Promise((r) => setTimeout(r, 80));
        return writesReport(t.tree)(ctx);
      },
      memorySampleMs: 5,
      processes: {
        stopAll: async () => [],
        stopTagged: async () => [],
        freePorts: async () => [],
        busyPorts: async () => [],
        memoryByTag: (prefix) => new Map([[`${prefix}e2e--1`, 300]]),
      },
    });
    t.learned.record(key, "here", { setupMs: 10, sendMs: null, fileMs: new Map([["gone.spec.ts", 5000], ["a.spec.ts", 1000]]) });
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(t.learned.fileTimes(key, ["gone.spec.ts"])[0].ms).toBe(5000);
    t.learned.listed(key, ["a.spec.ts"], Date.now() + 31 * 24 * 3600_000);
    expect(t.learned.fileTimes(key, ["gone.spec.ts"])[0].ms).toBeNull();
    expect(t.learned.summary(key).files).toBe(1);
    expect(run.stages[0].shards![0].peakMemoryMb).toBe(300);
  });
});

describe("review findings on shards, second pass", () => {
  it("a shard's own values expand in the step's other env values, as the README shows", () => {
    const env = commandEnv(
      {
        env: loadEnv({}),
        repo: { env: {} } as never,
        stage: { id: "e2e--2" } as never,
        job: { repo: "acme/app", number: 3, sha: "abc", baseSha: "def", mergeSha: "m", slot: 1 },
      },
      "/work/tree",
      {
        env: {
          PLAYWRIGHT_JUNIT_OUTPUT_NAME: "${REVIEWBOT_SHARD_REPORT}",
          PORT: "${REVIEWBOT_SHARD_PORT}",
          REVIEWBOT_SHARD: "2/3",
          REVIEWBOT_SHARD_REPORT: "test-results/junit-2.xml",
          REVIEWBOT_SHARD_PORT: "${REVIEWBOT_PORT_2}",
        },
      }
    );
    expect(env).toMatchObject({ PLAYWRIGHT_JUNIT_OUTPUT_NAME: "test-results/junit-2.xml", PORT: String(slotPort(1, 2)), REVIEWBOT_SHARD_PORT: String(slotPort(1, 2)), REVIEWBOT_SHARD: "2/3" });
  });

  it("a work answer with a whole list of test files reaches the helper: the helper reads answers that large", () => {
    const list = Array.from({ length: 20_000 }, (_, i) => `e2e/${"long-folder-name/".repeat(3)}${i}.spec.ts`).join("\n");
    expect(list.length).toBeGreaterThan(1024 * 1024);
    expect(list.length).toBeLessThanOrEqual(MAX_SHARD_LIST_CHARS);
    expect(assignmentSchema.shape.files.safeParse([{ path: ".reviewbot/shards/e2e-1.txt", content: list }]).success).toBe(true);
    expect(workResponseSchema.shape.jobs.element.shape.files.safeParse([{ path: "a.txt", content: "x".repeat(MAX_SHARD_LIST_CHARS + 1) }]).success).toBe(false);
    // The largest work answer the protocol allows (each job one whole list, JSON-escaped newlines included) fits what the helper reads.
    expect(MAX_JOBS_PER_ANSWER * MAX_SHARD_LIST_CHARS * 1.2 + 1024 * 1024).toBeLessThan(MAX_ANSWER_BYTES);
  });
});

describe("review findings on shards, third pass", () => {
  it("the first shard that fails stops the others: they are cancelled, the stage names the one that failed", async () => {
    let stoppedSeen = false;
    const t = setup({
      list: "a.spec.ts\nb.spec.ts\nc.spec.ts\n",
      shard: async (ctx) => {
        if ((ctx.stage as CommandStage).steps[1].env.REVIEWBOT_SHARD === "1/3") return { state: "failure", description: "Tests failed (exit 1)" };
        for (let i = 0; i < 200 && !ctx.signal.aborted; i++) await sleep(5);
        stoppedSeen ||= ctx.signal.aborted;
        return { state: "failure", description: "Cancelled during Tests" };
      },
    });
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, new AbortController().signal);
    expect(stoppedSeen).toBe(true);
    const stage = run.stages[0];
    expect(stage.state).toBe("failure");
    expect(stage.description).toBe("Shard 1/3: Tests failed (exit 1)");
    expect(stage.shards!.map((r) => r.state)).toEqual(["failure", "cancelled", "cancelled"]);
    expect(stage.shards![1].description).toBe("Stopped: shard 1 did not pass");
  });

  it("the id of a stage split into shards fits its shards' names whole", () => {
    expect(() => splitRepo({ id: "x".repeat(37) })).toThrow(/at most 36 characters/);
    expect(splitRepo({ id: "x".repeat(36) }).stages[0].id).toHaveLength(36);
  });

  it("a report's character reference that is no character stays as written; a report of many same-named files is read", () => {
    expect([...parseJUnit('<testsuite name="a&#99999999999;b&#x110000;.spec.ts" time="1">').keys()]).toEqual(["a&#99999999999;b&#x110000;.spec.ts"]);
    const names = Array.from({ length: 20_000 }, (_, i) => [`dir${i}/index.spec.ts`, 1] as [string, number]);
    const started = Date.now();
    expect(missingFromReport(["dir7/index.spec.ts"], new Map(names))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("file times are learned as on a quiet computer: a run short of cores does not inflate them, and it teaches alpha and the cores a shard wants", () => {
    const s = new ShardStats();
    const key = stageKey("acme/app", "e2e");
    // The first run: 12 cores wanted on 6, nothing known: alpha 1 takes out 2×.
    s.record(key, "here", { setupMs: 1000, sendMs: null, fileMs: new Map([["a.spec.ts", 200_000]]), wanted: 12, cores: 6 });
    expect(s.fileTimes(key, ["a.spec.ts"])[0].ms).toBe(100_000);
    // Alone: as measured; the cores it wants come from its processor time (100 s of tests, 250 s of processor time).
    s.record(key, "here", { setupMs: 1000, sendMs: null, fileMs: new Map([["a.spec.ts", 100_000]]), wanted: 2.5, cores: 6, cpuMs: 250_000, testsMs: 100_000 });
    expect(s.fileTimes(key, ["a.spec.ts"])[0].ms).toBe(100_000);
    expect(s.place(key, "here").wants).toBe(2.5);
    // A helper's factor is its quiet one: enough cores there, so as measured. Without its own
    // alpha and cores per shard it plans with the ones learned here.
    s.record(key, "helper:h1", { setupMs: 1000, sendMs: 5000, fileMs: new Map([["a.spec.ts", 120_000]]), wanted: 4, cores: 8 });
    expect(s.place(key, "helper:h1").factor).toBe(1.2);
    expect(s.wants(key, "helper:h1")).toBe(2.5);
    expect(s.alpha(key, "helper:h1")).toBe(1);
    // Run short of cores, it was slower than alpha 1 says: 9 wanted on 6 took 1.84×, a point of the curve.
    s.record(key, "here", { setupMs: 1000, sendMs: null, fileMs: new Map([["a.spec.ts", 183_700]]), wanted: 9, cores: 6 });
    expect(s.place(key, "here").points.at(-1)).toEqual([1.5, 1.837]);
    // Too few points for alpha yet; from MIN_ALPHA_POINTS of them alpha is fitted: 1.5^1.5 = 1.84.
    expect(s.place(key, "here").alpha).toBeNull();
    expect(fitAlpha(Array.from({ length: MIN_ALPHA_POINTS }, () => [1.5, 1.837] as [number, number]))).toBe(1.5);
    expect(fitAlpha([[2, 2], [2, 2], [2, 2], [2, 2], [2, 2]])).toBe(1);
    // Points where the cores sufficed say nothing of alpha.
    expect(fitAlpha([[0.5, 1], [0.8, 1], [1, 1], [0.9, 1], [0.4, 1]])).toBeNull();
    // A shard that kept its whole REVIEWBOT_SHARD_CPUS busy may have wanted more: it counts as at
    // least what was learned before, never lower because of the cap.
    s.record(key, "here", { setupMs: 1000, sendMs: null, fileMs: new Map(), wanted: 2, cores: 6, cpuMs: 100_000, testsMs: 100_000, cpus: 1 });
    expect(s.place(key, "here").wants).toBe(2.5);
    // Below its share it wanted what it used: a sample of 1 (the median of 2.5, 2.5, 1, 1 is 1.75).
    s.record(key, "here", { setupMs: 1000, sendMs: null, fileMs: new Map(), wanted: 2, cores: 6, cpuMs: 100_000, testsMs: 100_000, cpus: 3 });
    s.record(key, "here", { setupMs: 1000, sendMs: null, fileMs: new Map(), wanted: 2, cores: 6, cpuMs: 100_000, testsMs: 100_000, cpus: 3 });
    expect(s.place(key, "here").wants).toBe(1.75);
  });

  it("times kept from before the load was recorded are learned again; setup and sending stay", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-stats-"));
    const file = path.join(dir, "shard-stats.json");
    writeFileSync(file, '{"acme/app/e2e":{"files":{"a":5},"places":{"helper:h1":{"setupMs":[9],"sendMs":[7],"factor":[0.61]}}}}');
    const s = new ShardStats();
    s.load(file);
    const key = stageKey("acme/app", "e2e");
    expect(s.fileTimes(key, ["a"])[0].ms).toBeNull();
    expect(s.place(key, "helper:h1")).toMatchObject({ setupMs: 9, sendMs: 7, factor: null });
    // Written back in the new form, it is kept as it is.
    s.record(key, "here", { setupMs: 1, sendMs: null, fileMs: new Map([["a", 3000]]) });
    const again = new ShardStats();
    again.load(file);
    expect(again.fileTimes(key, ["a"])[0].ms).toBe(3000);
  });

  it("a helper's factor comes only from files measured here: files that only ever ran there cannot confirm the factor they were derived with", () => {
    const s = new ShardStats();
    const key = stageKey("acme/app", "e2e");
    s.record(key, "here", { setupMs: 1, sendMs: null, fileMs: new Map([["a", 100_000]]) });
    // First guess: the helper ran its own files at 0.9 of here (as if a and x were alike).
    s.record(key, "helper:h1", { setupMs: 1, sendMs: 1, fileMs: new Map([["a", 90_000], ["x", 50_000]]) });
    expect(s.place(key, "helper:h1").factor).toBe(0.9);
    expect(s.fileTimes(key, ["x"])[0]).toEqual({ path: "x", ms: Math.round(50_000 / 0.9), measuredHere: false });
    // Runs of x alone there teach no factor: its time here is the helper's time over that factor.
    for (let k = 0; k < 5; k++) s.record(key, "helper:h1", { setupMs: 1, sendMs: 1, fileMs: new Map([["x", 50_000]]) });
    expect(s.place(key, "helper:h1").factor).toBe(0.9);
    // x runs here once (crossFiles swaps it here): it takes 100 s here, so the helper is twice as fast.
    s.record(key, "here", { setupMs: 1, sendMs: null, fileMs: new Map([["x", 100_000]]) });
    expect(s.fileTimes(key, ["x"])[0].measuredHere).toBe(true);
    for (let k = 0; k < 4; k++) s.record(key, "helper:h1", { setupMs: 1, sendMs: 1, fileMs: new Map([["x", 50_000]]) });
    expect(s.place(key, "helper:h1").factor).toBeLessThan(0.6);
  });

  it("factors kept from before the times measured here were: a helper's factor and points are learned again, here's stay", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-stats-"));
    const file = path.join(dir, "shard-stats.json");
    writeFileSync(
      file,
      '{"acme/app/e2e":{"quiet":true,"files":{"a":5},"places":{"here":{"setupMs":[3],"points":[[2,1.5]]},"helper:h1":{"setupMs":[9],"sendMs":[7],"factor":[0.88],"points":[[2,1.1]]}}}}'
    );
    const s = new ShardStats();
    s.load(file);
    const key = stageKey("acme/app", "e2e");
    expect(s.fileTimes(key, ["a"])[0]).toEqual({ path: "a", ms: 5, measuredHere: false });
    expect(s.place(key, "helper:h1")).toMatchObject({ setupMs: 9, sendMs: 7, factor: null, points: [] });
    expect(s.place(key, "here")).toMatchObject({ setupMs: 3, points: [[2, 1.5]] });
    // Written back with the times measured here, the next load keeps the helper's factor.
    s.record(key, "here", { setupMs: 3, sendMs: null, fileMs: new Map([["a", 3000]]) });
    s.record(key, "helper:h1", { setupMs: 9, sendMs: 7, fileMs: new Map([["a", 1500]]) });
    const again = new ShardStats();
    again.load(file);
    expect(again.place(key, "helper:h1").factor).toBe(0.5);
    expect(again.fileTimes(key, ["a"])[0].measuredHere).toBe(true);
  });

  it("the dealing swaps a few files of like time between a helper's shard and here: files not measured here go here, files measured here go there", () => {
    const t = (path: string, ms: number, measuredHere: boolean) => ({ path, ms, measuredHere });
    const times = [t("h1", 100, false), t("h2", 90, false), t("h3", 80, false), t("h4", 70, false), t("h5", 10, false), t("m1", 98, true), t("m2", 89, true), t("m3", 81, true), t("m4", 72, true), t("m5", 40, true), t("u1", 99, false)];
    const dealt = [
      { files: ["h1", "h2", "h3", "h4", "h5"], ms: 350 },
      { files: ["m1", "m2", "m3", "m4", "m5", "u1"], ms: 479 },
    ];
    const out = crossFiles(dealt, [true, false], times);
    // CROSS_SWAPS of the helper's files, longest first, each for the file here nearest in time that was measured here (m1 before u1).
    expect(CROSS_SWAPS).toBe(3);
    expect(out[0].files).toEqual(["h4", "h5", "m1", "m2", "m3"]);
    expect(out[1].files).toEqual(["h1", "h2", "h3", "m4", "m5", "u1"]);
    expect(out[0].ms + out[1].ms).toBe(829);
    expect(Math.abs(out[0].ms - 350)).toBeLessThan(10);
    // A file with no file of like time here stays; without a shard here, or of a helper, nothing changes.
    expect(crossFiles([{ files: ["h5"], ms: 10 }, { files: ["m5"], ms: 40 }], [true, false], times)[0].files).toEqual(["h5"]);
    expect(crossFiles(dealt, [true, true], times).map((d) => d.files)).toEqual(dealt.map((d) => [...d.files].sort()));
    expect(crossFiles(dealt, [false, false], times).map((d) => d.files)).toEqual(dealt.map((d) => [...d.files].sort()));
  });

  it("learned stats read from disk: a key named __proto__ is just a name", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-stats-"));
    const file = path.join(dir, "shard-stats.json");
    writeFileSync(file, '{"acme/app/e2e":{"quiet":true,"files":{"__proto__":5,"a":1},"places":{"__proto__":{"setupMs":[9]}}}}');
    const s = new ShardStats();
    s.load(file);
    const key = stageKey("acme/app", "e2e");
    expect(s.fileTimes(key, ["__proto__", "a"]).map((f) => f.ms)).toEqual([5, 1]);
    expect(s.place(key, "__proto__").setupMs).toBe(9);
    expect(({} as Record<string, unknown>).setupMs).toBeUndefined();
  });
});

describe("the ports of the shards here", () => {
  it("two split stages of one group: no two shards running here at the same time share a REVIEWBOT_SHARD_PORT", async () => {
    const t = setup({ list: "a.spec.ts\nb.spec.ts\nc.spec.ts\n", shard: async () => ({ state: "success", description: "ok" }), maxParallelStages: 6 });
    const stage = (id: string) => ({
      id,
      kind: "command",
      group: 1,
      runOn: "anywhere",
      steps: [{ name: "Tests", run: 'npx vitest $(cat "$REVIEWBOT_SHARD_FILES")', env: { PORT: "${REVIEWBOT_SHARD_PORT}" } }],
      split: { maxShards: 3, list: `ls ${id}`, report: `test-results/${id}-{shard}.xml` },
    });
    const holding = new Set<string>();
    const clashes: string[] = [];
    const ports: string[] = [];
    t.deps.stageRunner = async (ctx) => {
      const step = (ctx.stage as CommandStage).steps[0];
      const port = commandEnv(ctx, t.tree, step).PORT!;
      ports.push(port);
      if (holding.has(port)) clashes.push(port);
      holding.add(port);
      await sleep(40);
      holding.delete(port);
      const files = readFileSync(path.join(t.tree, step.env.REVIEWBOT_SHARD_FILES), "utf8").trim().split("\n");
      const report = path.join(t.tree, step.env.REVIEWBOT_SHARD_REPORT);
      mkdirSync(path.dirname(report), { recursive: true });
      writeFileSync(report, files.map((f) => `<testsuite name="${f}" time="1"></testsuite>`).join("\n"));
      return { state: "success", description: "ok" };
    };
    const repo = repoSchema.parse({ repo: "acme/app", stages: [stage("api"), stage("e2e")] });
    const run = await executeJob(t.deps, repo, t.settings, t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(run.stages.every((s) => (s.shards?.length ?? 0) > 1)).toBe(true);
    expect(clashes).toEqual([]);
    // Ports of the slot, numbered 1…9 (never the slot's first port, REVIEWBOT_PORT).
    for (const p of ports) expect(Number(p)).toBeGreaterThan(slotPort(0));
  });

  it("the pool hands out each number once; the next waits for one given back, and a cancelled wait takes none", async () => {
    const pool = portPool(2);
    const never = new AbortController().signal;
    expect([await pool.acquire(never), await pool.acquire(never)]).toEqual([1, 2]);
    const third = pool.acquire(never);
    const stop = new AbortController();
    const cancelled = pool.acquire(stop.signal);
    stop.abort("superseded");
    await expect(cancelled).rejects.toBe("superseded");
    pool.release(2);
    expect(await third).toBe(2);
    pool.release(1);
    expect(await pool.acquire(never)).toBe(1);
  });

  it("a stage stopped while it posts \"Listing the test files\" does not leave its list command running", async () => {
    const abort = new AbortController();
    let listSignal: AbortSignal | undefined;
    const t = setup({
      list: "",
      shard: async () => ({ state: "success", description: "ok" }),
      listRunner: async (_cmd, _args, options) => {
        listSignal = options?.signal;
        await sleep(20);
        return { code: 130, stdout: "", stderr: "", timedOut: false, aborted: !!options?.signal?.aborted };
      },
    });
    t.deps.github!.setStatus = async (_repo, _sha, _context, _state, description) => {
      if (description === "Listing the test files") abort.abort("superseded");
    };
    const run = await executeJob(t.deps, splitRepo(), t.settings, t.job, abort.signal);
    expect(run.status).toBe("superseded");
    // Either it never started, or it was stopped.
    if (listSignal) expect(listSignal.aborted).toBe(true);
  });
});

describe("shard reports written by pull request code", () => {
  it("reads a report of unclosed tags in linear time", () => {
    const xml = "<testsuite ".repeat(150_000);
    const started = Date.now();
    expect(parseJUnit(xml).size).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("counts a time that is not finite or above a day as none", () => {
    const times = parseJUnit('<testsuite name="a.ts" time="1e300"><testsuite name="b.ts" time="1e306"><testsuite name="c.ts" time="2.5">');
    expect(Object.fromEntries(times)).toEqual({ "a.ts": 0, "b.ts": 0, "c.ts": 2500 });
  });

  it("matches very long report names without keeping their suffixes", () => {
    const long = `${"a/".repeat(50_000)}tests/x.spec.ts`;
    const before = process.memoryUsage().heapUsed;
    const times = reportTimes(["tests/x.spec.ts", "y.spec.ts"], new Map([[long, 5], ["/abs/y.spec.ts", 7]]));
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 1024 * 1024);
    expect(Object.fromEntries(times)).toEqual({ "tests/x.spec.ts": 5, "y.spec.ts": 7 });
  });

  it("spreads files whose time is 0 over the shards", () => {
    const zeros = Array.from({ length: 9 }, (_, i) => ({ path: `z${i}`, ms: 0 }));
    expect(assignFiles(zeros, [0.34, 0.33, 0.33]).map((d) => d.files.length)).toEqual([3, 3, 3]);
  });

  it("learns no times from a report that adds up to more than its tests could take, and heals a poisoned file", () => {
    const stats = new ShardStats();
    stats.record("k", "here", { setupMs: null, sendMs: null, fileMs: new Map([["a.ts", 5000]]), testsMs: 6000, cpus: 1 });
    stats.record("k", "here", { setupMs: null, sendMs: null, fileMs: new Map([["a.ts", 1e9], ["b.ts", 10]]), testsMs: 6000, cpus: 2 });
    stats.record("k", "here", { setupMs: null, sendMs: null, fileMs: new Map([["b.ts", 60_000]]), testsMs: 6000, cpus: 1, cores: 4 });
    // A runner with more workers than its share: the computer's cores count.
    stats.record("k", "here", { setupMs: null, sendMs: null, fileMs: new Map([["e.ts", 20_000], ["f.ts", 20_000]]), testsMs: 6000, cpus: 1, cores: 4 });
    expect(stats.fileTimes("k", ["e.ts", "f.ts"]).map((t) => t.ms)).toEqual([20_000, 20_000]);
    stats.record("k", "here", { setupMs: null, sendMs: null, fileMs: new Map([["c.ts", 1e303]]), testsMs: null });
    expect(stats.fileTimes("k", ["a.ts", "b.ts", "c.ts"]).map((t) => t.ms)).toEqual([5000, null, null]);
    stats.record("k", "here", { setupMs: null, sendMs: null, fileMs: new Map([["d.ts", 0]]), testsMs: 100 });
    expect(stats.fileTimes("k", ["d.ts"])[0].ms).toBe(1);

    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-shard-stats-"));
    const file = path.join(dir, "shard-stats.json");
    writeFileSync(file, JSON.stringify({ k: { quiet: true, files: { "a.ts": 5e302, "b.ts": 40 }, hereMs: {}, seen: {}, places: {} } }));
    const loaded = new ShardStats();
    loaded.load(file);
    expect(loaded.fileTimes("k", ["a.ts", "b.ts"]).map((t) => t.ms)).toEqual([null, 40]);
  });

  it("writes the learned times only when a list changes them, and forgets removed stages and helpers", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-shard-stats-"));
    const file = path.join(dir, "shard-stats.json");
    const stats = new ShardStats();
    stats.load(file);
    stats.record("acme/app/e2e", "helper:h1", { setupMs: 10, sendMs: null, fileMs: new Map([["a.ts", 100]]) });
    stats.record("acme/other/e2e", "here", { setupMs: 10, sendMs: null, fileMs: new Map([["a.ts", 100]]) });
    const written = readFileSync(file, "utf8");
    writeFileSync(file, "untouched");
    stats.listed("acme/app/e2e", ["a.ts"]);
    expect(readFileSync(file, "utf8")).toBe("untouched");
    stats.listed("acme/app/e2e", ["a.ts"], Date.now() + 2 * 24 * 3600_000);
    expect(readFileSync(file, "utf8")).not.toBe("untouched");
    expect(written).toContain("helper:h1");
    stats.forgetPlace("helper:h1");
    expect(readFileSync(file, "utf8")).not.toContain("helper:h1");
    stats.forgetStages((key) => key.startsWith("acme/other/"));
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual(["acme/app/e2e"]);
  });
});
