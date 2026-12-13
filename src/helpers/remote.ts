import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { databaseMode, type CommandStage, type RepoConfig } from "../config/schema.js";
import { changedFilesPath } from "../core/git.js";
import { errorMessage, log } from "../util.js";
import { depsKey, packCompression, packDeps, packTree, type Compression, type Packed } from "./bundle.js";
import type { HelperCandidate } from "./placement.js";
import type { HelperPool, JobHandlers, RemoteOutcome } from "./pool.js";
import { assignmentSchema, type Assignment, type ComingStage } from "./protocol.js";
import type { HelperStore, HelperView } from "./store.js";

/**
 * What the executor uses to run a stage on a helper (src/core/executor.ts): which helpers can take
 * one of a repository's stages now, and running it there. Tests give the executor a fake of
 * RemoteRunner; this is the real one, over the helper pool and the helper port.
 */

/** Stages that usually take less than this stay here when `runOn` is `auto`. */
export const AUTO_MIN_MS = 120_000;

export type RemoteCandidate = HelperCandidate & {
  name: string;
  /** Stages it can take now (1 when not said). */
  room?: number;
  /** Its cores (what its container may use), when it said; the stages running there now. */
  cores?: number;
  running?: number;
};

export type RemoteStageInput = {
  runId: string;
  /** Changes when a stage of the run finished: the workspace may have changed, so it is packed again. */
  generation: number;
  job: { repo: string; number: number; sha: string; baseSha: string; mergeSha: string };
  repo: RepoConfig;
  stage: CommandStage;
  tree: string;
  signal: AbortSignal;
  handlers: JobHandlers;
  /** The room reserve() took for this stage when it chose the helper (without one, run() takes it itself). */
  reservation?: Reservation;
  /** A shard (src/core/shards.ts): files written into its workspace there, and its JUnit report. */
  shard?: { files: { path: string; content: string }[]; report: string };
};

/** A stage's room on a helper, from its choice until its job goes out; shown there as on its way. */
export type Reservation = {
  /** What the main computer packs for it now. */
  packing(step: ComingStage["packing"]): void;
  /** Gives the room back (the job took it over, or the stage does not go); later calls do nothing. */
  release(): void;
};

export type RemoteRunner = {
  /** Helpers that can take a stage of this repository now (on, online, ready, this version, not paused, room, external allowed). */
  candidates(repo: RepoConfig, depsKey: string | null): RemoteCandidate[];
  /**
   * Takes room on a helper for a stage the moment the stage chooses it, before its files are packed:
   * stages choosing at the same time never take more than the helper has room for, and the helper
   * shows the stage as on its way from then on.
   */
  reserve(helperId: string, stage: { repo: string; number: number; stage: string }): Reservation;
  /** What a stage of this repository is expected to send, in bytes (the last sizes, or a guess). */
  sizes(repo: string): { bundle: number; deps: number };
  /** The node_modules set of a workspace, for one test merge (`scope`: owner/name#number@mergeSha/generation). */
  depsKey(tree: string, scope: string): string | null;
  run(helperId: string, input: RemoteStageInput): Promise<RemoteOutcome>;
  /** A stage that ran there `runMs` and usually takes `usualMs` here. */
  learn(helperId: string, usualMs: number, runMs: number): void;
  /** The run ended: its packed files go. */
  cleanup(runId: string): void;
  /** The stages packed for a helper now, not yet sent to it. */
  coming?(helperId: string): ComingStage[];
};

/**
 * Whether a stage may run on a helper at all (before asking where it finishes sooner). What a stage
 * writes on a helper stays there (only its log and result come back), so `auto` sends only a stage
 * that no later stage waits for and that runs beside others: one of the last group, not alone in it
 * (a stage alone in its group is what a `sync` stage was, which never went to a helper).
 * `anywhere` is the owner's word that the stage leaves nothing for later ones, but not for a stage
 * alone in its group with groups after it: a step the rest waits for.
 */
export function mayRunRemotely(stage: CommandStage, repo: RepoConfig, usualMs: number | null): boolean {
  if (stage.runOn === "here" || stage.workspace === "own") return false;
  const active = repo.stages.filter((s) => s.enabled);
  const later = active.some((s) => s.group > stage.group);
  const alone = active.filter((s) => s.group === stage.group).length < 2;
  if (later && alone) return false;
  // The run's databases live here (made once, filled by earlier stages): a stage that uses one stays.
  if (repo.databases.some((db) => databaseMode(stage, db.id) === "run")) return false;
  if (stage.runOn === "auto") {
    if (later || alone) return false;
    return usualMs !== null && usualMs >= AUTO_MIN_MS;
  }
  return true;
}

