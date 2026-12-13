import { KeyStore } from "../src/ai/keys.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { Updater } from "../src/updater/channel.js";
import { concurrencyRisks, databaseMode, DEFAULT_AI_PROVIDERS, groupStages, parseConfig, stageSchema, type Stage } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { commandEnv, expandVars } from "../src/stages/command.js";
import { databaseName } from "../src/core/databases.js";
import { loadEnv } from "../src/env.js";
import example from "../examples/node-app.json" with { type: "json" };

const cmd = (id: string, group: number, workspace: "shared" | "own" = "shared") =>
  stageSchema.parse({ id, group, kind: "command", workspace, steps: [{ name: "x", run: "true" }] });
const review = (id: string, group: number) => stageSchema.parse({ id, group, kind: "ai-review" });

function admin() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-config-"));
  const config = new ConfigStore(path.join(dir, "config.json"));
  const keys = new KeyStore(path.join(dir, "ai-keys.json"));
  return { admin: new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), keys, new Updater(path.join(dir, "updater"), config)), config, dir, keys };
}

describe("configuration", () => {
  it("fills defaults and rejects duplicates and bad patterns", () => {
    const config = parseConfig({ repos: [{ repo: "acme/app" }] });
    // A fresh configuration gets the first installed provider module that offers itself.
    expect(config.settings).toMatchObject({ onFailure: "finish", aiProviderOrder: DEFAULT_AI_PROVIDERS.slice(0, 1).map((p) => p.id), mergeEnabled: true });
    expect(config.settings.aiProviders).toEqual(DEFAULT_AI_PROVIDERS);
    expect(config.repos[0]).toMatchObject({ baseBranch: "main", merge: true, stages: [] });
    expect(() => parseConfig({ repos: [{ repo: "acme/app" }, { repo: "ACME/app" }] })).toThrow(/listed twice/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [cmd("a", 1), cmd("a", 1)] }] })).toThrow(/used twice/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [{ id: "r", kind: "ai-review", skip: ["("] }] }] })).toThrow(/invalid skip pattern/);
    expect(() => parseConfig({ repos: [{ repo: "not a repo" }] })).toThrow(/owner\/name/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [{ id: "Bad Id", kind: "command", steps: [{ name: "x", run: "y" }] }] }] })).toThrow();
  });

  it("the shipped example is valid and runs checks and review together (group 1), e2e after them (group 2)", () => {
    const config = parseConfig(example);
    const stages = config.repos[0].stages;
    expect(stages.map((s) => `${s.id}:${s.kind}:${s.group}`)).toEqual(["checks:command:1", "review:ai-review:1", "e2e:command:2"]);
    expect(concurrencyRisks(stages)).toEqual([]);
  });

  it("warns about command stages that can run at the same time on shared resources", () => {
    const risky: Stage[] = groupStages([cmd("unit", 1), cmd("e2e", 1), review("review", 1)]);
    expect(concurrencyRisks(risky)).toEqual(["unit and e2e can run at the same time and share the worktree and the database"]);
    expect(concurrencyRisks(groupStages([cmd("unit", 1), cmd("e2e", 1, "own")]))).toEqual(["unit and e2e can run at the same time and share the database (same repository env)"]);
    // Only the stages of one group run at the same time.
    expect(concurrencyRisks(groupStages([cmd("unit", 1), cmd("e2e", 2)]))).toEqual([]);
    expect(concurrencyRisks(groupStages([cmd("a", 1), cmd("b", 2), cmd("c", 2)]))).toHaveLength(1);
    expect(concurrencyRisks(groupStages([cmd("a", 1), cmd("b", 1), cmd("c", 2), cmd("d", 2)]))).toEqual([
      "a and b can run at the same time and share the worktree and the database",
      "c and d can run at the same time and share the worktree and the database",
    ]);
  });
});

describe("configuration that cannot be saved or names an Object property", () => {
  it("keeps the configuration in effect when the write fails", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-config-"));
    const file = path.join(dir, "config.json");
    const store = new ConfigStore(file);
    let changes = 0;
    store.on("change", () => changes++);
    // config.json replaced by a folder that is not empty: the rename of the new file fails.
    rmSync(file);
    mkdirSync(path.join(file, "x"), { recursive: true });
    expect(() => store.update((c) => void (c.settings.paused = true))).toThrow();
    expect(store.get().settings.paused).toBe(false);
    expect(() => store.replace({ ...store.get(), settings: { ...store.get().settings, paused: true } })).toThrow();
    expect(store.get().settings.paused).toBe(false);
    expect(changes).toBe(0);
  });

  it("rejects constructor as an id, and a stage's databases only count what they set", () => {
    expect(() => parseConfig({ repos: [{ repo: "acme/app", databases: [{ id: "constructor", kind: "postgresql", env: ["DATABASE_URL"] }] }] })).toThrow();
    expect(() => parseConfig({ settings: { aiProviders: [{ ...DEFAULT_AI_PROVIDERS[0], id: "constructor" }] } })).toThrow();
    const stage = stageSchema.parse({ id: "t", kind: "command", steps: [{ name: "x", run: "y" }] }) as Stage;
    expect(databaseMode(stage, "constructor")).toBe("run");
    expect(databaseMode(stage, "toString")).toBe("run");
  });
});

