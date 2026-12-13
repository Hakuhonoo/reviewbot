import { KeyStore } from "../src/ai/keys.js";
import { providerKinds } from "../src/ai/registry.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { Updater } from "../src/updater/channel.js";
import { DEFAULT_AI_PROVIDERS } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore, type RunRecord } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { LoginLimiter, PasswordStore, Sessions } from "../src/web/auth.js";
import { startWebServer } from "../src/web/server.js";
import { PARTIAL_NOTICE } from "../src/web/mcp.js";
import { TokenStore } from "../src/web/tokens.js";
import { EventEmitter } from "node:events";

describe("password store", () => {
  it("starts with the default, stores a scrypt hash, and resets by deleting the file", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-pw-")), "admin-password.json");
    const store = new PasswordStore(file);
    expect(store.isDefault()).toBe(true);
    expect(await store.verify("admin")).toBe(true);
    await expect(store.set("short")).rejects.toThrow(/8 characters/);
    await store.set("correct horse battery");
    expect(store.isDefault()).toBe(false);
    expect(await store.verify("admin")).toBe(false);
    expect(await store.verify("correct horse battery")).toBe(true);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(file, "utf8")).not.toContain("correct horse");
    store.reset();
    expect(await store.verify("admin")).toBe(true);
  });

  it("a password change ends existing sessions", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-pw-")), "admin-password.json");
    const store = new PasswordStore(file);
    const sessions = new Sessions(store);
    const id = sessions.create();
    expect(sessions.valid(id)).toBe(true);
    await store.set("a much better password");
    expect(sessions.valid(id)).toBe(false);
  });
});

describe("sessions across a restart", () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-sessions-"));
    const store = new PasswordStore(path.join(dir, "admin-password.json"));
    const file = path.join(dir, "sessions.json");
    const clock = { now: Date.parse("2026-10-20T09:00:00Z") };
    const open = () => new Sessions(store, file, () => clock.now);
    return { store, file, clock, open };
  };

  it("a session outlives a restart, and the file holds only a hash of its id", () => {
    const { file, open } = setup();
    const id = open().create();
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(id);
    expect(JSON.parse(raw).sessions[0].key).toBe(createHash("sha256").update(id).digest("hex"));
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(open().valid(id)).toBe(true);
    expect(open().valid("someone-else")).toBe(false);
  });

  it("logout and a password change end it for the restarted process too", async () => {
    const { store, open } = setup();
    const first = open();
    const gone = first.create();
    const kept = first.create();
    first.destroy(gone);
    expect(open().valid(gone)).toBe(false);
    expect(open().valid(kept)).toBe(true);
    // Another process (reset-password) changes the password: the stored sessions no longer count.
    await store.set("a much better password");
    expect(open().valid(kept)).toBe(false);
    // A change made here keeps only the session that made it.
    const here = open();
    const mine = here.create();
    const renewed = here.renew(mine);
    expect(open().valid(renewed)).toBe(true);
    expect(open().valid(mine)).toBe(false);
  });

  it("the idle and the maximum age still apply after a restart, and use is written down at most every minute", () => {
    const { clock, file, open } = setup();
    const sessions = open();
    const id = sessions.create();
    const written = () => JSON.parse(readFileSync(file, "utf8")).sessions[0].lastSeen;
    clock.now += 30_000;
    sessions.valid(id);
    expect(written()).toBe(clock.now - 30_000);
    clock.now += 30_000;
    sessions.valid(id);
    expect(written()).toBe(clock.now);
    // Idle for more than 12 hours: gone, also after a restart.
    clock.now += 13 * 3600_000;
    expect(open().valid(id)).toBe(false);
    // Used every few hours, it still ends after 7 days.
    const busy = open().create();
    for (let h = 6; h <= 7 * 24 + 6; h += 6) {
      clock.now += 6 * 3600_000;
      expect(open().valid(busy), `after ${h} h`).toBe(h <= 7 * 24);
    }
  });

  it("a broken or foreign file means no sessions, not a crash", () => {
    const { file, open } = setup();
    writeFileSync(file, "{not json");
    expect(open().valid("x")).toBe(false);
    writeFileSync(file, JSON.stringify({ sessions: [{ key: "not-a-hash", created: 1, lastSeen: 1, passwordVersion: "default" }, "junk"] }));
    const sessions = open();
    expect(sessions.valid("x")).toBe(false);
    const id = sessions.create();
    expect(JSON.parse(readFileSync(file, "utf8")).sessions).toHaveLength(1);
    expect(open().valid(id)).toBe(true);
  });

  it("keeps at most 100 sessions, dropping the least recently used", () => {
    const { clock, open } = setup();
    const sessions = open();
    const first = sessions.create();
    clock.now += 1000;
    const second = sessions.create();
    clock.now += 1000;
    sessions.valid(first);
    for (let i = 0; i < 99; i++) sessions.create();
    expect(open().valid(first)).toBe(true);
    expect(open().valid(second)).toBe(false);
  });
});

