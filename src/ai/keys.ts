import { EventEmitter } from "node:events";
import { readJson, writeFileAtomic } from "../util.js";

/** What the UI and MCP may know about a stored key: that it exists, and its last four characters. */
export type KeyInfo = { set: boolean; hint: string };

/**
 * API keys of the AI providers, entered in the admin UI. They live in their own file in the data
 * volume (mode 0600, the volume itself is 0700 and owned by the bot), never in config.json. A key is
 * never returned by the API, never logged, never handed to stage commands, and every stored key is
 * removed from anything ReviewBot posts or shows (see `values`, used by the redaction).
 */
export class KeyStore extends EventEmitter {
  constructor(private readonly file: string) {
    super();
    // One listener per open admin tab.
    this.setMaxListeners(100);
  }

  get(providerId: string): string | undefined {
    return this.load()[providerId];
  }

  info(providerId: string): KeyInfo {
    const key = this.get(providerId);
    return key ? { set: true, hint: key.length > 8 ? key.slice(-4) : "" } : { set: false, hint: "" };
  }

  /** Stores a key; an empty key removes it. */
  set(providerId: string, key: string | null): void {
    const keys = this.load();
    const value = (key ?? "").trim();
    if (value.length > 4000) throw new Error("The key is too long");
    if (/\s/.test(value)) throw new Error("A key has no spaces or line breaks");
    // Shorter values are not redacted (they would match ordinary text), so they are not stored.
    if (value && value.length < 8) throw new Error("A key has at least 8 characters");
    if (value) keys[providerId] = value;
    else delete keys[providerId];
    this.save(keys);
  }

  /** Keeps only the keys of providers that still exist. */
  prune(providerIds: readonly string[]): void {
    const keys = this.load();
    const kept = Object.fromEntries(Object.entries(keys).filter(([id]) => providerIds.includes(id)));
    if (Object.keys(kept).length !== Object.keys(keys).length) this.save(kept);
  }

  /** Every stored key, for the redaction of everything that leaves the bot. */
  values(): string[] {
    return Object.values(this.load()).filter((v) => v.length >= 8);
  }

  private load(): Record<string, string> {
    return readJson<Record<string, string>>(this.file) ?? {};
  }

  /** Every write is announced ("change", without any key), so the admin UI can show it live. */
  private save(keys: Record<string, string>): void {
    writeFileAtomic(this.file, JSON.stringify(keys, null, 2), 0o600);
    this.emit("change");
  }
}
