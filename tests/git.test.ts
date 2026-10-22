import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addWorktree, buildTestMerge, mergeOnBase, removeWorktree, repoDir, withRepoLock } from "../src/core/git.js";
import { loadEnv } from "../src/env.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();

/** A commit on top of `parent` (or a first commit) that writes `files`, without touching any checkout. */
function commit(dir: string, parent: string | null, files: Record<string, string>, message: string): string {
  if (parent) git(dir, "checkout", "-q", "--detach", parent);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

/**
 * An "origin" with main and a pull request #1 (refs/pull/1/head, as GitHub has it), and ReviewBot's
 * clone of it where buildTestMerge expects it.
 */
function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-git-"));
  const work = path.join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q");
  const base = commit(work, null, { "a.txt": "one\ntwo\nthree\n" }, "base");
  const head = commit(work, base, { "feature.txt": "new\n" }, "feature");
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  git(work, "push", "-q", origin, `${base}:refs/heads/main`, `${head}:refs/pull/1/head`);
  const env = { ...loadEnv({}), dataDir: root, workDir: root, dropPrivileges: false };
  const clone = repoDir(env, "acme/app");
  mkdirSync(path.dirname(clone), { recursive: true });
  git(root, "clone", "-q", origin, clone);
  return { work, origin, env, clone, base, head };
}

describe("test merge built on the current base", () => {
  it("merges the head into the base without a working tree: parents base and head, both changes in", () => {
    const t = setup();
    const moved = commit(t.work, t.base, { "b.txt": "other\n" }, "main moved");
    return mergeOnBase(t.work, moved, t.head, "test merge").then((result) => {
      expect(result.kind).toBe("merge");
      const sha = (result as { mergeSha: string }).mergeSha;
      expect(git(t.work, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1)).toEqual([moved, t.head]);
      expect(git(t.work, "ls-tree", "--name-only", sha).split("\n").sort()).toEqual(["a.txt", "b.txt", "feature.txt"]);
    });
  });

  it("reports a conflict instead of a merge", async () => {
    const t = setup();
    const theirs = commit(t.work, t.base, { "a.txt": "one\nTWO on main\nthree\n" }, "main edits line 2");
    const ours = commit(t.work, t.base, { "a.txt": "one\ntwo in the PR\nthree\n" }, "pr edits line 2");
    expect(await mergeOnBase(t.work, theirs, ours, "test merge")).toEqual({ kind: "conflict" });
  });

  it("always uses the base branch's tip at that moment, so a moved base never looks stale", async () => {
    const t = setup();
    const first = await buildTestMerge(t.env, "acme/app", "main", 1, t.head);
    expect(first).toMatchObject({ kind: "merge", baseSha: t.base });
    // main moves (another pull request merged): the next build is on the new tip.
    const moved = commit(t.work, t.base, { "b.txt": "other\n" }, "main moved");
    git(t.work, "push", "-q", t.origin, `${moved}:refs/heads/main`);
    const second = await buildTestMerge(t.env, "acme/app", "main", 1, t.head);
    expect(second).toMatchObject({ kind: "merge", baseSha: moved });
    const parents = git(t.clone, "rev-list", "--parents", "-n", "1", (second as { mergeSha: string }).mergeSha).split(" ").slice(1);
    expect(parents).toEqual([moved, t.head]);
  });

  it("without refs/pull/N/head (GitHub creates it late at times) the head commit is fetched itself", async () => {
    const t = setup();
    // Pull request #2: its commit is on a branch of the repository, but GitHub has no pull ref yet.
    const pr2 = commit(t.work, t.base, { "two.txt": "2\n" }, "pr 2");
    git(t.work, "push", "-q", t.origin, `${pr2}:refs/heads/feature-2`);
    // GitHub serves any commit of the repository by its id; a plain bare repository needs this.
    git(t.origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
    const result = await buildTestMerge(t.env, "acme/app", "main", 2, pr2);
    expect(result).toMatchObject({ kind: "merge", baseSha: t.base });
    // A commit the repository does not have still fails, with git's own message.
    await expect(buildTestMerge(t.env, "acme/app", "main", 3, "0".repeat(40))).rejects.toThrow(/fetch/);
  });

  it("a head that is no longer the pull request's head is stale", async () => {
    const t = setup();
    const newer = commit(t.work, t.head, { "feature.txt": "newer\n" }, "newer push");
    git(t.work, "push", "-q", "--force", t.origin, `${newer}:refs/pull/1/head`);
    expect(await buildTestMerge(t.env, "acme/app", "main", 1, t.head)).toEqual({ kind: "stale" });
  });
});

describe("git on one clone", () => {
  it("runs one operation at a time per clone, in order, and a failure does not block the next", async () => {
    const events: string[] = [];
    const slow = (name: string, ms: number, fail = false) => async () => {
      events.push(`${name}+`);
      await new Promise((r) => setTimeout(r, ms));
      events.push(`${name}-`);
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([withRepoLock("/a", slow("a1", 20, true)), withRepoLock("/a", slow("a2", 1)), withRepoLock("/b", slow("b1", 5))]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    // Another clone runs alongside; the same clone waits.
    expect(events.indexOf("b1+")).toBeLessThan(events.indexOf("a1-"));
    expect(events.indexOf("a2+")).toBeGreaterThan(events.indexOf("a1-"));
  });

  it("builds test merges and worktrees of two pull requests at the same time", async () => {
    const { work, origin, env, base } = setup();
    const head2 = commit(work, base, { "other.txt": "two\n" }, "second");
    git(work, "push", "-q", origin, `${head2}:refs/pull/2/head`);
    const head1 = git(origin, "rev-parse", "refs/pull/1/head");
    const [m1, m2] = await Promise.all([buildTestMerge(env, "acme/app", "main", 1, head1), buildTestMerge(env, "acme/app", "main", 2, head2)]);
    expect(m1.kind).toBe("merge");
    expect(m2.kind).toBe("merge");
    const trees = await Promise.all([
      addWorktree(env, "acme/app", "t1", (m1 as { mergeSha: string }).mergeSha),
      addWorktree(env, "acme/app", "t2", (m2 as { mergeSha: string }).mergeSha),
    ]);
    expect(existsSync(path.join(trees[0], "feature.txt"))).toBe(true);
    expect(existsSync(path.join(trees[1], "other.txt"))).toBe(true);
    await Promise.all(trees.map((t) => removeWorktree(env, "acme/app", t)));
    expect(trees.some((t) => existsSync(t))).toBe(false);
  });
});
