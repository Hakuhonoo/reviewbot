import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { updatesSchema, type Updates } from "../config/schema.js";

/**
 * The files ReviewBot and the updater (`reviewbot updater`, its own container with the Docker
 * socket) exchange in the volume both mount: `/updater` in the bot, root-only like `/data`, so pull
 * request code cannot read or forge them; `/state` in the updater.
 *
 * - `settings.json` (bot → updater): the `updates` settings, read on every tick;
 * - `request` (bot → updater): `<id> check|update`, removed by the updater once read;
 * - `status.json` (updater → bot): what runs, what is available, what it is doing (and the step
 *   of a long pull or switch), and when it last wrote (its heartbeat, also during those steps);
 * - `log.jsonl` (updater → bot): its events, a few hundred lines at most.
 *
 * Each side treats what the other wrote as data: parsed with a schema, size-bounded.
 */

export const FILES = { settings: "settings.json", request: "request", status: "status.json", log: "log.jsonl" } as const;

/** Longest text the updater writes in a field; the readers below accept a little more. */
export const MAX_TEXT = 400;
const MAX_FILE = 256 * 1024;

const text = (max: number) => z.string().max(max).catch("");
const image = z.object({ id: text(100), version: text(100) }).catch({ id: "", version: "" });

export const UPDATER_STATES = ["starting", "idle", "checking", "waiting-window", "waiting-idle", "updating", "error"] as const;
export type UpdaterStateName = (typeof UPDATER_STATES)[number];

export const updaterStatusSchema = z.object({
  updatedAt: text(40),
  image: text(300),
  state: z.enum(UPDATER_STATES).catch("idle"),
  current: image,
  latest: image,
  lastCheckAt: text(40),
  lastCheckOk: z.boolean().catch(false),
  waitingSince: text(40),
  deadline: text(40),
  lastError: text(500),
  handled: text(40),
  /** What a long step is doing right now (downloading, starting the new version), for the admin UI. */
  step: text(200),
});

export type UpdaterStatus = z.infer<typeof updaterStatusSchema>;

const logEntrySchema = z.object({ at: text(40), level: z.enum(["info", "ok", "error"]).catch("info"), text: text(500) });
export type UpdaterLogEntry = z.infer<typeof logEntrySchema>;

export type UpdaterAction = "check" | "update";

/** Reads a small file whole, or its last MAX_FILE bytes; null when it does not exist. */
export function readTail(file: string): string | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_FILE);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function parseStatus(raw: string | null): UpdaterStatus | null {
  if (!raw) return null;
  try {
    const result = updaterStatusSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** The last `limit` well-formed entries, newest first; broken lines are skipped. */
export function parseLog(raw: string | null, limit = 100): UpdaterLogEntry[] {
  if (!raw) return [];
  const entries: UpdaterLogEntry[] = [];
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const result = logEntrySchema.safeParse(JSON.parse(line));
      if (result.success) entries.push(result.data);
    } catch {
      // A line cut by the size bound, or written half: skip it.
    }
  }
  return entries;
}

/** The settings, as ReviewBot hands them over. */
export const settingsFile = (updates: Updates) => `${JSON.stringify(updates, null, 2)}\n`;

