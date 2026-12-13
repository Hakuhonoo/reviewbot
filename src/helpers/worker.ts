import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { commandStageSchema, settingsSchema, type RepoConfig } from "../config/schema.js";
import { changedFilesPath } from "../core/git.js";
import { readShardReport, reportTimes, writeInside } from "../core/shards.js";
import { ensureRepoCache } from "../core/repo-cache.js";
import { CpuMeter, describeProcs, noReaper, processTag, stepCpu, type ProcessReaper } from "../core/processes.js";
import type { DatabaseOps } from "../core/databases.js";
import type { StepRun } from "../core/runs.js";
import type { Env } from "../env.js";
import { runCommandStage, slotPort } from "../stages/command.js";
import { errorMessage, log, sleep } from "../util.js";
import type { HelperIdentity, Post } from "./agent.js";
import type { Compression } from "./bundle.js";
import { HELPER_API, WORK_WAIT_MS, workResponseSchema, type Assignment, type JobEvents } from "./protocol.js";
import { pinnedTls } from "./tls.js";

/** How often the processor time of a running stage is read (a short-lived process counts once read). */
const CPU_SAMPLE_MS = 2_000;

/**
 * A helper's side of running stages: asks ReviewBot for work, and runs each stage it gets exactly
 * as ReviewBot would (runCommandStage: the runner user, the allowlisted env), in a copy of the run's
 * workspace downloaded from ReviewBot, with databases of its own on its own server. Its log, steps
 * and result go back as events; an answer that says cancel stops it. What the helper could not do
 * (download, unpack, a database) ends as `error`: ReviewBot then runs the stage itself.
 */

/** How often the log and steps of a running stage are sent. */
const EVENT_MS = 1_000;
/** Characters of log per event: at most 6 bytes each in JSON (a control character), so always under the 1 MiB limit. */
const CHUNK = 128 * 1024;
/** node_modules sets kept, the least recently used go first. */
const KEEP_DEPS = 3;

/** `signal`: a cancel stops the download at once. */
export type Get = (identity: HelperIdentity, route: string, signal?: AbortSignal) => Promise<IncomingMessage>;

/** A GET over the pinned TLS connection; resolves with the response when it is 200. */
export const pinnedGet: Get = (identity, route, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("cancelled"));
    const url = new URL(route, identity.server);
    const req = request(
      {
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || 443,
        path: url.pathname,
        method: "GET",
        headers: { authorization: `Bearer ${identity.token}` },
        timeout: 60_000,
        ...pinnedTls(identity.certPem, identity.fingerprint),
      },
      (res) => {
        if (res.statusCode === 200) return resolve(res);
        res.resume();
        reject(new Error(`${route}: HTTP ${res.statusCode}`));
      }
    );
    req.on("timeout", () => req.destroy(new Error(`${route}: no data for 60 s`)));
    req.on("error", reject);
    signal?.addEventListener("abort", () => req.destroy(new Error("cancelled")), { once: true });
    req.end();
  });

export type WorkerDeps = {
  env: Env;
  identity: () => HelperIdentity | null;
  /** The helper takes nothing new (paused, another version, starting). */
  idle: () => boolean;
  capacity: () => number;
  post: Post;
  get?: Get;
  databases: DatabaseOps | null;
  processes?: ProcessReaper;
  /** For tests: what runs a stage (runCommandStage). */
  runStage?: typeof runCommandStage;
};

/** Unpacks a tar compressed as the job says from `source` into `dir`, checking its SHA-256 on the way when given. */
export async function untar(source: NodeJS.ReadableStream, dir: string, compression: Compression, sha256?: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  // GNU tar runs zstd itself (the image has it); from a pipe it cannot tell the compression.
  const tar = spawn("tar", ["-x", compression === "zstd" ? "--zstd" : "-z", "-f", "-", "-C", dir], { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  tar.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-2000)));
  const exited = new Promise<number>((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", (code, signal) => (code === null ? reject(new Error(`tar was stopped (${signal})`)) : resolve(code)));
  });
  // Awaited below; until then a failure must not be an unhandled rejection.
  exited.catch(() => undefined);
  const hash = createHash("sha256");
  const check = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(source, check, tar.stdin);
  } catch (error) {
    // tar ending early breaks the pipe: what tar said is the reason.
    const code = await exited.catch(() => null);
    throw new Error(`unpacking failed${code !== null ? ` (tar exit ${code})` : ""}: ${stderr.trim() || errorMessage(error)}`);
  }
  const code = await exited;
  if (code !== 0) throw new Error(`unpacking failed (tar exit ${code}): ${stderr.trim()}`);
  if (sha256 && hash.digest("hex") !== sha256) throw new Error("the downloaded workspace does not match its checksum");
}

