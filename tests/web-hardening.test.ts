import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KeyStore } from "../src/ai/keys.js";
import { Admin } from "../src/admin.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { Updater } from "../src/updater/channel.js";
import { LoginLimiter, PasswordStore, Sessions } from "../src/web/auth.js";
import { startWebServer } from "../src/web/server.js";
import { TokenStore } from "../src/web/tokens.js";

describe("login limiter with attempts in flight", () => {
  it("counts an attempt from its start, so parallel attempts get no more guesses", () => {
    const limiter = new LoginLimiter(3, 60_000, 50);
    expect([1, 2, 3].map(() => limiter.begin("a", 0))).toEqual([0, 0, 0]);
    // A fourth while three are still being checked: refused, and not counted.
    expect(limiter.begin("a", 0)).toBeGreaterThan(0);
    expect(limiter.begin("b", 0)).toBe(0);
    limiter.end("a", false, 0);
    limiter.end("a", false, 0);
    limiter.end("a", false, 0);
    // Three failures: refused until the window is over.
    expect(limiter.begin("a", 1000)).toBe(59_000);
    limiter.end("b", true, 0);
    expect(limiter.begin("b", 0)).toBe(0);
  });

  it("applies the global cap to attempts in flight", () => {
    const limiter = new LoginLimiter(5, 60_000, 4);
    for (const client of ["a", "b", "c", "d"]) expect(limiter.begin(client, 0)).toBe(0);
    expect(limiter.begin("e", 0)).toBeGreaterThan(0);
    limiter.end("a", true, 0);
    expect(limiter.begin("e", 0)).toBe(0);
  });
});

describe("sessions checked by an open page", () => {
  it("check does not count as use: the idle limit still ends the session", () => {
    let now = 0;
    const passwords = new PasswordStore(path.join(mkdtempSync(path.join(os.tmpdir(), "rb-chk-")), "pw.json"));
    const sessions = new Sessions(passwords, undefined, () => now);
    const id = sessions.create();
    for (now = 0; now < 13 * 3600_000; now += 25_000) if (!sessions.check(id)) break;
    expect(now).toBeGreaterThan(12 * 3600_000 - 25_000);
    expect(now).toBeLessThanOrEqual(12 * 3600_000 + 25_000);
    expect(sessions.valid(id)).toBe(false);
  });
});

describe("HTTP server against misbehaving clients", () => {
  let base = "";
  let port = 0;
  let close: () => void;
  let runs: RunStore;

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-hard-"));
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: [{ repo: "acme/app" }] }));
    const config = new ConfigStore(path.join(dir, "config.json"));
    runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
    const bot = Object.assign(new EventEmitter(), {
      status: () => ({ version: "test", paused: false, maxParallelRuns: 5, running: [], waiting: [], forwarders: [] }),
      offer: () => false,
    }) as unknown as Bot;
    mkdirSync(path.join(dir, "updater"));
    const admin = new Admin(config, bot, runs, new KeyStore(path.join(dir, "ai-keys.json")), new Updater(path.join(dir, "updater"), config));
    const passwords = new PasswordStore(path.join(dir, "pw.json"));
    const env = { ...loadEnv({}), port: 0, host: "127.0.0.1", dataDir: dir, workDir: dir, version: "test" };
    const server = startWebServer({ env, admin, passwords, sessions: new Sessions(passwords), limiter: new LoginLimiter(3), tokens: new TokenStore(path.join(dir, "tokens.json")) });
    await new Promise((r) => server.once("listening", r));
    port = (server.address() as AddressInfo).port;
    base = `http://localhost:${port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  const login = async () => {
    const res = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify({ password: "admin" }) });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0];
  };

  it("ignores another site's cookie that is not valid percent-encoding", async () => {
    const session = await login();
    for (const other of ["zoom=100%", "x=%E9"]) {
      const res = await fetch(`${base}/api/session`, { headers: { cookie: `${other}; ${session}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ authenticated: true });
    }
  });

  it("answers a body over the limit with 413, whether announced or streamed", async () => {
    const big = "x".repeat(3 * 1024 * 1024);
    const announced = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify({ password: big }) });
    expect(announced.status).toBe(413);
    expect(await announced.json()).toEqual({ error: "Request body too large" });
    // Chunked: no length up front, the limit is found while reading.
    const streamed = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/login", method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1", "transfer-encoding": "chunked" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      const chunk = "x".repeat(256 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent < 12) {
          sent++;
          if (!req.write(chunk)) return req.once("drain", pump);
        }
        req.end();
      };
      pump();
    });
    expect(streamed).toBe(413);
  });

  it("does not let parallel wrong passwords past the login limit", async () => {
    const attempt = () => fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify({ password: "wrong" }) });
    const statuses = (await Promise.all(Array.from({ length: 10 }, attempt))).map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
  });
});