/** The settings the updater reads; null when the file is missing or not valid. */
export function parseSettings(raw: string | null): Updates | null {
  if (!raw) return null;
  try {
    const result = updatesSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * `at`: when the bot asked (ms), so an updater that starts much later drops it. It goes on a second
 * line: an older updater reads only the first, so it still takes the request.
 */
export const requestFile = (id: string, action: UpdaterAction, at?: number) => `${id} ${action}\n${at !== undefined ? `${Math.round(at)}\n` : ""}`;

/** `at` is null for a request without a time (written by an older bot). */
export function parseRequest(raw: string | null): { id: string; action: UpdaterAction; at: number | null } | null {
  const lines = (raw ?? "").split("\n");
  const match = /^([a-f0-9]{1,40}) (check|update)\s*$/.exec(lines[0] + "\n");
  if (!match) return null;
  const at = /^\d{1,15}$/.test((lines[1] ?? "").trim()) ? Number(lines[1].trim()) : null;
  return { id: match[1], action: match[2] as UpdaterAction, at };
}

/** Whether `at` (UTC) is inside `HH:MM-HH:MM`; an empty window is always open. It may cross midnight. */
export function inWindow(window: string, at: Date): boolean {
  const match = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(window);
  if (!match) return true;
  const [start, end] = [Number(match[1]) * 60 + Number(match[2]), Number(match[3]) * 60 + Number(match[4])];
  if (start === end) return true;
  const now = at.getUTCHours() * 60 + at.getUTCMinutes();
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

/**
 * Database servers (Settings → Databases), also through the shared volume:
 *
 * - `databases.json` (bot → updater): which servers ReviewBot wants running, and their memory;
 * - `databases-status.json` (updater → bot): what each server is doing.
 *
 * The updater starts only the kinds below, from these fixed images: nothing in the files names an
 * image, a command or a mount. A server joins the bot's networks under its `host` name, keeps its
 * data in memory (tmpfs) and is removed when no longer wanted.
 */
export const DATABASE_SERVERS = {
  postgresql: { label: "PostgreSQL", version: "16", image: "postgres", tag: "16-alpine", host: "reviewbot-postgresql", port: 5432, user: "reviewbot" },
} as const;
export type DatabaseServerKind = keyof typeof DATABASE_SERVERS;
export const DATABASE_SERVER_KINDS = Object.keys(DATABASE_SERVERS) as DatabaseServerKind[];

export const DATABASE_FILES = { wanted: "databases.json", status: "databases-status.json" } as const;

/**
 * `password`: the server's admin password, random, made and kept by the bot (/data); only the bot
 * uses it. Pull request code gets a role of its own per database, never this account.
 */
const wantedServerSchema = z.object({ wanted: z.boolean(), memoryMb: z.number().int().min(256).max(65_536), password: z.string().regex(/^[a-f0-9]{32,128}$/) });
export type WantedServer = z.infer<typeof wantedServerSchema>;
export type WantedServers = Partial<Record<DatabaseServerKind, WantedServer>>;

export const SERVER_STATES = ["absent", "downloading", "starting", "running", "stopping", "error"] as const;
export type ServerStateName = (typeof SERVER_STATES)[number];
const serverStatusSchema = z.object({
  /** `absent`: no container; `downloaded` says whether its image is already there. */
  state: z.enum(SERVER_STATES).catch("absent"),
  downloaded: z.boolean().catch(false),
  /** Bytes of the image once downloaded. */
  imageSize: z.number().int().min(0).catch(0),
  /** The memory a running server has (MB); none when it does not run, or from an older updater. */
  memoryMb: z.number().int().min(0).optional().catch(undefined),
  step: text(200),
  error: text(500),
});
export type ServerStatus = z.infer<typeof serverStatusSchema>;
export type ServerStatuses = { updatedAt: string; servers: Partial<Record<DatabaseServerKind, ServerStatus>> };

export const wantedFile = (wanted: WantedServers) => `${JSON.stringify(wanted)}\n`;

/** What ReviewBot wants; unknown kinds and broken entries are dropped. */
export function parseWanted(raw: string | null): WantedServers {
  const out: WantedServers = {};
  if (!raw) return out;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    for (const kind of DATABASE_SERVER_KINDS) {
      const result = wantedServerSchema.safeParse(value?.[kind]);
      if (result.success) out[kind] = result.data;
    }
  } catch {
    // Not JSON: nothing is wanted.
  }
  return out;
}

export const serverStatusFile = (statuses: ServerStatuses) => `${JSON.stringify(statuses)}\n`;

export function parseServerStatuses(raw: string | null): ServerStatuses | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { updatedAt?: unknown; servers?: Record<string, unknown> };
    const servers: ServerStatuses["servers"] = {};
    for (const kind of DATABASE_SERVER_KINDS) {
      const result = serverStatusSchema.safeParse(value?.servers?.[kind]);
      if (result.success) servers[kind] = result.data;
    }
    return { updatedAt: typeof value?.updatedAt === "string" ? value.updatedAt.slice(0, 40) : "", servers };
  } catch {
    return null;
  }
}
