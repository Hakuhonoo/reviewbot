import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { RunOptions } from "../src/core/run.js";
import { installProvider, providerModule } from "../src/ai/registry.js";
import { memoryKey, reviewMemory } from "../src/core/review-memory.js";
import { reviewStageSchema, settingsSchema } from "../src/config/schema.js";
import { pathHash } from "../src/core/retry.js";
import type { ReviewProgress } from "../src/core/runs.js";
import { loadEnv } from "../src/env.js";
import { runReviewStage } from "../src/stages/review/review.js";
import type { ReviewFocus, StageContext } from "../src/stages/types.js";
import type { Severity } from "../src/stages/review/verdict.js";

/**
 * The review stage in an incremental retry, on a real git change: first the batches with a file that
 * failed last time, then, only when they pass, the others in the same stage run.
 */

/** A reviewer with tools of its own that reads every batch and finds a bug in the files of `bad`. */
const reviewed: number[][] = [];
let bad: string[] = [];
let severity: Severity = "high";
/** Batches the fake reviewer is in now, the most at once, and which ones it does not fully read. */
let running = 0;
let mostAtOnce = 0;
let unread: number[] = [];
if (!providerModule("test-tools")) {
  installProvider({
    kind: "test-tools",
    label: "Test tools",
    order: 1002,
    description: "A fake reviewer with its own tools.",
    defaultModel: "m",
    address: "none",
    needsKey: false,
    keyHint: "None.",
    maxOutputTokens: false,
    batchMemoryMb: 256,
    tools: async () => ({
      reviewBatch: async ({ ctx, batch }) => {
        reviewed[reviewed.length - 1].push(batch.index);
        running += 1;
        mostAtOnce = Math.max(mostAtOnce, running);
        ctx.log(`batch ${batch.index} start\n`);
        // Later batches finish first.
        await new Promise((resolve) => setTimeout(resolve, 40 - batch.index * 10));
        ctx.log(`batch ${batch.index} end\n`);
        running -= 1;
        if (unread.includes(batch.index)) return { batch, fullyRead: false, review: { verdict: "approve", blockingIssues: 0, summary: "ok", comments: [] } };
        const failing = batch.files.filter((f) => bad.includes(f));
        return {
          batch,
          fullyRead: true,
          review: failing.length
            ? { verdict: "request_changes", blockingIssues: 1, summary: "a bug", comments: [{ path: failing[0], line: 1, severity, body: "A bug" }] }
            : { verdict: "approve", blockingIssues: 0, summary: "ok", comments: [] },
        };
      },
    }),
  });
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * The real git change every test reviews: a.ts, b.ts and c.ts added on top of a base commit, made
 * once for the file. Each git process costs tens of milliseconds, several hundred on a loaded
 * machine, and every review runs eight of them; the tree never changes, so each distinct git
 * command of the review stage runs for real once and its output file is reused after that.
 */
const shared = vi.hoisted(() => ({ root: "", tree: "", baseSha: "", headSha: "" }));
vi.mock("../src/core/run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/run.js")>();
  /** What git wrote to `--output=`, by the rest of its arguments. */
  const outputs = new Map<string, Promise<string>>();
  return {
    ...actual,
    runOk: async (command: string, args: readonly string[], options: RunOptions = {}) => {
      const output = args.find((a) => a.startsWith("--output="));
      if (command !== "git" || !shared.tree || options.cwd !== shared.tree || !output) return actual.runOk(command, args, options);
      const key = args.filter((a) => a !== output).join("\0");
      let text = outputs.get(key);
      if (!text) {
        const file = output.slice("--output=".length);
        text = actual.runOk(command, args, options).then(() => readFileSync(file, "utf8"));
        outputs.set(key, text);
      }
      writeFileSync(output.slice("--output=".length), await text);
      return "";
    },
  };
});

