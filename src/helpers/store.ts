import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { isIP } from "node:net";
import { errorMessage, log, readJson, writeFileAtomic } from "../util.js";
import { CODE_ALPHABET, formatCode, HELPER_STALE_MS, normalizeCode, type Heartbeat, helperResourcesSchema, type HelperInfo, type HelperResources, type HelperState, type PairRequest, type PairResponse } from "./protocol.js";

/**
 * The helpers paired with this ReviewBot, in /data/helpers.json: names, flags, the last report, and
 * the SHA-256 of each token (the token itself is shown to the helper once, never stored). Pairing
 * codes live in memory only: one use, CODE_TTL_MS.
 */

export const CODE_TTL_MS = 15 * 60_000;
/** Codes waiting at once; the oldest goes first. */
const MAX_CODES = 10;
export const MAX_HELPERS = 50;
/** How long the online journal keeps a helper's sessions (helpers-online.json). */
/**
 * A helper paired this long ago that never reported is let go: its answer to the pairing was lost
 * (the connection broke after the pairing here), so nobody has its token; it only took a name and a place.
 */
export const ORPHAN_MS = 30 * 60_000;
export const ONLINE_KEEP_MS = 7 * 24 * 3600_000;

/** A stretch a helper was online: from its first report until its last one (`to` left out: still online). */
export type OnlineSession = { from: number; to?: number };

type Stored = {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  paused: boolean;
  /** Outside the owner's network: gets only repositories that allow external helpers. */
  external: boolean;
  /** What it last reported (kept across restarts for the admin UI). */
  version: string;
  info: HelperInfo;
  lastSeenAt: string;
  /** Learned from its stages (src/helpers/placement.ts): time there / time here, and bytes per ms of its downloads. */
  speed?: number | null;
  rate?: number | null;
  /** Set in the admin UI (Helpers → Resources); left out: as installed. */
  resources?: HelperResources;
};

type Live = { state: HelperState; update: string; at: number; address: string };

export type HelperView = {
  id: string;
  name: string;
  createdAt: string;
  paused: boolean;
  external: boolean;
  /** `online`: reported within HELPER_STALE_MS; `offline`: earlier; `never`: not since it paired. */
  connection: "online" | "offline" | "never";
  state: HelperState | "offline";
  version: string;
  /** It runs this ReviewBot's version; a helper on another version takes nothing. */
  sameVersion: boolean;
  update: string;
  info: HelperInfo;
  lastSeenAt: string;
  /** Its address as this ReviewBot saw it (its own, or a router's). */
  address: string;
  speed: number | null;
  rate: number | null;
  /** Stages it takes at once: as set in its resources, else half its cores, at most one per 4 GB of its memory, at least one. */
  capacity: number;
  /** What the admin UI set (null fields: as installed). */
  resources: HelperResources;
};

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Stages a helper takes at once: half its cores, at most one per 4 GB of its memory, at least one. */
export const helperCapacity = (info: HelperInfo, resources?: HelperResources | null) =>
  resources?.capacity ?? Math.max(1, Math.min(Math.floor(info.cpus / 2) || 1, Math.floor(info.memoryMb / 4096) || 1));
export const NO_RESOURCES: HelperResources = { cpus: null, memoryMb: null, capacity: null, databaseMemoryMb: null };
const emptyInfo: HelperInfo = { system: "", arch: "", cpus: 0, memoryMb: 0 };

/** A name that shows in the UI: printable, trimmed, at most 40 characters. */
export function cleanName(name: string): string {
  return name.replace(/[^\p{L}\p{N} ._-]+/gu, "").trim().slice(0, 40);
}

/**
 * Whether an address is outside private networks (RFC 1918, CGNAT, loopback, link-local, ULA). A
 * helper reaching ReviewBot from such an address is external whatever it was paired as. Behind
 * Docker Desktop's port forwarding every address looks private, so this only ever adds caution.
 */