describe("live events and downloads", () => {
  let base = "";
  let close: () => void;
  let runs: RunStore;
  let session = "";

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-live-"));
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: [{ repo: "acme/app" }] }));
    const config = new ConfigStore(path.join(dir, "config.json"));
    runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
    const bot = Object.assign(new EventEmitter(), {
      status: () => ({ version: "test", paused: false, maxParallelRuns: 5, running: [], waiting: [], forwarders: [] }),
      offer: () => false,
    }) as unknown as Bot;
    mkdirSync(path.join(dir, "updater"));
    const admin = new Admin(config, bot, runs, new KeyStore(path.join(dir, "ai-keys.json")), new Updater(path.join(dir, "updater"), config));
    const passwords = new PasswordStore(path.join(dir, "pw.json"));
    const env = { ...loadEnv({}), port: 0, host: "127.0.0.1", dataDir: dir, workDir: dir, version: "test" };
    const server = startWebServer({ env, admin, passwords, sessions: new Sessions(passwords), limiter: new LoginLimiter(3), tokens: new TokenStore(path.join(dir, "tokens.json")) });
    await new Promise((r) => server.once("listening", r));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
    const res = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify({ password: "admin" }) });
    session = res.headers.get("set-cookie")!.split(";")[0];
  });
  afterAll(() => close());

  it("sends the configuration and the AI providers when a page connects", async () => {
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/events`, { headers: { cookie: session }, signal: controller.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: ai\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    controller.abort();
    expect(text).toMatch(/event: config\ndata: \{.*"acme\/app"/);
    expect(text).toContain("event: ai\n");
  });

  it("drops a client that stops reading instead of keeping every event in memory", async () => {
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 1000 && !test(); i++) await new Promise((r) => setTimeout(r, 10));
    };
    // The stream of the test before may still be closing.
    await until(() => runs.listenerCount("log") === 0);
    const before = runs.listenerCount("log");
    const controller = new AbortController();
    // Opened and never read.
    await fetch(`${base}/api/events`, { headers: { cookie: session }, signal: controller.signal });
    await until(() => runs.listenerCount("log") === before + 1);
    expect(runs.listenerCount("log")).toBe(before + 1);
    const chunk = "y".repeat(1024 * 1024);
    for (let i = 0; i < 200 && runs.listenerCount("log") > before; i++) {
      runs.emit("log", { runId: "r", stream: "s", text: chunk });
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(runs.listenerCount("log")).toBe(before);
    // More events after the stream ended do not reach it (nor crash the process).
    runs.emit("log", { runId: "r", stream: "s", text: "late" });
    controller.abort();
  });

  it("marks each live log piece with where it ends in the file, in the bytes the tail's size counts", async () => {
    runs.save({ id: "live-1", repo: "acme/app", number: 1, sha: "abc", reason: "webhook", queuedAt: 1, startedAt: 1, status: "running", outcome: "", stages: [] });
    runs.appendLog("live-1", "unit", "ok\n".repeat(5));
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/events`, { headers: { cookie: session }, signal: controller.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: ai\n")) text += decoder.decode((await reader.read()).value);
    // Repeated identical output: only the byte position tells the pieces apart.
    runs.appendLog("live-1", "unit", "ok\n");
    runs.appendLog("live-1", "unit", "é\n");
    while ((text.match(/event: log\n/g) ?? []).length < 2) text += decoder.decode((await reader.read()).value);
    controller.abort();
    const pieces = [...text.matchAll(/event: log\ndata: (.*)\n/g)].map((m) => JSON.parse(m[1]));
    expect(pieces).toEqual([
      { runId: "live-1", stream: "unit", text: "ok\n", end: 18 },
      { runId: "live-1", stream: "unit", text: "é\n", end: 21 },
    ]);
    const tail = (await (await fetch(`${base}/api/runs/live-1/logs/unit?bytes=4096`, { headers: { cookie: session } })).json()) as { size: number };
    expect(tail.size).toBe(21);
  });

  it("streams a log download without escape sequences, and starts it only once the log is open", async () => {
    runs.save({ id: "dl-1", repo: "acme/app", number: 1, sha: "abc", reason: "webhook", queuedAt: 1, startedAt: 1, status: "failed", outcome: "", stages: [] });
    const file = runs.logFile("dl-1", "unit");
    mkdirSync(path.dirname(file), { recursive: true });
    const line = "\u001b[31mred\u001b[0m text\n";
    writeFileSync(file, line.repeat(20_000) + "tail without newline \u001b[1mbold\u001b[0m");
    const res = await fetch(`${base}/api/runs/dl-1/logs/unit?download=1`, { headers: { cookie: session } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="dl-1-unit.log"');
    const body = await res.text();
    expect(body).toBe("red text\n".repeat(20_000) + "tail without newline bold");
    const missing = await fetch(`${base}/api/runs/dl-1/logs/none?download=1`, { headers: { cookie: session } });
    expect(missing.status).toBe(200);
    expect(await missing.text()).toBe("");
    expect((await fetch(`${base}/api/runs/nope/logs/unit?download=1`, { headers: { cookie: session } })).status).toBe(400);
  });
});
