import { chmodSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { Admin } from "./admin.js";
import { ConfigStore } from "./config/store.js";
import { Bot } from "./core/bot.js";
import { reviewMemory } from "./core/review-memory.js";
import { containerLimitMb, stageStats } from "./core/stage-stats.js";
import { stageSlots } from "./core/stage-slots.js";
import { reviewSlots } from "./core/review-slots.js";
import { LIMITS_TICK_MS, LimitsWriter } from "./updater/limits.js";
import { shardStats } from "./core/shard-stats.js";
import { clearWorktrees } from "./core/git.js";
import { removeTrash } from "./core/repo-cache.js";
import { RunStore } from "./core/runs.js";
import { loadEnv, paths, redactSecrets, secretValues } from "./env.js";
import { log } from "./util.js";
import { LoginLimiter, PasswordStore, Sessions } from "./web/auth.js";
import { startWebServer } from "./web/server.js";
import { TokenStore } from "./web/tokens.js";
import { KeyStore } from "./ai/keys.js";
import { Updater } from "./updater/channel.js";
import { DatabaseServers, loadDatabasePassword } from "./core/databases.js";
import { describeProcs, readAsUsers, systemReaper } from "./core/processes.js";
import { HelperStore } from "./helpers/store.js";
import { ensureHelperTls, peerCertificate, sameFingerprint, type HelperTls } from "./helpers/tls.js";
import { HelperPool } from "./helpers/pool.js";
import { clearHelperBundles, HelperRemote } from "./helpers/remote.js";
import { startHelperListener } from "./helpers/listener.js";
import { updaterVersionCheck } from "./helpers/version-check.js";
import { startHelperRuntime, type HelperRuntime } from "./helpers/agent.js";
import { leaveHelperMode, startMode, writeHelperMode } from "./helpers/mode.js";

/** How long a stop waits for the running checks to end, and the most it takes in all (compose gives 30 s). */
const SHUTDOWN_WAIT_MS = 20_000;
const SHUTDOWN_MOST_MS = 25_000;

/** Starts ReviewBot: configuration, the queue and forwarders, the admin UI and the MCP endpoint. */
export function serve(): void {
  const env = loadEnv();
  const p = paths(env);
  mkdirSync(env.dataDir, { recursive: true });
  // The data volume holds the password hash and token hashes: only the bot (root) reads it.
  if (env.dropPrivileges) chmodSync(env.dataDir, 0o700);
  mkdirSync(env.workDir, { recursive: true });
  clearWorktrees(env);
  clearHelperBundles(env.workDir);
  // Cache folders a restart left half deleted (src/core/repo-cache.ts).
  void removeTrash(env).catch((error) => log(`could not delete old cache folders: ${(error as Error).message}`));
  // Pull request code runs as its own users; without them (dev) only the tagged processes of this user are stopped.
  // Their tags and sockets are read as their own users: the container gives root no CAP_SYS_PTRACE.
  const users = [
    { uid: env.runnerUid, gid: env.runnerGid },
    { uid: env.reviewerUid, gid: env.reviewerGid },
  ];
  const processes = env.dropPrivileges
    ? systemReaper(
        users.map((u) => u.uid),
        "/proc",
        readAsUsers(users)
      )
    : systemReaper(typeof process.getuid === "function" ? [process.getuid()] : []);
  // No run is active yet: anything pull request code left running (a server from before a restart) goes.
  if (env.dropPrivileges) {
    void processes.stopAll().then(
      (stopped) => stopped.length && log(redact(`stopped ${stopped.length} process${stopped.length > 1 ? "es" : ""} left from earlier runs: ${describeProcs(stopped)}`)),
      (error) => log(`could not stop the processes left from earlier runs: ${(error as Error).message}`)
    );
  }

  const secrets = secretValues();
  const keys = new KeyStore(p.aiKeys);
  // Stored AI keys can change at any time, so they are read for every redaction.
  const redact = (text: string) => redactSecrets(text, [...secrets, ...keys.values()]);
  if (!process.env.GH_TOKEN) log("GH_TOKEN is not set: GitHub calls will fail");
  if (process.env.REVIEWBOT_WEBHOOK_SECRET) log("REVIEWBOT_WEBHOOK_SECRET is no longer used (each forwarder gets its own secret): remove it from reviewbot.env");

  const config = new ConfigStore(p.config);
  reviewMemory.load(p.reviewMemory);
  stageStats.load(p.stageStats);
  shardStats.load(p.shardStats);
  const runs = new RunStore(p.runs, p.logs);
  const databasePassword = loadDatabasePassword(p.databasePassword);
  secrets.push(databasePassword);
  const databases = new DatabaseServers(env.updaterDir, config, databasePassword, env.postgresqlUrl ? { postgresql: env.postgresqlUrl } : {});
  // Helper mode (src/helpers/mode.ts): this ReviewBot checks no pull requests of its own and runs the
  // stages of another one instead. Switching it restarts the process; the container comes back in the other mode.
  const modeFiles = { mode: p.helperMode, state: p.helperState, spent: `${p.helperState}.spent-code` };
  const helperMode = startMode(modeFiles, process.env.REVIEWBOT_HELPER_KEY, log);
  // Set once everything runs (the end of serve): the same graceful stop as SIGTERM.
  let stopAll = (why: string) => {
    log(why);
    setTimeout(() => process.exit(0), 500).unref();
  };
  const restart = (why: string) => stopAll(`${why}: restarting`);
  // Helpers (src/helpers/): their own TLS port, only the helper API on it; stages go to them through the pool.
  let helpers: { tls: HelperTls; store: HelperStore; pool: HelperPool; remote: HelperRemote } | null = null;
  if (env.helperPort > 0 && !helperMode) {
    try {
      const tls = ensureHelperTls(p.helperTls);
      const store = new HelperStore(p.helpers);
      store.watchStale();
      const pool = new HelperPool();
      pool.start();
      const remote = new HelperRemote(store, pool, { version: env.version, workDir: env.workDir, enabled: () => config.get().settings.helpers.enabled });
      helpers = { tls, store, pool, remote };
    } catch (error) {
      log(`helpers are off: the helper port could not start (${(error as Error).message})`);
    }
  }
  const bot = new Bot(env, config, runs, redact, { aiKey: (id) => keys.get(id), databases, processes, ...(helpers ? { remote: helpers.remote } : {}) });
  // A helper checks no pull requests of its own: no forwarders, scans or queue, whatever the configuration says.
  if (helperMode) bot.holdForHelperMode();
  const updater = new Updater(env.updaterDir, config);
  // Like /data: the files the updater acts on are the bot's (root) alone. A helper's version is the
  // main ReviewBot's: its agent tells the updater which one, so these settings are not handed over.
  if (!helperMode) updater.start(env.dropPrivileges);
  databases.start();
  const admin = new Admin(config, bot, runs, keys, updater, databases);
  // This container's cores and memory as set in the admin UI (Helpers → This computer → Resources),
  // applied by the updater; a helper's come from its main ReviewBot instead (src/helpers/agent.ts).
  if (!helperMode) {
    const limits = new LimitsWriter(env.updaterDir, { busy: () => stageSlots.usage().batches > 0 || reviewSlots.usage().batches > 0, current: () => ({ memoryMb: containerLimitMb() }) });
    const want = () => {
      const l = config.get().settings.containerLimits;
      limits.want(l);
    };
    want();
    config.on("change", want);
    setInterval(() => limits.flush(), LIMITS_TICK_MS).unref();
    // While less memory is being applied, no command stage and no review batch starts here (a batch
    // with memory runs a process here; busy counts those).
    stageSlots.setHold(() => limits.holding());
    reviewSlots.setHold(() => limits.holding());
    admin.attachLimits(limits);
  }
  let helperServer: { close(): void } | null = null;
  if (helpers) {
    const { tls, store, pool, remote } = helpers;
    admin.attachHelpers(store, { fingerprint: tls.fingerprint, port: env.helperPort, publicPort: env.helperPublicPort, version: env.version, image: env.image });
    // A removed helper's stages run here at once.
    store.on("removed", (id: string) => pool.dropHelper(id));
    // A helper on a version not known here may be newer: the updater checks now, so both meet on it.
    const versions = updaterVersionCheck(updater, env.version);
    helperServer = startHelperListener(
      {
        store,
        tls,
        version: env.version,
        image: env.image,
        enabled: () => config.get().settings.helpers.enabled,
        pool,
        measured: (id, bytes, ms) => remote.measured(id, bytes, ms),
        versionSeen: (v) => versions.seen(v),
        coming: (id) => remote.coming(id),
      },
      env.helperPort,
      env.host,
      () => admin.detachHelpers()
    );
  }
  let runtime: HelperRuntime | null = null;
  if (helperMode) {
    const helper = startHelperRuntime(
      env,
      { ...helperMode, name: process.env.REVIEWBOT_HELPER_NAME || hostname(), system: process.env.REVIEWBOT_HELPER_SYSTEM || "Linux", version: env.version },
      { databases, processes, config }
    );
    runtime = helper;
    admin.attachHelperMode({
      status: helper.status,
      activity: helper.activity,
      leave: () => {
        // Leaving would cut off the stages the main ReviewBot sent: they finish first.
        const running = helper.worker.running.size;
        if (running) throw new Error(`${running} stage${running > 1 ? "s run" : " runs"} here for the main ReviewBot: pause this helper there (Helpers → Pause), let ${running > 1 ? "them" : "it"} finish, then stop being a helper`);
        // Stopped before its files go, so no report or pairing writes them again. It restarts even when a
        // file could not go: a stopped helper must not sit there silent (it comes back in the mode its files say).
        helper.stop();
        try {
          leaveHelperMode(modeFiles);
        } finally {
          restart("left helper mode");
        }
      },
    });
  } else {
    // One at a time: a second request could release the hold of the first one while it still goes on.
    let entering = false;
    admin.allowHelperMode({
      enter: async (key) => {
        if (entering) throw new Error("Becoming a helper is already under way");
        entering = true;
        // Nothing new starts from now on (the restart would cut it off); undone if it does not become a helper.
        bot.holdForHelperMode();
        try {
          const running = admin.status().running.length;
          if (running) throw new Error(`${running} pull request${running > 1 ? "s are" : " is"} being checked here: pause the queue, let ${running > 1 ? "them" : "it"} finish, then become a helper`);
          // The main ReviewBot is asked first: a wrong address or certificate is said now, not after the restart.
          const url = new URL(key.server);
          let peer: { fingerprint: string };
          try {
            peer = await peerCertificate(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 443));
          } catch (error) {
            throw new Error(`Could not reach the main ReviewBot at ${key.server}: ${(error as Error).message}. Is let-helpers-connect.ps1 run there, and is this computer in the same network?`);
          }
          if (!sameFingerprint(peer.fingerprint, key.fingerprint)) throw new Error(`${key.server} is not the ReviewBot that made this key (another certificate): nothing changed`);
          writeHelperMode(p.helperMode, key);
        } catch (error) {
          bot.releaseHelperHold();
          entering = false;
          throw error;
        }
        restart(`works as a helper of ${key.server} from now on`);
      },
    });
  }
  const passwords = new PasswordStore(p.password);
  if (passwords.isDefault()) log("the admin password is the default 'admin': change it in the UI");
  const server = startWebServer({ env, admin, passwords, sessions: new Sessions(passwords, p.sessions), limiter: new LoginLimiter(), tokens: new TokenStore(p.tokens) });
  if (helperMode) log(`ReviewBot ${env.version} works as a helper of ${helperMode.server}: it checks no pull requests of its own`);
  else {
    bot.start();
    log(`ReviewBot ${env.version}: ${config.get().repos.length} repositories configured`);
  }

  let stopping = false;
  stopAll = (why: string) => {
    if (stopping) return;
    stopping = true;
    log(why);
    runtime?.stop();
    // No new requests; the open ones (event streams) end now, so they hold nothing.
    server.close();
    server.closeAllConnections();
    helperServer?.close();
    // The running checks stop: their steps get SIGTERM, then SIGKILL after 10 s (src/core/run.ts), and
    // each run posts its final statuses and drops its databases; the forwarders remove their webhooks
    // as they exit. Both waited for, within the container's stop grace period (30 s).
    setTimeout(() => process.exit(0), SHUTDOWN_MOST_MS).unref();
    void bot.shutdown(SHUTDOWN_WAIT_MS).finally(() => {
      updater.stop();
      databases.stop();
      setTimeout(() => process.exit(0), 500).unref();
    });
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stopAll(`${signal}: stopping`));
  const describe = (error: unknown) => redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
  // An exception nothing caught leaves the process in an unknown state: logged, then the same
  // graceful stop (the runs post their final statuses, the steps are stopped; once, see stopping)
  // instead of dying in the middle of them.
  process.on("uncaughtException", (error) => {
    log(`uncaught exception: ${describe(error)}`);
    stopAll("uncaught exception: stopping");
  });
  // A promise nobody waited for only lost its own result: logged, the bot goes on (one that pull
  // request code can make fail must never stop the bot).
  process.on("unhandledRejection", (error) => log(`unhandled rejection: ${describe(error)}`));
}
