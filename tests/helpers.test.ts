import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { imageRepo } from "../src/env.js";
import { settingsSchema } from "../src/config/schema.js";
import { HelperAgent, PairingRefused, pinnedPost, type Post } from "../src/helpers/agent.js";
import { checkInstallInput, imageRegistry, reviewbotInstaller, type InstallInput } from "../src/helpers/install.js";
import { encodeHelperKey } from "../src/helpers/mode.js";
import { appScript } from "../src/helpers/app-script.js";
import { helperHandler, startHelperListener } from "../src/helpers/listener.js";
import { appendLog } from "../src/helpers/worker.js";
import { HELPER_API, type ComingStage, type Heartbeat, type HelperInfo } from "../src/helpers/protocol.js";
import { cleanName, CODE_TTL_MS, HelperStore, isPublicAddress, ORPHAN_MS } from "../src/helpers/store.js";
import { ensureHelperTls, sameFingerprint } from "../src/helpers/tls.js";
import { FILES } from "../src/updater/protocol.js";
import { LoginLimiter } from "../src/web/auth.js";

const INFO: HelperInfo = { system: "Windows (WSL2)", arch: "x64", cpus: 4, memoryMb: 8192 };
const beat = (patch: Partial<Heartbeat> = {}): Heartbeat => ({ state: "ready", version: "1.3.0-abc", info: INFO, update: "", ...patch });
const FP = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).toUpperCase().padStart(2, "0").slice(-2)).join(":");

