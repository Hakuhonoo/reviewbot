import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { request } from "node:https";
import { availableParallelism, cpus as hostCpus, hostname, totalmem } from "node:os";
import path from "node:path";
import { errorMessage, log, readJson, sleep, writeFileAtomic } from "../util.js";
import { containerCpus, containerLimitMb } from "../core/stage-stats.js";
import { LIMITS_TICK_MS, LimitsWriter } from "../updater/limits.js";
import { ConfigStore } from "../config/store.js";
import { DatabaseServers, loadDatabasePassword } from "../core/databases.js";
import { noReaper, readAsUsers, systemReaper, type ProcessReaper } from "../core/processes.js";
import { paths, type Env } from "../env.js";
import { helperCapacity } from "./store.js";
import { HelperJournal, type HelperActivity } from "./journal.js";
import { HelperWorker } from "./worker.js";
import { updatesSchema } from "../config/schema.js";
import { FILES, parseSettings, parseStatus, readTail, requestFile, settingsFile } from "../updater/protocol.js";
import { HEARTBEAT_MS, HELPER_API, heartbeatResponseSchema, pairResponseSchema, type ComingStage, type Heartbeat, type HelperInfo, type HelperResources, type HelperState } from "./protocol.js";
import { peerCertificate, pinnedTls, sameFingerprint } from "./tls.js";
import { spendCode, spentCodes } from "./mode.js";

/**
 * `reviewbot helper`: a helper's own process, in its container on the helper machine (beside its
 * own updater, in the compose file the admin UI makes for it). It pairs once with the code from the admin UI, then
 * reports every few seconds over the pinned TLS connection (src/helpers/tls.ts). When ReviewBot runs
 * another version, it tells its updater to switch to that version (through the updater's shared
 * volume, as ReviewBot does): a helper always runs exactly its ReviewBot's version.
 */

export type HelperConfig = {
  /** ReviewBot's helper port, e.g. https://192.168.1.10:8481. */
  server: string;
  /** The SHA-256 fingerprint of its certificate (from the Add helper dialog). */
  fingerprint: string;
  /** The one-time pairing code; only needed until the helper is paired. */
  code: string;
  name: string;
  /** A newer code of the same main ReviewBot: used to join again only if the pairing is turned down before `spareUntil` (ms). */
  spareCode?: string;
  spareUntil?: number;
  /** How the install describes the machine, e.g. "Windows 11 · WSL2". */
  system: string;
  version: string;
};

/** What a paired helper keeps in /data/helper.json (0600): the server, its pinned certificate and its token. */
export type HelperIdentity = { server: string; fingerprint: string; certPem: string; id: string; token: string };

/** `timeoutMs`: how long the request may stay silent (default 15 s; a long poll for work needs more). */
export type Post = (identity: Pick<HelperIdentity, "server" | "fingerprint" | "certPem">, route: string, body: unknown, token?: string, timeoutMs?: number) => Promise<{ status: number; body: unknown }>;

/**
 * The most of an answer the helper reads: a work answer holds up to MAX_JOBS_PER_ANSWER jobs, each
 * with up to a whole shard's list of test files (src/helpers/protocol.ts).
 */
export const MAX_ANSWER_BYTES = 128 * 1024 * 1024;

/** A JSON POST to ReviewBot over TLS that accepts only the pinned certificate. */
export const pinnedPost: Post = (identity, route, body, token, timeoutMs = 15_000) =>
  new Promise((resolve, reject) => {
    const url = new URL(route, identity.server);
    const data = JSON.stringify(body);
    const req = request(
      {
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || 443,
        path: url.pathname,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        timeout: timeoutMs,
        ...pinnedTls(identity.certPem, identity.fingerprint),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= MAX_ANSWER_BYTES) chunks.push(c);
        });
        res.on("end", () => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // Not JSON: the status says enough.
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
        // The connection closed after the headers but before the whole answer: never wait for it forever.
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) reject(new Error("the answer was cut short"));
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)));
    req.on("error", reject);
    req.end(data);
  });

export type AgentDeps = {
  config: HelperConfig;
  /** /data/helper.json */
  stateFile: string;
  /** The volume shared with the helper's updater; missing: it cannot update itself. */
  updaterDir: string;
  post?: Post;
  fetchCert?: typeof peerCertificate;
  info?: () => HelperInfo;
  now?: () => number;
};

/**
 * The machine as the container sees it: the cores and memory it may use (its processor quota and
 * memory limit), and what the computer under it has (the most the admin UI may give it).
 */
