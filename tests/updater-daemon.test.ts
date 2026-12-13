import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ANNOUNCE_MS, pullStep, UpdaterDaemon, type DaemonDeps } from "../src/updater/daemon.js";
import { cloneSpec, Docker, DockerError, PullTracker, recreate, splitRef, type ContainerInfo, type DockerRequest, type ImageInfo, type PullProgress } from "../src/updater/docker.js";
import { parseLog, parseStatus, requestFile, settingsFile } from "../src/updater/protocol.js";
import { encodeAuth, registryAuth, registryOf, saveLogin } from "../src/updater/registry.js";
import { updatesSchema, type Updates } from "../src/config/schema.js";

const REPO = "ghcr.io/acme/reviewbot";

/** Image config as `docker build` leaves it: the image's own env, labels, command and healthcheck. */
const imageConfig = (version: string) => ({
  Env: ["PATH=/usr/bin", `REVIEWBOT_VERSION=${version}`],
  Labels: { "org.opencontainers.image.version": version },
  Cmd: ["reviewbot", "serve"],
  Entrypoint: ["/usr/bin/tini", "--", "/usr/local/bin/reviewbot-entrypoint"],
  WorkingDir: "/opt/reviewbot",
  Healthcheck: { Test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:8080/healthz || exit 1"] },
  ExposedPorts: { "8080/tcp": {} },
  Volumes: { "/data": {}, "/work": {} },
});

/** An in-memory Docker daemon with the calls the updater makes. */
class FakeDocker {
  containers = new Map<string, ContainerInfo>();
  images = new Map<string, ImageInfo>();
  /** What the registry would serve, by `repo:tag`. */
  remote = new Map<string, ImageInfo>();
  calls: string[] = [];
  pullError = "";
  /** Image ids removed with removeImage. */
  removed: string[] = [];
  failRename = (_to: string) => false;
  failStart = (_name: string, _image?: string) => false;
  /** Docker stops the container and then the call fails anyway (a timeout, a broken connection). */
  failStop = (_name: string) => false;
  failRemove = (_name: string) => false;
  /** Runs inside a pull, with the progress callback the updater passed. */
  duringPull = (_progress: (p: PullProgress) => void) => undefined as void;
  private seq = 0;

  addImage(id: string, version: string, ...refs: string[]) {
    const image = { Id: id, Config: imageConfig(version) };
    for (const key of [id, ...refs]) this.images.set(key, image);
    return image;
  }

  /** A container as compose creates it: the image config merged with the service's own. */
  addContainer(name: string, imageRef: string, own: { Env?: string[]; Labels?: Record<string, string>; Cmd?: string[] } = {}) {
    const image = this.images.get(imageRef)!;
    const id = `c${++this.seq}`.padEnd(64, "0");
    const base = image.Config!;
    this.containers.set(id, {
      Id: id,
      Name: `/${name}`,
      Image: image.Id,
      Config: { ...base, Image: imageRef, Hostname: id.slice(0, 12), Env: [...(base.Env ?? []), ...(own.Env ?? [])], Labels: { ...base.Labels, ...own.Labels }, ...(own.Cmd ? { Cmd: own.Cmd } : {}) },
      HostConfig: { RestartPolicy: { Name: "unless-stopped" }, Mounts: [{ Type: "volume", Source: "reviewbot-data", Target: "/data" }] },
      NetworkSettings: { Networks: { reviewbot: { Aliases: [name, id.slice(0, 12)], NetworkID: "n1", IPAddress: "172.18.0.2" } } },
      State: { Running: true, Status: "running" },
    });
    return id;
  }

  find(nameOrId: string) {
    return [...this.containers.values()].find((c) => c.Name === `/${nameOrId}` || c.Id.startsWith(nameOrId));
  }

  byName(name: string) {
    return this.find(name);
  }

  async inspectContainer(name: string) {
    const c = this.find(name);
    return c ? structuredClone(c) : null;
  }
  async inspectImage(ref: string) {
    const i = this.images.get(ref);
    return i ? structuredClone(i) : null;
  }
  async pull(repo: string, tag: string, auth?: string, onProgress?: (p: PullProgress) => void) {
    this.calls.push(`pull ${repo}:${tag}${auth ? " (auth)" : ""}`);
    this.duringPull(onProgress ?? (() => undefined));
    if (this.pullError) throw new Error(this.pullError);
    const image = this.remote.get(`${repo}:${tag}`);
    if (!image) throw new Error("manifest unknown");
    // Like Docker's containerd image store: the image the tag pointed to is forgotten, even while
    // a container runs it.
    const before = this.images.get(`${repo}:${tag}`);
    if (before && before.Id !== image.Id) this.images.delete(before.Id);
    this.images.set(`${repo}:${tag}`, image);
    this.images.set(image.Id, image);
  }
  async create(name: string, spec: Record<string, unknown>) {
    if (this.find(name)) throw new Error(`Conflict: the name ${name} is in use`);
    this.calls.push(`create ${name} ${String(spec.Image)}`);
    const id = `c${++this.seq}`.padEnd(64, "0");
    const { HostConfig, NetworkingConfig, ...config } = spec as { HostConfig: Record<string, unknown>; NetworkingConfig: { EndpointsConfig: Record<string, unknown> } };
    const image = this.images.get(String(spec.Image))!;
    this.containers.set(id, {
      Id: id,
      Name: `/${name}`,
      Image: image.Id,
      Config: { ...image.Config, ...config, Env: [...(image.Config?.Env ?? []), ...((config as { Env?: string[] }).Env ?? [])], Labels: { ...image.Config?.Labels, ...(config as { Labels?: Record<string, string> }).Labels } },
      HostConfig,
      NetworkSettings: { Networks: NetworkingConfig.EndpointsConfig as Record<string, never> },
      State: { Running: false, Status: "created" },
    });
    return id;
  }
  async start(id: string) {
    const c = this.find(id)!;
    this.calls.push(`start ${c.Name.slice(1)}`);
    if (this.failStart(c.Name.slice(1), c.Image)) {
      // A restart policy brings a crashing container back again and again.
      c.State = { Running: false, Status: "restarting", ExitCode: 1 };
      c.RestartCount = 1;
      return;
    }
    c.State = { Running: true, Status: "running" };
  }
  async stop(id: string) {
    const c = this.find(id)!;
    this.calls.push(`stop ${c.Name.slice(1)}`);
    c.State = { Running: false, Status: "exited", ExitCode: 0 };
    if (this.failStop(c.Name.slice(1))) throw new DockerError(500, "stop timed out");
  }
  async rename(id: string, name: string) {
    if (this.failRename(name)) throw new Error(`rename to ${name} failed`);
    if (this.find(name)) throw new Error(`Conflict: the name ${name} is in use`);
    const c = this.find(id)!;
    this.calls.push(`rename ${c.Name.slice(1)} ${name}`);
    c.Name = `/${name}`;
  }
  async remove(id: string) {
    const c = this.find(id)!;
    this.calls.push(`remove ${c.Name.slice(1)}`);
    if (this.failRemove(c.Name.slice(1))) throw new DockerError(500, "driver failed to remove root filesystem");
    this.containers.delete(c.Id);
  }
  async removeImage(id: string) {
    this.calls.push(`rmi ${id}`);
    if ([...this.containers.values()].some((c) => c.Image === id)) throw new DockerError(409, `conflict: image ${id} is being used by a running container`);
    if (this.removed.includes(id)) throw new DockerError(404, `No such image: ${id}`);
    this.removed.push(id);
  }
}

function harness(settings: Partial<Updates> = {}, extra: Partial<DaemonDeps> = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-daemon-"));
  const docker = new FakeDocker();
  docker.addImage("sha256:old", "1.0.0", `${REPO}:latest`);
  docker.remote.set(`${REPO}:latest`, { Id: "sha256:new", Config: imageConfig("1.1.0") });
  const bot = docker.addContainer("reviewbot", `${REPO}:latest`, { Env: ["GH_TOKEN=ghp_secret"], Labels: { "com.docker.compose.service": "reviewbot", "com.docker.compose.image": "sha256:old" } });
  const self = docker.addContainer("reviewbot-updater", `${REPO}:latest`, { Cmd: ["reviewbot", "updater"], Labels: { "com.docker.compose.service": "updater" } });
  writeFileSync(path.join(stateDir, "settings.json"), settingsFile(updatesSchema.parse(settings)));
  const clock = { now: Date.parse("2026-10-19T09:00:00Z"), busy: false as boolean | null, healthy: true };
  const deps: DaemonDeps = {
    docker: docker as unknown as Docker,
    stateDir,
    container: "reviewbot",
    defaultImage: `${REPO}:latest`,
    self: self.slice(0, 12),
    auth: () => "token",
    busy: async () => clock.busy,
    healthy: async () => clock.healthy,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    fallback: updatesSchema.parse({}),
    healthTimeoutMs: 10_000,
    ...extra,
  };
  const daemon = new UpdaterDaemon(deps);
  const status = () => parseStatus(readFileSync(path.join(stateDir, "status.json"), "utf8"))!;
  const log = () => parseLog(readFileSync(path.join(stateDir, "log.jsonl"), "utf8")).map((e) => e.text);
  const request = (id: string, action: "check" | "update", at?: number) => writeFileSync(path.join(stateDir, "request"), requestFile(id, action, at));
  const minutes = (m: number) => (clock.now += m * 60_000);
  return { docker, daemon, deps, clock, status, log, request, minutes, stateDir, bot };
}

describe("updater daemon", () => {
  it("waits while a check runs, then replaces the container with a copy on the new image", async () => {
    const h = harness();
    h.clock.busy = true;
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.calls).toContain(`pull ${REPO}:latest (auth)`);
    expect(h.status()).toMatchObject({ state: "waiting-idle", current: { id: "sha256:old", version: "1.0.0" }, latest: { id: "sha256:new", version: "1.1.0" }, lastCheckOk: true });
    expect(h.status().deadline).toBe("2026-10-19T11:00:00Z");
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:old");

    h.clock.busy = false;
    await h.daemon.tick();
    const fresh = h.docker.byName("reviewbot")!;
    expect(fresh.Image).toBe("sha256:new");
    expect(fresh.Id).not.toBe(h.bot);
    // Its own settings came along; the old image's version env and label did not.
    expect(fresh.Config.Env).toContain("GH_TOKEN=ghp_secret");
    expect(fresh.Config.Env).toContain("REVIEWBOT_VERSION=1.1.0");
    expect(fresh.Config.Env).not.toContain("REVIEWBOT_VERSION=1.0.0");
    expect(fresh.Config.Labels).toMatchObject({ "org.opencontainers.image.version": "1.1.0", "com.docker.compose.service": "reviewbot", "com.docker.compose.image": "sha256:new" });
    expect(fresh.NetworkSettings!.Networks!.reviewbot.Aliases).toEqual(["reviewbot"]);
    expect(h.docker.find("reviewbot-previous")).toBeUndefined();
    expect(h.status()).toMatchObject({ state: "idle", current: { id: "sha256:new", version: "1.1.0" } });
    expect(h.log()[0]).toBe("updated to 1.1.0");
    // Nothing secret in what the bot gets to read.
    expect(readFileSync(path.join(h.stateDir, "status.json"), "utf8") + readFileSync(path.join(h.stateDir, "log.jsonl"), "utf8")).not.toContain("ghp_secret");
  });

  it("switches while busy once the longest wait is over", async () => {
    const h = harness({ maxWaitMinutes: 30 });
    h.clock.busy = true;
    await h.daemon.start();
    await h.daemon.tick();
    h.minutes(29);
    await h.daemon.tick();
    expect(h.status().state).toBe("waiting-idle");
    h.minutes(2);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.log()).toContain("waited 30 min; interrupting the running check (it runs again after the restart)");
  });

  it("a bot that misses one probe still counts as busy; three in a row count as idle", async () => {
    const h = harness();
    h.clock.busy = true;
    await h.daemon.start();
    await h.daemon.tick();
    h.clock.busy = null;
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.status().state).toBe("waiting-idle");
    // It answers again: the count starts over.
    h.clock.busy = true;
    await h.daemon.tick();
    h.clock.busy = null;
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:old");
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.log()).toContain("ReviewBot did not answer 3 times in a row: it counts as idle");
  });

  it("with automatic updates off it only shows the new image, until Update now", async () => {
    const h = harness({ enabled: false });
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.status()).toMatchObject({ state: "idle", latest: { id: "sha256:new" }, current: { id: "sha256:old" } });
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:old");

    h.request("a1", "update");
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.status().handled).toBe("a1");
    expect(existsSync(path.join(h.stateDir, "request"))).toBe(false);
    expect(h.log()).toContain("update requested by ReviewBot");
  });

  it("waits for the window, which Update now ignores", async () => {
    const h = harness({ window: "02:00-06:00" });
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.status().state).toBe("waiting-window");
    h.request("b2", "update");
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
  });

  it("checks on the interval, and at once on request", async () => {
    const h = harness({ intervalMinutes: 10, enabled: false });
    await h.daemon.start();
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.docker.calls.filter((c) => c.startsWith("pull"))).toHaveLength(1);
    h.request("c3", "check");
    await h.daemon.tick();
    expect(h.docker.calls.filter((c) => c.startsWith("pull"))).toHaveLength(2);
    h.minutes(10);
    await h.daemon.tick();
    expect(h.docker.calls.filter((c) => c.startsWith("pull"))).toHaveLength(3);
  });

  it("follows the tag from the settings", async () => {
    const h = harness({ tag: "1.0.5" });
    h.docker.remote.set(`${REPO}:1.0.5`, { Id: "sha256:pinned", Config: imageConfig("1.0.5") });
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.calls).toContain(`pull ${REPO}:1.0.5 (auth)`);
    expect(h.docker.byName("reviewbot")!.Config.Image).toBe(`${REPO}:1.0.5`);
  });

  it("reports a failed pull, and the login hint", async () => {
    const h = harness();
    h.docker.pullError = "unauthorized";
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.status()).toMatchObject({ state: "error", lastCheckOk: false });
    expect(h.status().lastError).toMatch(/registry login.*unauthorized/);
  });

  it("rolls back when the new container does not come up, and tries that image again only on request", async () => {
    const h = harness();
    h.docker.failStart = (name, image) => name === "reviewbot" && image === "sha256:new";
    h.clock.healthy = false;
    await h.daemon.start();
    await h.daemon.tick();
    const back = h.docker.byName("reviewbot")!;
    expect(back.Id).toBe(h.bot);
    expect(h.docker.calls.slice(-2)).toEqual(["rename reviewbot-previous reviewbot", "start reviewbot"]);
    expect(h.docker.containers.size).toBe(2);
    expect(h.status().lastError).toMatch(/previous container runs again: the new container stopped/);

    h.docker.calls = [];
    h.minutes(60);
    await h.daemon.tick();
    expect(h.docker.calls.some((c) => c.startsWith("create"))).toBe(false);
    expect(h.status()).toMatchObject({ state: "error", latest: { id: "sha256:new" }, lastCheckOk: true });
    expect(h.status().lastError).toMatch(/not tried again automatically/);

    h.docker.failStart = () => false;
    h.clock.healthy = true;
    h.request("e5", "update");
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.status().state).toBe("idle");
  });

  it("an update whose stop fails starts the bot again and says whether it runs", async () => {
    const h = harness();
    h.docker.failStop = (name) => name === "reviewbot";
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, State: { Running: true } });
    expect(h.status()).toMatchObject({ state: "error" });
    expect(h.status().lastError).toMatch(/previous container runs again: stop timed out/);
  });

  it("an update that worked is not a failure when the old container cannot be removed", async () => {
    const h = harness();
    h.docker.failRemove = (name) => name === "reviewbot-previous";
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.status()).toMatchObject({ state: "idle", lastError: "" });
    expect(h.log()).toContain("updated to 1.1.0");
    expect(h.log().some((t) => /reviewbot-previous could not be removed/.test(t))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(h.stateDir, "remove.json"), "utf8"))).toEqual(["sha256:old"]);
  });

  it("finishes a switch the updater died in: the bot was stopped and renamed, no new one yet", async () => {
    const h = harness({ enabled: false });
    await h.docker.stop(h.bot);
    await h.docker.rename(h.bot, "reviewbot-previous");
    writeFileSync(path.join(h.stateDir, "switching.json"), "{}\n");
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, State: { Running: true } });
    expect(h.docker.byName("reviewbot-previous")).toBeUndefined();
    expect(h.status().current.id).toBe("sha256:old");
    expect(h.log()).toContain("a switch was cut short (the updater stopped): the previous reviewbot runs again");
    expect(existsSync(path.join(h.stateDir, "switching.json"))).toBe(false);
  });

  it("finishes a switch the updater died in: the new one was made but not started (no marker either)", async () => {
    const h = harness({ enabled: false });
    h.docker.addImage("sha256:new", "1.1.0", `${REPO}:1.1.0`);
    await h.docker.stop(h.bot);
    await h.docker.rename(h.bot, "reviewbot-previous");
    await h.docker.create("reviewbot", { Image: `${REPO}:1.1.0`, HostConfig: {}, NetworkingConfig: { EndpointsConfig: {} } });
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, Image: "sha256:old", State: { Running: true } });
    expect([...h.docker.containers.values()].map((c) => c.Name).sort()).toEqual(["/reviewbot", "/reviewbot-updater"]);
  });

  it("starts the bot again when the updater died after stopping it", async () => {
    const h = harness({ enabled: false });
    await h.docker.stop(h.bot);
    writeFileSync(path.join(h.stateDir, "switching.json"), "{}\n");
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, State: { Running: true } });
    expect(existsSync(path.join(h.stateDir, "switching.json"))).toBe(false);
  });

  it("leaves a bot stopped by hand alone, and removes a -previous left over by a switch that worked", async () => {
    const h = harness({ enabled: false });
    await h.docker.stop(h.bot);
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.State!.Running).toBe(false);

    await h.docker.start(h.bot);
    const left = h.docker.addContainer("reviewbot-previous", `${REPO}:latest`);
    await h.docker.stop(left);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")).toBeUndefined();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, State: { Running: true } });
  });

  it("a switch cut short after the new version answered keeps the new version", async () => {
    const h = harness({ enabled: false });
    h.docker.addImage("sha256:new", "1.1.0", `${REPO}:1.1.0`);
    await h.docker.stop(h.bot);
    await h.docker.rename(h.bot, "reviewbot-previous");
    const id = await h.docker.create("reviewbot", { Image: `${REPO}:1.1.0`, HostConfig: {}, NetworkingConfig: { EndpointsConfig: {} } });
    await h.docker.start(id);
    writeFileSync(path.join(h.stateDir, "switching.json"), "{}\n");
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.docker.byName("reviewbot-previous")).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(h.stateDir, "remove.json"), "utf8"))).toEqual(["sha256:old"]);
  });

  it("a switch cut short before the new version answered keeps -previous while it starts, then rolls back", async () => {
    const h = harness({ enabled: false });
    h.docker.addImage("sha256:new", "1.1.0", `${REPO}:1.1.0`);
    await h.docker.stop(h.bot);
    await h.docker.rename(h.bot, "reviewbot-previous");
    const id = await h.docker.create("reviewbot", { Image: `${REPO}:1.1.0`, HostConfig: {}, NetworkingConfig: { EndpointsConfig: {} } });
    await h.docker.start(id);
    writeFileSync(path.join(h.stateDir, "switching.json"), "{}\n");
    h.clock.healthy = false;
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")!).toMatchObject({ Id: h.bot, State: { Running: false } });
    expect(h.docker.byName("reviewbot")!.Id).toBe(id);
    expect(existsSync(path.join(h.stateDir, "switching.json"))).toBe(true);

    h.clock.now += 9_000;
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")!.Id).toBe(h.bot);

    h.clock.now += 1_000;
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")).toBeUndefined();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, Image: "sha256:old", State: { Running: true } });
    expect(h.docker.containers.has(id)).toBe(false);
    expect(h.log()).toContain("a switch was cut short (the updater stopped): the previous reviewbot runs again");
    expect(existsSync(path.join(h.stateDir, "switching.json"))).toBe(false);
  });

  it("a new version that answers while the updater waits for it keeps the new version", async () => {
    const h = harness({ enabled: false });
    h.docker.addImage("sha256:new", "1.1.0", `${REPO}:1.1.0`);
    await h.docker.stop(h.bot);
    await h.docker.rename(h.bot, "reviewbot-previous");
    const id = await h.docker.create("reviewbot", { Image: `${REPO}:1.1.0`, HostConfig: {}, NetworkingConfig: { EndpointsConfig: {} } });
    await h.docker.start(id);
    h.clock.healthy = false;
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")!.Id).toBe(h.bot);
    h.clock.healthy = true;
    h.clock.now += 5_000;
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")).toBeUndefined();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: id, Image: "sha256:new", State: { Running: true } });
  });

  it("never removes a -previous that runs beside a bot that does not answer: it rolls back instead, and logs a failure once", async () => {
    const h = harness({ enabled: false });
    h.docker.addImage("sha256:new", "1.1.0", `${REPO}:1.1.0`);
    await h.docker.rename(h.bot, "reviewbot-previous");
    const id = await h.docker.create("reviewbot", { Image: `${REPO}:1.1.0`, HostConfig: {}, NetworkingConfig: { EndpointsConfig: {} } });
    await h.docker.start(id);
    h.clock.healthy = false;
    h.docker.failRename = (to) => to === "reviewbot";
    await h.daemon.start();
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-previous")!).toMatchObject({ Id: h.bot, State: { Running: true } });
    expect(h.log().filter((t) => t.startsWith("could not finish an interrupted switch"))).toHaveLength(1);
    h.docker.failRename = () => false;
    h.minutes(1);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!).toMatchObject({ Id: h.bot, State: { Running: true } });
  });

  it("a finished switch leaves no marker", async () => {
    const h = harness();
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(existsSync(path.join(h.stateDir, "switching.json"))).toBe(false);
  });

  it("a failed image stays failed across a restart of the updater", async () => {
    const h = harness();
    h.clock.healthy = false;
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.status().state).toBe("error");
    h.clock.healthy = true;
    h.docker.calls = [];
    const restarted = new UpdaterDaemon(h.deps);
    await restarted.start();
    h.minutes(60);
    await restarted.tick();
    expect(h.docker.calls.some((c) => c.startsWith("create") || c.startsWith("stop"))).toBe(false);
    expect(h.status()).toMatchObject({ state: "error", latest: { id: "sha256:new" } });

    // A newer image clears it, in the file too.
    h.docker.remote.set(`${REPO}:latest`, { Id: "sha256:newer", Config: imageConfig("1.2.0") });
    h.minutes(5);
    await restarted.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:newer");
    expect(existsSync(path.join(h.stateDir, "failed.json"))).toBe(false);
  });

  it("drops an Update now that waited too long for the updater, and takes a recent one", async () => {
    const h = harness({ enabled: false });
    h.request("f6", "update", h.clock.now - 7 * 24 * 60 * 60_000);
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:old");
    expect(h.status().handled).toBe("f6");
    expect(h.log().some((t) => /^dropped the update request from .*waited too long/.test(t))).toBe(true);
    expect(existsSync(path.join(h.stateDir, "request"))).toBe(false);

    h.request("f7", "update", h.clock.now - 60_000);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
  });

  it("after a failed image, a newer one is tried automatically", async () => {
    const h = harness();
    h.clock.healthy = false;
    await h.daemon.start();
    await h.daemon.tick();
    h.clock.healthy = true;
    h.docker.remote.set(`${REPO}:latest`, { Id: "sha256:newer", Config: imageConfig("1.2.0") });
    h.minutes(5);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:newer");
  });

  it("rolls back when the new container runs but never answers", async () => {
    const h = harness();
    h.clock.healthy = false;
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Id).toBe(h.bot);
    expect(h.status().lastError).toMatch(/did not answer within 10s/);
  });

  it("remembers image configs across restarts, for when Docker forgot the old image", async () => {
    const h = harness({ enabled: false });
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.images.has("sha256:old")).toBe(false);
    const restarted = new UpdaterDaemon(h.deps);
    await restarted.start();
    h.request("d4", "update");
    await restarted.tick();
    expect(h.docker.byName("reviewbot")!.Config.Env).toEqual(["PATH=/usr/bin", "REVIEWBOT_VERSION=1.1.0", "GH_TOKEN=ghp_secret"]);
  });

  it("removes the old image once the updater no longer runs it either", async () => {
    const h = harness();
    await h.daemon.start();
    await h.daemon.tick();
    // The bot moved; the updater still runs the old image, so Docker refuses for now.
    await h.daemon.tick();
    expect(h.docker.removed).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(h.stateDir, "remove.json"), "utf8"))).toEqual(["sha256:old"]);

    const next = h.docker.byName("reviewbot-updater-next")!;
    const copy = new UpdaterDaemon({ ...h.deps, self: next.Id.slice(0, 12) });
    await copy.start();
    await copy.tick();
    expect(h.docker.removed).toEqual(["sha256:old"]);
    expect(JSON.parse(readFileSync(path.join(h.stateDir, "remove.json"), "utf8"))).toEqual([]);
    expect(h.log()).toContain("removed the old image old");
  });

  it("removes an image that was pulled but never run once a newer one replaced it, and keeps the list", async () => {
    const h = harness({ enabled: false, intervalMinutes: 5 });
    await h.daemon.start();
    await h.daemon.tick();
    h.docker.remote.set(`${REPO}:latest`, { Id: "sha256:newer", Config: imageConfig("1.2.0") });
    h.minutes(5);
    await h.daemon.tick();
    // The list waits a minute between tries; "new" was never run, so nothing holds it.
    h.minutes(1);
    await h.daemon.tick();
    expect(h.docker.removed).toEqual(["sha256:new"]);

    h.request("a7", "update");
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:newer");
    h.docker.remote.set(`${REPO}:latest`, { Id: "sha256:newest", Config: imageConfig("1.3.0") });
    h.request("a8", "check");
    await h.daemon.tick();
    // Both stay listed: the old image (the updater still runs it) and none is lost to the newer entry.
    expect(JSON.parse(readFileSync(path.join(h.stateDir, "remove.json"), "utf8"))).toEqual(["sha256:old"]);
  });

  it("an image Docker already forgot counts as removed", async () => {
    const h = harness();
    h.docker.removed.push("sha256:old");
    await h.daemon.start();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    // The old updater is gone, so nothing runs the old image any more.
    await h.docker.remove(h.docker.byName("reviewbot-updater")!.Id);
    const copy = new UpdaterDaemon({ ...h.deps, self: "" });
    await copy.start();
    await copy.tick();
    expect(JSON.parse(readFileSync(path.join(h.stateDir, "remove.json"), "utf8"))).toEqual([]);
  });

  it("reports the steps of a pull and of the switch while they run, and clears them after", async () => {
    const h = harness();
    const pulling: string[] = [];
    const downloading = (current: number): PullProgress => ({ phase: "downloading", current, total: 450e6, layers: 3, done: 1 });
    h.docker.duringPull = (progress) => {
      pulling.push(h.status().step);
      progress(downloading(120e6));
      pulling.push(h.status().step);
      // Within a second: not written again (a pull reports many times a second)…
      progress(downloading(130e6));
      pulling.push(h.status().step);
      // …later it is, which also keeps the heartbeat going.
      h.clock.now += 1_000;
      progress(downloading(300e6));
      pulling.push(`${h.status().step} @ ${h.status().updatedAt}`);
    };
    // What the status says at each Docker call of the switch.
    const switching: string[] = [];
    const push = h.docker.calls.push.bind(h.docker.calls);
    h.docker.calls.push = (...calls: string[]) => {
      for (const call of calls) if (/^(stop|create|start) reviewbot$|^create reviewbot /.test(call)) switching.push(`${call}: ${h.status().state} / ${h.status().step}`);
      return push(...calls);
    };
    let answers = 0;
    h.deps.healthy = async () => ++answers > 1;
    await h.daemon.start();
    await h.daemon.tick();

    expect(pulling).toEqual([
      `asking the registry for ${REPO}:latest`,
      "downloading the image: 120 MB of 450 MB",
      "downloading the image: 120 MB of 450 MB",
      "downloading the image: 300 MB of 450 MB @ 2026-10-19T09:00:01Z",
    ]);
    expect(switching).toEqual([
      "stop reviewbot: updating / stopping the running version",
      `create reviewbot ${REPO}:latest: updating / starting the new version`,
      "start reviewbot: updating / starting the new version",
    ]);
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
    expect(h.status()).toMatchObject({ state: "idle", step: "" });
  });

  it("announces the switch for longer than ReviewBot's status poll before it stops ReviewBot", async () => {
    const h = harness();
    const seen: string[] = [];
    h.deps.sleep = async (ms) => {
      seen.push(`${ms} ms: ${h.status().state} / ${h.status().step} / ${h.docker.byName("reviewbot")!.State!.Status}`);
      h.clock.now += ms;
    };
    await h.daemon.start();
    await h.daemon.tick();
    expect(seen[0]).toBe(`${ANNOUNCE_MS} ms: updating / ReviewBot restarts in a few seconds / running`);
    expect(ANNOUNCE_MS).toBeGreaterThan(2 * 3_000);
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:new");
  });

  it("names the wait for the new version, and the rollback, as steps", async () => {
    const h = harness();
    h.clock.healthy = false;
    const steps: string[] = [];
    h.deps.sleep = async (ms) => {
      steps.push(h.status().step);
      h.clock.now += ms;
    };
    let rollback = "";
    const push = h.docker.calls.push.bind(h.docker.calls);
    h.docker.calls.push = (...calls: string[]) => {
      if (calls.includes("remove reviewbot")) rollback = h.status().step;
      return push(...calls);
    };
    await h.daemon.start();
    await h.daemon.tick();
    expect(steps[0]).toBe("ReviewBot restarts in a few seconds");
    expect(steps[1]).toBe("waiting for the new version to answer (0s)");
    expect(steps.at(-1)).toBe("waiting for the new version to answer (8s)");
    expect(rollback).toBe("the new version did not come up: starting the previous one again");
    expect(h.docker.byName("reviewbot")!.Id).toBe(h.bot);
    expect(h.status()).toMatchObject({ state: "error", step: "" });
  });

  it("then moves itself to the new image: the copy takes over its name", async () => {
    const h = harness();
    await h.daemon.start();
    await h.daemon.tick();
    await h.daemon.tick();
    const next = h.docker.byName("reviewbot-updater-next")!;
    expect(next.Image).toBe("sha256:new");
    expect(next.Config.Cmd).toEqual(["reviewbot", "updater"]);
    expect(next.State!.Running).toBe(true);

    const copy = new UpdaterDaemon({ ...h.deps, self: next.Id.slice(0, 12) });
    h.docker.calls.length = 0;
    expect(await copy.start()).toBe(true);
    // It checked for updates before it removed the older updater.
    expect(h.docker.calls).toEqual([`pull ${REPO}:latest (auth)`, "remove reviewbot-updater", "rename reviewbot-updater-next reviewbot-updater"]);
    expect(h.docker.byName("reviewbot-updater")!.Id).toBe(next.Id);
    expect([...h.docker.containers.values()].map((c) => c.Name).sort()).toEqual(["/reviewbot", "/reviewbot-updater"]);
    expect(h.log()).toContain("the updater now runs 1.1.0");
    // Its first tick does not pull again.
    h.docker.calls.length = 0;
    await copy.tick();
    expect(h.docker.calls.filter((c) => c.startsWith("pull"))).toEqual([]);
  });

  it("a copy that cannot check for updates stops itself, and the older updater stays until a newer image", async () => {
    const h = harness();
    await h.daemon.start();
    await h.daemon.tick();
    await h.daemon.tick();
    const next = h.docker.byName("reviewbot-updater-next")!;
    const old = h.docker.byName("reviewbot-updater")!;

    h.docker.pullError = "unauthorized";
    const copy = new UpdaterDaemon({ ...h.deps, self: next.Id.slice(0, 12) });
    expect(await copy.start()).toBe(false);
    expect(h.docker.byName("reviewbot-updater")!.Id).toBe(old.Id);
    expect(h.docker.byName("reviewbot-updater-next")!.State).toMatchObject({ Running: false, Status: "exited" });
    expect(h.log()).toContain("the updater on 1.1.0 could not check for updates; the previous updater keeps running");

    // The older one keeps working; at its next try it removes the copy and does not move to that image again.
    h.docker.pullError = "";
    h.minutes(10);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-updater-next")).toBeUndefined();
    expect(h.log()).toContain("the updater on 1.1.0 did not take over; this one stays on 1.0.0 until a newer image");
    h.minutes(30);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-updater-next")).toBeUndefined();
    expect(h.docker.byName("reviewbot-updater")!.Id).toBe(old.Id);

    // A newer image: ReviewBot moves to it, and the updater tries again.
    h.docker.remote.set(`${REPO}:latest`, { Id: "sha256:newer", Config: imageConfig("1.2.0") });
    h.request("e1", "check");
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot")!.Image).toBe("sha256:newer");
    expect(h.docker.byName("reviewbot-updater-next")!.Image).toBe("sha256:newer");
  });

  it("a copy that cannot check, and that Docker refuses to stop, still does not carry on", async () => {
    const h = harness();
    await h.daemon.start();
    await h.daemon.tick();
    await h.daemon.tick();
    const next = h.docker.byName("reviewbot-updater-next")!;
    h.docker.pullError = "unauthorized";
    h.docker.stop = async () => {
      throw new DockerError(500, "stop refused");
    };
    const copy = new UpdaterDaemon({ ...h.deps, self: next.Id.slice(0, 12) });
    expect(await copy.start()).toBe(false);
    expect(h.log()).toContain("could not stop this copy: stop refused");
    expect(h.docker.byName("reviewbot-updater")).toBeDefined();
  });

  it("a copy that never takes over (it does not run) is removed at the next try", async () => {
    const h = harness();
    h.docker.failStart = (name) => name === "reviewbot-updater-next";
    await h.daemon.start();
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-updater-next")!.State!.Status).toBe("restarting");
    h.minutes(10);
    await h.daemon.tick();
    expect(h.docker.byName("reviewbot-updater-next")).toBeUndefined();
    expect(h.log()).toContain("the updater on 1.1.0 did not take over; this one stays on 1.0.0 until a newer image");
  });
});

