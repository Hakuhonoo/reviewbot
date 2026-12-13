import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Admin } from "../src/admin.js";
import { KeyStore } from "../src/ai/keys.js";
import { parseConfig } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import { RunStore } from "../src/core/runs.js";
import { STALE_MS, Updater } from "../src/updater/channel.js";
import { inWindow, parseLog, parseRequest, parseSettings, parseStatus, requestFile, settingsFile } from "../src/updater/protocol.js";

function setup(mounted = true) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-updater-"));
  const shared = path.join(dir, "updater");
  if (mounted) mkdirSync(shared);
  const config = new ConfigStore(path.join(dir, "config.json"));
  let now = Date.parse("2026-10-19T09:00:00Z");
  const updater = new Updater(shared, config, () => now);
  const admin = new Admin(config, {} as Bot, new RunStore(path.join(dir, "runs"), path.join(dir, "logs")), new KeyStore(path.join(dir, "ai-keys.json")), updater);
  return { shared, updater, admin, advance: (ms: number) => (now += ms) };
}

const status = (fields: Record<string, unknown>) =>
  JSON.stringify({
    updatedAt: "2026-10-19T09:00:00Z",
    image: "ghcr.io/acme/reviewbot:latest",
    state: "idle",
    current: { id: "sha256:aaa", version: "1.0.0" },
    latest: { id: "sha256:aaa", version: "1.0.0" },
    handled: "",
    ...fields,
  });

describe("update settings", () => {
  it("default to automatic updates of the compose file's tag every 5 minutes", () => {
    expect(parseConfig({}).settings.updates).toEqual({ enabled: true, tag: "", intervalMinutes: 5, maxWaitMinutes: 120, window: "" });
  });

  it("reject tags and windows the updater could not use", () => {
    expect(() => parseConfig({ settings: { updates: { tag: "latest; rm -rf /" } } })).toThrow(/tag/);
    expect(() => parseConfig({ settings: { updates: { tag: "ghcr.io/evil/image:latest" } } })).toThrow(/tag/);
    expect(() => parseConfig({ settings: { updates: { window: "2:00-6:00" } } })).toThrow(/HH:MM/);
    expect(() => parseConfig({ settings: { updates: { window: "24:00-06:00" } } })).toThrow(/HH:MM/);
    expect(() => parseConfig({ settings: { updates: { intervalMinutes: 0 } } })).toThrow();
    expect(parseConfig({ settings: { updates: { window: "22:30-04:00", tag: "1.4.0-f43952e" } } }).settings.updates).toMatchObject({ window: "22:30-04:00", tag: "1.4.0-f43952e" });
  });

  it("a partial change keeps the other update fields", () => {
    const { admin } = setup();
    admin.updateSettings({ updates: { tag: "1.4.0", window: "02:00-06:00" } });
    const after = admin.updateSettings({ updates: { enabled: false } });
    expect(after.updates).toEqual({ enabled: false, tag: "1.4.0", intervalMinutes: 5, maxWaitMinutes: 120, window: "02:00-06:00" });
    expect(() => admin.updateSettings({ updates: { window: "soon" } })).toThrow(/HH:MM/);
    expect(admin.getSettings().updates.enabled).toBe(false);
  });

  it("are handed to the updater as JSON, rewritten on every change, readable by root only", () => {
    const updates = { enabled: false, tag: "", intervalMinutes: 10, maxWaitMinutes: 0, window: "22:00-04:00" };
    expect(parseSettings(settingsFile(updates))).toEqual(updates);
    expect(parseSettings('{"tag":"bad tag"}')).toBeNull();
    expect(parseSettings("nope")).toBeNull();
    const { shared, updater, admin } = setup();
    updater.start(false);
    const file = path.join(shared, "settings.json");
    expect(parseSettings(readFileSync(file, "utf8"))?.enabled).toBe(true);
    admin.updateSettings({ updates: { intervalMinutes: 30 } });
    expect(parseSettings(readFileSync(file, "utf8"))?.intervalMinutes).toBe(30);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    updater.stop();
  });
});

