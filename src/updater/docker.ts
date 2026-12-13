import { request as httpRequest } from "node:http";
import { StringDecoder } from "node:string_decoder";

/**
 * A small Docker Engine API client over the daemon's socket, for the updater only (the bot process
 * never has the socket). Container configurations carry the bot's secrets (its environment): they
 * are passed from one API call to the next and never logged or written anywhere.
 */

export type DockerResponse = { status: number; text: string };
export type DockerRequestOptions = {
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Called with the response body as it arrives (a pull's progress stream). */
  onData?: (text: string) => void;
};
export type DockerRequest = (method: string, path: string, options?: DockerRequestOptions) => Promise<DockerResponse>;

/** Requests over a unix socket (or a Windows named pipe such as //./pipe/docker_engine). */
export function socketRequest(socketPath: string): DockerRequest {
  return (method, path, { body, headers, timeoutMs = 60_000, onData } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest(
        {
          socketPath,
          method,
          path,
          timeout: timeoutMs,
          headers: { host: "docker", ...(data === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) }), ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          const decoder = new StringDecoder("utf8");
          res.on("data", (c: Buffer) => {
            chunks.push(c);
            if (onData) onData(decoder.write(c));
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
        }
      );
      req.on("timeout", () => req.destroy(new Error(`the Docker API did not answer ${method} ${path.split("?")[0]} in time`)));
      req.on("error", reject);
      req.end(data);
    });
}

export type ContainerConfig = {
  Image?: string;
  Hostname?: string;
  Env?: string[];
  Labels?: Record<string, string>;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  WorkingDir?: string;
  User?: string;
  StopSignal?: string;
  Healthcheck?: unknown;
  ExposedPorts?: Record<string, unknown> | null;
  Volumes?: Record<string, unknown> | null;
  [key: string]: unknown;
};

export type Endpoint = { Aliases?: string[] | null; IPAMConfig?: unknown; Links?: string[] | null; DriverOpts?: Record<string, string> | null; [key: string]: unknown };

export type ContainerInfo = {
  Id: string;
  Name: string;
  /** The image id (sha256:…). */
  Image: string;
  Config: ContainerConfig;
  HostConfig: Record<string, unknown>;
  NetworkSettings?: { Networks?: Record<string, Endpoint> | null };
  State?: { Running?: boolean; Status?: string; ExitCode?: number };
  RestartCount?: number;
};

export type ImageInfo = { Id: string; Config?: ContainerConfig | null };

export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const q = (params: Record<string, string | number | boolean>) =>
  Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");

export class Docker {
  constructor(private readonly send: DockerRequest) {}

  private async call(method: string, path: string, options?: DockerRequestOptions): Promise<string> {
    const res = await this.send(method, path, options);
    if (res.status >= 200 && res.status < 300) return res.text;
    // 304: already started or stopped.
    if (res.status === 304) return "";
    let message = res.text.trim();
    try {
      message = (JSON.parse(res.text) as { message?: string }).message ?? message;
    } catch {
      // Not JSON: keep the text.
    }
    throw new DockerError(res.status, `${method} ${path.split("?")[0]}: ${message || res.status}`);
  }

  private async optional<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await this.call("GET", path)) as T;
    } catch (error) {
      if (error instanceof DockerError && error.status === 404) return null;
      throw error;
    }
  }

  inspectContainer(name: string): Promise<ContainerInfo | null> {
    return this.optional(`/containers/${encodeURIComponent(name)}/json`);
  }

  inspectImage(ref: string): Promise<ImageInfo | null> {
    return this.optional(`/images/${encodeURIComponent(ref)}/json`);
  }

  /**
   * Pulls `repo:tag`. The API answers 200 and reports a failure inside the progress stream;
   * `onProgress` hears how far the download is while it runs.
   */
  async pull(repo: string, tag: string, registryAuth?: string, onProgress?: (progress: PullProgress) => void): Promise<void> {
    const tracker = new PullTracker();
    let partial = "";
    const onData = onProgress
      ? (chunk: string) => {
          const lines = (partial + chunk).split("\n");
          partial = lines.pop() ?? "";
          let changed = false;
          for (const line of lines) changed = tracker.add(line) || changed;
          if (changed) onProgress(tracker.progress());
        }
      : undefined;
    const text = await this.call("POST", `/images/create?${q({ fromImage: repo, tag })}`, { headers: registryAuth ? { "X-Registry-Auth": registryAuth } : {}, timeoutMs: 30 * 60_000, onData });
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
        if (event.error || event.errorDetail) throw new Error(event.errorDetail?.message || event.error);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }

  async create(name: string, spec: unknown): Promise<string> {
    return (JSON.parse(await this.call("POST", `/containers/create?${q({ name })}`, { body: spec })) as { Id: string }).Id;
  }

  async start(id: string): Promise<void> {
    await this.call("POST", `/containers/${encodeURIComponent(id)}/start`);
  }

  async stop(id: string, seconds: number): Promise<void> {
    await this.call("POST", `/containers/${encodeURIComponent(id)}/stop?${q({ t: seconds })}`, { timeoutMs: (seconds + 30) * 1000 });
  }

  /** Changes the resources of a running container (`docker update`): only the fields given. */
  async update(id: string, resources: Record<string, number>): Promise<void> {
    await this.call("POST", `/containers/${encodeURIComponent(id)}/update`, { body: resources });
  }

  async rename(id: string, name: string): Promise<void> {
    await this.call("POST", `/containers/${encodeURIComponent(id)}/rename?${q({ name })}`);
  }

  async remove(id: string): Promise<void> {
    await this.call("DELETE", `/containers/${encodeURIComponent(id)}?${q({ force: true })}`);
  }

  async removeImage(id: string): Promise<void> {
    await this.call("DELETE", `/images/${encodeURIComponent(id)}`);
  }
}

