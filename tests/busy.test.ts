import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { busySpans, peakSpans } from "../src/core/busy.js";
import type { RunRecord, StageRun } from "../src/core/runs.js";
import type { Heartbeat, HelperInfo } from "../src/helpers/protocol.js";
import { HelperStore, ONLINE_KEEP_MS } from "../src/helpers/store.js";

const MIN = 60_000;
const T = Date.parse("2026-12-13T08:00:00Z");
const at = (m: number) => T + m * MIN;

const stage = (id: string, patch: Partial<StageRun>): StageRun => ({ id, name: id, kind: "command", state: "success", description: "", ...patch });
const run = (id: string, stages: StageRun[], patch: Partial<RunRecord> = {}) =>
  ({ id, repo: "acme/app", number: 1, sha: "abc", reason: "test", queuedAt: at(0), startedAt: at(0), finishedAt: at(120), status: "merged", stages, ...patch }) as RunRecord;

describe("busy spans (Today strip of the Helpers page)", () => {
  it("counts a place here from its room until it ended, and leaves out waiting and AI reviews", () => {
    const r = run("r1", [
      stage("build", { startedAt: at(0), slotAt: at(5), finishedAt: at(20) }),
      // Waited for room and was cancelled before it got one: held nothing.
      stage("e2e", { state: "cancelled", startedAt: at(0), finishedAt: at(3) }),
      stage("review", { kind: "ai-review", startedAt: at(0), finishedAt: at(30) }),
    ]);
    expect(busySpans([r], at(-60))).toEqual({ here: [{ from: at(5), to: at(20), stage: "r1/build" }], helpers: {} });
  });

  it("puts a stage on its helper from when it was sent, and a dropped one partly there and partly here", () => {
    const r = run("r2", [
      stage("unit", { startedAt: at(0), slotAt: at(1), finishedAt: at(10), where: { helperId: "h1", helper: "office-pc" } }),
      stage("e2e", { startedAt: at(0), slotAt: at(12), finishedAt: at(30), where: { helperId: "h1", helper: "office-pc", fellBack: "gone", sentAt: at(2), droppedAt: at(8) } }),
      // From before the times were kept: only the part here is known.
      stage("lint", { startedAt: at(0), slotAt: at(15), finishedAt: at(16), where: { helperId: "h1", helper: "office-pc", fellBack: "gone" } }),
    ]);
    const spans = busySpans([r], at(-60));
    expect(spans.helpers).toEqual({ h1: [{ from: at(1), to: at(10), stage: "r2/unit" }, { from: at(2), to: at(8), stage: "r2/e2e" }] });
    expect(spans.here).toEqual([{ from: at(12), to: at(30), stage: "r2/e2e" }, { from: at(15), to: at(16), stage: "r2/lint" }]);
  });

  it("counts the shards of a split stage at their own places, under the one stage", () => {
    const r = run("r3", [
      stage("e2e", {
        startedAt: at(0), slotAt: at(0), finishedAt: at(40),
        shards: [
          { index: 1, state: "success", description: "", share: 0.5, files: 2, plannedMs: 0, startedAt: at(1), slotAt: at(2), finishedAt: at(30) },
          { index: 2, state: "success", description: "", share: 0.5, files: 2, plannedMs: 0, startedAt: at(1), finishedAt: at(35), where: { helperId: "h2", helper: "laptop" } },
        ],
      }),
    ]);
    const spans = busySpans([r], at(-60));
    expect(spans.here).toEqual([{ from: at(2), to: at(30), stage: "r3/e2e" }]);
    expect(spans.helpers.h2).toEqual([{ from: at(1), to: at(35), stage: "r3/e2e" }]);
  });

  it("runs a stage not ended until now while its run runs, else until its run ended; drops what ended before `since`", () => {
    const running = run("r4", [stage("build", { state: "running", startedAt: at(0), slotAt: at(1) })], { status: "running", finishedAt: undefined });
    const cut = run("r5", [stage("build", { state: "running", startedAt: at(0), slotAt: at(1) })], { status: "error", finishedAt: at(9) });
    const old = run("r6", [stage("build", { startedAt: at(-300), slotAt: at(-300), finishedAt: at(-200) })], { finishedAt: at(-200) });
    expect(busySpans([running, cut, old], at(-60)).here).toEqual([
      { from: at(1), to: null, stage: "r4/build" },
      { from: at(1), to: at(9), stage: "r5/build" },
    ]);
  });

  it("finds the most places used at once (back to back is not at once), at least 1", () => {
    expect(peakSpans([], at(0))).toBe(1);
    expect(peakSpans([{ from: at(0), to: at(10), stage: "a" }, { from: at(10), to: at(20), stage: "b" }], at(30))).toBe(1);
    expect(peakSpans([{ from: at(0), to: at(10), stage: "a" }, { from: at(5), to: null, stage: "b" }, { from: at(6), to: at(7), stage: "c" }], at(30))).toBe(3);
  });
});