describe("stage groups", () => {
  const raw = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "command", steps: [{ name: "x", run: "true" }], ...extra });
  const groupsOf = (stages: unknown[]) => parseConfig({ repos: [{ repo: "acme/app", stages }] }).repos[0].stages.map((s) => `${s.id}:${s.group}`);

  it("a configuration from before groups runs as it did: neighbouring async stages share a group, a sync stage (the default) is alone", () => {
    expect(groupsOf([raw("a", { mode: "async" }), raw("b", { mode: "async" }), raw("c", { mode: "sync" }), raw("d", { mode: "async" })])).toEqual(["a:1", "b:1", "c:2", "d:3"]);
    expect(groupsOf([raw("a"), raw("b"), raw("c", { mode: "async" })])).toEqual(["a:1", "b:2", "c:3"]);
    // A disabled stage parted no neighbours before groups, and does not now.
    expect(groupsOf([raw("a", { mode: "async" }), raw("off", { mode: "sync", enabled: false }), raw("b", { mode: "async" })])).toEqual(["a:1", "off:1", "b:1"]);
    // Stored without `mode`: the next load reads the same groups.
    const stored = parseConfig({ repos: [{ repo: "acme/app", stages: [raw("a", { mode: "async" }), raw("b", { mode: "async" })] }] });
    expect(JSON.stringify(stored)).not.toContain('"mode"');
    expect(parseConfig(JSON.parse(JSON.stringify(stored))).repos[0].stages.map((s) => s.group)).toEqual([1, 1]);
  });

  it("keeps the list in group order and numbers the groups 1, 2, 3 without gaps", () => {
    expect(groupsOf([raw("e2e", { group: 9 }), raw("setup", { group: 2 }), raw("review", { group: 2 }), raw("lint", { group: 5 }), raw("unit", { group: 5 })])).toEqual([
      "setup:1",
      "review:1",
      "lint:2",
      "unit:2",
      "e2e:3",
    ]);
    expect(() => groupsOf([raw("a", { group: 0 })])).toThrow();
  });

  it("a stage without a group among grouped ones: its own group right after the stage before it; an async one joins a parallel group before it", () => {
    expect(groupsOf([raw("a", { group: 1 }), raw("new"), raw("b", { group: 2 })])).toEqual(["a:1", "new:2", "b:3"]);
    expect(groupsOf([raw("a", { group: 1 }), raw("b", { group: 1 }), raw("new", { mode: "async" })])).toEqual(["a:1", "b:1", "new:1"]);
    expect(groupsOf([raw("a", { group: 1 }), raw("new", { mode: "async" })])).toEqual(["a:1", "new:2"]);
  });

  it("upsert_stage: a replaced stage without a group keeps its group; replace_stages takes the groups as sent", () => {
    const { admin: a } = admin();
    a.addRepo({ repo: "acme/app", stages: [raw("setup", { group: 1 }), raw("review", { group: 1 }), raw("lint", { group: 2 })] });
    a.upsertStage("acme/app", raw("setup", { steps: [{ name: "y", run: "npm ci" }] }));
    expect(a.listStages("acme/app").stages.map((s) => `${s.id}:${s.group}`)).toEqual(["setup:1", "review:1", "lint:2"]);
    a.upsertStage("acme/app", raw("lint", { group: 1 }));
    expect(a.listStages("acme/app").stages.map((s) => `${s.id}:${s.group}`)).toEqual(["setup:1", "review:1", "lint:1"]);
    a.replaceStages("acme/app", [raw("b", { group: 2 }), raw("a", { group: 1 })]);
    expect(a.listStages("acme/app").stages.map((s) => `${s.id}:${s.group}`)).toEqual(["a:1", "b:2"]);
  });
});