describe("login limiter", () => {
  it("refuses after five failures in the window and allows again later", () => {
    const limiter = new LoginLimiter(5, 1000, 50);
    for (let i = 0; i < 5; i++) limiter.fail("ip", 100 + i);
    expect(limiter.retryAfter("ip", 200)).toBeGreaterThan(0);
    expect(limiter.retryAfter("other", 200)).toBe(0);
    expect(limiter.retryAfter("ip", 1200)).toBe(0);
  });
});

describe("MCP tokens", () => {
  it("are shown once, stored hashed, verified and revoked", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-tok-")), "t.json");
    const tokens = new TokenStore(file);
    const { token, info } = tokens.create("agent");
    expect(token).toMatch(/^rbt_/);
    expect(tokens.verify(token)?.id).toBe(info.id);
    expect(tokens.verify("rbt_wrong")).toBeNull();
    expect(JSON.stringify(tokens.list())).not.toContain(token);
    expect(tokens.revoke(info.id)).toBe(true);
    expect(tokens.verify(token)).toBeNull();
  });
});

describe("HTTP server", () => {
  let base = "";
  let close: () => void;
  let tokens: TokenStore;
  let configFile = "";
  let runs: RunStore;

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-web-"));
    configFile = path.join(dir, "config.json");
    writeFileSync(configFile, JSON.stringify({ repos: [{ repo: "acme/app" }] }));
    const config = new ConfigStore(configFile);
    runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
    const bot = Object.assign(new EventEmitter(), {
      status: () => ({ version: "test", paused: false, maxParallelRuns: 5, running: [], waiting: [], forwarders: [] }),
      rerun: async (repo: string, n: number) => `queued ${repo}#${n}`,
      cancel: (repo: string, n: number) => `cancelled ${repo}#${n}`,
      move: (repo: string, n: number, position: number) => `moved ${repo}#${n} to ${position}`,
      offer: () => false,
    }) as unknown as Bot;
    mkdirSync(path.join(dir, "updater"));
    const admin = new Admin(config, bot, runs, new KeyStore(path.join(dir, "ai-keys.json")), new Updater(path.join(dir, "updater"), config));
    const passwords = new PasswordStore(path.join(dir, "pw.json"));
    tokens = new TokenStore(path.join(dir, "tokens.json"));
    const env = { ...loadEnv({}), port: 0, host: "127.0.0.1", dataDir: dir, workDir: dir, version: "test" };
    const server = startWebServer({ env, admin, passwords, sessions: new Sessions(passwords), limiter: new LoginLimiter(3), tokens });
    await new Promise((r) => server.once("listening", r));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1", ...headers }, body: JSON.stringify(body) });

  it("serves health without login and refuses the API without a session", async () => {
    expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({ ok: true, busy: false });
    expect((await fetch(`${base}/api/status`)).status).toBe(401);
    expect((await fetch(`${base}/`)).headers.get("content-security-policy")).toContain("default-src 'self'");
  });

  it("lists a pull request's numbered checks without their stages, oldest first", async () => {
    const run = (id: string, number: number, attempt: number | undefined, status: RunRecord["status"]) =>
      runs.save({ id, repo: "acme/app", number, sha: `${id}sha`, reason: "webhook", queuedAt: 1, startedAt: attempt ?? 0, status, outcome: "", stages: [{ id: "unit", name: "Unit", kind: "command", mode: "sync", state: "failure", description: "x" }], attempt });
    run("att-2", 40, 2, "merged");
    run("att-1", 40, 1, "failed");
    run("att-stale", 40, undefined, "stale");
    run("att-other", 41, 1, "failed");
    const session = (await post("/api/login", { password: "admin" })).headers.get("set-cookie")!.split(";")[0];
    const res = await fetch(`${base}/api/attempts?repo=ACME/app&number=40`, { headers: { cookie: session } });
    expect(await res.json()).toEqual({
      attempts: [
        { id: "att-1", attempt: 1, sha: "att-1sha", status: "failed", startedAt: 1 },
        { id: "att-2", attempt: 2, sha: "att-2sha", status: "merged", startedAt: 2 },
      ],
    });
    expect((await fetch(`${base}/api/attempts?repo=acme/app`, { headers: { cookie: session } })).status).toBe(400);
  });

  it("logs in with the default password and sets a strict HttpOnly cookie (Secure on localhost)", async () => {
    const res = await post("/api/login", { password: "admin" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ defaultPassword: true });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Secure/);
    const session = cookie.split(";")[0];
    const status = await fetch(`${base}/api/status`, { headers: { cookie: session } });
    expect(status.status).toBe(200);
    // Mutations need the custom header (no cross-site form posts).
    const noHeader = await fetch(`${base}/api/settings`, { method: "PUT", headers: { cookie: session, "content-type": "application/json" }, body: "{}" });
    expect(noHeader.status).toBe(403);
    const saved = await fetch(`${base}/api/settings`, { method: "PUT", headers: { cookie: session, "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify({ paused: true }) });
    expect(await saved.json()).toMatchObject({ paused: true });
    // A body that is valid JSON but not an object is refused plainly.
    const nullBody = await fetch(`${base}/api/ai/default`, { method: "PUT", headers: { cookie: session, "content-type": "application/json", "x-reviewbot": "1" }, body: "null" });
    expect(nullBody.status).toBe(400);
    expect(await nullBody.json()).toEqual({ error: "Expected a JSON object" });
    const badHours = await fetch(`${base}/api/stats?hours=abc`, { headers: { cookie: session } });
    expect(badHours.status).toBe(400);
    const activity = await fetch(`${base}/api/activity?days=7`, { headers: { cookie: session } });
    expect(await activity.json()).toMatchObject({ days: 7, historyFrom: null, runs: [] });
    const badDays = await fetch(`${base}/api/activity?days=40`, { headers: { cookie: session } });
    expect(badDays.status).toBe(400);
    // The Today strip of the Helpers page: the places held over the last hours, here and on each helper.
    const busy = await fetch(`${base}/api/helpers/busy?hours=26`, { headers: { cookie: session } });
    const busyBody = (await busy.json()) as { now: number; since: number };
    expect(busyBody).toMatchObject({ historyFrom: null, here: { capacity: expect.any(Number), spans: [] }, helpers: [] });
    expect(busyBody.now - busyBody.since).toBe(26 * 3600_000);
    const badBusy = await fetch(`${base}/api/helpers/busy?hours=500`, { headers: { cookie: session } });
    expect(badBusy.status).toBe(400);
    // A key request without a key is a mistake, not a removal.
    const noKey = await fetch(`${base}/api/ai/providers/${DEFAULT_AI_PROVIDERS[0].id}/key`, { method: "PUT", headers: { cookie: session, "content-type": "application/json", "x-reviewbot": "1" }, body: "{}" });
    expect(noKey.status).toBe(400);
  });

  it("tells open admin pages about changes made elsewhere, without any key or token value", async () => {
    const login = await post("/api/login", { password: "admin" });
    const session = login.headers.get("set-cookie")!.split(";")[0];
    const write = (method: string, p: string, body: unknown) =>
      fetch(`${base}${p}`, { method, headers: { cookie: session, "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify(body) });
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/events`, { headers: { cookie: session }, signal: controller.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    /** Reads the stream until an event of this name whose data passes `test` has come. */
    const next = async (name: string, test: (data: any) => boolean = () => true) => {
      for (;;) {
        for (const block of text.split("\n\n")) {
          const event = /^event: (\w+)\ndata: (.*)$/s.exec(block.trim());
          if (event && event[1] === name && test(JSON.parse(event[2]))) return { raw: block, data: JSON.parse(event[2]) };
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${name}`);
        text += decoder.decode(value);
      }
    };
    await next("status");

    await write("PUT", "/api/settings", { fallbackPollMinutes: 7 });
    expect((await next("config", (c) => c.settings.fallbackPollMinutes === 7)).data.repos[0].repo).toBe("acme/app");

    await write("POST", "/api/ai/providers", { id: "gpt", name: "ChatGPT", kind: "openai", model: "gpt-test" });
    await write("PUT", "/api/ai/providers/gpt/key", { key: "sk-live-event-secret-1234" });
    const ai = await next("ai", (d) => d.providers.some((p: any) => p.id === "gpt" && p.key.set));
    expect(ai.raw).not.toContain("sk-live-event-secret");
    expect(ai.data.providers.find((p: any) => p.id === "gpt").key).toEqual({ set: true, hint: "1234" });

    const created = (await (await post("/api/tokens", { name: "live" }, { cookie: session })).json()) as { token: string };
    const listed = await next("tokens", (list) => list.some((t: any) => t.name === "live"));
    expect(listed.raw).not.toContain(created.token);
    controller.abort();
  });

  it("shows the updater and passes requests to it", async () => {
    const login = await post("/api/login", { password: "admin" });
    const session = login.headers.get("set-cookie")!.split(";")[0];
    const state = await (await fetch(`${base}/api/updater`, { headers: { cookie: session } })).json();
    expect(state).toMatchObject({ mounted: true, connection: "never", status: null, pending: null, settings: { enabled: true, tag: "" } });
    const asked = (await (await post("/api/updater/actions", { action: "check" }, { cookie: session })).json()) as { pending: unknown };
    expect(asked.pending).toMatchObject({ action: "check" });
    expect((await post("/api/updater/actions", { action: "reboot" }, { cookie: session })).status).toBe(400);
    expect((await post("/api/updater/actions", { action: "check" })).status).toBe(401);
  });

  it("rate-limits failed logins", async () => {
    for (let i = 0; i < 3; i++) expect((await post("/api/login", { password: "nope" })).status).toBe(401);
    const blocked = await post("/api/login", { password: "admin" });
    expect(blocked.status).toBe(429);
  });

  it("MCP needs a bearer token and then offers the admin tools", async () => {
    const denied = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(denied.status).toBe(401);
    const { token } = tokens.create("test");
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["get_status", "list_runs", "get_run", "get_run_log", "rerun_pr", "move_queued_pr", "cancel_pr", "list_repos", "add_repo", "list_stages", "get_stage", "upsert_stage", "replace_stages", "get_settings", "update_settings", "get_updater", "updater_action"]));
    const upsert = await client.callTool({ name: "upsert_stage", arguments: { repo: "acme/app", stage: { id: "unit", kind: "command", mode: "async", steps: [{ name: "Test", run: "npm test" }] } } });
    expect(upsert.isError).toBeFalsy();
    const stages = await client.callTool({ name: "list_stages", arguments: { repo: "acme/app" } });
    expect(JSON.stringify(stages.content)).toContain("npm test");
    const bad = await client.callTool({ name: "update_settings", arguments: { changes: { onFailure: "explode" } } });
    expect(bad.isError).toBe(true);
    // The AI agents are whatever provider kinds are installed, never a fixed list.
    const kinds = await client.callTool({ name: "list_ai_kinds", arguments: {} });
    const listed = JSON.parse((kinds.content as { text: string }[])[0].text) as { kind: string; providers: string[] }[];
    expect(listed.map((k) => k.kind)).toEqual(providerKinds().map((k) => k.kind));
    expect(listed.map((k) => k.kind)).toEqual(expect.arrayContaining(["test-api", "test-local"]));
    const rerun = await client.callTool({ name: "rerun_pr", arguments: { repo: "acme/app", number: 4 } });
    expect(JSON.stringify(rerun.content)).toContain("queued acme/app#4");
    const moved = await client.callTool({ name: "move_queued_pr", arguments: { repo: "acme/app", number: 4, position: 1 } });
    expect(JSON.stringify(moved.content)).toContain("moved acme/app#4 to 1");
    // Positions start at 1: 0 is refused before it reaches the queue.
    const zero = await client.callTool({ name: "move_queued_pr", arguments: { repo: "acme/app", number: 4, position: 0 } });
    expect(zero.isError).toBe(true);
    await client.close();
  });

  it("MCP marks a running run as partial and waits for it to finish", async () => {
    const { token } = tokens.create("wait");
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const run = { id: "live", repo: "acme/app", number: 7, sha: "abc", reason: "test", queuedAt: Date.now(), startedAt: Date.now(), status: "running" as const, outcome: "", stages: [] };
    runs.save(run);
    runs.appendLog("live", "unit", "FAIL first test\n");
    const text = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content)[0].text) as Record<string, unknown>;

    // While it runs, what an agent reads says it is partial, so it does not start fixing the first error.
    expect(text(await client.callTool({ name: "get_run_log", arguments: { run_id: "live", stream: "unit" } })).partial).toBe(PARTIAL_NOTICE);
    expect(text(await client.callTool({ name: "get_run", arguments: { run_id: "live" } })).partial).toBe(PARTIAL_NOTICE);
    const waiting = text(await client.callTool({ name: "wait_for_run", arguments: { run_id: "live", seconds: 1 } }));
    expect(waiting).toMatchObject({ finished: false, status: "running", partial: PARTIAL_NOTICE });

    // Once it has finished, the result is the run's, without the notice.
    setTimeout(() => runs.save({ ...run, status: "failed", finishedAt: Date.now() }), 300);
    const done = text(await client.callTool({ name: "wait_for_run", arguments: { run_id: "live", seconds: 10 } }));
    expect(done).toMatchObject({ finished: true, status: "failed" });
    expect(done.partial).toBeUndefined();
    expect(text(await client.callTool({ name: "get_run_log", arguments: { run_id: "live", stream: "unit" } })).partial).toBeUndefined();
    await client.close();
  });
});
