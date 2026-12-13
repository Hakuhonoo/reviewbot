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
 * else may connect to it: a run reaches its own databases only. A repository's database can let its
 * role create databases (`createDatabases`, CREATEDB and nothing more): they belong to that role,
 * other roles are kept out of them (fenceSql, again and again while the role exists), and they are
 * dropped with it (dropSql finds them by owner), also as leftovers at start. The admin password is random, kept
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
/** How often the databases made by runs' roles are fenced off again while such a role exists. */
const FENCE_MS = 1_000;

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

/** Waits for `work`, or rejects with the reason once `signal` is aborted (a cancelled run does not wait). */
function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/** What a run needs from the database servers (overridable for tests). */
export type DatabaseOps = {
  /** Makes a fresh, empty database and its role (dropping leftovers of the same name), starting its server first. */
  create: (kind: DatabaseKind, name: string, signal: AbortSignal, progress: (text: string) => void, options?: DatabaseOptions) => Promise<void>;
  /**
   * Drops it and its role; never stopped from outside (it cleans up after a cancel). False when
   * nothing was dropped (no server to drop it on: it goes at the next start).
   */
  drop: (kind: DatabaseKind, name: string) => Promise<boolean | void>;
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

/** What a database's role may do besides using its own database. */
export type DatabaseOptions = {
  /** CREATEDB: it may create databases of its own (they are fenced off and dropped with it). */
  createDatabases?: boolean;
};

/**
 * Makes the database `name` owned by its own role (password `password`), which alone may connect.
 * With `createDatabases` the role may also create databases; each belongs to it (it cannot give one
 * to another role) and is dropped with it (dropSql). PostgreSQL lets every role connect to a new
 * database, so while such a role exists `fenceSql` runs again and again to take that back.
 */
export function createSql(name: string, password: string, options: DatabaseOptions = {}): string {
  if (!NAME.test(name) || !/^[a-f0-9]{32,}$/.test(password)) throw new Error(`invalid database name or password for ${name}`);
  const createdb = options.createDatabases ? "CREATEDB" : "NOCREATEDB";
  // One statement per line: psql runs them one by one (CREATE DATABASE cannot run in a transaction).
  return [
    // A leftover of the same name, with the databases its role made.
    dropSql(name).trimEnd(),
    `CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER ${createdb} NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 100;`,
    `CREATE DATABASE ${name} OWNER ${name};`,
    `REVOKE ALL ON DATABASE ${name} FROM PUBLIC;`,
    "",
  ].join("\n");
}

/**
 * Drops the database `name`, every database its role made, and the role: first the role may no
 * longer log in or create databases and its sessions end, so it cannot make a new one meanwhile.
 * The databases it made are found by their owner (pg_database.datdba); their names are its choice,
 * so psql quotes them itself (format %I) and runs each statement on its own (\gexec, outside a
 * transaction). A template cannot be dropped, and the role may have made one: that flag goes first.
 */
export function dropSql(name: string): string {
  if (!NAME.test(name)) throw new Error(`invalid database name ${name}`);
  return [
    `DO $$BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') THEN ALTER ROLE ${name} NOLOGIN NOCREATEDB; END IF; END$$;`,
    `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = '${name}';`,
    `SELECT format('ALTER DATABASE %I IS_TEMPLATE false', d.datname) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE r.rolname = '${name}' AND d.datistemplate`,
    "\\gexec",
    `DROP DATABASE IF EXISTS ${name} WITH (FORCE);`,
    `SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', d.datname) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE r.rolname = '${name}'`,
    "\\gexec",
    `DROP ROLE IF EXISTS ${name};`,
    "",
  ].join("\n");
}

/**
 * Keeps every database owned by the given roles (the live runs' own, never another role of the
 * server) its role's alone: takes back what PUBLIC and other roles were given (a new database lets
 * every role connect), ends the sessions of other roles in it, and keeps it from being a template
 * (which any role with CREATEDB could copy).
 */
export function fenceSql(roles: readonly string[]): string {
  if (!roles.length || roles.some((r) => !NAME.test(r))) throw new Error("fenceSql needs the names of runs' roles");
  return `DO $$DECLARE d record; g record; BEGIN
FOR d IN SELECT db.oid, db.datname, db.datdba, db.datistemplate, db.datacl, r.rolname FROM pg_database db JOIN pg_roles r ON r.oid = db.datdba WHERE r.rolname IN (${roles.map((r) => `'${r}'`).join(", ")}) LOOP
  FOR g IN SELECT DISTINCT a.grantee FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE a.grantee <> d.datdba LOOP
    IF g.grantee = 0 THEN EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC CASCADE', d.datname);
    ELSE EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I CASCADE', d.datname, (SELECT rolname FROM pg_roles WHERE oid = g.grantee)); END IF;
  END LOOP;
  IF d.datistemplate THEN EXECUTE format('ALTER DATABASE %I IS_TEMPLATE false', d.datname); END IF;
  PERFORM pg_terminate_backend(a.pid) FROM pg_stat_activity a WHERE a.datid = d.oid AND a.usename <> d.rolname AND a.pid <> pg_backend_pid();
END LOOP;
END$$;
`;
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
  /** Live databases whose role may create databases, by kind: while there are any, fenceSql runs. */
  private readonly creators = new Map<DatabaseKind, Set<string>>();
  private readonly fences = new Map<DatabaseKind, NodeJS.Timeout>();
  private readonly fencing = new Set<DatabaseKind>();
  private written = "";
  private timer: NodeJS.Timeout | null = null;
  /** The drop of what runs before the start left: a run creates its databases only after it. */
  private leftovers: Promise<void> = Promise.resolve();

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
    for (const kind of DATABASE_SERVER_KINDS) {
      this.live.set(kind, new Map());
      this.creators.set(kind, new Set());
    }
  }

  /** Drops databases left behind by runs that did not finish (a restart), then keeps the wanted file current. */
  start(): void {
    // It logs its own failures; never a reason for a run's create to fail.
    this.leftovers = this.dropLeftovers().catch(() => undefined);
    this.timer = setInterval(() => this.writeWanted(), 10_000);
    this.timer.unref();
    this.config.on("change", () => this.writeWanted());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const timer of this.fences.values()) clearInterval(timer);
    this.fences.clear();
  }

  /**
   * Takes back, once, what other roles were given on the databases the live runs' roles own (see fenceSql).
   * Never two at once; a failure is logged and the next round tries again.
   */
  async fence(kind: DatabaseKind): Promise<void> {
    // The roles of this ReviewBot's live databases only: a server of your own may have other rb_ roles.
    const roles = [...this.live.get(kind)!.keys()];
    if (this.fencing.has(kind) || !this.ready.has(kind) || !roles.length) return;
    this.fencing.add(kind);
    try {
      await this.sql(this.admin(kind), fenceSql(roles));
    } catch (error) {
      log(`could not fence off the databases made by checks on ${DATABASE_SERVERS[kind].label}: ${errorMessage(error)}`);
    } finally {
      this.fencing.delete(kind);
    }
  }

  /** Fences again and again while a live database's role may create databases; stops after the last. */
  private updateFence(kind: DatabaseKind): void {
    const timer = this.fences.get(kind);
    if (this.creators.get(kind)!.size && !timer) {
      const t = setInterval(() => void this.fence(kind), FENCE_MS);
      t.unref();
      this.fences.set(kind, t);
    } else if (!this.creators.get(kind)!.size && timer) {
      clearInterval(timer);
      this.fences.delete(kind);
    }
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
      // A server running with other memory than set is let go once no run uses it: the next run starts it with the new memory.
      const { status } = this.status(kind);
      const resize = status?.state === "running" && !!status.memoryMb && status.memoryMb !== settings[kind].memoryMb && !this.live.get(kind)!.size;
      wanted[kind] = { wanted: this.wanted(kind) && !resize, memoryMb: settings[kind].memoryMb, password: this.adminPassword };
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

  async create(kind: DatabaseKind, name: string, signal: AbortSignal, progress: (text: string) => void, options: DatabaseOptions = {}): Promise<void> {
    // Counted before the start, so the server is not stopped while this run waits for it.
    const password = randomBytes(24).toString("hex");
    this.live.get(kind)!.set(name, password);
    // A run started again right after a restart uses the same names as the one it replaces.
    await untilAborted(this.leftovers, signal);
    await this.ensure(kind, signal, progress);
    if (signal.aborted) throw signal.reason;
    // Fenced from before its role exists, so a database it makes is never open for long.
    if (options.createDatabases) {
      this.creators.get(kind)!.add(name);
      this.updateFence(kind);
    }
    try {
      await this.sql(this.admin(kind), createSql(name, password, options));
    } catch (error) {
      // The server may have gone (stopped, restarted): ask for it again once before giving up.
      if (!this.ready.has(kind)) throw error;
      this.ready.delete(kind);
      await this.ensure(kind, signal, progress);
      await this.sql(this.admin(kind), createSql(name, password, options));
    }
    this.emit("change");
  }

  async drop(kind: DatabaseKind, name: string): Promise<boolean> {
    try {
      // Tried whenever there is a server to drop it on, not only while `ready` is set: a failed
      // start of another run clears that, and its databases would stay behind.
      if (!this.external[kind] && this.status(kind).status?.state !== "running") return false;
      await this.sql(this.admin(kind), dropSql(name));
      return true;
    } finally {
      this.live.get(kind)!.delete(name);
      this.creators.get(kind)!.delete(name);
      this.updateFence(kind);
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
        // One that cannot be dropped (a role something still depends on) does not keep the rest.
        let dropped = 0;
        const failed: string[] = [];
        for (const name of names) {
          if (this.live.get(kind)!.has(name)) continue;
          try {
            await this.sql(this.admin(kind), dropSql(name));
            dropped++;
          } catch (error) {
            failed.push(name);
            log(`could not drop the leftover ${DATABASE_SERVERS[kind].label} database ${name}: ${errorMessage(error)}`);
          }
        }
        if (dropped) log(`dropped ${dropped} ${DATABASE_SERVERS[kind].label} database(s) left by runs that did not finish`);
        if (failed.length) log(`${failed.length} leftover ${DATABASE_SERVERS[kind].label} database(s) could not be dropped: ${failed.join(", ")}`);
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
