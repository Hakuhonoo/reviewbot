import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig, repoSchema, settingsSchema, type RepoConfig } from "../src/config/schema.js";
import { executeJob, type ExecutorDeps } from "../src/core/executor.js";
import type { Job } from "../src/core/queue.js";
import { RunStore, type RunRecord } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { formatMarker, parseMarker, pathHash, workflowHash } from "../src/core/retry.js";
import type { ReviewFocus, StageContext, StageOutcome } from "../src/stages/types.js";

const REPO = "acme/app";

function repo(stages: { id: string; mode: "sync" | "async" }[], patch: Partial<RepoConfig> = {}): RepoConfig {
  return repoSchema.parse({
    repo: REPO,
    stages: stages.map((s) => ({ ...s, kind: "command", steps: [{ name: "x", run: "true" }] })),
    ...patch,
  });
}

type Behavior = (ctx: StageContext) => Promise<StageOutcome>;
const pass: Behavior = async () => ({ state: "success", description: "ok" });
const failWith = (description: string): Behavior => async () => ({ state: "failure", description });
/** Resolves when the test says so, or reports how it ended when aborted. */
function gate() {
  let open!: (o: StageOutcome) => void;
  const done = new Promise<StageOutcome>((resolve) => (open = resolve));
  const behavior: Behavior = (ctx) => {
    ctx.signal.addEventListener("abort", () => open({ state: "failure", description: "killed" }));
    return done;
  };
  return { behavior, open: (o: StageOutcome = { state: "success", description: "ok" }) => open(o) };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function setup(
  behaviors: Record<string, Behavior>,
  github: { baseSha?: string; currentBaseSha?: string; conflict?: boolean; stale?: boolean; reportFails?: boolean; lastReport?: string | null; lastReportFails?: boolean } = {}
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-test-"));
  const runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
  const statuses: string[] = [];
  const started: string[] = [];
  const merged: string[] = [];
  const requeued: string[] = [];
  const reports: { body: string }[] = [];
  const deps: ExecutorDeps = {
    env: { ...loadEnv({}), dataDir: dir, workDir: dir, dropPrivileges: false },
    runs,
    redact: (t) => t.split("SECRET-VALUE").join("[redacted]"),
    requeue: (job, why) => requeued.push(`${job.number}:${why}`),
    stageRunner: (ctx, stage) => {
      started.push(stage.id);
      return behaviors[stage.id](ctx);
    },
    github: {
      setStatus: async (_repo, _sha, context, state, description) => {
        statuses.push(`${context}=${state}:${description}`);
      },
      testMerge: async () =>
        github.stale ? { kind: "stale" } : github.conflict ? { kind: "conflict", baseSha: github.baseSha ?? "base1" } : { kind: "merge", mergeSha: "merge1", baseSha: github.baseSha ?? "base1" },
      prepare: async () => ({ tree: path.join(dir, "tree") }),
      addWorkspace: async (_env, _repo, name) => path.join(dir, name),
      removeWorkspace: async () => undefined,
      getPullRequest: async () => ({ repo: REPO, number: 5, state: "open", draft: false, headSha: "head1", headRepo: REPO, baseRef: "main", labels: [] }),
      getBranchSha: async () => github.currentBaseSha ?? "base1",
      mergePullRequest: async (_repo, number, sha) => {
        merged.push(`${number}@${sha}`);
      },
      postReport: async (_repo, _number, _sha, body) => {
        if (github.reportFails) throw new Error("GitHub said no");
        reports.push({ body });
      },
      lastReport: async () => {
        if (github.lastReportFails) throw new Error("GitHub is down");
        return github.lastReport ?? null;
      },
    },
  };
  const job: Job = { repo: REPO, number: 5, sha: "head1", reason: "test", queuedAt: Date.now() };
  const last = (context: string) => [...statuses].reverse().find((s) => s.startsWith(`reviewbot/${context}=`));
  return { deps, job, runs, statuses, started, merged, requeued, reports, last };
}

const settings = (patch = {}) => settingsSchema.parse(patch);
const FLOW = [
  { id: "checks", mode: "async" as const },
  { id: "review", mode: "async" as const },
  { id: "e2e", mode: "sync" as const },
];

describe("job execution", () => {
  it("runs checks and the review together, e2e after both, then merges", async () => {
    const checks = gate();
    const review = gate();
    const t = setup({ checks: checks.behavior, "review": review.behavior, e2e: pass });
    const done = executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    await tick();
    expect(t.started).toEqual(["checks", "review"]);
    checks.open();
    await tick();
    expect(t.started).toEqual(["checks", "review"]);
    review.open();
    const run = await done;
    expect(t.started).toEqual(["checks", "review", "e2e"]);
    expect(run.status).toBe("merged");
    expect(t.merged).toEqual(["5@head1"]);
    expect(run.stages.map((s) => s.state)).toEqual(["success", "success", "success"]);
    expect(t.last("e2e")).toBe("reviewbot/e2e=success:ok");
    expect(t.runs.get(run.id)?.status).toBe("merged");
  });

  it("a sync stage first: the async stages after it wait for it, then run together", async () => {
    const e2e = gate();
    const t = setup({ e2e: e2e.behavior, checks: pass, "review": pass });
    const order = [{ id: "e2e", mode: "sync" as const }, { id: "checks", mode: "async" as const }, { id: "review", mode: "async" as const }];
    const done = executeJob(t.deps, repo(order), settings(), t.job, new AbortController().signal);
    await tick();
    expect(t.started).toEqual(["e2e"]);
    e2e.open();
    const run = await done;
    expect(t.started).toEqual(["e2e", "checks", "review"]);
    expect(run.status).toBe("merged");
  });

  it("a failed sync stage: nothing after it runs", async () => {
    const t = setup({ e2e: failWith("Playwright failed"), checks: pass, "review": pass });
    const order = [{ id: "e2e", mode: "sync" as const }, { id: "checks", mode: "async" as const }, { id: "review", mode: "async" as const }];
    const run = await executeJob(t.deps, repo(order), settings(), t.job, new AbortController().signal);
    expect(t.started).toEqual(["e2e"]);
    expect(run.stages.map((s) => s.state)).toEqual(["failure", "skipped", "skipped"]);
    expect(t.merged).toEqual([]);
  });

  it("stops what each stage left running when it ends, and what the run left at its end, before its databases go", async () => {
    const t = setup({ checks: failWith("Lint failed (exit 1)"), review: gate().behavior, e2e: pass });
    const calls: string[] = [];
    const tags: Record<string, string | undefined> = {};
    const runner = t.deps.stageRunner!;
    t.deps.stageRunner = (ctx, stage) => {
      tags[stage.id] = ctx.processTag;
      return runner(ctx, stage);
    };
    t.deps.processes = {
      stopTagged: async (prefix) => {
        calls.push(prefix);
        return prefix.endsWith(":review") ? [{ pid: 42, uid: 1500, starttime: "1", command: "next-server (v15.5.28) SECRET-VALUE", tag: prefix }] : [];
      },
      stopAll: async () => [],
      busyPorts: async (ports) => {
        calls.push(`ports ${ports[0]}-${ports.at(-1)}`);
        return [];
      },
    };
    const job = { ...t.job, slot: 1 };
    const run = await executeJob(t.deps, repo(FLOW, { incrementalRetries: false }), settings({ onFailure: "cancel" }), job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(tags).toEqual({ checks: `1:${run.id}:checks`, review: `1:${run.id}:review` });
    // The slot first (an earlier run's leftovers), its ports, each stage as it ends (the cancelled one too), the run last.
    expect(calls).toEqual(["1:", "ports 30010-30019", `1:${run.id}:checks`, `1:${run.id}:review`, `1:${run.id}:`]);
    expect(t.runs.readLog(run.id, "review", 64 * 1024).text).toContain("stopped 1 process left running: 42 (next-server (v15.5.28) [redacted]");
  });

  it("a slot port still in use after the leftovers were stopped: an error naming the port and its process, no stage runs", async () => {
    const t = setup({ checks: pass, review: pass, e2e: pass });
    t.deps.processes = {
      stopTagged: async () => [],
      stopAll: async () => [],
      busyPorts: async () => [{ port: 30001, pid: 10438, command: "next-server --token SECRET-VALUE" }],
    };
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(t.started).toEqual([]);
    expect(run.status).toBe("error");
    // The command line only in the job log, redacted; the outcome (posted to GitHub) has the port and pid.
    expect(run.outcome).toBe("port 30001 (pid 10438) of slot 0 still in use by a process that is not this run's; stop it and check again");
    const jobText = t.runs.readLog(run.id, "job", 64 * 1024).text;
    expect(jobText).toContain("port 30001 is held by pid 10438: next-server --token [redacted]");
    expect(jobText).not.toContain("SECRET-VALUE");
    expect(t.merged).toEqual([]);
  });

  it("cancels running stages after the first failure and never starts the rest (onFailure: cancel, no incremental retries)", async () => {
    const review = gate();
    const t = setup({ checks: failWith("Lint failed (exit 1)"), "review": review.behavior, e2e: pass });
    const run = await executeJob(t.deps, repo(FLOW, { incrementalRetries: false }), settings({ onFailure: "cancel" }), t.job, new AbortController().signal);
    expect(t.started).toEqual(["checks", "review"]);
    expect(run.status).toBe("failed");
    expect(run.stages.map((s) => s.state)).toEqual(["failure", "cancelled", "skipped"]);
    expect(t.last("review")).toBe("reviewbot/review=failure:Cancelled: checks failed");
    expect(t.last("e2e")).toBe("reviewbot/e2e=failure:Not run: checks failed");
    expect(t.merged).toEqual([]);
  });

  it("by default a failure lets the stages still running finish and report", async () => {
    const review = gate();
    const t = setup({ checks: failWith("Lint failed (exit 1)"), "review": review.behavior, e2e: pass });
    const done = executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    await tick();
    review.open({ state: "success", description: "Approved" });
    const run = await done;
    expect(run.stages.map((s) => s.state)).toEqual(["failure", "success", "skipped"]);
    expect(t.last("review")).toBe("reviewbot/review=success:Approved");
    expect(run.status).toBe("failed");
    expect(t.merged).toEqual([]);
  });

  it("lets running stages finish after a failure with onFailure: finish", async () => {
    const review = gate();
    const t = setup({ checks: failWith("Tests failed"), "review": review.behavior, e2e: pass });
    const done = executeJob(t.deps, repo(FLOW), settings({ onFailure: "finish" }), t.job, new AbortController().signal);
    await tick();
    review.open({ state: "success", description: "Approved" });
    const run = await done;
    expect(run.stages.map((s) => s.state)).toEqual(["failure", "success", "skipped"]);
    expect(t.last("review")).toBe("reviewbot/review=success:Approved");
    expect(t.started).not.toContain("e2e");
  });

  it("queues the pull request again instead of merging when the base moved", async () => {
    const t = setup({ checks: pass, "review": pass, e2e: pass }, { currentBaseSha: "base2" });
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("requeued");
    expect(t.requeued).toEqual(["5:main moved"]);
    expect(t.merged).toEqual([]);
    expect(t.last("checks")).toMatch(/=pending:main moved/);
  });

  it("reports without merging when merging is off", async () => {
    const t = setup({ checks: pass });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }], { merge: false }), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("passed");
    expect(t.merged).toEqual([]);
  });

  it("a newer commit stops the run: stages are cancelled, nothing merges", async () => {
    const checks = gate();
    const t = setup({ checks: checks.behavior, "review": pass, e2e: pass });
    const controller = new AbortController();
    const done = executeJob(t.deps, repo(FLOW), settings(), t.job, controller.signal);
    await tick();
    controller.abort("superseded");
    const run = await done;
    expect(run.status).toBe("superseded");
    expect(run.stages.find((s) => s.id === "checks")?.state).toBe("cancelled");
    expect(run.stages.find((s) => s.id === "e2e")?.state).toBe("skipped");
    expect(t.merged).toEqual([]);
  });

  it("an admin cancel posts final failure statuses (not retried at the next start)", async () => {
    const checks = gate();
    const t = setup({ checks: checks.behavior, "review": pass, e2e: pass });
    const controller = new AbortController();
    const done = executeJob(t.deps, repo(FLOW), settings(), t.job, controller.signal);
    await tick();
    controller.abort("cancelled");
    const run = await done;
    expect(run.status).toBe("cancelled");
    expect(t.last("checks")).toBe("reviewbot/checks=failure:Cancelled by admin");
    expect(t.last("e2e")).toBe("reviewbot/e2e=failure:Cancelled by admin");
  });

  it("a conflict with the base fails every stage without running any", async () => {
    const t = setup({ checks: pass }, { conflict: true });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("conflict");
    expect(t.started).toEqual([]);
    expect(t.last("checks")).toMatch(/=failure:Conflicts with main/);
  });

  it("a stage that throws is an error (retried at the next start), not a failure", async () => {
    const t = setup({ checks: async () => { throw new Error("disk full"); } });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("error");
    expect(t.last("checks")).toBe("reviewbot/checks=error:Stage error: disk full");
  });

  it("records the merge method and the gate checks it merged on", async () => {
    const t = setup({ checks: pass });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }], { mergeMethod: "squash" }), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(run.mergeMethod).toBe("squash");
    expect(run.gate).toEqual({ stagesPassed: true, open: true, headUnchanged: true, noLabel: true, baseUnchanged: true });
  });

  it("the recorded gate shows why it did not merge when the base moved", async () => {
    const t = setup({ checks: pass }, { currentBaseSha: "base2" });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("requeued");
    expect(run.gate).toMatchObject({ stagesPassed: true, baseUnchanged: false });
  });

  it("stores stage details for the UI and ends a step left running with its stage", async () => {
    const checks = gate();
    const t = setup({
      checks: (ctx) => {
        ctx.detail({ steps: [{ name: "Install", state: "success", startedAt: 1, finishedAt: 2 }, { name: "Test", state: "running", startedAt: 2 }] });
        return checks.behavior(ctx);
      },
    });
    const controller = new AbortController();
    const done = executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, controller.signal);
    await tick();
    const live = t.runs.list()[0];
    expect(live.stages[0].steps?.map((s) => s.state)).toEqual(["success", "running"]);
    controller.abort("cancelled");
    const run = await done;
    expect(run.stages[0].steps?.map((s) => s.state)).toEqual(["success", "cancelled"]);
    expect(run.stages[0].steps?.[1].finishedAt).toBeTypeOf("number");
    expect(run.gate).toBeUndefined();
    expect(t.merged).toEqual([]);
  });

  it("a run where everything passed posts one short report: nothing about the stages that passed", async () => {
    const verdict = { verdict: "approve" as const, blockingIssues: 0, summary: "Looks good.", comments: [{ path: "src/a.ts", line: 3, severity: "notice" as const, body: "Nit: name" }] };
    const t = setup({ checks: pass, "review": async () => ({ state: "success", description: "Approved (1 batch)", review: verdict }), e2e: pass });
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(t.reports).toHaveLength(1);
    const [report] = t.reports;
    expect(report.body).toMatch(/^### ReviewBot: Merged\n\nCommit `head1` on `main` `base1`\n\n<!-- reviewbot-retry \{"wf":"[0-9a-f]{12}","f":\[\]\} -->$/);
    expect(run.reportPosted).toBe(true);
  });

  it("the report names only the failed stages, the findings of the failed review as one list and what was not checked", async () => {
    const verdict = {
      verdict: "request_changes" as const,
      blockingIssues: 2,
      summary: "**Batch 1** (`src/a.ts`): a bug",
      comments: [
        { path: "src/a.ts", line: 3, severity: "medium" as const, body: "Off by one" },
        { path: "src/a.ts", line: 9, severity: "critical" as const, body: "No permission check" },
      ],
    };
    const t = setup({ checks: pass, review: async () => ({ state: "failure", description: "Changes requested · 2 findings", review: verdict }), e2e: pass });
    await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    const [report] = t.reports;
    expect(report.body).not.toContain("checks");
    // Place, severity, what is wrong, the most serious first; nothing about batches.
    expect(report.body).toContain("#### ❌ review: changes requested · 2 findings\n\n- `src/a.ts:9` **🔴 Critical:** No permission check\n- `src/a.ts:3` **🟡 Medium:** Off by one");
    expect(report.body).not.toContain("Batch");
    // The marker is the last line, after everything a reader needs.
    expect(report.body).toMatch(/Not checked yet: e2e\.\n\n<!-- reviewbot-retry .* -->$/);
  });

  it("the report of a failed stage has its failing step and the end of its log, with secrets removed", async () => {
    const t = setup({
      checks: async (ctx) => {
        ctx.detail({ steps: [{ name: "Install", state: "success" }, { name: "Lint", state: "failure" }] });
        ctx.log("npm run lint\nsrc/a.ts:1 error no-unused-vars\ntoken=SECRET-VALUE\n");
        return { state: "failure", description: "Lint failed (exit 1)" };
      },
    });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("failed");
    const [report] = t.reports;
    expect(report.body).toContain("Not merged");
    expect(report.body).toContain("checks: Lint failed (exit 1)");
    expect(report.body).toContain("src/a.ts:1 error no-unused-vars");
    expect(report.body).not.toContain("SECRET-VALUE");
    expect(report.body).toContain("[redacted]");
  });

  it("a running job keeps the keys of its start: a key entered meanwhile never reaches the job's old address", async () => {
    const stored = new Map([["gpt", "sk-key-for-address-A"]]);
    const seen: (string | undefined)[] = [];
    const review = gate();
    const t = setup({
      checks: async (ctx) => {
        seen.push(ctx.aiKey("gpt"));
        // Meanwhile the admin points the provider elsewhere (its key is dropped) and enters a new key.
        stored.set("gpt", "sk-key-for-address-B");
        seen.push(ctx.aiKey("gpt"));
        return review.behavior(ctx);
      },
    });
    t.deps.aiKey = (id) => stored.get(id);
    const providers = settings({
      aiProviders: [{ id: "other", name: "Other", kind: "test-api", model: "m" }, { id: "gpt", name: "Test API", kind: "test-api", model: "gpt-test" }],
    });
    const done = executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), providers, t.job, new AbortController().signal);
    await tick();
    review.open();
    await done;
    expect(seen).toEqual(["sk-key-for-address-A", "sk-key-for-address-A"]);
  });

  it("a report too long for GitHub drops whole sections, so no code block is left open", async () => {
    const stages = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, mode: "async" as const }));
    const behaviors = Object.fromEntries(stages.map((s) => [s.id, async (ctx: StageContext) => {
      ctx.log(Array.from({ length: 400 }, (_, n) => `error line ${n} ${"x".repeat(200)}`).join("\n"));
      return { state: "failure" as const, description: "failed" };
    }]));
    const t = setup(behaviors);
    await executeJob(t.deps, repo(stages), settings(), t.job, new AbortController().signal);
    const [{ body }] = t.reports;
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain("did not fit");
    expect((body.match(/^`{3,}/gm) ?? []).length % 2).toBe(0);
  });

  it("a review that did not read every line is reported, but its findings are not posted", async () => {
    const verdict = { verdict: "not_reviewed" as const, blockingIssues: 0, summary: "Not fully reviewed: batch 2", comments: [{ path: "a.ts", line: 1, severity: "medium" as const, body: "guess" }] };
    const t = setup({ "review": async () => ({ state: "error", description: "Review incomplete", review: verdict }) });
    await executeJob(t.deps, repo([{ id: "review", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(t.reports[0].body).toContain("not fully reviewed");
    expect(t.reports[0].body).not.toContain("guess");
    expect(t.reports[0].body).not.toContain("batch");
  });

  it("no report when the repository turns it off, when the run was superseded, or when nothing ran", async () => {
    const off = setup({ checks: pass });
    await executeJob(off.deps, repo([{ id: "checks", mode: "sync" }], { postReport: false }), settings(), off.job, new AbortController().signal);
    expect(off.reports).toEqual([]);

    const checks = gate();
    const superseded = setup({ checks: checks.behavior });
    const controller = new AbortController();
    const done = executeJob(superseded.deps, repo([{ id: "checks", mode: "sync" }]), settings(), superseded.job, controller.signal);
    await tick();
    controller.abort("superseded");
    await done;
    expect(superseded.reports).toEqual([]);

    const conflict = setup({ checks: pass }, { conflict: true });
    await executeJob(conflict.deps, repo([{ id: "checks", mode: "sync" }]), settings(), conflict.job, new AbortController().signal);
    expect(conflict.reports).toEqual([]);
  });

  it("a report GitHub refuses changes nothing about the run", async () => {
    const t = setup({ checks: pass }, { reportFails: true });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(run.reportPosted).toBeUndefined();
    expect(t.runs.readLog(run.id, "job").text).toContain("report not posted: GitHub said no");
  });

  it("a head that is no longer the pull request's head runs nothing and posts nothing", async () => {
    const t = setup({ checks: pass }, { stale: true });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("stale");
    expect(t.started).toEqual([]);
    expect(t.merged).toEqual([]);
  });

  it("the base it checks against is the one the test merge was built on, and it merges when that is still the tip", async () => {
    const t = setup({ checks: pass }, { baseSha: "tip9016407", currentBaseSha: "tip9016407" });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(run.baseSha).toBe("tip9016407");
    expect(run.status).toBe("merged");
  });

  it("no stages: nothing runs and nothing merges", async () => {
    const t = setup({});
    const run = await executeJob(t.deps, repo([]), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("error");
    expect(t.merged).toEqual([]);
  });
});

describe("incremental retries", () => {
  /** install → unit ∥ review → e2e; the review is a fake that reports batch results. */
  const mixed = (patch: Partial<RepoConfig> = {}) =>
    repoSchema.parse({
      repo: REPO,
      stages: [
        { id: "install", kind: "command", mode: "sync", steps: [{ name: "x", run: "true" }] },
        { id: "unit", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] },
        { id: "review", kind: "ai-review", mode: "async" },
        { id: "e2e", kind: "command", mode: "sync", steps: [{ name: "x", run: "true" }] },
      ],
      ...patch,
    });
  const approve = { verdict: "approve" as const, blockingIssues: 0, summary: "ok", comments: [] };
  const blocking = { verdict: "request_changes" as const, blockingIssues: 1, summary: "a bug", comments: [{ path: "b.ts", line: 1, severity: "high" as const, body: "A bug" }] };
  const result = (index: number, file: string, ok: boolean) => ({ batch: { index, files: [file], estimatedLines: 10 }, review: ok ? approve : blocking, fullyRead: true });
  /** A review of a.ts, b.ts, c.ts (one batch each) that finds a bug in the files of `bad`. */
  function fakeReview(bad: string[]) {
    const calls: ReviewFocus[] = [];
    const behavior: Behavior = async (ctx) => {
      calls.push(ctx.focus ?? {});
      const earlier = ctx.focus?.earlier ?? [];
      const all = [result(1, "a.ts", true), result(2, "b.ts", true), result(3, "c.ts", true)];
      const only = ctx.focus?.files;
      const todo = only ? all.filter((r) => only.has(pathHash(r.batch.files[0]))) : all.filter((r) => !earlier.some((e) => e.batch.index === r.batch.index));
      const results = todo.map((r) => result(r.batch.index, r.batch.files[0], !bad.includes(r.batch.files[0])));
      if (only) ctx.detail({ review: { batches: 3, batchesDone: todo.length, reviewing: [], lines: 30, linesRead: 10 * todo.length, files: 3, skippedFiles: 0, retry: { batches: todo.length, lines: 10 * todo.length } } });
      const batches = only ? results : [...earlier, ...results].sort((x, y) => x.batch.index - y.batch.index);
      const failed = batches.some((r) => r.review.verdict !== "approve");
      return { state: failed ? "failure" : "success", description: failed ? "Changes requested · 1 blocking" : "Approved", review: failed ? blocking : approve, batches };
    };
    return { behavior, calls };
  }

  it("a failed run's report ends with what failed: the stages and the failing review batches, with the workflow hash", async () => {
    const review = fakeReview(["b.ts"]);
    const t = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: review.behavior, e2e: pass });
    const config = mixed();
    await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    const [{ body }] = t.reports;
    expect(body.trimEnd().endsWith("-->")).toBe(true);
    expect(parseMarker(body)).toEqual({
      workflow: workflowHash(config, settings()),
      failed: [{ stage: "unit" }, { stage: "review", batch: 2, files: [pathHash("b.ts")] }],
    });
  });

  it("the next run checks first only what failed; when that still fails, nothing else runs and nothing merges", async () => {
    const config = mixed();
    const first = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: fakeReview(["b.ts"]).behavior, e2e: pass });
    await executeJob(first.deps, config, settings(), first.job, new AbortController().signal);
    const review = fakeReview(["b.ts"]);
    const t = setup({ install: pass, unit: pass, review: review.behavior, e2e: pass }, { lastReport: first.reports[0].body });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    // install runs again: the failed unit stage may need what it prepares.
    expect(t.started).toEqual(["install", "unit", "review"]);
    expect([...review.calls[0].files!]).toEqual([pathHash("b.ts")]);
    expect(run.status).toBe("failed");
    expect(run.stages.find((s) => s.id === "e2e")!.state).toBe("skipped");
    expect(t.last("e2e")).toMatch(/=failure:/);
    expect(t.merged).toEqual([]);
    // Fixed: unit. Left: batch 2 of the review; the next run starts with it alone.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
  });

  it("once what failed passes, the rest runs on the same head, and only then does it merge", async () => {
    const config = mixed();
    const first = setup({ install: pass, unit: pass, review: fakeReview(["b.ts"]).behavior, e2e: pass });
    await executeJob(first.deps, config, settings(), first.job, new AbortController().signal);
    expect(parseMarker(first.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
    const review = fakeReview([]);
    const t = setup({ install: pass, unit: pass, review: review.behavior, e2e: pass }, { lastReport: first.reports[0].body });
    // What the UI sees of the review stage at every save.
    const seen: { state: string; startedAt?: number; finishedAt?: number; firstPart?: unknown }[] = [];
    let installStarted = 0;
    t.runs.on("run", (r: RunRecord) => {
      const s = r.stages.find((x) => x.id === "review");
      if (s) seen.push({ state: s.state, startedAt: s.startedAt, finishedAt: s.finishedAt, firstPart: s.firstPart && { ...s.firstPart } });
      installStarted ||= r.stages.find((x) => x.id === "install")?.startedAt ?? 0;
    });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    // The first part is closed and kept apart; the rest is a part of its own, started with the other stages.
    const firstRun = seen.find((s) => s.state === "running")!;
    const between = seen.findIndex((s, i) => s.state === "pending" && seen.slice(0, i).some((x) => x.state === "running"));
    expect(seen[between]).toMatchObject({ state: "pending", startedAt: undefined, finishedAt: undefined });
    const stage = run.stages.find((s) => s.id === "review")!;
    expect(stage.firstPart).toMatchObject({ startedAt: firstRun.startedAt, batches: 1 });
    expect(seen[between].firstPart).toEqual(stage.firstPart);
    expect(stage.firstPart!.finishedAt).toBeLessThanOrEqual(stage.startedAt!);
    expect(stage.startedAt).toBeGreaterThanOrEqual(installStarted);
    expect(stage.finishedAt).toBeDefined();
    // First the failing batch alone, then the other stages and the other batches.
    expect(t.started).toEqual(["review", "install", "unit", "review", "e2e"]);
    expect([...review.calls[0].files!]).toEqual([pathHash("b.ts")]);
    expect(review.calls[1].earlier!.map((r) => r.batch.index)).toEqual([2]);
    // Half a review is never a success on GitHub.
    const reviewStatuses = t.statuses.filter((s) => s.startsWith("reviewbot/review="));
    const firstDone = reviewStatuses.findIndex((s) => s.includes("the other batches run next"));
    expect(reviewStatuses[firstDone]).toMatch(/^reviewbot\/review=pending:/);
    expect(reviewStatuses.slice(0, firstDone).some((s) => s.includes("=success"))).toBe(false);
    expect(t.last("review")).toBe("reviewbot/review=success:Approved");
    expect(run.stages.every((s) => s.state === "success")).toBe(true);
    expect(run.status).toBe("merged");
    // Nothing failed: the next run checks everything again.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([]);
  });

  it("a batch that fails in the rest still fails the review, and is what the next run checks first", async () => {
    const config = mixed();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "review", batch: 2, files: [pathHash("b.ts")] }] });
    const t = setup({ install: pass, unit: pass, review: fakeReview(["c.ts"]).behavior, e2e: pass }, { lastReport: `### ReviewBot: x\n\n${marker}` });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(run.stages.find((s) => s.id === "review")!.state).toBe("failure");
    expect(t.merged).toEqual([]);
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 3, files: [pathHash("c.ts")] }]);
  });

  it("another workflow, retries turned off, no report, or a report that cannot be read: everything runs", async () => {
    const failedBefore = (workflow: string) => `### ReviewBot: x\n\n${formatMarker({ workflow, failed: [{ stage: "e2e" }] })}`;
    const off = mixed({ incrementalRetries: false });
    const noReport = mixed({ postReport: false });
    const cases: [RepoConfig, Parameters<typeof setup>[1]][] = [
      [mixed(), { lastReport: failedBefore("0123456789ab") }],
      [off, { lastReport: failedBefore(workflowHash(off, settings())) }],
      [noReport, { lastReport: failedBefore(workflowHash(noReport, settings())) }],
      [mixed(), { lastReportFails: true }],
    ];
    expect(workflowHash(mixed(), settings())).not.toBe("0123456789ab");
    for (const [config, github] of cases) {
      const review = fakeReview([]);
      const t = setup({ install: pass, unit: pass, review: review.behavior, e2e: failWith("x failed (exit 1)") }, github);
      await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
      expect(t.started).toEqual(["install", "unit", "review", "e2e"]);
      expect(review.calls).toEqual([{}]);
      if (config.postReport) expect(t.reports[0].body.includes("reviewbot-retry")).toBe(config.incrementalRetries);
      else expect(t.reports).toEqual([]);
    }
  });

  /** A stage that takes a moment: still running when a faster one fails; reports a stop when cancelled. */
  const slow =
    (behavior: Behavior): Behavior =>
    async (ctx) => {
      await new Promise((r) => setTimeout(r, 30));
      return ctx.signal.aborted ? { state: "failure", description: "killed" } : behavior(ctx);
    };

  it("a full run lets the review finish after another stage failed, even with onFailure: cancel, so the report has every failure", async () => {
    const review = fakeReview(["b.ts"]);
    const t = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: slow(review.behavior), e2e: pass });
    const run = await executeJob(t.deps, mixed(), settings({ onFailure: "cancel" }), t.job, new AbortController().signal);
    expect(run.stages.map((s) => s.state)).toEqual(["success", "failure", "failure", "skipped"]);
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "unit" }, { stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
  });

  it("a retry of what failed lets all of it finish, so the next run knows which old failures are fixed", async () => {
    const config = mixed();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "unit" }, { stage: "review", batch: 2, files: [pathHash("b.ts")] }] });
    const t = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: slow(fakeReview([]).behavior), e2e: pass }, { lastReport: `### ReviewBot: x\n\n${marker}` });
    const run = await executeJob(t.deps, config, settings({ onFailure: "cancel" }), t.job, new AbortController().signal);
    expect(run.stages.find((s) => s.id === "review")!.state).toBe("skipped");
    expect(t.statuses).toContain("reviewbot/review=pending:Approved; the other batches run next");
    // The review batch is fixed: only unit is left for the next run.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "unit" }]);
  });

  it("once what failed passes, onFailure: cancel stops the rest at its first failure as usual", async () => {
    const config = mixed();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "install" }] });
    const t = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: slow(fakeReview([]).behavior), e2e: pass }, { lastReport: `### ReviewBot: x\n\n${marker}` });
    const run = await executeJob(t.deps, config, settings({ onFailure: "cancel" }), t.job, new AbortController().signal);
    expect(run.stages.map((s) => s.state)).toEqual(["success", "failure", "cancelled", "skipped"]);
    expect(t.last("review")).toBe("reviewbot/review=failure:Cancelled: unit failed");
  });
});

