import { chownSync, existsSync, lchownSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { paths, repoFolder, type Env } from "../env.js";
import { serialized } from "../util.js";
import { ensureRepoCache } from "./repo-cache.js";
import { run, runOk } from "./run.js";

/** git's answer when a ref the fetch names does not exist on the remote. */
const MISSING_PULL_REF = /couldn't find remote ref refs\/pull\//;

/** Clones, test-merge worktrees and their cleanup. git runs as the bot (root); the trees belong to the runner. */

export function repoDir(env: Env, repo: string): string {
  return repoFolder(paths(env).repos, repo);
}

/** The file system calls chownTree makes (tests pass their own). */
export type ChownFs = { lstatSync: (p: string) => { isDirectory(): boolean }; lchownSync: (p: string, uid: number, gid: number) => void; readdirSync: (p: string) => string[] };

/**
 * Gives a tree of the pull request to the runner. The tree is untrusted: a link in it (to /data, to
 * /, dangling) is given away itself, never what it points to, and never walked into. Only real
 * directories are descended.
 */
export function chownTree(target: string, uid: number, gid: number, fs: ChownFs = { lstatSync, lchownSync, readdirSync: (p) => readdirSync(p) }): void {
  const info = fs.lstatSync(target);
  fs.lchownSync(target, uid, gid);
  if (!info.isDirectory()) return;
  for (const entry of fs.readdirSync(target)) chownTree(path.join(target, entry), uid, gid, fs);
}

/**
 * `git update-index --refresh` of a worktree the runner owns, run by the bot (root). git is told
 * where the repository is (GIT_DIR, the worktree's own folder in the clone, root's) instead of
 * finding it through the tree: a `.git` the pull request's code put in the tree (with its own
 * config: an fsmonitor or diff command, another HEAD) is never read.
 */
export function refreshWorktreeIndex(gitDir: string, tree: string) {
  return run("git", ["-c", "core.fsmonitor=false", "update-index", "-q", "--refresh"], { cwd: tree, env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: tree } });
}

/**
 * git commands on one clone, one after another: parallel runs of the same repository would otherwise
 * race on the clone itself, the fetch's ref locks and `.git/worktrees`.
 */
export const withRepoLock = <T>(dir: string, fn: () => Promise<T>): Promise<T> => serialized(`git:${dir}`, fn);

export type TestMerge = { kind: "merge"; mergeSha: string; baseSha: string } | { kind: "conflict"; baseSha: string } | { kind: "stale" };

/**
 * The test merge, built here on the current tip of the base branch: the pull request's head merged
 * into exactly the commit the base branch points to now, so what is checked is what would land.
 * GitHub's own `refs/pull/N/merge` is not used: GitHub rebuilds it lazily, and after a pull request
 * is moved to another base branch it can stay on the old base for long (ReviewBot then saw "the
 * base moved" on every run). `stale`: the head is no longer the pull request's head.
 *
 * GitHub sometimes creates `refs/pull/N/head` only minutes after a pull request opened. Without it
 * the head commit itself is fetched (it is in this repository: forks never run). The head is then
 * taken as current; the merge gate checks it against the pull request again before merging.
 */
export function buildTestMerge(env: Env, repo: string, baseBranch: string, prNumber: number, sha: string): Promise<TestMerge> {
  const dir = repoDir(env, repo);
  return withRepoLock(dir, () => testMergeIn(dir, repo, baseBranch, prNumber, sha));
}

async function testMergeIn(dir: string, repo: string, baseBranch: string, prNumber: number, sha: string): Promise<TestMerge> {
  if (!existsSync(path.join(dir, ".git"))) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.dirname(dir), { recursive: true });
    await runOk("gh", ["repo", "clone", repo, dir, "--", "--filter=blob:none"]);
  }
  const base = `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`;
  const pull = await run("git", ["fetch", "--force", "origin", `+refs/pull/${prNumber}/head:refs/remotes/pr/${prNumber}`, base], { cwd: dir });
  if (pull.code !== 0) {
    if (!MISSING_PULL_REF.test(pull.stderr)) throw new Error(`git fetch --force origin refs/pull/${prNumber}/head failed (${pull.code}): ${pull.stderr.slice(-1500)}`);
    await runOk("git", ["fetch", "--force", "origin", `+${sha}:refs/remotes/pr/${prNumber}`, base], { cwd: dir });
  }
  const head = (await runOk("git", ["rev-parse", `refs/remotes/pr/${prNumber}`], { cwd: dir })).trim();
  if (head !== sha) return { kind: "stale" };
  const baseSha = (await runOk("git", ["rev-parse", `refs/remotes/origin/${baseBranch}`], { cwd: dir })).trim();
  const merge = await mergeOnBase(dir, baseSha, sha, `ReviewBot test merge of #${prNumber} into ${baseBranch}`);
  // Best effort: without the blobs only a step's git diff may fail, not the run.
  if (merge.kind === "merge") await prefetchDiff(dir, baseSha, merge.mergeSha).catch(() => undefined);
  return { ...merge, baseSha };
}

/**
 * The clone is partial (`--filter=blob:none`): a blob nobody checked out yet is fetched when git
 * first needs it. The runner cannot do that (no GitHub credentials, and the object store is root's:
 * `could not fetch … from promisor remote`), so the bot fetches, while it builds the test merge, the
 * blobs on both sides of every file the merge changes. Then a step's `git diff` against
 * `REVIEWBOT_BASE_SHA` (contents, `--stat`, rename detection) needs nothing from the network.
 * `--stat` reads every changed blob and prints little; git fetches them in one batch.
 */
export async function prefetchDiff(dir: string, baseSha: string, mergeSha: string): Promise<void> {
  await runOk("git", ["-c", "diff.renames=true", "diff", "--stat", "--no-ext-diff", "--no-textconv", baseSha, mergeSha], { cwd: dir });
}

