import path from "node:path";
import { providerSecretEnv } from "./ai/registry.js";

/**
 * Process-level settings from the container environment. Secrets (GitHub token,
 * the credentials an AI provider module reads) come only from here, never from the config file, and
 * never reach pull request code.
 */
export type Env = {
  /** Holds config.json, the admin password hash, MCP tokens, run history and logs. Keep it. */
  dataDir: string;
  /** Repository clones, worktrees and caches. Safe to delete. */
  workDir: string;
  /** The volume shared with the self-updater (see src/updater.ts); missing on older deployments. */
  updaterDir: string;
  port: number;
  host: string;
  /** Pull request commands run as this user. */
  runnerUid: number;
  runnerGid: number;
  runnerHome: string;
  /** AI providers with their own tools (a CLI) run as this user: it can read the code, not the bot's environment or data. */
  reviewerUid: number;
  reviewerGid: number;
  reviewerHome: string;
  version: string;
  /** Run as root and switch users for child processes (in the container). Off for local dev. */
  dropPrivileges: boolean;
  /** A PostgreSQL server of your own (an admin URL): then the updater starts none (see src/core/databases.ts). */
  postgresqlUrl: string;
  /** The TLS port helpers connect to (src/helpers/listener.ts); 0 turns it off. */
  helperPort: number;
  /** The port that one is published on, on this computer (deploy/docker-compose.yml): the Add helper dialog fills it in. */
  helperPublicPort: number;
  /** The image this ReviewBot runs, without its tag: helpers run the same one, at this version (REVIEWBOT_IMAGE). */
  image: string;
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const num = (name: string, fallback: number) => {
    const value = source[name];
    if (value === undefined || value === "") return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
    return n;
  };
  const dataDir = source.REVIEWBOT_DATA_DIR || "/data";
  return {
    dataDir,
    workDir: source.REVIEWBOT_WORK_DIR || "/work",
    updaterDir: source.REVIEWBOT_UPDATER_DIR || "/updater",
    port: num("REVIEWBOT_PORT", 8080),
    host: source.REVIEWBOT_HOST || "0.0.0.0",
    runnerUid: num("REVIEWBOT_RUNNER_UID", 1500),
    runnerGid: num("REVIEWBOT_RUNNER_GID", 1500),
    runnerHome: source.REVIEWBOT_RUNNER_HOME || "/home/runner",
    reviewerUid: num("REVIEWBOT_REVIEWER_UID", 1501),
    reviewerGid: num("REVIEWBOT_REVIEWER_GID", 1501),
    reviewerHome: source.REVIEWBOT_REVIEWER_HOME || "/home/reviewer",
    version: source.REVIEWBOT_VERSION || "dev",
    dropPrivileges: source.REVIEWBOT_DROP_PRIVILEGES !== "0" && typeof process.getuid === "function" && process.getuid() === 0,
    postgresqlUrl: source.REVIEWBOT_POSTGRESQL_URL || "",
    helperPort: num("REVIEWBOT_HELPER_PORT", 8081),
    helperPublicPort: num("REVIEWBOT_HELPER_PUBLIC_PORT", 8481),
    image: imageRepo(source.REVIEWBOT_IMAGE || DEFAULT_IMAGE),
  };
}

/** The image when REVIEWBOT_IMAGE does not name one. */
export const DEFAULT_IMAGE = "ghcr.io/hakuhonoo/reviewbot:latest";

/** An image reference without its tag or digest (`registry:5000/owner/name:tag` → `registry:5000/owner/name`). */
export function imageRepo(ref: string): string {
  const noDigest = ref.split("@")[0];
  const slash = noDigest.lastIndexOf("/");
  const colon = noDigest.lastIndexOf(":");
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

/** Secret values that must never appear in anything ReviewBot posts or shows. */
export function secretValues(source: NodeJS.ProcessEnv = process.env): string[] {
  const values = ["GH_TOKEN", "GITHUB_TOKEN", "REVIEWBOT_WEBHOOK_SECRET", "REVIEWBOT_POSTGRESQL_URL", ...providerSecretEnv()].map((name) => source[name]);
  // An admin URL of your own server: its password alone is a secret too (it shows up without the URL).
  try {
    if (source.REVIEWBOT_POSTGRESQL_URL) values.push(decodeURIComponent(new URL(source.REVIEWBOT_POSTGRESQL_URL).password));
  } catch {
    // Not a URL: the whole value is redacted above.
  }
  return values.filter((v): v is string => !!v && v.length >= 8);
}

/** Replaces every secret value in `text`. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out;
}

/** A repository's folder under `root`: `<root>/<owner>/<name>`, lower case (GitHub names ignore case). */
export function repoFolder(root: string, repo: string): string {
  const [owner, name] = repo.toLowerCase().split("/");
  return path.join(root, owner, name);
}

export const paths = (env: Env) => ({
  config: path.join(env.dataDir, "config.json"),
  password: path.join(env.dataDir, "admin-password.json"),
  tokens: path.join(env.dataDir, "mcp-tokens.json"),
  sessions: path.join(env.dataDir, "sessions.json"),
  aiKeys: path.join(env.dataDir, "ai-keys.json"),
  /** The database servers' admin password (random, made at first start; see src/core/databases.ts). */
  databasePassword: path.join(env.dataDir, "database-password"),
  /** Measured memory of AI review batches per provider kind and model (src/core/review-memory.ts). */
  reviewMemory: path.join(env.dataDir, "review-memory.json"),
  /** Measured time and memory of command stages per repository and stage (src/core/stage-stats.ts). */
  stageStats: path.join(env.dataDir, "stage-stats.json"),
  shardStats: path.join(env.dataDir, "shard-stats.json"),
  /** The helpers paired with this ReviewBot: their names and token hashes (src/helpers/store.ts). */
  helpers: path.join(env.dataDir, "helpers.json"),
  /** The key and self-signed certificate of the helpers' TLS port (src/helpers/tls.ts). */
  helperTls: path.join(env.dataDir, "helper-tls"),
  /** On a helper: the ReviewBot it belongs to and its token (src/helpers/agent.ts). */
  helperState: path.join(env.dataDir, "helper.json"),
  /** On a helper: the stages it ran and when it was in touch, the last 7 days (src/helpers/journal.ts). */
  helperJournal: path.join(env.dataDir, "helper-journal.json"),
  /** Present: this ReviewBot works as a helper of another one (src/helpers/mode.ts). */
  helperMode: path.join(env.dataDir, "helper-mode.json"),
  runs: path.join(env.dataDir, "runs"),
  logs: path.join(env.dataDir, "logs"),
  repos: path.join(env.workDir, "repos"),
  worktrees: path.join(env.workDir, "worktrees"),
  reviews: path.join(env.workDir, "review"),
  npmCache: path.join(env.workDir, "cache", "npm"),
  /** One cache folder per repository, kept across runs and updates (src/core/repo-cache.ts). */
  repoCaches: path.join(env.workDir, "cache", "repos"),
});
