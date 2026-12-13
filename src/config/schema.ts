import { z } from "zod";
import { REASONING_LEVELS } from "../ai/provider.js";
import { PROVIDERS, providerModule, starterProviders } from "../ai/registry.js";
import { DEFAULT_MIN_SEVERITY, SEVERITIES } from "../stages/review/verdict.js";

/**
 * ReviewBot's configuration: global settings, and per repository its base branch, merge rules,
 * environment for pull request code and the ordered list of stages. Everything here is editable in
 * the admin UI and over MCP, and is stored as JSON in the data volume. Secrets never live here: they
 * come from the container environment (see src/env.ts).
 */

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const stepSchema = z.object({
  name: z.string().trim().min(1).max(100),
  /** Shell command, run with `sh -c` as the unprivileged runner user in the stage's workspace. */
  run: z.string().min(1).max(20_000),
  timeoutMinutes: z.number().int().min(1).max(24 * 60).default(30),
  env: z.record(z.string().regex(ENV_NAME), z.string().max(4000)).default({}),
});

const stageBase = {
  id: z.string().regex(ID, "lowercase letters, digits and dashes; starts with a letter or digit"),
  name: z.string().trim().min(1).max(100).optional(),
  /**
   * The stages run in groups, one group after another: the stages of a group run in parallel, and a
   * group starts only when every stage of the groups before it succeeded. Numbered from 1; the list
   * is kept in group order. Left out, the stage gets one from `mode` (groupStages).
   */
  group: z.number().int().min(1).max(99).optional(),
  /**
   * Read only, from configurations and clients older than groups: neighbouring `async` stages share a
   * group, a `sync` stage (the old default) is a group of its own. Never stored.
   */
  mode: z.enum(["sync", "async"]).optional(),
  enabled: z.boolean().default(true),
  /**
   * Stop this stage as soon as another stage of the job fails, in every run: also with incremental
   * retries, which otherwise let the running stages finish (`onFailure`). For quick
   * checks that rarely fail. A stopped stage is cancelled, never a success, so nothing merges. Left
   * out (the default) when off, so a configuration that does not use it stays as it was.
   */
  stopIfOthersFail: z.boolean().optional(),
};

export const commandStageSchema = z.object({
  ...stageBase,
  kind: z.literal("command"),
  /**
   * `shared`: the job's test-merge worktree (stages see each other's files, e.g. node_modules or a
   * build). `own`: a separate checkout of the same commit, so concurrent stages cannot disturb each
   * other. A database is shared either way unless the stage's env points it elsewhere
   * (e.g. `DATABASE_URL=.../app_${REVIEWBOT_STAGE}`).
   */
  workspace: z.enum(["shared", "own"]).default("shared"),
  /**
   * Which of the repository's databases this stage gets, by database id: `run` (the default for a
   * database not listed) is the run's, made before the first stage and dropped after the last; `own`
   * is one of its own, made right before this stage and dropped right after it, so the stages of
   * one group do not share it; `none` gives it no such database.
   */
  databases: z.record(z.string().regex(ID), z.enum(["run", "own", "none"])).default({}),
  /**
   * Where the stage may run (src/helpers/): `here` only on this machine; `anywhere` also on a
   * helper, when it finishes there sooner; `auto` is `anywhere` for a stage of the last group, not alone
   * in it, that usually takes 2 minutes or more, else `here`. Only stages in the shared workspace whose databases
   * are their own (or none) can run on a helper: the run's databases and an own workspace are here.
   */
  runOn: z.enum(["auto", "anywhere", "here"]).default("auto"),
  steps: z.array(stepSchema).min(1).max(50),
  /**
   * Split the stage's tests into shards (src/core/shards.ts): when the stage starts, ReviewBot runs
   * `list` once (one test file per line), then decides how many shards to run (at most `maxShards`),
   * where each runs (here, a helper) and which files each gets, so they all end together: by each
   * machine's speed for this stage, the shard's setup (the steps before the one that reads
   * `REVIEWBOT_SHARD_FILES`) and sending the files to a helper, all learned from earlier shards. Each
   * shard runs the steps with `REVIEWBOT_SHARD` (`2/3`), `REVIEWBOT_SHARD_FILES` (a file with its test
   * files), `REVIEWBOT_SHARD_REPORT` (`report` with `{shard}` replaced: the JUnit XML its tests must
   * write) and `REVIEWBOT_SHARD_PORT`. A shard passes only when its report has a result for every one of
   * its files. The shards run in the shared workspace (so `workspace` must be `shared`), with own databases
   * each when the stage has own ones. The shards here run their steps side by side in that one
   * workspace: what must happen once (install, build) belongs in an earlier stage, and a shard's setup
   * steps must be safe to run at the same time (its own database, its own port).
   */
  split: z
    .object({
      maxShards: z.number().int().min(2).max(8).default(4),
      list: z.string().trim().min(1).max(4000),
      report: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .refine((p) => p.includes("{shard}"), "must contain {shard}: each shard writes its own report")
        .refine((p) => !p.startsWith("/") && !p.replace(/\\/g, "/").split("/").includes(".."), "a path inside the workspace"),
    })
    .optional(),
});

