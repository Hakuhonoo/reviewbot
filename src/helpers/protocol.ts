import { z } from "zod";
import { MAX_TEST_FILES, MAX_TEST_PATH } from "../core/shards.js";

/** The longest list of test files a shard sends to a helper: a whole list, one path per line. */
export const MAX_SHARD_LIST_CHARS = MAX_TEST_FILES * (MAX_TEST_PATH + 1);

/**
 * What a helper and its ReviewBot say to each other on the helper port (src/helpers/listener.ts),
 * JSON over TLS. The helper connects; ReviewBot never calls a helper. Each side parses what the
 * other sent with these schemas, as data: a helper may be on another machine and is trusted only
 * with what it is sent.
 *
 * - `POST /helper/v1/pair` {code, info} → {id, token}: a one-time pairing code from the admin UI
 *   becomes the helper's own token (only its hash is kept).
 * - `POST /helper/v1/heartbeat` (Bearer token) {state, version, info, update} → {version, image,
 *   paused, adminKey, coming}: every few seconds; ReviewBot answers with the version the helper must run.
 */

export const HELPER_API = "/helper/v1";
/** A helper reports this often; after HELPER_STALE_MS without a report it counts as offline. */
export const HEARTBEAT_MS = 5_000;
export const HELPER_STALE_MS = 30_000;

const text = (max: number) => z.string().max(max);

/** The machine a helper runs on, as it reports it (for the admin UI and, later, the placing of stages). */
export const helperInfoSchema = z.object({
  /** e.g. "Windows 11 · WSL2" or "Linux"; free text from the helper. */
  system: text(120).catch(""),
  arch: text(20).catch(""),
  /** CPU cores the helper's container may use. */
  cpus: z.number().int().min(0).max(4096).catch(0),
  /** Memory the helper's container may use, in MB. */
  memoryMb: z.number().int().min(0).max(16_777_216).catch(0),
  /**
   * What the computer under the container has (a WSL machine's processors and memory): the most its
   * container can be given from the admin UI; left out by an older helper.
   */
  hostCpus: z.number().int().min(0).max(4096).optional().catch(undefined),
  hostMemoryMb: z.number().int().min(0).max(16_777_216).optional().catch(undefined),
});
export type HelperInfo = z.infer<typeof helperInfoSchema>;

export const HELPER_STATES = ["ready", "updating", "busy", "starting"] as const;
export type HelperState = (typeof HELPER_STATES)[number];

export const pairRequestSchema = z.object({
  code: text(40),
  /** The name the helper's owner chose (its host name by default). */
  name: text(60),
  info: helperInfoSchema,
});
export type PairRequest = z.infer<typeof pairRequestSchema>;

export const pairResponseSchema = z.object({ id: z.string().regex(/^[a-f0-9]{12}$/), token: z.string().regex(/^rbh_[A-Za-z0-9_-]{43}$/) });
export type PairResponse = z.infer<typeof pairResponseSchema>;