function exec(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-2000)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (exit ${code}): ${stderr.trim()}`))));
  });
}

export class HelperWorker {
  /** Running jobs: their stop switch, the slot (ports) they use, and what they are (for the admin UI). */
  readonly running = new Map<string, { stop: AbortController; slot: number; deps: string | null; repo: string; number: number; stage: string; startedAt: number }>();
  private readonly get: Get;
  private readonly procs: ProcessReaper;
  private readonly root: string;
  private readonly depsRoot: string;
  private readonly treesRoot: string;
  /**
   * Workspaces downloaded once and shared, by their SHA-256: the shards of one stage (and the stages
   * of one run that go out together) get the same workspace, so it crosses the network once and each
   * job copies it. Kept while a running job uses it.
   */
  private readonly trees = new Map<string, { ready: Promise<string>; users: number; stop: AbortController }>();
  private treeCount = 0;

  constructor(private readonly d: WorkerDeps) {
    this.get = d.get ?? pinnedGet;
    this.procs = d.processes ?? noReaper;
    this.root = path.join(d.env.workDir, "helper-jobs");
    this.depsRoot = path.join(d.env.workDir, "helper-deps");
    this.treesRoot = path.join(d.env.workDir, "helper-workspaces");
    // A restart left these behind: no job of before runs any more.
    rmSync(this.root, { recursive: true, force: true });
    rmSync(this.treesRoot, { recursive: true, force: true });
    mkdirSync(this.depsRoot, { recursive: true });
    // Half-unpacked sets of a download that broke off.
    for (const name of readdirSync(this.depsRoot)) if (name.includes(".part-")) rmSync(path.join(this.depsRoot, name), { recursive: true, force: true });
  }

  /** The node_modules sets it has (complete ones only). */
  cached(): string[] {
    try {
      return readdirSync(this.depsRoot).filter((name) => /^[a-f0-9]{64}$/.test(name));
    } catch {
      return [];
    }
  }

  /** One ask for work; runs what comes in the background. Returns false when not paired. */
  async poll(): Promise<boolean> {
    const identity = this.d.identity();
    if (!identity) return false;
    const free = this.d.idle() ? 0 : Math.max(0, this.d.capacity() - this.running.size);
    // ReviewBot holds the request up to WORK_WAIT_MS: the request may stay silent that long, and some.
    const res = await this.d.post(identity, `${HELPER_API}/work`, { free, cached: this.cached() }, identity.token, WORK_WAIT_MS + 15_000);
    if (res.status === 401) return false;
    if (res.status !== 200) throw new Error(`work refused: ${(res.body as { error?: string } | null)?.error ?? `HTTP ${res.status}`}`);
    const answer = workResponseSchema.parse(res.body);
    for (const id of answer.cancel) this.running.get(id)?.stop.abort("cancelled");
    for (const job of answer.jobs) {
      this.runJob(identity, job).catch((error) => {
        // Whatever escaped the job's own handling: logged, and its slot is free again.
        log(`job ${job.id}: ${errorMessage(error)}`);
        this.running.delete(job.id);
      });
    }
    return true;
  }

  private freeSlot(): number {
    const used = new Set([...this.running.values()].map((r) => r.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    return slot;
  }

  async runJob(identity: HelperIdentity, a: Assignment): Promise<void> {
    const stop = new AbortController();
    const slot = this.freeSlot();
    this.running.set(a.id, { stop, slot, deps: a.deps?.key ?? null, repo: a.repo, number: a.number, stage: a.stage.name ?? a.stage.id, startedAt: Date.now() });
    const dir = path.join(this.root, a.id);
    const tree = path.join(dir, "tree");
    let logBuffer = "";
    let progress: string | undefined;
    let steps: StepRun[] | undefined;
    const say = (text: string) => (logBuffer += text);
    // One send at a time, in order; what a failed send carried goes back to be sent again.
    let sending: Promise<void> = Promise.resolve();
    const sendOnce = async (result?: JobEvents["result"]) => {
      // Well under the server's 1 MiB body limit even when every character takes several bytes in JSON.
      const log = logBuffer.slice(0, CHUNK);
      const sentProgress = progress;
      const sentSteps = steps;
      const body: JobEvents = { log, ...(sentProgress ? { progress: sentProgress } : {}), ...(sentSteps ? { steps: sentSteps } : {}), ...(result ? { result } : {}) };
      logBuffer = logBuffer.slice(log.length);
      progress = undefined;
      steps = undefined;
      try {
        const res = await this.d.post(identity, `${HELPER_API}/jobs/${a.id}/events`, body, identity.token);
        // 410: the job ended on ReviewBot's side (lost, cancelled): stop. Anything else but 200 was not taken.
        if (res.status !== 200 && res.status !== 410) throw new Error(`events refused: HTTP ${res.status}`);
        if (res.status === 410 || (res.body as { cancel?: boolean } | null)?.cancel) stop.abort("cancelled");
      } catch (error) {
        logBuffer = log + logBuffer;
        progress ??= sentProgress;
        steps ??= sentSteps;
        throw error;
      }
    };
    const flush = (result?: JobEvents["result"]) => {
      // A long log goes first in pieces: the result comes with its end (the part that says why).
      const next = sending.then(async () => {
        if (result) while (logBuffer.length > CHUNK) await sendOnce();
        await sendOnce(result);
      });
      sending = next.catch(() => undefined);
      return next;
    };
    const pump = setInterval(() => void flush().catch(() => undefined), EVENT_MS);
    const made: { kind: "postgresql"; name: string }[] = [];
    const tag = processTag(slot, a.id, a.stage.id);
    const databaseEnv: Record<string, string> = {};
    let result: NonNullable<JobEvents["result"]>;
    try {
      // 1. The workspace, its node_modules set, the list of changed files.
      progress = "Downloading the workspace";
      say(`[${new Date().toISOString()}] helper: downloading the workspace (${Math.round(a.bundle.size / 1e6)} MB)\n`);
      await this.workspace(identity, a, tree, stop.signal, say);
      if (a.deps) {
        const set = path.join(this.depsRoot, a.deps.key);
        if (!existsSync(set)) {
          progress = "Downloading node_modules";
          say(`[${new Date().toISOString()}] helper: no node_modules for this lockfile yet: downloading them once\n`);
          const temp = `${set}.part-${a.id}`;
          rmSync(temp, { recursive: true, force: true });
          try {
            await untar(await this.get(identity, `${HELPER_API}/jobs/${a.id}/deps`, stop.signal), temp, a.deps.compression);
            if (!existsSync(set)) renameSync(temp, set);
          } finally {
            rmSync(temp, { recursive: true, force: true });
          }
          this.trimDeps(a.deps.key);
        }
        utimesSync(set, new Date(), new Date());
        // A real copy (a reflink where the file system has them): pull request code gets its own files
        // and can never change the cached set the next stages, of any pull request, start from.
        await exec("cp", ["-a", "--reflink=auto", `${set}/.`, `${tree}/`]);
      }
      if (stop.signal.aborted) throw new Error("cancelled");
      const changed = await this.get(identity, `${HELPER_API}/jobs/${a.id}/changed-files`, stop.signal);
      const chunks: Buffer[] = [];
      for await (const c of changed) chunks.push(c as Buffer);
      writeFileSync(changedFilesPath(tree), Buffer.concat(chunks), { mode: 0o644 });
      // A shard: its list of test files (written as ReviewBot writes it, never through a link of the bundle).
      for (const f of a.files ?? []) writeInside(tree, f.path, f.content);
      if (this.d.env.dropPrivileges) await exec("chown", ["-R", `${this.d.env.runnerUid}:${this.d.env.runnerGid}`, dir]);

      // A cancel during the downloads: nothing more is prepared.
      if (stop.signal.aborted) throw new Error("cancelled");
      // 2. Its own databases.
      for (const db of a.databases) {
        if (!this.d.databases) throw new Error("this helper has no database server");
        const name = `rb_h${a.id}_${db.id.replace(/-/g, "_")}`.slice(0, 63);
        made.push({ kind: db.kind, name });
        say(`[${new Date().toISOString()}] helper: database ${db.id}: making ${name}\n`);
        await this.d.databases.create(db.kind, name, stop.signal, (text) => (progress = text), { createDatabases: db.createDatabases });
        for (const variable of db.env) databaseEnv[variable] = this.d.databases.url(db.kind, name);
      }
      // A slot's ports belong to this job alone.
      // The repository's cache folder (REVIEWBOT_CACHE_DIR), kept on the helper as here, the runner's own.
      ensureRepoCache(this.d.env, a.repo);
      const holders = await this.procs.freePorts(Array.from({ length: 10 }, (_, i) => slotPort(slot, i)));
      if (holders.length) say(`helper: stopped what still listened on slot ${slot}'s ports: ${describeProcs(holders)}\n`);
    } catch (error) {
      result = { state: "error", description: `the helper could not prepare it: ${errorMessage(error)}`.slice(0, 500) };
      say(`\n[${new Date().toISOString()}] helper: ${result.description}\n`);
      await this.finish(identity, a, flush, pump, result, made, tag, dir);
      return;
    }

    // 3. The stage, as ReviewBot runs it; each step's processor time goes back with its steps.
    const started = Date.now();
    const meter = new CpuMeter();
    const readCpu = () => {
      if (this.procs.cpuByTag) meter.add(this.procs.cpuByTag(tag));
      return meter.total(tag);
    };
    const track = stepCpu(readCpu);
    const cpuTimer = setInterval(() => {
      try {
        readCpu();
      } catch {
        // A measurement only.
      }
    }, CPU_SAMPLE_MS);
    cpuTimer.unref?.();
    try {
      const parsed = commandStageSchema.parse({ id: a.stage.id, name: a.stage.name, kind: "command", steps: a.stage.steps });
      const { group: _group, mode: _mode, ...rest } = parsed;
      const stage = { ...rest, group: 1 };
      const outcome = await (this.d.runStage ?? runCommandStage)(
        {
          env: this.d.env,
          repo: { repo: a.repo, env: a.env } as unknown as RepoConfig,
          settings: settingsSchema.parse({}),
          stage,
          job: { repo: a.repo, number: a.number, sha: a.sha, baseSha: a.baseSha, mergeSha: a.mergeSha, slot },
          tree,
          createWorkspace: async () => {
            throw new Error("a stage with its own workspace does not run on a helper");
          },
          signal: stop.signal,
          log: say,
          progress: async (text) => {
            progress = text;
          },
          detail: (detail) => {
            if (detail.steps) steps = track(structuredClone(detail.steps));
          },
          aiKey: () => undefined,
          redact: (text) => text,
          databaseEnv,
          processTag: tag,
        },
        stage
      );
      result = stop.signal.aborted
        ? { state: "failure", description: "Cancelled" }
        : { state: outcome.state, description: outcome.description.slice(0, 500), runMs: Date.now() - started };
      // A shard that passed: the time of each file in its report goes back with the result (ReviewBot
      // checks there that every one of its files ran). A report that cannot be read sends none.
      if (a.report && result.state === "success") {
        await this.procs.stopTagged(tag).catch(() => []);
        try {
          // By the shard's own listed files (bounded like the list), not by the report's names.
          const listed = (a.files ?? []).flatMap((f) => f.content.split("\n")).map((l) => l.trim()).filter(Boolean);
          const times = reportTimes(listed, readShardReport(tree, a.report));
          result.files = Object.fromEntries([...times].filter((e): e is [string, number] => e[1] !== null));
        } catch (error) {
          say(`
[${new Date().toISOString()}] helper: ${errorMessage(error)}
`);
        }
      }
    } catch (error) {
      result = { state: "error", description: `the helper could not run it: ${errorMessage(error)}`.slice(0, 500) };
    }
    clearInterval(cpuTimer);
    await this.finish(identity, a, flush, pump, result, made, tag, dir);
  }

  private async finish(identity: HelperIdentity, a: Assignment, flush: (r?: JobEvents["result"]) => Promise<void>, pump: NodeJS.Timeout, result: NonNullable<JobEvents["result"]>, made: { kind: "postgresql"; name: string }[], tag: string, dir: string) {
    clearInterval(pump);
    try {
      await this.cleanUp(a, flush, result, made, tag, dir);
    } finally {
      // Whatever went wrong above, the job no longer holds its slot, nor the shared workspace.
      this.running.delete(a.id);
      this.dropTree(a.id, a.bundle.sha256);
    }
  }

  /** The shared workspace entry each job joined, by job id (a job holds at most one). */
  private readonly holding = new Map<string, { ready: Promise<string>; users: number; stop: AbortController }>();

  /**
   * The job's workspace: the first job with this workspace downloads it (into helper-workspaces),
   * the jobs that come while it is kept copy it from there. A download a job no longer waits for
   * goes on for the others; with none waiting it stops.
   */
  private async workspace(identity: HelperIdentity, a: Assignment, tree: string, signal: AbortSignal, say: (text: string) => void): Promise<void> {
    const sha = a.bundle.sha256;
    if (!/^[a-f0-9]{64}$/.test(sha)) {
      await untar(await this.get(identity, `${HELPER_API}/jobs/${a.id}/bundle`, signal), tree, a.bundle.compression, sha);
      return;
    }
    let entry = this.trees.get(sha);
    if (entry) say(`[${new Date().toISOString()}] helper: the workspace is here already (another job of this run brought it): copying it\n`);
    else {
      const stop = new AbortController();
      // A folder of its own: an earlier entry of this workspace may still be deleting (or ending its download into) its own.
      const dir = path.join(this.treesRoot, `${sha}-${++this.treeCount}`);
      const ready = (async () => {
        await untar(await this.get(identity, `${HELPER_API}/jobs/${a.id}/bundle`, stop.signal), dir, a.bundle.compression, sha);
        return dir;
      })();
      entry = { ready, users: 0, stop };
      this.trees.set(sha, entry);
      // A failed download is not kept: the next job tries again.
      ready.catch(() => {
        if (this.trees.get(sha) === entry) this.trees.delete(sha);
        rmSync(dir, { recursive: true, force: true });
      });
    }
    entry.users++;
    this.holding.set(a.id, entry);
    const cancelled = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("cancelled"));
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
    cancelled.catch(() => undefined);
    const from = await Promise.race([entry.ready, cancelled]);
    mkdirSync(tree, { recursive: true });
    // A real copy: pull request code gets its own files and never changes the shared one.
    await exec("cp", ["-a", "--reflink=auto", `${from}/.`, `${tree}/`]);
  }

  /** The job no longer needs its workspace: the last job of it deletes it (and stops its download). */
  private dropTree(jobId: string, sha: string) {
    // The entry this job joined, never a newer one of the same workspace.
    const entry = this.holding.get(jobId);
    if (!entry) return;
    this.holding.delete(jobId);
    if (--entry.users > 0) return;
    if (this.trees.get(sha) === entry) this.trees.delete(sha);
    entry.stop.abort();
    entry.ready.then(
      (dir) => rmSync(dir, { recursive: true, force: true }),
      () => undefined
    );
  }

  private async cleanUp(a: Assignment, flush: (r?: JobEvents["result"]) => Promise<void>, result: NonNullable<JobEvents["result"]>, made: { kind: "postgresql"; name: string }[], tag: string, dir: string) {
    // Nothing the stage started outlives it, then its databases and files go.
    try {
      const stopped = await this.procs.stopTagged(tag);
      if (stopped.length) log(`job ${a.id}: stopped ${stopped.length} process${stopped.length > 1 ? "es" : ""} left running`);
    } catch (error) {
      log(`job ${a.id}: could not stop what it left running: ${errorMessage(error)}`);
    }
    for (const db of made.reverse()) await this.d.databases?.drop(db.kind, db.name).catch(() => undefined);
    // The result is the one thing that must arrive: a few tries, then ReviewBot counts the job as lost.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await flush(result);
        break;
      } catch (error) {
        log(`job ${a.id}: could not send its result (${errorMessage(error)}); trying again`);
        await sleep(3_000);
      }
    }
    // The list of changed files lies in the job folder too, next to the tree.
    rmSync(dir, { recursive: true, force: true });
  }

  /** Keeps the KEEP_DEPS node_modules sets used last. */
  private trimDeps(keep: string) {
    try {
      // Never a set a running job copies from.
      const inUse = new Set([keep, ...[...this.running.values()].map((r) => r.deps).filter((k): k is string => !!k)]);
      const sets = this.cached()
        .filter((k) => !inUse.has(k))
        .map((k) => ({ k, at: statSync(path.join(this.depsRoot, k)).mtimeMs }))
        .sort((x, y) => x.at - y.at);
      for (const { k } of sets.slice(0, Math.max(0, sets.length - (KEEP_DEPS - 1)))) rmSync(path.join(this.depsRoot, k), { recursive: true, force: true });
    } catch (error) {
      log(`could not trim the node_modules sets: ${errorMessage(error)}`);
    }
  }
}
