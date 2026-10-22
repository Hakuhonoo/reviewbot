import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { KeyStore } from "../src/ai/keys.js";
import { discoverProviders, PROVIDERS, starterProviders } from "../src/ai/registry.js";
import { parseConfig, settingsSchema } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { runReviewStage } from "../src/stages/review/review.js";
import type { StageContext } from "../src/stages/types.js";
import { Updater } from "../src/updater/channel.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "reviewbot-providers-"));

/** A provider folder as a module author writes it (built JavaScript). */
function folder(dir: string, kind: string, fields: Record<string, unknown> = {}) {
  mkdirSync(path.join(dir, kind), { recursive: true });
  const module = { kind, label: `Label ${kind}`, order: 10, description: "d", defaultModel: "m", address: "none", needsKey: false, keyHint: "k", maxOutputTokens: true, ...fields };
  writeFileSync(
    path.join(dir, kind, "index.js"),
    `export const provider = { ...${JSON.stringify(module)}, complete: async () => ({ text: "{}", complete: true, finishReason: "stop" }) };\n`
  );
}

describe("AI provider folders", () => {
  it("every folder is a provider: adding one adds it, removing it removes it", async () => {
    const dir = tmp();
    expect(await discoverProviders(dir)).toEqual([]);
    folder(dir, "alpha", { order: 20 });
    folder(dir, "beta", { order: 10 });
    expect((await discoverProviders(dir)).map((p) => p.kind)).toEqual(["beta", "alpha"]);
    rmSync(path.join(dir, "alpha"), { recursive: true });
    expect((await discoverProviders(dir)).map((p) => p.kind)).toEqual(["beta"]);
    // Hidden and underscore folders are not providers.
    mkdirSync(path.join(dir, "_drafts"));
    mkdirSync(path.join(dir, ".cache"));
    expect((await discoverProviders(dir)).map((p) => p.kind)).toEqual(["beta"]);
  });

  it("a folder that is not a valid provider stops the start with a clear message", async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, "empty"));
    await expect(discoverProviders(dir)).rejects.toThrow(/"empty" has no index/);
    rmSync(path.join(dir, "empty"), { recursive: true });
    folder(dir, "named", { kind: "other" });
    await expect(discoverProviders(dir)).rejects.toThrow(/kind must be the folder name/);
    rmSync(path.join(dir, "named"), { recursive: true });
    mkdirSync(path.join(dir, "both"));
    writeFileSync(path.join(dir, "both", "index.js"), 'export const provider = { kind: "both", label: "B", order: 1, description: "d", defaultModel: "m", keyHint: "k" };\n');
    await expect(discoverProviders(dir)).rejects.toThrow(/exactly one of complete/);
  });

  it("a fresh configuration starts with the first installed provider that offers itself", async () => {
    const dir = tmp();
    folder(dir, "late", { order: 30, starter: { id: "late", name: "Late", model: "l" } });
    folder(dir, "plain", { order: 1 });
    folder(dir, "early", { order: 5, starter: { id: "early", name: "Early", model: "e", reasoning: "high" } });
    expect(starterProviders(await discoverProviders(dir))).toEqual([{ id: "early", name: "Early", kind: "early", model: "e", baseUrl: "", maxOutputTokens: 8192, reasoning: "high" }]);
    expect(starterProviders([])).toEqual([]);
  });

  it("the shipped folders are valid providers", () => {
    for (const p of PROVIDERS) expect(p.kind).toMatch(/^[a-z0-9][a-z0-9-]*$/);
  });
});

describe("a configured provider whose folder was removed", () => {
  const gone = { id: "old", name: "Old provider", kind: "removed-kind", model: "m" };

  it("still loads, so ReviewBot starts", () => {
    const config = parseConfig({ settings: { aiProviders: [gone], defaultAiProvider: "old" } });
    expect(config.settings.aiProviders[0].kind).toBe("removed-kind");
  });

  it("cannot be added again, or given to another provider; the list says it is not installed", () => {
    const dir = tmp();
    const config = new ConfigStore(path.join(dir, "config.json"));
    config.replace({ settings: { aiProviders: [gone, { id: "api", name: "API", kind: "test-api", model: "m" }], defaultAiProvider: "api" } });
    const admin = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), new KeyStore(path.join(dir, "keys.json")), new Updater(path.join(dir, "u"), config));
    expect(admin.listAiProviders().providers.find((p) => p.id === "old")?.installed).toBe(false);
    expect(admin.listAiProviders().kinds.map((k) => k.kind)).toContain("test-api");
    expect(() => admin.upsertAiProvider({ id: "new", name: "New", kind: "removed-kind", model: "m" })).toThrow(/not installed/);
    expect(() => admin.upsertAiProvider({ id: "api", name: "API", kind: "removed-kind", model: "m" })).toThrow(/not installed/);
    // Changing anything else of the configured one is fine.
    expect(() => admin.upsertAiProvider({ ...gone, name: "Renamed" })).not.toThrow();
    expect(() => admin.updateSettings({ aiProviders: [...config.get().settings.aiProviders, { id: "x", name: "X", kind: "nope", model: "m" }] })).toThrow(/not installed/);
  });

  it("a review stage that uses it is an error, never a merge", async () => {
    const dir = tmp();
    const ctx = {
      env: { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false },
      settings: settingsSchema.parse({ aiProviders: [gone], defaultAiProvider: "old" }),
      aiKey: () => undefined,
    } as unknown as StageContext;
    const outcome = await runReviewStage(ctx, { id: "review", kind: "ai-review", mode: "async", enabled: true, provider: "", model: "", instructions: "", batchLines: 1500, skip: [], lockfileCheck: false, timeoutMinutes: 1 });
    expect(outcome).toMatchObject({ state: "error" });
    expect(outcome.description).toMatch(/"removed-kind", which is not installed/);
  });
});
