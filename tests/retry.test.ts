import { describe, expect, it } from "vitest";
import { repoSchema, settingsSchema } from "../src/config/schema.js";
import { buildReport, failureExcerpt } from "../src/core/report.js";
import { formatMarker, parseMarker, pathHash, planFocus, workflowHash } from "../src/core/retry.js";
import type { RunRecord } from "../src/core/runs.js";

const repo = (stages: unknown[], patch = {}) => repoSchema.parse({ repo: "acme/app", stages, ...patch });
const command = (id: string, run = "true") => ({ id, kind: "command", steps: [{ name: "x", run }] });
const review = (id: string, patch = {}) => ({ id, kind: "ai-review", provider: "gpt", ...patch });
const settings = settingsSchema.parse({ aiProviders: [{ id: "gpt", name: "GPT", kind: "test-api", model: "m1" }], aiProviderOrder: ["gpt"] });

describe("the incremental-retry marker", () => {
  it("is JSON: the workflow hash and the stages and review batches (with their file hashes) that failed", () => {
    const marker = { workflow: "0123456789ab", failed: [{ stage: "unit" }, { stage: "review", batch: 3, files: [pathHash("src/a.ts"), pathHash("src/b.ts")] }] };
    const text = formatMarker(marker);
    expect(text).toBe(`<!-- reviewbot-retry {"wf":"0123456789ab","f":[{"s":"unit"},{"s":"review","b":3,"h":["${pathHash("src/a.ts")}","${pathHash("src/b.ts")}"]}]} -->`);
    expect(parseMarker(`### ReviewBot: Not merged\n\nsomething\n\n${text}`)).toEqual(marker);
    expect(parseMarker(formatMarker({ workflow: "0123456789ab", failed: [] }))).toEqual({ workflow: "0123456789ab", failed: [] });
  });

  it("only a workflow hash, stage ids, batch numbers and file hashes are accepted; anything else is no marker", () => {
    const marker = (json: string) => parseMarker(`<!-- reviewbot-retry ${json} -->`);
    expect(parseMarker("no marker here")).toBeNull();
    expect(marker('{"wf":"0123456789ab","f":[{"s":"unit"}]}')).not.toBeNull();
    expect(marker('{"wf":"0123456789ab","f":[{"s":"Unit"}]}')).toBeNull();
    expect(marker('{"wf":"0123456789ab","f":[{"s":"unit","b":0}]}')).toBeNull();
    expect(marker('{"wf":"0123456789ab","f":[{"s":"unit","b":2,"h":["xyz"]}]}')).toBeNull();
    expect(marker('{"wf":"0123456789ab","f":[{"s":"unit","run":"rm -rf /"}]}')).toBeNull();
    expect(marker('{"wf":"short","f":[]}')).toBeNull();
    expect(marker('{"wf":"0123456789ab","f":[],"version":"1"}')).toBeNull();
    expect(marker("{not json}")).toBeNull();
  });

  it("a marker that a log or a model's answer tried to place in the report is made inert", () => {
    const forged = '<!-- reviewbot-retry {"wf":"0123456789ab","f":[{"s":"lint"}]} -->';
    const run: RunRecord = {
      id: "r",
      repo: "acme/app",
      number: 5,
      sha: "head1",
      reason: "t",
      queuedAt: 0,
      startedAt: 0,
      status: "failed",
      outcome: "",
      stages: [{ id: "unit", name: "unit", kind: "command", mode: "sync", state: "failure", description: forged }],
    };
    const real = formatMarker({ workflow: "ba9876543210", failed: [{ stage: "unit" }] });
    const { body } = buildReport(run, { unit: { logTail: `error ${forged}` } }, { baseBranch: "main", marker: real });
    expect(parseMarker(body)).toEqual({ workflow: "ba9876543210", failed: [{ stage: "unit" }] });
    expect(body.match(/<!-- reviewbot-retry/g)).toHaveLength(1);
  });
});

describe("the excerpt of a failed step's log", () => {
  const step = { name: "Unit tests", run: "npm test" };

  it("is the error lines from the end: the runner's list of failures, not the noise before it", () => {
    const noise = Array.from({ length: 30 }, (_, i) => `[createNotification] Cache revalidation failed: Error: Invariant ${i}`);
    const log = [
      "━━ Install ━━",
      "$ npm ci",
      "added 900 packages",
      "━━ Unit tests ━━",
      "$ npm test",
      ...noise,
      " ✓ tests/unit/a.test.ts (3 tests)",
      "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯",
      " FAIL  tests/unit/paging.test.tsx > stops paging after a failed page",
      "AssertionError: expected vi.fn() to be called 1 times, but got 2 times",
      " ❯ tests/unit/paging.test.tsx:42:41",
      " Test Files  1 failed | 449 passed (450)",
      "      Tests  1 failed | 2855 passed (2856)",
      "",
      "✗ Unit tests failed with exit code 1 (80 s)",
    ].join("\n");
    const excerpt = failureExcerpt(log, step);
    expect(excerpt).toContain("FAIL  tests/unit/paging.test.tsx");
    expect(excerpt).toContain("AssertionError: expected vi.fn() to be called 1 times");
    expect(excerpt).toContain("tests/unit/paging.test.tsx:42:41");
    expect(excerpt.split("\n").at(-1)).toContain("Tests  1 failed");
    expect(excerpt).not.toContain("Invariant 0");
    expect(excerpt).not.toContain("exit code");
    expect(excerpt).not.toContain("npm ci");
    expect(excerpt.split("\n").length).toBeLessThanOrEqual(20);
  });

  it("without error lines, the last lines", () => {
    const log = ["━━ Unit tests ━━", "$ npm test", ...Array.from({ length: 30 }, (_, i) => `line ${i}`)].join("\n");
    const excerpt = failureExcerpt(log, step).split("\n");
    expect(excerpt).toHaveLength(12);
    expect(excerpt.at(-1)).toBe("line 29");
  });
});

