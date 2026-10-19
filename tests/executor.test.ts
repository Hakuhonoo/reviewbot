import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoSchema, settingsSchema, type RepoConfig } from "../src/config/schema.js";
import { executeJob, type ExecutorDeps } from "../src/core/executor.js";
import type { Job } from "../src/core/queue.js";
import { RunStore } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import type { StageContext, StageOutcome } from "../src/stages/types.js";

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

function setup(behaviors: Record<string, Behavior>, github: { baseSha?: string; currentBaseSha?: string; conflict?: boolean; stale?: boolean; reportFails?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-test-"));
  const runs = new RunStore(path.join(dir, "runs"), path.join(dir, "logs"));
  const statuses: string[] = [];
  const started: string[] = [];
  const merged: string[] = [];
  const requeued: string[] = [];
  const reports: { body: string; comments: { path: string; line: number; body: string }[] }[] = [];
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
      postReport: async (_repo, _number, _sha, body, comments) => {
        if (github.reportFails) throw new Error("GitHub said no");
        reports.push({ body, comments });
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

  it("cancels running stages after the first failure and never starts the rest (onFailure: cancel)", async () => {
    const review = gate();
    const t = setup({ checks: failWith("Lint failed (exit 1)"), "review": review.behavior, e2e: pass });
    const run = await executeJob(t.deps, repo(FLOW), settings({ onFailure: "cancel" }), t.job, new AbortController().signal);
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

  it("posts one report after the run with every stage and the review findings", async () => {
    const verdict = { verdict: "approve" as const, blockingIssues: 0, summary: "Looks good.", comments: [{ path: "src/a.ts", line: 3, body: "Nit: name" }] };
    const t = setup({ checks: pass, "review": async () => ({ state: "success", description: "Approved (1 batch)", review: verdict }), e2e: pass });
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(t.reports).toHaveLength(1);
    const [report] = t.reports;
    expect(report.body).toContain("ReviewBot: Merged");
    for (const id of ["checks", "review", "e2e"]) expect(report.body).toContain(`| ${id} |`);
    expect(report.body).toContain("Looks good.");
    expect(report.comments).toEqual(verdict.comments);
    expect(run.reportPosted).toBe(true);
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
    expect(report.body).toContain("checks: Lint");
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
      ctx.log(Array.from({ length: 400 }, (_, n) => `error line ${n} ${"x".repeat(60)}`).join("\n"));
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
    const verdict = { verdict: "not_reviewed" as const, blockingIssues: 0, summary: "Not fully reviewed: batch 2", comments: [{ path: "a.ts", line: 1, body: "guess" }] };
    const t = setup({ "review": async () => ({ state: "error", description: "Review incomplete", review: verdict }) });
    await executeJob(t.deps, repo([{ id: "review", mode: "sync" }]), settings(), t.job, new AbortController().signal);
    expect(t.reports[0].body).toContain("not fully reviewed");
    expect(t.reports[0].comments).toEqual([]);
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
