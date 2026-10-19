import { z } from "zod";
import type { KeyStore } from "./ai/keys.js";
import { addressOf } from "./ai/provider.js";
import { providerKinds, providerModule } from "./ai/registry.js";
import {
  aiProviderSchema,
  concurrencyRisks,
  formatZodError,
  repoSchema,
  settingsSchema,
  stageProblems,
  stageSchema,
  type AiProvider,
  type Config,
  type RepoConfig,
  type Settings,
  type Stage,
} from "./config/schema.js";
import type { ConfigStore } from "./config/store.js";
import type { Bot } from "./core/bot.js";
import type { RunFilter, RunFilterStatus, RunStore } from "./core/runs.js";
import type { Updater, UpdaterAction } from "./updater/channel.js";

export const RUN_FILTER_STATUSES: readonly RunFilterStatus[] = ["running", "merged", "passed", "failed", "error", "cancelled", "superseded", "stale", "conflict", "requeued", "not_reviewed"];

/**
 * Everything the admin UI and the MCP tools can do, in one place, so both behave the same.
 * Input is validated here; errors are thrown as readable messages.
 */
export class Admin {
  constructor(
    readonly config: ConfigStore,
    readonly bot: Bot,
    readonly runs: RunStore,
    readonly keys: KeyStore,
    readonly updater: Updater
  ) {}

  status() {
    return this.bot.status();
  }

  /** `total` counts the runs that match the filter (without limit and offset). */
  listRuns(filter: RunFilter = {}) {
    return { total: this.runs.count(filter), runs: this.runs.list(filter) };
  }

  /** Runs by status over the last `hours`. */
  runStats(hours = 24) {
    return { hours, counts: this.runs.stats(Date.now() - hours * 3600_000) };
  }

  getRun(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error(`No run ${id}`);
    return { ...run, logs: this.runs.logStreams(id) };
  }

  getLog(id: string, stream: string, bytes = 64 * 1024) {
    if (!this.runs.get(id)) throw new Error(`No run ${id}`);
    return this.runs.readLog(id, stream, Math.min(Math.max(bytes, 1024), 5 * 1024 * 1024));
  }

  rerun(repo: string, number: number) {
    return this.bot.rerun(repo, number);
  }

  cancel(repo: string, number: number) {
    return this.bot.cancel(repo, number);
  }

  getConfig(): Config & { risks: Record<string, string[]> } {
    const config = this.config.get();
    return { ...config, risks: Object.fromEntries(config.repos.map((r) => [r.repo, concurrencyRisks(r.stages)])) };
  }

  getSettings(): Settings {
    return this.config.get().settings;
  }

  updateSettings(input: unknown): Settings {
    // `updates` is merged too: sending only `{ updates: { enabled: false } }` keeps its other fields.
    const sentUpdates = isObject(input) && isObject(input.updates) ? input.updates : null;
    const patch = sentUpdates && isObject(input) ? { ...input, updates: { ...this.config.get().settings.updates, ...sentUpdates } } : input;
    const parsed = parse(settingsSchema.partial(), patch);
    const before = this.config.get().settings.aiProviders;
    if (parsed.aiProviders) requireInstalledKinds(before, parsed.aiProviders);
    const settings = this.config.update((c) => {
      c.settings = { ...c.settings, ...sentKeys(parsed, patch) };
    }).settings;
    // Replacing the provider list must not carry keys to a new kind or address either.
    this.dropMovedKeys(before, settings.aiProviders);
    return settings;
  }

  /** The self-updater: what runs, what is available, its settings and log. */
  getUpdater() {
    return this.updater.state();
  }

  updaterAction(action: string) {
    return this.updater.request(action as UpdaterAction);
  }

