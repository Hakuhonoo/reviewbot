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
   * Stages run in list order. Neighbouring `async` stages run in parallel as one group. A `sync`
   * stage waits until every stage before it succeeded, and the stages after it wait for it.
   */
  mode: z.enum(["sync", "async"]).default("sync"),
  enabled: z.boolean().default(true),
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
   * is one of its own, made right before this stage and dropped right after it, so async stages of
   * one pull request do not share it; `none` gives it no such database.
   */
  databases: z.record(z.string().regex(ID), z.enum(["run", "own", "none"])).default({}),
  steps: z.array(stepSchema).min(1).max(50),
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
   * Incremental retries: a run after a failed one checks first only what failed (the stages and the
   * AI review batches named in the last report), and the rest only once those pass. Needs the
   * report (it carries the list), so it is off whenever `postReport` is.
   */
  incrementalRetries: z.boolean().default(true),
  /**
   * Environment for pull request code (every command stage). Test values only: it is shown in the
   * UI and is readable by the code under test. `${REVIEWBOT_*}` placeholders are expanded.
   */
  env: z.record(z.string().regex(ENV_NAME), z.string().max(4000)).default({}),
  /** Databases made for each run (or each stage that wants its own); see databaseSchema. */
  databases: z.array(databaseSchema).max(10).default([]),
  stages: z.array(stageSchema).max(30).default([]),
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
   * retries, `cancel` applies only to the rest of a retry: a full run and the retry of what failed
   * finish what they started, since the next run starts from their results.
   */
  onFailure: z.enum(["cancel", "finish"]).default("finish"),
  /** AI providers for review stages. Their API keys are stored apart (see src/ai/keys.ts), never here. */
  aiProviders: z.array(aiProviderSchema).max(20).default(() => DEFAULT_AI_PROVIDERS.map((p) => ({ ...p }))),
  /** The provider of review stages that do not name one. */
  defaultAiProvider: z.string().max(40).default(DEFAULT_AI_PROVIDERS[0]?.id ?? ""),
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
  /** Catch-up scans of every repository, for events no forwarder delivered; 0 turns them off. */
  fallbackPollMinutes: z.number().int().min(0).max(24 * 60).default(15),
  /** Runs kept in the history (older runs and their logs are deleted). */
  historyLimit: z.number().int().min(10).max(10_000).default(500),
  /** Address of this admin UI as you open it (e.g. http://localhost:8480); commit statuses link to the run. */
  publicUrl: z.union([z.literal(""), z.string().url().max(300)]).default(""),
  updates: updatesSchema.default(updatesSchema.parse({})),
  databases: databaseServersSchema.default(databaseServersSchema.parse({})),
});

export const configSchema = z.object({
  version: z.literal(1).default(1),
  settings: settingsSchema.default(settingsSchema.parse({})),
  repos: z.array(repoSchema).default([]),
});

export type Step = z.infer<typeof stepSchema>;
export type CommandStage = z.infer<typeof commandStageSchema>;
export type ReviewStage = z.infer<typeof reviewStageSchema>;
export type AiProvider = z.infer<typeof aiProviderSchema>;
export type Database = z.infer<typeof databaseSchema>;
export type DatabaseServers = z.infer<typeof databaseServersSchema>;
export type Stage = z.infer<typeof stageSchema>;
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
    for (const stage of repo.stages) {
      if (stage.kind === "ai-review" && stage.provider && !providers.has(stage.provider)) problems.push(`${repo.repo}: stage ${stage.id} uses AI provider "${stage.provider}", which does not exist`);
    }
  }
  return problems;
}

export function aiProblems(settings: Pick<Settings, "aiProviders" | "defaultAiProvider">): string[] {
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
  if (settings.aiProviders.length && !ids.has(settings.defaultAiProvider)) problems.push(`the default AI provider "${settings.defaultAiProvider}" does not exist`);
  return problems;
}

/**
 * Older configurations: `settings.reviewModel` was the model of the one reviewer before there were
 * providers. It becomes the model of the installed provider that takes it over (its `legacy`).
 */
function migrate(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const config = raw as { settings?: Record<string, unknown> };
  const settings = config.settings;
  if (!settings || typeof settings !== "object" || settings.aiProviders !== undefined) return raw;
  const { reviewModel, ...rest } = settings;
  const heir = PROVIDERS.find((p) => p.legacy?.reviewModel && p.starter);
  if (typeof reviewModel !== "string" || !reviewModel || !heir?.starter) return raw;
  return { ...config, settings: { ...rest, aiProviders: [{ ...heir.starter, kind: heir.kind, baseUrl: "", maxOutputTokens: 8192, model: reviewModel, reasoning: "" }], defaultAiProvider: heir.starter.id } };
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
 * Pairs of stages that can run at the same time and share something: the worktree (two command
 * stages in the shared workspace) or the repository env (e.g. one DATABASE_URL). Shown in the UI as
 * a warning; running Vitest while Playwright reseeds the same database breaks tests.
 */
export function concurrencyRisks(stages: readonly Stage[], databases: readonly Database[] = []): string[] {
  const list = stages.filter((s) => s.enabled);
  const risks: string[] = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (!mayOverlap(list, i, j)) continue;
      if (a.kind !== "command" || b.kind !== "command") continue;
      const tree = a.workspace === "shared" && b.workspace === "shared";
      // With databases the data is theirs: shared when both stages use one database of the run.
      const sharedDb = databases.filter((d) => databaseMode(a, d.id) === "run" && databaseMode(b, d.id) === "run").map((d) => d.id);
      const data = !databases.length || sharedDb.length > 0;
      if (!tree && !data) continue;
      const db = databases.length ? `the database${sharedDb.length > 1 ? "s" : ""} ${sharedDb.join(", ")}` : "the database";
      const shared = tree && data ? `the worktree and ${db}` : tree ? "the worktree" : databases.length ? db : "the database (same repository env)";
      risks.push(`${a.id} and ${b.id} can run at the same time and share ${shared}`);
    }
  }
  return risks;
}

/**
 * Whether stages i < j can run at the same time: only when both are in the same group of
 * neighbouring async stages. A sync stage runs alone.
 */
function mayOverlap(stages: readonly Stage[], i: number, j: number): boolean {
  for (let k = i; k <= j; k++) if (stages[k].mode === "sync") return false;
  return true;
}