describe("admin operations", () => {
  it("adds a repository, edits stages and keeps fields that were not sent", () => {
    const { admin: a, config } = admin();
    a.addRepo({ repo: "acme/app", baseBranch: "develop", merge: false });
    a.upsertStage("acme/app", { id: "checks", kind: "command", steps: [{ name: "t", run: "npm test" }] });
    a.upsertStage("acme/app", { id: "review", kind: "ai-review", mode: "async" }, 0);
    expect(a.listStages("acme/app").stages.map((s) => s.id)).toEqual(["review", "checks"]);
    a.updateRepo("acme/app", { enabled: false });
    const repo = config.repo("ACME/app")!;
    expect(repo).toMatchObject({ baseBranch: "develop", merge: false, enabled: false });
    expect(repo.stages).toHaveLength(2);
    a.updateSettings({ paused: true });
    expect(a.getSettings()).toMatchObject({ paused: true, onFailure: "finish", aiProviderOrder: DEFAULT_AI_PROVIDERS.slice(0, 1).map((p) => p.id) });
    // The container's limits are merged like the other nested settings: one sent keeps the other.
    a.updateSettings({ containerLimits: { cpus: 8, memoryMb: 12_288 } });
    expect(a.updateSettings({ containerLimits: { cpus: 4 } }).containerLimits).toEqual({ cpus: 4, memoryMb: 12_288 });
    expect(a.updateSettings({ containerLimits: { memoryMb: null } }).containerLimits).toEqual({ cpus: 4, memoryMb: null });
    a.deleteStage("acme/app", "review");
    expect(a.getRepo("acme/app").stages.map((s) => s.id)).toEqual(["checks"]);
  });

  it("rejects invalid changes without saving anything", () => {
    const { admin: a, config } = admin();
    a.addRepo({ repo: "acme/app" });
    expect(() => a.addRepo({ repo: "acme/app" })).toThrow(/already configured/);
    expect(() => a.replaceStages("acme/app", [cmd("a", 1), cmd("a", 2)])).toThrow(/used twice/);
    expect(() => a.updateSettings({ onFailure: "explode" })).toThrow();
    expect(() => a.updateRepo("acme/app", { mergeMethod: "yolo" })).toThrow();
    expect(config.repo("acme/app")?.stages).toEqual([]);
    expect(() => a.getStage("acme/app", "nope")).toThrow(/no stage/);
  });

  it("persists across restarts", () => {
    const { admin: a, dir } = admin();
    a.addRepo({ repo: "acme/app", env: { DATABASE_URL: "postgresql://x/y" } });
    const reloaded = new ConfigStore(path.join(dir, "config.json"));
    expect(reloaded.repo("acme/app")?.env).toEqual({ DATABASE_URL: "postgresql://x/y" });
  });
});

describe("environment for pull request code", () => {
  it("is an allowlist: no tokens, plus the repository env with ${REVIEWBOT_*} expanded", () => {
    process.env.GH_TOKEN = "ghp_secret_value";
    const env = commandEnv(
      {
        env: loadEnv({}),
        repo: { env: { DATABASE_URL: "postgresql://db/app_${REVIEWBOT_STAGE}", OTHER: "${HOME}", PORT: "31${REVIEWBOT_SLOT}0" } } as never,
        stage: { id: "e2e" } as never,
        job: { repo: "acme/app", number: 3, sha: "abc", baseSha: "def", mergeSha: "m", slot: 2 },
      },
      "/work/tree",
      { env: { NODE_ENV: "production" } }
    );
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env).toMatchObject({ DATABASE_URL: "postgresql://db/app_e2e", OTHER: "${HOME}", PORT: "3120", NODE_ENV: "production", REVIEWBOT_PR: "3", REVIEWBOT_SLOT: "2", REVIEWBOT_WORKSPACE: "/work/tree", CI: "true" });
    expect(expandVars("${REVIEWBOT_NOPE}", {})).toBe("${REVIEWBOT_NOPE}");
  });

  it("names the test merge, the list of the files it changes and the repository's cache folder", () => {
    const env = commandEnv(
      {
        env: { ...loadEnv({}), workDir: "/work" },
        repo: { env: { NEXT_CACHE: "${REVIEWBOT_CACHE_DIR}/slot-${REVIEWBOT_SLOT}/next" } } as never,
        stage: { id: "build" } as never,
        job: { repo: "Acme/App", number: 3, sha: "abc", baseSha: "def", mergeSha: "m3rge", slot: 1 },
      },
      "/work/worktrees/acme-app-3-abc",
      { env: {} }
    );
    const cache = path.join("/work", "cache", "repos", "acme", "app");
    expect(env).toMatchObject({
      REVIEWBOT_BASE_SHA: "def",
      REVIEWBOT_MERGE_SHA: "m3rge",
      REVIEWBOT_CHANGED_FILES: "/work/worktrees/acme-app-3-abc.changed-files",
      REVIEWBOT_CACHE_DIR: cache,
      NEXT_CACHE: `${cache}/slot-1/next`,
    });
  });

  it("carries the stage's process tag, which neither the repository env nor a step's env replaces", () => {
    const env = commandEnv(
      {
        env: loadEnv({}),
        repo: { env: { REVIEWBOT_PROCESS: "repo" } } as never,
        stage: { id: "e2e-1" } as never,
        job: { repo: "acme/app", number: 3, sha: "abc", baseSha: "def", mergeSha: "m", slot: 0 },
        processTag: "0:run-1:e2e-1",
      },
      "/work/tree",
      { env: { REVIEWBOT_PROCESS: "step" } }
    );
    expect(env.REVIEWBOT_PROCESS).toBe("0:run-1:e2e-1");
  });

  it("expands the numbered ports in step env, each a port of the run's slot", () => {
    const env = commandEnv(
      {
        env: loadEnv({}),
        repo: { env: { PORT: "${REVIEWBOT_PORT}" } } as never,
        stage: { id: "e2e-2" } as never,
        job: { repo: "acme/app", number: 3, sha: "abc", baseSha: "def", mergeSha: "m", slot: 2 },
      },
      "/work/tree",
      { env: { PORT: "${REVIEWBOT_PORT_2}", APP_URL: "http://localhost:${REVIEWBOT_PORT_9}", LAST: "${REVIEWBOT_PORT_10}" } }
    );
    expect(env).toMatchObject({ PORT: "30022", APP_URL: "http://localhost:30029", REVIEWBOT_PORT: "30020", REVIEWBOT_PORT_2: "30022" });
    // Only the ports of the slot exist: an unknown placeholder stays as written.
    expect(env.LAST).toBe("${REVIEWBOT_PORT_10}");
  });
});

