import { existsSync, readFileSync, rmSync } from "node:fs";
import { readJson, writeFileAtomic } from "../util.js";

/**
 * Helper mode: any ReviewBot can work as a helper of another one. The main ReviewBot's Add helper
 * dialog makes a **helper key**: one line with its helper port's address, its certificate's
 * fingerprint and a one-time pairing code. Pasted into Settings → Work as a helper (or passed to
 * install-reviewbot.ps1, which sets REVIEWBOT_HELPER_KEY), it puts this ReviewBot in helper mode:
 * /data/helper-mode.json. In helper mode ReviewBot checks no pull requests of its own; it pairs
 * with the main one and runs the stages that one sends (src/helpers/agent.ts), following its version.
 * Leaving helper mode deletes the file and the pairing; the configuration stays as it was.
 *
 * Switching restarts the process (the container's restart policy starts it again in the other mode).
 */

export const HELPER_KEY_PREFIX = "rbh1.";

export type HelperKey = { server: string; fingerprint: string; code: string };

const SERVER = /^https:\/\/[A-Za-z0-9.\-[\]:]+(:\d{1,5})?$/;
const FINGERPRINT = /^([A-F0-9]{2}:){31}[A-F0-9]{2}$/;
const CODE = /^RB[A-Z0-9]-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

/** Throws when a value would not work (or could carry anything else). */
export function checkHelperKey(key: HelperKey): HelperKey {
  const server = key.server.replace(/\/$/, "");
  if (!SERVER.test(server)) throw new Error("The helper key's address is not https://<address>:<port>");
  if (!FINGERPRINT.test(key.fingerprint)) throw new Error("The helper key's certificate fingerprint is malformed");
  if (!CODE.test(key.code)) throw new Error("The helper key's pairing code is malformed");
  return { server, fingerprint: key.fingerprint, code: key.code };
}

/** `rbh1.` + base64url of `server fingerprint-without-colons code`. */
export function encodeHelperKey(raw: HelperKey): string {
  const key = checkHelperKey(raw);
  return HELPER_KEY_PREFIX + Buffer.from(`${key.server} ${key.fingerprint.replace(/:/g, "")} ${key.code}`, "utf8").toString("base64url");
}

/** The key's parts; throws with what is wrong when it is not a helper key. */
export function decodeHelperKey(text: string): HelperKey {
  const value = text.trim();
  if (!value.startsWith(HELPER_KEY_PREFIX) || !/^[A-Za-z0-9_-]{20,600}$/.test(value.slice(HELPER_KEY_PREFIX.length))) {
    throw new Error("Not a helper key: copy it from the main ReviewBot (Helpers → Add helper); it starts with rbh1.");
  }
  const parts = Buffer.from(value.slice(HELPER_KEY_PREFIX.length), "base64url").toString("utf8").split(" ");
  if (parts.length !== 3 || !/^[A-F0-9]{64}$/.test(parts[1])) throw new Error("The helper key is damaged: copy it again");
  return checkHelperKey({ server: parts[0], fingerprint: parts[1].match(/../g)!.join(":"), code: parts[2] });
}

/** /data/helper-mode.json: present = this ReviewBot works as a helper. */
/**
 * `spareCode`: a newer key's code of the same main ReviewBot (the installer run again), used only if the
 * main ReviewBot turns down the pairing before `spareUntil` (ms). A code pairs only for 15 minutes, and
 * a removed helper hears so within seconds of starting, so the spare is good for that window only.
 */
export type HelperMode = HelperKey & { since: string; spareCode?: string; spareUntil?: number };

/**
 * How long a spare code is tried, from this start. A code pairs for 15 minutes from when Add helper made
 * it, and the installer may have run for a while before this start: a spare tried late is turned down
 * (403) and the helper says it needs a new key, as it would without one.
 */
export const SPARE_MS = 14 * 60_000;