const GUESS = { bundle: 150 * 1024 * 1024, deps: 600 * 1024 * 1024 };

/** The file name ending of a packed file, by its compression. */
const EXT: Record<Compression, string> = { gzip: "gz", zstd: "zst" };

type Shared = { packed: Promise<Packed>; waiting: number; settled: boolean; stop: AbortController; file: string };

/** Starts a shared packing, or joins the one under way. */
let packCount = 0;
function sharedPack(map: Map<string, Shared>, key: string, fileFor: (n: number) => string, pack: (file: string, signal: AbortSignal) => Promise<Packed>): Shared {
  const found = map.get(key);
  if (found) return found;
  const stop = new AbortController();
  // A file of its own: a stopped packing of the same key may still be ending (and deleting) its file.
  const file = fileFor(++packCount);
  const entry: Shared = { packed: pack(file, stop.signal), waiting: 0, settled: false, stop, file };
  map.set(key, entry);
  entry.packed.then(
    () => void (entry.settled = true),
    () => {
      entry.settled = true;
      if (map.get(key) === entry) map.delete(key);
    }
  );
  return entry;
}

/** Waits for a shared packing until this stage is cancelled; the last one to stop waiting stops it. */
async function awaitPack(map: Map<string, Shared>, key: string, entry: Shared, signal: AbortSignal): Promise<Packed> {
  entry.waiting++;
  try {
    const cancelled = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("cancelled"));
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
    cancelled.catch(() => undefined);
    return await Promise.race([entry.packed, cancelled]);
  } finally {
    if (--entry.waiting === 0 && !entry.settled) {
      entry.stop.abort();
      if (map.get(key) === entry) map.delete(key);
      void entry.packed
        .catch(() => undefined)
        .finally(() => {
          try {
            rmSync(entry.file, { force: true });
          } catch (error) {
            log(`could not delete ${entry.file}: ${errorMessage(error)}`);
          }
        });
    }
  }
}

/**
 * Deletes what packing for helpers left behind: run at start, when no run of the process before is
 * alive (a crash or a stop that came before a run's cleanup would leave its files there for good).
 */
export function clearHelperBundles(workDir: string): void {
  try {
    rmSync(path.join(workDir, "helper-bundles"), { recursive: true, force: true });
  } catch (error) {
    log(`could not delete the old helper files: ${errorMessage(error)}`);
  }
}

/** Test merges' tree ids, by commit: a commit's tree never changes. */
const treeIds = new Map<string, string>();

/**
 * The scope of a node_modules set (src/helpers/bundle.ts depsKey): the pull request, the content of
 * its test merge and the stages finished before. By the merge's tree, not its commit: a test merge
 * made again for the same head and base (a rerun) is a new commit with the same tree, so a set the
 * helper keeps is used again, and still only for that same code.
 *
 * `clone`: the bot's own clone of the repository, where the tree is read; never a worktree, whose
 * `.git` (and its config: an fsmonitor command) the pull request's code may have replaced. Null: only
 * what was read before is used.
 */