export function isPublicAddress(address: string): boolean {
  const a = address.replace(/^::ffff:/, "");
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number);
    if (x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254)) return false;
    return true;
  }
  if (isIP(a) === 6) {
    if (a === "::1") return false;
    // The first group as a number: "fc0::" is 0x0fc0 (public), not fc00::/7.
    const first = a.startsWith("::") ? 0 : parseInt(a.split(":")[0], 16);
    return !((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80);
  }
  // Not an address at all (unknown): the cautious answer.
  return true;
}

export class HelperStore extends EventEmitter {
  private helpers: Stored[] = [];
  private readonly live = new Map<string, Live>();
  /** Raw code → when it expires and whether the helper is external. */
  private readonly codes = new Map<string, { expiresAt: number; external: boolean }>();
  /**
   * Why helpers.json could not be read, or null. Then nothing pairs, no token is judged and the file
   * is never written: the helpers keep their tokens (they are answered "unavailable", not "unknown")
   * and the file stays for the owner to fix.
   */
  unavailable: string | null = null;
  /**
   * When each helper was online over the last ONLINE_KEEP_MS, kept in helpers-online.json next to
   * helpers.json. Written only when a helper comes online or goes offline, never at each report.
   * `onlineFrom`: when the journal began (before it nothing is known).
   */
  private online: Record<string, OnlineSession[]> = {};
  private onlineFrom = 0;
  private readonly onlineFile: string | null;

  constructor(
    private readonly file: string | null,
    private readonly now: () => number = Date.now
  ) {
    super();
    this.setMaxListeners(100);
    this.onlineFile = file ? file.replace(/(\.json)?$/, "-online.json") : null;
    if (file) this.load(file);
    this.loadOnline();
  }

  private loadOnline() {
    this.onlineFrom = this.now();
    if (!this.onlineFile) return;
    try {
      const read = readJson<{ from?: unknown; helpers?: unknown }>(this.onlineFile);
      if (!read || typeof read !== "object") return;
      if (typeof read.from === "number" && Number.isFinite(read.from) && read.from <= this.now()) this.onlineFrom = read.from;
      const helpers = read.helpers && typeof read.helpers === "object" ? (read.helpers as Record<string, unknown>) : {};
      const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
      for (const h of this.helpers) {
        const list = Array.isArray(helpers[h.id]) ? (helpers[h.id] as unknown[]) : [];
        const lastSeen = Date.parse(h.lastSeenAt);
        this.online[h.id] = list
          .filter((x): x is OnlineSession => !!x && typeof x === "object" && num((x as OnlineSession).from) && ((x as OnlineSession).to === undefined || num((x as OnlineSession).to)))
          // One still open was cut short by a restart: it ended at its last report the file kept (written once a minute).
          .map((x) => ({ from: x.from, to: x.to ?? Math.max(x.from, Number.isFinite(lastSeen) ? lastSeen : x.from) }));
      }
    } catch (error) {
      // Only a picture of the past: a broken file starts a new journal.
      log(`${this.onlineFile} could not be read (${errorMessage(error)}): the helpers' online journal starts again`);
    }
  }

  private saveOnline() {
    if (!this.onlineFile) return;
    const keepFrom = this.now() - ONLINE_KEEP_MS;
    for (const id of Object.keys(this.online)) this.online[id] = this.online[id].filter((x) => x.to === undefined || x.to > keepFrom);
    this.onlineFrom = Math.max(this.onlineFrom, Math.min(keepFrom, this.now()));
    try {
      writeFileAtomic(this.onlineFile, `${JSON.stringify({ from: this.onlineFrom, helpers: this.online })}\n`, 0o600);
    } catch (error) {
      log(`could not keep the helpers' online journal: ${errorMessage(error)}`);
    }
  }

  /** Opens a session at a report of a helper that was not online, closing a stale one at its last report. */
  private markOnline(id: string, lastAt: number | undefined) {
    const list = (this.online[id] ??= []);
    const open = list.at(-1);
    if (open && open.to === undefined) {
      if (lastAt !== undefined && this.now() - lastAt <= HELPER_STALE_MS) return;
      open.to = Math.max(open.from, lastAt ?? open.from);
    }
    list.push({ from: this.now() });
    this.saveOnline();
  }

