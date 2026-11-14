import { chmodSync, mkdirSync } from "node:fs";
import { Admin } from "./admin.js";
import { ConfigStore } from "./config/store.js";
import { Bot } from "./core/bot.js";
import { reviewMemory } from "./core/review-memory.js";
import { clearWorktrees } from "./core/git.js";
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

/** Starts ReviewBot: configuration, the queue and forwarders, the admin UI and the MCP endpoint. */
export function serve(): void {
  const env = loadEnv();
  const p = paths(env);
  mkdirSync(env.dataDir, { recursive: true });
  // The data volume holds the password hash and token hashes: only the bot (root) reads it.
  if (env.dropPrivileges) chmodSync(env.dataDir, 0o700);
  mkdirSync(env.workDir, { recursive: true });
  clearWorktrees(env);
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
  const runs = new RunStore(p.runs, p.logs);
  const databasePassword = loadDatabasePassword(p.databasePassword);
  secrets.push(databasePassword);
  const databases = new DatabaseServers(env.updaterDir, config, databasePassword, env.postgresqlUrl ? { postgresql: env.postgresqlUrl } : {});
  const bot = new Bot(env, config, runs, redact, { aiKey: (id) => keys.get(id), databases, processes });
  const updater = new Updater(env.updaterDir, config);
  // Like /data: the files the updater acts on are the bot's (root) alone.
  updater.start(env.dropPrivileges);
  databases.start();
  const admin = new Admin(config, bot, runs, keys, updater, databases);
  const passwords = new PasswordStore(p.password);
  if (passwords.isDefault()) log("the admin password is the default 'admin': change it in the UI");
  const server = startWebServer({ env, admin, passwords, sessions: new Sessions(passwords, p.sessions), limiter: new LoginLimiter(), tokens: new TokenStore(p.tokens) });
  bot.start();
  log(`ReviewBot ${env.version}: ${config.get().repos.length} repositories configured`);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      log(`${signal}: stopping`);
      void bot.shutdown();
      updater.stop();
      databases.stop();
      server.close();
      // Gives the forwarders time to remove their webhooks and the running stage to post its status.
      setTimeout(() => process.exit(0), 8_000).unref();
    });
  }
}
