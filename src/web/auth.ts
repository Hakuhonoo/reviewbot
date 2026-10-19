import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { readJson, writeFileAtomic } from "../util.js";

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

/** Server-side sessions (in memory: a restart logs everyone out). The cookie holds only a random id. */
export class Sessions {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly passwords: PasswordStore) {}

  create(): string {
    const id = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.sessions.set(id, { created: now, lastSeen: now, passwordVersion: this.passwords.version() });
    return id;
  }

  valid(id: string | undefined): boolean {
    if (!id) return false;
    const session = this.sessions.get(id);
    if (!session) return false;
    const now = Date.now();
    if (now - session.lastSeen > SESSION_IDLE_MS || now - session.created > SESSION_MAX_MS || session.passwordVersion !== this.passwords.version()) {
      this.sessions.delete(id);
      return false;
    }
    session.lastSeen = now;
    return true;
  }

  destroy(id: string | undefined): void {
    if (id) this.sessions.delete(id);
  }

  /** After a password change: every other session ends, this one continues. */
  renew(id: string | undefined): string {
    this.sessions.clear();
    void id;
    return this.create();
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