/** A file of a commit: its text, or why there is none (`other`: a link, a folder, a submodule). */
export type CommitFile = { kind: "file"; text: string } | { kind: "missing" } | { kind: "other" } | { kind: "too-large"; size: number };

/**
 * One file of a commit, read from the clone's objects, never from a worktree (which the pull
 * request's code can rewrite while the review runs). Only a regular file counts, never a link; one
 * larger than `limit` bytes is not read at all.
 */
export async function readCommitFile(dir: string, sha: string, file: string, limit: number): Promise<CommitFile> {
  const entry = await runOk("git", ["--literal-pathspecs", "ls-tree", "-z", sha, "--", file], { cwd: dir });
  const match = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(entry);
  if (!match) return { kind: "missing" };
  const [, mode, type, oid] = match;
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) return { kind: "other" };
  const size = Number((await runOk("git", ["cat-file", "-s", oid], { cwd: dir })).trim());
  if (!(size <= limit)) return { kind: "too-large", size };
  return { kind: "file", text: await runOk("git", ["cat-file", "blob", oid], { cwd: dir, keepAll: true }) };
}

/** Next to a worktree: the files its test merge changes against the base (`REVIEWBOT_CHANGED_FILES`). */
export const changedFilesPath = (tree: string) => `${tree}.changed-files`;

/**
 * The paths the test merge changes against its base (its first parent), one per line, relative to
 * the repository root: added, modified and deleted files, and both paths of a rename
 * (`--no-renames`), so a test-selection script also sees what was removed. Only trees are read.
 */
export async function changedFiles(dir: string, mergeSha: string): Promise<string[]> {
  // keepAll: the list of a large change is longer than run's usual 200 KB of output, and a cut list
  // would leave files out of a test-selection script's view without any error.
  const out = await runOk("git", ["diff", "--name-only", "--no-renames", "-z", `${mergeSha}^1`, mergeSha], { cwd: dir, keepAll: true });
  return out.split("\0").filter(Boolean);
}

/**
 * Merges `head` into `base` without a working tree (`git merge-tree`, git 2.38+) and makes the merge
 * commit (parents: base, head). No hook or code of the pull request runs.
 */
export async function mergeOnBase(dir: string, base: string, head: string, message: string): Promise<{ kind: "merge"; mergeSha: string } | { kind: "conflict" }> {
  const merged = await run("git", ["merge-tree", "--write-tree", "--no-messages", base, head], { cwd: dir });
  if (merged.code === 1) return { kind: "conflict" };
  if (merged.code !== 0) throw new Error(`git merge-tree failed (${merged.code}): ${merged.stderr.slice(-500)}`);
  const tree = merged.stdout.split("\n")[0].trim();
  const identity = { GIT_AUTHOR_NAME: "ReviewBot", GIT_AUTHOR_EMAIL: "reviewbot@localhost", GIT_COMMITTER_NAME: "ReviewBot", GIT_COMMITTER_EMAIL: "reviewbot@localhost" };
  const mergeSha = (await runOk("git", ["commit-tree", tree, "-p", base, "-p", head, "-m", message], { cwd: dir, env: { ...process.env, ...identity } })).trim();
  return { kind: "merge", mergeSha };
}

/**
 * A fresh worktree of `mergeSha`, owned by the runner user, with the list of the files it changes
 * next to it (changedFilesPath) and the repository's cache folder ready (src/core/repo-cache.ts).
 */
export async function addWorktree(env: Env, repo: string, name: string, mergeSha: string): Promise<string> {
  const dir = repoDir(env, repo);
  const tree = path.join(paths(env).worktrees, name);
  let gitDir = "";
  await withRepoLock(dir, async () => {
    await removeIn(dir, tree);
    await runOk("git", ["worktree", "prune"], { cwd: dir });
    mkdirSync(paths(env).worktrees, { recursive: true });
    await runOk("git", ["worktree", "add", "--detach", tree, mergeSha], { cwd: dir });
    // Read now, while the tree is still the bot's: later the runner can replace its `.git`.
    gitDir = (await runOk("git", ["rev-parse", "--absolute-git-dir"], { cwd: tree })).trim();
    // Readable by the runner, written by the bot: the step cannot change what the next stage reads.
    const files = await changedFiles(dir, mergeSha);
    writeFileSync(changedFilesPath(tree), files.map((f) => `${f}\n`).join(""), { mode: 0o644 });
  });
  if (env.dropPrivileges) {
    chownTree(tree, env.runnerUid, env.runnerGid);
    // The index (in the clone, root's) recorded the files' owner and ctime, which the chown changed:
    // refreshed now, the runner's `git status` and `git diff` do not read every file again.
    await refreshWorktreeIndex(gitDir, tree);
    for (const d of [paths(env).npmCache, env.runnerHome]) {
      mkdirSync(d, { recursive: true });
      chownSync(d, env.runnerUid, env.runnerGid);
    }
  }
  ensureRepoCache(env, repo);
  return tree;
}

export function removeWorktree(env: Env, repo: string, tree: string): Promise<void> {
  const dir = repoDir(env, repo);
  return withRepoLock(dir, () => removeIn(dir, tree));
}

async function removeIn(dir: string, tree: string): Promise<void> {
  if (existsSync(dir)) await run("git", ["worktree", "remove", "--force", tree], { cwd: dir });
  rmSync(tree, { recursive: true, force: true });
  rmSync(changedFilesPath(tree), { force: true });
}

/** Leftovers of runs interrupted by a restart. */
export function clearWorktrees(env: Env): void {
  rmSync(paths(env).worktrees, { recursive: true, force: true });
  rmSync(paths(env).reviews, { recursive: true, force: true });
}
