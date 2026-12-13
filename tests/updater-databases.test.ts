import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Docker } from "../src/updater/docker.js";
import { ABSENT_POLL_MS, DatabaseKeeper, RETRY_MS, serverSpec, STATUS_HEARTBEAT_MS } from "../src/updater/databases.js";
import { DATABASE_FILES, parseServerStatuses, wantedFile } from "../src/updater/protocol.js";

const PW = "c".repeat(48);

/** A Docker with one bot container on one network; records what the keeper asks for. */
function fakeDocker(opts: { image?: boolean; failPull?: boolean } = {}) {
  const calls: string[] = [];
  const inspected = { count: 0 };
  let image = opts.image ?? false;
  const containers = new Map<string, { Id: string; State: { Running: boolean }; spec?: unknown }>();
  containers.set("reviewbot", { Id: "bot", State: { Running: true } });
  const docker = {
    inspectImage: async () => {
      inspected.count++;
      return image ? { Id: "sha256:pg", Size: 92_000_000 } : null;
    },
    inspectContainer: async (name: string) => {
      inspected.count++;
      const c = containers.get(name);
      const spec = c?.spec as { Labels?: Record<string, string>; HostConfig?: Record<string, unknown> } | undefined;
      return c ? { ...c, Name: name, Config: { Labels: spec?.Labels ?? {} }, HostConfig: spec?.HostConfig ?? {}, NetworkSettings: name === "reviewbot" ? { Networks: { reviewbot_default: {} } } : {} } : null;
    },
    pull: async (repo: string, tag: string, _auth: unknown, progress?: (p: unknown) => void) => {
      calls.push(`pull ${repo}:${tag}`);
      progress?.({ phase: "downloading", current: 10e6, total: 92e6, layers: 3, done: 1 });
      if (opts.failPull) throw new Error("toomanyrequests: rate limit");
      image = true;
    },
    create: async (name: string, spec: unknown) => {
      calls.push(`create ${name}`);
      containers.set(name, { Id: `id-${name}`, State: { Running: false }, spec });
      return `id-${name}`;
    },
    start: async (id: string) => {
      calls.push(`start ${id}`);
      for (const c of containers.values()) if (c.Id === id) c.State.Running = true;
    },
    remove: async (id: string) => {
      calls.push(`remove ${id}`);
      for (const [name, c] of containers) if (c.Id === id) containers.delete(name);
    },
  };
  return { docker: docker as unknown as Docker, calls, containers, inspected };
}

function setup(docker: Docker) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rb-keeper-"));
  let now = Date.parse("2026-10-21T10:00:00Z");
  const log: string[] = [];
  const keeper = new DatabaseKeeper({ docker, stateDir: dir, container: "reviewbot", now: () => now, log: (level, text) => log.push(`${level} ${text}`) });
  const want = (wanted: boolean, memoryMb = 1024, password = PW) => writeFileSync(path.join(dir, DATABASE_FILES.wanted), wantedFile({ postgresql: { wanted, memoryMb, password } }));
  const status = () => parseServerStatuses(readFileSync(path.join(dir, DATABASE_FILES.status), "utf8"))!.servers.postgresql!;
  /** A tick, then the start it set off in the background. */
  const tick = async () => {
    await keeper.tick();
    await new Promise((r) => setTimeout(r, 5));
  };
  const statusFile = path.join(dir, DATABASE_FILES.status);
  return { keeper, want, status, tick, log, statusFile, advance: (ms: number) => (now += ms) };
}