export function depsScope(clone: string | null, repo: string, number: number, mergeSha: string, generation: number): string {
  let id = treeIds.get(mergeSha);
  if (!id && clone && /^[0-9a-f]{40,64}$/.test(mergeSha)) {
    try {
      const out = execFileSync("git", ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "--quiet", `${mergeSha}^{tree}`], { cwd: clone, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (/^[0-9a-f]{40,64}$/.test(out)) {
        id = `tree:${out}`;
        treeIds.set(mergeSha, id);
        while (treeIds.size > 1000) treeIds.delete(treeIds.keys().next().value!);
      }
    } catch {
      // Not readable here: the commit itself scopes it, as before.
    }
  }
  return `${repo}#${number}@${id ?? mergeSha}/${generation}`;
}

export class HelperRemote implements RemoteRunner {
  /**
   * Packing under way or done, shared by the stages and shards of a run. A packing no stage waits for
   * any more (all of them cancelled) is stopped, its half-written file deleted.
   */
  private readonly packs = new Map<string, Shared>();
  private readonly deps = new Map<string, Shared>();
  private readonly lastSizes = new Map<string, { bundle: number; deps: number }>();
  /** Stages that chose a helper and whose job has not gone out yet (their files are packed), by helper: each takes room there. */
  private readonly onTheWay = new Map<string, Set<{ repo: string; number: number; stage: string; packing: ComingStage["packing"]; since: number }>>();

  constructor(
    private readonly store: HelperStore,
    private readonly pool: HelperPool,
    private readonly opts: { version: string; workDir: string; enabled: () => boolean }
  ) {}

  /** Whether a helper may take a stage of this repository now. */
  private usable(h: HelperView, repo: RepoConfig): boolean {
    return (
      h.connection === "online" &&
      (h.state === "ready" || h.state === "busy") &&
      h.sameVersion &&
      !h.paused &&
      (repo.externalHelpers || !h.external) &&
      this.pool.polling(h.id) &&
      !this.pool.full(h.id) &&
      this.taken(h.id) < h.capacity
    );
  }

  candidates(repo: RepoConfig, key: string | null): RemoteCandidate[] {
    if (!this.opts.enabled()) return [];
    return this.store
      .list(this.opts.version)
      .filter((h) => this.usable(h, repo))
      .map((h) => ({ id: h.id, name: h.name, speed: h.speed, rate: h.rate, depsCached: key === null || this.pool.hasDeps(h.id, key), room: h.capacity - this.taken(h.id), ...(h.info.cpus ? { cores: h.info.cpus } : {}), running: this.taken(h.id) }));
  }

  /** The helper's room in use: its jobs and the stages on their way to it. */
  private taken(helperId: string): number {
    return this.pool.load(helperId) + (this.onTheWay.get(helperId)?.size ?? 0);
  }

  reserve(helperId: string, stage: { repo: string; number: number; stage: string }): Reservation {
    const entry = { ...stage, packing: "workspace" as ComingStage["packing"], since: Date.now() };
    const set = this.onTheWay.get(helperId) ?? new Set();
    this.onTheWay.set(helperId, set.add(entry));
    return {
      packing: (step) => void (entry.packing = step),
      release: () => {
        if (!set.delete(entry)) return;
        if (!set.size && this.onTheWay.get(helperId) === set) this.onTheWay.delete(helperId);
      },
    };
  }

  sizes(repo: string) {
    return this.lastSizes.get(repo.toLowerCase()) ?? GUESS;
  }

  /** Keys worked out, by workspace and scope: the walk is done once, not again at each stage and shard. */
  private readonly keys = new Map<string, string | null>();

  depsKey(tree: string, scope: string): string | null {
    // No helper in touch: nothing goes out, so the workspace is not walked at all.
    if (!this.opts.enabled() || !this.store.list(this.opts.version).some((h) => h.connection === "online")) return null;
    const k = `${tree}\n${scope}`;
    const known = this.keys.get(k);
    if (known !== undefined) return known;
    const key = depsKey(tree, scope);
    this.keys.set(k, key);
    while (this.keys.size > 256) this.keys.delete(this.keys.keys().next().value!);
    return key;
  }

  private dir(runId: string) {
    const dir = path.join(this.opts.workDir, "helper-bundles", runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  coming(helperId: string): ComingStage[] {
    const now = Date.now();
    return [...(this.onTheWay.get(helperId) ?? [])].map((c) => ({ repo: c.repo, number: c.number, stage: c.stage, packing: c.packing, ms: Math.max(0, now - c.since) }));
  }

  async run(helperId: string, input: RemoteStageInput): Promise<RemoteOutcome> {
    // The stages finished so far are part of the scope too: one of them may have changed node_modules.
    let key: string | null;
    try {
      key = this.depsKey(input.tree, depsScope(null, input.job.repo, input.job.number, input.job.mergeSha, input.generation));
    } catch (error) {
      return { state: "error", description: `could not look at the workspace: ${errorMessage(error)}`, lost: true };
    }
    const sizes = { ...this.sizes(input.job.repo) };
    // One compression for the bundle and the node_modules: the job says it before the set is packed.
    const compression = packCompression();
    const packKey = `${input.runId}:${input.generation}`;
    // Shared with the other stages and shards of this run; this stage stops waiting at its cancel.
    const bundle = () => {
      const entry = sharedPack(this.packs, packKey, (n) => path.join(this.dir(input.runId), `tree-${input.generation}-${n}.tar.${EXT[compression]}`), (file, signal) => packTree(input.tree, file, key !== null, input.repo.helperSkip, signal, compression));
      return awaitPack(this.packs, packKey, entry, input.signal);
    };
    const deps = () => {
      const k = `${input.runId}:${key}`;
      const entry = sharedPack(this.deps, k, (n) => path.join(this.dir(input.runId), `deps-${key}-${n}.tar.${EXT[compression]}`), (file, signal) => packDeps(input.tree, file, signal, compression));
      return awaitPack(this.deps, k, entry, input.signal);
    };
    let packed: Packed;
    // On its way to the helper (shown there, its room taken) until its files are packed and the job goes out.
    const reservation = input.reservation ?? this.reserve(helperId, { repo: input.job.repo, number: input.job.number, stage: input.stage.name || input.stage.id });
    try {
      packed = await bundle();
      // A helper without this node_modules set gets it packed before the job goes out: packing a large
      // set while the helper waits for its download took longer than the job may stay silent.
      if (key && !this.pool.hasDeps(helperId, key)) {
        reservation.packing("node_modules");
        await deps();
      }
    } catch (error) {
      if (input.signal.aborted) return { state: "cancelled", description: "Cancelled" };
      return { state: "error", description: `could not pack the workspace: ${errorMessage(error)}`, lost: true };
    } finally {
      // The job takes the room over below, in this same tick (the pool counts it then).
      reservation.release();
    }
    // A helper that went away, got paused, stopped asking for work or got less room while this was
    // packed: it runs here (the same checks as when it was chosen).
    const view = this.store.list(this.opts.version).find((h) => h.id === helperId);
    if (!view || !this.usable(view, input.repo)) return { state: "error", description: "the helper had no room left for it", lost: true };
    sizes.bundle = packed.size;
    this.lastSizes.set(input.job.repo.toLowerCase(), sizes);
    const assignment: Omit<Assignment, "id"> = {
        repo: input.job.repo,
        number: input.job.number,
        sha: input.job.sha,
        baseSha: input.job.baseSha,
        mergeSha: input.job.mergeSha,
        stage: { id: input.stage.id, name: input.stage.name, steps: input.stage.steps },
        env: input.repo.env,
        databases: input.repo.databases.filter((db) => databaseMode(input.stage, db.id) === "own").map((db) => ({ id: db.id, kind: db.kind, env: db.env, ...(db.createDatabases ? { createDatabases: true } : {}) })),
        bundle: { size: packed.size, sha256: packed.sha256, compression: packed.compression },
        deps: key ? { key, compression } : null,
        // A report path written the Windows way works here (src/core/shards.ts reads it so): the helper gets it with "/".
        ...(input.shard ? { files: input.shard.files, report: input.shard.report.replace(/\\/g, "/") } : {}),
    };
    // What a helper would refuse (and with it every job of the same answer) never goes out: it runs here.
    const valid = assignmentSchema.safeParse({ id: "0".repeat(16), ...assignment });
    if (!valid.success) return { state: "error", description: `a helper cannot take this stage: ${valid.error.issues[0]?.path.join(".")}: ${valid.error.issues[0]?.message}`, lost: true };
    return this.pool.submit(
      helperId,
      assignment,
      {
        bundle: async () => packed.file,
        deps: async () => {
          const d = await deps();
          sizes.deps = d.size;
          this.lastSizes.set(input.job.repo.toLowerCase(), sizes);
          return d.file;
        },
        changedFiles: changedFilesPath(input.tree),
      },
      input.handlers,
      input.signal
    );
  }

  learn(helperId: string, usualMs: number, runMs: number): void {
    if (usualMs > 0 && runMs > 0) this.store.learn(helperId, { speed: runMs / usualMs });
  }

  /** A download of `bytes` took `ms`: the helper's rate. */
  measured(helperId: string, bytes: number, ms: number): void {
    if (bytes >= 5 * 1024 * 1024 && ms > 0) this.store.learn(helperId, { rate: bytes / ms });
  }

  cleanup(runId: string): void {
    for (const k of [...this.packs.keys()]) if (k.startsWith(`${runId}:`)) this.packs.delete(k);
    for (const k of [...this.deps.keys()]) if (k.startsWith(`${runId}:`)) this.deps.delete(k);
    try {
      rmSync(path.join(this.opts.workDir, "helper-bundles", runId), { recursive: true, force: true });
    } catch (error) {
      log(`could not delete the helper files of ${runId}: ${errorMessage(error)}`);
    }
  }
}
