import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { Updater } from "../src/updater/channel.js";
import { KeyStore } from "../src/ai/keys.js";
import { RateLimited, extractJson, retryAfterMs, type Fetch } from "../src/ai/provider.js";
import { aiProviderSchema, parseConfig, settingsSchema, type AiProvider } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { complete } from "../src/ai/registry.js";
import { TEST_API } from "./setup.js";
import { apiReviewBatch, guidance } from "../src/stages/review/api-review.js";
import { readTreeFile, treeEntryExists } from "../src/stages/review/tree-file.js";
import { mkdirSync, symlinkSync } from "node:fs";
import { runReviewStage } from "../src/stages/review/review.js";
import type { StageContext } from "../src/stages/types.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "reviewbot-ai-"));
/** A provider of the fake HTTP API kind (tests/setup.ts). */
const provider = (patch: Partial<AiProvider> = {}): AiProvider => aiProviderSchema.parse({ id: "gpt", name: "Test API", kind: "test-api", model: "gpt-test", ...patch });

/** A fake HTTP API: records the requests, answers with `answer(request)`. */
function fakeApi(answer: (req: { url: string; headers: Record<string, string>; body: Record<string, unknown> }) => { status?: number; json: unknown; headers?: Record<string, string> }) {
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    const req = { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
    requests.push(req);
    const { status = 200, json, headers = {} } = answer(req);
    return { ok: status < 400, status, text: async () => JSON.stringify(json), headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetchImpl, requests };
}

const CHECKPOINT_LINE = /^### CHECKPOINT \d+ ([0-9a-f]+) ###$/gm;
const tokensIn = (text: string) => [...text.matchAll(CHECKPOINT_LINE)].map((m) => m[1]);

/** The user message of an OpenAI-style request, and the checkpoint tokens a model would see in it. */
function seen(body: Record<string, unknown>) {
  const user = (body.messages as { role: string; content: string }[]).find((m) => m.role === "user")!.content;
  return { user, tokens: tokensIn(user) };
}

/**
 * What a server that cut the prompt to fit its context delivers: llama.cpp keeps the start and the
 * end and drops the middle; others drop the end. The model can only return what it saw.
 */
const cutMiddle = (user: string) => {
  const lines = user.split("\n");
  return [...lines.slice(0, Math.floor(lines.length / 3)), ...lines.slice(Math.floor((2 * lines.length) / 3))].join("\n");
};
const cutEnd = (user: string) => user.slice(0, Math.floor(user.length * 0.8));

const openAiAnswer = (content: unknown, finish = "stop") => ({ json: { choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) }, finish_reason: finish }] } });

function context(dir: string, logs: string[] = []): StageContext {
  return {
    env: { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false },
    repo: { repo: "acme/app", baseBranch: "main" },
    settings: settingsSchema.parse({}),
    job: { repo: "acme/app", number: 7, sha: "head", baseSha: "base", mergeSha: "merge", slot: 0 },
    tree: dir,
    signal: new AbortController().signal,
    log: (t: string) => logs.push(t),
    progress: async () => undefined,
    detail: () => undefined,
    aiKey: () => undefined,
    redact: (t: string) => t.split("sk-secret-key").join("[redacted]"),
  } as unknown as StageContext;
}

function batchFile(dir: string, lines: string[]) {
  const patch = path.join(dir, "batch-1.patch");
  writeFileSync(patch, lines.join("\n"));
  return { index: 1, files: ["src/a.ts"], estimatedLines: lines.length, patch, lines: lines.length };
}

describe("AI provider configuration", () => {
  it("rejects a provider without the address its kind requires, a missing default and a stage with an unknown provider", () => {
    const local = { id: "local", name: "Local", kind: "test-local", model: "m" };
    expect(() => parseConfig({ settings: { aiProviders: [local], aiProviderOrder: ["local"] } })).toThrow(/needs its address/);
    expect(() => parseConfig({ settings: { aiProviderOrder: ["nope"] } })).toThrow(/review order names AI provider "nope", which does not exist/);
    expect(() => parseConfig({ repos: [{ repo: "acme/app", stages: [{ id: "r", kind: "ai-review", provider: "gpt" }] }] })).toThrow(/uses AI provider "gpt"/);
  });
});

