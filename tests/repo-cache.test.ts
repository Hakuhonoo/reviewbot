import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureRepoCache, folderSizeMb, pruneRepoCache, removeTrash, repoCacheDir } from "../src/core/repo-cache.js";
import { loadEnv, paths } from "../src/env.js";

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-cache-"));
  const env = { ...loadEnv({}), dataDir: root, workDir: root, dropPrivileges: false };
  const dir = ensureRepoCache(env, "Acme/App");
  // 3 MB of cache.
  mkdirSync(path.join(dir, "slot-0", "next"), { recursive: true });
  writeFileSync(path.join(dir, "slot-0", "next", "chunk"), Buffer.alloc(3 * 1024 * 1024, 1));
  writeFileSync(path.join(dir, ".eslintcache"), "{}");
  return { root, env, dir };
}

describe("the repositories' cache folders", { timeout: 30_000 }, () => {
  it("one per repository on the work volume, named by owner and repository (no two repositories share one)", () => {
    const env = { ...loadEnv({}), workDir: "/work" };
    expect(repoCacheDir(env, "Acme/App")).toBe(path.join("/work", "cache", "repos", "acme", "app"));
    expect(repoCacheDir(env, "a-b/c")).not.toBe(repoCacheDir(env, "a/b-c"));
  });

  it("is measured", async () => {
    const t = setup();
    expect(await folderSizeMb(t.env, t.dir)).toBeGreaterThanOrEqual(3);
    expect(await folderSizeMb(t.env, path.join(t.root, "missing"))).toBe(0);
  });

  it("over the limit, goes as a whole and comes back empty; the next run fills it again", async () => {
    const t = setup();
    const result = await pruneRepoCache(t.env, "acme/app", 1, () => true);
    expect(result.removed).toBe(true);
    expect(result.sizeMb).toBeGreaterThanOrEqual(3);
    expect(readdirSync(t.dir)).toEqual([]);
    // Nothing of it is left aside either.
    expect(readdirSync(paths(t.env).repoCaches)).toEqual(["acme"]);
  });

  it("stays when it is under the limit, when there is no limit, or while another run of the repository is active", async () => {
    const t = setup();
    expect((await pruneRepoCache(t.env, "acme/app", 100, () => true)).removed).toBe(false);
    expect((await pruneRepoCache(t.env, "acme/app", 0, () => true)).removed).toBe(false);
    expect((await pruneRepoCache(t.env, "acme/app", 1, () => false)).removed).toBe(false);
    // A run that started while the folder was measured keeps it.
    let asked = 0;
    expect((await pruneRepoCache(t.env, "acme/app", 1, () => ++asked === 1)).removed).toBe(false);
    expect(asked).toBe(2);
    expect(existsSync(path.join(t.dir, ".eslintcache"))).toBe(true);
  });

  it("deletes the folders a restart left half deleted, and only those", async () => {
    const t = setup();
    const trash = path.join(paths(t.env).repoCaches, ".trash-abc");
    mkdirSync(path.join(trash, "deep"), { recursive: true });
    writeFileSync(path.join(trash, "deep", "file"), "x");
    await removeTrash(t.env);
    expect(readdirSync(paths(t.env).repoCaches)).toEqual(["acme"]);
    expect(existsSync(path.join(t.dir, ".eslintcache"))).toBe(true);
  });
});

describe("a cache with read-only folders (Go's module cache)", { timeout: 30_000 }, () => {
  it("is deleted all the same", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "reviewbot-cache-"));
    const env = { ...loadEnv({}), dataDir: root, workDir: root, dropPrivileges: false };
    const dir = ensureRepoCache(env, "acme/go");
    const locked = path.join(dir, "pkg", "mod", "example.com@v1");
    mkdirSync(locked, { recursive: true });
    writeFileSync(path.join(locked, "go.mod"), Buffer.alloc(2 * 1024 * 1024, 1));
    chmodSync(locked, 0o555);
    chmodSync(path.join(dir, "pkg", "mod"), 0o555);
    const result = await pruneRepoCache(env, "acme/go", 1, () => true);
    expect(result.removed).toBe(true);
    expect(readdirSync(paths(env).repoCaches)).toEqual(["acme"]);
  });
});
