import { createHmac } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KeyStore } from "../src/ai/keys.js";
import { Admin } from "../src/admin.js";
import { ConfigStore } from "../src/config/store.js";
import { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { Updater } from "../src/updater/channel.js";
import { LoginLimiter, PasswordStore, Sessions } from "../src/web/auth.js";
import { canonicalAddress, socketOwner } from "../src/web/peer.js";
import { startWebServer } from "../src/web/server.js";
import { TokenStore } from "../src/web/tokens.js";

const BOT_UID = process.getuid?.() ?? 0;
// Another user than the one running the tests (ReviewBot itself runs them as runner, uid 1500).
const RUNNER_UID = BOT_UID === 1500 ? 1501 : 1500;
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
const hexWord = (bytes: Buffer, at: number) => bytes.readUInt32LE(at).toString(16).toUpperCase().padStart(8, "0");

/** One socket as a little-endian kernel prints it in /proc/net/tcp. */
function tcpLine(local: [string, number], remote: [string, number], uid: number, state = "01"): string {
  const hex = ([ip, port]: [string, number]) => `${hexWord(Buffer.from(ip.split(".").map(Number)), 0)}:${hexPort(port)}`;
  return `   0: ${hex(local)} ${hex(remote)} ${state} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 12345 1 0000000000000000 20 4 30 10 -1`;
}

/** The same in /proc/net/tcp6, for an IPv4-mapped address. */
function tcp6Line(local: [string, number], remote: [string, number], uid: number): string {
  const hex = ([ip, port]: [string, number]) => {
    const bytes = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip.split(".").map(Number)]);
    return `${[0, 4, 8, 12].map((i) => hexWord(bytes, i)).join("")}:${hexPort(port)}`;
  };
  return `   0: ${hex(local)} ${hex(remote)} 01 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 12345 1`;
}

const conn = { client: { address: "127.0.0.1", port: 40000 }, server: { address: "127.0.0.1", port: 8080 } };

describe("socket owner", () => {
  it("finds the uid of the client socket by its exact four-tuple", () => {
    const table = [
      HEADER,
      tcpLine(["0.0.0.0", 8080], ["0.0.0.0", 0], 0, "0A"),
      tcpLine(["127.0.0.1", 8080], ["127.0.0.1", 40000], 0), // the server's own end
      tcpLine(["127.0.0.1", 40001], ["127.0.0.1", 8080], 0),
      tcpLine(["127.0.0.1", 40000], ["127.0.0.1", 8080], RUNNER_UID),
    ].join("\n");
    expect(socketOwner([table], conn)).toBe(RUNNER_UID);
    expect(socketOwner([table], { ...conn, client: { address: "127.0.0.1", port: 40001 } })).toBe(0);
    expect(socketOwner([table], { ...conn, client: { address: "127.0.0.1", port: 40002 } })).toBeNull();
  });

  it("ignores sockets that are not established: a closed socket is listed as uid 0 while it times out", () => {
    const table = [HEADER, tcpLine(["127.0.0.1", 40000], ["127.0.0.1", 8080], 0, "05"), tcpLine(["127.0.0.1", 40000], ["127.0.0.1", 8080], 0, "06")].join("\n");
    expect(socketOwner([table], conn)).toBeNull();
  });

  it("reads IPv4-mapped addresses from tcp6 and matches Node's ::ffff: form", () => {
    const table6 = [HEADER, tcp6Line(["127.0.0.1", 40000], ["127.0.0.1", 8080], RUNNER_UID)].join("\n");
    const mapped = { client: { address: "::ffff:127.0.0.1", port: 40000 }, server: { address: "::ffff:127.0.0.1", port: 8080 } };
    expect(socketOwner(["", table6], mapped)).toBe(RUNNER_UID);
    expect(canonicalAddress("0:0:0:0:0:0:0:1")).toBe("::1");
  });
});

