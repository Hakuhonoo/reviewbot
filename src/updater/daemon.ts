import { appendFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { updatesSchema, type Updates } from "../config/schema.js";
import { errorMessage, sleep, writeFileAtomic } from "../util.js";
import { cloneSpec, Docker, DockerError, recreate, socketRequest, splitRef, type ImageInfo } from "./docker.js";
import { FILES, inWindow, MAX_TEXT, parseRequest, parseSettings, readTail, type UpdaterStateName } from "./protocol.js";
import { registryAuth } from "./registry.js";

/**
 * `reviewbot updater`: the self-updater, in its own container from the same image, with the Docker
 * socket (the bot's container never has it: it runs pull request code). Every tick it reads the
 * settings and a request from the shared volume; every interval it pulls the image; when the image
 * changed it waits for the window and until ReviewBot is idle (at most the longest wait), then
 * replaces the reviewbot container with a copy on the new image (rolling back if the copy does not
 * come up), and finally moves itself to the new image too.
 */

export const TICK_MS = 5_000;
const VERSION_LABEL = "org.opencontainers.image.version";
const NEXT = "-next";
const IMAGES = "images.json";
/** Images of earlier versions, removed once no container uses them (the updater may still run one). */
const REMOVE = "remove.json";

export type DaemonDeps = {
  docker: Docker;
  /** The shared volume. */
  stateDir: string;
  /** The container to keep up to date. */
  container: string;
  /** Image to follow when the settings name no tag (REVIEWBOT_IMAGE). */
  defaultImage: string;
  /** This updater's own container (its hostname), or "" when unknown: then it does not move itself. */
  self: string;
  auth: (repo: string) => string | undefined;
  busy: () => Promise<boolean>;
  healthy: () => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Settings until ReviewBot has written its own (older env: UPDATE_INTERVAL, UPDATE_MAX_WAIT in seconds). */
  fallback: Updates;
  healthTimeoutMs?: number;
};

type Image = { id: string; version: string };

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const clip = (text: string) => text.replace(/[\u0000-\u001f]+/g, " ").slice(0, MAX_TEXT);
const shortId = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);

export class UpdaterDaemon {
  state: UpdaterStateName = "starting";
  private ref = "";
  private settingsKey = "";
  private current: Image | null = null;
  private latest: Image = { id: "", version: "" };
  private lastCheckAt = 0;
  private lastCheckOk = false;
  private lastError = "";
  private waitingSince = 0;
  private handled = "";
  private force = false;
  private nextCheck = 0;
  /** An image that failed to come up: not tried again automatically, only on "Update now". */
  private failed = "";
  private moveSelfAfter = 0;
  private settings: Updates;
  /** Image configs by id, kept while Docker still has them (see cloneSpec), also in images.json. */
  private configs = new Map<string, ImageInfo>();
  private removeAfter = 0;

  constructor(private readonly d: DaemonDeps) {
    this.settings = d.fallback;
  }

  private file(name: string) {
    return path.join(this.d.stateDir, name);
  }

  log(level: "info" | "ok" | "error", text: string): void {
    const entry = { at: iso(this.d.now()), level, text: clip(text) };
    console.log(`[updater ${entry.at}] ${entry.text}`);
    const file = this.file(FILES.log);
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    if (statSync(file).size > 64 * 1024) {
      const lines = readFileSync(file, "utf8").trimEnd().split("\n");
      if (lines.length > 300) writeFileAtomic(file, `${lines.slice(-200).join("\n")}\n`, 0o600);
    }
  }

  /** Once at start: a copy that replaced an older updater takes over its name. */
  async start(): Promise<void> {
    try {
      for (const image of JSON.parse(readTail(this.file(IMAGES)) ?? "[]") as ImageInfo[]) if (image?.Id) this.configs.set(image.Id, image);
    } catch {
      // A broken cache only costs the exact split (cloneSpec falls back).
    }
    await this.adoptName();
    this.loadSettings();
    this.log("info", `watching ${this.ref} for container ${this.d.container}, every ${this.settings.intervalMinutes} min`);
  }

