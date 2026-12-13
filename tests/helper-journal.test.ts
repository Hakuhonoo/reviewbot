import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/env.js";
import { HelperJournal, JOURNAL_DAYS, journalOutcome, ONLINE_GAP_MS } from "../src/helpers/journal.js";
import type { Assignment, JobEvents } from "../src/helpers/protocol.js";
import { HelperWorker } from "../src/helpers/worker.js";

const DAY = 86_400_000;
const file = () => path.join(mkdtempSync(path.join(os.tmpdir(), "reviewbot-journal-")), "helper-journal.json");
const entry = (patch = {}) => ({ repo: "acme/app", number: 5, stage: "unit tests", startedAt: 1_000, endedAt: 2_000, outcome: "passed" as const, ...patch });

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("how a helper's stage ended", () => {
  it("passed, failed, cancelled (also when its stop switch was pulled), dropped (went back to the main computer)", () => {
    expect(journalOutcome({ state: "success", description: "ok" }, false)).toBe("passed");
    expect(journalOutcome({ state: "failure", description: "2 tests failed" }, false)).toBe("failed");
    expect(journalOutcome({ state: "failure", description: "Cancelled" }, false)).toBe("cancelled");
    expect(journalOutcome({ state: "error", description: "the helper could not prepare it: cancelled" }, true)).toBe("cancelled");
    expect(journalOutcome({ state: "error", description: "the helper could not prepare it: no space" }, false)).toBe("dropped");
  });
});

describe("the helper's activity record", () => {
  it("keeps the stages across restarts, in a file of its own, private", () => {
    const f = file();
    const now = 10 * DAY;
    const j = new HelperJournal(f, () => now);
    j.recordStage(entry({ startedAt: now - 5_000, endedAt: now }));
    const again = new HelperJournal(f, () => now);
    expect(again.snapshot().stages).toEqual([entry({ startedAt: now - 5_000, endedAt: now })]);
    if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o600);
    // Only names, times and outcomes: nothing else of the job is written.
    expect(Object.keys(JSON.parse(readFileSync(f, "utf8")).stages[0]).sort()).toEqual(["endedAt", "number", "outcome", "repo", "stage", "startedAt"]);
  });

  it("keeps the last days only", () => {
    const f = file();
    let now = 20 * DAY;
    const j = new HelperJournal(f, () => now);
    j.recordStage(entry({ startedAt: now - 1_000, endedAt: now }));
    j.reported();
    now += JOURNAL_DAYS * DAY + 1;
    j.recordStage(entry({ repo: "acme/new", startedAt: now - 1_000, endedAt: now }));
    expect(j.snapshot().stages.map((e) => e.repo)).toEqual(["acme/new"]);
    expect(j.snapshot().online).toEqual([]);
    expect(new HelperJournal(f, () => now).snapshot().stages.map((e) => e.repo)).toEqual(["acme/new"]);
  });

  it("reports close together make one period in touch; a gap starts a new one (offline in between)", () => {
    const f = file();
    let now = 30 * DAY;
    const j = new HelperJournal(f, () => now);
    j.reported();
    now += 5_000;
    j.reported();
    now += 5_000;
    j.reported();
    expect(j.snapshot().online).toEqual([{ from: 30 * DAY, to: 30 * DAY + 10_000 }]);
    now += ONLINE_GAP_MS + 1;
    j.reported();
    expect(j.snapshot().online).toEqual([
      { from: 30 * DAY, to: 30 * DAY + 10_000 },
      { from: now, to: now },
    ]);
    // A new period is written at once (a restart keeps it).
    expect(new HelperJournal(f, () => now).snapshot().online).toHaveLength(2);
  });

  it("a clock that went back an hour does not start a period at each report, nor rewrite the file each time", () => {
    const f = file();
    let now = 30 * DAY;
    const j = new HelperJournal(f, () => now);
    for (let n = 0; n < 120; n++, now += 5_000) j.reported();
    now -= 3_600_000;
    const written = () => statSync(f).mtimeMs;
    let writes = 0;
    let at = written();
    for (let n = 0; n < 120; n++, now += 5_000) {
      j.reported();
      if (written() !== at) (writes++, (at = written()));
    }
    expect(j.snapshot().online).toHaveLength(1);
    // At most once a minute as usual (it was every report: 120 writes).
    expect(writes).toBeLessThanOrEqual(12);
  });

  it("reads a damaged or hand-edited file as data: what does not fit is left out", () => {
    const f = file();
    writeFileSync(f, JSON.stringify({ stages: [entry(), { ...entry(), outcome: "exploded" }, { ...entry(), number: -1 }, { ...entry(), endedAt: 1 }, "x", null], online: [{ from: 5, to: 1 }, { from: 1, to: 5 }] }));
    const j = new HelperJournal(f, () => 2 * DAY);
    expect(j.snapshot()).toEqual({ stages: [entry()], online: [{ from: 1, to: 5 }] });
    writeFileSync(f, "{not json");
    expect(new HelperJournal(f, () => 2 * DAY).snapshot()).toEqual({ stages: [], online: [] });
  });

  it("writes nothing once stopped (leaving helper mode)", () => {
    const f = file();
    const j = new HelperJournal(f, () => DAY);
    j.stop();
    j.recordStage(entry());
    j.reported();
    expect(new HelperJournal(f, () => DAY).snapshot()).toEqual({ stages: [], online: [] });
  });
});

