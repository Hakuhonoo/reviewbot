import { chownSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { paths, type Env } from "../env.js";
import { serialized } from "../util.js";
import { run, runOk } from "./run.js";

/** git's answer when a ref the fetch names does not exist on the remote. */
const MISSING_PULL_REF = /couldn't find remote ref refs\/pull\//;

/** Clones, test-merge worktrees and their cleanup. git runs as the bot (root); the trees belong to the runner. */

export function repoDir(env: Env, repo: string): string {
  const [owner, name] = repo.toLowerCase().split("/");
  return path.join(paths(env).repos, owner, name);
}

function chownRecursive(target: string, uid: number, gid: number) {
  chownSync(target, uid, gid);
  if (!statSync(target).isDirectory()) return;
  for (const entry of readdirSync(target)) chownRecursive(path.join(target, entry), uid, gid);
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
  return { ...(await mergeOnBase(dir, baseSha, sha, `ReviewBot test merge of #${prNumber} into ${baseBranch}`)), baseSha };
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

/** A fresh worktree of `mergeSha`, owned by the runner user. */
export async function addWorktree(env: Env, repo: string, name: string, mergeSha: string): Promise<string> {
  const dir = repoDir(env, repo);
  const tree = path.join(paths(env).worktrees, name);
  await withRepoLock(dir, async () => {
    await removeIn(dir, tree);
    await runOk("git", ["worktree", "prune"], { cwd: dir });
    mkdirSync(paths(env).worktrees, { recursive: true });
    await runOk("git", ["worktree", "add", "--detach", tree, mergeSha], { cwd: dir });
  });
  if (env.dropPrivileges) {
    chownRecursive(tree, env.runnerUid, env.runnerGid);
    for (const d of [paths(env).npmCache, env.runnerHome]) {
      mkdirSync(d, { recursive: true });
      chownSync(d, env.runnerUid, env.runnerGid);
    }
  }
  return tree;
}

export function removeWorktree(env: Env, repo: string, tree: string): Promise<void> {
  const dir = repoDir(env, repo);
  return withRepoLock(dir, () => removeIn(dir, tree));
}

async function removeIn(dir: string, tree: string): Promise<void> {
  if (existsSync(dir)) await run("git", ["worktree", "remove", "--force", tree], { cwd: dir });
  rmSync(tree, { recursive: true, force: true });
}

/** Leftovers of runs interrupted by a restart. */
export function clearWorktrees(env: Env): void {
  rmSync(paths(env).worktrees, { recursive: true, force: true });
  rmSync(paths(env).reviews, { recursive: true, force: true });
}
