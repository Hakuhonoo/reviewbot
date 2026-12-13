import { createHash } from "node:crypto";
import path from "node:path";
import { errorMessage, writeFileAtomic } from "../util.js";
import { Docker, DockerError, type PullProgress } from "./docker.js";
import {
  DATABASE_FILES,
  DATABASE_SERVER_KINDS,
  DATABASE_SERVERS,
  MAX_TEXT,
  parseWanted,
  readTail,
  serverStatusFile,
  type DatabaseServerKind,
  type ServerStatus,
  type WantedServer,
} from "./protocol.js";

/**
 * The updater's side of the database servers (Settings → Databases): it starts the servers
 * ReviewBot wants and removes the ones it no longer wants. Only the fixed kinds of
 * DATABASE_SERVERS run, from their fixed images; what ReviewBot wrote decides only whether a server
 * runs and how much memory it gets. A server is a container `<bot container>-<kind>` on the bot's
 * networks under its host name, with its data in memory (tmpfs): removing it removes every database.
 */

export const DATABASE_TICK_MS = 2_000;
const KIND_LABEL = "org.reviewbot.database";
/** A hash of the admin password the server was made with: a new password makes a new server. */
const SECRET_LABEL = "org.reviewbot.secret";
const secretHash = (password: string) => createHash("sha256").update(password).digest("hex").slice(0, 16);
const MB = 1024 * 1024;
/** After a failed start, the next try waits this long (a broken download is not retried every tick). */
export const RETRY_MS = 60_000;
/** The status is written when it changed, and at least this often: the bot's heartbeat (its STALE_MS is a minute). */
export const STATUS_HEARTBEAT_MS = 15_000;
/** A server nobody wants and that is not there is looked for in Docker this seldom (and at once when databases.json changes). */
export const ABSENT_POLL_MS = 30_000;

export type KeeperDeps = {
  docker: Docker;
  stateDir: string;
  /** The bot's container: a server joins its networks. */
  container: string;
  now: () => number;
  log: (level: "info" | "ok" | "error", text: string) => void;
};

const clip = (text: string) => text.replace(/[\u0000-\u001f]+/g, " ").slice(0, MAX_TEXT);
const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;

/** The container of a server: fixed image, command and mounts; only the memory comes from ReviewBot. */
export function serverSpec(kind: DatabaseServerKind, wanted: WantedServer, network: string) {
  const s = DATABASE_SERVERS[kind];
  const memory = wanted.memoryMb * MB;
  return {
    Image: `${s.image}:${s.tag}`,
    Env: [`POSTGRES_USER=${s.user}`, `POSTGRES_PASSWORD=${wanted.password}`, "POSTGRES_DB=postgres"],
    // Test data only, thrown away with the container: no durability, more speed.
    Cmd: ["postgres", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off", "-c", "max_connections=300"],
    Labels: { [KIND_LABEL]: kind, [SECRET_LABEL]: secretHash(wanted.password) },
    HostConfig: {
      Memory: memory,
      Tmpfs: { "/var/lib/postgresql/data": `rw,size=${wanted.memoryMb}m` },
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: network,
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [s.host] } } },
  };
}

export class DatabaseKeeper {
  private readonly status = new Map<DatabaseServerKind, ServerStatus>();
  /** One start at a time per kind (a download can take minutes; ticks go on meanwhile). */
  private readonly busy = new Set<DatabaseServerKind>();
  private readonly retryAt = new Map<DatabaseServerKind, number>();
  /** When to look again for a server nobody wants and that was absent. */
  private readonly absentUntil = new Map<DatabaseServerKind, number>();
  private wantedRaw: string | null = null;
  private written = "";
  private writtenAt = 0;

  constructor(private readonly d: KeeperDeps) {
    for (const kind of DATABASE_SERVER_KINDS) this.status.set(kind, { state: "absent", downloaded: false, imageSize: 0, step: "", error: "" });
  }

  private file(name: string) {
    return path.join(this.d.stateDir, name);
  }

  private set(kind: DatabaseServerKind, patch: Partial<ServerStatus>) {
    this.status.set(kind, { ...this.status.get(kind)!, ...patch });
    this.write();
  }

  /** Writes the status when it changed, or when the heartbeat is due. */
  write(): void {
    const servers = JSON.stringify(Object.fromEntries(this.status));
    const t = this.d.now();
    if (servers === this.written && t - this.writtenAt < STATUS_HEARTBEAT_MS) return;
    writeFileAtomic(this.file(DATABASE_FILES.status), serverStatusFile({ updatedAt: new Date(t).toISOString(), servers: Object.fromEntries(this.status) }), 0o600);
    this.written = servers;
    this.writtenAt = t;
  }