describe("pairing and the helper store", () => {
  it("a code pairs once, within its time; the token is returned once and only its hash is stored", () => {
    let now = 1_000_000;
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helpers-"));
    const file = path.join(dir, "helpers.json");
    const store = new HelperStore(file, () => now);
    const { code } = store.createCode(false);
    expect(code).toMatch(/^RB[A-Z0-9]-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    // Case and separators do not matter.
    const paired = store.pair({ code: code.toLowerCase().replace(/-/g, " "), name: "office-pc", info: INFO }, "192.168.1.20");
    expect(paired.token).toMatch(/^rbh_/);
    expect(readFileSync(file, "utf8")).not.toContain(paired.token);
    expect(store.verify(paired.token)).toBe(paired.id);
    expect(store.verify("rbh_wrong")).toBeNull();
    expect(store.verify(undefined)).toBeNull();
    expect(() => store.pair({ code, name: "again", info: INFO }, "192.168.1.21")).toThrow(/not valid or has expired/);

    const late = store.createCode(false).code;
    now += CODE_TTL_MS + 1;
    expect(() => store.pair({ code: late, name: "late", info: INFO }, "192.168.1.22")).toThrow(/expired/);

    // Read back from its file.
    const again = new HelperStore(file, () => now);
    expect(again.verify(paired.token)).toBe(paired.id);
    expect(again.list("1.3.0-abc").map((x) => x.name)).toEqual(["office-pc"]);
  });

  it("names are cleaned and kept apart; a helper from a public address is external whatever it was paired as", () => {
    const store = new HelperStore(null);
    const a = store.pair({ code: store.createCode(false).code, name: "office <pc>", info: INFO }, "10.0.0.5");
    const b = store.pair({ code: store.createCode(false).code, name: "office pc", info: INFO }, "::ffff:203.0.113.9");
    const list = store.list("v");
    expect(list.find((x) => x.id === a.id)).toMatchObject({ name: "office pc", external: false });
    expect(list.find((x) => x.id === b.id)).toMatchObject({ name: "office pc-2", external: true });
    expect(cleanName("  <script>x  ")).toBe("scriptx");
    expect(isPublicAddress("192.168.1.2")).toBe(false);
    expect(isPublicAddress("172.20.0.1")).toBe(false);
    expect(isPublicAddress("100.101.0.1")).toBe(false);
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2001:db8::1")).toBe(true);
    expect(isPublicAddress("fd00::1")).toBe(false);
    expect(isPublicAddress("fe80::1")).toBe(false);
    // 0x0fc0 is not in fc00::/7: written without its leading zero it still is public.
    expect(isPublicAddress("fc0:1::1")).toBe(true);
    expect(isPublicAddress("::1")).toBe(false);
    expect(isPublicAddress("unknown")).toBe(true);
  });

  it("reports make a helper online with its state and version; after the stale time it is offline; pause, external, rename, remove", () => {
    let now = 5_000_000;
    const store = new HelperStore(null, () => now);
    const { id, token } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9");
    expect(store.list("1.3.0-abc")[0]).toMatchObject({ connection: "never", state: "offline", sameVersion: false });
    expect(store.heartbeat(id, beat(), "192.168.1.9")).toEqual({ paused: false, resources: null });
    expect(store.list("1.3.0-abc")[0]).toMatchObject({ connection: "online", state: "ready", sameVersion: true, version: "1.3.0-abc", address: "192.168.1.9" });
    expect(store.list("1.4.0-def")[0].sameVersion).toBe(false);
    now += 31_000;
    expect(store.list("1.3.0-abc")[0]).toMatchObject({ connection: "offline", state: "offline" });

    store.update(id, { paused: true, name: "Office PC" });
    expect(store.heartbeat(id, beat(), "192.168.1.9")).toEqual({ paused: true, resources: null });
    expect(() => store.update(id, { paused: "yes" })).toThrow(/true or false/);
    store.update(id, { external: true });
    expect(store.list("v")[0].external).toBe(true);
    // Seen from a public address: it cannot be marked local.
    store.heartbeat(id, beat(), "198.51.100.7");
    expect(() => store.update(id, { external: false })).toThrow(/public address/);

    store.remove(id);
    expect(store.verify(token)).toBeNull();
    expect(() => store.heartbeat(id, beat(), "192.168.1.9")).toThrow(/not paired/);
  });

  it("an update is checked whole before any of it applies, and answers with the version compared", () => {
    const store = new HelperStore(null);
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9");
    store.heartbeat(id, beat(), "192.168.1.9");
    expect(() => store.update(id, { name: "renamed", paused: "yes" })).toThrow(/true or false/);
    expect(store.list("v")[0].name).toBe("pc");
    expect(store.update(id, { name: "renamed" }, "1.3.0-abc")).toMatchObject({ name: "renamed", sameVersion: true });
  });

  it("resources set in the admin UI: checked whole, kept in the file, sent with every report; null is as installed", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helpers-"));
    const file = path.join(dir, "helpers.json");
    const store = new HelperStore(file);
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9");
    store.heartbeat(id, beat({ info: { ...INFO, hostCpus: 12, hostMemoryMb: 16_384 } }), "192.168.1.9");
    expect(store.list("v")[0]).toMatchObject({ capacity: 2, resources: { cpus: null, memoryMb: null, capacity: null, databaseMemoryMb: null } });
    store.update(id, { resources: { cpus: 8, memoryMb: 12_288 } });
    // Fields not sent stay; the stages at once follow the setting.
    store.update(id, { resources: { capacity: 3 } });
    expect(store.list("v")[0]).toMatchObject({ capacity: 3, resources: { cpus: 8, memoryMb: 12_288, capacity: 3, databaseMemoryMb: null } });
    expect(store.heartbeat(id, beat({ info: { ...INFO, hostCpus: 12, hostMemoryMb: 16_384 } }), "192.168.1.9").resources).toEqual({ cpus: 8, memoryMb: 12_288, capacity: 3, databaseMemoryMb: null });
    // Never past what its computer has, never out of bounds, never something else; nothing of it applies then.
    expect(() => store.update(id, { resources: { cpus: 16 } })).toThrow(/12 cores/);
    expect(() => store.update(id, { resources: { memoryMb: 32_768 } })).toThrow(/16 GB/);
    expect(() => store.update(id, { resources: { capacity: 0 } })).toThrow(/capacity/);
    expect(() => store.update(id, { name: "renamed", resources: "lots" })).toThrow(/object/);
    expect(store.list("v")[0]).toMatchObject({ name: "pc", resources: { cpus: 8 } });
    // Only the fields sent are checked against its computer: one that reports fewer cores now still
    // takes another change.
    store.heartbeat(id, beat({ info: { ...INFO, hostCpus: 4, hostMemoryMb: 16_384 } }), "192.168.1.9");
    expect(() => store.update(id, { resources: { capacity: 3 } })).not.toThrow();
    expect(() => store.update(id, { resources: { cpus: 8 } })).toThrow(/4 cores/);
    store.heartbeat(id, beat({ info: { ...INFO, hostCpus: 12, hostMemoryMb: 16_384 } }), "192.168.1.9");
    // Back to as installed.
    store.update(id, { resources: { capacity: null } });
    expect(store.list("v")[0].capacity).toBe(2);
    // Read back from the file; a broken entry there means as installed.
    expect(new HelperStore(file).list("v")[0].resources).toEqual({ cpus: 8, memoryMb: 12_288, capacity: null, databaseMemoryMb: null });
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.helpers[0].resources = { cpus: "all" };
    writeFileSync(file, JSON.stringify(raw));
    expect(new HelperStore(file).list("v")[0].resources.cpus).toBeNull();
  });

  it("a pairing that cannot be written hands out no token and leaves the code usable", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helpers-"));
    const store = new HelperStore(path.join(dir, "helpers.json"));
    // From now on its file lies under a regular file: every write fails.
    writeFileSync(path.join(dir, "plain"), "x");
    (store as unknown as { file: string }).file = path.join(dir, "plain", "helpers.json");
    const { code } = store.createCode(false);
    expect(() => store.pair({ code, name: "pc", info: INFO }, "192.168.1.9")).toThrow();
    expect(store.list("v")).toEqual([]);
    const memory = new HelperStore(null);
    expect(() => memory.pair({ code, name: "pc", info: INFO }, "192.168.1.9")).toThrow(/not valid/);
    (store as unknown as { file: string | null }).file = null;
    expect(store.pair({ code, name: "pc", info: INFO }, "192.168.1.9").token).toMatch(/^rbh_/);
  });

  it("an unreadable helpers.json makes helpers unavailable without touching the file or anyone's token", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helpers-"));
    const file = path.join(dir, "helpers.json");
    writeFileSync(file, "{broken");
    const store = new HelperStore(file);
    expect(store.unavailable).toMatch(/could not be read/);
    expect(() => store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9")).toThrow(/could not be read/);
    expect(readFileSync(file, "utf8")).toBe("{broken");
    const t = await serve(store);
    try {
      expect((await t.post(`${HELPER_API}/heartbeat`, beat(), "rbh_any")).status).toBe(503);
    } finally {
      t.server.close();
    }
  });

  it("a damaged entry in its file is dropped instead of breaking every token check", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helpers-"));
    const file = path.join(dir, "helpers.json");
    const good = new HelperStore(file);
    const { token } = good.pair({ code: good.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.helpers.push({ ...stored.helpers[0], id: "bbbbbbbbbbbb", tokenHash: "abc" });
    writeFileSync(file, JSON.stringify(stored));
    const again = new HelperStore(file);
    expect(again.list("v")).toHaveLength(1);
    expect(again.verify(token)).not.toBeNull();
    expect(again.verify("rbh_other")).toBeNull();
  });

  it("says so when a helper goes silent, without waiting for it to report again", async () => {
    let now = 1_000_000;
    const store = new HelperStore(null, () => now);
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9");
    store.heartbeat(id, beat(), "192.168.1.9");
    let changes = 0;
    store.on("change", () => changes++);
    store.watchStale(5);
    await new Promise((r) => setTimeout(r, 20));
    const before = changes;
    now += 31_000;
    await new Promise((r) => setTimeout(r, 20));
    expect(changes).toBe(before + 1);
    expect(store.list("v")[0].connection).toBe("offline");
  });
});