describe("docker helpers", () => {
  it("split image references, ports and digests included", () => {
    expect(splitRef("ghcr.io/acme/reviewbot:1.4")).toEqual({ repo: "ghcr.io/acme/reviewbot", tag: "1.4" });
    expect(splitRef("localhost:5000/reviewbot")).toEqual({ repo: "localhost:5000/reviewbot", tag: "latest" });
    expect(splitRef("localhost:5000/reviewbot:dev")).toEqual({ repo: "localhost:5000/reviewbot", tag: "dev" });
    expect(splitRef("reviewbot@sha256:abc")).toEqual({ repo: "reviewbot", tag: "latest" });
  });

  it("a clone keeps the container's own settings and leaves the image's to the new image", () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    const id = docker.addContainer("reviewbot", "img:latest", { Env: ["A=1"], Labels: { own: "yes" }, Cmd: ["reviewbot", "updater"] });
    const spec = cloneSpec(docker.find(id)!, docker.images.get("sha256:old")!, "img:2");
    expect(spec).toMatchObject({ Image: "img:2", Env: ["A=1"], Labels: { own: "yes" }, Cmd: ["reviewbot", "updater"] });
    for (const key of ["Entrypoint", "WorkingDir", "Healthcheck", "ExposedPorts", "Volumes", "Hostname"]) expect(spec).not.toHaveProperty(key);
    expect(spec.HostConfig).toMatchObject({ RestartPolicy: { Name: "unless-stopped" } });
    expect(spec.NetworkingConfig.EndpointsConfig).toEqual({ reviewbot: { Aliases: ["reviewbot"] } });
  });

  it("without the old image's config, the new image's env and labels win", () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    const id = docker.addContainer("reviewbot", "img:latest", { Env: ["GH_TOKEN=x"], Labels: { own: "yes" } });
    const spec = cloneSpec(docker.find(id)!, null, "img:2", { Id: "sha256:new", Config: imageConfig("2.0.0") });
    expect(spec.Env).toEqual(["GH_TOKEN=x"]);
    expect(spec.Labels).toEqual({ own: "yes" });
    expect(spec).not.toHaveProperty("Hostname");
  });

  it("recreate starts the old container again even when it cannot get its name back", async () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    docker.addImage("sha256:new", "2.0.0", "img:2");
    const id = docker.addContainer("reviewbot", "img:latest");
    docker.failStart = (name) => name === "reviewbot";
    docker.failRename = (to) => to === "reviewbot";
    const options = { imageInfo: async () => null, healthy: async () => false, timeoutMs: 1000, stopSeconds: 1, sleep: async () => undefined, now: Date.now };
    await expect(recreate(docker as unknown as Docker, "reviewbot", "img:2", options)).rejects.toThrow(/stopped/);
    const old = docker.find(id)!;
    expect(old.Name).toBe("/reviewbot-previous");
    expect(old.State!.Running).toBe(true);
  });

  it("recreate starts the old container again when renaming it away fails", async () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    const id = docker.addContainer("reviewbot", "img:latest");
    docker.failRename = (to) => to === "reviewbot-previous";
    const options = { imageInfo: async () => null, healthy: async () => true, timeoutMs: 1000, stopSeconds: 1, sleep: async () => undefined, now: Date.now };
    await expect(recreate(docker as unknown as Docker, "reviewbot", "img:latest", options)).rejects.toThrow(/rename to reviewbot-previous failed/);
    expect(docker.find(id)!).toMatchObject({ Name: "/reviewbot", State: { Running: true } });
  });

  it("recreate starts the old container again when its stop fails after Docker stopped it", async () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    const id = docker.addContainer("reviewbot", "img:latest");
    docker.failStop = (name) => name === "reviewbot";
    const options = { imageInfo: async () => null, healthy: async () => true, timeoutMs: 1000, stopSeconds: 1, sleep: async () => undefined, now: Date.now };
    await expect(recreate(docker as unknown as Docker, "reviewbot", "img:latest", options)).rejects.toThrow(/stop timed out/);
    expect(docker.find(id)!).toMatchObject({ Name: "/reviewbot", State: { Running: true } });
  });

  it("recreate rolls back even when telling the step fails (a full disk)", async () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    docker.addImage("sha256:new", "2.0.0", "img:2");
    const id = docker.addContainer("reviewbot", "img:latest");
    docker.failStart = (_name, image) => image === "sha256:new";
    const progress = (step: string) => {
      if (/did not come up/.test(step)) throw new Error("ENOSPC: no space left on device");
    };
    const options = { imageInfo: async () => null, healthy: async () => false, timeoutMs: 1000, stopSeconds: 1, sleep: async () => undefined, now: Date.now, progress };
    await expect(recreate(docker as unknown as Docker, "reviewbot", "img:2", options)).rejects.toThrow(/the new container stopped/);
    expect(docker.find(id)!).toMatchObject({ Name: "/reviewbot", State: { Running: true } });
    expect(docker.containers.size).toBe(1);
  });

  it("recreate succeeds when only removing the old container fails, and says so", async () => {
    const docker = new FakeDocker();
    docker.addImage("sha256:old", "1.0.0", "img:latest");
    docker.addImage("sha256:new", "2.0.0", "img:2");
    docker.addContainer("reviewbot", "img:latest");
    docker.failRemove = (name) => name === "reviewbot-previous";
    const warnings: string[] = [];
    const options = { imageInfo: async () => null, healthy: async () => true, timeoutMs: 1000, stopSeconds: 1, sleep: async () => undefined, now: Date.now, warn: (t: string) => warnings.push(t) };
    await recreate(docker as unknown as Docker, "reviewbot", "img:2", options);
    expect(docker.find("reviewbot")!).toMatchObject({ Image: "sha256:new", State: { Running: true } });
    expect(warnings).toEqual(["the new version runs, but the previous container reviewbot-previous could not be removed: driver failed to remove root filesystem"]);
  });

  it("recreate refuses a missing container", async () => {
    await expect(
      recreate(new FakeDocker() as unknown as Docker, "reviewbot", "img:2", { imageInfo: async () => null, healthy: async () => true, timeoutMs: 1, stopSeconds: 1, sleep: async () => undefined, now: Date.now })
    ).rejects.toThrow(/no container reviewbot/);
  });

  it("follows a pull's progress layer by layer", () => {
    const tracker = new PullTracker();
    const feed = (...events: object[]) => events.map((e) => tracker.add(JSON.stringify(e)));
    expect(feed({ status: "Pulling from acme/reviewbot", id: "latest" })).toEqual([false]);
    expect(tracker.add("not json")).toBe(false);
    feed({ status: "Already exists", id: "a" }, { status: "Pulling fs layer", id: "b" }, { status: "Pulling fs layer", id: "c" });
    expect(tracker.progress()).toEqual({ phase: "waiting", current: 0, total: 0, layers: 3, done: 1 });
    expect(pullStep(tracker.progress())).toBe("");
    feed({ status: "Downloading", id: "b", progressDetail: { current: 50e6, total: 100e6 } }, { status: "Downloading", id: "c", progressDetail: { current: 10e6, total: 300e6 } });
    expect(pullStep(tracker.progress())).toBe("downloading the image: 60 MB of 400 MB");
    feed({ status: "Download complete", id: "b" });
    expect(tracker.progress()).toMatchObject({ phase: "downloading", current: 110e6, total: 400e6 });
    feed({ status: "Download complete", id: "c" }, { status: "Extracting", id: "b", progressDetail: { current: 1, total: 100e6 } }, { status: "Pull complete", id: "b" });
    expect(pullStep(tracker.progress())).toBe("unpacking the image (2 of 3 layers ready)");
  });

  it("a pull reports progress from the stream as it arrives, lines split across chunks included", async () => {
    const stream = [
      '{"status":"Pulling fs layer","id":"b"}\n{"status":"Downloading","id":"b","progressDetail":{"curr',
      'ent":5000000,"total":10000000}}\n',
      '{"status":"Download complete","id":"b"}\n{"status":"Pull complete","id":"b"}\n{"status":"Status: Downloaded newer image"}\n',
    ];
    const send: DockerRequest = async (_method, _p, options) => {
      for (const chunk of stream) options?.onData?.(chunk);
      return { status: 200, text: stream.join("") };
    };
    const seen: string[] = [];
    await new Docker(send).pull("ghcr.io/acme/reviewbot", "latest", undefined, (p) => seen.push(`${p.phase} ${p.current}/${p.total}`));
    // One call per chunk that changed something.
    expect(seen).toEqual(["waiting 0/0", "downloading 5000000/10000000", "extracting 10000000/10000000"]);
  });

  it("the API client reports errors from the message and from a pull's progress stream", async () => {
    const answers: Record<string, { status: number; text: string }> = {
      "GET /containers/nope/json": { status: 404, text: '{"message":"No such container: nope"}' },
      "POST /images/create": { status: 200, text: '{"status":"Pulling"}\n{"errorDetail":{"message":"denied: permission_denied"},"error":"denied"}\n' },
      "POST /containers/x/start": { status: 500, text: '{"message":"port is already allocated"}' },
    };
    const seen: Array<{ path: string; headers?: Record<string, string> }> = [];
    const send: DockerRequest = async (method, p, options) => {
      seen.push({ path: p, headers: options?.headers });
      return answers[`${method} ${p.split("?")[0]}`] ?? { status: 204, text: "" };
    };
    const docker = new Docker(send);
    expect(await docker.inspectContainer("nope")).toBeNull();
    await expect(docker.pull("ghcr.io/acme/reviewbot", "latest", "AUTH")).rejects.toThrow("denied: permission_denied");
    expect(seen[1]).toEqual({ path: "/images/create?fromImage=ghcr.io%2Facme%2Freviewbot&tag=latest", headers: { "X-Registry-Auth": "AUTH" } });
    await expect(docker.start("x")).rejects.toThrow("port is already allocated");
  });
});

