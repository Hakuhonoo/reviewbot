import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import type { DatabaseKind } from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import { errorMessage, log, sleep, writeFileAtomic } from "../util.js";
import {
  DATABASE_FILES,
  DATABASE_SERVER_KINDS,
  DATABASE_SERVERS,
  parseServerStatuses,
  readTail,
  wantedFile,
  type ServerStatus,
  type WantedServers,
} from "../updater/protocol.js";
import { run } from "./run.js";

/**
 * The bot's side of the database servers (Settings → Databases). A run that needs a database asks
 * for its server; the updater (src/updater/databases.ts) downloads and starts it, and removes it once
 * no run has needed it for `idleMinutes`. The bot itself makes and drops the databases on it.
 *
 * Pull request code never gets the server's admin account. Each database has a role of its own
 * (same name, random password, no superuser, no CREATEDB or CREATEROLE) that owns it, and nobody
 * else may connect to it: a run reaches its own databases only. The admin password is random, kept
 * in /data, and reaches psql through its environment (never its command line, which every user in
 * the container can read); the statements go through stdin for the same reason.
 *
 * `REVIEWBOT_POSTGRESQL_URL` (an admin URL, e.g. postgresql://user:pass@host:5432/postgres) points at
 * a server of your own instead: then nothing is started or stopped.
 */

/** How long a run waits for its server to come up (a first download included). */
const START_TIMEOUT_MS = 10 * 60_000;
/** The updater writes its database status every few seconds; after this long it counts as away. */
const STALE_MS = 60_000;
const POLL_MS = 1_000;
const MAX_NAME = 63;
const NAME = /^rb_[a-z0-9_]{1,60}$/;

/**
 * A database's name, also its role's: `rb_<owner>_<repo>_pr<N>[_<stage>]_<id>`, lowercase letters,
 * digits and underscores, at most 63 characters (a cut adds a hash of the whole, so it stays unique).
 * One pull request never runs twice at once, so two runs never share a name. The prefix `rb_` marks
 * it as ReviewBot's: at start, ones left behind are dropped.
 */