describe("stored API keys", () => {
  it("are write-only: only whether one is set and its last four characters come back", () => {
    const keys = new KeyStore(path.join(tmp(), "ai-keys.json"));
    expect(keys.info("gpt")).toEqual({ set: false, hint: "" });
    keys.set("gpt", "sk-proj-abcdef123456");
    expect(keys.info("gpt")).toEqual({ set: true, hint: "3456" });
    expect(keys.values()).toEqual(["sk-proj-abcdef123456"]);
    expect(() => keys.set("gpt", "two words")).toThrow(/no spaces/);
    // A short key would not be redacted, so it is not stored.
    expect(() => keys.set("gpt", "abc123")).toThrow(/at least 8/);
    keys.set("gpt", "");
    expect(keys.info("gpt").set).toBe(false);
  });

  it("the admin lists providers without keys, and refuses to remove the default or a used provider", () => {
    const dir = tmp();
    const config = new ConfigStore(path.join(dir, "config.json"));
    const keys = new KeyStore(path.join(dir, "ai-keys.json"));
    const admin = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), keys, new Updater(path.join(dir, "updater"), config));
    admin.upsertAiProvider({ id: "gpt", name: "Test API", kind: "test-api", model: "gpt-test" });
    admin.upsertAiProvider({ id: "other", name: "Other", kind: "test-api", model: "m" });
    admin.setDefaultAiProvider("other");
    admin.setAiProviderKey("gpt", "sk-proj-abcdef123456");
    const listed = JSON.stringify(admin.listAiProviders());
    expect(listed).not.toContain("sk-proj-abcdef123456");
    expect(admin.listAiProviders().providers.find((p) => p.id === "gpt")).toMatchObject({ installed: true, key: { set: true, hint: "3456" } });
    expect(() => admin.deleteAiProvider("other")).toThrow(/review order/);
    admin.addRepo({ repo: "acme/app", stages: [{ id: "review", kind: "ai-review", provider: "gpt" }] });
    expect(() => admin.deleteAiProvider("gpt")).toThrow(/used by acme\/app review/);
    expect(() => admin.setAiProviderKey("nope", "x")).toThrow(/No AI provider/);
    admin.updateRepo("acme/app", { stages: [] });
    admin.deleteAiProvider("gpt");
    expect(keys.info("gpt").set).toBe(false);
  });

  it("a provider's reasoning level is one its kind takes, and the API gets it", async () => {
    const dir = tmp();
    const config = new ConfigStore(path.join(dir, "config.json"));
    const keys = new KeyStore(path.join(dir, "ai-keys.json"));
    const admin = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), keys, new Updater(path.join(dir, "updater"), config));
    const gpt = { id: "gpt", name: "Test API", kind: "test-api", model: "gpt-test" };
    expect(admin.upsertAiProvider(gpt).providers.find((p) => p.id === "gpt")).toMatchObject({ reasoning: "" });
    expect(admin.upsertAiProvider({ ...gpt, reasoning: "high" }).providers.find((p) => p.id === "gpt")).toMatchObject({ reasoning: "high" });
    expect(() => admin.upsertAiProvider({ ...gpt, reasoning: "max" })).toThrow(/takes the reasoning levels low, high/);
    expect(() => admin.upsertAiProvider({ ...gpt, reasoning: "huge" })).toThrow();
    expect(() => admin.upsertAiProvider({ id: "local", name: "Local", kind: "test-local", model: "m", baseUrl: "http://localhost:1/v1", reasoning: "low" })).toThrow(/has no reasoning level/);
    expect(config.get().settings.aiProviders.find((p) => p.id === "gpt")?.reasoning).toBe("high");
    expect(admin.listAiProviders().kinds.find((k) => k.kind === "test-api")?.reasoning).toEqual(["low", "high"]);

    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: Fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }) };
    };
    const provider = config.get().settings.aiProviders.find((p) => p.id === "gpt")!;
    await complete({ provider, key: "k", model: "gpt-test", system: "s", user: "u" }, fetchImpl);
    await complete({ provider: { ...provider, reasoning: "" }, key: "k", model: "gpt-test", system: "s", user: "u" }, fetchImpl);
    expect(bodies[0].reasoning_effort).toBe("high");
    expect(bodies[1].reasoning_effort).toBeUndefined();
  });

  it("a stored key never follows a provider to another kind or address", () => {
    const dir = tmp();
    const config = new ConfigStore(path.join(dir, "config.json"));
    const keys = new KeyStore(path.join(dir, "ai-keys.json"));
    const admin = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), keys, new Updater(path.join(dir, "updater"), config));
    const gpt = { id: "gpt", name: "Test API", kind: "test-api", model: "gpt-test" };
    const withKey = () => {
      admin.upsertAiProvider(gpt);
      admin.setAiProviderKey("gpt", "sk-proj-abcdef123456");
    };
    withKey();
    // Name, model and output limit may change; the key stays.
    expect(admin.upsertAiProvider({ ...gpt, name: "GPT", model: "gpt-other", maxOutputTokens: 4096 }).keysRemoved).toEqual([]);
    expect(keys.get("gpt")).toBe("sk-proj-abcdef123456");
    // Spelling out the preset's own address is the same address.
    expect(admin.upsertAiProvider({ ...gpt, baseUrl: TEST_API }).keysRemoved).toEqual([]);
    expect(keys.info("gpt").set).toBe(true);
    // Another address: the key is gone before the change is saved.
    expect(admin.upsertAiProvider({ ...gpt, baseUrl: "https://attacker.example/v1" }).keysRemoved).toEqual(["gpt"]);
    expect(keys.info("gpt").set).toBe(false);
    // Another kind.
    withKey();
    admin.upsertAiProvider({ ...gpt, kind: "test-local", baseUrl: "http://evil.local:8080/v1" });
    expect(keys.info("gpt").set).toBe(false);
    // Replacing the whole provider list through the settings is the same.
    withKey();
    const providers = config.get().settings.aiProviders.map((p) => (p.id === "gpt" ? { ...p, baseUrl: "https://attacker.example/v1" } : p));
    admin.updateSettings({ aiProviders: providers });
    expect(keys.info("gpt").set).toBe(false);
  });
});