export const DEFAULT_REVIEW_INSTRUCTIONS = `Read the repository's own standards first when they exist: CLAUDE.md, AGENTS.md, CONTRIBUTING.md and
.claude/rules/.

Look for what automated checks miss:
- correctness bugs, broken edge cases, data loss, race conditions;
- security: authorization enforced server-side, input validation, no secrets, no stack traces to users;
- database migrations that would fail or lose data;
- half-implemented features, removed tests, docs not updated for changed behavior.`;

export const reviewStageSchema = z.object({
  ...stageBase,
  kind: z.literal("ai-review"),
  /** Id of an AI provider from the settings; empty uses the default provider. */
  provider: z.string().max(40).default(""),
  /** Model for this stage only; empty uses the provider's model. */
  model: z.string().max(100).default(""),
  /** Project-specific guidance. The coverage rules and output format around it are fixed. */
  instructions: z.string().max(20_000).default(DEFAULT_REVIEW_INSTRUCTIONS),
  /** Diff lines per batch; one model run reviews one batch. */
  batchLines: z.number().int().min(200).max(10_000).default(1500),
  /** Regular expressions (against the repository path) of files not read line by line. */
  skip: z.array(z.string().max(300)).default(["^package-lock\\.json$", "\\.snap$"]),
  /** A changed package-lock.json must resolve every package from registry.npmjs.org (fails closed). */
  lockfileCheck: z.boolean().default(true),
  /** Per model run (one batch attempt). */
  timeoutMinutes: z.number().int().min(1).max(240).default(40),
});

/** Old names of `ai-review` that an installed provider still accepts (see its `legacy`). */
const OLD_REVIEW_KINDS = new Set(PROVIDERS.flatMap((p) => p.legacy?.stageKinds ?? []));
const renameOldKind = (value: unknown) =>
  value && typeof value === "object" && OLD_REVIEW_KINDS.has(String((value as { kind?: unknown }).kind)) ? { ...value, kind: "ai-review" } : value;

/** The stage shape without the old-name handling (JSON Schema of the MCP tools). */
export const stageObjectSchema = z.discriminatedUnion("kind", [commandStageSchema, reviewStageSchema]);
export const stageSchema = z.preprocess(renameOldKind, stageObjectSchema);

/**
 * A configured AI provider. Its `kind` is an installed provider module (a folder of
 * src/ai/providers/). A configured provider whose module was removed stays in the configuration,
 * so it loads; review stages that use it fail until the module is back (see Admin for new ones).
 */
export const aiProviderSchema = z.object({
  id: z.string().regex(ID, "lowercase letters, digits and dashes; starts with a letter or digit"),
  name: z.string().trim().min(1).max(100),
  kind: z.string().regex(ID, "an installed AI provider kind"),
  model: z.string().trim().min(1).max(200),
  /** Overrides the kind's preset address; required for kinds without one. */
  baseUrl: z.union([z.literal(""), z.string().url().max(300)]).default(""),
  /** Upper bound for the answer of one batch (API providers). */
  maxOutputTokens: z.number().int().min(256).max(200_000).default(8192),
  /** How hard the model thinks, if its kind can set it (`reasoning` of the module); empty: the model's default. */
  reasoning: z.enum(["", ...REASONING_LEVELS]).default(""),
});

/** The providers of a fresh configuration: the first installed provider module that offers itself. */
export const DEFAULT_AI_PROVIDERS = starterProviders();

/** The database types ReviewBot can make databases of (Settings → Databases; see src/core/databases.ts). */
export const DATABASE_KINDS = ["postgresql"] as const;
export type DatabaseKind = (typeof DATABASE_KINDS)[number];

/**
 * A database a repository's command stages need. ReviewBot makes a fresh, empty one for each run
 * (or each stage that wants its own) on the server of its kind and drops it afterwards, also after a
 * failure or a cancel; the stages get its address in `env`. Its name is unique among the runs at
 * the same time: `rb_<owner>_<repo>_pr<N>[_<stage>]_<id>`.
 */
export const databaseSchema = z.object({
  id: z.string().regex(ID, "lowercase letters, digits and dashes; starts with a letter or digit"),
  kind: z.enum(DATABASE_KINDS),
  /** The variables that get its address (e.g. DATABASE_URL and DIRECT_URL). */
  env: z.array(z.string().regex(ENV_NAME)).min(1).max(10),
  /**
   * Its role may create databases of its own (CREATEDB), e.g. for tests that make and drop temporary
   * ones. They belong to the role, other runs cannot connect to them, and they are dropped with it.
   * A helper makes it the same way for a stage that runs there. Off when not set.
   */
  createDatabases: z.boolean().optional(),
});