  /** Closes the sessions of the helpers that stopped reporting, at their last report. */
  checkOnline(): void {
    let changed = false;
    for (const [id, list] of Object.entries(this.online)) {
      const open = list.at(-1);
      if (!open || open.to !== undefined) continue;
      const at = this.live.get(id)?.at;
      if (at !== undefined && this.now() - at <= HELPER_STALE_MS) continue;
      open.to = Math.max(open.from, at ?? open.from);
      changed = true;
    }
    if (changed) this.saveOnline();
  }

  /**
   * When each helper was online since `since` (`to` null: online now), and from when the journal
   * knows (`from`; earlier is unknown, not offline).
   */
  onlineSince(since: number): { from: number; helpers: Record<string, { from: number; to: number | null }[]> } {
    const helpers: Record<string, { from: number; to: number | null }[]> = {};
    for (const h of this.helpers) {
      const at = this.live.get(h.id)?.at;
      const stale = at === undefined || this.now() - at > HELPER_STALE_MS;
      helpers[h.id] = (this.online[h.id] ?? [])
        .map((x) => ({ from: x.from, to: x.to ?? (stale ? Math.max(x.from, at ?? x.from) : null) }))
        .filter((x) => x.to === null || x.to > since);
    }
    return { from: this.onlineFrom, helpers };
  }

  private load(file: string) {
    try {
      const read = readJson<{ helpers?: unknown }>(file);
      const list = Array.isArray(read?.helpers) ? read.helpers : [];
      // An entry without a well-formed id or token hash is dropped: verify() compares hashes of one length only.
      this.helpers = list
        .filter((h): h is Stored => !!h && typeof h === "object" && /^[a-f0-9]{12}$/.test(String((h as Stored).id)) && /^[a-f0-9]{64}$/.test(String((h as Stored).tokenHash)))
        .map((h) => {
          // What the file says of its resources is read as data: a broken entry means as installed.
          const resources = h.resources === undefined ? undefined : helperResourcesSchema.safeParse(h.resources);
          const { resources: _r, ...rest } = h;
          return { ...rest, info: { ...emptyInfo, ...h.info }, ...(resources?.success ? { resources: resources.data } : {}) };
        });
    } catch (error) {
      this.unavailable = `${file} could not be read (${errorMessage(error)})`;
      log(`${this.unavailable}: helpers are unavailable until it is fixed and ReviewBot restarts; the file is left as it is`);
    }
  }

  private save() {
    if (this.unavailable) throw new Error(`${this.unavailable}: fix it and restart ReviewBot`);
    if (this.file) writeFileAtomic(this.file, `${JSON.stringify({ helpers: this.helpers }, null, 2)}\n`, 0o600);
    this.emit("change");
  }