beforeAll(() => {
  // The bot's clone, where the review reads the change (repos/<owner>/<name> under the work dir).
  const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-focus-"));
  const tree = path.join(root, "repos", "acme", "app");
  mkdirSync(tree, { recursive: true });
  shared.root = root;
  git(tree, "init", "-q");
  git(tree, "config", "user.email", "t@example.com");
  git(tree, "config", "user.name", "t");
  git(tree, "config", "core.autocrlf", "false");
  writeFileSync(path.join(tree, "README.md"), "x\n");
  git(tree, "add", ".");
  git(tree, "commit", "-qm", "base");
  shared.baseSha = git(tree, "rev-parse", "HEAD");
  for (const f of ["a.ts", "b.ts", "c.ts"]) writeFileSync(path.join(tree, f), Array.from({ length: 120 }, (_, i) => `export const ${f[0]}${i} = ${i};`).join("\n") + "\n");
  git(tree, "add", ".");
  git(tree, "commit", "-qm", "change");
  shared.headSha = git(tree, "rev-parse", "HEAD");
  shared.tree = tree;
});

/**
 * The change, one batch a file, reviewed by the fake tools provider (or the provider of `kind`),
 * with a data dir of its own.
 */
function change(minSeverity?: Severity, reviewMemoryBudgetMb?: number, kind = "test-tools", maxParallelBatches?: number) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-focus-"));
  const { root, tree, baseSha, headSha } = shared;
  const settings = settingsSchema.parse({ aiProviders: [{ id: "tools", name: "Tools", kind, model: "m" }], aiProviderOrder: ["tools"], minSeverity, reviewMemoryBudgetMb, maxParallelBatches });
  const log: string[] = [];
  /** The review progress the stage reported, in order. */
  const progress: ReviewProgress[] = [];
  const ctx = (focus?: ReviewFocus, signal = new AbortController().signal) =>
    ({
      env: { ...loadEnv({}), dataDir: dir, workDir: root, dropPrivileges: false },
      repo: { repo: "acme/app", baseBranch: "main" },
      settings,
      job: { repo: "acme/app", number: 7, sha: headSha, baseSha, mergeSha: headSha, slot: 0 },
      tree,
      signal,
      log: (text: string) => void log.push(text),
      progress: async () => undefined,
      detail: (d: { review?: ReviewProgress }) => void (d.review && progress.push(structuredClone(d.review))),
      aiKey: () => undefined,
      redact: (t: string) => t,
      focus,
    }) as unknown as StageContext;
  // Small batches: each file is a batch of its own.
  const stage = { ...reviewStageSchema.parse({ id: "review", kind: "ai-review", batchLines: 200 }), group: 1 };
  const review = async (focus?: ReviewFocus, signal?: AbortSignal) => {
    reviewed.push([]);
    return runReviewStage(ctx(focus, signal), stage);
  };
  return { review, log, progress };
}