describe("updater state", () => {
  it("without the volume: not mounted, and a request explains what to do", () => {
    const { updater } = setup(false);
    updater.start(false);
    expect(updater.state()).toMatchObject({ mounted: false, connection: "never", status: null, log: [] });
    expect(() => updater.request("check")).toThrow(/docker-compose/);
    updater.stop();
  });

  it("is online while the updater writes its status, stale after a minute of silence", () => {
    const { shared, updater, advance } = setup();
    expect(updater.state().connection).toBe("never");
    writeFileSync(path.join(shared, "status.json"), status({ state: "waiting-idle", latest: { id: "sha256:bbb", version: "1.1.0" } }));
    expect(updater.state()).toMatchObject({ connection: "online", status: { state: "waiting-idle", latest: { version: "1.1.0" } } });
    advance(STALE_MS + 1);
    expect(updater.state().connection).toBe("stale");
  });

  it("keeps a request pending until the updater reports it handled", () => {
    const { shared, updater } = setup();
    const { pending } = updater.request("update");
    expect(pending).toMatchObject({ action: "update" });
    expect(parseRequest(readFileSync(path.join(shared, "request"), "utf8"))).toEqual({ id: pending!.id, action: "update", at: Date.parse(pending!.at) });
    writeFileSync(path.join(shared, "status.json"), status({ handled: "someone-else" }));
    expect(updater.state().pending).not.toBeNull();
    writeFileSync(path.join(shared, "status.json"), status({ handled: pending!.id }));
    expect(updater.state().pending).toBeNull();
    expect(() => updater.request("reboot" as "check")).toThrow(/check/);
  });

  it("treats what the updater wrote as data: bad files are ignored, unknown values fall back, text is bounded", () => {
    expect(parseStatus("{not json")).toBeNull();
    expect(parseStatus(null)).toBeNull();
    const odd = parseStatus(status({ state: "dancing", lastError: "x".repeat(10_000), current: 42 }))!;
    expect(odd.state).toBe("idle");
    expect(odd.lastError).toBe("");
    expect(odd.current).toEqual({ id: "", version: "" });
    const log = parseLog(['{"at":"1","level":"ok","text":"updated"}', "broken", '{"at":"2","level":"weird","text":"pulled"}', ""].join("\n"));
    expect(log).toEqual([
      { at: "2", level: "info", text: "pulled" },
      { at: "1", level: "ok", text: "updated" },
    ]);
  });

  it("a heartbeat alone reaches the listeners every 30 s, not at every tick of the updater", () => {
    const { shared, updater, advance } = setup();
    const seen: unknown[] = [];
    updater.on("change", (s: unknown) => seen.push(s));
    const poll = () => (updater as unknown as { changed(): void }).changed();
    const at = (s: number) => new Date(Date.parse("2026-10-19T09:00:00Z") + s * 1000).toISOString();
    writeFileSync(path.join(shared, "status.json"), status({ updatedAt: at(0) }));
    poll();
    expect(seen).toHaveLength(1);
    for (const s of [5, 10, 15, 20, 25]) {
      advance(5_000);
      writeFileSync(path.join(shared, "status.json"), status({ updatedAt: at(s) }));
      poll();
    }
    expect(seen).toHaveLength(1);
    advance(5_000);
    writeFileSync(path.join(shared, "status.json"), status({ updatedAt: at(30) }));
    poll();
    expect(seen).toHaveLength(2);
    // Anything else goes out at once, the log included.
    writeFileSync(path.join(shared, "status.json"), status({ updatedAt: at(35), state: "checking" }));
    poll();
    expect(seen).toHaveLength(3);
    writeFileSync(path.join(shared, "log.jsonl"), '{"at":"1","level":"info","text":"checking"}\n');
    poll();
    expect(seen).toHaveLength(4);
    expect(updater.state().log.map((e) => e.text)).toEqual(["checking"]);
  });

  it("tells listeners when what the updater shows changes", () => {
    const { shared, updater } = setup();
    const seen: unknown[] = [];
    updater.on("change", (s: unknown) => seen.push(s));
    updater.request("check");
    expect(seen).toHaveLength(1);
    writeFileSync(path.join(shared, "log.jsonl"), '{"at":"1","level":"info","text":"checking"}\n');
    updater.request("check");
    expect(seen).toHaveLength(2);
  });
});

describe("protocol", () => {
  it("windows are UTC, may cross midnight, and an empty one is always open", () => {
    const at = (hhmm: string) => new Date(`2026-10-19T${hhmm}:00Z`);
    expect(inWindow("", at("12:00"))).toBe(true);
    expect(inWindow("02:00-06:00", at("02:00"))).toBe(true);
    expect(inWindow("02:00-06:00", at("05:59"))).toBe(true);
    expect(inWindow("02:00-06:00", at("06:00"))).toBe(false);
    expect(inWindow("22:00-04:00", at("23:30"))).toBe(true);
    expect(inWindow("22:00-04:00", at("03:00"))).toBe(true);
    expect(inWindow("22:00-04:00", at("12:00"))).toBe(false);
    expect(inWindow("05:00-05:00", at("12:00"))).toBe(true);
  });

  it("requests are an id and one of two actions; anything else is ignored", () => {
    expect(parseRequest("abc123 check\n")).toEqual({ id: "abc123", action: "check", at: null });
    expect(parseRequest("abc123 update\n1765000000000\n")).toEqual({ id: "abc123", action: "update", at: 1765000000000 });
    expect(parseRequest("abc123 update\nsoon\n")).toEqual({ id: "abc123", action: "update", at: null });
    // An older updater reads the first line only: the time on its own line keeps that line as it was.
    expect(requestFile("abc123", "check", 1765000000000).split("\n")[0]).toBe("abc123 check");
    expect(parseRequest("abc123 rm -rf /")).toBeNull();
    expect(parseRequest("")).toBeNull();
    expect(parseRequest(null)).toBeNull();
  });
});