describe("webhook endpoint in the container", () => {
  let base = "";
  let close: () => void;
  const clients = new Set<Socket>();
  let clientUid = BOT_UID;
  const secret = "forwarder-secret-1234";
  const payload = JSON.stringify({ action: "opened", pull_request: { number: 1 }, repository: { full_name: "acme/app" } });
  const sign = (body: string, key = secret) => `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
  const deliver = (body: string, signature: string) =>
    fetch(`${base}/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": signature }, body });

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-hook-"));
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: [{ repo: "acme/app" }] }));
    const config = new ConfigStore(path.join(dir, "config.json"));
    const bot = Object.assign(new EventEmitter(), {
      status: () => ({ version: "test", paused: false, maxParallelRuns: 5, running: [], waiting: [], forwarders: [] }),
      webhookSecrets: () => [secret],
      offer: () => false,
    }) as unknown as Bot;
    mkdirSync(path.join(dir, "updater"));
    const runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
    const admin = new Admin(config, bot, runs, new KeyStore(path.join(dir, "ai-keys.json")), new Updater(path.join(dir, "updater"), config));
    const passwords = new PasswordStore(path.join(dir, "pw.json"));
    const env = { ...loadEnv({}), port: 0, host: "127.0.0.1", dataDir: dir, workDir: dir, dropPrivileges: true };
    // The kernel's table as it would list the connecting sockets (fetch keeps several open): owned by `clientUid`.
    const socketTables = () => [
      [HEADER, ...[...clients].map((s) => tcpLine([s.remoteAddress!, s.remotePort!], [s.localAddress!, s.localPort!], clientUid))].join("\n"),
    ];
    const tokens = new TokenStore(path.join(dir, "tokens.json"));
    const server = startWebServer({ env, admin, passwords, sessions: new Sessions(passwords), limiter: new LoginLimiter(3), tokens, socketTables });
    server.on("connection", (s: Socket) => clients.add(s));
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  it("accepts a delivery from the bot's own user signed with a running forwarder's secret", async () => {
    clientUid = BOT_UID;
    expect((await deliver(payload, sign(payload))).status).toBe(202);
  });

  it("refuses a correctly signed delivery from another user (pull request code as runner)", async () => {
    clientUid = RUNNER_UID;
    expect((await deliver(payload, sign(payload))).status).toBe(403);
  });

  it("keeps the admin API and MCP from pull request code on loopback, before the body is read", async () => {
    const login = () => fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-reviewbot": "1" }, body: JSON.stringify({ password: "admin" }) });
    const mcp = () => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    clientUid = RUNNER_UID;
    // The default password would otherwise give pull request code a full session.
    expect((await login()).status).toBe(403);
    expect((await fetch(`${base}/api/session`)).status).toBe(403);
    expect((await mcp()).status).toBe(403);
    // Health stays open.
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    // The bot's own user (`docker exec … curl` as root) still gets in.
    clientUid = BOT_UID;
    expect((await login()).status).toBe(200);
    expect((await mcp()).status).toBe(401);
  });

  it("refuses the bot's own user without a running forwarder's signature", async () => {
    clientUid = BOT_UID;
    expect((await deliver(payload, sign(payload, "some-other-secret"))).status).toBe(401);
    expect((await deliver(payload, "")).status).toBe(401);
  });
});