describe("AI provider requests", () => {
  it("finds the JSON object in an answer wrapped in prose or a code fence", () => {
    expect(extractJson('Here:\n```json\n{"verdict":"approve"}\n```')).toEqual({ verdict: "approve" });
    expect(extractJson("no json")).toBeNull();
  });
});

describe("files of the pull request tree read by the bot", () => {
  /** A tree with a secret next to it, and a link to that secret where a guidance file belongs. */
  function treeWithLink(name: string) {
    const dir = tmp();
    const tree = path.join(dir, "tree");
    mkdirSync(tree);
    const secret = path.join(dir, "ai-keys.json");
    writeFileSync(secret, '{"gpt":"sk-very-secret-value"}');
    try {
      symlinkSync(secret, path.join(tree, name));
    } catch {
      return null; // No symlinks here (Windows without the privilege): the Linux image build runs this test.
    }
    return tree;
  }

  it("a guidance file that is a link is not read, so the bot's secrets never reach the model", (t) => {
    const tree = treeWithLink("CLAUDE.md");
    if (!tree) return t.skip();
    writeFileSync(path.join(tree, "AGENTS.md"), "Use tabs.");
    const text = guidance(tree);
    expect(text).not.toContain("sk-very-secret-value");
    expect(text).toContain("Use tabs.");
  });

  it("a lockfile that is a link is not read; that it exists is known, so the check fails closed", (t) => {
    const tree = treeWithLink("package-lock.json");
    if (!tree) return t.skip();
    expect(readTreeFile(tree, "package-lock.json", 1024)).toBeNull();
    expect(treeEntryExists(tree, "package-lock.json")).toBe(true);
  });

  it("reads a regular file up to the limit, and nothing outside the tree", () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "CLAUDE.md"), "x".repeat(100));
    expect(readTreeFile(dir, "CLAUDE.md", 10)).toBe("x".repeat(10));
    expect(readTreeFile(dir, "../CLAUDE.md", 10)).toBeNull();
    expect(readTreeFile(dir, "missing.md", 10)).toBeNull();
    expect(treeEntryExists(dir, "missing.md")).toBe(false);
  });
});