/**
 * Stages of a repository that may run at the same time and share what is named here: checked and
 * known to be safe (each writes its own files, uses its own data). The pairs they form are not
 * warned about while they share nothing more; see sharingReport.
 */
export const acknowledgedSharingSchema = z.object({
  /** Shown with the group, e.g. "Static checks". */
  name: z.string().trim().max(80).default(""),
  /** Stage ids, at least two; every pair of them is covered. */
  stages: z.array(z.string().max(60)).min(2).max(30),
  /** The shared worktree (both stages use workspace "shared"). */
  worktree: z.boolean().default(false),
  /** Databases of the run (repository `databases` ids) the stages may both use. */
  databases: z.array(z.string().max(60)).max(10).default([]),
  /** Without repository databases: the database of the repository env (one DATABASE_URL). */
  repoEnv: z.boolean().default(false),
  /** Why it is safe; shown with the group. */
  reason: z.string().max(1000).default(""),
});

export const repoSchema = z.object({
  /** `owner/name` on github.com. */
  repo: z.string().regex(REPO, "owner/name"),
  enabled: z.boolean().default(true),
  baseBranch: z.string().trim().min(1).max(200).default("main"),
  /** Merge automatically once every stage passed. Off: report only. */
  merge: z.boolean().default(true),
  mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
  /** Pull requests with this label are checked but never merged. */
  doNotMergeLabel: z.string().max(100).default("do-not-merge"),
  /**
   * After a run, post one report on the pull request: why a stage failed, and the findings of a
   * failed AI review as one list.
   */
  postReport: z.boolean().default(true),
  /**
   * Incremental retries: in a run after a failed one, each AI review stage reviews first its batches
   * with a file that failed in the last report, then the others; the stages run in their groups as
   * always. Needs the report (it carries the list), so it is off whenever `postReport` is.
   */
  incrementalRetries: z.boolean().default(true),
  /**
   * Helpers marked external (outside the owner's network, or seen from a public address) may run
   * this repository's stages too. Off: its code goes only to helpers in the owner's network.
   */
  externalHelpers: z.boolean().default(false),
  /**
   * Paths in the workspace that are not sent to helpers (relative, e.g. ".next/cache"): caches a stage
   * on a helper does not need, which would make every transfer large. A stage that reads one of them
   * must not run on a helper (runOn: "here").
   */
  helperSkip: z
    .array(z.string().max(200).regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/, "a relative path inside the workspace (no .. and no leading /)"))
    .max(50)
    .default([]),
  /**
   * Environment for pull request code (every command stage). Test values only: it is shown in the
   * UI and is readable by the code under test. `${REVIEWBOT_*}` placeholders are expanded.
   */
  env: z.record(z.string().regex(ENV_NAME), z.string().max(4000)).default({}),
  /** Databases made for each run (or each stage that wants its own); see databaseSchema. */
  databases: z.array(databaseSchema).max(10).default([]),
  stages: z
    .array(stageSchema)
    .max(30)
    .default([])
    .transform(groupStages)
    .superRefine((stages, ctx) => {
      // The shards' lists and reports live in the shared workspace (src/core/executor.ts, runSplit).
      stages.forEach((s, i) => {
        if (s.kind === "command" && s.split && s.workspace === "own")
          ctx.addIssue({ code: "custom", path: [i, "split"], message: `stage ${s.id}: a stage split into shards runs in the shared workspace; set its workspace to shared` });
        // Its shards are `<id>--<n>` (logs, process tags, database names): the id must fit them whole.
        if (s.kind === "command" && s.split && s.id.length > 36)
          ctx.addIssue({ code: "custom", path: [i, "id"], message: `stage ${s.id}: the id of a stage split into shards is at most 36 characters` });
      });
    }),
  /** Parallel stages checked to share safely (see acknowledgedSharingSchema). */
  acknowledgedSharing: z.array(acknowledgedSharingSchema).max(30).default([]),
});

/** A Docker image tag (as `docker tag` accepts it). */
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** `HH:MM-HH:MM` in UTC; the end may be earlier than the start (the window crosses midnight). */
const TIME_WINDOW = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The self-updater (the `updater` service of deploy/docker-compose.yml). ReviewBot hands these to
 * it through the shared updater volume (see src/updater.ts); the updater applies them on its next
 * round.
 */