  /** A new one-time pairing code for the Add helper dialog. */
  createCode(external: boolean): { code: string; expiresAt: string } {
    this.dropExpired();
    let raw = "RB";
    for (let i = 0; i < 9; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    this.codes.set(raw, { expiresAt: this.now() + CODE_TTL_MS, external });
    while (this.codes.size > MAX_CODES) this.codes.delete(this.codes.keys().next().value!);
    return { code: formatCode(raw), expiresAt: new Date(this.now() + CODE_TTL_MS).toISOString() };
  }

  private dropExpired() {
    for (const [raw, c] of this.codes) if (c.expiresAt <= this.now()) this.codes.delete(raw);
  }

  /** Turns a valid code into a new helper; the token is returned only here. */
  pair(request: PairRequest, address: string): PairResponse {
    this.dropExpired();
    const raw = normalizeCode(request.code);
    const code = this.codes.get(raw);
    if (!code) throw new Error("This pairing code is not valid or has expired: make a new one in the admin UI (Helpers → Add helper)");
    this.dropOrphans();
    if (this.helpers.length >= MAX_HELPERS) throw new Error(`At most ${MAX_HELPERS} helpers can be paired`);
    this.codes.delete(raw);
    const id = randomBytes(6).toString("hex");
    const token = `rbh_${randomBytes(32).toString("base64url")}`;
    const taken = new Set(this.helpers.map((h) => h.name.toLowerCase()));
    const base = cleanName(request.name) || "helper";
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}-${n}`;
    const at = new Date(this.now()).toISOString();
    this.helpers.push({ id, name, tokenHash: hash(token), createdAt: at, paused: false, external: code.external || isPublicAddress(address), version: "", info: request.info, lastSeenAt: at });
    try {
      this.save();
    } catch (error) {
      // Not written: the helper never gets a token, so it is not kept, and its code works again.
      this.helpers = this.helpers.filter((h) => h.id !== id);
      this.codes.set(raw, code);
      throw error;
    }
    log(`helper ${name} (${id}) paired from ${address}`);
    return { id, token };
  }

  /** Lets go the helpers paired more than ORPHAN_MS ago that never reported (src/helpers/store.ts ORPHAN_MS). */
  dropOrphans(): void {
    if (this.unavailable) return;
    for (const h of this.helpers.filter((x) => x.version === "" && !this.live.has(x.id) && this.now() - Date.parse(x.createdAt) > ORPHAN_MS)) {
      try {
        this.remove(h.id);
        log(`helper ${h.name} (${h.id}) let go: it never reported since it was paired (its answer was probably lost)`);
      } catch (error) {
        log(`helper ${h.name} (${h.id}) could not be let go: ${errorMessage(error)}`);
      }
    }
  }

  /** The helper a token belongs to, or null. */
  verify(token: string | undefined): string | null {
    if (!token) return null;
    const want = Buffer.from(hash(token), "hex");
    for (const h of this.helpers) {
      if (timingSafeEqual(want, Buffer.from(h.tokenHash, "hex"))) return h.id;
    }
    return null;
  }

  /** A helper's report. Returns whether it is paused. */
  heartbeat(id: string, beat: Heartbeat, address: string): { paused: boolean; resources: HelperResources | null } {
    const h = this.helpers.find((x) => x.id === id);
    if (!h) throw new Error("This helper is not paired any more");
    const before = this.live.get(id);
    this.live.set(id, { state: beat.state, update: beat.update, at: this.now(), address });
    this.markOnline(id, before?.at);
    const external = h.external || isPublicAddress(address);
    const changed = h.version !== beat.version || JSON.stringify(h.info) !== JSON.stringify(beat.info) || h.external !== external;
    // The file keeps the last report, written when something in it changed or once a minute.
    if (changed || this.now() - Date.parse(h.lastSeenAt) > 60_000) {
      Object.assign(h, { version: beat.version, info: beat.info, external, lastSeenAt: new Date(this.now()).toISOString() });
      this.save();
    } else if (!before || before.state !== beat.state || before.update !== beat.update || this.now() - before.at > HELPER_STALE_MS) {
      this.emit("change");
    }
    return { paused: h.paused, resources: h.resources ?? null };
  }

  /** Renames, pauses or marks a helper; every field is checked before any is applied. */
  update(id: string, patch: { name?: unknown; paused?: unknown; external?: unknown; resources?: unknown }, version = ""): HelperView {
    const h = this.helpers.find((x) => x.id === id);
    if (!h) throw new Error(`No helper ${id}`);
    const next: Partial<Pick<Stored, "name" | "paused" | "external" | "resources">> = {};
    if (patch.resources !== undefined) {
      // Fields not sent keep their values; null sets one back to as installed.
      const merged = { ...NO_RESOURCES, ...(h.resources ?? {}), ...(patch.resources && typeof patch.resources === "object" ? patch.resources : {}) };
      const parsed = helperResourcesSchema.safeParse(merged);
      if (!parsed.success || !patch.resources || typeof patch.resources !== "object") throw new Error(`resources: ${parsed.success ? "send an object" : parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      const r = parsed.data;
      // Never past what its computer has (when it said).
      // Only the fields sent: one set earlier stays as it is when the computer reports less now.
      const sent = patch.resources as Record<string, unknown>;
      if ("cpus" in sent && r.cpus !== null && h.info.hostCpus && r.cpus > h.info.hostCpus) throw new Error(`${h.name}'s computer has ${h.info.hostCpus} cores`);
      if ("memoryMb" in sent && r.memoryMb !== null && h.info.hostMemoryMb && r.memoryMb > h.info.hostMemoryMb) throw new Error(`${h.name}'s computer has ${Math.round(h.info.hostMemoryMb / 1024)} GB of memory`);
      next.resources = r;
    }
    if (patch.name !== undefined) {
      const name = cleanName(String(patch.name));
      if (!name) throw new Error("A helper needs a name");
      if (this.helpers.some((x) => x !== h && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`Another helper is called ${name}`);
      next.name = name;
    }
    if (patch.paused !== undefined) {
      if (typeof patch.paused !== "boolean") throw new Error("paused must be true or false");
      next.paused = patch.paused;
    }
    if (patch.external !== undefined) {
      if (typeof patch.external !== "boolean") throw new Error("external must be true or false");
      // A helper seen from a public address stays external.
      const live = this.live.get(id);
      if (!patch.external && live && isPublicAddress(live.address)) throw new Error(`${h.name} connects from a public address (${live.address}): it stays external`);
      next.external = patch.external;
    }
    const before = { name: h.name, paused: h.paused, external: h.external, resources: h.resources };
    Object.assign(h, next);
    try {
      this.save();
    } catch (error) {
      // Not written: it would come back at the next start, so memory stays as the file has it.
      Object.assign(h, before);
      throw error;
    }
    return this.view(h, version);
  }

  /**
   * A helper that stops reporting says nothing: this notices when one passes the stale limit, so
   * the admin UI shows it offline without waiting for it to come back.
   */
  watchStale(everyMs = 5_000): void {
    let online = "";
    const timer = setInterval(() => {
      this.dropOrphans();
      const now = this.helpers.filter((h) => this.now() - (this.live.get(h.id)?.at ?? -Infinity) <= HELPER_STALE_MS).map((h) => h.id).join(",");
      this.checkOnline();
      if (now !== online) {
        online = now;
        this.emit("change");
      }
    }, everyMs);
    timer.unref();
  }

  /** What a finished stage taught about a helper: its speed (time there / time here) and its download rate. */
  learn(id: string, sample: { speed?: number; rate?: number }): void {
    const h = this.helpers.find((x) => x.id === id);
    if (!h) return;
    const avg = (old: number | null | undefined, value: number) => (old == null ? value : (old * 2 + value) / 3);
    if (sample.speed !== undefined && Number.isFinite(sample.speed) && sample.speed > 0.05 && sample.speed < 20) h.speed = Math.round(avg(h.speed, sample.speed) * 100) / 100;
    if (sample.rate !== undefined && Number.isFinite(sample.rate) && sample.rate > 0) h.rate = Math.round(avg(h.rate, sample.rate));
    // Only an estimate: a failed write must never fail the stage it was learned from.
    try {
      this.save();
    } catch (error) {
      log(`could not keep what was learned of helper ${h.name}: ${errorMessage(error)}`);
    }
  }

  /** Unpairs a helper: its token stops working at once. */
  remove(id: string): void {
    const before = this.helpers;
    this.helpers = this.helpers.filter((h) => h.id !== id);
    if (this.helpers.length === before.length) throw new Error(`No helper ${id}`);
    try {
      this.save();
    } catch (error) {
      // Not written: it would come back at the next start, so it stays until a removal is saved.
      this.helpers = before;
      throw error;
    }
    this.live.delete(id);
    delete this.online[id];
    this.saveOnline();
    this.emit("removed", id);
  }

  list(version: string): HelperView[] {
    return this.helpers.map((h) => this.view(h, version));
  }

  private view(h: Stored, version: string): HelperView {
    const live = this.live.get(h.id);
    const online = !!live && this.now() - live.at <= HELPER_STALE_MS;
    const { tokenHash: _secret, ...rest } = h;
    return {
      ...rest,
      speed: h.speed ?? null,
      rate: h.rate ?? null,
      capacity: helperCapacity(h.info, h.resources),
      resources: h.resources ?? NO_RESOURCES,
      connection: online ? "online" : live || h.version ? "offline" : "never",
      state: online ? live.state : "offline",
      sameVersion: !!h.version && h.version === version,
      update: online ? live.update : "",
      address: live?.address ?? "",
    };
  }
}
