import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig, repoSchema, settingsSchema, type RepoConfig } from "../src/config/schema.js";
import { executeJob, REF_LAG_REASON, type ExecutorDeps } from "../src/core/executor.js";
import type { Job } from "../src/core/queue.js";
import { RunStore, type RunRecord } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { formatMarker, parseMarker, pathHash, workflowHash } from "../src/core/retry.js";
import type { ReviewFocus, StageContext, StageOutcome } from "../src/stages/types.js";
import { ReviewSlots } from "../src/core/review-slots.js";
import { stageKey, StageStats } from "../src/core/stage-stats.js";

const REPO = "acme/app";

function repo(stages: ({ id: string; mode: "sync" | "async" } | { id: string; group: number })[], patch: Partial<RepoConfig> = {}): RepoConfig {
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
    // Each test its own pool and statistics: what one test measured never orders another's stages.
    stageSlots: new ReviewSlots(() => null),
    stageStats: new StageStats(),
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

  it("two parallel groups in a row: the second starts only when every stage of the first passed", async () => {
    const a = gate();
    const b = gate();
    const t = setup({ a: a.behavior, b: b.behavior, c: pass, d: pass });
    const done = executeJob(t.deps, repo([{ id: "a", group: 1 }, { id: "b", group: 1 }, { id: "c", group: 2 }, { id: "d", group: 2 }]), settings(), t.job, new AbortController().signal);
    await tick();
    expect(t.started).toEqual(["a", "b"]);
    a.open();
    await tick();
    expect(t.started).toEqual(["a", "b"]);
    b.open();
    const run = await done;
    expect(t.started).toEqual(["a", "b", "c", "d"]);
    expect(run.stages.map((s) => s.group)).toEqual([1, 1, 2, 2]);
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
      freePorts: async (ports) => {
        calls.push(`free ${ports[0]}-${ports.at(-1)}`);
        return [];
      },
      busyPorts: async (ports) => {
        calls.push(`ports ${ports[0]}-${ports.at(-1)}`);
        return [];
      },
      memoryByTag: () => new Map(),
    };
    const job = { ...t.job, slot: 1 };
    const run = await executeJob(t.deps, repo(FLOW, { incrementalRetries: false }), settings({ onFailure: "cancel" }), job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(tags).toEqual({ checks: `1:${run.id}:checks`, review: `1:${run.id}:review` });
    // The slot first (an earlier run's leftovers), what holds its ports, the check of the ports, each
    // stage as it ends (the cancelled one too), the run last, and its ports again for the next run.
    expect(calls).toEqual(["1:", "free 30010-30019", "ports 30010-30019", `1:${run.id}:checks`, `1:${run.id}:review`, `1:${run.id}:`, "free 30010-30019"]);
    expect(t.runs.readLog(run.id, "review", 64 * 1024).text).toContain("stopped 1 process left running: 42 (next-server (v15.5.28) [redacted]");
  });

  it("an untagged leftover of runner on the slot's ports is stopped before the first stage, and the job log says so", async () => {
    const t = setup({ checks: pass, review: pass, e2e: pass });
    t.deps.processes = {
      stopTagged: async () => [],
      stopAll: async () => [],
      freePorts: async (ports) => (ports[0] === 30000 ? [{ pid: 777, uid: 1500, starttime: "9", command: "next-server (v15.5.28) --secret SECRET-VALUE" }] : []),
      busyPorts: async () => [],
      memoryByTag: () => new Map(),
    };
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(t.started).toEqual(["checks", "review", "e2e"]);
    expect(run.status).toBe("merged");
    const jobText = t.runs.readLog(run.id, "job", 64 * 1024).text;
    expect(jobText).toContain("stopped 1 process that still listened on the ports of slot 0: 777 (next-server (v15.5.28) --secret [redacted])");
    expect(jobText).not.toContain("SECRET-VALUE");
  });

  it("a reading of /proc that fails at the start of a run (pull request code killed the reader) is logged; the free ports decide", async () => {
    const t = setup({ checks: pass, review: pass, e2e: pass });
    t.deps.processes = {
      stopTagged: async () => {
        throw new Error("could not read /proc as user 1500: the reader ended with SIGKILL");
      },
      stopAll: async () => [],
      freePorts: async () => {
        throw new Error("could not read /proc as user 1500: the reader ended with SIGKILL");
      },
      busyPorts: async () => [],
      memoryByTag: () => new Map(),
    };
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    const jobText = t.runs.readLog(run.id, "job", 64 * 1024).text;
    expect(jobText).toContain("could not stop what an earlier run in slot 0 left running: could not read /proc as user 1500");
    expect(jobText).toContain("could not free the ports of slot 0");
  });

  it("a processor-time reading that fails never skips a stage's cleanup", async () => {
    const t = setup({ checks: pass, review: pass, e2e: pass });
    const stopped: string[] = [];
    t.deps.processes = {
      stopTagged: async (tag) => {
        stopped.push(tag);
        return [];
      },
      stopAll: async () => [],
      freePorts: async () => [],
      busyPorts: async () => [],
      memoryByTag: () => new Map(),
      cpuByTag: () => {
        throw new Error("/proc could not be read");
      },
    };
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(stopped).toEqual(expect.arrayContaining([`0:${run.id}:checks`, `0:${run.id}:e2e`]));
  });

  it("a slot port still in use after the leftovers were stopped: an error naming the port and its process, no stage runs", async () => {
    const t = setup({ checks: pass, review: pass, e2e: pass });
    t.deps.processes = {
      stopTagged: async () => [],
      stopAll: async () => [],
      freePorts: async () => [],
      busyPorts: async () => [{ port: 30001, pid: 10438, command: "next-server --token SECRET-VALUE" }],
      memoryByTag: () => new Map(),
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
    const verdict = { verdict: "approve" as const, blockingIssues: 0, summary: "Looks good.", comments: [] };
    const t = setup({ checks: pass, "review": async () => ({ state: "success", description: "Approved (1 batch)", review: verdict }), e2e: pass });
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(t.reports).toHaveLength(1);
    const [report] = t.reports;
    expect(report.body).toMatch(/^### ReviewBot: Merged\n\nCommit `head1` on `main` `base1`\n\n<!-- reviewbot-retry \{"wf":"[0-9a-f]{12}","f":\[\]\} -->$/);
    expect(run.reportPosted).toBe(true);
  });

  it("a review that passed still lists its non-blocking findings with their severity, and the run merges", async () => {
    const verdict = { verdict: "approve" as const, blockingIssues: 0, summary: "Looks good.", comments: [{ path: "src/a.ts", line: 3, severity: "notice" as const, body: "Nit: name" }, { path: "src/b.ts", line: 5, severity: "low" as const, body: "Slow loop" }] };
    const t = setup({ checks: pass, "review": async () => ({ state: "success", description: "Approved (1 batch)", review: verdict }), e2e: pass });
    const run = await executeJob(t.deps, repo(FLOW), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    const [report] = t.reports;
    expect(report.body).toContain("### ReviewBot: Merged");
    expect(report.body).toContain("#### ✅ review: approved · 2 non-blocking findings\n\n- `src/b.ts:5` **🔵 Low:** Slow loop\n- `src/a.ts:3` **⚪ Notice:** Nit: name");
    expect(report.body).not.toContain("Not checked yet");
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

  it("numbers the checks of a pull request over all its commits; a stale run takes no number", async () => {
    const t = setup({ checks: failWith("x failed (exit 1)") });
    const config = repo([{ id: "checks", mode: "sync" }]);
    const first = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    const stale = setup({ checks: pass }, { stale: true });
    stale.deps.runs = t.runs;
    const skipped = await executeJob(stale.deps, config, settings(), { ...t.job, sha: "head2" }, new AbortController().signal);
    const second = await executeJob(t.deps, config, settings(), { ...t.job, sha: "head3" }, new AbortController().signal);
    const other = await executeJob(t.deps, config, settings(), { ...t.job, number: 6 }, new AbortController().signal);
    expect([first.attempt, skipped.attempt, second.attempt, other.attempt]).toEqual([1, undefined, 2, 1]);
    expect(t.runs.get(skipped.id)!.attempt).toBeUndefined();
  });

  it("runs from before attempts were counted get theirs in the order they started; a kept number survives older runs leaving", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-attempts-"));
    const runsDir = path.join(dir, "runs");
    const write = (id: string, startedAt: number, extra: Partial<RunRecord> = {}) => {
      const run = { id, repo: REPO, number: 5, sha: id, reason: "webhook", queuedAt: startedAt, startedAt, status: "failed", outcome: "", stages: [], ...extra };
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(path.join(runsDir, `${id}.json`), JSON.stringify(run));
    };
    write("a", 1);
    write("b", 2, { status: "stale" });
    write("c", 3);
    const runs = new RunStore(runsDir, path.join(dir, "logs"));
    expect(["a", "b", "c"].map((id) => runs.get(id)!.attempt)).toEqual([1, undefined, 2]);
    expect(runs.nextAttempt("ACME/app", 5)).toBe(3);
    expect(runs.nextAttempt(REPO, 7)).toBe(1);
    // Written back: once the first run is gone, the next check is still the third.
    rmSync(path.join(runsDir, "a.json"));
    expect(new RunStore(runsDir, path.join(dir, "logs")).nextAttempt(REPO, 5)).toBe(3);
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
  /**
   * A review of a.ts, b.ts, c.ts (one batch each) that finds a bug in the files of `bad`, like the real
   * stage: with `focus.files`, those batches first, and the others only when they pass.
   */
  function fakeReview(bad: string[]) {
    const calls: ReviewFocus[] = [];
    const behavior: Behavior = async (ctx) => {
      calls.push(ctx.focus ?? {});
      const all = [result(1, "a.ts", true), result(2, "b.ts", true), result(3, "c.ts", true)];
      const only = ctx.focus?.files;
      const judge = (r: (typeof all)[number]) => result(r.batch.index, r.batch.files[0], !bad.includes(r.batch.files[0]));
      const first = only ? all.filter((r) => only.has(pathHash(r.batch.files[0]))).map(judge) : [];
      const firstFails = first.some((r) => r.review.verdict !== "approve");
      const batches = firstFails ? first : all.map(judge);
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

  it("the next run runs the stages in their groups, as a full run; only the review puts its failed batch first", async () => {
    const config = mixed();
    const first = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: fakeReview(["b.ts"]).behavior, e2e: pass });
    await executeJob(first.deps, config, settings(), first.job, new AbortController().signal);
    const review = fakeReview(["b.ts"]);
    const t = setup({ install: pass, unit: pass, review: review.behavior, e2e: pass }, { lastReport: first.reports[0].body });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    // As a full run: install, then unit beside the review; the review checks its failed batch first.
    expect(t.started).toEqual(["install", "unit", "review"]);
    expect(review.calls).toHaveLength(1);
    expect([...review.calls[0].files!]).toEqual([pathHash("b.ts")]);
    expect(run.status).toBe("failed");
    expect(run.stages.map((s) => s.state)).toEqual(["success", "success", "failure", "skipped"]);
    expect(t.merged).toEqual([]);
    // Fixed: unit. Left: batch 2 of the review, which the next run's review checks first.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
  });

  it("a failed command stage holds back neither the stages of its own group nor those of the groups before it", async () => {
    const config = grouped();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "e2e" }] });
    const review = fakeReview([]);
    const t = setup({ setup: pass, review: slow(review.behavior), unit: pass, lint: pass, e2e: pass }, { lastReport: `### ReviewBot: x\n\n${marker}` });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    // The review runs beside the setup, as in a full run, not after e2e.
    expect(t.started).toEqual(["setup", "review", "unit", "lint", "e2e"]);
    expect(review.calls).toEqual([{}]);
    const at = (id: string) => run.stages.find((s) => s.id === id)!;
    expect(at("review").finishedAt!).toBeLessThanOrEqual(at("unit").startedAt!);
    expect(run.status).toBe("merged");
  });

  it("once the failed batch passes, the review goes on with its others in the same stage run, and the run merges", async () => {
    const config = mixed();
    const first = setup({ install: pass, unit: pass, review: fakeReview(["b.ts"]).behavior, e2e: pass });
    await executeJob(first.deps, config, settings(), first.job, new AbortController().signal);
    expect(parseMarker(first.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
    const review = fakeReview([]);
    const t = setup({ install: pass, unit: pass, review: review.behavior, e2e: pass }, { lastReport: first.reports[0].body });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    // The review runs once, in its group: its failing batch first, then at once its other batches, in the same stage run.
    expect(t.started).toEqual(["install", "unit", "review", "e2e"]);
    expect(review.calls).toHaveLength(1);
    expect([...review.calls[0].files!]).toEqual([pathHash("b.ts")]);
    const stage = run.stages.find((s) => s.id === "review")!;
    expect(stage.firstPart).toBeUndefined();
    expect(stage.state).toBe("success");
    // A review is a success on GitHub only as a whole: never pending in between.
    const reviewStatuses = t.statuses.filter((s) => s.startsWith("reviewbot/review="));
    expect(reviewStatuses.filter((s) => s.includes("=success"))).toEqual(["reviewbot/review=success:Approved"]);
    expect(t.last("review")).toBe("reviewbot/review=success:Approved");
    expect(run.stages.every((s) => s.state === "success")).toBe(true);
    expect(run.status).toBe("merged");
    // Nothing failed: the next run checks everything again.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([]);
  });

  it("a batch that fails after the retried ones still fails the review, and is what the next run checks first", async () => {
    const config = mixed();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "review", batch: 2, files: [pathHash("b.ts")] }] });
    const t = setup({ install: pass, unit: pass, review: fakeReview(["c.ts"]).behavior, e2e: pass }, { lastReport: `### ReviewBot: x\n\n${marker}` });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(run.stages.find((s) => s.id === "review")!.state).toBe("failure");
    expect(t.merged).toEqual([]);
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 3, files: [pathHash("c.ts")] }]);
  });

  it("another workflow, retries turned off, no report, or a report that cannot be read: no batch goes first", async () => {
    const failedBefore = (workflow: string) => `### ReviewBot: x\n\n${formatMarker({ workflow, failed: [{ stage: "e2e" }, { stage: "review", batch: 2, files: [pathHash("b.ts")] }] })}`;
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

  it("a stage marked stopIfOthersFail stops when another fails, even in a full run and with onFailure: finish; the next run checks it again", async () => {
    const config = repoSchema.parse({
      repo: REPO,
      stages: [
        { id: "install", kind: "command", mode: "sync", steps: [{ name: "x", run: "true" }] },
        { id: "unit", kind: "command", mode: "async", stopIfOthersFail: true, steps: [{ name: "x", run: "true" }] },
        { id: "lint", kind: "command", mode: "async", steps: [{ name: "x", run: "true" }] },
        { id: "review", kind: "ai-review", mode: "async" },
        { id: "e2e", kind: "command", mode: "sync", steps: [{ name: "x", run: "true" }] },
      ],
    });
    const t = setup({ install: pass, unit: slow(pass), lint: slow(pass), review: fakeReview(["b.ts"]).behavior, e2e: pass });
    const run = await executeJob(t.deps, config, settings({ onFailure: "finish" }), t.job, new AbortController().signal);
    // The marked stage stops, the unmarked one finishes, nothing new starts.
    expect(run.stages.map((s) => s.state)).toEqual(["success", "cancelled", "success", "failure", "skipped"]);
    expect(t.last("unit")).toBe("reviewbot/unit=failure:Cancelled: review failed");
    expect(run.status).toBe("failed");
    expect(t.merged).toEqual([]);
    // A stopped stage is not a failure of its own: the next run checks it again, like every stage.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
  });

  /** Groups: setup ∥ review → unit ∥ lint → e2e: the review beside the setup, which stops when another fails. */
  const grouped = () =>
    repoSchema.parse({
      repo: REPO,
      stages: [
        { id: "setup", kind: "command", group: 1, stopIfOthersFail: true, steps: [{ name: "x", run: "true" }] },
        { id: "review", kind: "ai-review", group: 1 },
        { id: "unit", kind: "command", group: 2, steps: [{ name: "x", run: "true" }] },
        { id: "lint", kind: "command", group: 2, steps: [{ name: "x", run: "true" }] },
        { id: "e2e", kind: "command", group: 3, steps: [{ name: "x", run: "true" }] },
      ],
    });

  it("groups: a review beside the setup stops it when it fails, and no later group starts", async () => {
    const t = setup({ setup: slow(pass), review: fakeReview(["b.ts"]).behavior, unit: pass, lint: pass, e2e: pass });
    const run = await executeJob(t.deps, grouped(), settings({ onFailure: "finish" }), t.job, new AbortController().signal);
    expect(t.started).toEqual(["setup", "review"]);
    expect(run.stages.map((s) => `${s.id}:${s.group}:${s.state}`)).toEqual(["setup:1:cancelled", "review:1:failure", "unit:2:skipped", "lint:2:skipped", "e2e:3:skipped"]);
    expect(t.last("setup")).toBe("reviewbot/setup=failure:Cancelled: review failed");
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "review", batch: 2, files: [pathHash("b.ts")] }]);
  });

  it("groups: the next run reviews the failed batch first, beside the setup, then the groups follow as usual", async () => {
    const config = grouped();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "review", batch: 2, files: [pathHash("b.ts")] }] });
    const review = fakeReview([]);
    const t = setup({ setup: slow(pass), review: review.behavior, unit: pass, lint: pass, e2e: pass }, { lastReport: `### ReviewBot: x

${marker}` });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    // The review beside the setup: its failing batch first and then, in the same stage run, its other
    // batches, without waiting for the slow setup; then the second group, the third.
    expect(t.started).toEqual(["setup", "review", "unit", "lint", "e2e"]);
    expect(review.calls).toEqual([{ files: new Set([pathHash("b.ts")]) }]);
    const at = (id: string) => run.stages.find((s) => s.id === id)!;
    expect(at("review").finishedAt!).toBeLessThan(at("setup").finishedAt!);
    expect(at("review").description).toBe("Approved");
    expect(run.status).toBe("merged");
  });

  it("a stage marked stopIfOthersFail that fails itself is a failure as usual", async () => {
    const config = mixed({ stages: mixed().stages.map((s) => (s.id === "unit" ? { ...s, stopIfOthersFail: true } : s)) });
    const t = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: slow(fakeReview([]).behavior), e2e: pass });
    const run = await executeJob(t.deps, config, settings({ onFailure: "finish" }), t.job, new AbortController().signal);
    expect(run.stages.map((s) => s.state)).toEqual(["success", "failure", "success", "skipped"]);
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "unit" }]);
  });

  it("marking a stage stopIfOthersFail does not change the workflow: the last report's marker still counts", () => {
    const marked = mixed({ stages: mixed().stages.map((s) => ({ ...s, stopIfOthersFail: true })) });
    expect(workflowHash(marked, settings())).toBe(workflowHash(mixed(), settings()));
  });

  it("with incremental retries a run lets the running stages finish after a failure, onFailure: cancel included", async () => {
    const config = mixed();
    const marker = formatMarker({ workflow: workflowHash(config, settings()), failed: [{ stage: "unit" }, { stage: "review", batch: 2, files: [pathHash("b.ts")] }] });
    const t = setup({ install: pass, unit: failWith("x failed (exit 1)"), review: slow(fakeReview([]).behavior), e2e: pass }, { lastReport: `### ReviewBot: x\n\n${marker}` });
    const run = await executeJob(t.deps, config, settings({ onFailure: "cancel" }), t.job, new AbortController().signal);
    // The review went on with its other batches at once and passed as a whole, beside the failing unit.
    expect(run.stages.find((s) => s.id === "review")!.state).toBe("success");
    expect(t.last("review")).toBe("reviewbot/review=success:Approved");
    // The review batch is fixed: only unit is left for the next run.
    expect(parseMarker(t.reports[0].body)!.failed).toEqual([{ stage: "unit" }]);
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
  function withDatabases(t: ReturnType<typeof setup>, fail: { create?: string; drop?: string; noServer?: string } = {}) {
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
        if (fail.noServer === name) return false;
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

  it("stages that start together wait for the same making of the run's databases", async () => {
    const t = setup({ a: pass, b: pass });
    const r = withDatabases(t);
    const run = await executeJob(t.deps, repo([{ id: "a", mode: "async" }, { id: "b", mode: "async" }], { databases: [MAIN] }), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(r.events.filter((e) => e.startsWith("create"))).toEqual(["create rb_acme_app_pr5_main"]);
    expect(r.events.indexOf("create rb_acme_app_pr5_main")).toBeLessThan(Math.min(r.events.indexOf("stage a"), r.events.indexOf("stage b")));
    expect(r.envs.a).toEqual(r.envs.b);
    expect(r.envs.a).toEqual({ DATABASE_URL: url("rb_acme_app_pr5_main"), DIRECT_URL: url("rb_acme_app_pr5_main") });
    expect(t.statuses).toContain("reviewbot/a=pending:Starting PostgreSQL");
    expect(t.statuses).toContain("reviewbot/b=pending:Starting PostgreSQL");
  });

  describe("an AI review in a group before the stages that use the databases", () => {
    /** review → install → e2e, where install and e2e use the run's database; the last run failed batch 2 of the review. */
    const config = () =>
      repoSchema.parse({
        repo: REPO,
        databases: [MAIN],
        stages: [
          { id: "review", kind: "ai-review", group: 1 },
          { id: "install", kind: "command", group: 2, steps: [{ name: "x", run: "true" }] },
          { id: "e2e", kind: "command", group: 3, steps: [{ name: "x", run: "true" }] },
        ],
      });
    const approve = { verdict: "approve" as const, blockingIssues: 0, summary: "ok", comments: [] };
    const blocking = { verdict: "request_changes" as const, blockingIssues: 1, summary: "a bug", comments: [{ path: "b.ts", line: 1, severity: "high" as const, body: "A bug" }] };
    const batch = (index: number, file: string, ok: boolean) => ({ batch: { index, files: [file], estimatedLines: 10 }, review: ok ? approve : blocking, fullyRead: true });
    // Batch 2 first; once it passes, the review goes on with batch 1 in the same stage run.
    const review = (ok: boolean): Behavior => async () =>
      ok
        ? { state: "success", description: "Approved", review: approve, batches: [batch(1, "a.ts", true), batch(2, "b.ts", true)] }
        : { state: "failure", description: "Changes requested · 1 finding", review: blocking, batches: [batch(2, "b.ts", false)] };
    const lastReport = () => `### ReviewBot: x\n\n${formatMarker({ workflow: workflowHash(config(), settings()), failed: [{ stage: "review", batch: 2, files: [pathHash("b.ts")] }] })}`;

    it("makes no database while only the review runs, and none at all when it fails", async () => {
      const t = setup({ install: pass, review: review(false), e2e: pass }, { lastReport: lastReport() });
      const r = withDatabases(t);
      const run = await executeJob(t.deps, config(), settings(), t.job, new AbortController().signal);
      expect(t.started).toEqual(["review"]);
      expect(run.status).toBe("failed");
      expect(r.events).toEqual(["stage review", "end review"]);
      expect(run.databases).toBeUndefined();
    });

    it("makes them once the review passes and the stages that use them start, and drops them at the end", async () => {
      // The review's failed batch goes first, as usual; the groups decide when the databases are made.
      const t = setup({ install: pass, review: review(true), e2e: pass }, { lastReport: lastReport() });
      const r = withDatabases(t);
      const run = await executeJob(t.deps, config(), settings(), t.job, new AbortController().signal);
      expect(run.status).toBe("merged");
      const at = (e: string) => r.events.indexOf(e);
      expect(at("create rb_acme_app_pr5_main")).toBeGreaterThan(at("end review"));
      expect(at("create rb_acme_app_pr5_main")).toBeLessThan(at("stage install"));
      expect(r.events.filter((e) => e.startsWith("create"))).toHaveLength(1);
      expect(r.events.at(-1)).toBe("drop rb_acme_app_pr5_main");
      expect(r.envs.e2e).toEqual(r.envs.install);
    });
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

    // No server to drop it on: the log does not say it was dropped.
    const v = setup({ checks: pass });
    withDatabases(v, { noServer: "rb_acme_app_pr5_main" });
    const kept = await executeJob(v.deps, repo([{ id: "checks", mode: "sync" }], { databases: [MAIN] }), settings(), v.job, new AbortController().signal);
    const logs = v.runs.logStreams(kept.id).map((s) => v.runs.readFullLog(kept.id, s)).join("\n");
    expect(logs).toContain("database rb_acme_app_pr5_main was not dropped: its server is not running (dropped at the next start)");
    expect(logs).not.toContain("dropped rb_acme_app_pr5_main");
  });

  it("adding databases changed no existing workflow hash (no full run of every pull request after the update)", () => {
    // Computed with the code on main before databases and before groups (commit 744f33d): a stage's
    // empty `databases` is left out, and its group hashes as the mode it had (async beside others, sync alone).
    const config = parseConfig({
      repos: [
        {
          repo: "acme/app",
          env: { DATABASE_URL: "postgresql://testdb/app_${REVIEWBOT_PR}", NODE_ENV: "test" },
          stages: [
            { id: "checks", kind: "command", mode: "async", steps: [{ name: "Install", run: "npm ci" }, { name: "Tests", run: "npm test" }] },
            { id: "lint", kind: "command", mode: "async", steps: [{ name: "Lint", run: "npm run lint" }] },
            { id: "e2e", kind: "command", mode: "sync", workspace: "own", steps: [{ name: "Playwright", run: "npx playwright test" }] },
          ],
        },
      ],
    });
    expect(workflowHash(config.repos[0], config.settings)).toBe("850ccd23fc3b");
    // Databases, or a stage with its own, are part of what the pipeline checks.
    const withDb = { ...config.repos[0], databases: [MAIN] };
    expect(workflowHash(withDb, config.settings)).not.toBe("850ccd23fc3b");
    const own = { ...withDb, stages: withDb.stages.map((s) => (s.id === "e2e" ? { ...s, databases: { main: "own" as const } } : s)) };
    expect(workflowHash(own, config.settings)).not.toBe(workflowHash(withDb, config.settings));
  });

  it("a lone async stage is the group of one it always ran as: its hash changes once, from the old code's 279bea9d0211", () => {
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
    expect(config.repos[0].stages.map((s) => s.group)).toEqual([1, 2]);
    expect(workflowHash(config.repos[0], config.settings)).not.toBe("279bea9d0211");
  });
});

describe("room for command stages here", () => {
  const PAIR = [{ id: "checks", mode: "async" as const }, { id: "review", mode: "async" as const }];
  const description = (t: ReturnType<typeof setup>, run: string, id: string) => t.runs.get(run)?.stages.find((s) => s.id === id)?.description;

  it("with one stage at a time, ready stages take turns, the longest by its usual time first; waiting is not counted as its time", async () => {
    const checks = gate();
    const review = gate();
    const t = setup({ checks: checks.behavior, review: review.behavior });
    t.deps.stageStats!.record(stageKey(REPO, "checks"), 1_000, null);
    t.deps.stageStats!.record(stageKey(REPO, "review"), 9_000, null);
    const done = executeJob(t.deps, repo(PAIR), settings({ maxParallelStages: 1 }), t.job, new AbortController().signal);
    await tick();
    expect(t.started).toEqual(["review"]);
    const runId = t.runs.list({ repo: REPO })[0].id;
    expect(description(t, runId, "checks")).toBe("Waiting for room here: 1 stage running");
    await new Promise((r) => setTimeout(r, 30));
    review.open();
    await tick();
    expect(t.started).toEqual(["review", "checks"]);
    checks.open();
    const run = await done;
    expect(run.status).toBe("merged");
    const record = run.stages.find((s) => s.id === "checks")!;
    expect(record.slotAt! - record.startedAt!).toBeGreaterThanOrEqual(25);
    // The second sample of checks is its own time, without the wait.
    expect(t.deps.stageStats!.estimate(stageKey(REPO, "checks")).durationMs).toBeLessThan(1_000);
    expect(t.runs.readLog(run.id, "checks", 64 * 1024).text).toMatch(/got room here after \d+ s/);
  });

  it("the memory budget: a stage waits while the planned memory would not fit; with nothing running even a larger one starts", async () => {
    const checks = gate();
    const t = setup({ checks: checks.behavior, review: pass });
    for (let n = 0; n < 5; n++) {
      t.deps.stageStats!.record(stageKey(REPO, "checks"), 2_000, 3_000);
      t.deps.stageStats!.record(stageKey(REPO, "review"), 1_000, 5_000);
    }
    const done = executeJob(t.deps, repo(PAIR), settings({ stageMemoryBudgetMb: 4_000 }), t.job, new AbortController().signal);
    await tick();
    expect(t.started).toEqual(["checks"]);
    const runId = t.runs.list({ repo: REPO })[0].id;
    expect(description(t, runId, "review")).toBe("Waiting for room here: 1 stage running, needs ~5500 MB of 4000 MB (3300 MB planned)");
    checks.open();
    const run = await done;
    expect(t.started).toEqual(["checks", "review"]);
    expect(run.status).toBe("merged");
    expect(t.deps.stageSlots!.usage()).toEqual({ batches: 0, usedMb: 0, runs: 0, waiting: 0 });
  });

  it("no limits set and nothing measured: every ready stage starts at once, as before", async () => {
    const checks = gate();
    const review = gate();
    const t = setup({ checks: checks.behavior, review: review.behavior });
    const done = executeJob(t.deps, repo(PAIR), settings(), t.job, new AbortController().signal);
    await tick();
    expect(t.started).toEqual(["checks", "review"]);
    checks.open();
    review.open();
    expect((await done).status).toBe("merged");
  });

  it("a stage cancelled while it waits for room ends cancelled and holds no room", async () => {
    const checks = gate();
    const t = setup({ checks: checks.behavior, review: pass });
    const abort = new AbortController();
    const done = executeJob(t.deps, repo(PAIR), settings({ maxParallelStages: 1 }), t.job, abort.signal);
    await tick();
    expect(t.started).toEqual(["checks"]);
    abort.abort("cancelled");
    const run = await done;
    expect(run.status).toBe("cancelled");
    expect(t.started).toEqual(["checks"]);
    expect(run.stages.map((s) => s.state)).toEqual(["cancelled", "cancelled"]);
    expect(t.deps.stageSlots!.usage()).toEqual({ batches: 0, usedMb: 0, runs: 0, waiting: 0 });
  });

  it("measures each command stage's peak memory by its process tag and learns it from successful stages only", async () => {
    const checks = gate();
    const t = setup({ checks: checks.behavior, review: failWith("Lint failed") });
    let mb = 400;
    // The sampler reads only while a command stage runs: the gate opens after its first reading,
    // not after a fixed time, which a loaded machine can spend before the stage even starts.
    let sampled!: () => void;
    const firstSample = new Promise<void>((r) => (sampled = r));
    t.deps.memorySampleMs = 5;
    t.deps.processes = {
      stopTagged: async () => [],
      stopAll: async () => [],
      freePorts: async () => [],
      busyPorts: async () => [],
      memoryByTag: (prefix) => {
        sampled();
        return new Map([[`${prefix}checks`, (mb += 100)], [`${prefix}review`, 50]]);
      },
    };
    const done = executeJob(t.deps, repo(PAIR), settings(), t.job, new AbortController().signal);
    await firstSample;
    checks.open();
    const run = await done;
    const checksPeak = run.stages.find((s) => s.id === "checks")!.peakMemoryMb!;
    expect(checksPeak).toBeGreaterThan(400);
    expect(t.deps.stageStats!.estimate(stageKey(REPO, "checks")).measured).toBe(1);
    expect(t.deps.stageStats!.estimate(stageKey(REPO, "review")).measured).toBe(0);
  });
});

describe("commit statuses", () => {
  const ONE = [{ id: "checks", mode: "async" as const }];
  /** A setStatus whose calls end after `delay(state, description)` ms, recorded when they end (as GitHub stores them). */
  function slowStatuses(t: ReturnType<typeof setup>, delay: (state: string, description: string) => number) {
    t.deps.github!.setStatus = async (_repo, _sha, context, state, description) => {
      await new Promise((r) => setTimeout(r, delay(state, description)));
      t.statuses.push(`${context}=${state}:${description}`);
    };
  }

  it("a progress status still in flight never lands after the stage's final one", async () => {
    const t = setup({
      checks: async (ctx) => {
        void ctx.progress("Shards: 4 of 4 passed");
        return { state: "success", description: "Passed in 12 min" };
      },
    });
    // The progress POST is slow, the final one fast: unordered, the progress would be the last status.
    slowStatuses(t, (state) => (state === "pending" ? 40 : 0));
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(t.last("checks")).toBe("reviewbot/checks=success:Passed in 12 min");
  });

  it("a progress after the stage ended is not posted", async () => {
    let late: StageContext | null = null;
    const t = setup({
      checks: async (ctx) => {
        late = ctx;
        return { state: "failure", description: "Lint failed" };
      },
    });
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    await late!.progress("Running on helper-1");
    await tick();
    expect(run.status).toBe("failed");
    expect(t.last("checks")).toBe("reviewbot/checks=failure:Lint failed");
    expect(t.statuses).not.toContain("reviewbot/checks=pending:Running on helper-1");
  });

  it("a final status that GitHub refused is posted again; a progress status is not, nor one that says the same again", async () => {
    const t = setup({
      checks: async (ctx) => {
        await ctx.progress("Running: x (1/1)");
        await ctx.progress("Running: x (1/1)");
        await ctx.progress("Going wrong");
        return { state: "failure", description: "x failed" };
      },
    });
    t.deps.statusRetryMs = 1;
    const tries: string[] = [];
    let finalFails = 2;
    t.deps.github!.setStatus = async (_repo, _sha, context, state, description) => {
      tries.push(`${state}:${description}`);
      if (description === "Going wrong") throw new Error("HTTP 502");
      if (state === "failure" && finalFails-- > 0) throw new Error("HTTP 502");
      t.statuses.push(`${context}=${state}:${description}`);
    };
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("failed");
    expect(t.last("checks")).toBe("reviewbot/checks=failure:x failed");
    expect(tries.filter((x) => x === "failure:x failed")).toHaveLength(3);
    expect(tries.filter((x) => x === "pending:Going wrong")).toHaveLength(1);
    expect(tries.filter((x) => x === "pending:Running: x (1/1)")).toHaveLength(1);
    expect(t.runs.readLog(run.id, "job", 64 * 1024).text).toContain("status checks failed: HTTP 502");
  });

  it("with GitHub slow, progress statuses do not queue up: only the latest waiting one is posted", async () => {
    const t = setup({
      checks: async (ctx) => {
        for (let k = 1; k <= 20; k++) await ctx.progress(`Step ${k}`);
        return { state: "success", description: "ok" };
      },
    });
    slowStatuses(t, (state) => (state === "pending" ? 50 : 0));
    const from = Date.now();
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    // Twenty at 50 ms each would take a second.
    expect(Date.now() - from).toBeLessThan(800);
    expect(t.statuses.filter((x) => x.includes("Step")).length).toBeLessThan(5);
    expect(t.last("checks")).toBe("reviewbot/checks=success:ok");
  });

  it("a step does not wait for GitHub to take its progress status; the run ends only once every status is posted", async () => {
    let waited = -1;
    const t = setup({
      checks: async (ctx) => {
        const from = Date.now();
        await ctx.progress("Running: x (1/1)");
        waited = Date.now() - from;
        return { state: "success", description: "ok" };
      },
    });
    slowStatuses(t, (state) => (state === "pending" ? 300 : 0));
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(waited).toBeLessThan(150);
    expect(run.status).toBe("merged");
    // Posted before the run returned, in order (a progress overtaken by the final status is not posted).
    expect(t.last("checks")).toBe("reviewbot/checks=success:ok");
  });

  it("the stages' waiting statuses do not hold the first stage", async () => {
    const MANY = ["a", "b", "c", "d", "e", "f"].map((id, k) => ({ id, group: k + 1 }));
    let startedAt = 0;
    const behaviors = Object.fromEntries(MANY.map((s) => [s.id, pass])) as Record<string, Behavior>;
    behaviors.a = async () => {
      startedAt = Date.now();
      return { state: "success", description: "ok" };
    };
    const t = setup(behaviors);
    slowStatuses(t, (_state, description) => (description === "Waiting for earlier stages" ? 100 : 0));
    const from = Date.now();
    const run = await executeJob(t.deps, repo(MANY), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    // One after another, six waiting statuses would take 600 ms before the first stage.
    expect(startedAt - from).toBeLessThan(300);
  });
});

describe("the merge gate reads what is true now", () => {
  const ONE = [{ id: "checks", mode: "async" as const }];
  const PR = { repo: REPO, number: 5, state: "open", draft: false, headSha: "head1", headRepo: REPO, baseRef: "main", labels: [] as string[] };

  const turnedOff: [string, (r: RepoConfig) => { repo: RepoConfig | undefined; settings: ReturnType<typeof settings> }, RegExp][] = [
    ["mergeEnabled off", (r) => ({ repo: r, settings: settings({ mergeEnabled: false }) }), /merging is turned off/],
    ["merge off", (r) => ({ repo: { ...r, merge: false }, settings: settings() }), /merging is turned off/],
    ["disabled", (r) => ({ repo: { ...r, enabled: false }, settings: settings() }), /removed or disabled/],
    ["removed", () => ({ repo: undefined, settings: settings() }), /removed or disabled/],
  ];
  it.each(turnedOff)("%s during the run: nothing merges", async (_what, now, outcome) => {
    const t = setup({ checks: pass });
    const config = repo(ONE);
    t.deps.current = () => now(config);
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("passed");
    expect(run.outcome).toMatch(outcome);
    expect(t.merged).toEqual([]);
  });

  it("the do-not-merge label as it is configured now holds the merge", async () => {
    const t = setup({ checks: pass });
    const config = repo(ONE);
    t.deps.github!.getPullRequest = async () => ({ ...PR, labels: ["hold"] });
    t.deps.current = () => ({ repo: { ...config, doNotMergeLabel: "hold" }, settings: settings() });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("passed");
    expect(run.outcome).toBe("Not merged: labelled hold");
    expect(t.merged).toEqual([]);
  });

  it("a stage turned on during the run must pass first: the head is checked again", async () => {
    const t = setup({ checks: pass });
    const config = repo(ONE);
    const later = repo([...ONE, { id: "review", mode: "async" }]);
    t.deps.current = () => ({ repo: later, settings: settings() });
    const run = await executeJob(t.deps, config, settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("requeued");
    expect(t.requeued).toEqual(["5:review turned on"]);
    expect(t.merged).toEqual([]);
    // A stage turned off meanwhile changes nothing: what is on now passed.
    const u = setup({ checks: pass, review: pass });
    u.deps.current = () => ({ repo: config, settings: settings() });
    expect((await executeJob(u.deps, later, settings(), u.job, new AbortController().signal)).status).toBe("merged");
  });

  it("a check cancelled while the gate reads the pull request does not merge, nor is it queued again", async () => {
    for (const moved of [false, true]) {
      const t = setup({ checks: pass }, { currentBaseSha: moved ? "base2" : "base1" });
      const abort = new AbortController();
      t.deps.github!.getPullRequest = async () => {
        abort.abort("cancelled");
        return PR;
      };
      const run = await executeJob(t.deps, repo(ONE), settings(), t.job, abort.signal);
      expect(run.status).toBe("cancelled");
      expect(t.merged).toEqual([]);
      expect(t.requeued).toEqual([]);
      expect(t.last("checks")).toBe("reviewbot/checks=failure:Cancelled by admin");
    }
  });

  it("a shutdown while at the gate still merges a run that passed everything", async () => {
    const t = setup({ checks: pass });
    const abort = new AbortController();
    t.deps.github!.getPullRequest = async () => {
      abort.abort("shutdown");
      return PR;
    };
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, abort.signal);
    expect(run.status).toBe("merged");
  });

  it("a read of the gate that fails once is tried again: the run still merges", async () => {
    const t = setup({ checks: pass });
    t.deps.gateRetryMs = 1;
    let fails = 1;
    t.deps.github!.getBranchSha = async () => {
      if (fails-- > 0) throw new Error("HTTP 502");
      return "base1";
    };
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("merged");
    expect(t.merged).toEqual(["5@head1"]);
  });

  it("a merge that answered with an error: merged if GitHub merged it, checked again if the base moved, else an error", async () => {
    const outcomes: [Partial<typeof PR> & { merged?: boolean }, string, string, string][] = [
      [{ state: "closed", merged: true }, "base1", "merged", ""],
      [{}, "base2", "requeued", "5:main moved"],
      [{}, "base1", "error", ""],
    ];
    for (const [after, base, status, requeued] of outcomes) {
      const t = setup({ checks: pass });
      t.deps.gateRetryMs = 1;
      let merging = false;
      t.deps.github!.getPullRequest = async () => (merging ? { ...PR, ...after } : PR);
      t.deps.github!.getBranchSha = async () => (merging ? base : "base1");
      t.deps.github!.mergePullRequest = async () => {
        merging = true;
        throw new Error("HTTP 502: the merge timed out");
      };
      const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
      expect(run.status).toBe(status);
      expect(t.requeued).toEqual(requeued ? [requeued] : []);
    }
  });
});

describe("a stale test merge (refs/pull/N/head names another commit)", () => {
  const ONE = [{ id: "checks", mode: "async" as const }];
  const PR = { repo: REPO, number: 5, state: "open", draft: false, headSha: "head1", headRepo: REPO, baseRef: "main", labels: [] as string[] };

  it("the pull request's head is this one (the ref lags): checked again shortly, once; then an error, never pending", async () => {
    const t = setup({ checks: pass }, { stale: true });
    const delays: (number | undefined)[] = [];
    t.deps.requeue = (job, why, delayMs) => {
      t.requeued.push(`${job.number}:${why}`);
      delays.push(delayMs);
    };
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("stale");
    expect(t.requeued).toEqual([`5:${REF_LAG_REASON}`]);
    expect(delays[0]).toBeGreaterThan(0);
    expect(t.last("checks")).toMatch(/=pending:GitHub had not updated/);
    // The second time it is not queued again: rerun_pr is the way.
    const again = await executeJob(t.deps, repo(ONE), settings(), { ...t.job, reason: REF_LAG_REASON }, new AbortController().signal);
    expect(again.status).toBe("stale");
    expect(t.requeued).toHaveLength(1);
    expect(t.last("checks")).toMatch(/=error:GitHub did not update/);
  });

  it("the pull request could not be read: checked again shortly, once, like a lagging ref; never called a changed head", async () => {
    const t = setup({ checks: pass }, { stale: true });
    const offered: string[] = [];
    t.deps.offer = (pr) => offered.push(pr.headSha);
    t.deps.github!.getPullRequest = async () => {
      throw new Error("gh: HTTP 502");
    };
    const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
    expect(run.status).toBe("stale");
    expect(t.requeued).toEqual([`5:${REF_LAG_REASON}`]);
    expect(t.last("checks")).toBe("reviewbot/checks=pending:The pull request could not be read; checking again shortly");
    const again = await executeJob(t.deps, repo(ONE), settings(), { ...t.job, reason: REF_LAG_REASON }, new AbortController().signal);
    expect(again.status).toBe("stale");
    expect(t.requeued).toHaveLength(1);
    expect(t.last("checks")).toBe("reviewbot/checks=error:Not checked: the pull request could not be read; rerun_pr checks it again");
    expect(offered).toEqual([]);
  });

  it("the pull request has another head now: that head is offered to the queue, this one is not left pending", async () => {
    for (const head of ["head2", "head0"]) {
      const t = setup({ checks: pass }, { stale: true });
      const offered: string[] = [];
      t.deps.offer = (pr, why) => offered.push(`${pr.number}@${pr.headSha}:${why}`);
      t.deps.github!.getPullRequest = async () => ({ ...PR, headSha: head });
      const run = await executeJob(t.deps, repo(ONE), settings(), t.job, new AbortController().signal);
      expect(run.status).toBe("stale");
      expect(offered).toEqual([`5@${head}:head changed before a check started`]);
      expect(t.requeued).toEqual([]);
      expect(t.last("checks")).toBe("reviewbot/checks=error:Not checked: the pull request's head changed");
    }
  });
});