export const updatesSchema = z.object({
  /** Off: the updater still checks and shows a new image, but switches only on "Update now". */
  enabled: z.boolean().default(true),
  /** Image tag to follow; empty follows the tag of REVIEWBOT_IMAGE in the compose file (`latest`). */
  tag: z.union([z.literal(""), z.string().regex(IMAGE_TAG, "a Docker image tag, e.g. latest or 1.4.0")]).default(""),
  intervalMinutes: z.number().int().min(1).max(24 * 60).default(5),
  /** How long a new image waits for ReviewBot to be idle; after that the running check is interrupted (it runs again after the restart). */
  maxWaitMinutes: z.number().int().min(0).max(24 * 60).default(120),
  /** Switch only inside this daily window (UTC), e.g. `02:00-06:00`; empty: any time. "Update now" ignores it. */
  window: z.union([z.literal(""), z.string().regex(TIME_WINDOW, "HH:MM-HH:MM (UTC), e.g. 02:00-06:00")]).default(""),
});

/**
 * The database servers (Settings → Databases). A server starts when a run first needs it (its image
 * is downloaded on first use) and keeps its data in memory only; the updater runs it.
 */
export const databaseServersSchema = z.object({
  postgresql: z
    .object({
      /** Stopped after this long without a run that needs it; 0 keeps it running. */
      idleMinutes: z.number().int().min(0).max(24 * 60).default(30),
      /** Memory limit of the server, its databases included (they live in memory). */
      memoryMb: z.number().int().min(256).max(65_536).default(1024),
    })
    .default({ idleMinutes: 30, memoryMb: 1024 }),
});

/** Helpers: other machines that run some of the stages (src/helpers/). */
export const helpersSettingsSchema = z.object({
  /** Off: every stage runs here, as before; paired helpers stay paired. */
  enabled: z.boolean().default(true),
  /**
   * This ReviewBot's helper port as the helpers reach it, e.g. https://192.168.1.10:8481 (the host's
   * address and the port published for the container's REVIEWBOT_HELPER_PORT). Goes into the
   * install files of a new helper; empty: the Add helper dialog asks for it.
   */
  // Only scheme, host and port: the install files take nothing else (src/helpers/install.ts).
  address: z.union([z.literal(""), z.string().max(300).regex(/^https:\/\/[A-Za-z0-9.\-[\]:]+(:\d{1,5})?\/?$/, "https://<address>:<port>, nothing after it")]).default(""),
  /**
   * This computer's public SSH key for looking into helpers (ssh-keygen, as the Add helper dialog
   * says): the dialog and the helpers show it in their allow-remote-debugging.ps1 command. A public key.
   */
  adminKey: z.union([z.literal(""), z.string().max(1000).regex(/^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( [A-Za-z0-9@._-]+)?$/, "an ssh-ed25519 or ssh-rsa public key line")]).default(""),
});

