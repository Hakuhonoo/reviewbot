import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KeyStore } from "../src/ai/keys.js";
import { Admin } from "../src/admin.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { HelperAgent, type HelperRuntimeStatus } from "../src/helpers/agent.js";
import { decodeHelperKey, encodeHelperKey, leaveHelperMode, readHelperMode, SPARE_MS, spendCode, spentCodes, startMode, writeHelperMode, type HelperKey } from "../src/helpers/mode.js";
import { heartbeatResponseSchema } from "../src/helpers/protocol.js";
import { helperCapacity, HelperStore } from "../src/helpers/store.js";
import { Updater } from "../src/updater/channel.js";

const FP = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).toUpperCase().padStart(2, "0").slice(-2)).join(":");
const OTHER_FP = Array.from({ length: 32 }, () => "AB").join(":");
const KEY: HelperKey = { server: "https://192.168.1.10:8481", fingerprint: FP, code: "RB7-4KQ9-XM2P" };

function files() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helper-mode-"));
  return { dir, mode: path.join(dir, "helper-mode.json"), state: path.join(dir, "helper.json"), spent: path.join(dir, "helper.json.spent-code") };
}

describe("the helper key", () => {
  it("carries the address, the whole fingerprint and the code, and comes back the same", () => {
    const key = encodeHelperKey({ ...KEY, server: "https://192.168.1.10:8481/" });
    expect(key).toMatch(/^rbh1\.[A-Za-z0-9_-]+$/);
    expect(decodeHelperKey(`  ${key}\n`)).toEqual(KEY);
    expect(decodeHelperKey(encodeHelperKey({ ...KEY, server: "https://[fd00::1]:9000" })).server).toBe("https://[fd00::1]:9000");
  });

  it("refuses what is not a whole helper key", () => {
    const key = encodeHelperKey(KEY);
    expect(() => decodeHelperKey("RB7-4KQ9-XM2P")).toThrow(/Not a helper key/);
    expect(() => decodeHelperKey(key.slice(0, 30))).toThrow();
    expect(() => decodeHelperKey(`rbh1.${Buffer.from(`https://x:1 ${"A".repeat(10)} RB7-4KQ9-XM2P`).toString("base64url")}`)).toThrow(/damaged/);
    expect(() => decodeHelperKey(`rbh1.${Buffer.from(`http://x:1 ${"A".repeat(64)} RB7-4KQ9-XM2P`).toString("base64url")}`)).toThrow(/address/);
    expect(() => decodeHelperKey(`rbh1.${Buffer.from(`https://x:1/p ${"A".repeat(64)} RB7-4KQ9-XM2P`).toString("base64url")}`)).toThrow(/address/);
    expect(() => encodeHelperKey({ ...KEY, code: "RB7-4KQ9-XM2P'; x" })).toThrow(/code/);
    expect(() => encodeHelperKey({ ...KEY, fingerprint: "AB:CD" })).toThrow(/fingerprint/);
  });
});

describe("helper mode", () => {
  it("REVIEWBOT_HELPER_KEY turns it on once; leaving it sticks; a new key joins again", () => {
    const f = files();
    const said: string[] = [];
    const log = (t: string) => said.push(t);
    expect(startMode(f, undefined, log)).toBeNull();
    const mode = startMode(f, encodeHelperKey(KEY), log);
    expect(mode).toMatchObject(KEY);
    expect(readHelperMode(f.mode)).toMatchObject(KEY);
    // The same key again (every restart): the same mode, not written again.
    const before = readFileSync(f.mode, "utf8");
    expect(startMode(f, encodeHelperKey(KEY), log)).toMatchObject(KEY);
    expect(readFileSync(f.mode, "utf8")).toBe(before);
    // Left: the key in the environment does not turn it on again.
    writeFileSync(f.state, "{}");
    leaveHelperMode(f);
    expect(existsSync(f.mode)).toBe(false);
    expect(existsSync(f.state)).toBe(false);
    expect(readFileSync(f.spent, "utf8").trim()).toBe(KEY.code);
    expect(startMode(f, encodeHelperKey(KEY), log)).toBeNull();
    // A new key (the installer run again with it) joins with that one.
    const next = { ...KEY, code: "RB8-AAAA-BBBB" };
    expect(startMode(f, encodeHelperKey(next), log)).toMatchObject(next);
    // A broken one changes nothing and says why.
    expect(startMode(f, "rbh1.broken", log)).toMatchObject(next);
    expect(said.some((t) => t.includes("REVIEWBOT_HELPER_KEY is ignored"))).toBe(true);
  });

  it("the installer's key never comes back once used, though another key was used after it", () => {
    const f = files();
    const log = () => {};
    const x = encodeHelperKey(KEY);
    const y = { ...KEY, code: "RB8-YYYY-YYYY" };
    // Installed with X; the agent pairs with it.
    startMode(f, x, log);
    spendCode(f.spent, KEY.code);
    // Left, then joined another ReviewBot with Y from Settings (the agent pairs with Y).
    leaveHelperMode(f);
    writeHelperMode(f.mode, y);
    spendCode(f.spent, y.code);
    // A restart (an update, a recreated container) still has X in its environment: it stays with Y.
    expect(startMode(f, x, log)).toMatchObject(y);
    // And after leaving Y too, X does not turn helper mode on again.
    leaveHelperMode(f);
    expect(startMode(f, x, log)).toBeNull();
    expect([...spentCodes(f.spent)]).toEqual([KEY.code, y.code]);
  });

  it("an installer's key that never paired does not override a key pasted later", () => {
    const f = files();
    const x = encodeHelperKey(KEY);
    const y = { ...KEY, code: "RB9-PPPP-QQQQ" };
    // Installed with X; the main ReviewBot was not reachable, so X was never used.
    expect(startMode(f, x, () => {})).toMatchObject(KEY);
    // Y pasted in Settings; every restart still has X in the environment.
    writeHelperMode(f.mode, y);
    expect(startMode(f, x, () => {})).toMatchObject(y);
    expect(startMode(f, x, () => {})).toMatchObject(y);
  });

  it("a new key of the main ReviewBot it is paired with keeps the pairing (the installer run again)", () => {
    const f = files();
    expect(startMode(f, encodeHelperKey(KEY), () => {})).toMatchObject(KEY);
    // Paired: the agent keeps its identity.
    writeFileSync(f.state, "{}");
    const again = { ...KEY, code: "RB5-AGAI-NNNN" };
    // The pairing stays; the new code is kept as a spare.
    expect(startMode(f, encodeHelperKey(again), () => {}, () => 1_000)).toEqual({ ...KEY, since: expect.any(String), spareCode: again.code, spareUntil: 1_000 + SPARE_MS });
    expect(readHelperMode(f.mode)?.spareCode).toBe(again.code);
    // Not paired yet (the first key never got through): the new key is taken.
    rmSync(f.state);
    const third = { ...KEY, code: "RB6-THRD-KEYY" };
    expect(startMode(f, encodeHelperKey(third), () => {})).toMatchObject(third);
    // Another main ReviewBot's key: it joins that one.
    writeFileSync(f.state, "{}");
    const other = { ...KEY, server: "https://192.168.1.50:8481", code: "RB7-OTHR-MAIN" };
    expect(startMode(f, encodeHelperKey(other), () => {})).toMatchObject(other);
  });

  it("a helper the main ReviewBot removed joins again with the spare code, never while its token is taken", async () => {
    const f = files();
    const sent: { route: string; body: { code?: string } }[] = [];
    let answers = [401, 401, 401];
    const agent = new HelperAgent({
      config: { ...KEY, spareCode: "RB5-SPAR-ECOD", spareUntil: 10_000, name: "pc", system: "Linux", version: "1" },
      now: () => 5_000,
      stateFile: f.state,
      updaterDir: path.join(f.dir, "updater"),
      post: async (_t, route, body) => {
        sent.push({ route, body: body as { code?: string } });
        if (route.endsWith("/pair")) return { status: 200, body: { id: "abcdefabcdef", token: `rbh_${"b".repeat(43)}` } };
        return { status: answers.shift() ?? 200, body: { version: "1", image: "x", paused: false } };
      },
      fetchCert: async () => ({ pem: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n", fingerprint: FP }),
    });
    // Paired before (the old token): it reports.
    agent.identity = { server: KEY.server, fingerprint: FP, certPem: "x", id: "111111111111", token: `rbh_${"a".repeat(43)}` };
    expect(await agent.heartbeat()).toBe(true);
    expect(await agent.heartbeat()).toBe(true);
    expect(sent.filter((s) => s.route.endsWith("/pair"))).toEqual([]);
    // The third refusal: the token is gone, the spare code takes over.
    expect(await agent.heartbeat()).toBe(true);
    await agent.pair();
    expect(sent.filter((s) => s.route.endsWith("/pair")).map((s) => s.body.code)).toEqual(["RB5-SPAR-ECOD"]);
    expect(agent.identity?.id).toBe("abcdefabcdef");
  });

  it("takes the resources the main ReviewBot sends with every answer, and its stages at once from them", async () => {
    const f = files();
    let resources: unknown = { cpus: 6, memoryMb: 12_288, capacity: 3, databaseMemoryMb: 2048 };
    const agent = new HelperAgent({
      config: { ...KEY, name: "pc", system: "Linux", version: "1" },
      stateFile: f.state,
      updaterDir: path.join(f.dir, "updater"),
      post: async () => ({ status: 200, body: { version: "1", image: "x", paused: false, resources } }),
      fetchCert: async () => ({ pem: "", fingerprint: FP }),
    });
    agent.identity = { server: KEY.server, fingerprint: FP, certPem: "x", id: "111111111111", token: `rbh_${"a".repeat(43)}` };
    const info = { system: "Linux", arch: "x64", cpus: 8, memoryMb: 16_384 };
    // Until the main ReviewBot answers, its resources are not known (none would give back the installed limits).
    expect(agent.resourcesKnown).toBe(false);
    expect(await agent.heartbeat()).toBe(true);
    expect(agent.resourcesKnown).toBe(true);
    expect(agent.resources).toEqual({ cpus: 6, memoryMb: 12_288, capacity: 3, databaseMemoryMb: 2048 });
    expect(helperCapacity(info, agent.resources)).toBe(3);
    // Cleared there (or an older ReviewBot): as installed again, its stages at once by its cores and memory.
    resources = undefined;
    expect(await agent.heartbeat()).toBe(true);
    expect(agent.resources).toBeNull();
    expect(helperCapacity(info, agent.resources)).toBe(4);
  });

  it("a spare code past its minutes is never sent (it could not pair any more)", async () => {
    const f = files();
    let pairs = 0;
    const agent = new HelperAgent({
      config: { ...KEY, spareCode: "RB5-SPAR-ECOD", spareUntil: 10_000, name: "pc", system: "Linux", version: "1" },
      now: () => 20_000,
      stateFile: f.state,
      updaterDir: path.join(f.dir, "updater"),
      post: async (_t, route) => {
        if (route.endsWith("/pair")) pairs++;
        return { status: 401, body: {} };
      },
    });
    agent.identity = { server: KEY.server, fingerprint: FP, certPem: "x", id: "111111111111", token: `rbh_${"a".repeat(43)}` };
    await agent.heartbeat();
    await agent.heartbeat();
    // Forgotten, with no good spare: it says the helper is removed.
    expect(await agent.heartbeat()).toBe(false);
    expect(pairs).toBe(0);
  });

  it("a damaged date in the mode file does not stop the start", () => {
    const f = files();
    writeFileSync(f.mode, JSON.stringify({ ...KEY, since: "not a date" }));
    writeFileSync(f.state, "{}");
    expect(startMode(f, encodeHelperKey({ ...KEY, code: "RB5-AGAI-NNNN" }), () => {})).toMatchObject({ ...KEY, spareCode: "RB5-AGAI-NNNN" });
  });

  it("a mode file that is not a valid key counts as no helper mode", () => {
    const f = files();
    writeFileSync(f.mode, JSON.stringify({ server: "http://x", fingerprint: "AB", code: "x" }));
    expect(readHelperMode(f.mode)).toBeNull();
    writeHelperMode(f.mode, KEY);
    expect(readHelperMode(f.mode)).toMatchObject(KEY);
  });

  it("a stopped helper sends nothing and writes no pairing (leaving helper mode)", async () => {
    const f = files();
    let posts = 0;
    const agent = new HelperAgent({
      config: { ...KEY, name: "pc", system: "Linux", version: "1" },
      stateFile: f.state,
      updaterDir: path.join(f.dir, "updater"),
      post: async () => {
        posts++;
        // Stopped while its pairing was on the way.
        agent.stopped = true;
        return { status: 200, body: { id: "abcdefabcdef", token: `rbh_${"a".repeat(43)}` } };
      },
      fetchCert: async () => ({ pem: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n", fingerprint: FP }),
    });
    await agent.pair();
    expect(posts).toBe(1);
    expect(existsSync(f.state)).toBe(false);
    await agent.pair();
    expect(await agent.heartbeat()).toBe(true);
    expect(posts).toBe(1);
  });


  it("a helper keeps the stages on their way from each report, replacing the last list", async () => {
    const f = files();
    const lists = [[{ repo: "o/r", number: 3, stage: "E2E 1/3", packing: "node_modules", ms: 90_000 }], []];
    const agent = new HelperAgent({
      config: { ...KEY, name: "pc", system: "Linux", version: "1" },
      stateFile: f.state,
      updaterDir: path.join(f.dir, "updater"),
      post: async () => ({ status: 200, body: { version: "1", image: "x", paused: false, coming: lists.shift() } }),
      fetchCert: async () => ({ pem: "x", fingerprint: FP }),
    });
    agent.identity = { server: KEY.server, fingerprint: FP, certPem: "x", id: "111111111111", token: `rbh_${"a".repeat(43)}` };
    await agent.heartbeat();
    expect(agent.coming).toEqual([{ repo: "o/r", number: 3, stage: "E2E 1/3", packing: "node_modules", ms: 90_000 }]);
    expect(agent.comingAt).toBeGreaterThan(0);
    await agent.heartbeat();
    expect(agent.coming).toEqual([]);
  });

  it("an older ReviewBot's answer has no stages on their way; a broken list is dropped, not fatal", () => {
    expect(heartbeatResponseSchema.parse({ version: "1", image: "x", paused: false }).coming).toEqual([]);
    expect(heartbeatResponseSchema.parse({ version: "1", image: "x", paused: false, coming: "nope" }).coming).toEqual([]);
    const one = heartbeatResponseSchema.parse({ version: "1", image: "x", paused: false, coming: [{ repo: "o/r", number: 1, stage: "E2E", packing: "something new", ms: -5 }] }).coming;
    expect(one).toEqual([{ repo: "o/r", number: 1, stage: "E2E", packing: "workspace", ms: 0 }]);
  });

  it("the resources set for it come with the answer; an older ReviewBot's answer or a broken one means as installed", () => {
    const base = { version: "1", image: "x", paused: false };
    expect(heartbeatResponseSchema.parse(base).resources).toBeNull();
    expect(heartbeatResponseSchema.parse({ ...base, resources: "nope" }).resources).toBeNull();
    // A value out of bounds drops them all: a helper never applies half of what was set.
    expect(heartbeatResponseSchema.parse({ ...base, resources: { cpus: 0, memoryMb: 8192 } }).resources).toBeNull();
    expect(heartbeatResponseSchema.parse({ ...base, resources: { cpus: 6, memoryMb: 12_288, capacity: 3 } }).resources).toEqual({ cpus: 6, memoryMb: 12_288, capacity: 3, databaseMemoryMb: null });
  });
});

describe("helper mode in the admin API", () => {
  function admin() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-helper-admin-"));
    const config = new ConfigStore(path.join(dir, "config.json"));
    const a = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), new KeyStore(path.join(dir, "keys.json")), new Updater(path.join(dir, "updater"), config));
    return { a, config, dir };
  }

  it("entering checks the key and refuses this ReviewBot's own key; leaving needs helper mode", async () => {
    const { a, dir } = admin();
    expect(a.helperMode()).toEqual({ on: false, repos: 0 });
    await expect(a.enterHelperMode({ key: encodeHelperKey(KEY) })).rejects.toThrow(/not available/);
    const entered: HelperKey[] = [];
    a.allowHelperMode({ enter: async (key) => void entered.push(key) });
    await expect(a.enterHelperMode({})).rejects.toThrow(/Send \{key\}/);
    await expect(a.enterHelperMode({ key: "RB7-4KQ9-XM2P" })).rejects.toThrow(/Not a helper key/);
    a.attachHelpers(new HelperStore(path.join(dir, "helpers.json")), { fingerprint: FP, port: 8081, version: "1", image: "x" });
    await expect(a.enterHelperMode({ key: encodeHelperKey(KEY) })).rejects.toThrow(/this ReviewBot itself/);
    expect(entered).toEqual([]);
    await expect(a.enterHelperMode({ key: encodeHelperKey({ ...KEY, fingerprint: OTHER_FP }) })).resolves.toMatchObject({ ok: true, server: KEY.server });
    expect(entered).toEqual([{ ...KEY, fingerprint: OTHER_FP }]);
    expect(() => a.leaveHelperMode()).toThrow(/does not work as a helper/);
  });

  it("in helper mode it reports the helper and leaves it on request", async () => {
    const { a } = admin();
    let left = 0;
    const status: HelperRuntimeStatus = { server: KEY.server, paired: true, id: "abcdefabcdef", state: "busy", paused: false, version: "1", wanted: "1", error: "", refused: false,
      capacity: 2, running: [{ repo: "o/r", number: 4, stage: "Tests", startedAt: 1 }], coming: [] };
    expect(a.helperActivity()).toBeNull();
    const activity = { now: 10, capacity: 2, stages: [{ repo: "o/r", number: 3, stage: "Build", startedAt: 1, endedAt: 2, outcome: "passed" as const }], online: [{ from: 0, to: 10 }] };
    a.attachHelperMode({ status: () => status, leave: () => left++, activity: () => activity });
    expect(a.helperMode()).toMatchObject({ on: true, paired: true, running: [{ stage: "Tests" }] });
    expect(a.helperActivity()).toEqual(activity);
    expect(a.helperModeStatus()?.running.length).toBe(1);
    await expect(a.enterHelperMode({ key: encodeHelperKey(KEY) })).rejects.toThrow(/already/);
    expect(a.leaveHelperMode()).toEqual({ ok: true, restarting: true });
    expect(left).toBe(1);
  });

  it("the address check says whether this ReviewBot answers there", async () => {
    const { a, dir } = admin();
    a.attachHelpers(new HelperStore(path.join(dir, "helpers.json")), { fingerprint: FP, port: 8081, version: "1", image: "x" });
    const asked: string[] = [];
    a.peerCertificate = async (host, port) => {
      asked.push(`${host}:${port}`);
      if (host === "192.168.1.10") return { fingerprint: FP };
      if (host === "192.168.1.20") return { fingerprint: OTHER_FP };
      throw new Error(`no answer from ${host}:${port}`);
    };
    expect(await a.checkHelperAddress({ address: "https://192.168.1.10:8481" })).toEqual({ result: "ok", detail: "" });
    expect((await a.checkHelperAddress({ address: "https://192.168.1.20:8481" })).result).toBe("other");
    expect(await a.checkHelperAddress({ address: "https://192.168.1.101:8481" })).toEqual({ result: "none", detail: "no answer from 192.168.1.101:8481" });
    expect(asked).toEqual(["192.168.1.10:8481", "192.168.1.20:8481", "192.168.1.101:8481"]);
    await expect(a.checkHelperAddress({ address: "http://192.168.1.10:8481" })).rejects.toThrow(/Not an address/);
    await expect(a.checkHelperAddress({})).rejects.toThrow(/Send \{address\}/);
  });

  it("a new pairing code comes with its helper key once this ReviewBot's address is set", () => {
    const { a, config, dir } = admin();
    a.attachHelpers(new HelperStore(path.join(dir, "helpers.json")), { fingerprint: FP, port: 8081, version: "1.3.0", image: "ghcr.io/acme/reviewbot" });
    expect(a.createHelperCode({}).key).toBe("");
    config.update((c) => {
      c.settings.helpers.address = "https://192.168.1.10:8481";
    });
    const made = a.createHelperCode({});
    expect(decodeHelperKey(made.key)).toEqual({ server: "https://192.168.1.10:8481", fingerprint: FP, code: made.code });
    const file = a.helperInstallFile({ code: made.code, memoryGb: "6", cpus: "3" });
    expect(file.filename).toBe("install-reviewbot.ps1");
    expect(file.content).toContain(`[string]$HelperKey = '${made.key}',`);
    expect(file.content).toContain("[int]$Cpus = 3");
  });
});

describe("a helper on another version", () => {
  it("makes this ReviewBot check for an update, once per version an hour; not for its own or the known newest", async () => {
    const { VersionCheck } = await import("../src/helpers/version-check.js");
    let now = 0;
    let latest = "";
    const asked: string[] = [];
    let reads = 0;
    const check = new VersionCheck((v) => asked.push(v), "1.2.0-aaa", () => (reads++, { latest, pending: false }), () => now);
    expect(check.seen("1.2.0-aaa")).toBe(false);
    expect(check.seen("")).toBe(false);
    expect(check.seen("1.2.0-bbb")).toBe(true);
    // Every report (5 s): asked once, and the updater's files are not read again for it.
    now += 5_000;
    reads = 0;
    expect(check.seen("1.2.0-bbb")).toBe(false);
    expect(reads).toBe(0);
    // The updater found it meanwhile: it switches when it may, nothing more to ask.
    latest = "1.2.0-bbb";
    now += 2 * 60 * 60_000;
    expect(check.seen("1.2.0-bbb")).toBe(false);
    // Another version, and the first again after an hour (not known as the newest any more), 10 min apart.
    latest = "";
    expect(check.seen("1.2.0-ccc")).toBe(true);
    expect(check.seen("1.2.0-bbb")).toBe(false);
    now += 10 * 60_000;
    expect(check.seen("1.2.0-bbb")).toBe(true);
    expect(asked).toEqual(["1.2.0-bbb", "1.2.0-ccc", "1.2.0-bbb"]);
  });

  it("a helper reporting a new string every time asks at most once every 10 minutes; what is not a version is ignored", async () => {
    const { VersionCheck } = await import("../src/helpers/version-check.js");
    let now = 0;
    const asked: string[] = [];
    const check = new VersionCheck((v) => asked.push(v), "1.2.0-aaa", () => ({ latest: "", pending: false }), () => now);
    for (let n = 0; n < 240; n++, now += 5_000) check.seen(`1.2.${n}`);
    // 20 minutes of reports, each a different version.
    expect(asked).toEqual(["1.2.0", "1.2.120"]);
    now += 60 * 60_000;
    for (const bad of ["1.2\nforged log line", "\u001b[31mred", " 1.2", "-1", "a".repeat(101), "../x"]) expect(check.seen(bad)).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it("never replaces a request the updater has not read yet (an admin's Update now); asks once it is handled", async () => {
    const { updaterVersionCheck } = await import("../src/helpers/version-check.js");
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-vc-"));
    const updaterDir = path.join(dir, "updater");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(updaterDir);
    const updater = new Updater(updaterDir, new ConfigStore(path.join(dir, "config.json")));
    const requestFile = path.join(updaterDir, "request");
    const update = updater.request("update").pending!;
    const check = updaterVersionCheck(updater, "1.2.0-aaa");
    expect(check.seen("1.2.0-bbb")).toBe(false);
    expect(readFileSync(requestFile, "utf8")).toMatch(new RegExp(`^${update.id} update\n\\d+\n$`));
    // The updater handled it (and found nothing newer): the next report asks for a check.
    rmSync(requestFile);
    const status = { updatedAt: new Date().toISOString(), image: "x", state: "idle", current: { id: "", version: "1.2.0-aaa" }, latest: { id: "", version: "1.2.0-aaa" }, lastCheckAt: "", lastCheckOk: true, waitingSince: "", deadline: "", lastError: "", handled: update.id, step: "" };
    writeFileSync(path.join(updaterDir, "status.json"), JSON.stringify(status));
    expect(updater.state().pending).toBeNull();
    expect(check.seen("1.2.0-bbb")).toBe(true);
    expect(readFileSync(requestFile, "utf8")).toMatch(/^[a-f0-9]{12} check\n\d+\n$/);
  });
});
