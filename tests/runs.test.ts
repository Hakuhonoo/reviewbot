import { mkdtempSync } from "node:fs";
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
    runs.save(record({ id: "c", number: 12, title: "Upgrade Prisma", status: "error", stages: [{ id: "review", name: "Review", kind: "ai-review", mode: "async", state: "error", description: "", review: { batches: 2, batch: 2, lines: 900, linesRead: 400, files: 3, skippedFiles: 0, verdict: "not_reviewed" } }] }));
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
    runs.save(record({ status: "error", stages: [{ id: "r", name: "R", kind: "ai-review", mode: "async", state: "error", description: "", review: { batches: 1, batch: 1, lines: 10, linesRead: 0, files: 1, skippedFiles: 0, verdict: "not_reviewed" } }] }));
    runs.save(record({ status: "merged", startedAt: NOW - 48 * 3600_000 }));
    // Cancelled after its review ended not_reviewed: it counts as cancelled only.
    runs.save(record({ status: "cancelled", stages: [{ id: "r", name: "R", kind: "ai-review", mode: "async", state: "error", description: "", review: { batches: 1, batch: 1, lines: 10, linesRead: 0, files: 1, skippedFiles: 0, verdict: "not_reviewed" } }] }));
    expect(runs.stats(NOW - 24 * 3600_000)).toEqual({ merged: 2, failed: 1, error: 1, not_reviewed: 1, cancelled: 1 });
  });
});