  /**
   * AI providers with whether a key is stored (never the key), whether their kind is installed,
   * and the installed kinds (the folders of src/ai/providers/).
   */
  listAiProviders() {
    const settings = this.config.get().settings;
    return {
      defaultProvider: settings.defaultAiProvider,
      providers: settings.aiProviders.map((p) => ({ ...p, installed: !!providerModule(p.kind), key: this.keys.info(p.id) })),
      kinds: providerKinds(),
    };
  }

  /** Adds a provider or replaces the one with the same id. */
  upsertAiProvider(input: unknown) {
    const provider = parse(aiProviderSchema, input);
    const before = this.config.get().settings.aiProviders;
    requireInstalledKinds(before, [provider]);
    const after = this.config.update((c) => {
      const index = c.settings.aiProviders.findIndex((p) => p.id === provider.id);
      if (index >= 0) c.settings.aiProviders[index] = provider;
      else c.settings.aiProviders.push(provider);
    }).settings.aiProviders;
    const keysRemoved = this.dropMovedKeys(before, after);
    return { ...this.listAiProviders(), keysRemoved };
  }

  /**
   * A stored key may only ever reach the provider it was entered for. When a provider's kind or
   * address changes (or it disappears), its key is deleted: otherwise an admin or MCP token could
   * point the provider at its own server and receive the key. Called right after the change is
   * saved, in the same synchronous step, so no review can start in between, and a change the
   * validation rejects keeps its keys. Returns the ids whose key was removed.
   */
  private dropMovedKeys(before: readonly AiProvider[], after: readonly AiProvider[]): string[] {
    const removed: string[] = [];
    for (const old of before) {
      const now = after.find((p) => p.id === old.id);
      const moved = !now || now.kind !== old.kind || addressOf(now, providerModule(now.kind)) !== addressOf(old, providerModule(old.kind));
      if (moved && this.keys.info(old.id).set) {
        this.keys.set(old.id, null);
        removed.push(old.id);
      }
    }
    return removed;
  }

  /** Removes a provider that no stage uses and that is not the default, and its stored key. */
  deleteAiProvider(id: string) {
    const config = this.config.get();
    if (!config.settings.aiProviders.some((p) => p.id === id)) throw new Error(`No AI provider ${id}`);
    if (config.settings.defaultAiProvider === id) throw new Error(`${id} is the default AI provider; make another one the default first`);
    const users = config.repos.flatMap((r) => r.stages.filter((s) => s.kind === "ai-review" && s.provider === id).map((s) => `${r.repo} ${s.id}`));
    if (users.length) throw new Error(`${id} is used by ${users.join(", ")}`);
    this.config.update((c) => {
      c.settings.aiProviders = c.settings.aiProviders.filter((p) => p.id !== id);
    });
    this.keys.prune(this.config.get().settings.aiProviders.map((p) => p.id));
    return this.listAiProviders();
  }

  setDefaultAiProvider(id: string) {
    this.config.update((c) => {
      c.settings.defaultAiProvider = id;
    });
    return this.listAiProviders();
  }

  /** Stores (or with an empty key, removes) a provider's API key. Write-only: it is never read back. */
  setAiProviderKey(id: string, key: string | null) {
    if (!this.config.get().settings.aiProviders.some((p) => p.id === id)) throw new Error(`No AI provider ${id}`);
    this.keys.set(id, key);
    return this.keys.info(id);
  }

  listRepos() {
    return this.config.get().repos.map((r) => ({
      repo: r.repo,
      enabled: r.enabled,
      baseBranch: r.baseBranch,
      merge: r.merge,
      stages: r.stages.map((s) => `${s.id} (${s.kind}, ${s.mode}${s.enabled ? "" : ", disabled"})`),
      risks: concurrencyRisks(r.stages),
    }));
  }

  getRepo(name: string): RepoConfig & { risks: string[] } {
    const repo = this.requireRepo(name);
    return { ...repo, risks: concurrencyRisks(repo.stages) };
  }

