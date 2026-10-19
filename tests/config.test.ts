import { KeyStore } from "../src/ai/keys.js";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { Updater } from "../src/updater/channel.js";
import { concurrencyRisks, DEFAULT_AI_PROVIDERS, parseConfig, stageSchema, type Stage } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { commandEnv, expandVars } from "../src/stages/command.js";
import { loadEnv } from "../src/env.js";
import example from "../examples/node-app.json" with { type: "json" };

const cmd = (id: string, mode: "sync" | "async", workspace: "shared" | "own" = "shared") =>
  stageSchema.parse({ id, mode, kind: "command", workspace, steps: [{ name: "x", run: "true" }] });
const review = (id: string, mode: "sync" | "async") => stageSchema.parse({ id, mode, kind: "ai-review" });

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
    expect(config.settings).toMatchObject({ onFailure: "finish", defaultAiProvider: DEFAULT_AI_PROVIDERS[0]?.id ?? "", mergeEnabled: true });
    expect(config.settings.aiProviders).toEqual(DEFAULT_AI_PROVIDERS);
    expect(config.repos[0]).toMatchObject({ baseBranch: "main", merge: true, stages: [] });
    expect(() => parseConfig({ repos: [{ repo: "acme/app" }, { repo: "ACME/app" }] })).toThrow(/listed twice/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [cmd("a", "sync"), cmd("a", "async")] }] })).toThrow(/used twice/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [{ id: "r", kind: "ai-review", skip: ["("] }] }] })).toThrow(/invalid skip pattern/);
    expect(() => parseConfig({ repos: [{ repo: "not a repo" }] })).toThrow(/owner\/name/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [{ id: "Bad Id", kind: "command", steps: [{ name: "x", run: "y" }] }] }] })).toThrow();
  });

  it("the shipped example is valid and runs checks and review (async) together, e2e (sync) after them", () => {
    const config = parseConfig(example);
    const stages = config.repos[0].stages;
    expect(stages.map((s) => `${s.id}:${s.kind}:${s.mode}`)).toEqual(["checks:command:async", "review:ai-review:async", "e2e:command:sync"]);
    expect(concurrencyRisks(stages)).toEqual([]);
  });

  it("warns about command stages that can run at the same time on shared resources", () => {
    const risky: Stage[] = [cmd("unit", "async"), cmd("e2e", "async"), review("review", "async")];
    expect(concurrencyRisks(risky)).toEqual(["unit and e2e can run at the same time and share the worktree and the database"]);
    expect(concurrencyRisks([cmd("unit", "async"), cmd("e2e", "async", "own")])).toEqual(["unit and e2e can run at the same time and share the database (same repository env)"]);
    // A sync stage runs alone, and it separates the async groups before and after it.
    expect(concurrencyRisks([cmd("unit", "async"), cmd("e2e", "sync")])).toEqual([]);
    expect(concurrencyRisks([cmd("a", "sync"), cmd("b", "async")])).toEqual([]);
    expect(concurrencyRisks([cmd("a", "async"), cmd("b", "sync"), cmd("c", "async")])).toEqual([]);
    expect(concurrencyRisks([cmd("a", "sync"), cmd("b", "async"), cmd("c", "async")])).toHaveLength(1);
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
    expect(a.getSettings()).toMatchObject({ paused: true, onFailure: "finish", defaultAiProvider: DEFAULT_AI_PROVIDERS[0]?.id ?? "" });
    a.deleteStage("acme/app", "review");
    expect(a.getRepo("acme/app").stages.map((s) => s.id)).toEqual(["checks"]);
  });

  it("rejects invalid changes without saving anything", () => {
    const { admin: a, config } = admin();
    a.addRepo({ repo: "acme/app" });
    expect(() => a.addRepo({ repo: "acme/app" })).toThrow(/already configured/);
    expect(() => a.replaceStages("acme/app", [cmd("a", "sync"), cmd("a", "sync")])).toThrow(/used twice/);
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
        repo: { env: { DATABASE_URL: "postgresql://db/app_${REVIEWBOT_STAGE}", OTHER: "${HOME}" } } as never,
        stage: { id: "e2e" } as never,
        job: { repo: "acme/app", number: 3, sha: "abc", baseSha: "def", mergeSha: "m" },
      },
      "/work/tree",
      { env: { NODE_ENV: "production" } }
    );
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env).toMatchObject({ DATABASE_URL: "postgresql://db/app_e2e", OTHER: "${HOME}", NODE_ENV: "production", REVIEWBOT_PR: "3", REVIEWBOT_WORKSPACE: "/work/tree", CI: "true" });
    expect(expandVars("${REVIEWBOT_NOPE}", {})).toBe("${REVIEWBOT_NOPE}");
  });
});