/** The helper API over plain HTTP: the TLS around it is tested apart. */
const versionsSeen: string[] = [];
let versionSeenFails = false;
async function serve(store: HelperStore, enabled = true, coming?: (id: string) => ComingStage[]) {
  const server: Server = createServer(helperHandler({ store, tls: { key: "", cert: "", fingerprint: FP }, version: "1.3.0-abc", image: "ghcr.io/acme/reviewbot", enabled: () => enabled, limiter: new LoginLimiter(3, 60_000, 100),
    coming, versionSeen: (v) => {
    if (versionSeenFails) throw new Error("EIO: status.json");
    versionsSeen.push(v);
  } }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const post = (route: string, body: unknown, token?: string) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = request({ host: "127.0.0.1", port, path: route, method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "{}") }));
      });
      req.on("error", reject);
      req.end(data);
    });
  return { server, post };
}

describe("a helper whose pairing answer was lost", () => {
  it("is let go after ORPHAN_MS without a report, so its name and place come back; one that reported stays", () => {
    let now = 1_000_000;
    const store = new HelperStore(null, () => now);
    const removed: string[] = [];
    store.on("removed", (id: string) => removed.push(id));
    const lost = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "127.0.0.1");
    const kept = store.pair({ code: store.createCode(false).code, name: "other", info: INFO }, "127.0.0.1");
    store.heartbeat(kept.id, beat(), "127.0.0.1");
    now += ORPHAN_MS - 1;
    store.dropOrphans();
    expect(store.list("v").map((h) => h.id).sort()).toEqual([lost.id, kept.id].sort());
    now += 2;
    const again = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "127.0.0.1");
    expect(removed).toEqual([lost.id]);
    expect(store.list("v").find((h) => h.id === again.id)?.name).toBe("pc");
  });
});