export function machineInfo(system: string): HelperInfo {
  const hostMemoryMb = Math.round(totalmem() / (1024 * 1024));
  return {
    system,
    arch: process.arch,
    cpus: Math.max(1, Math.round(containerCpus())),
    memoryMb: Math.round(containerLimitMb() ?? hostMemoryMb),
    // os.cpus() can be empty (some containers and platforms): the cores Node may use then.
    hostCpus: Math.max(1, hostCpus().length || availableParallelism()),
    hostMemoryMb,
  };
}

/** ReviewBot refused the code (wrong, used, expired) or the address is limited: trying again soon does not help. */
export class PairingRefused extends Error {}

/** A request to switch versions that did not happen is sent again after this long. */
export const RESEND_MS = 10 * 60_000;
/** 401 answers in a row before the helper forgets its token. */
export const FORGET_AFTER = 3;

/** After a refused pairing the helper waits this long before it tries its code again. */
export const REFUSED_WAIT_MS = 20 * 60_000;

export class HelperAgent {
  identity: HelperIdentity | null = null;
  state: HelperState = "starting";
  /** What the last report brought, for the logs and /healthz. */
  paused = false;
  wanted = "";
  /** Stages the main computer is packing for this helper, from the last report, and when it came. */
  coming: ComingStage[] = [];
  /** Its resources as set in the main ReviewBot's admin UI; null: as installed. */
  resources: HelperResources | null = null;
  /** Whether the main ReviewBot has answered since it started: until then its resources are not known. */
  resourcesKnown = false;
  comingAt = 0;
  /** What went wrong last (pairing, reports), until a report goes through again. */
  lastError = "";
  /** Runs a stage now (set by runHelper). */
  busy: () => boolean = () => false;
  private requested = "";
  private settled = "";
  /** 401 answers in a row. */
  private unknown = 0;
  private requestedAt = 0;
  private readonly post: Post;

  constructor(private readonly d: AgentDeps) {
    this.post = d.post ?? pinnedPost;
    try {
      const stored = readJson<HelperIdentity>(d.stateFile);
      if (stored?.token && stored.certPem && stored.server) this.identity = stored;
      // A pairing code it has not used yet means a new install: it pairs with that, whatever it had
      // (ReviewBot's certificate may have changed, or it was removed while it was offline).
      if (this.identity && d.config.code && !spentCodes(this.spentFile()).has(d.config.code)) {
        log("a new pairing code: this helper pairs again with it");
        this.identity = null;
        rmSync(d.stateFile, { force: true });
      }
    } catch {
      // Not paired yet.
    }
  }

  /** Stopped (leaving helper mode): it reports nothing more and writes no file. */
  stopped = false;
  /** The main ReviewBot refused its code (used, expired, wrong): a new key is needed. */
  refused = false;

  /** The spare code, while it may still pair and was not used. */
  private spare(): string {
    const { spareCode, spareUntil } = this.d.config;
    if (!spareCode || !spareUntil || (this.d.now ?? Date.now)() > spareUntil || spentCodes(this.spentFile()).has(spareCode)) return "";
    return spareCode;
  }

  /** Pairs with the code when not paired yet. Throws with what to do when it cannot. */
  async pair(): Promise<void> {
    if (this.identity || this.stopped) return;
    const { server, fingerprint, name } = this.d.config;
    let code = this.d.config.code;
    // Its code is spent and a spare is still good (a restart after the main ReviewBot turned it down): the spare.
    if (code && spentCodes(this.spentFile()).has(code) && this.spare()) code = this.spare();
    // A code is good for one pairing: once it paired (or was refused) it is never sent again, so a
    // removed helper does not keep spending its address's tries on it.
    if (code && spentCodes(this.spentFile()).has(code)) throw new PairingRefused("this helper's pairing code was used already: install it again with a new code (Helpers → Add helper)");
    if (!server || !fingerprint || !code) throw new Error("Not paired yet: REVIEWBOT_SERVER, REVIEWBOT_FINGERPRINT and REVIEWBOT_PAIR_CODE are needed once (the Add helper dialog of ReviewBot gives them)");
    const url = new URL(server);
    if (url.protocol !== "https:") throw new Error("REVIEWBOT_SERVER must be an https:// address (ReviewBot's helper port)");
    const peer = await (this.d.fetchCert ?? peerCertificate)(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 443));
    if (!sameFingerprint(peer.fingerprint, fingerprint)) throw new Error(`${server} presented another certificate (${peer.fingerprint}) than the one in the pairing instructions: not paired, nothing sent`);
    const target = { server, fingerprint, certPem: peer.pem };
    const res = await this.post(target, `${HELPER_API}/pair`, { code, name, info: this.info() });
    const why = (res.body as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    // Refused: the same code will not work again, and every try counts against this address's limit.
    if (res.status === 403) this.spend(code);
    if (res.status === 403) throw new PairingRefused(`pairing refused: ${why}. Make a new code in ReviewBot (Helpers → Add helper) and install again with it`);
    if (res.status === 429) throw new PairingRefused(`pairing refused for now: ${why}`);
    if (res.status !== 200) throw new Error(`pairing failed: ${why}`);
    const paired = pairResponseSchema.parse(res.body);
    this.spend(code);
    // Stopped meanwhile (helper mode is being left): the pairing is not kept. The main ReviewBot lists
    // this helper now, and it never reports: said, so the owner removes it there.
    if (this.stopped) {
      log(`helper mode was left while pairing with ${server}: it lists this computer as helper ${paired.id}, which will not report; remove it there (Helpers)`);
      return;
    }
    this.identity = { ...target, ...paired };
    writeFileAtomic(this.d.stateFile, `${JSON.stringify(this.identity, null, 2)}\n`, 0o600);
    log(`paired with ${server} as helper ${paired.id}`);
  }

