import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { readJson, writeFileAtomic } from "../util.js";

export type TokenInfo = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null };
type StoredToken = TokenInfo & { hash: string };

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Bearer tokens for the MCP endpoint, created and revoked in the admin UI. Only a SHA-256 hash is
 * stored; the token itself is shown once. A token can do everything the admin UI can.
 */
export class TokenStore extends EventEmitter {
  constructor(private readonly file: string) {
    super();
    // One listener per open admin tab.
    this.setMaxListeners(100);
  }

  list(): TokenInfo[] {
    return this.load().map(({ hash: _hash, ...info }) => info);
  }

  create(name: string): { token: string; info: TokenInfo } {
    const trimmed = name.trim().slice(0, 100);
    if (!trimmed) throw new Error("A token needs a name");
    const token = `rbt_${randomBytes(32).toString("base64url")}`;
    const info: TokenInfo = { id: randomBytes(8).toString("hex"), name: trimmed, prefix: token.slice(0, 10), createdAt: new Date().toISOString(), lastUsedAt: null };
    this.save([...this.load(), { ...info, hash: hash(token) }]);
    return { token, info };
  }

  revoke(id: string): boolean {
    const tokens = this.load();
    const left = tokens.filter((t) => t.id !== id);
    if (left.length === tokens.length) return false;
    this.save(left);
    return true;
  }

  /** The token's info when it is valid. */
  verify(token: string | undefined): TokenInfo | null {
    if (!token || !token.startsWith("rbt_")) return null;
    const digest = Buffer.from(hash(token), "hex");
    const tokens = this.load();
    const match = tokens.find((t) => timingSafeEqual(Buffer.from(t.hash, "hex"), digest));
    if (!match) return null;
    // Last use is recorded at most once a minute.
    if (!match.lastUsedAt || Date.now() - Date.parse(match.lastUsedAt) > 60_000) {
      match.lastUsedAt = new Date().toISOString();
      this.save(tokens);
    }
    const { hash: _hash, ...info } = match;
    return info;
  }

  private load(): StoredToken[] {
    return readJson<StoredToken[]>(this.file) ?? [];
  }

  /** Every write is announced ("change"), so the admin UI can show the list live. */
  private save(tokens: StoredToken[]) {
    writeFileAtomic(this.file, JSON.stringify(tokens, null, 2));
    this.emit("change");
  }
}
