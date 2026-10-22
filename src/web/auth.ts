import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { errorMessage, log, readJson, writeFileAtomic } from "../util.js";

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key))));

export const DEFAULT_PASSWORD = "admin";
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const KEY_LENGTH = 64;

type PasswordFile = { scheme: "scrypt"; N: number; r: number; p: number; salt: string; hash: string; changedAt: string };

/**
 * The admin password, stored as a scrypt hash in the data volume. No file means the default
 * password `admin`: deleting the file (or `reviewbot reset-password`) resets it. Changing or resetting
 * it ends every session.
 */
export class PasswordStore {
  constructor(private readonly file: string) {}

  isDefault(): boolean {
    return !existsSync(this.file);
  }

  /** Changes whenever the password does; sessions remember it. */
  version(): string {
    try {
      return `${statSync(this.file).mtimeMs}`;
    } catch {
      return "default";
    }
  }

  async verify(password: string): Promise<boolean> {
    const stored = readJson<PasswordFile>(this.file);
    if (!stored) return safeEqual(Buffer.from(password), Buffer.from(DEFAULT_PASSWORD));
    const key = await scrypt(password, Buffer.from(stored.salt, "base64"), KEY_LENGTH, { N: stored.N, r: stored.r, p: stored.p, maxmem: SCRYPT.maxmem });
    return safeEqual(key, Buffer.from(stored.hash, "base64"));
  }

  async set(password: string): Promise<void> {
    if (password.length < 8) throw new Error("The password needs at least 8 characters");
    if (password === DEFAULT_PASSWORD) throw new Error("Choose another password than the default");
    const salt = randomBytes(16);
    const key = await scrypt(password, salt, KEY_LENGTH, SCRYPT);
    const record: PasswordFile = { scheme: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64"), hash: key.toString("base64"), changedAt: new Date().toISOString() };
    writeFileAtomic(this.file, JSON.stringify(record, null, 2));
  }

  reset(): void {
    rmSync(this.file, { force: true });
  }
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  // Compare digests so the lengths always match and the time does not depend on where they differ.
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest()) && a.length === b.length;
}

type Session = { created: number; lastSeen: number; passwordVersion: string };

const SESSION_IDLE_MS = 12 * 60 * 60_000;
const SESSION_MAX_MS = 7 * 24 * 60 * 60_000;
/** How often a session's last use is written down; the idle limit is hours, so this is close enough. */
const SAVE_SEEN_MS = 60_000;
/** Sessions kept at most; the least recently used one goes first. */
const MAX_SESSIONS = 100;

const sessionKey = (id: string) => createHash("sha256").update(id).digest("hex");

/**
 * Server-side sessions. The cookie holds only a random id; with a file (`/data/sessions.json`, 0600)
 * they outlive a restart (an update), and the file keeps only a SHA-256 of each id, so reading it
 * does not give a usable cookie. Without a file they live in memory only.
 */
export class Sessions {
  /** By the SHA-256 of the id. */
  private readonly sessions = new Map<string, Session>();
  private savedAt = 0;

  constructor(
    private readonly passwords: PasswordStore,
    private readonly file?: string,
    private readonly now: () => number = Date.now
  ) {
    if (file) this.load(file);
  }

  create(): string {
    const id = randomBytes(32).toString("base64url");
    const now = this.now();
    this.sessions.set(sessionKey(id), { created: now, lastSeen: now, passwordVersion: this.passwords.version() });
    const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    for (const [key] of oldest.slice(0, Math.max(0, this.sessions.size - MAX_SESSIONS))) this.sessions.delete(key);
    this.save();
    return id;
  }

  valid(id: string | undefined): boolean {
    if (!id) return false;
    const key = sessionKey(id);
    const session = this.sessions.get(key);
    if (!session) return false;
    const now = this.now();
    if (!this.alive(session, now)) {
      this.sessions.delete(key);
      this.save();
      return false;
    }
    session.lastSeen = now;
    if (now - this.savedAt >= SAVE_SEEN_MS) this.save();
    return true;
  }

  destroy(id: string | undefined): void {
    if (id && this.sessions.delete(sessionKey(id))) this.save();
  }

  /** After a password change: every other session ends, this one continues. */
  renew(id: string | undefined): string {
    this.sessions.clear();
    void id;
    return this.create();
  }

  private alive(session: Session, now: number): boolean {
    return now - session.lastSeen <= SESSION_IDLE_MS && now - session.created <= SESSION_MAX_MS && session.passwordVersion === this.passwords.version();
  }

  /** Takes the sessions still alive; a missing or broken file means none. */
  private load(file: string) {
    let stored: unknown;
    try {
      stored = readJson<unknown>(file);
    } catch {
      return;
    }
    const entries = stored && typeof stored === "object" && Array.isArray((stored as { sessions?: unknown }).sessions) ? (stored as { sessions: unknown[] }).sessions : [];
    const now = this.now();
    for (const entry of entries.slice(-MAX_SESSIONS)) {
      const e = entry as Partial<Session & { key: string }>;
      if (typeof e?.key !== "string" || !/^[a-f0-9]{64}$/.test(e.key)) continue;
      if (typeof e.created !== "number" || typeof e.lastSeen !== "number" || typeof e.passwordVersion !== "string") continue;
      const session = { created: e.created, lastSeen: e.lastSeen, passwordVersion: e.passwordVersion };
      if (this.alive(session, now)) this.sessions.set(e.key, session);
    }
  }

  private save() {
    this.savedAt = this.now();
    if (!this.file) return;
    const sessions = [...this.sessions.entries()].map(([key, s]) => ({ key, ...s }));
    try {
      writeFileAtomic(this.file, `${JSON.stringify({ sessions })}\n`, 0o600);
    } catch (error) {
      // The sessions still work; only a restart would end them.
      log(`could not save the sessions: ${errorMessage(error)}`);
    }
  }
}

/**
 * Failed logins per client: after `max` failures within the window, further attempts are refused
 * until the oldest failure leaves the window. A global cap stops guessing spread over many addresses.
 */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private global: number[] = [];

  constructor(
    private readonly max = 5,
    private readonly windowMs = 15 * 60_000,
    private readonly globalMax = 50
  ) {}

  /** Milliseconds until this client may try again; 0 when allowed. */
  retryAfter(client: string, now = Date.now()): number {
    const recent = this.prune(client, now);
    this.global = this.global.filter((t) => now - t < this.windowMs);
    if (this.global.length >= this.globalMax) return this.global[0] + this.windowMs - now;
    if (recent.length >= this.max) return recent[0] + this.windowMs - now;
    return 0;
  }

  fail(client: string, now = Date.now()): void {
    const recent = this.prune(client, now);
    recent.push(now);
    this.failures.set(client, recent);
    this.global.push(now);
  }

  succeed(client: string): void {
    this.failures.delete(client);
  }

  private prune(client: string, now: number): number[] {
    const recent = (this.failures.get(client) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length) this.failures.set(client, recent);
    else this.failures.delete(client);
    return recent;
  }
}
