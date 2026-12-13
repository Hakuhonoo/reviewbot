import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { concurrencyRisks, DATABASE_KINDS, parseConfig, stageSchema, type Stage } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import { adminConnection, createSql, databaseName, DatabaseServers, dropSql, fenceSql, loadDatabasePassword, psqlInvocation, type AdminConnection } from "../src/core/databases.js";
import { secretValues } from "../src/env.js";
import { DATABASE_FILES, DATABASE_SERVER_KINDS, parseServerStatuses, parseWanted, serverStatusFile, wantedFile } from "../src/updater/protocol.js";

describe("database names", () => {
  it("are rb_<owner>_<repo>_pr<N>[_<stage>]_<id>, safe as a database name", () => {
    expect(databaseName("Acme/Shop-Web", 482, "main")).toBe("rb_acme_shop_web_pr482_main");
    expect(databaseName("acme/shop", 482, "analytics", "e2e-chrome")).toBe("rb_acme_shop_pr482_e2e_chrome_analytics");
  });

  it("stay at most 63 characters and unique when cut", () => {
    const long = (id: string) => databaseName("an-organization-with-a-long-name/a-repository-with-an-even-longer-name", 12345, id, "e2e");
    expect(long("main")).toHaveLength(63);
    expect(long("main")).toMatch(/^rb_[a-z0-9_]+$/);
    expect(long("main")).not.toBe(long("mains"));
  });
});

describe("database config", () => {
  const repo = (databases: unknown, stages: unknown[] = []) => ({ repos: [{ repo: "acme/app", databases, stages }] });
  const cmd = (id: string, databases: Record<string, string> = {}, mode = "async") => ({ id, kind: "command", mode, databases, steps: [{ name: "x", run: "true" }] });

  it("the config's kinds are the ones the updater can start", () => {
    expect([...DATABASE_KINDS]).toEqual(DATABASE_SERVER_KINDS);
  });

  it("defaults: no databases; settings keep the server 30 min after its last run with 1 GB", () => {
    const config = parseConfig(repo(undefined, [cmd("unit")]));
    expect(config.repos[0].databases).toEqual([]);
    expect(config.repos[0].stages[0]).toMatchObject({ databases: {} });
    expect(config.settings.databases).toEqual({ postgresql: { idleMinutes: 30, memoryMb: 1024 } });
  });

  it("refuses a duplicate id, a variable set by two databases, an unknown kind, and a stage naming a database that does not exist", () => {
    const main = { id: "main", kind: "postgresql", env: ["DATABASE_URL"] };
    expect(() => parseConfig(repo([main, { ...main }]))).toThrow(/database id "main" is used twice/);
    expect(() => parseConfig(repo([main, { id: "other", kind: "postgresql", env: ["DATABASE_URL"] }]))).toThrow(/databases main and other both set DATABASE_URL/);
    expect(() => parseConfig(repo([{ ...main, kind: "oracle" }]))).toThrow();
    expect(() => parseConfig(repo([main], [cmd("unit", { cache: "own" })]))).toThrow(/stage unit names database "cache", which does not exist/);
    expect(() => parseConfig(repo([main], [cmd("unit", { main: "maybe" })]))).toThrow();
  });

  it("concurrency warnings: async stages share a database only when both use it as the run's", () => {
    const s = (id: string, databases: Record<string, string>, workspace = "own") => stageSchema.parse({ ...cmd(id, databases), workspace }) as Stage;
    const dbs = [
      { id: "main", kind: "postgresql" as const, env: ["DATABASE_URL"] },
      { id: "analytics", kind: "postgresql" as const, env: ["ANALYTICS_URL"] },
    ];
    expect(concurrencyRisks([s("a", {}), s("b", { main: "own", analytics: "none" })], dbs)).toEqual([]);
    expect(concurrencyRisks([s("a", {}), s("b", { main: "own" })], dbs)).toEqual(["a and b can run at the same time and share the database analytics"]);
    expect(concurrencyRisks([s("a", {}), s("b", {})], dbs)).toEqual(["a and b can run at the same time and share the databases main, analytics"]);
    expect(concurrencyRisks([s("a", { main: "own", analytics: "own" }, "shared"), s("b", {}, "shared")], dbs)).toEqual(["a and b can run at the same time and share the worktree"]);
    // Without databases the repository env is the database, whatever the stages say.
    expect(concurrencyRisks([s("a", {}), s("b", {})])).toEqual(["a and b can run at the same time and share the database (same repository env)"]);
  });
});