  addRepo(input: unknown): RepoConfig {
    const repo = parse(repoSchema, input);
    this.config.update((c) => {
      if (c.repos.some((r) => r.repo.toLowerCase() === repo.repo.toLowerCase())) throw new Error(`${repo.repo} is already configured`);
      c.repos.push(repo);
    });
    return this.requireRepo(repo.repo);
  }

  /** Changes repository fields; `stages` replaces the whole list when given. `repo` cannot change. */
  updateRepo(name: string, patch: unknown): RepoConfig {
    const parsed = parse(repoSchema.omit({ repo: true }).partial(), patch);
    const current = this.requireRepo(name);
    this.config.update((c) => {
      const index = c.repos.findIndex((r) => r.repo === current.repo);
      c.repos[index] = { ...c.repos[index], ...sentKeys(parsed, patch) };
    });
    return this.requireRepo(name);
  }

  removeRepo(name: string): void {
    const current = this.requireRepo(name);
    this.config.update((c) => {
      c.repos = c.repos.filter((r) => r.repo !== current.repo);
    });
  }

  listStages(name: string) {
    const repo = this.requireRepo(name);
    return { stages: repo.stages, risks: concurrencyRisks(repo.stages) };
  }

  getStage(name: string, id: string): Stage {
    const stage = this.requireRepo(name).stages.find((s) => s.id === id);
    if (!stage) throw new Error(`${name} has no stage ${id}`);
    return stage;
  }

  /** Adds a stage or replaces the one with the same id; `position` (0-based) moves it. */
  upsertStage(name: string, input: unknown, position?: number) {
    const stage = parse(stageSchema, input);
    const current = this.requireRepo(name);
    this.config.update((c) => {
      const repo = c.repos.find((r) => r.repo === current.repo)!;
      const index = repo.stages.findIndex((s) => s.id === stage.id);
      if (index >= 0) repo.stages.splice(index, 1);
      const at = position === undefined ? (index >= 0 ? index : repo.stages.length) : Math.max(0, Math.min(position, repo.stages.length));
      repo.stages.splice(at, 0, stage);
    });
    return this.listStages(name);
  }

  deleteStage(name: string, id: string) {
    const current = this.requireRepo(name);
    if (!current.stages.some((s) => s.id === id)) throw new Error(`${name} has no stage ${id}`);
    this.config.update((c) => {
      const repo = c.repos.find((r) => r.repo === current.repo)!;
      repo.stages = repo.stages.filter((s) => s.id !== id);
    });
    return this.listStages(name);
  }

  replaceStages(name: string, input: unknown) {
    const stages = parse(z.array(stageSchema), input);
    const problems = stageProblems(stages);
    if (problems.length) throw new Error(problems.join("; "));
    return this.updateRepo(name, { stages });
  }

  private requireRepo(name: string): RepoConfig {
    const repo = this.config.repo(name);
    if (!repo) throw new Error(`${name} is not configured`);
    return repo;
  }
}

/**
 * A provider that is new, or whose kind changes, must be of an installed kind. One that was
 * configured before its module was removed may stay as it is (it loads; its reviews fail).
 */
function requireInstalledKinds(before: readonly AiProvider[], after: readonly AiProvider[]) {
  for (const p of after) {
    const old = before.find((b) => b.id === p.id);
    if ((!old || old.kind !== p.kind) && !providerModule(p.kind)) {
      throw new Error(`AI provider kind "${p.kind}" is not installed; installed: ${providerKinds().map((k) => k.kind).join(", ") || "none"}`);
    }
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(formatZodError(result.error));
  return result.data;
}

/** Only the fields the caller sent: zod fills defaults even for optional keys, which must not reset anything. */
function sentKeys<T extends object>(parsed: T, input: unknown): Partial<T> {
  const sent = input && typeof input === "object" ? new Set(Object.keys(input)) : new Set<string>();
  return Object.fromEntries(Object.entries(parsed).filter(([key, v]) => sent.has(key) && v !== undefined)) as Partial<T>;
}