export function databaseName(repo: string, number: number, id: string, stageId?: string): string {
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const name = `rb_${slug(repo)}_pr${number}${stageId ? `_${slug(stageId)}` : ""}_${slug(id)}`;
  if (name.length <= MAX_NAME) return name;
  return `${name.slice(0, MAX_NAME - 9)}_${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

/** What a run needs from the database servers (overridable for tests). */
export type DatabaseOps = {
  /** Makes a fresh, empty database and its role (dropping leftovers of the same name), starting its server first. */
  create: (kind: DatabaseKind, name: string, signal: AbortSignal, progress: (text: string) => void) => Promise<void>;
  /** Drops it and its role; never stopped from outside (it cleans up after a cancel). */
  drop: (kind: DatabaseKind, name: string) => Promise<void>;
  /** The address the stages get: the database's own role, never the admin account. */
  url: (kind: DatabaseKind, name: string) => string;
};

export type ServerView = {
  kind: DatabaseKind;
  label: string;
  version: string;
  /** `external`: REVIEWBOT_POSTGRESQL_URL; `unavailable`: no updater to start it. */
  state: "not-downloaded" | "stopped" | "downloading" | "starting" | "running" | "stopping" | "error" | "external" | "unavailable";
  step: string;
  error: string;
  imageSize: number;
  /** The databases on it now. */
  databases: string[];
  idleMinutes: number;
  memoryMb: number;
};

/** Runs SQL as the admin: `sql` goes through stdin; returns the output, one row per line. */
export type SqlRunner = (admin: AdminConnection, sql: string) => Promise<string>;

/** The admin connection: a URL without its password, and the password apart. */
export type AdminConnection = { url: string; password: string };

/** Splits an admin URL into the URL psql may see on its command line and the password it must not. */
export function adminConnection(adminUrl: string): AdminConnection {
  const u = new URL(adminUrl);
  const password = decodeURIComponent(u.password);
  u.password = "";
  return { url: u.toString(), password };
}

/** psql's command line and environment: no password and no statement on the command line. */
export function psqlInvocation(admin: AdminConnection): { args: string[]; env: NodeJS.ProcessEnv } {
  return { args: [admin.url, "-v", "ON_ERROR_STOP=1", "-At", "-f", "-"], env: { PATH: process.env.PATH, PGPASSWORD: admin.password, PGCONNECT_TIMEOUT: "5" } };
}

const psql: SqlRunner = async (admin, sql) => {
  const { args, env } = psqlInvocation(admin);
  const result = await run("psql", args, { env, input: sql, timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ") || `psql exited with ${result.code}`);
  return result.stdout;
};

/** Makes the database `name` owned by its own role (password `password`), which alone may connect. */
export function createSql(name: string, password: string): string {
  if (!NAME.test(name) || !/^[a-f0-9]{32,}$/.test(password)) throw new Error(`invalid database name or password for ${name}`);
  // One statement per line: psql runs them one by one (CREATE DATABASE cannot run in a transaction).
  return [
    `DROP DATABASE IF EXISTS ${name} WITH (FORCE);`,
    `DROP ROLE IF EXISTS ${name};`,
    `CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 100;`,
    `CREATE DATABASE ${name} OWNER ${name};`,
    `REVOKE ALL ON DATABASE ${name} FROM PUBLIC;`,
    "",
  ].join("\n");
}

export function dropSql(name: string): string {
  if (!NAME.test(name)) throw new Error(`invalid database name ${name}`);
  return `DROP DATABASE IF EXISTS ${name} WITH (FORCE);\nDROP ROLE IF EXISTS ${name};\n`;
}

/** The admin password of the built-in servers: made once (random), kept in /data for the bot alone. */
export function loadDatabasePassword(file: string): string {
  const current = (readTail(file) ?? "").trim();
  if (/^[a-f0-9]{32,128}$/.test(current)) return current;
  const password = randomBytes(24).toString("hex");
  writeFileAtomic(file, `${password}
`, 0o600);
  return password;
}

export class DatabaseServers extends EventEmitter implements DatabaseOps {
  /** Databases that exist now, by kind (made by a run and not dropped yet), with their role's password. */
  private readonly live = new Map<DatabaseKind, Map<string, string>>();
  private readonly lastUsed = new Map<DatabaseKind, number>();
  private readonly ready = new Set<DatabaseKind>();
  private written = "";
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly dir: string,
    private readonly config: ConfigStore,
    /** The built-in servers' admin password (random, kept in /data). */
    private readonly adminPassword: string,
    private readonly external: Partial<Record<DatabaseKind, string>> = {},
    private readonly sql: SqlRunner = psql,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = (ms) => sleep(ms)
  ) {
    super();
    this.setMaxListeners(100);
    if (!/^[a-f0-9]{32,128}$/.test(adminPassword)) throw new Error("the database admin password must be 32 to 128 hex characters");
    for (const kind of DATABASE_SERVER_KINDS) this.live.set(kind, new Map());
  }

  /** Drops databases left behind by runs that did not finish (a restart), then keeps the wanted file current. */
  start(): void {
    void this.dropLeftovers();
    this.timer = setInterval(() => this.writeWanted(), 10_000);
    this.timer.unref();
    this.config.on("change", () => this.writeWanted());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private admin(kind: DatabaseKind): AdminConnection {
    if (this.external[kind]) return adminConnection(this.external[kind]!);
    const s = DATABASE_SERVERS[kind];
    return { url: `postgresql://${s.user}@${s.host}:${s.port}/postgres`, password: this.adminPassword };
  }

  url(kind: DatabaseKind, name: string): string {
    const password = this.live.get(kind)!.get(name);
    if (!password) throw new Error(`the database ${name} was not made by this run`);
    const u = new URL(this.admin(kind).url);
    u.username = name;
    u.password = password;
    u.pathname = `/${name}`;
    u.search = "";
    return u.toString();
  }

  private status(kind: DatabaseKind): { status: ServerStatus | null; online: boolean } {
    const statuses = parseServerStatuses(readTail(path.join(this.dir, DATABASE_FILES.status)));
    const beat = statuses ? Date.parse(statuses.updatedAt) : NaN;
    return { status: statuses?.servers[kind] ?? null, online: !Number.isNaN(beat) && this.now() - beat <= STALE_MS };
  }

  /** Whether a server should run: a run uses it, or one did within its idle time. */
  private wanted(kind: DatabaseKind): boolean {
    if (this.live.get(kind)!.size) return true;
    const idle = this.config.get().settings.databases[kind].idleMinutes;
    const last = this.lastUsed.get(kind);
    return last !== undefined && (idle === 0 || this.now() - last < idle * 60_000);
  }

  /** Tells the updater which servers to run (only when that changed). */
  writeWanted(): void {
    const settings = this.config.get().settings.databases;
    const wanted: WantedServers = {};
    for (const kind of DATABASE_SERVER_KINDS) {
      if (this.external[kind]) continue;
      wanted[kind] = { wanted: this.wanted(kind), memoryMb: settings[kind].memoryMb, password: this.adminPassword };
      if (!wanted[kind]!.wanted) this.ready.delete(kind);
    }
    const text = wantedFile(wanted);
    if (text === this.written) return;
    try {
      writeFileAtomic(path.join(this.dir, DATABASE_FILES.wanted), text, 0o600);
      this.written = text;
      this.emit("change");
    } catch (error) {
      log(`could not write the wanted database servers: ${errorMessage(error)}`);
    }
  }

  /** Waits until the server of `kind` answers, asking the updater to start it. */
  private async ensure(kind: DatabaseKind, signal: AbortSignal, progress: (text: string) => void): Promise<void> {
    const label = DATABASE_SERVERS[kind].label;
    if (this.ready.has(kind)) return;
    if (this.external[kind]) {
      await this.sql(this.admin(kind), "select 1;\n");
      this.ready.add(kind);
      return;
    }
    this.lastUsed.set(kind, this.now());
    this.writeWanted();
    const deadline = this.now() + START_TIMEOUT_MS;
    let said = "";
    const say = (text: string) => {
      if (text !== said) progress((said = text));
    };
    while (this.now() < deadline) {
      if (signal.aborted) throw signal.reason;
      const { status, online } = this.status(kind);
      if (!online) throw new Error(`${label} cannot start: the updater does not report (see Updates), and REVIEWBOT_POSTGRESQL_URL is not set`);
      if (status?.state === "error") throw new Error(`${label} did not start: ${status.error}`);
      if (status?.state === "running") {
        try {
          // The maintenance database of our own server is the admin's alone, like every database here.
          await this.sql(this.admin(kind), "select 1;\nREVOKE ALL ON DATABASE postgres FROM PUBLIC;\n");
          this.ready.add(kind);
          return;
        } catch {
          say(`Waiting for ${label} to accept connections`);
        }
      } else say(status?.step ? `${label}: ${status.step}` : `Starting ${label}`);
      await this.wait(POLL_MS);
    }
    throw new Error(`${label} did not start within ${START_TIMEOUT_MS / 60_000} min`);
  }

  async create(kind: DatabaseKind, name: string, signal: AbortSignal, progress: (text: string) => void): Promise<void> {
    // Counted before the start, so the server is not stopped while this run waits for it.
    const password = randomBytes(24).toString("hex");
    this.live.get(kind)!.set(name, password);
    await this.ensure(kind, signal, progress);
    if (signal.aborted) throw signal.reason;
    try {
      await this.sql(this.admin(kind), createSql(name, password));
    } catch (error) {
      // The server may have gone (stopped, restarted): ask for it again once before giving up.
      if (!this.ready.has(kind)) throw error;
      this.ready.delete(kind);
      await this.ensure(kind, signal, progress);
      await this.sql(this.admin(kind), createSql(name, password));
    }
    this.emit("change");
  }

  async drop(kind: DatabaseKind, name: string): Promise<void> {
    try {
      if (this.ready.has(kind)) await this.sql(this.admin(kind), dropSql(name));
    } finally {
      this.live.get(kind)!.delete(name);
      this.lastUsed.set(kind, this.now());
      this.writeWanted();
      this.emit("change");
    }
  }

  /** At start no run is in progress: every `rb_` database and role on a running server is a leftover. */
  async dropLeftovers(): Promise<void> {
    for (const kind of DATABASE_SERVER_KINDS) {
      const { status } = this.status(kind);
      if (!this.external[kind] && status?.state !== "running") continue;
      try {
        const rows = await this.sql(this.admin(kind), "SELECT datname FROM pg_database WHERE datname LIKE 'rb\\_%' UNION SELECT rolname FROM pg_roles WHERE rolname LIKE 'rb\\_%';\n");
        const names = [...new Set(rows.split("\n").map((n) => n.trim()))].filter((n) => NAME.test(n) && !this.live.get(kind)!.has(n));
        for (const name of names) await this.sql(this.admin(kind), dropSql(name));
        if (names.length) log(`dropped ${names.length} ${DATABASE_SERVERS[kind].label} database(s) left by runs that did not finish`);
      } catch (error) {
        log(`could not look for leftover ${DATABASE_SERVERS[kind].label} databases: ${errorMessage(error)}`);
      }
    }
  }

  /** Stops a server now (Settings → Databases); refused while a run uses it. */
  stopNow(kind: DatabaseKind): void {
    const live = this.live.get(kind)!;
    if (live.size) throw new Error(`${DATABASE_SERVERS[kind].label} is in use by ${live.size} database(s) of running checks`);
    this.lastUsed.delete(kind);
    this.writeWanted();
  }

  /** The servers for Settings → Databases and MCP. */
  views(): ServerView[] {
    const settings = this.config.get().settings.databases;
    return DATABASE_SERVER_KINDS.map((kind) => {
      const s = DATABASE_SERVERS[kind];
      const { status, online } = this.status(kind);
      const base = { kind, label: s.label, version: s.version, step: status?.step ?? "", error: status?.error ?? "", imageSize: status?.imageSize ?? 0, databases: [...this.live.get(kind)!.keys()], ...settings[kind] };
      if (this.external[kind]) return { ...base, state: "external" as const, step: "", error: "" };
      if (!online) return { ...base, state: "unavailable" as const };
      const state = status?.state ?? "absent";
      return { ...base, state: state === "absent" ? (status?.downloaded ? ("stopped" as const) : ("not-downloaded" as const)) : state };
    });
  }
}