describe("database keeper (updater side)", () => {
  it("does nothing until a server is wanted; then downloads its image on first use and starts it on the bot's network", async () => {
    const d = fakeDocker();
    const t = setup(d.docker);
    await t.tick();
    expect(d.calls).toEqual([]);
    expect(t.status()).toMatchObject({ state: "absent", downloaded: false });
    t.want(true, 2048);
    await t.tick();
    expect(d.calls).toEqual(["pull postgres:16-alpine", "create reviewbot-postgresql", "start id-reviewbot-postgresql"]);
    expect(t.status()).toMatchObject({ state: "running", downloaded: true, imageSize: 92_000_000 });
    expect(t.log).toContain("ok started PostgreSQL 16 (2048 MB, data in memory)");
    // Running: the next ticks leave it alone.
    await t.tick();
    expect(d.calls).toHaveLength(3);
  });

  it("removes the server when it is no longer wanted (its data in memory goes with it)", async () => {
    const d = fakeDocker({ image: true });
    const t = setup(d.docker);
    t.want(true);
    await t.tick();
    expect(d.calls).toEqual(["create reviewbot-postgresql", "start id-reviewbot-postgresql"]);
    t.want(false);
    await t.tick();
    expect(d.calls.at(-1)).toBe("remove id-reviewbot-postgresql");
    expect(t.status()).toMatchObject({ state: "absent", downloaded: true });
  });

  it("a failed start is reported and tried again only after a while", async () => {
    const d = fakeDocker({ failPull: true });
    const t = setup(d.docker);
    t.want(true);
    await t.tick();
    expect(t.status()).toMatchObject({ state: "error", error: "toomanyrequests: rate limit" });
    await t.tick();
    expect(d.calls.filter((c) => c.startsWith("pull"))).toHaveLength(1);
    t.advance(RETRY_MS + 1);
    await t.tick();
    expect(d.calls.filter((c) => c.startsWith("pull"))).toHaveLength(2);
  });

  it("reports the memory a running server has, so the bot can tell when the setting changed", async () => {
    const d = fakeDocker({ image: true });
    const t = setup(d.docker);
    t.want(true, 2048);
    await t.tick();
    expect(t.status()).toMatchObject({ state: "running", memoryMb: 2048 });
    t.want(true, 4096);
    t.advance(STATUS_HEARTBEAT_MS);
    await t.tick();
    // A running server is not made again for the memory alone: the bot lets it go once no run uses it.
    expect(d.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);
    expect(t.status()).toMatchObject({ state: "running", memoryMb: 2048 });
    t.want(false, 4096);
    await t.tick();
    expect(t.status().memoryMb).toBeUndefined();
  });

  it("writes its status when it changed or as a heartbeat, and seldom asks Docker about a server nobody wants", async () => {
    const d = fakeDocker();
    const t = setup(d.docker);
    await t.tick();
    expect(d.inspected.count).toBe(2);
    rmSync(t.statusFile);
    t.advance(2_000);
    await t.tick();
    // Nothing changed: no Docker call, no write.
    expect(d.inspected.count).toBe(2);
    expect(existsSync(t.statusFile)).toBe(false);
    t.advance(STATUS_HEARTBEAT_MS);
    await t.tick();
    expect(existsSync(t.statusFile)).toBe(true);
    t.advance(ABSENT_POLL_MS);
    await t.tick();
    expect(d.inspected.count).toBe(4);
    // What the bot wants changed: at once.
    t.want(false, 2048);
    await t.tick();
    expect(d.inspected.count).toBe(6);
  });

  it("the container is fixed: the image, command and mounts come from the code, only the memory from ReviewBot", () => {
    const spec = serverSpec("postgresql", { wanted: true, memoryMb: 512, password: PW }, "reviewbot_default");
    expect(spec.Image).toBe("postgres:16-alpine");
    expect(spec.HostConfig).toEqual({
      Memory: 512 * 1024 * 1024,
      Tmpfs: { "/var/lib/postgresql/data": "rw,size=512m" },
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: "reviewbot_default",
    });
    expect(spec.NetworkingConfig).toEqual({ EndpointsConfig: { reviewbot_default: { Aliases: ["reviewbot-postgresql"] } } });
    // No port is published on the host, no volume, no Docker socket.
    expect(JSON.stringify(spec)).not.toMatch(/PortBindings|Binds|docker\.sock/);
  });

  it("the admin password comes from the bot: in the server's env, as a hash in its labels; a new password makes the server again", async () => {
    const d = fakeDocker({ image: true });
    const t = setup(d.docker);
    t.want(true);
    await t.tick();
    const spec = d.containers.get("reviewbot-postgresql")!.spec as { Env: string[]; Labels: Record<string, string> };
    expect(spec.Env).toContain(`POSTGRES_PASSWORD=${PW}`);
    expect(JSON.stringify(spec.Labels)).not.toContain(PW);
    await t.tick();
    expect(d.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);
    t.want(true, 1024, "d".repeat(48));
    await t.tick();
    expect(d.calls.slice(-3)).toEqual(["remove id-reviewbot-postgresql", "create reviewbot-postgresql", "start id-reviewbot-postgresql"]);
    expect(t.log).toContain("info PostgreSQL was made with another admin password: making it again");
  });
});
