import { DATABASE_KINDS, type Database, type DatabaseKind } from "../config/schema.js";

/**
 * "Detect" (Repository → Pipeline → Databases, MCP `detect_databases`): which databases a project
 * needs, read from its files on the base branch and from its env in ReviewBot. It only suggests;
 * nothing changes until a person applies it (or an agent sets the databases itself).
 */

export type DetectedDatabase = {
  id: string;
  /** A kind ReviewBot can make, or null (e.g. Redis): shown, not applicable yet. */
  kind: DatabaseKind | null;
  /** What it is, for people: "PostgreSQL", "Redis". */
  label: string;
  env: string[];
  /** Where it was found, e.g. `prisma/schema.prisma: provider "postgresql"`. */
  source: string;
};

/** Reads a file of the repository; null when there is none. */
export type ReadFile = (path: string) => Promise<string | null>;

const LABELS: Record<string, string> = { postgresql: "PostgreSQL", mysql: "MySQL", mongodb: "MongoDB", redis: "Redis", sqlserver: "SQL Server", sqlite: "SQLite" };
const ENV_FILES = [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.test"];
const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];

const supported = (kind: string): DatabaseKind | null => ((DATABASE_KINDS as readonly string[]).includes(kind) ? (kind as DatabaseKind) : null);
const label = (kind: string) => LABELS[kind] ?? kind;

/** The kind a connection URL is for, from its scheme. */
export function urlKind(value: string): string | null {
  const scheme = /^\s*["']?([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
  if (!scheme) return null;
  if (scheme === "postgres" || scheme === "postgresql") return "postgresql";
  if (scheme === "mysql" || scheme === "mariadb") return "mysql";
  if (scheme.startsWith("mongodb")) return "mongodb";
  if (scheme === "redis" || scheme === "rediss") return "redis";
  return null;
}

/** An id from a variable name: DATABASE_URL → main, ANALYTICS_DATABASE_URL → analytics. */
export function idFromVariable(name: string): string {
  const stem = name
    .toLowerCase()
    .replace(/_?(database|db)?_?(url|uri|dsn)$/, "")
    .replace(/_?(database|db)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return stem && stem !== "direct" ? stem.slice(0, 40) : "main";
}

/** `datasource` blocks of a Prisma schema: the provider and the variables of its URLs. */
export function parsePrisma(schema: string): { provider: string; env: string[] }[] {
  const out: { provider: string; env: string[] }[] = [];
  for (const block of schema.matchAll(/datasource\s+\w+\s*\{([^}]*)\}/g)) {
    const body = block[1];
    const provider = /provider\s*=\s*"([^"]+)"/.exec(body)?.[1]?.toLowerCase() ?? "";
    // url and directUrl point at the database the stages use; shadowDatabaseUrl is another one (migrate dev only).
    const env = [...body.matchAll(/\b(url|directUrl)\s*=\s*env\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g)].map((m) => m[2]);
    out.push({ provider: provider === "postgres" ? "postgresql" : provider, env });
  }
  return out;
}

/** KEY=VALUE lines (comments, `export` and quotes allowed). */
export function parseEnvFile(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) out.push([m[1], m[2].trim().replace(/^(["'])(.*)\1$/, "$2")]);
  }
  return out;
}

/** Services of a compose file whose image is a database: name and kind (a rough read, no YAML parser). */
export function parseCompose(text: string): { service: string; kind: string }[] {
  const out: { service: string; kind: string }[] = [];
  let service = "";
  let inServices = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^services:\s*$/.test(line)) inServices = true;
    else if (/^\S/.test(line)) inServices = false;
    if (!inServices) continue;
    const name = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line)?.[1];
    if (name) service = name;
    const image = /^\s+image:\s*["']?([^"'\s]+)/.exec(line)?.[1]?.toLowerCase();
    if (!image || !service) continue;
    const base = image.split("/").pop()!.split(":")[0];
    const kind = base.startsWith("postgres") || base.startsWith("postgis") ? "postgresql" : base === "mysql" || base === "mariadb" ? "mysql" : base.startsWith("mongo") ? "mongodb" : base.startsWith("redis") || base === "valkey" ? "redis" : null;
    if (kind) out.push({ service, kind });
  }
  return out;
}

/** A URL's database: host and path, so two variables that point at one database are one. */
const target = (value: string) => {
  try {
    const u = new URL(value);
    return `${u.hostname}:${u.port}${u.pathname}`;
  } catch {
    return value;
  }
};

/**
 * What the project needs. Prisma first (it names its variables), then env files and ReviewBot's
 * env for this repository (variables with a database URL; two that point at one database are one),
 * then compose services that none of those covered. Ids are unique; databases already configured
 * (`current`) are left out.
 */
export async function detectDatabases(read: ReadFile, repoEnv: Record<string, string>, current: readonly Database[] = []): Promise<DetectedDatabase[]> {
  const found: DetectedDatabase[] = [];
  const taken = new Set(current.flatMap((d) => d.env));
  const add = (d: DetectedDatabase) => {
    d.env = d.env.filter((v) => !taken.has(v));
    if (!d.env.length && d.kind) return;
    let id = d.id;
    for (let n = 2; found.some((x) => x.id === id) || current.some((x) => x.id === id); n++) id = `${d.id}-${n}`;
    d.env.forEach((v) => taken.add(v));
    found.push({ ...d, id });
  };

  const packageJson = await read("package.json");
  let prismaPath = "prisma/schema.prisma";
  try {
    const custom = (JSON.parse(packageJson ?? "{}") as { prisma?: { schema?: unknown } }).prisma?.schema;
    if (typeof custom === "string" && /^[\w./-]+\.prisma$/.test(custom)) prismaPath = custom.replace(/^\.\//, "");
  } catch {
    // Not JSON: the default path.
  }
  const prisma = await read(prismaPath);
  for (const ds of prisma ? parsePrisma(prisma) : []) {
    if (!ds.env.length || ds.provider === "sqlite") continue;
    add({ id: "main", kind: supported(ds.provider), label: label(ds.provider), env: ds.env, source: `${prismaPath}: provider "${ds.provider}"` });
  }

  const sources: { name: string; vars: [string, string][] }[] = [];
  for (const file of ENV_FILES) {
    const text = await read(file);
    if (text) sources.push({ name: file, vars: parseEnvFile(text) });
  }
  sources.push({ name: "the repository env in ReviewBot", vars: Object.entries(repoEnv) });
  for (const { name, vars } of sources) {
    const groups = new Map<string, { kind: string; env: string[] }>();
    for (const [key, value] of vars) {
      const kind = urlKind(value);
      if (!kind || taken.has(key)) continue;
      const g = groups.get(`${kind} ${target(value)}`) ?? { kind, env: [] };
      g.env.push(key);
      groups.set(`${kind} ${target(value)}`, g);
    }
    for (const g of groups.values()) add({ id: idFromVariable(g.env[0]), kind: supported(g.kind), label: label(g.kind), env: g.env, source: `${name}: ${g.env.join(", ")}` });
  }

  for (const file of COMPOSE_FILES) {
    const text = await read(file);
    if (!text) continue;
    for (const { service, kind } of parseCompose(text)) {
      if (found.some((d) => (d.kind ?? d.label.toLowerCase()) === kind || d.label === label(kind))) continue;
      add({ id: service.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 40) || "main", kind: supported(kind), label: label(kind), env: kind === "postgresql" ? ["DATABASE_URL"] : [], source: `${file}: service ${service} (its variable is a guess)` });
    }
    break;
  }
  return found;
}