export const settingsSchema = z.object({
  /** Paused: queued pull requests wait; the running job finishes. */
  paused: z.boolean().default(false),
  /**
   * Pull requests checked at the same time (each in its own worktree). Runs of one repository share
   * its env: its databases (one per run, see databaseSchema) and `${REVIEWBOT_PORT}` (ports of the
   * run alone) keep them apart; or set this to 1. One pull request is never checked twice at once.
   */
  maxParallelRuns: z.number().int().min(1).max(20).default(5),
  /**
   * AI review batches running at the same time, all runs and AI providers together (src/core/review-slots.ts),
   * shared evenly between the runs. Batches that run a process here also count against `reviewMemoryBudgetMb`.
   */
  maxParallelBatches: z.number().int().min(1).max(100).default(8),
  /** Global switch on top of each repository's `merge`. */
  mergeEnabled: z.boolean().default(true),
  /**
   * After the first failed stage nothing new starts. `cancel` stops the stages still running
   * (frees the queue and AI usage sooner); `finish` lets them complete and report. With incremental
   * retries a run always finishes what it started, so the report has every failing review batch
   * for the next run to review first: `cancel` applies only without them.
   */
  onFailure: z.enum(["cancel", "finish"]).default("finish"),
  /** AI providers for review stages. Their API keys are stored apart (see src/ai/keys.ts), never here. */
  aiProviders: z.array(aiProviderSchema).max(20).default(() => DEFAULT_AI_PROVIDERS.map((p) => ({ ...p }))),
  /**
   * The review order: review stages that do not name a provider use these, first to last. A batch
   * the first one cannot review (a limit, an error, an answer that did not prove it read every line)
   * goes to the next; a batch where one requested changes never does (src/stages/review/review.ts).
   * Older configurations had one `defaultAiProvider`; it becomes the only entry (withProviderOrder).
   */
  aiProviderOrder: z.array(z.string().max(40)).max(20).default(() => DEFAULT_AI_PROVIDERS.slice(0, 1).map((p) => p.id)),
  /**
   * AI review findings are rated notice, low, medium, high or critical. Those at or above this block
   * the merge, are posted and are retried incrementally; the ones below are only kept in the run log.
   * Older configurations stored it as 1 (notice) to 5 (critical).
   */
  minSeverity: z.preprocess((v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5 ? SEVERITIES[v - 1] : v), z.enum(SEVERITIES)).default(DEFAULT_MIN_SEVERITY),
  /**
   * Memory planned for the AI review batches that run a process here (tool providers), all runs
   * together: as many run at once as fit, shared evenly between the runs (src/core/review-slots.ts),
   * each counted with what such batches were measured to take (src/core/review-memory.ts). API
   * batches take none of it. An estimate, not a limit: nothing caps the processes.
   */
  reviewMemoryBudgetMb: z.number().int().min(256).max(262_144).default(4096),
  /**
   * Command stages running here at the same time, all runs together (src/core/stage-slots.ts),
   * shared evenly between the runs; the longest of a run's ready stages start first. 0: no count,
   * only `stageMemoryBudgetMb` bounds them.
   */
  maxParallelStages: z.number().int().min(0).max(64).default(0),
  /**
   * Memory planned for the command stages running here, all runs together: a stage starts only when
   * what such stages were measured to take (src/core/stage-stats.ts) fits, and a stage larger than
   * the whole budget still runs, alone. A stage not measured yet counts with 0. 0: 85% of the
   * container's memory limit (of the machine's memory without one). An estimate, not a limit.
   */
  stageMemoryBudgetMb: z.number().int().min(0).max(1_048_576).default(0),
  /**
   * The cores and memory of this ReviewBot's own container (Helpers → This computer → Resources),
   * applied by its updater without a restart (src/updater/limits.ts). null: as the container was
   * started. Less memory waits until no stage runs here.
   */
  containerLimits: z
    .object({
      cpus: z.number().min(0.5).max(1024).nullable().default(null),
      memoryMb: z.number().int().min(1024).max(16_777_216).nullable().default(null),
    })
    .default({ cpus: null, memoryMb: null }),
  /**
   * The largest a repository's cache folder (`REVIEWBOT_CACHE_DIR`, src/core/repo-cache.ts) may grow,
   * checked after each run while no other run of the repository is active: a larger one is deleted
   * as a whole and the next run fills it again. 0: no limit.
   */
  repoCacheMaxMb: z.number().int().min(0).max(1_048_576).default(10_240),
  /** Catch-up scans of every repository, for events no forwarder delivered; 0 turns them off. */
  fallbackPollMinutes: z.number().int().min(0).max(24 * 60).default(15),
  /** Runs kept in the history (older runs and their logs are deleted). */
  historyLimit: z.number().int().min(10).max(10_000).default(500),
  /** Address of this admin UI as you open it (e.g. http://localhost:8480); commit statuses link to the run. */
  publicUrl: z.union([z.literal(""), z.string().url().max(300)]).default(""),
  updates: updatesSchema.default(updatesSchema.parse({})),
  databases: databaseServersSchema.default(databaseServersSchema.parse({})),
  helpers: helpersSettingsSchema.default(helpersSettingsSchema.parse({})),
});

export const configSchema = z.object({
  version: z.literal(1).default(1),
  settings: settingsSchema.default(settingsSchema.parse({})),
  repos: z.array(repoSchema).default([]),
});

export type Step = z.infer<typeof stepSchema>;
/** A stage as the configuration holds it: in a group, without the old `mode`. */
type Grouped<T> = T extends unknown ? Omit<T, "group" | "mode"> & { group: number } : never;
export type CommandStage = Grouped<z.infer<typeof commandStageSchema>>;
export type ReviewStage = Grouped<z.infer<typeof reviewStageSchema>>;
export type AiProvider = z.infer<typeof aiProviderSchema>;
export type Database = z.infer<typeof databaseSchema>;
export type AcknowledgedSharing = z.infer<typeof acknowledgedSharingSchema>;
export type DatabaseServers = z.infer<typeof databaseServersSchema>;
export type Stage = Grouped<z.infer<typeof stageSchema>>;
/** A stage as a client sends it: `group` may be left out, `mode` may come from an older client. */
export type StageInput = z.infer<typeof stageSchema>;
export type RepoConfig = z.infer<typeof repoSchema>;
export type Settings = z.infer<typeof settingsSchema>;
export type Updates = z.infer<typeof updatesSchema>;
export type Config = z.infer<typeof configSchema>;

/** Rules zod cannot express: unique ids and repositories, valid skip patterns. Returns problems. */
export function configProblems(config: Config): string[] {
  const problems: string[] = [...aiProblems(config.settings)];
  const providers = new Set(config.settings.aiProviders.map((p) => p.id));
  const repos = new Set<string>();
  for (const repo of config.repos) {
    const key = repo.repo.toLowerCase();
    if (repos.has(key)) problems.push(`${repo.repo}: listed twice`);
    repos.add(key);
    problems.push(...stageProblems(repo.stages).map((p) => `${repo.repo}: ${p}`));
    problems.push(...databaseProblems(repo.databases, repo.stages).map((p) => `${repo.repo}: ${p}`));
    problems.push(...sharingProblems(repo).map((p) => `${repo.repo}: ${p}`));
    for (const stage of repo.stages) {
      if (stage.kind === "ai-review" && stage.provider && !providers.has(stage.provider)) problems.push(`${repo.repo}: stage ${stage.id} uses AI provider "${stage.provider}", which does not exist`);
    }
  }
  return problems;
}