const INFO: HelperInfo = { system: "Linux", arch: "x64", cpus: 4, memoryMb: 8192 };
const beat: Heartbeat = { state: "ready", version: "1", info: INFO, update: "" };

describe("helpers' online journal", () => {
  const paired = () => {
    let now = at(0);
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-online-"));
    const file = path.join(dir, "helpers.json");
    const store = new HelperStore(file, () => now);
    const { id } = store.pair({ code: store.createCode(false).code, name: "pc", info: INFO }, "192.168.1.9");
    return { store, id, file, journal: path.join(dir, "helpers-online.json"), set: (m: number) => (now = at(m)) };
  };

  it("opens a session at the first report, closes it at the last report once it goes stale, and writes only then", () => {
    const t = paired();
    expect(t.store.onlineSince(at(-60))).toEqual({ from: at(0), helpers: { [t.id]: [] } });
    t.set(1);
    t.store.heartbeat(t.id, beat, "192.168.1.9");
    const opened = readFileSync(t.journal, "utf8");
    expect(JSON.parse(opened).helpers[t.id]).toEqual([{ from: at(1) }]);
    // Reports while online do not write the journal.
    for (let m = 1.25; m <= 10; m += 0.25) {
      t.set(m);
      t.store.heartbeat(t.id, beat, "192.168.1.9");
      t.store.checkOnline();
    }
    expect(readFileSync(t.journal, "utf8")).toBe(opened);
    expect(t.store.onlineSince(at(-60)).helpers[t.id]).toEqual([{ from: at(1), to: null }]);
    // Silent past the stale limit: closed at its last report.
    t.set(12);
    t.store.checkOnline();
    expect(JSON.parse(readFileSync(t.journal, "utf8")).helpers[t.id]).toEqual([{ from: at(1), to: at(10) }]);
    // Back: a new session.
    t.set(20);
    t.store.heartbeat(t.id, beat, "192.168.1.9");
    expect(t.store.onlineSince(at(-60)).helpers[t.id]).toEqual([{ from: at(1), to: at(10) }, { from: at(20), to: null }]);
  });

  it("closes a stale session at a report that comes before the watch noticed it", () => {
    const t = paired();
    t.set(1);
    t.store.heartbeat(t.id, beat, "192.168.1.9");
    t.set(30);
    t.store.heartbeat(t.id, beat, "192.168.1.9");
    expect(t.store.onlineSince(at(-60)).helpers[t.id]).toEqual([{ from: at(1), to: at(1) }, { from: at(30), to: null }]);
  });

  it("after a restart ends an open session at the last report helpers.json kept, and keeps 7 days", () => {
    const t = paired();
    t.set(1);
    t.store.heartbeat(t.id, beat, "192.168.1.9");
    // Reports every 15 s; helpers.json keeps the last one once a minute (here at 2:15 and 3:30).
    for (let m = 1.25; m <= 3.5; m += 0.25) {
      t.set(m);
      t.store.heartbeat(t.id, beat, "192.168.1.9");
    }
    const again = new HelperStore(t.file, () => at(50));
    expect(again.onlineSince(at(-60))).toEqual({ from: at(0), helpers: { [t.id]: [{ from: at(1), to: at(3.5) }] } });
    // An old session is dropped at the next write, and the journal knows only the last 7 days.
    const days = Math.ceil(ONLINE_KEEP_MS / MIN) + 60;
    const later = new HelperStore(t.file, () => at(days));
    later.heartbeat(t.id, beat, "192.168.1.9");
    const kept = JSON.parse(readFileSync(t.journal, "utf8"));
    expect(kept.helpers[t.id]).toEqual([{ from: at(days) }]);
    expect(kept.from).toBe(at(days) - ONLINE_KEEP_MS);
  });

  it("reads a broken journal as empty, and forgets a removed helper", () => {
    const t = paired();
    writeFileSync(t.journal, "{not json");
    const again = new HelperStore(t.file, () => at(5));
    expect(again.onlineSince(at(-60))).toEqual({ from: at(5), helpers: { [t.id]: [] } });
    again.heartbeat(t.id, beat, "192.168.1.9");
    again.remove(t.id);
    expect(JSON.parse(readFileSync(t.journal, "utf8")).helpers).toEqual({});
  });
});