  private info(): HelperInfo {
    return (this.d.info ?? (() => machineInfo(this.d.config.system)))();
  }

  private spentFile() {
    return `${this.d.stateFile}.spent-code`;
  }

  private spend(code: string) {
    spendCode(this.spentFile(), code);
  }

  /** One report. Returns false when ReviewBot no longer knows this helper. */
  async heartbeat(): Promise<boolean> {
    if (this.stopped) return true;
    if (!this.identity) return false;
    const update = this.updaterStep();
    const state = this.state === "updating" ? "updating" : this.busy() ? "busy" : "ready";
    const beat: Heartbeat = { state, version: this.d.config.version, info: this.info(), update };
    const res = await this.post(this.identity, `${HELPER_API}/heartbeat`, beat, this.identity.token);
    if (res.status === 401) {
      // Removed in the admin UI: the token is worthless now. Forgotten (after a few answers in a row, so
      // one odd answer does not cost it), so a new code (a new install) pairs again.
      if (++this.unknown < FORGET_AFTER || this.stopped) return true;
      this.identity = null;
      rmSync(this.d.stateFile, { force: true });
      // The installer was run again with a newer key minutes ago: the next pairing uses its code.
      const spare = this.spare();
      if (spare) {
        log("the main ReviewBot no longer takes this helper's token: joining again with the newer key");
        this.d.config.code = spare;
        return true;
      }
      return false;
    }
    this.unknown = 0;
    if (res.status !== 200) throw new Error(`report refused: ${(res.body as { error?: string } | null)?.error ?? `HTTP ${res.status}`}`);
    const answer = heartbeatResponseSchema.parse(res.body);
    this.paused = answer.paused;
    this.wanted = answer.version;
    this.coming = answer.coming;
    this.comingAt = Date.now();
    this.resources = answer.resources;
    this.resourcesKnown = true;
    if (answer.version && answer.version !== this.d.config.version) {
      this.state = "updating";
      this.switchTo(answer.version);
    } else {
      this.state = "ready";
      this.settle(answer.version);
    }
    return true;
  }

  /** Tells the helper's updater to run `version` now (once per version). */
  private switchTo(version: string) {
    // Asked once per version; asked again after RESEND_MS while it still runs another one (the updater was down, or the update failed).
    if (this.requested === version && Date.now() - this.requestedAt < RESEND_MS) return;
    this.requestedAt = Date.now();
    if (!existsSync(this.d.updaterDir)) {
      log(`ReviewBot runs ${version}, this helper ${this.d.config.version}, and it has no updater volume: update it by hand`);
      this.requested = version;
      return;
    }
    const settings = updatesSchema.parse({ enabled: true, tag: version, intervalMinutes: 1, maxWaitMinutes: 0, window: "" });
    writeFileAtomic(path.join(this.d.updaterDir, FILES.settings), settingsFile(settings), 0o600);
    writeFileAtomic(path.join(this.d.updaterDir, FILES.request), requestFile(Date.now().toString(16), "update"), 0o600);
    this.requested = version;
    log(`ReviewBot runs ${version}: asked the updater to switch this helper to it`);
  }