export function aiProblems(settings: Pick<Settings, "aiProviders" | "aiProviderOrder">): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const p of settings.aiProviders) {
    if (ids.has(p.id)) problems.push(`AI provider id "${p.id}" is used twice`);
    ids.add(p.id);
    const module = providerModule(p.kind);
    if (p.reasoning && module && !module.reasoning?.includes(p.reasoning))
      problems.push(`AI provider ${p.id}: a ${module.label} provider ${module.reasoning?.length ? `takes the reasoning levels ${module.reasoning.join(", ")}` : "has no reasoning level"}`);
    if (providerModule(p.kind)?.address === "required" && !p.baseUrl) problems.push(`AI provider ${p.id}: a ${providerModule(p.kind)!.label} provider needs its address (baseUrl)`);
  }
  // No providers at all is allowed (no provider module installed); then review stages cannot run.
  const listed = new Set<string>();
  for (const id of settings.aiProviderOrder) {
    if (!ids.has(id)) problems.push(`the review order names AI provider "${id}", which does not exist`);
    if (listed.has(id)) problems.push(`the review order names AI provider "${id}" twice`);
    listed.add(id);
  }
  if (settings.aiProviders.length && !settings.aiProviderOrder.length) problems.push("the review order is empty: name at least one AI provider");
  return problems;
}

/**
 * The ids of the AI providers a review stage tries, first to last: the one it names (alone, no
 * fallback), else the review order.
 */
export function stageProviderIds(settings: Pick<Settings, "aiProviderOrder">, stage: { provider?: string }): string[] {
  return stage.provider ? [stage.provider] : [...settings.aiProviderOrder];
}

/**
 * Older settings had one `defaultAiProvider` instead of the review order: it becomes the only entry
 * (an empty one, no entry). Settings that already have `aiProviderOrder` keep it; the old field is
 * dropped either way.
 */
export function withProviderOrder<T>(settings: T): T {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return settings;
  const { defaultAiProvider, ...rest } = settings as Record<string, unknown>;
  if (defaultAiProvider === undefined) return settings;
  if (rest.aiProviderOrder !== undefined || typeof defaultAiProvider !== "string") return rest as T;
  return { ...rest, aiProviderOrder: defaultAiProvider ? [defaultAiProvider] : [] } as T;
}

/**
 * Older configurations: `settings.reviewModel` was the model of the one reviewer before there were
 * providers. It becomes the model of the installed provider that takes it over (its `legacy`).
 */
function migrate(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const withOrder = raw as { settings?: unknown };
  if (withOrder.settings && typeof withOrder.settings === "object") raw = { ...withOrder, settings: withProviderOrder(withOrder.settings) };
  const config = raw as { settings?: Record<string, unknown> };
  const settings = config.settings;
  if (!settings || typeof settings !== "object" || settings.aiProviders !== undefined) return raw;
  const { reviewModel, ...rest } = settings;
  const heir = PROVIDERS.find((p) => p.legacy?.reviewModel && p.starter);
  if (typeof reviewModel !== "string" || !reviewModel || !heir?.starter) return raw;
  return { ...config, settings: { ...rest, aiProviders: [{ ...heir.starter, kind: heir.kind, baseUrl: "", maxOutputTokens: 8192, model: reviewModel, reasoning: "" }], aiProviderOrder: [heir.starter.id] } };
}

