import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { KeyStore } from "../src/ai/keys.js";
import { concurrencyRisks, groupStages, parseConfig, pruneSharing, sharingReport, stageSchema, type AcknowledgedSharing, type Stage } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import type { Updater } from "../src/updater/channel.js";

const cmd = (id: string, mode: "sync" | "async" = "async", databases: Record<string, string> = {}) =>
  stageSchema.parse({ id, kind: "command", mode, databases, steps: [{ name: "x", run: "true" }] });
/** Stages as the configuration holds them: in groups, from their old modes. */
const gs = (stages: Parameters<typeof groupStages>[0]): Stage[] => groupStages(stages) as Stage[];
const group = (g: Partial<AcknowledgedSharing> & { stages: string[] }): AcknowledgedSharing => ({ name: "", worktree: false, databases: [], repoEnv: false, reason: "", ...g });
const DBS = [
  { id: "main", kind: "postgresql" as const, env: ["DATABASE_URL"] },
  { id: "control", kind: "postgresql" as const, env: ["CONTROL_DATABASE_URL"] },
];

/** A web app pipeline: two groups of parallel stages, 13 pairs, all checked. */
const APP: Stage[] = gs([
  cmd("setup", "sync"),
  cmd("typecheck"),
  cmd("lint"),
  cmd("vitest-unit"),
  cmd("build", "sync"),
  ...["vitest-integration-1", "vitest-integration-2", "e2e-1", "e2e-2", "e2e-3"].map((id) => cmd(id, "async", { main: "own", control: "own" })),
]);
const APP_GROUPS = [
  group({ name: "Static checks", stages: ["typecheck", "lint", "vitest-unit"], worktree: true, databases: ["main", "control"], reason: "read-only, own cache files" }),
  group({ name: "Integration and e2e shards", stages: ["vitest-integration-1", "vitest-integration-2", "e2e-1", "e2e-2", "e2e-3"], worktree: true, reason: "own databases and folders" }),
];

describe("acknowledged sharing of parallel stages", () => {
  it("keeps every checked pair quiet and says which group covers how many", () => {
    expect(concurrencyRisks(APP, DBS)).toHaveLength(13);
    const report = sharingReport(APP, DBS, APP_GROUPS);
    expect(report.risks).toEqual([]);
    expect(report.acknowledged.map((g) => [g.name, g.pairs.length])).toEqual([
      ["Static checks", 3],
      ["Integration and e2e shards", 10],
    ]);
    expect(report.acknowledged[0].pairs).toContain("typecheck and lint");
    expect(report.acknowledged[0].reason).toBe("read-only, own cache files");
  });

  it("a new stage in no group warns again, also next to the stages of a group", () => {
    const risks = concurrencyRisks(gs([...APP, cmd("e2e-4", "async", { main: "own", control: "own" })]), DBS, APP_GROUPS);
    expect(risks).toEqual([
      "vitest-integration-1 and e2e-4 can run at the same time and share the worktree",
      "vitest-integration-2 and e2e-4 can run at the same time and share the worktree",
      "e2e-1 and e2e-4 can run at the same time and share the worktree",
      "e2e-2 and e2e-4 can run at the same time and share the worktree",
      "e2e-3 and e2e-4 can run at the same time and share the worktree",
    ]);
  });

  it("a database a pair newly shares warns, naming what is acknowledged already", () => {
    const dbs = [...DBS, { id: "analytics", kind: "postgresql" as const, env: ["ANALYTICS_URL"] }];
    expect(concurrencyRisks(APP.map((s) => (s.id.startsWith("vitest-integration") || s.id.startsWith("e2e") ? { ...cmd(s.id, "async", { main: "own", control: "own", analytics: "own" }), group: s.group } : s)), dbs, APP_GROUPS)).toEqual([
      "typecheck and lint can run at the same time and share the database analytics (the worktree and the databases main, control acknowledged in Static checks)",
      "typecheck and vitest-unit can run at the same time and share the database analytics (the worktree and the databases main, control acknowledged in Static checks)",
      "lint and vitest-unit can run at the same time and share the database analytics (the worktree and the databases main, control acknowledged in Static checks)",
    ]);
  });

  it("only pairs inside one group: two stages of different groups still warn", () => {
    const stages = gs([cmd("a"), cmd("b"), cmd("c")]);
    const groups = [group({ stages: ["a", "b"], worktree: true, repoEnv: true })];
    expect(concurrencyRisks(stages, [], groups)).toEqual([
      "a and c can run at the same time and share the worktree and the database",
      "b and c can run at the same time and share the worktree and the database",
    ]);
    // The repository env's database is acknowledged on its own: without it the worktree alone is not enough.
    expect(concurrencyRisks(gs([cmd("a"), cmd("b")]), [], [group({ stages: ["a", "b"], worktree: true })])).toEqual(["a and b can run at the same time and share the database (same repository env) (the worktree acknowledged in a, b)"]);
  });

  it("validates the groups with the rest of the configuration", () => {
    const repo = (acknowledgedSharing: unknown[], stages = [cmd("a"), cmd("b")]) => ({ repos: [{ repo: "acme/app", databases: DBS, stages, acknowledgedSharing }] });
    expect(parseConfig(repo([{ name: "ok", stages: ["a", "b"], worktree: true, databases: ["main"] }])).repos[0].acknowledgedSharing[0]).toMatchObject({ name: "ok", repoEnv: false, reason: "" });
    expect(() => parseConfig(repo([{ stages: ["a", "nope"], worktree: true }]))).toThrow(/acknowledged sharing 1 names stage "nope", which does not exist/);
    expect(() => parseConfig(repo([{ name: "x", stages: ["a", "b"], databases: ["cache"] }]))).toThrow(/acknowledged sharing "x" names database "cache", which does not exist/);
    expect(() => parseConfig(repo([{ stages: ["a", "b"] }]))).toThrow(/acknowledges nothing/);
    expect(() => parseConfig(repo([{ stages: ["a", "a"], worktree: true }]))).toThrow(/names a stage twice/);
    expect(() => parseConfig(repo([{ stages: ["a"], worktree: true }]))).toThrow();
  });

  it("stages and databases that went leave the groups; a group left with one stage or nothing to share goes", () => {
    const groups = [group({ name: "g1", stages: ["a", "b", "c"], worktree: true, databases: ["main"] }), group({ name: "g2", stages: ["b", "c"], databases: ["control"] })];
    expect(pruneSharing({ stages: gs([cmd("a"), cmd("b")]), databases: [DBS[0]], acknowledgedSharing: groups })).toEqual([group({ name: "g1", stages: ["a", "b"], worktree: true, databases: ["main"] })]);
  });
});

