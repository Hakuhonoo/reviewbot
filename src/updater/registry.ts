import { readFileSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../util.js";

/**
 * Registry logins of the updater container, in Docker's own `config.json` format (the login made
 * with `docker login` by earlier updaters keeps working). It lives in the updater's volume only;
 * the bot process never sees it.
 */

type DockerConfig = { auths?: Record<string, { auth?: string; username?: string; password?: string; identitytoken?: string }>; [key: string]: unknown };

const DOCKER_HUB = "https://index.docker.io/v1/";

/**
 * The X-Registry-Auth encoding: URL-safe base64 *with* `=` padding (Go's base64.URLEncoding).
 * Node's "base64url" drops the padding, and the Docker daemon then answers 500 or pulls without
 * credentials.
 */
export const encodeAuth = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

/** The registry host of a repository; Docker Hub when the first part is not a host. */
export function registryOf(repo: string): string {
  const first = repo.split("/")[0];
  return repo.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost") ? first : "docker.io";
}

const keysFor = (registry: string) => (registry === "docker.io" ? [DOCKER_HUB, "docker.io", "index.docker.io"] : [registry, `https://${registry}`, `http://${registry}`]);

function read(file: string): DockerConfig {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as DockerConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} is not valid JSON`);
  }
}

/** The X-Registry-Auth header for pulling `repo`, or undefined without a login for its registry. */
export function registryAuth(configDir: string, repo: string): string | undefined {
  const registry = registryOf(repo);
  const auths = read(path.join(configDir, "config.json")).auths ?? {};
  const entry = keysFor(registry).map((k) => auths[k]).find(Boolean);
  if (!entry) return undefined;
  let { username, password } = entry;
  if (entry.auth) {
    const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon > 0) [username, password] = [decoded.slice(0, colon), decoded.slice(colon + 1)];
  }
  if (entry.identitytoken) return encodeAuth({ identitytoken: entry.identitytoken, serveraddress: registry });
  if (!username || !password) return undefined;
  return encodeAuth({ username, password, serveraddress: registry === "docker.io" ? DOCKER_HUB : registry });
}

/** Stores a login like `docker login` does (other registries' logins stay). */
export function saveLogin(configDir: string, registry: string, username: string, password: string): void {
  if (!/^[A-Za-z0-9.-]+(:\d+)?$/.test(registry)) throw new Error(`${registry} is not a registry host (e.g. ghcr.io)`);
  if (!username) throw new Error("A username is required");
  if (!password) throw new Error("No token on stdin");
  const file = path.join(configDir, "config.json");
  const config = read(file);
  const key = registry === "docker.io" ? DOCKER_HUB : registry;
  config.auths = { ...(config.auths ?? {}), [key]: { auth: Buffer.from(`${username}:${password}`).toString("base64") } };
  writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, 0o600);
}