describe("a review stage in an incremental retry", () => {
  it("the batches with a file that failed first; when they pass, the others in the same run; the verdict covers every batch", async () => {
    const { review, log } = change();
    bad = [];
    const outcome = await review({ files: new Set([pathHash("b.ts")]) });
    // Batch 2 alone first (the others wait for it), then 1 and 3 together.
    expect(reviewed.at(-1)).toEqual([2, 1, 3]);
    const text = log.join("");
    expect(text.indexOf("batch 2 end")).toBeLessThan(text.indexOf("batch 1 start"));
    expect(text.indexOf("batch 2 end")).toBeLessThan(text.indexOf("batch 3 start"));
    expect(text).toContain("the batches that failed last time pass; reviewing the others");
    expect(outcome).toMatchObject({ state: "success", description: "Approved (3 batches)" });
    expect(outcome.batches!.map((r) => r.batch.index)).toEqual([1, 2, 3]);
    expect(outcome.review!.summary).toMatch(/3 files in 3 batches; every line/);
  });

  it("counts against the batches that failed last time while they run, then against all of them", async () => {
    const { review, progress } = change();
    bad = [];
    await review({ files: new Set([pathHash("b.ts")]) });
    const lines = progress[0].lines / 3;
    expect(progress[0]).toMatchObject({ batches: 3, batchesDone: 0, linesRead: 0, retry: { batches: 1, lines } });
    const firstDone = progress.findIndex((p) => p.retry && p.batchesDone === 1);
    expect(progress[firstDone]).toMatchObject({ linesRead: lines });
    // From then on the retry count is gone and the review counts every batch.
    expect(progress.slice(firstDone + 1).every((p) => p.retry === undefined)).toBe(true);
    expect(progress.at(-1)).toMatchObject({ batchesDone: 3, linesRead: 3 * lines });
    expect(progress.every((p) => p.earlier === undefined)).toBe(true);
  });

  it("when a batch that failed last time still fails, the others are not reviewed and the stage fails with its findings", async () => {
    const { review } = change();
    bad = ["b.ts"];
    const outcome = await review({ files: new Set([pathHash("b.ts")]) });
    expect(reviewed.at(-1)).toEqual([2]);
    expect(outcome.state).toBe("failure");
    expect(outcome.batches!.map((r) => r.batch.index)).toEqual([2]);
    expect(outcome.review!.comments).toEqual([{ path: "b.ts", line: 1, severity: "high", body: "A bug" }]);
  });

  it("a batch the reviewer could not fully read stops it too: the review is incomplete, never a success", async () => {
    const { review } = change();
    bad = [];
    unread = [2];
    try {
      const outcome = await review({ files: new Set([pathHash("b.ts")]) });
      expect(reviewed.at(-1)).toEqual([2]);
      expect(outcome.state).toBe("error");
    } finally {
      unread = [];
    }
  });

  it("when the batches that failed now pass but another one fails, the whole review fails with that batch", async () => {
    const { review } = change();
    bad = ["c.ts"];
    const outcome = await review({ files: new Set([pathHash("b.ts")]) });
    expect(reviewed.at(-1)).toEqual([2, 1, 3]);
    expect(outcome.state).toBe("failure");
    expect(outcome.review!.summary).toContain("**Batch 3** (`c.ts`)");
    expect(outcome.review!.summary).not.toContain("Batch 2");
  });

  it("when no file that failed is in the change any more, it reviews everything at once", async () => {
    const { review, log } = change();
    bad = [];
    const outcome = await review({ files: new Set([pathHash("gone.ts")]) });
    expect(reviewed.at(-1)!.sort()).toEqual([1, 2, 3]);
    expect(log.join("")).toContain("none of the batches that failed last time is in this change; the whole review runs");
    expect(outcome).toMatchObject({ state: "success", description: "Approved (3 batches)" });
  });
});

describe("the minimum severity of review findings", () => {
  it("findings below it do not block, whatever the model's verdict, but are kept to be posted", async () => {
    bad = ["b.ts"];
    severity = "low";
    try {
      const outcome = await change().review();
      expect(outcome.state).toBe("success");
      expect(outcome.review).toMatchObject({ verdict: "approve", blockingIssues: 0, comments: [{ path: "b.ts", line: 1, severity: "low", body: "A bug" }] });
      expect(outcome.batches!.every((r) => r.review.verdict === "approve")).toBe(true);
    } finally {
      severity = "high";
    }
  });

  it("findings at or above it fail their batch and are posted, whatever the model's verdict", async () => {
    bad = ["b.ts"];
    severity = "medium";
    try {
      const outcome = await change().review();
      expect(outcome.state).toBe("failure");
      expect(outcome.description).toBe("Changes requested · 1 finding");
      expect(outcome.review!.comments).toEqual([{ path: "b.ts", line: 1, severity: "medium", body: "A bug" }]);
      // Only that batch fails: it is what the next run retries first.
      expect(outcome.batches!.filter((r) => r.review.verdict !== "approve").map((r) => r.batch.index)).toEqual([2]);
    } finally {
      severity = "high";
    }
  });

  it("is a setting: at critical, only critical findings block", async () => {
    bad = ["b.ts"];
    expect((await change("critical").review()).state).toBe("success");
    severity = "critical";
    try {
      expect((await change("critical").review()).state).toBe("failure");
    } finally {
      severity = "high";
    }
  });
});