export function readHelperMode(file: string): HelperMode | null {
  try {
    const stored = readJson<HelperMode>(file);
    if (!stored) return null;
    const spare = typeof stored.spareCode === "string" && CODE.test(stored.spareCode) && typeof stored.spareUntil === "number" ? { spareCode: stored.spareCode, spareUntil: stored.spareUntil } : {};
    return { ...checkHelperKey(stored), since: typeof stored.since === "string" ? stored.since : "", ...spare };
  } catch {
    return null;
  }
}

export function writeHelperMode(file: string, key: HelperKey, now = new Date(), spare?: { code: string; until: number }): HelperMode {
  const since = Number.isNaN(now.getTime()) ? new Date() : now;
  const mode = { ...checkHelperKey(key), since: since.toISOString(), ...(spare && CODE.test(spare.code) ? { spareCode: spare.code, spareUntil: spare.until } : {}) };
  writeFileAtomic(file, `${JSON.stringify(mode, null, 2)}\n`, 0o600);
  return mode;
}

/**
 * The mode this process starts in. A REVIEWBOT_HELPER_KEY (set by the installer) turns helper mode on
 * once: not when its code was used or given up already (`spentFile`), so leaving helper mode sticks.
 */
export function startMode(files: { mode: string; spent: string; state?: string }, envKey: string | undefined, log: (text: string) => void, now: () => number = Date.now): HelperMode | null {
  const mode = readHelperMode(files.mode);
  if (!envKey?.trim()) return mode;
  let key: HelperKey;
  try {
    key = decodeHelperKey(envKey);
  } catch (error) {
    log(`REVIEWBOT_HELPER_KEY is ignored: ${(error as Error).message}`);
    return mode;
  }
  // The installer's key stays in the environment: it is taken once. A key taken before, the one it works
  // with, or one used or given up changes nothing (so a key pasted in Settings later is never overridden).
  const taken = `${files.mode}.env-keys`;
  if (mode?.code === key.code || spentCodes(files.spent).has(key.code) || spentCodes(taken).has(key.code)) return mode;
  // A key of the main ReviewBot it is paired with already (the installer run again to change something):
  // the pairing stays, so the main ReviewBot does not list this computer twice. The new code is kept as a
  // spare for the next minutes: if the main ReviewBot removed this helper meanwhile, it says so at the first
  // reports, and the helper joins again with that code while it still pairs.
  if (mode && files.state && existsSync(files.state) && mode.server === key.server && mode.fingerprint === key.fingerprint) {
    log(`REVIEWBOT_HELPER_KEY: a new key of ${key.server}, which this helper is paired with already: the pairing stays (if the main ReviewBot turns it down in the next minutes, the new key joins again)`);
    spendCode(taken, key.code);
    return writeHelperMode(files.mode, mode, new Date(mode.since || Date.now()), { code: key.code, until: now() + SPARE_MS });
  }
  // A new key (the installer run again with it): it joins with that one (the agent pairs again for a new code).
  log(`REVIEWBOT_HELPER_KEY: this ReviewBot works as a helper of ${key.server}`);
  spendCode(taken, key.code);
  return writeHelperMode(files.mode, key);
}

/** Every pairing code this ReviewBot used or gave up, one per line (src/helpers/agent.ts adds the ones it pairs with). */
export function spentCodes(file: string): Set<string> {
  try {
    return new Set(readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Codes kept: far more than a machine is ever paired with. */
const SPENT_KEPT = 200;

export function spendCode(file: string, code: string): void {
  const all = [...spentCodes(file)].filter((c) => c !== code);
  all.push(code);
  writeFileAtomic(file, `${all.slice(-SPENT_KEPT).join("\n")}\n`, 0o600);
}

/** Leaves helper mode: the mode file and the pairing go; its code counts as used. */
export function leaveHelperMode(files: { mode: string; state: string; spent: string }): void {
  const mode = readHelperMode(files.mode);
  if (mode) spendCode(files.spent, mode.code);
  rmSync(files.mode, { force: true });
  rmSync(files.state, { force: true });
}