describe("parallel runs at the merge gate", () => {
  it("two runs of one repository at the gate together: the first merges, the second sees the moved base and is checked again", async () => {
    // One GitHub for both runs: merging moves the base. The merge takes a moment, as on GitHub.
    let base = "base1";
    const merged: string[] = [];
    const shared = {
      getBranchSha: async () => {
        await tick();
        return base;
      },
      getPullRequest: async (_repo: string, number: number) => ({ repo: REPO, number, state: "open", draft: false, headSha: `head${number}`, headRepo: REPO, baseRef: "main", labels: [] }),
      mergePullRequest: async (_repo: string, number: number) => {
        await tick();
        merged.push(`#${number}`);
        base = `after-${number}`;
      },
    };
    const a = setup({ checks: pass });
    const b = setup({ checks: pass });
    Object.assign(a.deps.github!, shared);
    Object.assign(b.deps.github!, shared);
    const flow = repo([{ id: "checks", mode: "sync" }]);
    const [ra, rb] = await Promise.all([
      executeJob(a.deps, flow, settings(), { ...a.job, number: 1, sha: "head1" }, new AbortController().signal),
      executeJob(b.deps, flow, settings(), { ...b.job, number: 2, sha: "head2" }, new AbortController().signal),
    ]);
    expect(merged).toEqual(["#1"]);
    expect([ra.status, rb.status]).toEqual(["merged", "requeued"]);
    expect(rb.gate).toMatchObject({ baseUnchanged: false });
    expect(b.requeued).toEqual(["2:main moved"]);
  });

  it("runs of different repositories do not wait for each other at the gate", async () => {
    let inMerge = 0;
    let overlap = false;
    const slowMerge = async () => {
      inMerge += 1;
      if (inMerge > 1) overlap = true;
      await tick();
      await tick();
      inMerge -= 1;
    };
    const a = setup({ checks: pass });
    const b = setup({ checks: pass });
    Object.assign(a.deps.github!, { mergePullRequest: slowMerge });
    Object.assign(b.deps.github!, {
      mergePullRequest: slowMerge,
      getPullRequest: async () => ({ repo: "acme/other", number: 5, state: "open", draft: false, headSha: "head1", headRepo: "acme/other", baseRef: "main", labels: [] }),
    });
    await Promise.all([
      executeJob(a.deps, repo([{ id: "checks", mode: "sync" }]), settings(), a.job, new AbortController().signal),
      executeJob(b.deps, repo([{ id: "checks", mode: "sync" }], { repo: "acme/other" }), settings(), { ...b.job, repo: "acme/other" }, new AbortController().signal),
    ]);
    expect(overlap).toBe(true);
  });
});