describe("parallel runs setting", () => {
  const file = (content?: unknown) => {
    const f = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-par-")), "config.json");
    if (content !== undefined) writeFileSync(f, JSON.stringify(content));
    return f;
  };

  it("a new configuration checks 5 pull requests at a time", () => {
    const f = file();
    expect(new ConfigStore(f).get().settings.maxParallelRuns).toBe(5);
    expect(JSON.parse(readFileSync(f, "utf8")).settings.maxParallelRuns).toBe(5);
    expect(parseConfig({}).settings.maxParallelRuns).toBe(5);
  });

  it("a configuration saved before the setting existed keeps one at a time, and says so in the file", () => {
    const f = file({ settings: { paused: false, historyLimit: 300 }, repos: [{ repo: "acme/app", env: { DATABASE_URL: "postgresql://db/app" } }] });
    const config = new ConfigStore(f).get();
    expect(config.settings.maxParallelRuns).toBe(1);
    expect(config.settings.historyLimit).toBe(300);
    expect(JSON.parse(readFileSync(f, "utf8")).settings.maxParallelRuns).toBe(1);
    // Also one without a settings block.
    expect(new ConfigStore(file({ repos: [] })).get().settings.maxParallelRuns).toBe(1);
  });

  it("a value that was chosen stays as it is, also after a restart", () => {
    const f = file({ settings: { maxParallelRuns: 3 } });
    const store = new ConfigStore(f);
    expect(store.get().settings.maxParallelRuns).toBe(3);
    store.update((c) => {
      c.settings.maxParallelRuns = 7;
    });
    expect(new ConfigStore(f).get().settings.maxParallelRuns).toBe(7);
  });

  it("the shipped example gets a database per run and a port of its own", () => {
    const repo = parseConfig(example).repos[0];
    expect(repo.databases).toEqual([{ id: "main", kind: "postgresql", env: ["DATABASE_URL"] }]);
    const databaseEnv = { DATABASE_URL: `postgresql://reviewbot:reviewbot@reviewbot-postgresql:5432/${databaseName(repo.repo, 12, "main")}` };
    const env = commandEnv({ env: loadEnv({}), repo, stage: repo.stages[0], job: { repo: repo.repo, number: 12, sha: "a", baseSha: "b", mergeSha: "m", slot: 3 }, databaseEnv }, "/w", { env: {} });
    expect(env.DATABASE_URL).toBe("postgresql://reviewbot:reviewbot@reviewbot-postgresql:5432/rb_acme_shop_pr12_main");
    expect(env.PORT).toBe("30030");
    expect(env.BASE_URL).toBe("http://localhost:30030");
  });
});