  /**
   * On ReviewBot's version: the updater stays on that tag but checks only now and then (switching
   * asked it every minute); the next switch comes through switchTo again. Once per version.
   */
  private settle(version: string) {
    if (this.settled === version || !existsSync(this.d.updaterDir)) return;
    this.settled = version;
    // The switch restarts the helper: what it asked is read back from the updater's settings.
    const now = parseSettings(readTail(path.join(this.d.updaterDir, FILES.settings)));
    if (!now || now.tag !== version || now.intervalMinutes >= 60) return;
    const settings = updatesSchema.parse({ enabled: true, tag: version, intervalMinutes: 60, maxWaitMinutes: 0, window: "" });
    writeFileAtomic(path.join(this.d.updaterDir, FILES.settings), settingsFile(settings), 0o600);
  }

  /** What the updater is doing, while this helper waits for another version. */
  private updaterStep(): string {
    if (this.state !== "updating") return "";
    const status = existsSync(this.d.updaterDir) ? parseStatus(readTail(path.join(this.d.updaterDir, FILES.status))) : null;
    if (!status) return "waiting for the updater";
    return (status.step || status.lastError || status.state).slice(0, 300);
  }
}

/** /healthz for the helper's updater: busy while it runs a stage, so an update waits for it. */
function startHealth(port: number, agent: HelperAgent, busy: () => boolean): Server {
  const server = createServer((req, res) => {
    if (req.url !== "/healthz") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, busy: busy(), helper: true, state: agent.state }));
  });
  // A port in use must not crash the helper into a restart loop: it only means its updater cannot see it.
  server.on("error", (error) => log(`the helper's health port ${port} could not open: ${errorMessage(error)}`));
  server.listen(port, "0.0.0.0");
  return server;
}

/** What helper mode shows in the admin UI and in /healthz. */
export type HelperRuntimeStatus = {
  server: string;
  paired: boolean;
  id: string;
  state: HelperState;
  paused: boolean;
  version: string;
  wanted: string;
  error: string;
  /** The main ReviewBot refused the key: trying again does not help. */
  refused: boolean;
  capacity: number;
  running: { repo: string; number: number; stage: string; startedAt: number }[];
  /** Stages the main computer is packing for this helper (they run here once their files are sent). */
  coming: (ComingStage & { startedAt: number })[];
};

export type HelperRuntime = {
  agent: HelperAgent;
  worker: HelperWorker;
  status(): HelperRuntimeStatus;
  /** Its last days: the stages it ran and when it was in touch with the main ReviewBot. */
  activity(): HelperActivity;
  /** Stops reporting and asking for work, and writing files (before helper mode is left). */
  stop(): void;
};

/**
 * A helper at work: pairs, reports, asks for stages and runs them, until the process stops. Used by
 * `reviewbot helper` and by a ReviewBot in helper mode (src/helpers/mode.ts, src/main.ts).
 */