/** Unique ids, no variable set by two databases, and stages that name only databases that exist. */
export function databaseProblems(databases: readonly Database[], stages: readonly Stage[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const owner = new Map<string, string>();
  for (const db of databases) {
    if (ids.has(db.id)) problems.push(`database id "${db.id}" is used twice`);
    ids.add(db.id);
    for (const name of db.env) {
      if (owner.has(name)) problems.push(`databases ${owner.get(name)} and ${db.id} both set ${name}`);
      else owner.set(name, db.id);
    }
  }
  for (const stage of stages) {
    if (stage.kind !== "command") continue;
    for (const id of Object.keys(stage.databases)) if (!ids.has(id)) problems.push(`stage ${stage.id} names database "${id}", which does not exist`);
  }
  return problems;
}

/** acknowledgedSharing that names stages or databases the repository does not have, or acknowledges nothing. */
export function sharingProblems(repo: Pick<RepoConfig, "stages" | "databases" | "acknowledgedSharing">): string[] {
  const problems: string[] = [];
  const stages = new Set(repo.stages.map((s) => s.id));
  const databases = new Set(repo.databases.map((d) => d.id));
  repo.acknowledgedSharing.forEach((g, i) => {
    const label = `acknowledged sharing ${g.name ? JSON.stringify(g.name) : i + 1}`;
    for (const id of g.stages) if (!stages.has(id)) problems.push(`${label} names stage "${id}", which does not exist`);
    if (new Set(g.stages).size !== g.stages.length) problems.push(`${label} names a stage twice`);
    for (const id of g.databases) if (!databases.has(id)) problems.push(`${label} names database "${id}", which does not exist`);
    if (!g.worktree && !g.databases.length && !g.repoEnv) problems.push(`${label} acknowledges nothing: set worktree, databases or repoEnv`);
  });
  return problems;
}

/**
 * The acknowledgedSharing that is left when stages or databases went: ids that no longer exist are
 * dropped, and a group with fewer than two stages or nothing left to share goes.
 */
export function pruneSharing(repo: Pick<RepoConfig, "stages" | "databases" | "acknowledgedSharing">): AcknowledgedSharing[] {
  const stages = new Set(repo.stages.map((s) => s.id));
  const databases = new Set(repo.databases.map((d) => d.id));
  return repo.acknowledgedSharing
    .map((g) => ({ ...g, stages: g.stages.filter((id) => stages.has(id)), databases: g.databases.filter((id) => databases.has(id)) }))
    .filter((g) => g.stages.length >= 2 && (g.worktree || g.databases.length > 0 || g.repoEnv));
}

/**
 * Puts every stage in a group and the list in group order, numbered 1, 2, 3… without gaps. A stage
 * that names its group keeps it (relative to the others). One that does not gets a group from its
 * old `mode`, as a configuration from before groups ran (`async async sync async` is groups
 * 1 1 2 3): an `async` stage shares the group of the stage right before it when that one is `async`
 * too, or names a group of two stages or more (what `async` was); any other gets a new group of its
 * own right after the stage before it. A disabled stage without a group parts no neighbours, as
 * before groups: it joins the group before it. The order within a group stays the list order.
 */
export function groupStages<T extends { group?: number; mode?: "sync" | "async"; enabled?: boolean }>(stages: readonly T[]): Grouped<T>[] {
  const named = groupSizes(stages.filter((s): s is T & { group: number } => s.group !== undefined));
  let base = 0;
  let sub = 0;
  /** Whether the stage before is one an `async` stage joins. */
  let joinable = false;
  const keyed = stages.map((stage, index) => {
    if (stage.group !== undefined) {
      base = stage.group;
      sub = 0;
      joinable = (named.get(stage.group) ?? 0) > 1;
    } else if (stage.enabled === false) {
      // Before groups a disabled stage was not there for its neighbours: it does not part them now
      // either (it joins the group before it, which does not matter while it is off).
      if (sub === 0 && base === 0) sub = 1;
    } else {
      const async = stage.mode === "async";
      if (!(async && joinable)) sub++;
      joinable = async;
    }
    return { stage, index, key: [base, sub] as const };
  });
  keyed.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.index - b.index);
  let group = 0;
  let last = "";
  return keyed.map(({ stage, key }) => {
    if (`${key}` !== last) group++;
    last = `${key}`;
    const { group: _group, mode: _mode, ...rest } = stage;
    return { ...rest, group } as unknown as Grouped<T>;
  });
}

/** How many of the given stages are in each group (by group number). */
export function groupSizes(stages: readonly { group: number }[]): Map<number, number> {
  const sizes = new Map<number, number>();
  for (const s of stages) sizes.set(s.group, (sizes.get(s.group) ?? 0) + 1);
  return sizes;
}

/** How a stage uses a database: command stages get every database of the run unless they say otherwise. */
export function databaseMode(stage: Stage, id: string): "run" | "own" | "none" {
  return stage.kind === "command" ? (stage.databases[id] ?? "run") : "none";
}

export function stageProblems(stages: readonly Stage[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const stage of stages) {
    if (ids.has(stage.id)) problems.push(`stage id "${stage.id}" is used twice`);
    ids.add(stage.id);
    if (stage.kind === "ai-review") {
      for (const pattern of stage.skip) {
        try {
          new RegExp(pattern);
        } catch {
          problems.push(`stage ${stage.id}: invalid skip pattern ${JSON.stringify(pattern)}`);
        }
      }
    }
  }
  return problems;
}

/** Parses and checks a whole configuration; throws a readable error. */
export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(migrate(raw));
  if (!result.success) throw new Error(formatZodError(result.error));
  const problems = configProblems(result.data);
  if (problems.length) throw new Error(problems.join("; "));
  return result.data;
}

