import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

export function log(message: string): void {
  console.log(`[reviewbot ${new Date().toISOString()}] ${message}`);
}

/**
 * Writes a file so readers never see half of it (temp file + rename). The data reaches the disk
 * before the rename, so a power cut leaves the old file or the new one, never an empty one; a
 * failed write (a full disk) leaves no temp file behind.
 */
export function writeFileAtomic(file: string, content: string, mode = 0o600): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = openSync(tmp, "w", mode);
    try {
      const data = Buffer.from(content);
      for (let at = 0; at < data.length; ) at += writeSync(fd, data, at, data.length - at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Terminal escape sequences: colors and cursor moves (CSI), titles and links (OSC), and the short ones. */
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
/** An escape sequence cut off at the end of a chunk of output. */
const ANSI_START = /\u001b(?:\[[0-?]*[ -/]*|\][^\u0007\u001b]*\u001b?)?$/;

/** Text without terminal escape sequences (test runners color their output even into a file). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Output that arrives in chunks without escape sequences: the start of one cut off at a chunk's end
 * is held back until the next chunk (at most 256 characters of it, which no real sequence needs).
 */
export function ansiStripper(): (chunk: string) => string {
  let held = "";
  return (chunk) => {
    const text = held + chunk;
    const cut = ANSI_START.exec(text);
    held = cut && text.length - cut.index <= 256 ? text.slice(cut.index) : "";
    return stripAnsi(held ? text.slice(0, text.length - held.length) : text);
  };
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Runs `fn` after every earlier call with the same key has settled (in call order); calls with other
 * keys run alongside. A failure is passed to its caller only and does not stop the next call.
 */
const locks = new Map<string, Promise<unknown>>();
export function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const tail = next.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return next;
}

export const shortSha = (sha: string) => sha.slice(0, 7);

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/** Keeps a commit status description within GitHub's 140 characters. */
export function statusDescription(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= 140 ? oneLine : `${oneLine.slice(0, 137)}...`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