describe("database protocol", () => {
  const PW = "a".repeat(48);

  it("what the bot wants: only known kinds with valid values, and an admin password of hex only", () => {
    expect(parseWanted(wantedFile({ postgresql: { wanted: true, memoryMb: 2048, password: PW } }))).toEqual({ postgresql: { wanted: true, memoryMb: 2048, password: PW } });
    expect(parseWanted('{"postgresql":{"wanted":true,"memoryMb":1,"password":"' + PW + '"},"oracle":{"wanted":true,"memoryMb":1024}}')).toEqual({});
    // Anything but hex could end up in the server's environment: refused.
    expect(parseWanted(JSON.stringify({ postgresql: { wanted: true, memoryMb: 1024, password: "x' OR 1=1; --aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }))).toEqual({});
    expect(parseWanted("not json")).toEqual({});
    expect(parseWanted(null)).toEqual({});
  });

  it("what the updater reports: unknown kinds dropped, broken fields defaulted", () => {
    const raw = serverStatusFile({ updatedAt: "2026-10-21T10:00:00Z", servers: { postgresql: { state: "running", downloaded: true, imageSize: 1, step: "", error: "" } } });
    expect(parseServerStatuses(raw)).toEqual({ updatedAt: "2026-10-21T10:00:00Z", servers: { postgresql: { state: "running", downloaded: true, imageSize: 1, step: "", error: "" } } });
    expect(parseServerStatuses('{"updatedAt":"x","servers":{"postgresql":{"state":"exploded"},"oracle":{}}}')!.servers).toEqual({ postgresql: { state: "absent", downloaded: false, imageSize: 0, step: "", error: "" } });
    expect(parseServerStatuses("{")).toBeNull();
  });
});

describe("database security", () => {
  it("each database has a role of its own that owns it, cannot do more than that, and alone may connect", () => {
    const sql = createSql("rb_acme_app_pr5_main", "f".repeat(48));
    expect(sql).toContain(`CREATE ROLE rb_acme_app_pr5_main LOGIN PASSWORD '${"f".repeat(48)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    expect(sql).toContain("CREATE DATABASE rb_acme_app_pr5_main OWNER rb_acme_app_pr5_main;");
    expect(sql).toContain("REVOKE ALL ON DATABASE rb_acme_app_pr5_main FROM PUBLIC;");
    expect(sql).not.toMatch(/ CREATEDB/);
    // A leftover of the same name goes first, with whatever its role made.
    expect(sql.startsWith(dropSql("rb_acme_app_pr5_main"))).toBe(true);
    // Only names ReviewBot makes, and only hex passwords, ever reach SQL.
    expect(() => createSql("postgres", "f".repeat(48))).toThrow();
    expect(() => createSql("rb_x; DROP DATABASE postgres", "f".repeat(48))).toThrow();
    expect(() => createSql("rb_x", "x'; DROP ROLE reviewbot; --aaaaaaaaaaaaaaaaaaaaa")).toThrow();
    expect(() => dropSql("rb_x WITH (FORCE); DROP DATABASE postgres")).toThrow();
  });

  it("createDatabases gives the role CREATEDB and nothing more", () => {
    const sql = createSql("rb_acme_app_pr5_main", "f".repeat(48), { createDatabases: true });
    expect(sql).toContain(`CREATE ROLE rb_acme_app_pr5_main LOGIN PASSWORD '${"f".repeat(48)}' NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 100;`);
    expect(sql).toContain("REVOKE ALL ON DATABASE rb_acme_app_pr5_main FROM PUBLIC;");
    expect(createSql("rb_acme_app_pr5_main", "f".repeat(48), { createDatabases: false })).toContain(" NOCREATEDB ");
  });

  it("drop: the role is locked out and its sessions end, then its database, every database it owns, and the role go", () => {
    expect(dropSql("rb_acme_app_pr5_main").split("\n")).toEqual([
      "DO $$BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rb_acme_app_pr5_main') THEN ALTER ROLE rb_acme_app_pr5_main NOLOGIN NOCREATEDB; END IF; END$$;",
      "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = 'rb_acme_app_pr5_main';",
      // PostgreSQL refuses to drop a template, and the role may have flagged one of its databases (its own included): cleared first.
      "SELECT format('ALTER DATABASE %I IS_TEMPLATE false', d.datname) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE r.rolname = 'rb_acme_app_pr5_main' AND d.datistemplate",
      "\\gexec",
      "DROP DATABASE IF EXISTS rb_acme_app_pr5_main WITH (FORCE);",
      // The databases it made, by owner; psql quotes their names (they are the run's choice) and runs each DROP alone.
      "SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', d.datname) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE r.rolname = 'rb_acme_app_pr5_main'",
      "\\gexec",
      "DROP ROLE IF EXISTS rb_acme_app_pr5_main;",
      "",
    ]);
  });

  it("fence: every database a run's role owns loses what others were given, other roles' sessions in it, and template status", () => {
    const sql = fenceSql(["rb_acme_app_pr5_main", "rb_acme_app_pr6_main"]);
    // Only the live runs' roles: other rb_ roles on a server of your own are left alone.
    expect(sql).toContain("JOIN pg_roles r ON r.oid = db.datdba WHERE r.rolname IN ('rb_acme_app_pr5_main', 'rb_acme_app_pr6_main') LOOP");
    expect(sql).not.toContain("LIKE");
    expect(() => fenceSql([])).toThrow();
    expect(() => fenceSql(["rb_x'); DROP ROLE reviewbot; --"])).toThrow();
    // A new database's default ACL (NULL) gives PUBLIC CONNECT and TEMP: it is spelled out, then taken back.
    expect(sql).toContain("aclexplode(coalesce(d.datacl, acldefault('d', d.datdba)))");
    expect(sql).toContain("REVOKE ALL ON DATABASE %I FROM PUBLIC CASCADE");
    expect(sql).toContain("REVOKE ALL ON DATABASE %I FROM %I CASCADE");
    expect(sql).toContain("ALTER DATABASE %I IS_TEMPLATE false");
    expect(sql).toContain("pg_terminate_backend(a.pid) FROM pg_stat_activity a WHERE a.datid = d.oid AND a.usename <> d.rolname");
    // One DO block: psql sends it as one statement.
    expect(sql.trim().startsWith("DO $$")).toBe(true);
    expect(sql.trim().endsWith("END$$;")).toBe(true);
  });

  it("the admin password reaches psql through its environment; its command line has neither the password nor a statement", () => {
    const admin = adminConnection("postgresql://me:s%3Acret-pass@db.internal:5433/postgres");
    expect(admin).toEqual({ url: "postgresql://me@db.internal:5433/postgres", password: "s:cret-pass" });
    const { args, env } = psqlInvocation(admin);
    expect(args.join(" ")).not.toContain("s:cret-pass");
    expect(args).toEqual(["postgresql://me@db.internal:5433/postgres", "-v", "ON_ERROR_STOP=1", "-At", "-f", "-"]);
    expect(env).toMatchObject({ PGPASSWORD: "s:cret-pass" });
    expect(Object.keys(env).sort()).toEqual(["PATH", "PGCONNECT_TIMEOUT", "PGPASSWORD"]);
  });

  it("REVIEWBOT_POSTGRESQL_URL and its password are redacted like the other secrets", () => {
    const secrets = secretValues({ REVIEWBOT_POSTGRESQL_URL: "postgresql://admin:Very%2FSecret9@db:5432/postgres" });
    expect(secrets).toEqual(expect.arrayContaining(["postgresql://admin:Very%2FSecret9@db:5432/postgres", "Very/Secret9"]));
  });

  it("the built-in servers' admin password is made once, random, and kept (0600)", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "rb-dbpw-")), "database-password");
    const first = loadDatabasePassword(file);
    expect(first).toMatch(/^[a-f0-9]{48}$/);
    expect(loadDatabasePassword(file)).toBe(first);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("database servers (bot side)", () => {
  const PW = "b".repeat(48);
  function setup(opts: { idleMinutes?: number; external?: string; status?: string | null; failDropOf?: string; holdDropOf?: { name: string; until: Promise<void>; held: () => void } } = {}) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-db-"));
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ settings: { databases: { postgresql: { idleMinutes: opts.idleMinutes ?? 30, memoryMb: 1024 } } } }));
    const config = new ConfigStore(path.join(dir, "config.json"));
    let now = Date.parse("2026-10-21T10:00:00Z");
    const sql: string[] = [];
    const admins: AdminConnection[] = [];
    let failSelect = 0;
    let failCreate = 0;
    const report = (state: string, extra: Record<string, unknown> = {}) =>
      writeFileSync(path.join(dir, DATABASE_FILES.status), JSON.stringify({ updatedAt: new Date(now).toISOString(), servers: { postgresql: { state, downloaded: true, imageSize: 0, step: "", error: "", ...extra } } }));
    if (opts.status !== null) report(opts.status ?? "running");
    const servers = new DatabaseServers(
      dir,
      config,
      PW,
      opts.external ? { postgresql: opts.external } : {},
      async (admin, statements) => {
        admins.push(admin);
        if (statements.startsWith("select 1") && failSelect-- > 0) throw new Error("not yet");
        if (statements.includes("CREATE DATABASE") && failCreate-- > 0) throw new Error("connection refused");
        if (opts.failDropOf && statements === dropSql(opts.failDropOf)) throw new Error("role cannot be dropped");
        if (opts.holdDropOf && statements === dropSql(opts.holdDropOf.name)) {
          opts.holdDropOf.held();
          await opts.holdDropOf.until;
        }
        for (const line of statements.split("\n").filter(Boolean)) sql.push(`${new URL(admin.url).hostname} ${line.replace(/PASSWORD '[a-f0-9]+'/, "PASSWORD '…'")}`);
        return statements.startsWith("SELECT datname") ? "rb_acme_app_pr1_main\nrb_acme_app_pr2_e2e_main\npostgres\nrb_acme_app_pr1_main\n" : "";
      },
      () => now,
      async (ms) => {
        now += ms;
      }
    );
    const wanted = () => JSON.parse(readFileSync(path.join(dir, DATABASE_FILES.wanted), "utf8")).postgresql;
    return { servers, sql, admins, wanted, report, advance: (ms: number) => (now += ms), failSelectTimes: (n: number) => (failSelect = n), failCreateTimes: (n: number) => (failCreate = n) };
  }
  const signal = new AbortController().signal;
  const dropped = (name: string, host = "reviewbot-postgresql") => dropSql(name).split("\n").filter(Boolean).map((line) => `${host} ${line}`);
  const created = (name: string, createdb = "NOCREATEDB") => [
    ...dropped(name),
    `reviewbot-postgresql CREATE ROLE ${name} LOGIN PASSWORD '…' NOSUPERUSER ${createdb} NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 100;`,
    `reviewbot-postgresql CREATE DATABASE ${name} OWNER ${name};`,
    `reviewbot-postgresql REVOKE ALL ON DATABASE ${name} FROM PUBLIC;`,
  ];

  it("makes a database with a role of its own once the server answers; the stages get that role, never the admin account", async () => {
    const t = setup();
    t.failSelectTimes(2);
    const progress: string[] = [];
    await t.servers.create("postgresql", "rb_acme_app_pr5_main", signal, (p) => progress.push(p));
    expect(progress).toEqual(["Waiting for PostgreSQL to accept connections"]);
    expect(t.wanted()).toEqual({ wanted: true, memoryMb: 1024, password: PW });
    expect(t.sql).toEqual(["reviewbot-postgresql select 1;", "reviewbot-postgresql REVOKE ALL ON DATABASE postgres FROM PUBLIC;", ...created("rb_acme_app_pr5_main")]);
    // The bot connects as the admin with the password apart.
    expect(t.admins.every((a) => a.url === "postgresql://reviewbot@reviewbot-postgresql:5432/postgres" && a.password === PW)).toBe(true);
    const url = new URL(t.servers.url("postgresql", "rb_acme_app_pr5_main"));
    expect(url.username).toBe("rb_acme_app_pr5_main");
    expect(url.password).toMatch(/^[a-f0-9]{48}$/);
    expect(url.password).not.toBe(PW);
    expect(url.host).toBe("reviewbot-postgresql:5432");
    expect(url.pathname).toBe("/rb_acme_app_pr5_main");
    expect(() => t.servers.url("postgresql", "rb_other_pr1_main")).toThrow(/was not made by this run/);
    expect(t.servers.views()[0]).toMatchObject({ state: "running", databases: ["rb_acme_app_pr5_main"] });
  });

  it("drops the database with its role; stops the server only after idleMinutes without one; 0 keeps it running", async () => {
    const t = setup({ idleMinutes: 30 });
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    await t.servers.drop("postgresql", "rb_x_pr1_main");
    expect(t.sql.slice(-dropped("rb_x_pr1_main").length)).toEqual(dropped("rb_x_pr1_main"));
    expect(t.wanted().wanted).toBe(true);
    t.advance(29 * 60_000);
    t.servers.writeWanted();
    expect(t.wanted().wanted).toBe(true);
    t.advance(2 * 60_000);
    t.servers.writeWanted();
    expect(t.wanted().wanted).toBe(false);

    const keep = setup({ idleMinutes: 0 });
    await keep.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    await keep.servers.drop("postgresql", "rb_x_pr1_main");
    keep.advance(24 * 60 * 60_000);
    keep.servers.writeWanted();
    expect(keep.wanted().wanted).toBe(true);
  });

  it("a server that went away is asked for again once, instead of failing with a bare connection error", async () => {
    const t = setup();
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    t.failCreateTimes(1);
    await t.servers.create("postgresql", "rb_x_pr2_main", signal, () => undefined);
    expect(t.sql.filter((s) => s.includes("select 1"))).toHaveLength(2);
    expect(t.sql).toContain("reviewbot-postgresql CREATE DATABASE rb_x_pr2_main OWNER rb_x_pr2_main;");
  });

  it("says what the server is doing while it starts, and fails clearly when it cannot", async () => {
    const t = setup({ status: "downloading" });
    t.report("downloading", { step: "downloading the image: 40 MB of 92 MB" });
    const progress: string[] = [];
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, (p) => {
      progress.push(p);
      t.report("running");
    });
    expect(progress[0]).toBe("PostgreSQL: downloading the image: 40 MB of 92 MB");

    const broken = setup({ status: "error" });
    broken.report("error", { error: "no space left on device" });
    await expect(broken.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined)).rejects.toThrow("PostgreSQL did not start: no space left on device");

    const noUpdater = setup({ status: null });
    await expect(noUpdater.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined)).rejects.toThrow(/the updater does not report/);
  });

  it("createDatabases: the role gets CREATEDB, its databases are fenced off every second while it lives, and not after", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined, { createDatabases: true });
      expect(t.sql.slice(2)).toEqual(created("rb_x_pr1_main", "CREATEDB"));
      const fences = () => t.sql.filter((s) => s.includes("REVOKE ALL ON DATABASE %I FROM PUBLIC CASCADE")).length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fences()).toBe(3);
      // It covers the live runs' roles by name.
      expect(t.sql.filter((s) => s.includes("WHERE r.rolname IN ('rb_x_pr1_main') LOOP"))).toHaveLength(3);
      // The fence goes to the admin connection, never to the run's role.
      expect(t.admins.every((a) => a.password === PW)).toBe(true);
      await t.servers.drop("postgresql", "rb_x_pr1_main");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fences()).toBe(3);
      expect(t.sql.slice(-dropped("rb_x_pr1_main").length)).toEqual(dropped("rb_x_pr1_main"));

      // Without the option: no CREATEDB and no fence.
      const plain = setup();
      await plain.servers.create("postgresql", "rb_x_pr2_main", signal, () => undefined);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(plain.sql.some((s) => s.includes("FROM PUBLIC CASCADE"))).toBe(false);
      expect(plain.sql.some((s) => / CREATEDB /.test(s))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to stop a server a running check uses; stops it otherwise", async () => {
    const t = setup();
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    expect(() => t.servers.stopNow("postgresql")).toThrow(/in use by 1 database/);
    await t.servers.drop("postgresql", "rb_x_pr1_main");
    t.servers.stopNow("postgresql");
    expect(t.wanted().wanted).toBe(false);
  });

  it("a server running with other memory than set is let go once no run uses it, so the next run gets the new memory", async () => {
    const t = setup();
    t.report("running", { memoryMb: 512 });
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    t.servers.writeWanted();
    // A run uses it: it stays.
    expect(t.wanted().wanted).toBe(true);
    await t.servers.drop("postgresql", "rb_x_pr1_main");
    t.servers.writeWanted();
    expect(t.wanted().wanted).toBe(false);
    // Gone: wanted again (within its idle time), now made with the memory set.
    t.report("absent");
    t.servers.writeWanted();
    expect(t.wanted()).toMatchObject({ wanted: true, memoryMb: 1024 });
    // Running with the memory set (or from an updater that does not report it): left alone.
    t.report("running", { memoryMb: 1024 });
    t.servers.writeWanted();
    expect(t.wanted().wanted).toBe(true);
    t.report("running");
    t.servers.writeWanted();
    expect(t.wanted().wanted).toBe(true);
  });

  it("at start drops the rb_ databases and roles runs left behind, and nothing else", async () => {
    const t = setup();
    await t.servers.dropLeftovers();
    // dropSql: with the databases each role made, found by owner.
    expect(t.sql.slice(1)).toEqual([...dropped("rb_acme_app_pr1_main"), ...dropped("rb_acme_app_pr2_e2e_main")]);
    const stopped = setup({ status: "absent" });
    await stopped.servers.dropLeftovers();
    expect(stopped.sql).toEqual([]);
  });

  it("at start a leftover that cannot be dropped does not keep the others", async () => {
    const t = setup({ failDropOf: "rb_acme_app_pr1_main" });
    await t.servers.dropLeftovers();
    expect(t.sql.slice(1)).toEqual(dropped("rb_acme_app_pr2_e2e_main"));
  });

  it("a run that starts while the leftovers are dropped makes its database after them, and keeps it", async () => {
    // The leftover rb_acme_app_pr2_e2e_main is being dropped when the run of #2 starts again.
    const name = "rb_acme_app_pr2_e2e_main";
    let release = () => undefined as void;
    let held = () => undefined as void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const t = setup({ holdDropOf: { name, until: new Promise<void>((resolve) => (release = resolve)), held } });
    t.servers.start();
    await isHeld;
    const creating = t.servers.create("postgresql", name, signal, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await creating;
    t.servers.stop();
    const last = t.sql.filter((line) => line.includes(name)).at(-1);
    expect(last).toBe(`reviewbot-postgresql REVOKE ALL ON DATABASE ${name} FROM PUBLIC;`);
  });

  it("a cancelled run does not wait for a drop of leftovers that hangs", async () => {
    let held = () => undefined as void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const t = setup({ holdDropOf: { name: "rb_acme_app_pr1_main", until: new Promise<void>(() => undefined), held } });
    t.servers.start();
    await isHeld;
    const cancel = new AbortController();
    const creating = t.servers.create("postgresql", "rb_acme_app_pr9_main", cancel.signal, () => undefined);
    cancel.abort(new Error("cancelled"));
    await expect(creating).rejects.toThrow("cancelled");
    t.servers.stop();
  });

  it("drops a run's database while its server runs, even after another run failed to start; says so when there is none", async () => {
    const own = setup({ external: "postgresql://me:pw@db.internal:5433/postgres", status: null });
    await own.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    own.failCreateTimes(1);
    own.failSelectTimes(1);
    await expect(own.servers.create("postgresql", "rb_x_pr2_main", signal, () => undefined)).rejects.toThrow();
    expect(await own.servers.drop("postgresql", "rb_x_pr1_main")).toBe(true);
    expect(own.sql.slice(-dropped("rb_x_pr1_main").length)).toEqual(dropped("rb_x_pr1_main", "db.internal"));

    const t = setup();
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    t.report("absent");
    const before = t.sql.length;
    expect(await t.servers.drop("postgresql", "rb_x_pr1_main")).toBe(false);
    expect(t.sql.length).toBe(before);
  });

  it("a server of your own (REVIEWBOT_POSTGRESQL_URL): nothing is started or stopped; the stages get a role of their own, never your admin", async () => {
    const t = setup({ external: "postgresql://me:secret-admin@db.internal:5433/postgres", status: null });
    await t.servers.create("postgresql", "rb_x_pr1_main", signal, () => undefined);
    expect(t.sql[0]).toBe("db.internal select 1;");
    expect(t.sql.slice(1)).toEqual(created("rb_x_pr1_main").map((s) => s.replace("reviewbot-postgresql", "db.internal")));
    expect(t.admins.every((a) => a.url === "postgresql://me@db.internal:5433/postgres" && a.password === "secret-admin")).toBe(true);
    const url = t.servers.url("postgresql", "rb_x_pr1_main");
    expect(url).toMatch(/^postgresql:\/\/rb_x_pr1_main:[a-f0-9]{48}@db\.internal:5433\/rb_x_pr1_main$/);
    expect(url).not.toContain("secret-admin");
    expect(url).not.toContain("me:");
    expect(t.servers.views()[0].state).toBe("external");
    // Dropped there too, with the databases its role made.
    await t.servers.drop("postgresql", "rb_x_pr1_main");
    expect(t.sql.slice(-dropped("rb_x_pr1_main").length)).toEqual(dropped("rb_x_pr1_main", "db.internal"));
  });
});

describe("databases in the admin API (UI and MCP)", () => {
  async function admin(files: Record<string, string> = {}) {
    const { Admin } = await import("../src/admin.js");
    const { KeyStore } = await import("../src/ai/keys.js");
    const { RunStore } = await import("../src/core/runs.js");
    const { Updater } = await import("../src/updater/channel.js");
    const dir = mkdtempSync(path.join(os.tmpdir(), "rb-db-admin-"));
    const config = new ConfigStore(path.join(dir, "config.json"));
    const reads: string[] = [];
    const a = new Admin(
      config,
      {} as never,
      new RunStore(path.join(dir, "runs"), path.join(dir, "logs")),
      new KeyStore(path.join(dir, "ai-keys.json")),
      new Updater(path.join(dir, "updater"), config),
      null,
      async (repo, ref, file) => {
        reads.push(`${repo}@${ref}:${file}`);
        return files[file] ?? null;
      }
    );
    a.addRepo({ repo: "acme/app", baseBranch: "develop", stages: [{ id: "unit", kind: "command", steps: [{ name: "x", run: "true" }] }] });
    return { a, config, reads };
  }

  it("a partial settings change keeps the other database fields", async () => {
    const { a } = await admin();
    expect(a.updateSettings({ databases: { postgresql: { idleMinutes: 5 } } }).databases).toEqual({ postgresql: { idleMinutes: 5, memoryMb: 1024 } });
    expect(a.updateSettings({ databases: { postgresql: { memoryMb: 4096 } } }).databases).toEqual({ postgresql: { idleMinutes: 5, memoryMb: 4096 } });
    expect(() => a.updateSettings({ databases: { postgresql: { memoryMb: 1 } } })).toThrow();
  });

  it("detect reads the base branch and changes nothing; set_databases applies, validated with the stages", async () => {
    const { a, reads } = await admin({ "prisma/schema.prisma": 'datasource db { provider = "postgresql"\n url = env("DATABASE_URL") }' });
    const detected = await a.detectDatabases("acme/app");
    expect(reads).toContain("acme/app@develop:prisma/schema.prisma");
    expect(detected.found).toMatchObject([{ id: "main", kind: "postgresql", env: ["DATABASE_URL"] }]);
    expect(a.getRepo("acme/app").databases).toEqual([]);
    a.setDatabases("acme/app", [{ id: "main", kind: "postgresql", env: ["DATABASE_URL"] }]);
    expect(a.getRepo("acme/app").databases).toEqual([{ id: "main", kind: "postgresql", env: ["DATABASE_URL"] }]);
    // A stage that names a database that is then removed: the whole change is refused.
    a.upsertStage("acme/app", { id: "unit", kind: "command", databases: { main: "own" }, steps: [{ name: "x", run: "true" }] });
    expect(() => a.setDatabases("acme/app", [])).toThrow(/names database "main", which does not exist/);
    expect(() => a.setDatabases("acme/app", [{ id: "x", kind: "postgresql", env: [] }])).toThrow();
    // createDatabases: off unless set, kept when set, a boolean only.
    a.setDatabases("acme/app", [{ id: "main", kind: "postgresql", env: ["DATABASE_URL"], createDatabases: true }]);
    expect(a.getRepo("acme/app").databases).toEqual([{ id: "main", kind: "postgresql", env: ["DATABASE_URL"], createDatabases: true }]);
    expect(() => a.setDatabases("acme/app", [{ id: "main", kind: "postgresql", env: ["DATABASE_URL"], createDatabases: "yes" as never }])).toThrow();
  });

  it("stopping a server needs databases to be available and a known kind", async () => {
    const { a } = await admin();
    expect(() => a.stopDatabaseServer("oracle")).toThrow(/unknown database type/);
    expect(() => a.stopDatabaseServer("postgresql")).toThrow(/not available/);
    expect(a.listDatabaseServers()).toEqual([]);
  });
});
