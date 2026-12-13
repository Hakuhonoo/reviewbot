import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, createWriteStream, existsSync, fstatSync, openSync, readdirSync, readSync, type Dirent } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { createGzip } from "node:zlib";

/**
 * The files a helper gets for a stage, packed here: the run's workspace as the stages before left it
 * (its build output included), without `.git` (the helper needs no history) and, when the
 * repository has a lockfile, without its node_modules folders: those go apart, and a helper keeps
 * each set by `depsKey` (the pull request, the lockfiles, Node's version and the platform), so the
 * later stages and runs of a pull request do not download them again. Packed with tar and zstd (or
 * gzip, see `packCompression`) at the fastest level: the point is to spare this machine, not to
 * squeeze the bytes.
 */

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb"];

/** The most entries looked at for lockfiles: a workspace past it is not sent to a helper at all. */
export const MAX_WALK = 200_000;
/** The largest lockfile read. */
const MAX_LOCKFILE = 64 * 1024 * 1024;

/**
 * The lockfiles of a workspace, as paths relative to it, sorted; never inside node_modules or .git,
 * never through a link. Throws past MAX_WALK entries (the stage then runs here).
 */
export function lockfilesIn(tree: string, dir = "", seen = { n: 0 }, max = MAX_WALK): string[] {
  const out: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(path.join(tree, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  seen.n += entries.length;
  if (seen.n > max) throw new Error(`the workspace has more than ${max} files outside node_modules`);
  for (const e of entries) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory() && e.name !== "node_modules" && e.name !== ".git") out.push(...lockfilesIn(tree, rel, seen, max));
    else if (e.isFile() && LOCKFILES.includes(e.name)) out.push(rel);
  }
  return out.sort();
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/**
 * A lockfile's bytes, read as pull request code left it: never through a link put there since the
 * walk (O_NOFOLLOW), never waiting on a named pipe (O_NONBLOCK, then refused as not a file), never
 * more than MAX_LOCKFILE.
 */
export function readLockfile(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path.basename(file)} is not a file`);
    if (stat.size > MAX_LOCKFILE) throw new Error(`${path.basename(file)} is larger than ${MAX_LOCKFILE / 1024 / 1024} MB`);
    const out = Buffer.alloc(stat.size);
    let at = 0;
    while (at < out.length) {
      const n = readSync(fd, out, at, out.length - at, at);
      if (n === 0) break;
      at += n;
    }
    return out.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

/**
 * The key of a workspace's node_modules set, or null without a lockfile (then they travel in the
 * bundle). The set comes from a pull request's workspace, after its own code ran (install scripts may
 * generate code into it from other files, a Prisma client from its schema): `scope` (the repository,
 * the pull request and its test merge) is part of the key, so a set is only reused by the stages and
 * runs of that same test merge, never by another commit or pull request.
 */
export function depsKey(tree: string, scope: string, node = process.version, platform = `${process.platform}-${process.arch}`): string | null {
  // Every lockfile of the workspace, nested ones too (a workspace may install several folders), but none
  // inside node_modules or .git: all the node_modules it packs follow from these.
  const found = lockfilesIn(tree);
  // A lockfile without node_modules beside it (yarn PnP, a stage that installs itself): nothing goes apart.
  if (!found.some((f) => existsSync(path.join(tree, path.dirname(f), "node_modules")))) return null;
  const hash = createHash("sha256").update(`${scope.toLowerCase()}\n${node}\n${platform}\n`);
  for (const f of found) hash.update(`${f}\n`).update(readLockfile(path.join(tree, f)));
  return hash.digest("hex");
}

/**
 * How the files travel: zstd when this machine has it (the image does), else gzip. zstd at its fastest
 * level on every core packs a 1.2 GB node_modules in about the time tar takes to read it (~10 s),
 * where gzip on one core took 33 s; the helper unpacks what the job says (`bundle.compression`).
 */
export type Compression = "gzip" | "zstd";

let zstdHere: boolean | undefined;
/** The compression this machine packs with: zstd when its `zstd` runs, checked once. */
export function packCompression(): Compression {
  zstdHere ??= spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0;
  return zstdHere ? "zstd" : "gzip";
}

export type Packed = { file: string; size: number; sha256: string; compression: Compression };

/** Waits for a child process: its exit code, or an error when a signal (the OOM killer) stopped it. */
function exitOf(child: ChildProcess, name: string): Promise<number> {
  const exited = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    // Killed by a signal: what it wrote is cut short, never a good archive.
    child.on("close", (code, signal) => (code === null ? reject(new Error(`${name} was stopped (${signal})`)) : resolve(code)));
  });
  // Awaited by the caller; until then a failure must not be an unhandled rejection.
  exited.catch(() => undefined);
  return exited;
}

function stderrOf(child: ChildProcess): () => string {
  let text = "";
  child.stderr?.on("data", (c: Buffer) => (text = (text + c.toString("utf8")).slice(-2000)));
  return () => text.trim();
}

/**
 * Runs `tar -c` and writes its output compressed to `out` (zstd on every core, or gzip, both at their
 * fastest level: the point is to spare this machine, not to squeeze the bytes); returns the size and
 * SHA-256 of what was written.
 */
export async function packTar(args: readonly string[], cwd: string, out: string, signal?: AbortSignal, compression: Compression = packCompression()): Promise<Packed> {
  const tar = spawn("tar", ["-c", "-f", "-", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], signal });
  const tarErr = stderrOf(tar);
  const tarExit = exitOf(tar, "tar");
  const hash = createHash("sha256");
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  const file = createWriteStream(out, { mode: 0o600 });
  if (compression === "zstd") {
    const zstd = spawn("zstd", ["-1", "-T0", "-q", "-c"], { stdio: ["pipe", "pipe", "pipe"], signal });
    const zstdErr = stderrOf(zstd);
    const zstdExit = exitOf(zstd, "zstd");
    await Promise.all([pipeline(tar.stdout, zstd.stdin), pipeline(zstd.stdout, count, file)]);
    const code = await zstdExit;
    if (code !== 0) throw new Error(`zstd failed (exit ${code}): ${zstdErr()}`);
  } else await pipeline(tar.stdout, createGzip({ level: 1 }), count, file);
  const code = await tarExit;
  // GNU tar exits 1 when a file changed while it was read (another stage writing): the copy is still good.
  if (code !== 0 && code !== 1) throw new Error(`tar failed (exit ${code}): ${tarErr()}`);
  return { file: out, size, sha256: hash.digest("hex"), compression };
}

/**
 * The workspace for a helper: without .git, without node_modules when they go apart, and without the
 * repository's `helperSkip` paths (caches it does not need, e.g. .next/cache). Each counts from the
 * workspace's top (./path), so a folder of the same name deeper down is still sent.
 */
export function packTree(tree: string, out: string, withoutDeps: boolean, skip: readonly string[] = [], signal?: AbortSignal, compression?: Compression): Promise<Packed> {
  const skipped = skip.map((p) => `--exclude=./${p.replace(/\/+$/, "")}`);
  // "./path" matches only from the top: tar compares unanchored patterns after each "/", and no member
  // deeper down ends in "/./path".
  return packTar(["--exclude=./.git", ...skipped, ...(withoutDeps ? ["--exclude=node_modules"] : []), "."], tree, out, signal, compression);
}

/** The node_modules folders of a workspace (each outermost one; nested ones come with it). */
export async function nodeModulesDirs(tree: string): Promise<string[]> {
  // A node_modules that is a link counts too (tar stores the link itself): the bundle leaves every
  // node_modules out, so the set must have each of them.
  // .git is pruned (never walked), and a find that could not read everything is an error: a
  // partial list would make a set missing some of its packages.
  const find = spawn("find", [".", "-path", "./.git", "-prune", "-o", "-name", "node_modules", "(", "-type", "d", "-o", "-type", "l", ")", "-prune", "-print0"], { cwd: tree, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  let stderr = "";
  find.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
  find.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-2000)));
  const code = await new Promise<number | null>((resolve, reject) => {
    find.on("error", reject);
    find.on("close", (c) => resolve(c));
  });
  if (code !== 0) throw new Error(`find failed (exit ${code}): ${stderr.trim()}`);
  // NUL-separated (a name may hold a newline: pull request code names these folders); and only
  // paths inside the workspace, so nothing of another workspace can ever be packed.
  const dirs = text.split("\0").filter(Boolean);
  for (const d of dirs) if (!d.startsWith("./") || d.split("/").includes("..") || /[\n\r]/.test(d)) throw new Error(`refusing to pack ${JSON.stringify(d)}: not a plain folder of the workspace`);
  return dirs.sort();
}

export async function packDeps(tree: string, out: string, signal?: AbortSignal, compression?: Compression): Promise<Packed> {
  const dirs = await nodeModulesDirs(tree);
  if (!dirs.length) throw new Error("the workspace has no node_modules");
  return packTar(dirs, tree, out, signal, compression);
}