export type PullProgress = {
  /** `downloading` while any layer is, then `extracting`; `waiting` before a layer reports. */
  phase: "waiting" | "downloading" | "extracting";
  /** Bytes of the layers that report a size. */
  current: number;
  total: number;
  /** Layers to fetch, and those done (already present ones count as done). */
  layers: number;
  done: number;
};

type Layer = { current: number; total: number; downloaded: boolean; extracting: boolean; done: boolean; present: boolean };

/** Follows a pull's progress stream (one JSON object per line), layer by layer. */
export class PullTracker {
  private layers = new Map<string, Layer>();

  /** Takes one line; whether the progress changed. Lines that are not progress are ignored. */
  add(line: string): boolean {
    let event: { id?: unknown; status?: unknown; progressDetail?: { current?: unknown; total?: unknown } };
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    if (!event || typeof event.id !== "string" || typeof event.status !== "string") return false;
    const status = event.status;
    // "Pulling from …" and the digest lines carry the tag as id, not a layer.
    if (!/^(Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)$/.test(status)) return false;
    const layer = this.layers.get(event.id) ?? { current: 0, total: 0, downloaded: false, extracting: false, done: false, present: false };
    this.layers.set(event.id, layer);
    const current = Number(event.progressDetail?.current);
    const total = Number(event.progressDetail?.total);
    if (status === "Downloading") {
      if (Number.isFinite(current) && current >= 0) layer.current = current;
      if (Number.isFinite(total) && total > 0) layer.total = total;
    } else if (status === "Verifying Checksum" || status === "Download complete") {
      layer.downloaded = true;
    } else if (status === "Extracting") {
      layer.downloaded = true;
      layer.extracting = true;
    } else if (status === "Pull complete" || status === "Already exists") {
      layer.downloaded = true;
      layer.done = true;
      layer.present = status === "Already exists";
    }
    if (layer.downloaded && layer.total) layer.current = layer.total;
    return true;
  }