export function startHelperRuntime(env: Env, config: HelperConfig, deps: { databases: DatabaseServers; processes: ProcessReaper; config?: ConfigStore }): HelperRuntime {
  const p = paths(env);
  const agent = new HelperAgent({ config, stateFile: p.helperState, updaterDir: env.updaterDir });
  const journal = new HelperJournal(p.helperJournal);
  // The resources set in the main ReviewBot's admin UI: the container's cores and memory go to the
  // updater (less memory once no stage runs, and no stage is taken until it has it), the database
  // server's memory to this ReviewBot's settings.
  const limits: LimitsWriter = new LimitsWriter(env.updaterDir, { busy: (): boolean => worker.running.size > 0, current: () => ({ memoryMb: containerLimitMb() }) });
  const worker = new HelperWorker({
    env,
    identity: () => (agent.stopped ? null : agent.identity),
    idle: (): boolean => agent.stopped || agent.paused || agent.state === "updating" || !agent.wanted || limits.holding(),
    capacity: () => helperCapacity(machineInfo(""), agent.resources),
    post: pinnedPost,
    databases: deps.databases,
    processes: deps.processes,
    journal,
  });
  agent.busy = () => worker.running.size > 0;
  // The test database memory it had before the main ReviewBot first set one (as installed, or as
  // last changed by hand in its config), kept so a cleared value gives that back.
  const installedDbFile = path.join(env.dataDir, "database-memory-installed.json");
  const installedDb = (): number | null => {
    try {
      const n = (readJson<{ memoryMb?: unknown }>(installedDbFile) ?? {}).memoryMb;
      return typeof n === "number" && Number.isInteger(n) && n >= 256 && n <= 65_536 ? n : null;
    } catch {
      return null;
    }
  };
  const applyResources = () => {
    // Not before the main ReviewBot answered: its resources are not known yet, and "none" would give
    // back the installed limits until its answer sets them again.
    if (!agent.resourcesKnown) return;
    const r = agent.resources;
    // Cleared there (or nothing set): the limits it was installed with come back.
    limits.want(r ? { cpus: r.cpus, memoryMb: r.memoryMb } : null);
    if (!deps.config) return;
    try {
      const now = deps.config.get().settings.databases.postgresql.memoryMb;
      const set = r?.databaseMemoryMb ?? null;
      const kept = installedDb();
      if (set !== null && kept === null) writeFileAtomic(installedDbFile, `${JSON.stringify({ memoryMb: now })}
`, 0o600);
      const db = set ?? kept;
      if (db !== null && db !== now) deps.config.update((c) => void (c.settings.databases.postgresql.memoryMb = db));
      if (set === null && kept !== null) rmSync(installedDbFile, { force: true });
    } catch (error) {
      log(`the test database memory set in the main ReviewBot could not be applied: ${errorMessage(error)}`);
    }
  };
  const resourcesTimer = setInterval(applyResources, LIMITS_TICK_MS);
  resourcesTimer.unref?.();
  const say = (text: string) => {
    if (text !== agent.lastError) log(text);
    agent.lastError = text;
  };
  // Asking for work is a long poll of its own, beside the reports.
  void (async () => {
    while (!agent.stopped) {
      try {
        if (!(await worker.poll())) await sleep(HEARTBEAT_MS);
      } catch (error) {
        say(`asking for work: ${errorMessage(error)}`);
        await sleep(HEARTBEAT_MS);
      }
    }
  })();
  void (async () => {
    while (!agent.stopped) {
      try {
        await agent.pair();
        if (!(await agent.heartbeat())) {
          say("the main ReviewBot does not know this helper any more (removed there): its token is forgotten; join again with a new helper key (Helpers → Add helper)");
          await sleep(60_000);
          continue;
        }
        agent.lastError = "";
        agent.refused = false;
        journal.reported();
      } catch (error) {
        agent.refused = error instanceof PairingRefused;
        say(errorMessage(error));
        await sleep(error instanceof PairingRefused ? REFUSED_WAIT_MS : agent.identity ? HEARTBEAT_MS * 2 : 30_000);
        continue;
      }
      await sleep(HEARTBEAT_MS);
    }
  })();
  return {
    agent,
    worker,
    stop: () => {
      agent.stopped = true;
      journal.stop();
      clearInterval(resourcesTimer);
    },
    activity: () => ({ now: Date.now(), capacity: helperCapacity(machineInfo(""), agent.resources), ...journal.snapshot() }),
    status: () => ({
      server: config.server,
      paired: !!agent.identity,
      id: agent.identity?.id ?? "",
      state: agent.state,
      paused: agent.paused,
      version: config.version,
      wanted: agent.wanted,
      error: agent.lastError,
      refused: agent.refused,
      capacity: helperCapacity(machineInfo(""), agent.resources),
      running: [...worker.running.values()].map((r) => ({ repo: r.repo, number: r.number, stage: r.stage, startedAt: r.startedAt })),
      // Only from a recent report: when reports stop, nothing is known to be on its way.
      coming: Date.now() - agent.comingAt < HEARTBEAT_MS * 3 ? agent.coming.map((c) => ({ ...c, startedAt: agent.comingAt - c.ms })) : [],
    }),
  };
}

/** The container's command: reports, and runs the stages it gets; runs until stopped. */
export async function runHelper(source: NodeJS.ProcessEnv, env: Env): Promise<never> {
  const p = paths(env);
  mkdirSync(env.dataDir, { recursive: true });
  if (env.dropPrivileges) chmodSync(env.dataDir, 0o700);
  // Its own database server (started by its own updater, like ReviewBot's) and process reaper.
  const config = new ConfigStore(p.config);
  const databases = new DatabaseServers(env.updaterDir, config, loadDatabasePassword(p.databasePassword));
  databases.start();
  const users = [{ uid: env.runnerUid, gid: env.runnerGid }];
  const processes = env.dropPrivileges ? systemReaper([env.runnerUid], "/proc", readAsUsers(users)) : noReaper;
  if (env.dropPrivileges) await processes.stopAll().catch(() => []);
  const runtime = startHelperRuntime(
    env,
    {
      server: source.REVIEWBOT_SERVER ?? "",
      fingerprint: source.REVIEWBOT_FINGERPRINT ?? "",
      code: source.REVIEWBOT_PAIR_CODE ?? "",
      name: source.REVIEWBOT_HELPER_NAME || hostname(),
      system: source.REVIEWBOT_HELPER_SYSTEM || "Linux",
      version: env.version,
    },
    { databases, processes, config }
  );
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
  startHealth(env.port, runtime.agent, () => runtime.worker.running.size > 0);
  // The loops run until the process stops.
  return new Promise<never>(() => {});
}