describe("the helper writes down each stage that ends", () => {
  const assignment: Assignment = {
    id: "0123456789abcdef",
    repo: "acme/app",
    number: 7,
    sha: "head1",
    baseSha: "base1",
    mergeSha: "merge1",
    stage: { id: "e2e", name: "e2e tests", steps: [{ name: "x", run: "true", env: {}, timeoutMinutes: 5 }] },
    env: {},
    databases: [],
    bundle: { size: 10, sha256: "a".repeat(64), compression: "gzip" },
    deps: null,
  };
  const identity = { server: "https://r:1", fingerprint: "x", certPem: "x", id: "h1", token: "t" };

  function worker(get: (signal?: AbortSignal) => Promise<never>, work: () => { jobs: Assignment[]; cancel: string[] }) {
    const recorded: ReturnType<HelperJournal["snapshot"]>["stages"] = [];
    const w = new HelperWorker({
      env: { ...loadEnv({}), workDir: mkdtempSync(path.join(os.tmpdir(), "reviewbot-wj-")), dropPrivileges: false },
      identity: () => identity,
      idle: () => false,
      capacity: () => 2,
      databases: null,
      post: async (_i, route) => (route.endsWith("/work") ? { status: 200, body: work() } : { status: 200, body: {} }),
      get: async (_i, _route, signal) => get(signal),
      journal: { recordStage: (e) => void recorded.push(e) },
    });
    return { w, recorded };
  }

  it("one it could not prepare: dropped (it runs again on the main computer)", async () => {
    let sent = false;
    const { w, recorded } = worker(
      async () => {
        throw new Error("HTTP 500");
      },
      () => (sent ? { jobs: [], cancel: [] } : ((sent = true), { jobs: [assignment], cancel: [] }))
    );
    await w.poll();
    await until(() => w.running.size === 0 && recorded.length === 1);
    expect(recorded[0]).toMatchObject({ repo: "acme/app", number: 7, stage: "e2e tests", outcome: "dropped" });
    expect(recorded[0].endedAt).toBeGreaterThanOrEqual(recorded[0].startedAt);
  });

  it("a helper the main ReviewBot no longer knows (401 on its events) stops the job instead of running it to the end", async () => {
    let sent = false;
    let stopped = false;
    const recorded: ReturnType<HelperJournal["snapshot"]>["stages"] = [];
    const w = new HelperWorker({
      env: { ...loadEnv({}), workDir: mkdtempSync(path.join(os.tmpdir(), "reviewbot-wj-")), dropPrivileges: false },
      identity: () => identity,
      idle: () => false,
      capacity: () => 2,
      databases: null,
      post: async (_i, route) => (route.endsWith("/work") ? { status: 200, body: sent ? { jobs: [], cancel: [] } : ((sent = true), { jobs: [assignment], cancel: [] }) } : { status: 401, body: {} }),
      get: (_i, _route, signal) =>
        new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => ((stopped = true), reject(new Error("cancelled"))), { once: true });
        }),
      journal: { recordStage: (e) => void recorded.push(e) },
    });
    await w.poll();
    await until(() => w.running.size === 0 && recorded.length === 1);
    expect(stopped).toBe(true);
    expect(recorded[0]).toMatchObject({ outcome: "cancelled" });
  });

  it("a job of the answer it cannot read is refused alone; the others of the same answer run", async () => {
    let sent = false;
    const refused: string[] = [];
    const recorded: ReturnType<HelperJournal["snapshot"]>["stages"] = [];
    const bad = { ...assignment, id: "fedcba9876543210", report: "reports\\junit.xml" };
    const w = new HelperWorker({
      env: { ...loadEnv({}), workDir: mkdtempSync(path.join(os.tmpdir(), "reviewbot-wj-")), dropPrivileges: false },
      identity: () => identity,
      idle: () => false,
      capacity: () => 2,
      databases: null,
      post: async (_i, route, body) => {
        if (route.endsWith("/work")) return { status: 200, body: sent ? { jobs: [], cancel: [] } : ((sent = true), { jobs: [bad, assignment], cancel: [] }) };
        if ((body as JobEvents).result && route.includes(bad.id)) refused.push((body as JobEvents).result!.description);
        return { status: 200, body: {} };
      },
      get: async () => {
        throw new Error("HTTP 500");
      },
      journal: { recordStage: (e) => void recorded.push(e) },
    });
    await w.poll();
    await until(() => w.running.size === 0 && recorded.length === 1 && refused.length === 1);
    expect(refused[0]).toContain("report");
    expect(recorded[0]).toMatchObject({ stage: "e2e tests", outcome: "dropped" });
  });

  it("one the main ReviewBot called off: cancelled, not dropped", async () => {
    let round = 0;
    const { w, recorded } = worker(
      (signal) =>
        new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        }),
      () => (round++ === 0 ? { jobs: [assignment], cancel: [] } : { jobs: [], cancel: ["0123456789abcdef"] })
    );
    await w.poll();
    expect(w.running.size).toBe(1);
    await w.poll();
    await until(() => w.running.size === 0 && recorded.length === 1);
    expect(recorded[0]).toMatchObject({ stage: "e2e tests", outcome: "cancelled" });
  });
});
