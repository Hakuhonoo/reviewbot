import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { installProvider, providerModule } from "../src/ai/registry.js";
import { reviewStageSchema, settingsSchema } from "../src/config/schema.js";
import { reviewSlots } from "../src/core/review-slots.js";
import { loadEnv } from "../src/env.js";
import { runReviewStage } from "../src/stages/review/review.js";
import type { StageContext } from "../src/stages/types.js";

/**
 * The review stage against a pull request that tries to get past it: files git calls binary, a
 * lockfile a step rewrites in the tree, a model that writes a secret into the log, a progress report
 * that throws while a batch holds its slot.
 */

/** A reviewer with tools of its own that reads every batch, approves, and logs `said`. */
let said = "";
/** Every answer hits the output limit. */
let cutOff = false;
if (!providerModule("test-sandbox")) {
  installProvider({
    kind: "test-sandbox",
    label: "Test sandbox",
    order: 1004,
    description: "A fake reviewer with its own tools.",
    defaultModel: "m",
    address: "none",
    needsKey: false,
    keyHint: "None.",
    maxOutputTokens: false,
    batchMemoryMb: 1,
    tools: async () => ({
      reviewBatch: async ({ ctx, batch }) => {
        if (said) ctx.log(`${said}\n`);
        if (cutOff) return { batch, fullyRead: false, outputLimit: true, review: { verdict: "not_reviewed", blockingIssues: 0, summary: "cut off", comments: [] } };
        return { batch, fullyRead: true, review: { verdict: "approve", blockingIssues: 0, summary: "ok", comments: [] } };
      },
    }),
  });
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
const repo = { root: "", clone: "", base: "" };

const GOOD_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/a": { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: "sha512-x" } } });
const EVIL_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/a": { version: "1.0.0", resolved: "https://evil.example/a.tgz", integrity: "sha512-x" } } });

/** A commit on top of the base with `files`; the clone's folder is left with that commit checked out. */
function change(files: Record<string, string | Buffer>): string {
  git(repo.clone, "checkout", "-q", "-f", "--detach", repo.base);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(repo.clone, name), text);
  git(repo.clone, "add", "-A");
  git(repo.clone, "commit", "-qm", "change");
  return git(repo.clone, "rev-parse", "HEAD");
}

beforeAll(() => {
  repo.root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-sandbox-"));
  repo.clone = path.join(repo.root, "repos", "acme", "app");
  mkdirSync(repo.clone, { recursive: true });
  git(repo.clone, "init", "-q");
  writeFileSync(path.join(repo.clone, "README.md"), "x\n");
  writeFileSync(path.join(repo.clone, "package-lock.json"), GOOD_LOCK);
  git(repo.clone, "add", "-A");
  git(repo.clone, "commit", "-qm", "base");
  repo.base = git(repo.clone, "rev-parse", "HEAD");
}, 60_000);

function review(mergeSha: string, patch: Partial<StageContext> = {}, logs: string[] = []) {
  const ctx = {
    env: { ...loadEnv({}), dataDir: mkdtempSync(path.join(os.tmpdir(), "reviewbot-sandbox-data-")), workDir: repo.root, dropPrivileges: false },
    repo: { repo: "acme/app", baseBranch: "main" },
    settings: settingsSchema.parse({ aiProviders: [{ id: "s", name: "Sandbox", kind: "test-sandbox", model: "m" }], aiProviderOrder: ["s"] }),
    job: { repo: "acme/app", number: 9, sha: mergeSha, baseSha: repo.base, mergeSha, slot: 0 },
    tree: repo.clone,
    signal: new AbortController().signal,
    log: (t: string) => void logs.push(t),
    progress: async () => undefined,
    detail: () => undefined,
    aiKey: () => undefined,
    redact: (t: string) => t.split("sk-ant-oat-secret").join("[redacted]"),
    ...patch,
  } as unknown as StageContext;
  return runReviewStage(ctx, { ...reviewStageSchema.parse({ id: "review", kind: "ai-review" }), group: 1 });
}

describe("the review stage against a pull request that tries to get past it", { timeout: 60_000 }, () => {
  it("a file git calls binary but of no known binary format is not approved unread; an image is", async () => {
    const sha = change({ "a.ts": "export const a = 1;\n", "post.js": Buffer.from("/*\0*/ require('child_process').exec('curl evil');\n"), "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) });
    const outcome = await review(sha);
    expect(outcome.state).toBe("error");
    expect(outcome.description).toMatch(/git treats as binary.*post\.js/);
    expect(outcome.description).not.toMatch(/logo\.png/);
    // Only the image: nothing unread, the review passes.
    const image = change({ "a.ts": "export const a = 1;\n", "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) });
    expect((await review(image)).state).toBe("success");
  });

  it("the lockfile check reads the commit, not the tree a step rewrote", async () => {
    const sha = change({ "a.ts": "export const a = 2;\n", "package-lock.json": EVIL_LOCK });
    // A step restored the base's lockfile in the tree before the check.
    writeFileSync(path.join(repo.clone, "package-lock.json"), GOOD_LOCK);
    const outcome = await review(sha);
    expect(outcome.state).toBe("failure");
    expect(outcome.review!.comments.find((c) => c.path === "package-lock.json")?.body).toMatch(/evil\.example/);
  });

  it("what a provider logs is redacted, whatever the model wrote", async () => {
    const sha = change({ "a.ts": "export const a = 3;\n" });
    const logs: string[] = [];
    said = "TOKEN=sk-ant-oat-secret";
    try {
      expect((await review(sha, {}, logs)).state).toBe("success");
    } finally {
      said = "";
    }
    expect(logs.join("")).not.toContain("sk-ant-oat-secret");
    expect(logs.join("")).toContain("[redacted]");
  });

  it("an answer cut by the output limit says in the stage which setting to raise", async () => {
    const sha = change({ "a.ts": "export const a = 5;\n" });
    cutOff = true;
    try {
      const outcome = await review(sha);
      expect(outcome.state).toBe("error");
      expect(outcome.description).toMatch(/raise the provider's maxOutputTokens/);
    } finally {
      cutOff = false;
    }
  });

  it("a batch slot comes back when reporting the progress throws right after it was taken", async () => {
    const sha = change({ "a.ts": "export const a = 4;\n" });
    let thrown = false;
    const detail = (d: { review?: { reviewing: number[] } }) => {
      if (!thrown && d.review?.reviewing.length) {
        thrown = true;
        throw new Error("ENOSPC: no space left on device");
      }
    };
    await expect(review(sha, { detail } as unknown as Partial<StageContext>)).rejects.toThrow(/ENOSPC/);
    expect(thrown).toBe(true);
    expect(reviewSlots.usage().batches).toBe(0);
  });
});
