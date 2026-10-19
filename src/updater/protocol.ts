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
 * - `status.json` (updater → bot): what runs, what is available, what it is doing, and when it last
 *   wrote (its heartbeat);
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

export const requestFile = (id: string, action: UpdaterAction) => `${id} ${action}\n`;

export function parseRequest(raw: string | null): { id: string; action: UpdaterAction } | null {
  const match = /^([a-f0-9]{1,40}) (check|update)\s*$/.exec((raw ?? "").split("\n")[0] + "\n");
  return match ? { id: match[1], action: match[2] as UpdaterAction } : null;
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