describe("the helper port", () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  it("pairs with a code, then takes reports with the token and answers with the version to run", async () => {
    const store = new HelperStore(null);
    const t = await serve(store);
    servers.push(t.server);
    const paired = await t.post(`${HELPER_API}/pair`, { code: store.createCode(false).code, name: "pc", info: INFO });
    expect(paired.status).toBe(200);
    const token = String(paired.body.token);
    const answer = await t.post(`${HELPER_API}/heartbeat`, beat({ version: "1.2.0-old" }), token);
    expect(answer).toEqual({ status: 200, body: { version: "1.3.0-abc", image: "ghcr.io/acme/reviewbot", paused: false,
      coming: [], resources: null } });
    // Each report says its version (another one makes this ReviewBot check for an update).
    expect(versionsSeen.at(-1)).toBe("1.2.0-old");
    // The updater's files cannot be read: the report is still answered.
    versionSeenFails = true;
    try {
      expect(await t.post(`${HELPER_API}/heartbeat`, beat({ version: "1.2.0-old" }), token)).toEqual(answer);
    } finally {
      versionSeenFails = false;
    }
    expect((await t.post(`${HELPER_API}/heartbeat`, beat(), "rbh_nope")).status).toBe(401);
    expect((await t.post(`${HELPER_API}/heartbeat`, { state: 5 }, token)).status).toBe(400);
    expect((await t.post("/api/status", {}, token)).status).toBe(404);
  });

  it("tells a helper the stages packed for it, and only its own", async () => {
    const store = new HelperStore(null);
    const stage: ComingStage = { repo: "o/r", number: 7, stage: "Playwright 1/3", packing: "node_modules", ms: 1200 };
    const asked: string[] = [];
    const t = await serve(store, true, (id) => (asked.push(id), [stage]));
    servers.push(t.server);
    const { id, token } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "127.0.0.1");
    expect((await t.post(`${HELPER_API}/heartbeat`, beat(), token)).body.coming).toEqual([stage]);
    expect(asked).toEqual([id]);
  });

  it("limits failed pairings per address", async () => {
    const store = new HelperStore(null);
    const t = await serve(store);
    servers.push(t.server);
    for (let n = 0; n < 3; n++) expect((await t.post(`${HELPER_API}/pair`, { code: "RBX-AAAA-BBBB", name: "x", info: INFO })).status).toBe(403);
    const blocked = await t.post(`${HELPER_API}/pair`, { code: store.createCode(false).code, name: "x", info: INFO });
    expect(blocked.status).toBe(429);
  });

  it("a request-target that is not a URL is a bad request, and the port keeps answering", async () => {
    const store = new HelperStore(null);
    const t = await serve(store);
    servers.push(t.server);
    const port = (t.server.address() as { port: number }).port;
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.end("POST //[ HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
      let text = "";
      socket.on("data", (c) => (text += c));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    expect((await t.post(`${HELPER_API}/heartbeat`, beat(), "rbh_nope")).status).toBe(401);
  });

  it("counts a pairing before its body arrives: a burst of slow attempts gets no more tries than the limit", async () => {
    const store = new HelperStore(null);
    const t = await serve(store);
    servers.push(t.server);
    const port = (t.server.address() as { port: number }).port;
    const slow = () =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: `${HELPER_API}/pair`, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.flushHeaders();
        setTimeout(() => req.end(JSON.stringify({ code: "RBX-AAAA-BBBB", name: "x", info: INFO })), 200);
      });
    const statuses = await Promise.all(Array.from({ length: 10 }, slow));
    expect(statuses.filter((s) => s === 403).length).toBeLessThanOrEqual(3);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(7);
  });

  it("helpers off in the settings: every helper is told it is paused", async () => {
    const store = new HelperStore(null);
    const t = await serve(store, false);
    servers.push(t.server);
    const { token } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "127.0.0.1");
    expect((await t.post(`${HELPER_API}/heartbeat`, beat(), token)).body.paused).toBe(true);
  });
});