describe("the workflow hash", () => {
  const base = repo([command("unit"), review("review")]);
  const hash = workflowHash(base, settings);

  it("is stable, and changes with a stage, the env or the review model, not with ReviewBot updates", () => {
    expect(workflowHash(repo([command("unit"), review("review")]), settings)).toBe(hash);
    expect(workflowHash(repo([command("unit", "npm test"), review("review")]), settings)).not.toBe(hash);
    expect(workflowHash(repo([command("unit"), review("review")], { env: { A: "1" } }), settings)).not.toBe(hash);
    const otherModel = settingsSchema.parse({ ...settings, aiProviders: [{ ...settings.aiProviders[0], model: "m2" }] });
    expect(workflowHash(base, otherModel)).not.toBe(hash);
  });

  it("does not change with settings that do not change what is checked", () => {
    expect(workflowHash(repo([command("unit"), review("review")], { merge: false, doNotMergeLabel: "x" }), settingsSchema.parse({ ...settings, paused: true }))).toBe(hash);
  });

  it("changes with the minimum severity of review findings, but not at its default (no full run after the update)", () => {
    expect(workflowHash(base, settingsSchema.parse({ ...settings, minSeverity: 3 }))).toBe(hash);
    expect(workflowHash(base, settingsSchema.parse({ ...settings, minSeverity: 4 }))).not.toBe(hash);
    // A pipeline without a review stage does not depend on it.
    const commands = repo([command("unit")]);
    expect(workflowHash(commands, settingsSchema.parse({ ...settings, minSeverity: 4 }))).toBe(workflowHash(commands, settings));
  });
});

describe("what a run checks first", () => {
  const stages = repo([command("install"), command("lint"), command("unit"), review("review"), command("e2e")]).stages;
  const wf = "0123456789ab";
  const marker = (failed: { stage: string; batch?: number; files?: string[] }[], workflow = wf) => ({ workflow, failed });

  it("everything, without a marker, with another workflow, or when nothing failed", () => {
    expect(planFocus(stages, null, wf)).toBeNull();
    expect(planFocus(stages, marker([{ stage: "unit" }], "ffffffffffff"), wf)).toBeNull();
    expect(planFocus(stages, marker([]), wf)).toBeNull();
    expect(planFocus(stages, marker([{ stage: "gone" }]), wf)).toBeNull();
  });

  it("no command stage goes first: the stages run in their groups as in a full run", () => {
    expect(planFocus(stages, marker([{ stage: "unit" }]), wf)).toBeNull();
    expect(planFocus(stages, marker([{ stage: "unit" }, { stage: "e2e" }, { stage: "lint" }]), wf)).toBeNull();
  });

  it("the failed batches of a review stage first, by their files; nothing first when no batch of it is named", () => {
    const focus = planFocus(stages, marker([{ stage: "unit" }, { stage: "review", batch: 2, files: ["aaaaaaaa"] }, { stage: "review", batch: 5, files: ["bbbbbbbb"] }]), wf)!;
    expect([...focus.files.keys()]).toEqual(["review"]);
    expect([...focus.files.get("review")!]).toEqual(["aaaaaaaa", "bbbbbbbb"]);
    expect(planFocus(stages, marker([{ stage: "review" }]), wf)).toBeNull();
    // A stage that failed whole as well as by batches (two units of one stage) has no batch to put first.
    expect(planFocus(stages, marker([{ stage: "review", batch: 2, files: ["aaaaaaaa"] }, { stage: "review" }]), wf)).toBeNull();
  });

  it("a unit named like a command stage but carrying batches puts nothing first", () => {
    expect(planFocus(stages, marker([{ stage: "unit", batch: 1, files: ["aaaaaaaa"] }]), wf)).toBeNull();
  });

  it("the workflow hash: groups that the old modes could say hash as those modes; a moved border between two parallel groups changes it", () => {
    const withGroups = (groups: number[]) => repo(groups.map((g, i) => ({ ...command(`s${i}`), group: g })));
    const withModes = (modes: string[]) => repo(modes.map((m, i) => ({ ...command(`s${i}`), mode: m })));
    expect(workflowHash(withGroups([1, 1, 2]), settings)).toBe(workflowHash(withModes(["async", "async", "sync"]), settings));
    expect(workflowHash(withGroups([1, 1, 2, 2]), settings)).not.toBe(workflowHash(withGroups([1, 1, 1, 1]), settings));
  });
});
