import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RunStore, type RunRecord } from "../src/core/runs.js";

function store() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-runs-"));
  return new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
}

const NOW = Date.now();
let n = 0;
function record(patch: Partial<RunRecord>): RunRecord {
  n++;
  return { id: `run-${n}`, repo: "acme/app", number: n, sha: `${n}abcdef0123`, reason: "test", queuedAt: NOW, startedAt: NOW - n * 1000, status: "merged", outcome: "", stages: [], ...patch };
}

describe("run history filters", () => {
  it("filters by status, by a search over number, title and commit, and counts the matches", () => {
    const runs = store();
    runs.save(record({ id: "a", number: 10, title: "Add SLA alerts", sha: "9c1e47a000", status: "merged" }));
    runs.save(record({ id: "b", number: 11, title: "Fix timezone", sha: "5a3f9b1000", status: "failed" }));
    runs.save(record({ id: "c", number: 12, title: "Upgrade Prisma", status: "error", stages: [{ id: "review", name: "Review", kind: "ai-review", mode: "async", state: "error", description: "", review: { batches: 2, batchesDone: 2, reviewing: [], lines: 900, linesRead: 400, files: 3, skippedFiles: 0, verdict: "not_reviewed" } }] }));
    runs.save(record({ id: "d", number: 13, repo: "acme/other", status: "cancelled" }));

    expect(runs.list({ status: ["failed"] }).map((r) => r.id)).toEqual(["b"]);
    expect(runs.list({ status: ["merged", "cancelled"] }).map((r) => r.id).sort()).toEqual(["a", "d"]);
    expect(runs.list({ status: ["not_reviewed"] }).map((r) => r.id)).toEqual(["c"]);
    // It ended as an error, but it is listed as not reviewed, not under the errors.
    expect(runs.list({ status: ["error"] }).map((r) => r.id)).toEqual([]);
    expect(runs.list({ query: "sla" }).map((r) => r.id)).toEqual(["a"]);
    expect(runs.list({ query: "#11" }).map((r) => r.id)).toEqual(["b"]);
    expect(runs.list({ query: "5a3f9b1" }).map((r) => r.id)).toEqual(["b"]);
    expect(runs.list({ query: "other#13" }).map((r) => r.id)).toEqual(["d"]);
    expect(runs.count({ repo: "acme/app" })).toBe(3);
    expect(runs.count()).toBe(4);
    expect(runs.count({ status: ["merged"], limit: 0 })).toBe(1);
  });

  it("counts runs by status since a time, not-reviewed runs separately as well", () => {
    const runs = store();
    runs.save(record({ status: "merged" }));
    runs.save(record({ status: "merged" }));
    runs.save(record({ status: "failed" }));
    runs.save(record({ status: "error", stages: [{ id: "r", name: "R", kind: "ai-review", mode: "async", state: "error", description: "", review: { batches: 1, batchesDone: 1, reviewing: [], lines: 10, linesRead: 0, files: 1, skippedFiles: 0, verdict: "not_reviewed" } }] }));
    runs.save(record({ status: "merged", startedAt: NOW - 48 * 3600_000 }));
    // Cancelled after its review ended not_reviewed: it counts as cancelled only.
    runs.save(record({ status: "cancelled", stages: [{ id: "r", name: "R", kind: "ai-review", mode: "async", state: "error", description: "", review: { batches: 1, batchesDone: 1, reviewing: [], lines: 10, linesRead: 0, files: 1, skippedFiles: 0, verdict: "not_reviewed" } }] }));
    expect(runs.stats(NOW - 24 * 3600_000)).toEqual({ merged: 2, failed: 1, error: 1, not_reviewed: 1, cancelled: 1 });
  });

  it("lists the runs that ended since a time for the activity map, by when they ended, oldest first", () => {
    const runs = store();
    const review = { id: "r", name: "R", kind: "ai-review", mode: "async" as const, state: "error" as const, description: "", review: { batches: 1, batchesDone: 1, reviewing: [], lines: 10, linesRead: 0, files: 1, skippedFiles: 0, verdict: "not_reviewed" } };
    runs.save(record({ status: "merged", finishedAt: NOW - 1000 }));
    runs.save(record({ status: "failed", finishedAt: NOW - 3000 }));
    runs.save(record({ status: "error", finishedAt: NOW - 2000, stages: [review] }));
    // Started before the window, ended inside it: it counts where it ended.
    runs.save(record({ status: "conflict", startedAt: NOW - 30 * 3600_000, finishedAt: NOW - 4000 }));
    // Ended before the window, and one still running: left out.
    runs.save(record({ status: "merged", startedAt: NOW - 50 * 3600_000, finishedAt: NOW - 49 * 3600_000 }));
    runs.save(record({ status: "running" }));
    expect(runs.activity(NOW - 24 * 3600_000)).toEqual([
      { at: NOW - 4000, status: "conflict" },
      { at: NOW - 3000, status: "failed" },
      { at: NOW - 2000, status: "error", notReviewed: true },
      { at: NOW - 1000, status: "merged" }
    ]);
  });
});