describe("batches in parallel", () => {
  it("as many at once as the review memory budget holds; the result is in batch order whichever finished first", async () => {
    bad = ["a.ts"];
    // The fake provider declares 256 MB a batch and nothing is measured yet: 512 MB holds two.
    for (const [budget, most] of [[512, 2], [4096, 3], [256, 1]]) {
      mostAtOnce = 0;
      const { review, log } = change(undefined, budget);
      const outcome = await review();
      expect(mostAtOnce).toBe(most);
      expect(outcome.state).toBe("failure");
      expect(outcome.batches!.map((r) => r.batch.index)).toEqual([1, 2, 3]);
      expect(outcome.review!.comments).toEqual([{ path: "a.ts", line: 1, severity: "high", body: "A bug" }]);
      // Each batch's log comes in one piece.
      const lines = log.join("").split("\n").filter((l) => /^batch \d (start|end)$/.test(l));
      for (let i = 0; i < lines.length; i += 2) expect(lines[i + 1]).toBe(lines[i].replace("start", "end"));
    }
  });

  it("a batch that was not fully read still makes the review not_reviewed, whatever the others found", async () => {
    bad = [];
    unread = [2];
    try {
      const outcome = await change(undefined, 4096).review();
      expect(outcome.state).toBe("error");
      expect(outcome.review!.verdict).toBe("not_reviewed");
      expect(outcome.batches!.map((r) => r.fullyRead)).toEqual([true, false, true]);
    } finally {
      unread = [];
    }
  });

  it("a cancel stops the batches that wait for memory", async () => {
    bad = [];
    const controller = new AbortController();
    const { review } = change(undefined, 256);
    // Cancelled while the first batch is being reviewed, the others waiting for memory.
    const watch = setInterval(() => {
      if (reviewed.at(-1)?.length) controller.abort();
    }, 1);
    const outcome = await review(undefined, controller.signal).finally(() => clearInterval(watch));
    expect(outcome).toEqual({ state: "failure", description: "Cancelled" });
    expect(reviewed.at(-1)).toEqual([1]);
  });

  it("once enough batches were measured, a batch counts with what they took, not with the declared estimate", async () => {
    bad = [];
    for (const mb of [900, 1000, 950, 980, 1000]) reviewMemory.record(memoryKey("test-tools", "m"), mb);
    try {
      // The 90th percentile, 1000 MB, plus 10%: 1100 MB a batch.
      for (const [budget, most] of [[2048, 1], [4096, 3]]) {
        mostAtOnce = 0;
        const { review, log } = change(undefined, budget);
        await review();
        expect(mostAtOnce).toBe(most);
        expect(log.join("")).toContain("about 1100 MB per batch (learned from 5 measured batches)");
      }
    } finally {
      reviewMemory.forget();
    }
  });

  it("API batches take no memory budget; only the parallel batch limit bounds them", async () => {
    let running = 0;
    let most = 0;
    if (!providerModule("test-api-parallel")) {
      installProvider({
        kind: "test-api-parallel",
        label: "Test API (parallel)",
        order: 1003,
        description: "A fake HTTP API that counts the requests at once.",
        defaultModel: "m",
        address: { preset: "https://api.test.invalid" },
        needsKey: false,
        keyHint: "None.",
        maxOutputTokens: true,
        complete: async (r) => {
          running += 1;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 20));
          running -= 1;
          const checkpoints = [...r.user.matchAll(/^### CHECKPOINT \d+ (\w+) ###$/gm)].map((m) => m[1]);
          return { text: JSON.stringify({ verdict: "approve", summary: "ok", comments: [], checkpoints }), complete: true, finishReason: "stop" };
        },
      });
    }
    // The smallest budget: a batch that counted against it would run alone.
    const outcome = await change(undefined, 256, "test-api-parallel").review();
    expect(outcome.state).toBe("success");
    expect(most).toBe(3);
    most = 0;
    expect((await change(undefined, 256, "test-api-parallel", 2).review()).state).toBe("success");
    expect(most).toBe(2);
  });

  it("the parallel batch limit bounds tool batches too, whatever the memory budget", async () => {
    bad = [];
    mostAtOnce = 0;
    await change(undefined, 65_536, "test-tools", 2).review();
    expect(mostAtOnce).toBe(2);
  });
});