describe("the helper's own process", () => {
  function agentSetup(answers: { status: number; body: unknown }[], fingerprint = FP, version = "1.2.0-old") {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-agent-"));
    const updaterDir = path.join(dir, "updater");
    mkdirSync(updaterDir);
    const sent: { route: string; body: unknown; token?: string }[] = [];
    const post: Post = async (_identity, route, body, token) => {
      sent.push({ route, body, token });
      return answers.shift() ?? { status: 500, body: null };
    };
    const make = (code = "RB7-4KQ9-XM2P") =>
      new HelperAgent({
        config: { server: "https://192.168.1.10:8481", fingerprint: FP, code, name: "pc", system: "Linux", version },
        stateFile: path.join(dir, "helper.json"),
        updaterDir,
        post,
        fetchCert: async () => ({ pem: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n", fingerprint }),
        info: () => INFO,
      });
    return { dir, updaterDir, sent, make };
  }

  it("pairs once and keeps its token; when ReviewBot runs another version it asks its updater to switch, once", async () => {
    const t = agentSetup([
      { status: 200, body: { id: "a1b2c3d4e5f6", token: `rbh_${"x".repeat(43)}` } },
      { status: 200, body: { version: "1.3.0-abc", image: "ghcr.io/acme/reviewbot", paused: false } },
      { status: 200, body: { version: "1.3.0-abc", image: "ghcr.io/acme/reviewbot", paused: false } },
    ]);
    const agent = t.make();
    await agent.pair();
    expect(t.sent[0]).toMatchObject({ route: `${HELPER_API}/pair`, body: { code: "RB7-4KQ9-XM2P", name: "pc", info: INFO } });
    expect(JSON.parse(readFileSync(path.join(t.dir, "helper.json"), "utf8"))).toMatchObject({ id: "a1b2c3d4e5f6", server: "https://192.168.1.10:8481" });

    expect(await agent.heartbeat()).toBe(true);
    expect(t.sent[1].token).toBe(`rbh_${"x".repeat(43)}`);
    expect(agent.state).toBe("updating");
    expect(JSON.parse(readFileSync(path.join(t.updaterDir, FILES.settings), "utf8"))).toMatchObject({ enabled: true, tag: "1.3.0-abc", maxWaitMinutes: 0 });
    expect(readFileSync(path.join(t.updaterDir, FILES.request), "utf8")).toMatch(/^[a-f0-9]+ update\n$/);
    writeFileSync(path.join(t.updaterDir, FILES.request), "");
    await agent.heartbeat();
    // Asked once per version (again only after RESEND_MS); the next report says what the updater does.
    expect(readFileSync(path.join(t.updaterDir, FILES.request), "utf8")).toBe("");
    expect((t.sent[2].body as Heartbeat).state).toBe("updating");

    // A restart: paired already, no code needed.
    expect(t.make().identity?.id).toBe("a1b2c3d4e5f6");
  });

  it("a new code is a new install: it pairs again with it, whatever it had stored", async () => {
    const t = agentSetup([
      { status: 200, body: { id: "a1b2c3d4e5f6", token: `rbh_${"x".repeat(43)}` } },
      { status: 200, body: { id: "b1b2c3d4e5f6", token: `rbh_${"z".repeat(43)}` } },
    ]);
    await t.make().pair();
    // The same code after a restart: it keeps what it has.
    expect(t.make().identity?.id).toBe("a1b2c3d4e5f6");
    const again = t.make("RBK-GVCS-5HNF");
    expect(again.identity).toBeNull();
    await again.pair();
    expect(again.identity?.id).toBe("b1b2c3d4e5f6");
  });

  it("on ReviewBot's version its updater checks hourly again (switching asked it every minute)", async () => {
    const t = agentSetup([
      { status: 200, body: { id: "a1b2c3d4e5f6", token: `rbh_${"x".repeat(43)}` } },
      { status: 200, body: { version: "1.3.0-abc", image: "i", paused: false } },
    ], FP, "1.3.0-abc");
    writeFileSync(path.join(t.updaterDir, FILES.settings), JSON.stringify({ enabled: true, tag: "1.3.0-abc", intervalMinutes: 1, maxWaitMinutes: 0, window: "" }));
    const agent = t.make();
    await agent.pair();
    await agent.heartbeat();
    expect(JSON.parse(readFileSync(path.join(t.updaterDir, FILES.settings), "utf8"))).toMatchObject({ tag: "1.3.0-abc", intervalMinutes: 60 });
  });

  it("never pairs with a server whose certificate is not the pinned one: nothing is sent", async () => {
    const t = agentSetup([], "00:".repeat(31) + "00");
    await expect(t.make().pair()).rejects.toThrow(/another certificate/);
    expect(t.sent).toEqual([]);
  });

  it("a refused code says why; a removed helper is told so", async () => {
    const t = agentSetup([{ status: 403, body: { error: "This pairing code is not valid or has expired" } }]);
    // Refused: retrying soon only counts against the address's limit.
    await expect(t.make().pair()).rejects.toBeInstanceOf(PairingRefused);
    const u = agentSetup([
      { status: 200, body: { id: "a1b2c3d4e5f6", token: `rbh_${"y".repeat(43)}` } },
      { status: 401, body: { error: "Not paired" } },
      { status: 401, body: { error: "Not paired" } },
      { status: 401, body: { error: "Not paired" } },
    ]);
    const agent = u.make();
    await agent.pair();
    // One odd answer does not cost it its token; three in a row do.
    expect(await agent.heartbeat()).toBe(true);
    expect(await agent.heartbeat()).toBe(true);
    expect(agent.identity).not.toBeNull();
    expect(await agent.heartbeat()).toBe(false);
    // Its token is forgotten: a new code pairs it again without restarting anything.
    expect(agent.identity).toBeNull();
    expect(existsSync(path.join(u.dir, "helper.json"))).toBe(false);
    // Its code was used: it is not sent again (each try would count against the address's limit).
    const sent = u.sent.length;
    await expect(agent.pair()).rejects.toThrow(/used already/);
    await expect(u.make().pair()).rejects.toBeInstanceOf(PairingRefused);
    expect(u.sent.length).toBe(sent);
  });

  it("the address for helpers is only scheme, host and port: what the install files take", () => {
    const parse = (address: string) => settingsSchema.safeParse({ helpers: { address } }).success;
    expect(parse("https://192.168.1.100:8481")).toBe(true);
    expect(parse("https://reviewbot.local:8481/")).toBe(true);
    expect(parse("")).toBe(true);
    expect(parse("https://192.168.1.100:8481/path")).toBe(false);
    expect(parse("https://user:pw@192.168.1.100:8481")).toBe(false);
    expect(parse("http://192.168.1.100:8481")).toBe(false);
  });

});

describe("the installer", () => {
  const key = encodeHelperKey({ server: "https://192.168.1.10:8481", fingerprint: FP, code: "RB7-4KQ9-XM2P" });
  const input: InstallInput = { key, image: "ghcr.io/acme/reviewbot", version: "1.3.0-abc", memoryGb: 8, cpus: 4 };

  it("takes the helper key and the limits as parameters, checks them, and writes a BOM and CRLF for Windows PowerShell", () => {
    const text = reviewbotInstaller(input);
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).not.toMatch(/[^\r]\n/);
    expect(text).toContain(`[string]$HelperKey = '${key}',`);
    expect(text).toContain("[string]$Image = 'ghcr.io/acme/reviewbot',");
    expect(text).toContain("[int]$MemoryGB = 8,");
    expect(text).toContain("autoMemoryReclaim");
    expect(text).toContain("sparseVhd");
    // `\z`, not `$`: in .NET `$` also matches before a final newline.
    expect(text).toContain("if ($HelperKey -cnotmatch '^(rbh1\\.[A-Za-z0-9_-]{20,600})?\\z')");
    // Only the updater gets the Docker socket.
    const start = text.indexOf("$Compose = @'");
    const compose = text.slice(start, text.indexOf("\r\n'@", start));
    expect(compose.split("\r\n").filter((line) => line.includes("docker.sock"))).toEqual(["      - /var/run/docker.sock:/var/run/docker.sock"]);
    expect(compose.indexOf("docker.sock")).toBeGreaterThan(compose.indexOf("updater:"));
    expect(compose).toContain('REVIEWBOT_HELPER_KEY: "@KEY@"');
    // Started from Explorer it asks for administrator rights itself, and its window waits at the end.
    expect(text).toContain("Start-Process -FilePath 'powershell.exe' -Verb RunAs");
    expect(text.trimEnd().endsWith("Wait-End")).toBe(true);
    // The pull's progress keeps its own match: a second -match replaced $Matches and lost the layer id
    // (Windows PowerShell stopped the install with "the array index evaluated to null").
    const progress = text.slice(text.indexOf("$PullPercent = {"), text.indexOf("# ---------- the values"));
    expect(progress).not.toContain("$Matches");
    expect(progress).toContain("[regex]::Match(");
    // No cursor moves: the step line is finished in place with a carriage return.
    expect(text).not.toContain("SetCursorPosition");
    // The copy in deploy/ has no values.
    expect(reviewbotInstaller()).toContain("[string]$HelperKey = '',");
    for (const bad of [
      { key: "rbh1.x'; Remove-Item C:\\ -Recurse; '" },
      { key: "RB7-4KQ9-XM2P" },
      { version: "1.0$(whoami)" },
      { image: "ghcr.io/acme/reviewbot\nevil: true" },
      { memoryGb: 1 },
      { cpus: 0 },
    ]) expect(() => reviewbotInstaller({ ...input, ...bad } as InstallInput)).toThrow();
    expect(checkInstallInput({ ...input, key: "" }).key).toBe("");
    expect(imageRegistry("ghcr.io/acme/reviewbot")).toBe("ghcr.io");
    expect(imageRegistry("acme/reviewbot")).toBe("docker.io");
  });

  it("carries the app and asks when to start", () => {
    const text = reviewbotInstaller(input);
    expect(text).not.toContain("@@");
    // The app goes in whole (a here-string), into the locked ProgramData folder, with Start menu and desktop shortcuts.
    expect(text.replace(/\r\n/g, "\n")).toContain(appScript().trimEnd());
    expect(text).toContain("When should ReviewBot start on this computer?");
    expect(text).toContain("Start Menu\\Programs\\ReviewBot.lnk");
    // Eight steps without a key (the app is one), nine with it.
    expect(text).toContain("$script:Steps = 8");
    expect(text).toContain("$script:Steps = 9");
  });

  it("the app keeps WSL running without a window and checks that starting before log on works", () => {
    const app = appScript();
    expect(app).toContain("'--headless wsl.exe -d '");
    // The keeper starts ReviewBot itself: a start brings it up after a Stop in the app too.
    expect(app).toContain("--exec /bin/sh /opt/reviewbot/keep.sh");
    expect(app).toContain("-LogonType S4U");
    // Before log on, and at log on as well: with Fast Startup a power-on is no Windows start for the tasks.
    // Both repeat every minute: a keeper that ended at once (WSL not ready after a resume, or the keeper from before the
    // sleep that made the log-on start be ignored and then ended) starts again within a minute.
    expect(app).toContain("$triggers = @((Retrying (New-ScheduledTaskTrigger -AtStartup)), (Retrying (New-ScheduledTaskTrigger -AtLogOn -User $Config.user)))");
    expect(app.match(/-Trigger \$triggers -Principal \$principal/g)).toHaveLength(2);
    expect(app).not.toContain("-Trigger (New-ScheduledTaskTrigger");
    expect(app).toContain("$logon = Retrying (New-ScheduledTaskTrigger -AtLogOn -User $Config.user)");
    expect(app.match(/-Trigger \$logon -Principal \$principal/g)).toHaveLength(2);
    expect(app).toContain("-RepetitionInterval (New-TimeSpan -Minutes 1)).Repetition");
    expect(app).not.toContain("New-TimeSpan -Minutes 5");
    // One keeper at a time: a repeat while it runs is ignored.
    expect(app).toContain("-StartWhenAvailable -MultipleInstances IgnoreNew");
    // A Stop in the app ends the repeats (they would start it again) until the next start.
    const stop = app.slice(app.indexOf("function Stop-It"), app.indexOf("function Start-It"));
    expect(stop.indexOf("Disable-ScheduledTask -TaskName $Task")).toBeGreaterThan(stop.indexOf("Stop-ScheduledTask -TaskName $Task"));
    expect(stop.indexOf("Enable-ScheduledTask -TaskName $Task")).toBeGreaterThan(stop.indexOf("Disable-ScheduledTask -TaskName $Task"));
    expect(app).toContain("if ($mode -eq 'boot' -and (Fast-Startup))");
    expect(app).toContain("-Name HiberbootEnabled");
    // The installer passes 'desktop' for Docker Desktop: the app takes it.
    expect(app).toContain("[ValidateSet('', 'boot', 'logon', 'manual', 'desktop')][string]$SetStart");
    expect(app).toContain("return ((Get-ScheduledTask -TaskName $Task).State -eq 'Running')");
    // Older Windows 10 has no conhost --headless: wsl.exe itself then.
    expect(app).toContain("New-ScheduledTaskAction -Execute 'wsl.exe'");
    // No template pieces: it lives in a String.raw template.
    expect(app).not.toMatch(/\$\{|`/);
  });


  it("the copy in deploy/ is the one this version makes", () => {
    const copy = readFileSync(path.join(__dirname, "..", "deploy", "install-reviewbot.ps1"), "utf8");
    expect(copy.replace(/\r\n/g, "\n")).toBe(reviewbotInstaller().replace(/\r\n/g, "\n"));
  });

  it("the image of REVIEWBOT_IMAGE without its tag", () => {
    expect(imageRepo("ghcr.io/acme/reviewbot:latest")).toBe("ghcr.io/acme/reviewbot");
    expect(imageRepo("registry:5000/acme/reviewbot:1.2")).toBe("registry:5000/acme/reviewbot");
    expect(imageRepo("registry:5000/acme/reviewbot")).toBe("registry:5000/acme/reviewbot");
    expect(imageRepo("acme/reviewbot@sha256:abc")).toBe("acme/reviewbot");
  });
});

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("a job's log waiting to be sent", () => {
  it("is bounded: past the limit its middle goes, with a note, and its start and newest part stay", () => {
    let waiting = "";
    for (let n = 0; n < 1000; n++) waiting = appendLog(waiting, `line ${n} ${"x".repeat(90)}\n`, 10_000);
    expect(waiting.length).toBeLessThan(10_200);
    expect(waiting.startsWith("line 0 ")).toBe(true);
    expect(waiting).toContain("characters of the log left out");
    expect(waiting.endsWith(`line 999 ${"x".repeat(90)}\n`)).toBe(true);
    expect(appendLog("ab", "cd", 10)).toBe("abcd");
  });
});

describe("the helper port's certificate", () => {
  it.skipIf(!hasOpenssl)("a helper port that is taken turns helpers off and leaves ReviewBot running", async () => {
    const tls = ensureHelperTls(path.join(mkdtempSync(path.join(os.tmpdir(), "reviewbot-tls-")), "helper-tls"));
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as { port: number }).port;
    const server = startHelperListener({ store: new HelperStore(null), tls, version: "v", image: "i", enabled: () => true }, port, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 100));
    expect(server.listening).toBe(false);
    taken.close();
  });

  it.skipIf(!hasOpenssl)("a POST whose answer is cut short after its headers fails instead of waiting forever", async () => {
    const tls = ensureHelperTls(path.join(mkdtempSync(path.join(os.tmpdir(), "reviewbot-tls-")), "helper-tls"));
    const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100000" });
      res.write("{\"jobs\": [", () => res.socket?.end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const answer = pinnedPost({ server: `https://127.0.0.1:${port}`, fingerprint: tls.fingerprint, certPem: tls.cert }, "/helper/v1/work", {}, undefined, 5_000);
      await expect(answer).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it.skipIf(!hasOpenssl)("is made once and kept; its fingerprint is SHA-256", () => {
    const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "reviewbot-tls-")), "helper-tls");
    const first = ensureHelperTls(dir);
    expect(first.fingerprint).toMatch(/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/);
    expect(ensureHelperTls(dir).fingerprint).toBe(first.fingerprint);
  });

  it("fingerprints compare without case or separators, and only whole SHA-256 ones", () => {
    expect(sameFingerprint(FP, FP.toLowerCase().replace(/:/g, ""))).toBe(true);
    expect(sameFingerprint(FP, FP.replace(/^../, "00"))).toBe(false);
    expect(sameFingerprint("AB:CD", "abcd")).toBe(false);
  });
});