  async tick(): Promise<void> {
    this.loadSettings();
    this.takeRequest();
    let t = this.d.now();
    // Before any pull: the image the container runs is still known to Docker (see imageInfo).
    this.current = await this.image(this.d.container);
    if (this.d.self) {
      const self = await this.d.docker.inspectContainer(this.d.self);
      if (self) await this.imageInfo(self.Image);
    }
    if (t >= this.nextCheck) {
      await this.check();
      this.nextCheck = t + this.settings.intervalMinutes * 60_000;
      t = this.d.now();
      if (this.force && (!this.latest.id || this.latest.id === this.current?.id)) {
        if (this.lastCheckOk) this.log("info", "already up to date");
        this.force = false;
      }
    }

    const pending = !!this.latest.id && !!this.current && this.latest.id !== this.current.id && (this.force || (this.settings.enabled && this.latest.id !== this.failed));
    if (pending) {
      const maxWait = this.settings.maxWaitMinutes * 60_000;
      if (!this.force && !inWindow(this.settings.window, new Date(t))) {
        this.state = "waiting-window";
        this.waitingSince = 0;
      } else if (maxWait > 0 && (!this.waitingSince || t - this.waitingSince < maxWait) && (await this.d.busy())) {
        if (!this.waitingSince) {
          this.waitingSince = t;
          this.log("info", `waiting until ReviewBot is idle (at most ${this.settings.maxWaitMinutes} min)`);
        }
        this.state = "waiting-idle";
      } else {
        if (this.waitingSince && (await this.d.busy())) this.log("info", `waited ${this.settings.maxWaitMinutes} min; interrupting the running check (it runs again after the restart)`);
        await this.switchOver();
      }
    } else {
      this.waitingSince = 0;
      this.state = (this.lastCheckOk || !this.lastCheckAt) && !(this.failed && this.failed === this.latest.id) ? "idle" : "error";
      await this.moveSelf();
      await this.removeOldImages(t);
    }
    this.writeStatus();
  }

  private loadSettings() {
    const settings = parseSettings(readTail(this.file(FILES.settings))) ?? this.settings;
    const { repo, tag } = splitRef(this.d.defaultImage);
    const ref = `${repo}:${settings.tag || tag}`;
    const key = JSON.stringify(settings);
    if (this.settingsKey && key !== this.settingsKey) {
      this.log("info", `settings: automatic ${settings.enabled ? "on" : "off"}, ${ref} every ${settings.intervalMinutes} min, wait up to ${settings.maxWaitMinutes} min, window ${settings.window || "any time"}`);
    }
    if (this.ref && ref !== this.ref) {
      this.nextCheck = 0;
      this.latest = { id: "", version: "" };
    }
    this.settings = settings;
    this.settingsKey = key;
    this.ref = ref;
  }

  /** A request is taken once: the file is removed, so a restart does not repeat it. */
  private takeRequest() {
    const file = this.file(FILES.request);
    const request = parseRequest(readTail(file));
    rmSync(file, { force: true });
    if (!request || request.id === this.handled) return;
    this.handled = request.id;
    this.nextCheck = 0;
    if (request.action === "update") this.force = true;
    this.log("info", `${request.action} requested from the admin UI`);
  }

  private async image(container: string): Promise<Image | null> {
    const info = await this.d.docker.inspectContainer(container);
    if (!info) return null;
    return { id: info.Image, version: await this.version(info.Image) };
  }

  /** An image's config: from Docker while it has it (and then remembered), else from memory. */
  private async imageInfo(id: string): Promise<ImageInfo | null> {
    if (this.configs.has(id)) return this.configs.get(id)!;
    const image = await this.d.docker.inspectImage(id);
    if (!image) return null;
    const info = { Id: image.Id, Config: image.Config ?? null };
    this.configs.set(id, info);
    // The images of the two containers and the newest one are enough.
    const keep = [...this.configs.keys()].slice(-6);
    for (const key of this.configs.keys()) if (!keep.includes(key)) this.configs.delete(key);
    writeFileAtomic(this.file(IMAGES), `${JSON.stringify([...this.configs.values()])}\n`, 0o600);
    return info;
  }

