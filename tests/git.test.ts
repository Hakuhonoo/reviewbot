import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addWorktree, buildTestMerge, changedFiles, changedFilesPath, chownTree, mergeOnBase, refreshWorktreeIndex, removeWorktree, repoDir, withRepoLock } from "../src/core/git.js";
import { repoCacheDir } from "../src/core/repo-cache.js";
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

// Every test starts many git processes: on a busy Windows machine they take more than the default 5 s.
describe("test merge built on the current base", { timeout: 30_000 }, () => {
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

describe("git on one clone", { timeout: 30_000 }, () => {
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

/**
 * The clone is partial (`--filter=blob:none`), like ReviewBot's, and made without a checkout, so
 * the base's blobs are not there either: as for a base branch that moved since the last run.
 */
function partialSetup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-partial-"));
  const work = path.join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q");
  const base = commit(work, null, { "a.txt": "one\ntwo\n", "old.txt": "moved\n".repeat(20), "gone.txt": "bye\n", "same.txt": "kept\n" }, "base");
  git(work, "checkout", "-q", "--detach", base);
  writeFileSync(path.join(work, "a.txt"), "one\nTWO\n");
  git(work, "mv", "old.txt", "new.txt");
  git(work, "rm", "-q", "gone.txt");
  writeFileSync(path.join(work, "feature.txt"), "new\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "pr");
  const head = git(work, "rev-parse", "HEAD");
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(work, "push", "-q", origin, `${base}:refs/heads/main`, `${head}:refs/pull/1/head`);
  const env = { ...loadEnv({}), dataDir: root, workDir: root, dropPrivileges: false };
  const clone = repoDir(env, "acme/app");
  mkdirSync(path.dirname(clone), { recursive: true });
  const url = `file://${origin.replace(/\\/g, "/")}`;
  git(root, "clone", "-q", "--filter=blob:none", "--no-checkout", url, clone);
  /** Like the runner: no way to fetch a missing blob (no credentials there; here, no remote). */
  const offline = () => git(clone, "remote", "set-url", "origin", path.join(root, "no-such-remote"));
  return { root, env, clone, base, head, offline };
}

describe("git in a step: what the runner can do in its worktree", { timeout: 30_000 }, () => {
  it("a partial clone without the blobs cannot diff offline: what the runner would see without the prefetch", () => {
    const t = partialSetup();
    git(t.clone, "fetch", "-q", "origin", "+refs/pull/1/head:refs/remotes/pr/1");
    t.offline();
    expect(() => git(t.clone, "diff", "--stat", t.base, t.head)).toThrow();
  });

  it("after the test merge, diff, --stat, rename detection and merge-base against the base need nothing from the network", async () => {
    const t = partialSetup();
    const merge = await buildTestMerge(t.env, "acme/app", "main", 1, t.head);
    expect(merge.kind).toBe("merge");
    const tree = await addWorktree(t.env, "acme/app", "t1", (merge as { mergeSha: string }).mergeSha);
    t.offline();
    // What a test-selection script runs in its worktree, where HEAD is the test merge.
    expect(git(tree, "merge-base", t.base, "HEAD")).toBe(t.base);
    expect(git(tree, "diff", "--name-only", `${t.base}...HEAD`).split("\n").sort()).toEqual(["a.txt", "feature.txt", "gone.txt", "new.txt"]);
    expect(git(tree, "diff", "--stat", `${t.base}...HEAD`)).toContain("4 files changed");
    expect(git(tree, "diff", "--name-status", "-M", t.base, "HEAD")).toMatch(/^R100\told\.txt\tnew\.txt$/m);
    expect(git(tree, "diff", t.base, "HEAD", "--", "a.txt")).toContain("+TWO");
    // Against the working tree too (`vitest --changed <base>` does that).
    expect(git(tree, "diff", "--name-only", t.base)).toContain("a.txt");
  });

  it("writes the files the test merge changes next to the worktree: both paths of a rename, deletions too; removed with it", async () => {
    const t = partialSetup();
    const merge = (await buildTestMerge(t.env, "acme/app", "main", 1, t.head)) as { mergeSha: string };
    const tree = await addWorktree(t.env, "acme/app", "t1", merge.mergeSha);
    const list = readFileSync(changedFilesPath(tree), "utf8");
    expect(list.endsWith("\n")).toBe(true);
    expect(list.trim().split("\n").sort()).toEqual(["a.txt", "feature.txt", "gone.txt", "new.txt", "old.txt"]);
    // Outside the worktree: the project's own `git status` never sees it.
    expect(path.dirname(changedFilesPath(tree))).toBe(path.dirname(tree));
    await removeWorktree(t.env, "acme/app", tree);
    expect(existsSync(changedFilesPath(tree))).toBe(false);
  });

  it("makes the repository's cache folder, which stays when the worktree goes", async () => {
    const t = partialSetup();
    const merge = (await buildTestMerge(t.env, "acme/app", "main", 1, t.head)) as { mergeSha: string };
    const tree = await addWorktree(t.env, "acme/app", "t1", merge.mergeSha);
    const cache = repoCacheDir(t.env, "Acme/App");
    expect(cache).toBe(path.join(t.root, "cache", "repos", "acme", "app"));
    writeFileSync(path.join(cache, ".eslintcache"), "{}");
    await removeWorktree(t.env, "acme/app", tree);
    expect(existsSync(path.join(cache, ".eslintcache"))).toBe(true);
    rmSync(t.root, { recursive: true, force: true });
  });
});

describe("giving a worktree to the runner", { timeout: 30_000 }, () => {
  /** A fake file system: `kinds` maps a path to what lstat says it is; records every chown. */
  function fakeFs(kinds: Record<string, "dir" | "file" | "link">, children: Record<string, string[]>) {
    const chowned: string[] = [];
    const stated: string[] = [];
    return {
      chowned,
      stated,
      fs: {
        lstatSync: (p: string) => {
          stated.push(p);
          if (!kinds[p]) throw new Error(`ENOENT ${p}`);
          return { isDirectory: () => kinds[p] === "dir" };
        },
        lchownSync: (p: string) => void chowned.push(p),
        readdirSync: (p: string) => children[p] ?? [],
      },
    };
  }

  it("a link in the tree (to /data, to /, dangling) is given away itself, never what it points to, and never walked into", () => {
    const tree = path.join("w", "t1");
    const at = (...parts: string[]) => path.join(tree, ...parts);
    const kinds = { [tree]: "dir", [at("src")]: "dir", [at("src", "a.ts")]: "file", [at("data")]: "link", [at("root")]: "link", [at("dangling")]: "link" } as const;
    const { fs, chowned, stated } = fakeFs(kinds, { [tree]: ["src", "data", "root", "dangling"], [at("src")]: ["a.ts"], [at("data")]: ["ai-keys.json"] });
    chownTree(tree, 1500, 1500, fs);
    expect(chowned.sort()).toEqual([tree, at("data"), at("dangling"), at("root"), at("src"), at("src", "a.ts")].sort());
    // Nothing behind a link was even looked at.
    expect(stated.some((p) => p.includes("ai-keys.json"))).toBe(false);
  });

  it("the index refresh never reads a .git the pull request's code put into the tree", async () => {
    const t = setup();
    const merge = (await buildTestMerge(t.env, "acme/app", "main", 1, t.head)) as { mergeSha: string };
    const tree = await addWorktree(t.env, "acme/app", "t1", merge.mergeSha);
    const gitDir = git(tree, "rev-parse", "--absolute-git-dir");
    // A step replaces the tree's .git with a repository of its own, with a command in its config.
    const marker = path.join(t.env.workDir, "pwned");
    rmSync(path.join(tree, ".git"), { recursive: true, force: true });
    mkdirSync(path.join(tree, ".git", "objects"), { recursive: true });
    mkdirSync(path.join(tree, ".git", "refs"));
    writeFileSync(path.join(tree, ".git", "HEAD"), "ref: refs/heads/evil\n");
    const command = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`.replace(/\\/g, "/");
    writeFileSync(path.join(tree, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${command}\n`);
    const result = await refreshWorktreeIndex(gitDir, tree);
    expect(result.code).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("the list of changed files is complete, however long (no 200 KB output cut)", async () => {
    const t = setup();
    // 3000 paths of ~100 characters (300 KB), all one blob, made without files on disk.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: t.clone, input: "x\n", encoding: "utf8" }).trim();
    const names = Array.from({ length: 3000 }, (_, i) => `${String(i).padStart(5, "0")}-${"x".repeat(94)}.txt`);
    const tree = execFileSync("git", ["mktree"], { cwd: t.clone, input: names.map((n) => `100644 blob ${blob}\t${n}\n`).join(""), encoding: "utf8" }).trim();
    const empty = execFileSync("git", ["mktree"], { cwd: t.clone, input: "", encoding: "utf8" }).trim();
    const base = git(t.clone, "commit-tree", empty, "-m", "base");
    const merge = git(t.clone, "commit-tree", tree, "-p", base, "-m", "big");
    const files = await changedFiles(t.clone, merge);
    expect(files).toHaveLength(3000);
    expect(files[0]).toBe(names[0]);
  });
});