describe("registry login", () => {
  it("is stored like docker login, read back as a pull header, and other logins stay", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewbot-registry-"));
    expect(registryOf("ghcr.io/acme/reviewbot")).toBe("ghcr.io");
    expect(registryOf("localhost:5000/x")).toBe("localhost:5000");
    expect(registryOf("library/node")).toBe("docker.io");
    expect(registryAuth(dir, "ghcr.io/acme/reviewbot")).toBeUndefined();
    // A login written by `docker login` in the old docker:cli updater.
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auths: { "registry.example.com": { auth: Buffer.from("bob:old").toString("base64") } } }));
    saveLogin(dir, "ghcr.io", "alice", "ghp_token");
    const header = JSON.parse(Buffer.from(registryAuth(dir, "ghcr.io/acme/reviewbot")!, "base64url").toString("utf8"));
    expect(header).toEqual({ username: "alice", password: "ghp_token", serveraddress: "ghcr.io" });
    expect(JSON.parse(Buffer.from(registryAuth(dir, "registry.example.com/x")!, "base64url").toString("utf8"))).toMatchObject({ username: "bob", password: "old" });
    // The daemon decodes with Go's base64.URLEncoding, which needs the `=` padding.
    for (const header of [registryAuth(dir, "ghcr.io/acme/reviewbot")!, encodeAuth({ username: "a", password: "bc", serveraddress: "x" })]) {
      expect(header.length % 4).toBe(0);
      expect(header).toMatch(/^[A-Za-z0-9_-]+=*$/);
    }
    expect(encodeAuth({ a: "??>" })).toBe(Buffer.from('{"a":"??>"}').toString("base64").replace(/\+/g, "-").replace(/\//g, "_"));
    // URL-safe: "+" becomes "-" (and "/" becomes "_").
    expect(encodeAuth({ a: "??>" })).toBe("eyJhIjoiPz8-In0=");
    expect(() => saveLogin(dir, "ghcr.io/evil path", "a", "b")).toThrow(/registry host/);
    expect(() => saveLogin(dir, "ghcr.io", "a", "")).toThrow(/token/);
  });
});