describe("forwarders", () => {
  function setup(source: NodeJS.ProcessEnv, repos: string[]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-fwd-"));
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: repos.map((repo) => ({ repo })) }));
    const config = new ConfigStore(path.join(dir, "config.json"));
    const spawned: { args: string[]; child: ChildProcess }[] = [];
    const spawnForwarder = (args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as unknown as ChildProcess;
      spawned.push({ args, child });
      return child;
    };
    const env = { ...loadEnv(source), dataDir: dir, workDir: dir };
    const bot = new Bot(env, config, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), (t) => t, {}, spawnForwarder);
    // A configuration change starts the forwarders (start() would also scan GitHub).
    config.update(() => {});
    return { bot, spawned };
  }
  const secretOf = (args: string[]) => args.find((a) => a.startsWith("--secret="))!.slice("--secret=".length);

  it("none start in helper mode, not even on a configuration change, and nothing is queued", async () => {
    const scans: string[] = [];
    const scan = vi.spyOn(Bot.prototype as unknown as { catchUpRepo: (repo: string, reason: string) => Promise<void> }, "catchUpRepo").mockImplementation(async (repo, reason) => {
      scans.push(`${repo}: ${reason}`);
    });
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), "rb-fwd-"));
      writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: [{ repo: "acme/app" }, { repo: "acme/lib", enabled: false }] }));
      const config = new ConfigStore(path.join(dir, "config.json"));
      let spawned = 0;
      const spawnForwarder = () => {
        spawned++;
        return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as unknown as ChildProcess;
      };
      const bot = new Bot({ ...loadEnv({}), dataDir: dir, workDir: dir }, config, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), (t) => t, {}, spawnForwarder);
      bot.holdForHelperMode();
      // Enabling another repository would start its forwarder: not in helper mode.
      config.update((c) => {
        c.settings.paused = false;
        c.repos[1].enabled = true;
      });
      expect(spawned).toBe(0);
      const pr = { repo: "acme/app", number: 7, headSha: "a".repeat(40), baseRef: "main", headRepo: "acme/app", state: "open", draft: false, title: "t", author: "u" };
      expect(bot.offer(pr as never, "webhook")).toBe(false);
      await expect(bot.rerun("acme/app", 7)).rejects.toThrow(/works as a helper/);
      await bot.catchUp("startup");
      expect(scans).toEqual([]);
      // Becoming a helper failed after all: back to normal; the next change starts the forwarders.
      bot.releaseHelperHold();
      config.update(() => {});
      expect(spawned).toBe(2);
      void bot.shutdown();
    } finally {
      scan.mockRestore();
    }
  });

  it("a released hold looks at the open pull requests again (what came meanwhile was refused)", async () => {
    const scans: string[] = [];
    const scan = vi.spyOn(Bot.prototype as unknown as { catchUpRepo: (repo: string, reason: string) => Promise<void> }, "catchUpRepo").mockImplementation(async (repo, reason) => {
      scans.push(`${repo}: ${reason}`);
    });
    try {
      const { bot } = setup({}, ["acme/app"]);
      bot.holdForHelperMode();
      bot.releaseHelperHold();
      await new Promise((resolve) => setImmediate(resolve));
      expect(scans).toEqual(["acme/app: helper mode not entered"]);
      void bot.shutdown();
    } finally {
      scan.mockRestore();
    }
  });

  it("a stop waits for the forwarders to exit (each removes its webhook then), within its limit", async () => {
    const { bot, spawned } = setup({}, ["acme/app", "acme/lib"]);
    const stopped: string[] = [];
    for (const [i, s] of spawned.entries()) {
      Object.assign(s.child, { exitCode: null, signalCode: null, kill: (signal: string) => (stopped.push(`${i}:${signal}`), true) });
    }
    let done = false;
    const stop = bot.shutdown(5_000).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toEqual(["0:SIGINT", "1:SIGINT"]);
    spawned[0].child.emit("exit", 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    spawned[1].child.emit("exit", 0);
    await stop;
    // One that never exits holds the stop only until its limit.
    const other = setup({}, ["acme/app"]);
    Object.assign(other.spawned[0].child, { exitCode: null, signalCode: null });
    const started = Date.now();
    await other.bot.shutdown(50);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("get a new random secret per start, never a configured one, and only running forwarders' secrets verify", () => {
    const { bot, spawned } = setup({ REVIEWBOT_WEBHOOK_SECRET: "configured-secret-value" }, ["acme/app", "acme/lib"]);
    expect(spawned).toHaveLength(2);
    const [a, b] = spawned.map((s) => secretOf(s.args));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    for (const s of spawned) expect(s.args.join(" ")).not.toContain("configured-secret-value");
    expect(bot.webhookSecrets().sort()).toEqual([a, b].sort());

    spawned[0].child.emit("exit", 1);
    expect(bot.webhookSecrets()).toEqual([b]);
    void bot.shutdown();
  });

  it("scan when one stops, and again once the restarted one forwards (a push in between went to its old webhook)", async () => {
    vi.useFakeTimers();
    try {
      const scans: string[] = [];
      const scan = vi.spyOn(Bot.prototype as unknown as { catchUpRepo: (repo: string, reason: string) => Promise<void> }, "catchUpRepo").mockImplementation(async (repo, reason) => {
        scans.push(`${repo}: ${reason}`);
      });
      const { bot, spawned } = setup({}, ["acme/app"]);
      // The first start: the startup scan covers it.
      spawned[0].child.stdout!.emit("data", Buffer.from("Forwarding Webhook events from GitHub...\n"));
      expect(scans).toEqual([]);

      spawned[0].child.emit("exit", 1);
      expect(scans).toEqual(["acme/app: forwarder restart"]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawned).toHaveLength(2);
      spawned[1].child.stderr!.emit("data", Buffer.from("Forwarding Webhook events from GitHub...\n"));
      expect(scans).toEqual(["acme/app: forwarder restart", "acme/app: forwarder reconnected"]);
      // Once per restart.
      spawned[1].child.stdout!.emit("data", Buffer.from("Forwarding Webhook events from GitHub...\n"));
      expect(scans).toHaveLength(2);
      scan.mockRestore();
      void bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("one that could not start (an error and no exit) is down: its secret goes, and it is started again with a scan", async () => {
    vi.useFakeTimers();
    try {
      const scans: string[] = [];
      const scan = vi.spyOn(Bot.prototype as unknown as { catchUpRepo: (repo: string, reason: string) => Promise<void> }, "catchUpRepo").mockImplementation(async (repo, reason) => {
        scans.push(`${repo}: ${reason}`);
      });
      const { bot, spawned } = setup({}, ["acme/app"]);
      // Spawning failed (EAGAIN): Node sends error (and close), never exit; the child has no pid.
      spawned[0].child.emit("error", new Error("spawn gh EAGAIN"));
      spawned[0].child.emit("close", -2);
      expect(bot.webhookSecrets()).toEqual([]);
      expect(bot.status().forwarders[0].up).toBe(false);
      expect(scans).toEqual(["acme/app: forwarder restart"]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawned).toHaveLength(2);
      expect(bot.webhookSecrets()).toEqual([secretOf(spawned[1].args)]);
      scan.mockRestore();
      void bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a spawn that throws does not stop the bot: the forwarder is down and started again later", async () => {
    vi.useFakeTimers();
    try {
      const scan = vi.spyOn(Bot.prototype as unknown as { catchUpRepo: (repo: string, reason: string) => Promise<void> }, "catchUpRepo").mockImplementation(async () => undefined);
      const dir = mkdtempSync(path.join(os.tmpdir(), "rb-fwd-"));
      writeFileSync(path.join(dir, "config.json"), JSON.stringify({ repos: [{ repo: "acme/app" }] }));
      const config = new ConfigStore(path.join(dir, "config.json"));
      let calls = 0;
      const spawnForwarder = () => {
        if (++calls === 1) throw new Error("spawn EMFILE");
        return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as unknown as ChildProcess;
      };
      const bot = new Bot({ ...loadEnv({}), dataDir: dir, workDir: dir }, config, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), (t) => t, {}, spawnForwarder);
      expect(() => config.update(() => {})).not.toThrow();
      expect(bot.status().forwarders[0].up).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(2);
      expect(bot.status().forwarders[0].up).toBe(true);
      scan.mockRestore();
      void bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("one that keeps exiting soon after its start scans only for heads it may have missed, not for heads with an error", async () => {
    vi.useFakeTimers();
    try {
      const scans: string[] = [];
      const scan = vi
        .spyOn(Bot.prototype as unknown as { catchUpRepo: (repo: string, reason: string, opts?: { unfinishedOnly?: boolean }) => Promise<void> }, "catchUpRepo")
        .mockImplementation(async (_repo, reason, opts) => {
          scans.push(`${reason}${opts?.unfinishedOnly ? " (unfinished only)" : ""}`);
        });
      const { bot, spawned } = setup({}, ["acme/app"]);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      // Up for a long time: a full scan.
      spawned[0].child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(10_000);
      // Down again at once: only the heads it may have missed.
      spawned[1].child.emit("exit", 1);
      expect(scans).toEqual(["forwarder restart", "forwarder restart (unfinished only)"]);
      scan.mockRestore();
      void bot.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("run without REVIEWBOT_WEBHOOK_SECRET", () => {
    const { bot, spawned } = setup({}, ["acme/app"]);
    expect(spawned).toHaveLength(1);
    expect(bot.webhookSecrets()).toEqual([secretOf(spawned[0].args)]);
    void bot.shutdown();
  });
});