describe("acknowledged sharing through the admin API (MCP and UI)", () => {
  function admin() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-sharing-"));
    const config = new ConfigStore(path.join(dir, "config.json"));
    const a = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), new KeyStore(path.join(dir, "keys.json")), {} as Updater);
    a.addRepo({ repo: "acme/app", stages: [cmd("a"), cmd("b"), cmd("c")] });
    return { a, config };
  }

  it("list_stages, get_repo and list_repos show the warnings left and the groups with their pairs", () => {
    const { a } = admin();
    expect(a.listStages("acme/app").risks).toHaveLength(3);
    a.updateRepo("acme/app", { acknowledgedSharing: [{ name: "ab", stages: ["a", "b"], worktree: true, repoEnv: true, reason: "checked" }] });
    const listed = a.listStages("acme/app");
    expect(listed.risks).toEqual(["a and c can run at the same time and share the worktree and the database", "b and c can run at the same time and share the worktree and the database"]);
    expect(listed.acknowledged).toEqual([{ name: "ab", reason: "checked", stages: ["a", "b"], pairs: ["a and b"] }]);
    expect(a.getRepo("acme/app")).toMatchObject({ risks: listed.risks, acknowledged: listed.acknowledged, acknowledgedSharing: [{ name: "ab" }] });
    expect(a.listRepos()[0]).toMatchObject({ risks: listed.risks, acknowledged: listed.acknowledged });
    expect(a.getConfig().risks["acme/app"]).toEqual(listed.risks);
  });

  it("delete_stage and replace_stages take removed stages out of the groups; update_repo refuses unknown ids sent with the groups", () => {
    const { a, config } = admin();
    a.updateRepo("acme/app", { acknowledgedSharing: [{ name: "abc", stages: ["a", "b", "c"], worktree: true, repoEnv: true }] });
    a.deleteStage("acme/app", "c");
    expect(config.repo("acme/app")!.acknowledgedSharing[0].stages).toEqual(["a", "b"]);
    const replaced = a.replaceStages("acme/app", [cmd("a"), cmd("d")]);
    expect(config.repo("acme/app")!.acknowledgedSharing).toEqual([]);
    expect(replaced.risks).toEqual(["a and d can run at the same time and share the worktree and the database"]);
    expect(() => a.updateRepo("acme/app", { acknowledgedSharing: [{ stages: ["a", "zz"], worktree: true }] })).toThrow(/stage "zz"/);
    // upsert_stage returns them too.
    expect(a.upsertStage("acme/app", cmd("e")).risks).toHaveLength(3);
  });
});