describe("run logs", () => {
  const colored = "\u001b[32m✓\u001b[39m \u001b[30m\u001b[45m integration \u001b[49m\u001b[39m tests/a.test.ts \u001b[2m(\u001b[22m\u001b[2m1 test\u001b[22m\u001b[2m)\u001b[22m\u001b[32m 9\u001b[2mms\u001b[22m\u001b[39m\n";
  const plain = "✓  integration  tests/a.test.ts (1 test) 9ms\n";

  it("are written, shown live and read without terminal colors, also when a sequence is split between chunks", () => {
    const runs = store();
    const live: string[] = [];
    runs.on("log", (e: { text: string }) => live.push(e.text));
    const cut = colored.indexOf("[45m") + 2;
    runs.appendLog("r1", "checks", colored.slice(0, cut));
    runs.appendLog("r1", "checks", colored.slice(cut));
    runs.appendLog("r1", "checks", "\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 done\n");
    expect(live.join("")).toBe(`${plain}link done\n`);
    expect(readFileSync(runs.logFile("r1", "checks"), "utf8")).toBe(`${plain}link done\n`);
    expect(runs.readLog("r1", "checks").text).toBe(`${plain}link done\n`);
  });

  it("written before (with colors) are read without them", () => {
    const runs = store();
    const file = runs.logFile("r2", "checks");
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, colored);
    expect(runs.readLog("r2", "checks").text).toBe(plain);
    expect(runs.readFullLog("r2", "checks")).toBe(plain);
  });
});

describe("a run store that survives its disk", () => {
  const dirs = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-runs-"));
    return { runs: path.join(dir, "runs"), logs: path.join(dir, "logs") };
  };

  it("starts with a damaged run file, keeping it aside as .corrupt, and drops left temp files", () => {
    const d = dirs();
    mkdirSync(d.runs, { recursive: true });
    writeFileSync(path.join(d.runs, "empty.json"), "");
    writeFileSync(path.join(d.runs, "cut.json"), '{"id":"cut","repo":"a');
    writeFileSync(path.join(d.runs, "shape.json"), "{}");
    writeFileSync(path.join(d.runs, "good.json.123.456.tmp"), "{");
    const good = record({ id: "good", status: "running", stages: [] });
    writeFileSync(path.join(d.runs, "good.json"), JSON.stringify(good));
    const runs = new RunStore(d.runs, d.logs);
    expect(runs.get("good")?.status).toBe("error");
    expect(readdirSync(d.runs).sort()).toEqual(["cut.json.corrupt", "empty.json.corrupt", "good.json", "shape.json.corrupt"]);
  });

  it("does not throw when a run or a log cannot be written", () => {
    const d = dirs();
    const runs = new RunStore(d.runs, d.logs);
    // The runs folder replaced by a file: every write fails, as on a full disk.
    rmSync(d.runs, { recursive: true });
    writeFileSync(d.runs, "");
    rmSync(d.logs, { recursive: true });
    writeFileSync(d.logs, "");
    const run = record({ id: "x", status: "running" });
    expect(() => runs.save(run)).not.toThrow();
    expect(runs.get("x")?.status).toBe("running");
    expect(() => runs.appendLog("x", "build", "output\n")).not.toThrow();
  });

  it("keeps a stage log within its limit and says where it was cut", () => {
    const d = dirs();
    const runs = new RunStore(d.runs, d.logs, 1000);
    const live: string[] = [];
    runs.on("log", (e: { text: string }) => live.push(e.text));
    for (let i = 0; i < 100; i++) runs.appendLog("r", "build", `${"y".repeat(99)}\n`);
    const text = readFileSync(runs.logFile("r", "build"), "utf8");
    expect(text.length).toBeLessThan(1200);
    expect(text).toContain("output cut here");
    expect(runs.logCut("r", "build")).toBe(true);
    expect(live.join("")).toBe(text);
    runs.appendLog("r", "test", "small\n");
    expect(runs.logCut("r", "test")).toBe(false);
  });
});