  /** Reads what ReviewBot wants and moves each server towards it. */
  async tick(): Promise<void> {
    const raw = readTail(this.file(DATABASE_FILES.wanted));
    if (raw !== this.wantedRaw) this.absentUntil.clear();
    this.wantedRaw = raw;
    const wanted = parseWanted(raw);
    for (const kind of DATABASE_SERVER_KINDS) {
      if (this.busy.has(kind)) continue;
      if (!wanted[kind]?.wanted && this.status.get(kind)!.state === "absent" && this.d.now() < (this.absentUntil.get(kind) ?? 0)) continue;
      try {
        await this.reconcile(kind, wanted[kind]);
      } catch (error) {
        this.d.log("error", `${DATABASE_SERVERS[kind].label}: ${errorMessage(error)}`);
        this.set(kind, { state: "error", step: "", error: clip(errorMessage(error)) });
      }
    }
    this.write();
  }

  private name(kind: DatabaseServerKind) {
    return `${this.d.container}-${kind}`;
  }

  private async reconcile(kind: DatabaseServerKind, wanted: WantedServer | undefined): Promise<void> {
    const s = DATABASE_SERVERS[kind];
    const image = await this.d.docker.inspectImage(`${s.image}:${s.tag}`);
    const info = await this.d.docker.inspectContainer(this.name(kind));
    const downloaded = !!image;
    const imageSize = (image as { Size?: number } | null)?.Size ?? 0;
    if (!wanted?.wanted) {
      if (info) {
        this.set(kind, { state: "stopping", step: "" });
        await this.d.docker.remove(info.Id);
        this.d.log("info", `stopped ${s.label}: no run needs it`);
      }
      this.set(kind, { state: "absent", downloaded, imageSize, memoryMb: undefined, step: "", error: "" });
      this.absentUntil.set(kind, this.d.now() + ABSENT_POLL_MS);
      return;
    }
    // Made with another admin password (the bot's data was reset): the bot could not use it. Nothing
    // of value is lost: its databases live in memory and belong to runs the bot no longer knows.
    const labels = (info?.Config?.Labels ?? {}) as Record<string, string>;
    if (info?.State?.Running && labels[SECRET_LABEL] !== secretHash(wanted.password)) {
      this.d.log("info", `${s.label} was made with another admin password: making it again`);
      await this.d.docker.remove(info.Id);
      return this.reconcile(kind, wanted);
    }
    if (info?.State?.Running) {
      // The memory it runs with: the bot asks for a new server (once no run uses this one) when it differs from the setting.
      const memory = (info.HostConfig as { Memory?: unknown } | undefined)?.Memory;
      this.set(kind, { state: "running", downloaded, imageSize, memoryMb: typeof memory === "number" && memory > 0 ? Math.round(memory / MB) : undefined, step: "", error: "" });
      return;
    }
    // Wanted and not running: start it in the background, so other kinds and ticks go on.
    if (this.d.now() < (this.retryAt.get(kind) ?? 0)) return;
    this.busy.add(kind);
    void this.start(kind, wanted, info?.Id ?? null, downloaded).finally(() => this.busy.delete(kind));
  }

  private async start(kind: DatabaseServerKind, wanted: WantedServer, old: string | null, downloaded: boolean): Promise<void> {
    const s = DATABASE_SERVERS[kind];
    try {
      if (!downloaded) {
        this.d.log("info", `downloading ${s.label} ${s.version} (first use)`);
        this.set(kind, { state: "downloading", step: "downloading the image", error: "" });
        let written = 0;
        await this.d.docker.pull(s.image, s.tag, undefined, (p: PullProgress) => {
          if (this.d.now() - written < 1000) return;
          written = this.d.now();
          this.set(kind, { step: p.total ? `downloading the image: ${mb(p.current)} of ${mb(p.total)}` : "downloading the image" });
        });
      }
      this.set(kind, { state: "starting", downloaded: true, step: "starting the server", error: "" });
      if (old) await this.d.docker.remove(old);
      const bot = await this.d.docker.inspectContainer(this.d.container);
      const network = Object.keys(bot?.NetworkSettings?.Networks ?? {})[0];
      if (!network) throw new Error(`the container ${this.d.container} is on no network to share`);
      const id = await this.d.docker.create(this.name(kind), serverSpec(kind, wanted, network));
      await this.d.docker.start(id);
      const image = await this.d.docker.inspectImage(`${s.image}:${s.tag}`);
      this.set(kind, { state: "running", downloaded: true, imageSize: (image as { Size?: number } | null)?.Size ?? 0, memoryMb: wanted.memoryMb, step: "", error: "" });
      this.d.log("ok", `started ${s.label} ${s.version} (${wanted.memoryMb} MB, data in memory)`);
    } catch (error) {
      const message = error instanceof DockerError ? error.message : errorMessage(error);
      this.d.log("error", `${s.label} did not start: ${message}`);
      this.retryAt.set(kind, this.d.now() + RETRY_MS);
      this.set(kind, { state: "error", step: "", error: clip(message) });
    }
  }
}