  progress(): PullProgress {
    const layers = [...this.layers.values()];
    const current = layers.reduce((sum, l) => sum + l.current, 0);
    const total = layers.reduce((sum, l) => sum + l.total, 0);
    const done = layers.filter((l) => l.done).length;
    // Layers already there are not part of the download (all of them: the image is up to date).
    const fetched = layers.filter((l) => !l.present);
    const phase = fetched.every((l) => !l.current && !l.downloaded) ? "waiting" : fetched.every((l) => l.downloaded) ? "extracting" : "downloading";
    return { phase, current, total, layers: layers.length, done };
  }
}

/** `ghcr.io/acme/reviewbot:1.4` → repository and tag; a registry port is not a tag; no tag means latest. */
export function splitRef(ref: string): { repo: string; tag: string } {
  const at = ref.indexOf("@");
  const name = at >= 0 ? ref.slice(0, at) : ref;
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  return colon > slash ? { repo: name.slice(0, colon), tag: name.slice(colon + 1) } : { repo: name, tag: "latest" };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const INHERITED = ["Cmd", "Entrypoint", "WorkingDir", "User", "StopSignal", "Healthcheck", "Shell", "OnBuild"] as const;

const envKey = (entry: string) => entry.split("=")[0];
const COMPOSE_IMAGE = "com.docker.compose.image";

/**
 * The create request for a copy of `container` on `image`: its own settings (environment, labels,
 * command, mounts, ports, restart policy, networks with their aliases) without what came from its
 * old image, so the new image's defaults (its version label and env, its healthcheck) apply.
 *
 * The old image's config tells the two apart. When it is gone (a pull moves the tag, and Docker's
 * containerd image store then forgets the old image even while a container runs it), the new
 * image's keys win instead: an env variable or label the new image sets is taken from it.
 */
export function cloneSpec(container: ContainerInfo, oldImage: ImageInfo | null, image: string, newImage: ImageInfo | null = null) {
  const config: ContainerConfig = { ...container.Config, Image: image };
  // Compose compares this label with the image of the tag; keeping the old id would make the next
  // `docker compose up` recreate the container once more.
  if (newImage && config.Labels?.[COMPOSE_IMAGE]) config.Labels = { ...config.Labels, [COMPOSE_IMAGE]: newImage.Id };
  if (!oldImage?.Config) {
    const next = newImage?.Config ?? {};
    const keys = new Set((next.Env ?? []).map(envKey));
    config.Env = (config.Env ?? []).filter((e) => !keys.has(envKey(e)));
    config.Labels = Object.fromEntries(Object.entries(config.Labels ?? {}).filter(([k]) => !(k in (next.Labels ?? {}))));
    if (config.Hostname && container.Id.startsWith(config.Hostname)) delete config.Hostname;
    return { ...config, HostConfig: container.HostConfig, NetworkingConfig: { EndpointsConfig: endpoints(container) } };
  }
  const base = oldImage.Config;
  const baseEnv = new Set(base.Env ?? []);
  config.Env = (config.Env ?? []).filter((e) => !baseEnv.has(e));
  const baseLabels = base.Labels ?? {};
  config.Labels = Object.fromEntries(Object.entries(config.Labels ?? {}).filter(([k, v]) => baseLabels[k] !== v));
  for (const key of INHERITED) if (same(config[key], base[key])) delete config[key];
  for (const key of ["ExposedPorts", "Volumes"] as const) {
    const own = Object.fromEntries(Object.entries(config[key] ?? {}).filter(([k]) => !(k in (base[key] ?? {}))));
    if (Object.keys(own).length) config[key] = own;
    else delete config[key];
  }
  // The default hostname is the container id: the copy gets its own.
  if (config.Hostname && container.Id.startsWith(config.Hostname)) delete config.Hostname;
  return { ...config, HostConfig: container.HostConfig, NetworkingConfig: { EndpointsConfig: endpoints(container) } };
}

/** The container's networks with their aliases (without the old container id), for the copy. */
function endpoints(container: ContainerInfo) {
  return Object.fromEntries(
    Object.entries(container.NetworkSettings?.Networks ?? {}).map(([network, e]) => [
      network,
      {
        Aliases: (e.Aliases ?? []).filter((a) => !container.Id.startsWith(a)),
        ...(e.IPAMConfig ? { IPAMConfig: e.IPAMConfig } : {}),
        ...(e.Links?.length ? { Links: e.Links } : {}),
        ...(e.DriverOpts ? { DriverOpts: e.DriverOpts } : {}),
      },
    ])
  );
}

export type RecreateOptions = {
  /** The config of an image by id, also when Docker no longer has it (see cloneSpec). */
  imageInfo: (id: string) => Promise<ImageInfo | null>;
  /** Whether the new container answers; polled until `timeoutMs`. */
  healthy: (id: string) => Promise<boolean>;
  timeoutMs: number;
  stopSeconds: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Hears each step, for the admin UI; also called every poll while waiting for the new container. Its errors are ignored. */
  progress?: (step: string) => void;
  /** Hears what went wrong after the switch succeeded (the old container could not be removed). */
  warn?: (text: string) => void;
};

/**
 * Replaces the container `name` with a copy on `image`. The old one is stopped and kept under
 * `<name>-previous` until the new one is healthy; if it is not (or anything fails, its stop
 * included), the new one is removed and the old one is started again: under its name, or under
 * `<name>-previous` when the name cannot be given back. Throws after such a rollback. Once the new
 * one answers the switch has succeeded: an old container that cannot be removed is only a warning
 * (the next switch removes it, and so does the updater's recovery, see UpdaterDaemon.recover).
 */
export async function recreate(docker: Docker, name: string, image: string, options: RecreateOptions): Promise<void> {
  const old = await docker.inspectContainer(name);
  if (!old) throw new Error(`there is no container ${name}`);
  const spec = cloneSpec(old, await options.imageInfo(old.Image), image, await docker.inspectImage(image));
  const backup = `${name}-previous`;
  const stale = await docker.inspectContainer(backup);
  if (stale) await docker.remove(stale.Id);
  // Telling the step must never keep the rollback from running (a full disk fails the status write).
  const progress = (step: string) => {
    try {
      options.progress?.(step);
    } catch {
      // The step is only shown.
    }
  };
  let renamed = false;
  let created = "";
  try {
    progress("stopping the running version");
    // Inside the try: a stop that fails (or times out) after Docker stopped it still ends in a start.
    await docker.stop(old.Id, options.stopSeconds);
    await docker.rename(old.Id, backup);
    renamed = true;
    progress("starting the new version");
    created = await docker.create(name, spec);
    await docker.start(created);
    const started = options.now();
    const deadline = started + options.timeoutMs;
    while (!(await options.healthy(created))) {
      progress(`waiting for the new version to answer (${Math.round((options.now() - started) / 1000)}s)`);
      const info = await docker.inspectContainer(created);
      const state = info?.State;
      // With a restart policy a crashing container restarts instead of staying stopped.
      if (state && (state.Status === "restarting" || (info?.RestartCount ?? 0) > 0 || (!state.Running && state.Status !== "created"))) {
        throw new Error(`the new container stopped (exit code ${state.ExitCode ?? "?"})`);
      }
      if (options.now() >= deadline) throw new Error(`the new container did not answer within ${Math.round(options.timeoutMs / 1000)}s`);
      await options.sleep(2000);
    }
  } catch (error) {
    // Each step on its own: whatever fails, the old container is started again (a start of one
    // that still runs is harmless: Docker answers 304).
    progress("the new version did not come up: starting the previous one again");
    if (created) await docker.remove(created).catch(() => undefined);
    if (renamed) await docker.rename(old.Id, name).catch(() => undefined);
    try {
      await docker.start(old.Id);
    } catch (startError) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; starting the previous container again failed too: ${startError instanceof Error ? startError.message : String(startError)}`);
    }
    throw error;
  }
  try {
    await docker.remove(old.Id);
  } catch (error) {
    options.warn?.(`the new version runs, but the previous container ${backup} could not be removed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
