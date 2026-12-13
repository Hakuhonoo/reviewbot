import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { paths, repoFolder, type Env } from "../env.js";
import { log, serialized } from "../util.js";
import { run } from "./run.js";

/**
 * A folder per repository that command stages keep things in from one run to the next (build,
 * lint and type-check caches): `REVIEWBOT_CACHE_DIR`. It is on the work volume, so it survives runs,
 * restarts and self-updates, and it belongs to the runner user. Runs of the same repository at the
 * same time share it: writers write atomically or into a folder of their slot (see README, "Git in a step and caches").
 *
 * Its contents are written by pull request code, so the bot never walks or deletes them as root:
 * measuring and deleting run as the runner, and the bot only renames the repository's folder (in a
 * parent only root can write) out of the way.
 */

/** Prefix of a cache folder moved away to be deleted; GitHub owners never start with a dot. */
const TRASH = ".trash-";

export function repoCacheDir(env: Env, repo: string): string {
  return repoFolder(paths(env).repoCaches, repo);
}

/** Makes the repository's cache folder (its parents stay root's) and gives it to the runner. */
export function ensureRepoCache(env: Env, repo: string): string {
  const dir = repoCacheDir(env, repo);
  mkdirSync(dir, { recursive: true });
  // Only the folder itself: the runner owns it and what is in it, not its parents.
  if (env.dropPrivileges && lstatSync(dir).uid !== env.runnerUid) chownSync(dir, env.runnerUid, env.runnerGid);
  return dir;
}

/** Runs a command as the runner (in the container), or as this user (local development). */
const asRunner = (env: Env, command: string, args: readonly string[]) =>
  run(command, args, { env: { PATH: process.env.PATH, LANG: "C.UTF-8" }, cwd: "/", timeoutMs: 10 * 60_000, ...(env.dropPrivileges ? { uid: env.runnerUid, gid: env.runnerGid } : {}) });

/** The size of a folder in MB (`du`, run as the runner), or null when it cannot be measured. */
export async function folderSizeMb(env: Env, dir: string): Promise<number | null> {
  if (!existsSync(dir)) return 0;
  const result = await asRunner(env, "du", ["-sk", dir]);
  // Written by a process of an untrusted user: only its leading number counts.
  const kb = result.stdout.match(/^(\d+)\s/)?.[1];
  return kb === undefined ? null : Math.ceil(Number(kb) / 1024);
}

export type CachePrune = { sizeMb: number | null; removed: boolean };

/**
 * When the repository's cache is larger than `maxMb` (0: no limit), it goes as a whole: the next
 * run starts without a cache and fills it again. `idle` says whether no run of the repository is
 * active; it is asked again right before the folder is renamed away (measuring takes a while, and a
 * run may have started meanwhile). Renamed first, the folder is never seen half deleted.
 */
export function pruneRepoCache(env: Env, repo: string, maxMb: number, idle: () => boolean): Promise<CachePrune> {
  return serialized(`cache:${repo.toLowerCase()}`, async () => {
    if (maxMb <= 0 || !idle()) return { sizeMb: null, removed: false };
    const dir = repoCacheDir(env, repo);
    const sizeMb = await folderSizeMb(env, dir);
    if (sizeMb === null || sizeMb <= maxMb || !idle()) return { sizeMb, removed: false };
    const trash = path.join(paths(env).repoCaches, `${TRASH}${randomBytes(6).toString("hex")}`);
    renameSync(dir, trash);
    ensureRepoCache(env, repo);
    await removeTrash(env);
    // Not deleted while any of it is left (it is tried again at the next cleanup and start).
    return { sizeMb, removed: !existsSync(trash) };
  });
}

/**
 * Deletes the cache folders moved away (also ones a restart interrupted), as the runner. Folders
 * without write permission (Go's module cache makes its folders read-only) get it back first:
 * nobody, not even their owner, can delete what is in them otherwise.
 */
export async function removeTrash(env: Env): Promise<void> {
  const root = paths(env).repoCaches;
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith(TRASH)) continue;
    const dir = path.join(root, entry);
    if (env.dropPrivileges) {
      // The runner empties it; the folder itself is in root's parent, so the bot removes it, once empty.
      await asRunner(env, "chmod", ["-R", "u+rwX", "--", dir]);
      await asRunner(env, "rm", ["-rf", "--", dir]);
    } else {
      // This user's own files (local development): no other user to run as, and no `rm` on Windows.
      try {
        makeWritable(dir);
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Reported below.
      }
    }
    try {
      rmdirSync(dir);
    } catch {
      // Not empty (still written to, or what the runner could not delete) or gone.
    }
    if (existsSync(dir)) log(`could not delete the old cache folder ${dir}: it is tried again at the next cleanup`);
  }
}

/** Gives the owner write permission on every folder under `dir` (links are not followed). */
function makeWritable(dir: string): void {
  if (!lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) makeWritable(path.join(dir, entry.name));
}