export const heartbeatSchema = z.object({
  state: z.enum(HELPER_STATES).catch("starting"),
  version: text(100),
  info: helperInfoSchema,
  /** While it switches to another version: what its updater is doing. */
  update: text(300).catch(""),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

/**
 * A stage ReviewBot chose this helper for and is still packing the files of (the job reaches the
 * helper only when they are packed): shown on the helper, so it does not look idle meanwhile.
 */
export const comingStageSchema = z.object({
  repo: text(200),
  number: z.number().int().min(0),
  stage: text(200),
  /** What ReviewBot packs now: the workspace, or its node_modules folders. */
  packing: z.enum(["workspace", "node_modules"]).catch("workspace"),
  /** How long it has been on its way, in ms (no clocks compared). */
  ms: z.number().min(0).max(86_400_000).catch(0),
});
export type ComingStage = z.infer<typeof comingStageSchema>;

/**
 * A helper's resources, set in the admin UI: its container's cores and memory (applied by its
 * updater, src/updater/limits.ts), the stages it takes at once, and its test database server's
 * memory. null: as installed (the cores and memory the installer gave it; stages at once from them).
 */
export const helperResourcesSchema = z.object({
  cpus: z.number().min(0.5).max(1024).nullable().default(null),
  memoryMb: z.number().int().min(1024).max(16_777_216).nullable().default(null),
  capacity: z.number().int().min(1).max(64).nullable().default(null),
  databaseMemoryMb: z.number().int().min(256).max(65_536).nullable().default(null),
});
export type HelperResources = z.infer<typeof helperResourcesSchema>;

export const heartbeatResponseSchema = z.object({
  /** The version the helper must run: this ReviewBot's. */
  version: text(100),
  /** The image without its tag; the helper runs `<image>:<version>`. */
  image: text(300),
  /** Paused from the admin UI: it takes nothing new. */
  paused: z.boolean(),
  /** The main computer's public SSH key for remote debugging (settings.helpers.adminKey), shown on the helper. */
  adminKey: text(1000).catch("").default(""),
  /** Stages on their way to this helper (an older ReviewBot sends none). */
  coming: z.array(comingStageSchema).max(100).catch([]).default([]),
  /** Its resources as set in the admin UI (Helpers → Resources); null: as installed (an older ReviewBot sends none). */
  resources: z
    .lazy(() => helperResourcesSchema)
    .nullable()
    .catch(null)
    .default(null),
});
export type HeartbeatResponse = z.infer<typeof heartbeatResponseSchema>;

/**
 * Stages on helpers. The helper asks for work (a long poll); ReviewBot answers with stages to run
 * and the ids of jobs to stop. The helper downloads the job's files, runs the stage and sends its
 * log, steps and result as events; each answer says whether to stop.
 *
 * - `POST /helper/v1/work` {free, cached} → {jobs, cancel}
 * - `GET /helper/v1/jobs/<id>/bundle`: the workspace without node_modules and .git (tar, zstd or gzip: `bundle.compression`)
 * - `GET /helper/v1/jobs/<id>/deps`: its node_modules folders (tar, `deps.compression`), when the helper has none for `deps.key`
 * - `POST /helper/v1/jobs/<id>/events` {log, progress, steps, result} → {cancel}
 */
export const WORK_WAIT_MS = 25_000;
/** A job with no event for this long, or on a helper that stopped reporting, is lost: it runs again here. */
export const JOB_SILENT_MS = 45_000;

export const workRequestSchema = z.object({
  /** Stages it can take now. */
  free: z.number().int().min(0).max(64),
  /** The dependency sets (`deps.key`) it has. */
  cached: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(20).catch([]),
});
export type WorkRequest = z.infer<typeof workRequestSchema>;

/** A path inside the workspace: relative, without `..`. */
const relativePath = z
  .string()
  .min(1)
  .max(300)
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes("..") && !/[\x00-\x1f]/.test(p), "a path inside the workspace");

/**
 * How a download is compressed (src/helpers/bundle.ts packCompression). A job from an older ReviewBot
 * says nothing: gzip. A value this helper does not know is refused, so the job is not unpacked wrongly.
 */
const compressionSchema = z.enum(["gzip", "zstd"]).default("gzip");

const stepSchema = z.object({ name: z.string().max(200), run: z.string().max(20_000), env: z.record(z.string(), z.string().max(4000)), timeoutMinutes: z.number().int().min(1).max(24 * 60) });

export const assignmentSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{16}$/),
  repo: z.string().max(200),
  number: z.number().int().positive(),
  sha: z.string().max(64),
  baseSha: z.string().max(64),
  mergeSha: z.string().max(64),
  stage: z.object({ id: z.string().max(60), name: z.string().max(100).optional(), steps: z.array(stepSchema).min(1).max(50) }),
  /** The repository env (visible to pull request code anyway); never a secret. */
  env: z.record(z.string(), z.string().max(4000)),
  /** The stage's own databases, made on the helper: kind and the env names that get the address. */
  databases: z
    .array(
      z.object({
        id: z.string().max(60),
        kind: z.literal("postgresql"),
        env: z.array(z.string().max(100)).max(20),
        /** Its role may create databases (the repository's createDatabases); fenced and dropped with it there. */
        createDatabases: z.boolean().optional(),
      })
    )
    .max(10),
  bundle: z.object({ size: z.number().int().min(0), sha256: z.string().regex(/^[a-f0-9]{64}$/), compression: compressionSchema }),
  /** node_modules apart, kept on the helper by this key; null: they are in the bundle. */
  deps: z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), compression: compressionSchema }).nullable(),
  /**
   * A shard of a split stage (src/core/shards.ts): files ReviewBot wrote for it into the workspace
   * (its list of test files), written there before it runs, and the JUnit report its tests write,
   * whose time per file comes back with the result.
   */
  files: z.array(z.object({ path: relativePath, content: z.string().max(MAX_SHARD_LIST_CHARS) })).max(1).optional(),
  report: relativePath.optional(),
});
export type Assignment = z.infer<typeof assignmentSchema>;

/** Jobs in one answer to a helper's ask for work, at most. */
export const MAX_JOBS_PER_ANSWER = 16;

export const workResponseSchema = z.object({ jobs: z.array(assignmentSchema).max(MAX_JOBS_PER_ANSWER), cancel: z.array(z.string().regex(/^[a-f0-9]{16}$/)).max(64) });
export type WorkResponse = z.infer<typeof workResponseSchema>;

const STEP_STATES = ["pending", "running", "success", "failure", "cancelled", "error", "skipped"] as const;
export const jobEventsSchema = z.object({
  // Over the limit (or not text) is refused, so the helper sends it again in smaller pieces, never dropped.
  log: z.string().max(512 * 1024),
  progress: z.string().max(300).optional(),
  steps: z
    .array(z.object({ name: z.string().max(200), state: z.enum(STEP_STATES), startedAt: z.number().optional(), finishedAt: z.number().optional(), cpuMs: z.number().min(0).max(1e11).optional() }))
    .max(60)
    .optional(),
  /**
   * The end: `success` and `failure` are the stage's own verdict; `error` means the helper could
   * not run it (its files, its databases): then it runs again here.
   */
  result: z
    .object({
      state: z.enum(["success", "failure", "error"]),
      description: z.string().max(500),
      runMs: z.number().int().min(0).optional(),
      /**
       * A shard: the time of each of its listed files in its JUnit report, ms (src/core/shards.ts
       * reportTimes), as many as a list may hold.
       */
      files: z
        .record(z.string().max(MAX_TEST_PATH), z.number().min(0).max(86_400_000))
        .refine((r) => Object.keys(r).length <= MAX_TEST_FILES, `at most ${MAX_TEST_FILES} files`)
        .optional(),
    })
    .optional(),
});
export type JobEvents = z.infer<typeof jobEventsSchema>;

/** Pairing codes: `RB` and 9 letters or digits that are easy to read aloud, as `RBX-XXXX-XXXX`. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const formatCode = (raw: string) => `${raw.slice(0, 3)}-${raw.slice(3, 7)}-${raw.slice(7, 11)}`;