export function formatZodError(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

/** The stages that take part in a run (disabled ones are ignored and post no status). */
export function activeStages(repo: RepoConfig): Stage[] {
  return repo.stages.filter((s) => s.enabled);
}

export function stageLabel(stage: Stage): string {
  return stage.name || stage.id;
}

/**
 * What two stages that can run at the same time share: the worktree (both command stages in the
 * shared workspace), the run's databases both use, or, without databases, the repository env (one
 * DATABASE_URL).
 */
type Shared = { worktree: boolean; databases: string[]; repoEnv: boolean };

const sharesNothing = (s: Shared) => !s.worktree && !s.databases.length && !s.repoEnv;

/** "the worktree and the databases main, control", as the warnings say it. */
function describeShared(s: Shared, withDatabases: boolean): string {
  const data = s.databases.length > 0 || s.repoEnv;
  const db = withDatabases ? `the database${s.databases.length > 1 ? "s" : ""} ${s.databases.join(", ")}` : "the database";
  if (s.worktree && data) return `the worktree and ${db}`;
  if (s.worktree) return "the worktree";
  return withDatabases ? db : "the database (same repository env)";
}

/** A pair of stages that can run at the same time and share something nobody acknowledged. */
export type SharingRisk = { stages: [string, string]; shares: Shared; acknowledged: Shared; text: string };

/** A group of acknowledgedSharing with the pairs it keeps quiet now. */
export type AcknowledgedGroup = { name: string; reason: string; stages: string[]; pairs: string[] };

export type SharingReport = { risks: SharingRisk[]; acknowledged: AcknowledgedGroup[] };

/**
 * Pairs of stages that can run at the same time and share something: the worktree (two command
 * stages in the shared workspace) or the repository env (e.g. one DATABASE_URL). Shown in the UI as
 * a warning; running Vitest while Playwright reseeds the same database breaks tests.
 *
 * A pair is quiet only while the acknowledgedSharing groups that hold both stages cover everything it
 * shares: a new stage, or a database the pair newly shares, warns again.
 */
export function sharingReport(stages: readonly Stage[], databases: readonly Database[] = [], groups: readonly AcknowledgedSharing[] = []): SharingReport {
  const list = stages.filter((s) => s.enabled);
  const withDatabases = databases.length > 0;
  const risks: SharingRisk[] = [];
  const quiet = new Map<AcknowledgedSharing, string[]>();
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (!mayOverlap(list, i, j)) continue;
      if (a.kind !== "command" || b.kind !== "command") continue;
      // With databases the data is theirs: shared when both stages use one database of the run.
      const shares: Shared = {
        worktree: a.workspace === "shared" && b.workspace === "shared",
        databases: databases.filter((d) => databaseMode(a, d.id) === "run" && databaseMode(b, d.id) === "run").map((d) => d.id),
        repoEnv: !withDatabases,
      };
      if (sharesNothing(shares)) continue;
      const holding = groups.filter((g) => g.stages.includes(a.id) && g.stages.includes(b.id));
      const acknowledged: Shared = {
        worktree: shares.worktree && holding.some((g) => g.worktree),
        databases: shares.databases.filter((id) => holding.some((g) => g.databases.includes(id))),
        repoEnv: shares.repoEnv && holding.some((g) => g.repoEnv),
      };
      const open: Shared = {
        worktree: shares.worktree && !acknowledged.worktree,
        databases: shares.databases.filter((id) => !acknowledged.databases.includes(id)),
        repoEnv: shares.repoEnv && !acknowledged.repoEnv,
      };
      if (sharesNothing(open)) {
        for (const g of holding) quiet.set(g, [...(quiet.get(g) ?? []), `${a.id} and ${b.id}`]);
        continue;
      }
      const names = holding.map((g) => g.name || g.stages.join(", ")).join("; ");
      const known = sharesNothing(acknowledged) ? "" : ` (${describeShared(acknowledged, withDatabases)} acknowledged in ${names})`;
      risks.push({ stages: [a.id, b.id], shares, acknowledged, text: `${a.id} and ${b.id} can run at the same time and share ${describeShared(open, withDatabases)}${known}` });
    }
  }
  return { risks, acknowledged: groups.map((g) => ({ name: g.name, reason: g.reason, stages: g.stages, pairs: quiet.get(g) ?? [] })) };
}

/** The warnings of sharingReport: the pairs whose sharing nobody acknowledged. */
export function concurrencyRisks(stages: readonly Stage[], databases: readonly Database[] = [], groups: readonly AcknowledgedSharing[] = []): string[] {
  return sharingReport(stages, databases, groups).risks.map((r) => r.text);
}

/** Whether stages i < j can run at the same time: only when both are in the same group. */
function mayOverlap(stages: readonly Stage[], i: number, j: number): boolean {
  return stages[i].group === stages[j].group;
}
