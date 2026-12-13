import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installProvider, providerModule } from "../src/ai/registry.js";
import type { Fetch } from "../src/ai/provider.js";
import { parseConfig, reviewStageSchema, settingsSchema, withProviderOrder } from "../src/config/schema.js";
import { ProviderCooldowns, providerCooldowns, DEFAULT_COOLDOWN_MS } from "../src/core/provider-cooldowns.js";
import { workflowHash } from "../src/core/retry.js";
import { loadEnv } from "../src/env.js";
import { apiReviewBatch } from "../src/stages/review/api-review.js";
import type { BatchResult } from "../src/stages/review/plan.js";
import { runReviewStage } from "../src/stages/review/review.js";
import type { StageContext } from "../src/stages/types.js";

/**
 * The review order: a batch one provider could not review goes to the next one; a batch where one
 * requested changes never does (that would let ReviewBot ask on until someone approves).
 */

type Behavior = "approve" | "changes" | "limit" | "unread" | "declined";
/** What each fake provider does with each batch (by provider id, then batch index; default approve). */
let behavior: Record<string, Record<number, Behavior>> = {};
/** Every call, as `<provider id>:<batch index>`, in order. */
let calls: string[] = [];
/** The model of every call, as `<provider id>:<model>`. */
let models: string[] = [];

if (!providerModule("test-order")) {
  installProvider({
    kind: "test-order",
    label: "Test order",
    order: 1003,
    description: "A fake reviewer with its own tools, scripted per batch.",
    defaultModel: "m",
    address: "none",
    needsKey: false,
    keyHint: "None.",
    maxOutputTokens: false,
    batchMemoryMb: 1,
    tools: async () => ({
      reviewBatch: async ({ provider, batch, model }): Promise<BatchResult> => {
        calls.push(`${provider.id}:${batch.index}`);
        models.push(`${provider.id}:${model}`);
        const what = behavior[provider.id]?.[batch.index] ?? "approve";
        if (what === "limit") return { batch, fullyRead: false, review: { verdict: "not_reviewed", blockingIssues: 0, summary: "usage limit", comments: [] }, unavailable: { reason: "usage limit", retryAfterMs: 60_000 } };
        if (what === "declined") return { batch, fullyRead: true, review: { verdict: "not_reviewed", blockingIssues: 0, summary: "read it all, but answered not_reviewed", comments: [] } };
        if (what === "unread") return { batch, fullyRead: false, review: { verdict: "approve", blockingIssues: 0, summary: "left lines unread", comments: [] } };
        if (what === "changes") return { batch, fullyRead: true, review: { verdict: "request_changes", blockingIssues: 1, summary: "a bug", comments: [{ path: batch.files[0], line: 1, severity: "high", body: "A bug" }] } };
        return { batch, fullyRead: true, review: { verdict: "approve", blockingIssues: 0, summary: "ok", comments: [] } };
      },
    }),
  });
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const repo = { root: "", tree: "", baseSha: "", headSha: "" };

beforeAll(() => {
  // The bot's clone, where the review reads the change (repos/<owner>/<name> under the work dir).
  const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-order-"));
  const tree = path.join(root, "repos", "acme", "app");
  mkdirSync(tree, { recursive: true });
  repo.root = root;
  git(tree, "init", "-q");
  git(tree, "config", "user.email", "t@example.com");
  git(tree, "config", "user.name", "t");
  git(tree, "config", "core.autocrlf", "false");
  writeFileSync(path.join(tree, "README.md"), "x\n");
  git(tree, "add", ".");
  git(tree, "commit", "-qm", "base");
  repo.baseSha = git(tree, "rev-parse", "HEAD");
  for (const f of ["a.ts", "b.ts", "c.ts"]) writeFileSync(path.join(tree, f), Array.from({ length: 120 }, (_, i) => `export const ${f[0]}${i} = ${i};`).join("\n") + "\n");
  git(tree, "add", ".");
  git(tree, "commit", "-qm", "change");
  repo.headSha = git(tree, "rev-parse", "HEAD");
  repo.tree = tree;
});

beforeEach(() => {
  behavior = {};
  calls = [];
  models = [];
  for (const c of providerCooldowns.list()) providerCooldowns.clear(c.id);
});

const providers = [
  { id: "first", name: "First", kind: "test-order", model: "m1" },
  { id: "second", name: "Second", kind: "test-order", model: "m2" },
];

/** Reviews the change (one batch a file, a.ts b.ts c.ts), one batch at a time so the order of calls is fixed. */
async function review(stageFields: Record<string, unknown> = {}, order = ["first", "second"], tree = repo.tree) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-order-data-"));
  const settings = settingsSchema.parse({ aiProviders: providers, aiProviderOrder: order, maxParallelBatches: 1 });
  const log: string[] = [];
  const ctx = {
    env: { ...loadEnv({}), dataDir: dir, workDir: repo.root, dropPrivileges: false },
    repo: { repo: "acme/app", baseBranch: "main" },
    settings,
    job: { repo: "acme/app", number: 7, sha: repo.headSha, baseSha: repo.baseSha, mergeSha: repo.headSha, slot: 0 },
    tree,
    signal: new AbortController().signal,
    log: (text: string) => void log.push(text),
    progress: async () => undefined,
    detail: () => undefined,
    aiKey: () => undefined,
    redact: (t: string) => t,
  } as unknown as StageContext;
  const stage = { ...reviewStageSchema.parse({ id: "review", kind: "ai-review", batchLines: 200, lockfileCheck: false, ...stageFields }), group: 1 };
  const outcome = await runReviewStage(ctx, stage);
  return { outcome, log: log.join("") };
}