  private async version(imageId: string): Promise<string> {
    return (await this.imageInfo(imageId))?.Config?.Labels?.[VERSION_LABEL] ?? "";
  }

  private async check() {
    this.state = "checking";
    this.writeStatus();
    this.lastCheckAt = this.d.now();
    const { repo, tag } = splitRef(this.ref);
    try {
      await this.d.docker.pull(repo, tag, this.d.auth(repo));
      const found = await this.d.docker.inspectImage(this.ref);
      if (!found) throw new Error(`${this.ref} is missing after the pull`);
      const image = (await this.imageInfo(found.Id)) ?? found;
      const latest = { id: image.Id, version: image.Config?.Labels?.[VERSION_LABEL] ?? "" };
      if (latest.id !== this.latest.id && latest.id !== this.current?.id) this.log("info", `new image ${latest.version || shortId(latest.id)} for ${this.ref}`);
      this.latest = latest;
      this.lastCheckOk = true;
      // The report of a failed update stays while that image is still the newest.
      if (latest.id !== this.failed) {
        this.failed = "";
        this.lastError = "";
      }
    } catch (error) {
      this.lastCheckOk = false;
      this.lastError = clip(`pull of ${this.ref} failed (registry login missing or expired? see README): ${errorMessage(error)}`);
      this.log("error", this.lastError);
    }
  }

  private async switchOver() {
    this.state = "updating";
    this.writeStatus();
    const before = this.current;
    this.log("info", `replacing ${this.d.container} with ${this.ref}`);
    try {
      await recreate(this.d.docker, this.d.container, this.ref, {
        imageInfo: (id) => this.imageInfo(id),
        healthy: () => this.d.healthy(),
        timeoutMs: this.d.healthTimeoutMs ?? 180_000,
        stopSeconds: 30,
        sleep: this.d.sleep,
        now: this.d.now,
      });
      this.log("ok", `updated to ${this.latest.version || shortId(this.latest.id)}`);
      this.lastError = "";
      this.failed = "";
      this.state = "idle";
      // The updater itself may still run it: removed later (removeOldImages).
      if (before) this.toRemove([before.id]);
    } catch (error) {
      this.lastError = clip(`the update failed and the previous container runs again: ${errorMessage(error)}. This image is not tried again automatically; a newer one is, and so is this one on Update now`);
      this.log("error", this.lastError);
      this.failed = this.latest.id;
      this.state = "error";
    }
    this.waitingSince = 0;
    this.force = false;
    this.current = await this.image(this.d.container);
  }

  /**
   * After ReviewBot runs the new image, the updater follows: it starts a copy of itself on that
   * image (`<name>-next`), which removes this container and takes its name (adoptName). If the copy
   * does not get that far, this one keeps running and tries again later.
   */
  private async moveSelf() {
    if (!this.d.self || !this.latest.id || this.latest.id !== this.current?.id || this.d.now() < this.moveSelfAfter) return;
    const self = await this.d.docker.inspectContainer(this.d.self);
    if (!self || self.Image === this.latest.id) return;
    this.moveSelfAfter = this.d.now() + 10 * 60_000;
    const name = self.Name.replace(/^\//, "");
    try {
      const stale = await this.d.docker.inspectContainer(`${name}${NEXT}`);
      if (stale) await this.d.docker.remove(stale.Id);
      const id = await this.d.docker.create(`${name}${NEXT}`, cloneSpec(self, await this.imageInfo(self.Image), this.ref, await this.imageInfo(this.latest.id)));
      this.log("info", `moving the updater to ${this.latest.version || shortId(this.latest.id)}`);
      await this.d.docker.start(id);
    } catch (error) {
      this.log("error", `could not move the updater to the new image: ${errorMessage(error)}; next try in 10 min`);
    }
  }

  private removals(): string[] {
    try {
      const ids = JSON.parse(readTail(this.file(REMOVE)) ?? "[]") as unknown;
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && /^sha256:\w{1,64}$/.test(id)) : [];
    } catch {
      return [];
    }
  }

  private toRemove(ids: string[]) {
    writeFileAtomic(this.file(REMOVE), `${JSON.stringify([...new Set(ids)])}\n`, 0o600);
  }