describe("databases", () => {
  const MAIN = { id: "main", kind: "postgresql" as const, env: ["DATABASE_URL", "DIRECT_URL"] };
  const ANALYTICS = { id: "analytics", kind: "postgresql" as const, env: ["ANALYTICS_URL"] };

  /** Records database operations and stage starts in one order, and what env each command stage got. */
  function withDatabases(t: ReturnType<typeof setup>, fail: { create?: string; drop?: string } = {}) {
    const events: string[] = [];
    const envs: Record<string, Record<string, string> | undefined> = {};
    const stageRunner = t.deps.stageRunner!;
    t.deps.stageRunner = (ctx, stage) => {
      events.push(`stage ${stage.id}`);
      envs[stage.id] = ctx.databaseEnv;
      return stageRunner(ctx, stage).then((o) => {
        events.push(`end ${stage.id}`);
        return o;
      });
    };
    t.deps.databases = {
      create: async (_kind, name, signal, progress) => {
        events.push(`create ${name}`);
        progress("Starting PostgreSQL");
        if (signal.aborted) throw signal.reason;
        if (fail.create === name) throw new Error("PostgreSQL did not start: no space left");
      },
      drop: async (_kind, name) => {
        events.push(`drop ${name}`);
        if (fail.drop === name) throw new Error("connection refused");
      },
      url: (_kind, name) => `postgresql://u:p@db:5432/${name}`,
    };
    return { events, envs };
  }
  const url = (name: string) => `postgresql://u:p@db:5432/${name}`;

  it("makes the run's databases before the first stage, gives their addresses to the command stages and drops them after the last", async () => {
    const t = setup({ checks: pass, e2e: pass });
    const r = withDatabases(t);
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "async" }, { id: "e2e", mode: "sync" }], { databases: [MAIN, ANALYTICS] }), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(r.events).toEqual([
      "create rb_acme_app_pr5_main",
      "create rb_acme_app_pr5_analytics",
      "stage checks",
      "end checks",
      "stage e2e",
      "end e2e",
      "drop rb_acme_app_pr5_analytics",
      "drop rb_acme_app_pr5_main",
    ]);
    expect(r.envs.checks).toEqual({ DATABASE_URL: url("rb_acme_app_pr5_main"), DIRECT_URL: url("rb_acme_app_pr5_main"), ANALYTICS_URL: url("rb_acme_app_pr5_analytics") });
    expect(r.envs.e2e).toEqual(r.envs.checks);
    expect(t.statuses).toContain("reviewbot/checks=pending:Starting PostgreSQL");
    expect(run.databases).toMatchObject({ names: ["rb_acme_app_pr5_main", "rb_acme_app_pr5_analytics"], state: "success" });
    expect(run.databases!.dropFinishedAt).toBeGreaterThanOrEqual(run.databases!.dropStartedAt!);
  });

  it("drops them when a stage fails, and when the run is cancelled", async () => {
    const failed = setup({ checks: failWith("x failed (exit 1)"), e2e: pass });
    const r1 = withDatabases(failed);
    await executeJob(failed.deps, repo([{ id: "checks", mode: "sync" }, { id: "e2e", mode: "sync" }], { databases: [MAIN] }), settings(), failed.job, new AbortController().signal);
    expect(r1.events.at(-1)).toBe("drop rb_acme_app_pr5_main");

    const g = gate();
    const cancelled = setup({ checks: g.behavior });
    const r2 = withDatabases(cancelled);
    const controller = new AbortController();
    const done = executeJob(cancelled.deps, repo([{ id: "checks", mode: "sync" }], { databases: [MAIN] }), settings(), cancelled.job, controller.signal);
    await tick();
    controller.abort("cancelled");
    const run = await done;
    expect(run.status).toBe("cancelled");
    expect(r2.events).toEqual(["create rb_acme_app_pr5_main", "stage checks", "end checks", "drop rb_acme_app_pr5_main"]);
  });

  it("a database that could not be made runs no stage, is an error (never a merge), and what was started is dropped", async () => {
    const t = setup({ checks: pass });
    const r = withDatabases(t, { create: "rb_acme_app_pr5_analytics" });
    const run = await executeJob(t.deps, repo([{ id: "checks", mode: "sync" }], { databases: [MAIN, ANALYTICS] }), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("error");
    expect(t.started).toEqual([]);
    expect(t.merged).toEqual([]);
    expect(run.stages[0]).toMatchObject({ state: "error", description: expect.stringContaining("database analytics: PostgreSQL did not start") });
    expect(run.databases).toMatchObject({ state: "error" });
    expect(r.events).toEqual(["create rb_acme_app_pr5_main", "create rb_acme_app_pr5_analytics", "drop rb_acme_app_pr5_analytics", "drop rb_acme_app_pr5_main"]);
  });

  it("own: a stage gets a database of its own, made right before it and dropped right after it; none: no database", async () => {
    const t = setup({ unit: pass, e2e: pass, after: pass });
    const r = withDatabases(t);
    const config = repo([{ id: "unit", mode: "async" }, { id: "e2e", mode: "async" }, { id: "after", mode: "sync" }], { databases: [MAIN, ANALYTICS] });
    config.stages[1] = { ...config.stages[1], databases: { main: "own", analytics: "none" } } as never;
    await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(r.envs.unit).toEqual({ DATABASE_URL: url("rb_acme_app_pr5_main"), DIRECT_URL: url("rb_acme_app_pr5_main"), ANALYTICS_URL: url("rb_acme_app_pr5_analytics") });
    expect(r.envs.e2e).toEqual({ DATABASE_URL: url("rb_acme_app_pr5_e2e_main"), DIRECT_URL: url("rb_acme_app_pr5_e2e_main") });
    const at = (e: string) => r.events.indexOf(e);
    expect(at("create rb_acme_app_pr5_e2e_main")).toBeLessThan(at("stage e2e"));
    expect(at("drop rb_acme_app_pr5_e2e_main")).toBeLessThan(at("stage after"));
    expect(r.events.at(-1)).toBe("drop rb_acme_app_pr5_main");
  });

  it("makes no run database that no stage uses as the run's, and none without databases", async () => {
    const t = setup({ e2e: pass, review: pass });
    const r = withDatabases(t);
    const config = repo([{ id: "e2e", mode: "sync" }], { databases: [MAIN] });
    config.stages[0] = { ...config.stages[0], databases: { main: "own" } } as never;
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(r.events).toEqual(["create rb_acme_app_pr5_e2e_main", "stage e2e", "end e2e", "drop rb_acme_app_pr5_e2e_main"]);
    expect(run.databases).toBeUndefined();

    const none = setup({ checks: pass });
    const r2 = withDatabases(none);
    await executeJob(none.deps, repo([{ id: "checks", mode: "sync" }]), settings(), none.job, new AbortController().signal);
    expect(r2.events).toEqual(["stage checks", "end checks"]);
    expect(r2.envs.checks).toEqual({});
  });

  it("a stage's own database that could not be made is that stage's error; a failed drop is logged and changes nothing", async () => {
    const t = setup({ e2e: pass });
    withDatabases(t, { create: "rb_acme_app_pr5_e2e_main" });
    const config = repo([{ id: "e2e", mode: "sync" }], { databases: [MAIN] });
    config.stages[0] = { ...config.stages[0], databases: { main: "own" } } as never;
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(run.stages[0]).toMatchObject({ state: "error", description: "database main: PostgreSQL did not start: no space left" });
    expect(t.started).toEqual([]);

    const u = setup({ checks: pass });
    withDatabases(u, { drop: "rb_acme_app_pr5_main" });
    const ok = await executeJob(u.deps, repo([{ id: "checks", mode: "sync" }], { databases: [MAIN] }), settings(), u.job, new AbortController().signal);
    expect(ok.status).toBe("merged");
    expect(u.runs.readLog(ok.id, "job", 64 * 1024).text).toContain("database rb_acme_app_pr5_main may be left behind (dropped at the next start): connection refused");
  });

  it("adding databases changed no existing workflow hash (no full run of every pull request after the update)", () => {
    // Computed with the code before databases existed (a stage's empty `databases` is left out).
    const config = parseConfig({
      repos: [
        {
          repo: "acme/app",
          env: { DATABASE_URL: "postgresql://testdb/app_${REVIEWBOT_PR}", NODE_ENV: "test" },
          stages: [
            { id: "checks", kind: "command", mode: "async", steps: [{ name: "Install", run: "npm ci" }, { name: "Tests", run: "npm test" }] },
            { id: "e2e", kind: "command", mode: "sync", workspace: "own", steps: [{ name: "Playwright", run: "npx playwright test" }] },
          ],
        },
      ],
    });
    expect(workflowHash(config.repos[0], config.settings)).toBe("279bea9d0211");
    // Databases, or a stage with its own, are part of what the pipeline checks.
    const withDb = { ...config.repos[0], databases: [MAIN] };
    expect(workflowHash(withDb, config.settings)).not.toBe("279bea9d0211");
    const own = { ...withDb, stages: withDb.stages.map((s) => (s.id === "e2e" ? { ...s, databases: { main: "own" as const } } : s)) };
    expect(workflowHash(own, config.settings)).not.toBe(workflowHash(withDb, config.settings));
  });
});