describe("where the review reads the change", () => {
  it("from the bot's clone by the commit ids, never through the pull request's tree and its .git", async () => {
    // The step's code made the tree a repository of its own: another HEAD, an external diff command.
    const tree = mkdtempSync(path.join(os.tmpdir(), "reviewbot-order-evil-"));
    const marker = path.join(tree, "pwned");
    git(tree, "init", "-q");
    const command = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`.replace(/\\/g, "/");
    git(tree, "config", "diff.external", command);
    git(tree, "config", "core.fsmonitor", command);
    const { outcome } = await review({}, ["first"], tree);
    expect(outcome.state).toBe("success");
    expect(outcome.batches!.map((b) => b.batch.files)).toEqual([["a.ts"], ["b.ts"], ["c.ts"]]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the review order", () => {
  it("the first provider reviews every batch while it can", async () => {
    const { outcome } = await review();
    expect(outcome.state).toBe("success");
    expect(calls.sort()).toEqual(["first:1", "first:2", "first:3"]);
    expect(outcome.batches!.map((b) => b.provider)).toEqual(["first", "first", "first"]);
  });

  it("a batch the first provider cannot review for a limit goes to the next one, and later batches skip it while it cools down", async () => {
    behavior = { first: { 2: "limit" } };
    const { outcome, log } = await review();
    expect(outcome.state).toBe("success");
    // Batch 1 kept its review; batch 3 never asked the provider that hit the limit.
    expect(calls.sort()).toEqual(["first:1", "first:2", "second:2", "second:3"]);
    expect(outcome.batches!.map((b) => b.provider)).toEqual(["first", "second", "second"]);
    expect(outcome.batches![1].handedOver).toEqual([{ provider: "first", reason: "usage limit" }]);
    expect(outcome.batches![2].handedOver![0].reason).toMatch(/^limited until/);
    expect(providerCooldowns.get("first")).not.toBeNull();
    expect(providerCooldowns.get("second")).toBeNull();
    expect(log).toMatch(/handing it to Second/);
  });

  it("a batch the first provider did not fully read goes to the next one, without a cooldown", async () => {
    behavior = { first: { 1: "unread" } };
    const { outcome } = await review();
    expect(outcome.state).toBe("success");
    expect(calls.sort()).toEqual(["first:1", "first:2", "first:3", "second:1"]);
    expect(providerCooldowns.get("first")).toBeNull();
  });

  it("a batch the first provider read in full but answered not_reviewed goes to the next one", async () => {
    behavior = { first: { 3: "declined" } };
    const { outcome } = await review();
    expect(outcome.state).toBe("success");
    expect(calls.sort()).toEqual(["first:1", "first:2", "first:3", "second:3"]);
    expect(outcome.batches![2].provider).toBe("second");
  });

  it("requested changes never go to another provider", async () => {
    behavior = { first: { 2: "changes" }, second: { 2: "approve" } };
    const { outcome } = await review();
    expect(outcome.state).toBe("failure");
    expect(calls.sort()).toEqual(["first:1", "first:2", "first:3"]);
    expect(outcome.review!.comments).toEqual([{ path: "b.ts", line: 1, severity: "high", body: "A bug" }]);
  });

  it("when no provider can review a batch, the review is incomplete: an error, never a merge", async () => {
    behavior = { first: { 1: "limit" }, second: { 1: "limit" } };
    const { outcome } = await review();
    expect(outcome.state).toBe("error");
    expect(outcome.review!.verdict).toBe("not_reviewed");
    // The last provider is asked even while it cools down: no one else is left.
    expect(calls.sort()).toEqual(["first:1", "second:1", "second:2", "second:3"]);
  });

  it("a stage that names one provider uses only that one: no fallback", async () => {
    behavior = { second: { 1: "limit" } };
    const seen: string[] = [];
    const { outcome } = await review({ provider: "second", model: "stage-model" });
    seen.push(...calls);
    expect(outcome.state).toBe("error");
    expect(seen.every((c) => c.startsWith("second:"))).toBe(true);
  });

  it("a stage's model applies when it reviews with one provider, as with the default provider before; with several it is not used, and the log says so", async () => {
    await review({ model: "stage-model" }, ["first"]);
    expect(new Set(models)).toEqual(new Set(["first:stage-model"]));
    models = [];
    const { log } = await review({ model: "stage-model" });
    expect(new Set(models)).toEqual(new Set(["first:m1"]));
    expect(log).toMatch(/the stage's model stage-model is not used/);
  });

  it("providers that cannot run are left out; with none left the review cannot run", async () => {
    const { outcome, log } = await review({}, ["missing", "second"]);
    expect(outcome.state).toBe("success");
    expect(calls).toEqual(["second:1", "second:2", "second:3"]);
    expect(log).toMatch(/left out of the review order: AI provider "missing" does not exist/);
    const none = await review({}, []);
    expect(none.outcome.state).toBe("error");
    expect(none.outcome.description).toMatch(/review order names no AI provider/);
  });
});

describe("an API provider in the review order", () => {
  const provider = { id: "gpt", name: "Test API", kind: "test-api", model: "m", baseUrl: "", maxOutputTokens: 8192, reasoning: "" as const };
  const context = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-order-api-"));
    writeFileSync(path.join(dir, "batch.patch"), "diff --git a/a.ts b/a.ts\n+x\n");
    return {
      dir,
      ctx: { tree: dir, job: { repo: "acme/app", number: 1 }, repo: { baseBranch: "main" }, signal: new AbortController().signal, log: () => undefined, redact: (t: string) => t } as unknown as StageContext,
    };
  };

  it("with another provider left, a rate limit is not waited out: the batch is handed over after one request", async () => {
    const { dir, ctx } = context();
    let requests = 0;
    const fetchImpl: Fetch = async () => {
      requests += 1;
      return { ok: false, status: 429, text: async () => "slow down", headers: { get: () => "120" } };
    };
    const batch = { index: 1, files: ["a.ts"], estimatedLines: 2, patch: path.join(dir, "batch.patch"), lines: 2 };
    const result = await apiReviewBatch(ctx, { provider, key: "k", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1, canHandOver: true }, fetchImpl);
    expect(requests).toBe(1);
    expect(result.fullyRead).toBe(false);
    expect(result.unavailable).toMatchObject({ retryAfterMs: 120_000 });
    expect(result.unavailable!.reason).toMatch(/HTTP 429/);
  });

  it("any other failure is not a limit: no cooldown signal", async () => {
    const { dir, ctx } = context();
    const fetchImpl: Fetch = async () => ({ ok: false, status: 500, text: async () => "boom" });
    const batch = { index: 1, files: ["a.ts"], estimatedLines: 2, patch: path.join(dir, "batch.patch"), lines: 2 };
    const result = await apiReviewBatch(ctx, { provider, key: "k", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1, canHandOver: true }, fetchImpl);
    expect(result.fullyRead).toBe(false);
    expect(result.unavailable).toBeUndefined();
  });
});

describe("cooldowns", () => {
  it("last as long as the provider named, else the default, at most a day; a later end wins", () => {
    let now = 1_000_000;
    const c = new ProviderCooldowns(() => now);
    expect(c.mark("a", "limit").until).toBe(now + DEFAULT_COOLDOWN_MS);
    expect(c.mark("a", "limit", 1000).until).toBe(now + DEFAULT_COOLDOWN_MS);
    expect(c.mark("b", "limit", 10 * 24 * 3600_000).until).toBe(now + 24 * 3600_000);
    now += DEFAULT_COOLDOWN_MS;
    expect(c.get("a")).toBeNull();
    expect(c.list().map((x) => x.id)).toEqual(["b"]);
  });
});

describe("older configurations", () => {
  it("the default provider becomes the review order", () => {
    const config = parseConfig({ settings: { aiProviders: providers, defaultAiProvider: "second" } });
    expect(config.settings.aiProviderOrder).toEqual(["second"]);
    expect((config.settings as Record<string, unknown>).defaultAiProvider).toBeUndefined();
    expect(withProviderOrder({ defaultAiProvider: "x", aiProviderOrder: ["y"] })).toEqual({ aiProviderOrder: ["y"] });
    expect(withProviderOrder({ paused: true })).toEqual({ paused: true });
  });

  it("rejects an order that names a missing provider, names one twice or is empty", () => {
    expect(() => parseConfig({ settings: { aiProviders: providers, aiProviderOrder: ["first", "first"] } })).toThrow(/twice/);
    expect(() => parseConfig({ settings: { aiProviders: providers, aiProviderOrder: [] } })).toThrow(/review order is empty/);
  });

  it("the review order counts in the workflow hash", () => {
    const stage = reviewStageSchema.parse({ id: "review", kind: "ai-review" });
    const r = { repo: "acme/app", stages: [stage], databases: [], env: {} } as unknown as Parameters<typeof workflowHash>[0];
    const one = settingsSchema.parse({ aiProviders: providers, aiProviderOrder: ["first"] });
    const named = settingsSchema.parse({ aiProviders: providers, aiProviderOrder: ["second"] });
    const two = settingsSchema.parse({ aiProviders: providers, aiProviderOrder: ["first", "second"] });
    expect(workflowHash(r, one)).not.toBe(workflowHash(r, named));
    expect(workflowHash(r, one)).not.toBe(workflowHash(r, two));
  });
});