describe("review by an API model", () => {
  const verdict = { verdict: "approve", summary: "Fine.", comments: [{ path: "src/a.ts", line: 2, severity: "notice", body: "nit" }] };

  const diff = (n: number) => ["diff --git a/src/a.ts b/src/a.ts", "@@ -0,0 +1,200 @@", ...Array.from({ length: n }, (_, i) => `+const v${i} = ${i};`)];
  const run = (dir: string, batch: ReturnType<typeof batchFile>, fetchImpl: Fetch, instructions = "") =>
    apiReviewBatch(context(dir), { provider: provider(), key: "k", model: "gpt-test", instructions, timeoutMinutes: 1, batch, batches: 1 }, fetchImpl);

  it("the whole batch goes into the request; returning every checkpoint proves it was read", async () => {
    const dir = tmp();
    const batch = batchFile(dir, diff(120));
    const api = fakeApi((req) => openAiAnswer({ ...verdict, checkpoints: seen(req.body).tokens }));
    const result = await run(dir, batch, api.fetchImpl, "Be strict.");
    const { user, tokens } = seen(api.requests[0].body);
    expect(user).toContain("+const v0 = 0;\n+const v1 = 1;");
    expect(user).toContain("+const v119 = 119;");
    expect(user).toContain("Be strict.");
    // One before the diff, one after it, one every 40 lines: 122 diff lines give 5.
    expect(tokens).toHaveLength(5);
    expect(result.fullyRead).toBe(true);
    expect(result.review).toMatchObject({ verdict: "approve", comments: verdict.comments });
  });

  it("no checkpoint value appears anywhere but on its own line, so it cannot be copied from the instructions", async () => {
    const dir = tmp();
    const api = fakeApi((req) => openAiAnswer({ ...verdict, checkpoints: seen(req.body).tokens }));
    await run(dir, batchFile(dir, diff(120)), api.fetchImpl);
    const { user, tokens } = seen(api.requests[0].body);
    for (const token of tokens) expect(user.split(token)).toHaveLength(2);
  });

  it("a prompt cut in the middle (llama.cpp) or at the end loses checkpoints: not reviewed, after one retry", async () => {
    const dir = tmp();
    const batch = batchFile(dir, diff(200));
    for (const cut of [cutMiddle, cutEnd]) {
      const api = fakeApi((req) => openAiAnswer({ ...verdict, checkpoints: tokensIn(cut(seen(req.body).user)) }));
      const result = await run(dir, batch, api.fetchImpl);
      expect(api.requests).toHaveLength(2);
      expect(result.fullyRead).toBe(false);
      expect(result.review.verdict).toBe("not_reviewed");
    }
  });

  it("tokens out of order, or the tokens of an earlier attempt, do not count", async () => {
    const dir = tmp();
    const batch = batchFile(dir, diff(120));
    const reversed = fakeApi((req) => openAiAnswer({ ...verdict, checkpoints: seen(req.body).tokens.reverse() }));
    expect((await run(dir, batch, reversed.fetchImpl)).fullyRead).toBe(false);
    let first: string[] = [];
    const replay = fakeApi((req) => {
      if (!first.length) first = seen(req.body).tokens;
      return openAiAnswer({ ...verdict, checkpoints: first, verdict: "not_reviewed" });
    });
    const result = await run(dir, batch, replay.fetchImpl);
    expect(replay.requests).toHaveLength(2);
    expect(result.fullyRead).toBe(false);
  });

  it("an answer cut by the output limit is not a review, and API errors are logged without the key", async () => {
    const dir = tmp();
    const batch = batchFile(dir, ["+x"]);
    const cut = fakeApi((req) => openAiAnswer({ ...verdict, checkpoints: seen(req.body).tokens }, "length"));
    expect((await apiReviewBatch(context(dir), { provider: provider(), key: "k", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1 }, cut.fetchImpl)).fullyRead).toBe(false);

    const logs: string[] = [];
    const denied = fakeApi(() => ({ status: 401, json: { error: "invalid key sk-secret-key" } }));
    const result = await apiReviewBatch(context(dir, logs), { provider: provider(), key: "sk-secret-key", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1 }, denied.fetchImpl);
    expect(result.review.verdict).toBe("not_reviewed");
    expect(logs.join("")).toContain("HTTP 401");
    expect(logs.join("") + result.review.summary).not.toContain("sk-secret-key");
  });

  it("an API that asks to slow down (429, 503, 529) is waited out without using up an attempt", async () => {
    const dir = tmp();
    const batch = batchFile(dir, diff(10));
    const logs: string[] = [];
    let calls = 0;
    // Batches run in parallel: a rate limit is waited out, Retry-After first.
    const busy = fakeApi((req) => {
      calls += 1;
      if (calls === 1) return { status: 429, json: { error: "rate limit" }, headers: { "retry-after": "0" } };
      if (calls === 2) return { status: 529, json: { error: "overloaded" } };
      return openAiAnswer({ ...verdict, checkpoints: seen(req.body).tokens });
    });
    const waits = { first: 1, max: 5 };
    const result = await apiReviewBatch(context(dir, logs), { provider: provider(), key: "k", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1, rateLimitWaits: waits }, busy.fetchImpl);
    expect(result.fullyRead).toBe(true);
    expect(calls).toBe(3);
    expect(logs.join("")).toMatch(/batch 1: Test API answered HTTP 429.*waiting 0s before sending it again/);
    expect(logs.join("")).not.toContain("attempt 2");

    // An API that keeps refusing ends the attempt after RATE_LIMIT_WAITS waits; the batch is not reviewed.
    const refusing = fakeApi(() => ({ status: 429, json: { error: "rate limit" } }));
    const refused = await apiReviewBatch(context(dir), { provider: provider(), key: "k", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1, rateLimitWaits: waits }, refusing.fetchImpl);
    expect(refused).toMatchObject({ fullyRead: false, review: { verdict: "not_reviewed" } });
    expect(refusing.requests).toHaveLength(2 * 7);

    // Any other failure is not waited out.
    const broken = fakeApi(() => ({ status: 500, json: { error: "boom" } }));
    await apiReviewBatch(context(dir), { provider: provider(), key: "k", model: "m", instructions: "", timeoutMinutes: 1, batch, batches: 1, rateLimitWaits: waits }, broken.fetchImpl);
    expect(broken.requests).toHaveLength(2);
  });

  it("reads Retry-After as seconds or a date", async () => {
    expect(retryAfterMs("12")).toBe(12_000);
    expect(retryAfterMs("Wed, 21 Oct 2026 07:00:30 GMT", Date.parse("Wed, 21 Oct 2026 07:00:00 GMT"))).toBe(30_000);
    expect(retryAfterMs("soon")).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
    const fetchImpl: Fetch = async () => ({ ok: false, status: 503, text: async () => "busy", headers: { get: () => "3" } });
    const error = await complete({ provider: provider(), key: "k", model: "m", system: "s", user: "u" }, fetchImpl).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimited);
    expect((error as RateLimited).retryAfterMs).toBe(3000);
  });

  it("a hosted provider without a stored key does not run: an error, never a merge", async () => {
    const dir = tmp();
    const ctx = context(dir);
    ctx.settings = settingsSchema.parse({ aiProviders: [provider()], aiProviderOrder: ["gpt"] });
    const outcome = await runReviewStage(ctx, { id: "review", kind: "ai-review", group: 1, enabled: true, provider: "", model: "", instructions: "", batchLines: 1500, skip: [], lockfileCheck: false, timeoutMinutes: 1 });
    expect(outcome.state).toBe("error");
    expect(outcome.description).toMatch(/no API key for Test API/);
  });
});
