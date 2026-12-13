import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, statSync } from "node:fs";
import path from "node:path";
import type { Updates } from "../config/schema.js";
import type { ConfigStore } from "../config/store.js";
import { errorMessage, log, writeFileAtomic } from "../util.js";
import { FILES, parseLog, parseStatus, readTail, requestFile, settingsFile, type UpdaterAction, type UpdaterLogEntry, type UpdaterStatus } from "./protocol.js";

export type { UpdaterAction } from "./protocol.js";

/**
 * The bot's side of the self-updater. The bot never touches Docker: it hands the settings and
 * requests to the updater container, and reads what it reports, through the shared volume (see
 * protocol.ts).
 */

/** The updater writes its status every few seconds; after this long it counts as not reporting. */
export const STALE_MS = 60_000;
const POLL_MS = 3_000;
/** A status that only says "still here" reaches the open pages this often (their "last report" counts on by itself). */
export const BEAT_EVENT_MS = 30_000;

export type UpdaterRequest = { id: string; action: UpdaterAction; at: string };

export type UpdaterState = {
  /** The updater volume is mounted (deployments from before it show instructions instead). */
  mounted: boolean;
  /** `online`: the updater wrote its status within STALE_MS; `stale`: it did earlier; `never`: no status yet. */
  connection: "online" | "stale" | "never";
  status: UpdaterStatus | null;
  /** Newest first. */
  log: UpdaterLogEntry[];
  /** A request the updater has not picked up yet. */
  pending: UpdaterRequest | null;
  settings: Updates;
};

export class Updater extends EventEmitter {
  private pending: UpdaterRequest | null = null;
  private snapshot = "";
  private timer: NodeJS.Timeout | null = null;
  /** The log as last parsed, read again only when the file changed. */
  private logCache: { key: string; entries: UpdaterLogEntry[] } = { key: "", entries: [] };

  constructor(
    private readonly dir: string,
    private readonly config: ConfigStore,
    private readonly now: () => number = Date.now
  ) {
    super();
    this.setMaxListeners(100);
  }

  /** Hands the settings over now and on every change, and watches what the updater writes. */
  start(restrict: boolean): void {
    if (this.mounted() && restrict) chmodSync(this.dir, 0o700);
    this.writeSettings();
    this.config.on("change", () => this.writeSettings());
    this.timer = setInterval(() => this.changed(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  mounted(): boolean {
    try {
      return statSync(this.dir).isDirectory();
    } catch {
      return false;
    }
  }

  state(): UpdaterState {
    const mounted = this.mounted();
    const status = mounted ? parseStatus(readTail(path.join(this.dir, FILES.status))) : null;
    if (this.pending && status?.handled === this.pending.id) this.pending = null;
    const beat = status ? Date.parse(status.updatedAt) : NaN;
    return {
      mounted,
      connection: !status || Number.isNaN(beat) ? "never" : this.now() - beat <= STALE_MS ? "online" : "stale",
      status,
      log: mounted ? this.readLog() : [],
      pending: this.pending,
      settings: this.config.get().settings.updates,
    };
  }

  private readLog(): UpdaterLogEntry[] {
    const file = path.join(this.dir, FILES.log);
    let key: string;
    try {
      const stat = statSync(file);
      key = `${stat.mtimeMs} ${stat.size}`;
    } catch {
      return [];
    }
    if (key !== this.logCache.key) this.logCache = { key, entries: parseLog(readTail(file)) };
    return this.logCache.entries;
  }

  /** Asks the updater to check now, or to switch to a newer image now (ignoring the window and the off switch). */
  request(action: UpdaterAction): UpdaterState {
    if (action !== "check" && action !== "update") throw new Error('action must be "check" or "update"');
    if (!this.mounted()) throw new Error("The updater volume is not mounted: update deploy/docker-compose.yml on the server (see README, Updates)");
    const request = { id: randomBytes(6).toString("hex"), action, at: new Date(this.now()).toISOString() };
    writeFileAtomic(path.join(this.dir, FILES.request), requestFile(request.id, request.action, this.now()), 0o600);
    this.pending = request;
    this.changed();
    return this.state();
  }

  private writeSettings() {
    if (!this.mounted()) return;
    try {
      writeFileAtomic(path.join(this.dir, FILES.settings), settingsFile(this.config.get().settings.updates), 0o600);
    } catch (error) {
      log(`could not write the updater settings: ${errorMessage(error)}`);
    }
  }

  /** Emits "change" when what the updater wrote (or whether it still reports) changed. */
  private changed() {
    let state: UpdaterState;
    try {
      state = this.state();
    } catch (error) {
      log(`could not read the updater status: ${errorMessage(error)}`);
      return;
    }
    // The heartbeat (updatedAt, every tick of the updater) changes the key only every BEAT_EVENT_MS:
    // the full state goes out when something else changed.
    const beat = state.status ? Math.floor(Date.parse(state.status.updatedAt) / BEAT_EVENT_MS) : null;
    const key = JSON.stringify([state.mounted, state.connection, { ...state.status, updatedAt: beat }, state.log[0], state.pending]);
    if (key === this.snapshot) return;
    this.snapshot = key;
    this.emit("change", state);
  }
}