  /**
   * Removes the images of earlier versions once no container uses them. Docker refuses (409) while
   * one does, e.g. the updater before it moved itself: such an image stays on the list and is
   * tried again a minute later. One Docker no longer knows (404) is done.
   */
  private async removeOldImages(t: number) {
    const ids = this.removals();
    if (!ids.length || t < this.removeAfter) return;
    this.removeAfter = t + 60_000;
    const keep: string[] = [];
    for (const id of ids) {
      if (id === this.current?.id || id === this.latest.id) continue;
      try {
        await this.d.docker.removeImage(id);
        this.log("info", `removed the old image ${shortId(id)}`);
      } catch (error) {
        if (!(error instanceof DockerError && error.status === 404)) keep.push(id);
      }
    }
    if (keep.length !== ids.length) this.toRemove(keep);
  }

  private async adoptName() {
    if (!this.d.self) return;
    const self = await this.d.docker.inspectContainer(this.d.self);
    const name = self?.Name.replace(/^\//, "") ?? "";
    if (!self || !name.endsWith(NEXT)) return;
    const canonical = name.slice(0, -NEXT.length);
    const old = await this.d.docker.inspectContainer(canonical);
    if (old) await this.d.docker.remove(old.Id);
    await this.d.docker.rename(self.Id, canonical);
    this.log("ok", `the updater now runs ${(await this.version(self.Image)) || shortId(self.Image)}`);
  }

  private writeStatus() {
    const status = {
      updatedAt: iso(this.d.now()),
      image: this.ref,
      state: this.state,
      current: this.current ?? { id: "", version: "" },
      latest: this.latest,
      lastCheckAt: this.lastCheckAt ? iso(this.lastCheckAt) : "",
      lastCheckOk: this.lastCheckOk,
      waitingSince: this.waitingSince ? iso(this.waitingSince) : "",
      deadline: this.waitingSince ? iso(this.waitingSince + this.settings.maxWaitMinutes * 60_000) : "",
      lastError: this.lastError,
      handled: this.handled,
    };
    writeFileAtomic(this.file(FILES.status), `${JSON.stringify(status)}\n`, 0o600);
  }
}

/** Whether ReviewBot reports a running check; not answering counts as idle. */
async function healthz(url: string): Promise<{ ok: boolean; busy: boolean }> {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5000) });
    const body = (await res.json()) as { ok?: boolean; busy?: boolean };
    return { ok: res.ok && body.ok === true, busy: body.busy === true };
  } catch {
    return { ok: false, busy: false };
  }
}

/** The container's command: runs until stopped. */
export async function runUpdater(env: NodeJS.ProcessEnv = process.env): Promise<never> {
  const seconds = (name: string, fallback: number) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n >= 0 ? Math.round(n / 60) : fallback;
  };
  const fallback = updatesSchema.parse({
    intervalMinutes: Math.max(1, seconds("UPDATE_INTERVAL", 5)),
    maxWaitMinutes: seconds("UPDATE_MAX_WAIT", 120),
  });
  const url = env.REVIEWBOT_URL || "http://reviewbot:8080";
  const configDir = env.DOCKER_CONFIG || "/root/.docker";
  const stateDir = env.UPDATER_STATE || "/state";
  const daemon = new UpdaterDaemon({
    docker: new Docker(socketRequest(env.DOCKER_SOCKET || "/var/run/docker.sock")),
    stateDir,
    container: env.REVIEWBOT_CONTAINER || "reviewbot",
    defaultImage: env.REVIEWBOT_IMAGE || "ghcr.io/hakuhonoo/reviewbot:latest",
    self: env.UPDATER_SELF ?? hostname(),
    auth: (repo) => registryAuth(configDir, repo),
    busy: async () => (await healthz(url)).busy,
    healthy: async () => (await healthz(url)).ok,
    now: Date.now,
    sleep: (ms) => sleep(ms),
    fallback,
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
  await daemon.start().catch((error) => daemon.log("error", `start: ${errorMessage(error)}`));
  for (;;) {
    try {
      await daemon.tick();
    } catch (error) {
      daemon.log("error", errorMessage(error));
    }
    await sleep(TICK_MS);
  }
}
