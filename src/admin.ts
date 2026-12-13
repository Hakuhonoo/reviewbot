import { z } from "zod";
import type { KeyStore } from "./ai/keys.js";
import { DEFAULT_TOOL_BATCH_MEMORY_MB, addressOf } from "./ai/provider.js";
import { memoryKey, reviewMemory } from "./core/review-memory.js";
import { providerKinds, providerModule } from "./ai/registry.js";
import {
  aiProviderSchema,
  concurrencyRisks,
  pruneSharing,
  sharingReport,
  formatZodError,
  repoSchema,
  settingsSchema,
  stageProblems,
  stageSchema,
  groupStages,
  type AiProvider,
  type Config,
  type RepoConfig,
  type Settings,
  type Stage,
  withProviderOrder,
} from "./config/schema.js";
import { providerCooldowns } from "./core/provider-cooldowns.js";
import type { ConfigStore } from "./config/store.js";
import type { Bot } from "./core/bot.js";
import type { RunFilter, RunFilterStatus, RunStore } from "./core/runs.js";
import type { Updater, UpdaterAction } from "./updater/channel.js";
import type { DatabaseServers } from "./core/databases.js";
import { peakSpans } from "./core/busy.js";
import { detectDatabases } from "./core/detect.js";
import { readRepoFile } from "./core/github.js";
import { DATABASE_KINDS, databaseSchema, type DatabaseKind } from "./config/schema.js";
import type { HelperStore } from "./helpers/store.js";
import { reviewbotInstaller } from "./helpers/install.js";
import { peerCertificate, sameFingerprint } from "./helpers/tls.js";
import { decodeHelperKey, encodeHelperKey, type HelperKey } from "./helpers/mode.js";
import type { HelperRuntimeStatus } from "./helpers/agent.js";
import type { HelperActivity } from "./helpers/journal.js";
import { stageSlots } from "./core/stage-slots.js";
import { containerCpus, containerLimitMb, stageBudgetMb, stageKey } from "./core/stage-stats.js";
import type { LimitsWriter } from "./updater/limits.js";
import { cpus as machineCpus, totalmem } from "node:os";
import { placeKey, shardStats } from "./core/shard-stats.js";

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
    readonly updater: Updater,
    readonly databases: DatabaseServers | null = null,
    /** Reads a file of a repository on a branch (Detect); overridable for tests. */
    private readonly readFile: (repo: string, ref: string, path: string) => Promise<string | null> = readRepoFile
  ) {}

  status() {
    return this.bot.status();
  }

  /** `total` counts the runs that match the filter (without limit and offset). */
  listRuns(filter: RunFilter = {}) {
    return { total: this.runs.count(filter), runs: this.runs.list(filter) };
  }

  /** The numbered checks of a pull request, oldest first, without their stages and findings. */
  prAttempts(repo: string, number: number) {
    return { attempts: this.runs.attempts(repo, number) };
  }

  /** Runs by status over the last `hours`. */
  runStats(hours = 24) {
    return { hours, counts: this.runs.stats(Date.now() - hours * 3600_000) };
  }

  /**
   * The Today strip of the Helpers page: the places each computer's stages held over the last
   * `hours` (src/core/busy.ts), how many places each has, and when each helper was online. The
   * browser sorts the spans into its own day's 15-minute cells. `historyFrom`: the run history is
   * full and starts there (earlier is unknown, not idle). This computer's places: `maxParallelStages`,
   * or with no count set the most stages it ran at once in that time (`estimated`).
   */
  helpersBusy(hours = 26) {
    const now = Date.now();
    const since = now - hours * 3600_000;
    const spans = this.runs.busy(since);
    const set = this.config.get().settings.maxParallelStages;
    const online = this.helperStore?.onlineSince(since);
    const helpers = this.helperStore?.list(this.helperPort?.version ?? "") ?? [];
    return {
      now,
      since,
      historyFrom: this.historyFrom(since),
      here: { capacity: set || peakSpans(spans.here, now), estimated: !set, spans: spans.here },
      onlineFrom: online?.from ?? now,
      helpers: helpers.map((h) => ({ id: h.id, capacity: h.capacity, online: online?.helpers[h.id] ?? [], spans: spans.helpers[h.id] ?? [] })),
    };
  }

  /** When the run history starts, if it is full and starts after `since` (older runs were deleted). */
  private historyFrom(since: number): number | null {
    const full = this.runs.count() >= this.config.get().settings.historyLimit;
    const oldest = full ? this.runs.list({ offset: this.runs.count() - 1, limit: 1 })[0] : undefined;
    return oldest && oldest.startedAt > since ? oldest.startedAt : null;
  }

  /**
   * The runs that ended over the last `days`, for the overview's activity map. `historyFrom` is set
   * when the history is full (settings.historyLimit), so older runs were deleted: the map is
   * incomplete before that time.
   */
  runActivity(days = 7) {
    const since = Date.now() - days * 24 * 3600_000;
    return { days, since, historyFrom: this.historyFrom(since), runs: this.runs.activity(since) };
  }

  getRun(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error(`No run ${id}`);
    return { ...run, logs: this.runs.logStreams(id) };
  }

  /** Who waits for which run to end (waitForRun); one listener on the run store serves them all. */
  private readonly runWaiters = new Map<string, Set<() => void>>();
  private listening = false;

  /**
   * The run once it is no longer `running`, or as it is after `seconds`, or when `signal` aborts (the
   * caller went away). Woken by the run store's event when the run is saved, not by polling.
   */
  async waitForRun(id: string, seconds: number, signal?: AbortSignal) {
    const run = this.getRun(id);
    if (run.status !== "running" || seconds <= 0 || signal?.aborted) return run;
    if (!this.listening) {
      this.listening = true;
      this.runs.on("run", (saved: { id: string; status: string }) => {
        if (saved.status === "running") return;
        for (const wake of this.runWaiters.get(saved.id) ?? []) wake();
      });
    }
    await new Promise<void>((resolve) => {
      const waiters = this.runWaiters.get(id) ?? new Set<() => void>();
      this.runWaiters.set(id, waiters);
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        waiters.delete(wake);
        if (!waiters.size && this.runWaiters.get(id) === waiters) this.runWaiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, seconds * 1000);
      waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
    return this.getRun(id);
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

  /** Moves a waiting pull request to `position` in the queue (1 = the next to start). */
  move(repo: string, number: number, position: number) {
    return this.bot.move(repo, number, position);
  }

  getConfig(): Config & { risks: Record<string, string[]> } {
    const config = this.config.get();
    return { ...config, risks: Object.fromEntries(config.repos.map((r) => [r.repo, concurrencyRisks(r.stages, r.databases, r.acknowledgedSharing)])) };
  }

  getSettings(): Settings {
    return this.config.get().settings;
  }

  updateSettings(input: unknown): Settings {
    // `updates`, `databases`, `helpers` and `containerLimits` are merged too: sending only
    // `{ updates: { enabled: false } }` keeps their other fields.
    const now = this.config.get().settings;
    const sentUpdates = isObject(input) && isObject(input.updates) ? input.updates : null;
    let patch = sentUpdates && isObject(input) ? { ...input, updates: { ...now.updates, ...sentUpdates } } : input;
    if (isObject(patch) && isObject(patch.helpers)) patch = { ...patch, helpers: { ...now.helpers, ...patch.helpers } };
    if (isObject(patch) && isObject(patch.containerLimits)) patch = { ...patch, containerLimits: { ...now.containerLimits, ...patch.containerLimits } };
    if (isObject(patch) && isObject(patch.databases)) {
      const sent = patch.databases;
      patch = { ...patch, databases: Object.fromEntries(Object.entries(now.databases).map(([kind, server]) => [kind, isObject(sent[kind]) ? { ...server, ...sent[kind] } : server])) };
    }
    // Older clients send `defaultAiProvider`: it becomes the review order.
    patch = withProviderOrder(patch);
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

  // ---------- helpers (src/helpers/) ----------

  /** The paired helpers and their port; null when the helper port did not start (then helpers are off). */
  helperStore: HelperStore | null = null;
  private helperPort: { fingerprint: string; port: number; publicPort?: number; version: string; image: string } | null = null;

  private limits: LimitsWriter | null = null;
  /** Applies settings.containerLimits through the updater (src/updater/limits.ts); without it they are only kept. */
  attachLimits(limits: LimitsWriter): void {
    this.limits = limits;
  }

  attachHelpers(store: HelperStore, port: { fingerprint: string; port: number; publicPort?: number; version: string; image: string }): void {
    this.helperStore = store;
    this.helperPort = port;
  }

  /** The helper port could not open: helpers are not available (no address or fingerprint is handed out). */
  detachHelpers(): void {
    this.helperStore = null;
    this.helperPort = null;
  }

  // ---------- helper mode: this ReviewBot works as a helper of another one (src/helpers/mode.ts) ----------

  private helperRuntime: { status: () => HelperRuntimeStatus; leave: () => void; activity?: () => HelperActivity } | null = null;
  private helperModeSwitch: { enter: (key: HelperKey) => Promise<void> } | null = null;

  /** Set in helper mode: what the helper does, and leaving it. */
  attachHelperMode(runtime: { status: () => HelperRuntimeStatus; leave: () => void; activity?: () => HelperActivity }): void {
    this.helperRuntime = runtime;
  }

  /** Set when not in helper mode: entering it (checks the main ReviewBot first, then restarts). */
  allowHelperMode(entry: { enter: (key: HelperKey) => Promise<void> }): void {
    this.helperModeSwitch = entry;
  }

  /** Whether this ReviewBot works as a helper, and how it is doing. */
  helperMode(): ({ on: true } & HelperRuntimeStatus) | { on: false; repos: number } {
    if (this.helperRuntime) return { on: true, ...this.helperRuntime.status() };
    return { on: false, repos: this.config.get().repos.length };
  }

  /** In helper mode: its last days (the stages it ran, when it was in touch); null otherwise. */
  helperActivity(): HelperActivity | null {
    return this.helperRuntime?.activity?.() ?? null;
  }

  /** The helper status for /healthz (busy while it runs a stage); null when not a helper. */
  helperModeStatus(): HelperRuntimeStatus | null {
    return this.helperRuntime?.status() ?? null;
  }

  async enterHelperMode(input: unknown): Promise<{ ok: true; restarting: true; server: string }> {
    if (this.helperRuntime) throw new Error("This ReviewBot works as a helper already: stop that first");
    if (!this.helperModeSwitch) throw new Error("Helper mode is not available here");
    if (!isObject(input) || typeof input.key !== "string") throw new Error("Send {key}: the helper key from the main ReviewBot (Helpers → Add helper)");
    const key = decodeHelperKey(input.key);
    if (this.helperPort && key.fingerprint === this.helperPort.fingerprint) throw new Error("This is a key of this ReviewBot itself: paste it on the helper computer, not here");
    await this.helperModeSwitch.enter(key);
    return { ok: true, restarting: true, server: key.server };
  }

  leaveHelperMode(): { ok: true; restarting: true } {
    if (!this.helperRuntime) throw new Error("This ReviewBot does not work as a helper");
    this.helperRuntime.leave();
    return { ok: true, restarting: true };
  }

  private requireHelpers() {
    if (!this.helperStore || !this.helperPort) throw new Error("Helpers are not available: the helper port did not start (see the ReviewBot log), or REVIEWBOT_HELPER_PORT is 0");
    return { store: this.helperStore, port: this.helperPort };
  }

  listHelpers() {
    const s = this.config.get().settings;
    const usage = stageSlots.usage();
    return {
      available: !!this.helperStore,
      enabled: s.helpers.enabled,
      address: s.helpers.address,
      fingerprint: this.helperPort?.fingerprint ?? "",
      port: this.helperPort?.port ?? 0,
      publicPort: this.helperPort?.publicPort ?? 0,
      version: this.helperPort?.version ?? "",
      image: this.helperPort?.image ?? "",
      helpers: this.helperStore?.list(this.helperPort?.version ?? "") ?? [],
      here: {
        stagesRunning: usage.batches,
        plannedMb: Math.round(usage.usedMb),
        budgetMb: stageBudgetMb(s.stageMemoryBudgetMb),
        maxParallelStages: s.maxParallelStages,
        // Its own container: the cores and memory it has, what the computer under it has, what the settings ask.
        cores: containerCpus(),
        coresInUse: stageSlots.coresInUse(),
        memoryMb: Math.round(containerLimitMb() ?? totalmem() / (1024 * 1024)),
        hostCpus: machineCpus().length,
        hostMemoryMb: Math.round(totalmem() / (1024 * 1024)),
        limits: s.containerLimits,
        databaseMemoryMb: s.databases.postgresql.memoryMb,
        // Applied by the updater: what it last said, and what still waits (less memory while stages run).
        limitsError: this.limits?.status()?.error ?? "",
        limitsWaiting: this.limits?.waiting() ?? "",
        limitsApplied: !!this.limits,
      },
    };
  }

  /**
   * What a stage split into shards learned so far (src/core/shard-stats.ts), for the stage editor:
   * its test files and, per place, its speed, setup and sending. Helpers are named; a helper that is
   * gone shows by its id.
   */
  shardLearned(repo: string, stageId: string) {
    const found = this.config.get().repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase());
    if (!found) throw new Error(`No repository ${repo}`);
    const helpers = new Map((this.helperStore?.list(this.helperPort?.version ?? "") ?? []).map((h) => [h.id, h]));
    const key = stageKey(found.repo, stageId);
    const learned = shardStats.summary(key);
    return {
      ...learned,
      places: learned.places.map((p) => {
        const id = p.place.startsWith("helper:") ? p.place.slice("helper:".length) : null;
        const helper = id === null ? undefined : helpers.get(id);
        // Its cores now, and the alpha planned with (its own, else here's, else 1).
        const cores = id === null ? containerCpus() : (helper?.info.cpus ?? null);
        return { ...p, where: id === null ? "here" : (helper?.name ?? id), helperId: id, cores, plannedAlpha: shardStats.alpha(key, p.place) };
      }),
    };
  }

  /** A one-time pairing code (15 minutes) for a new helper; `external`: it is outside the owner's network. */
  createHelperCode(input: unknown) {
    const { store, port } = this.requireHelpers();
    const external = isObject(input) && input.external === true;
    const code = store.createCode(external);
    // The helper key: the code with this ReviewBot's address and certificate, in one line to paste.
    const address = this.config.get().settings.helpers.address;
    return { ...code, key: address ? encodeHelperKey({ server: address, fingerprint: port.fingerprint, code: code.code }) : "" };
  }

  updateHelper(id: string, input: unknown) {
    const { store } = this.requireHelpers();
    if (!isObject(input)) throw new Error("Send {name?, paused?, external?, resources?}");
    return store.update(id, input, this.helperPort?.version ?? "");
  }

  removeHelper(id: string): { ok: true } {
    this.requireHelpers().store.remove(id);
    shardStats.forgetPlace(placeKey({ kind: "helper", id }));
    return { ok: true };
  }

  /** How the address check reaches an address (tests give their own). */
  peerCertificate: (host: string, port: number, timeoutMs?: number) => Promise<{ fingerprint: string }> = peerCertificate;

  /**
   * Whether this ReviewBot's helper port answers at `address` (https://host:port), as a helper would
   * reach it: a helper key with another computer's address, or a port not yet open to the network,
   * would leave the helper waiting for nothing. `ok`: this ReviewBot answered; `other`: something else
   * did; `none`: nothing answered.
   */
  async checkHelperAddress(input: unknown): Promise<{ result: "ok" | "other" | "none"; detail: string }> {
    const { port } = this.requireHelpers();
    if (!isObject(input) || typeof input.address !== "string") throw new Error("Send {address}");
    let url: URL;
    try {
      url = new URL(input.address);
    } catch {
      throw new Error("Not an address: https://<host>:<port>");
    }
    if (url.protocol !== "https:") throw new Error("Not an address: https://<host>:<port>");
    try {
      const peer = await this.peerCertificate(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 443), 4000);
      return sameFingerprint(peer.fingerprint, port.fingerprint) ? { result: "ok", detail: "" } : { result: "other", detail: "another certificate" };
    } catch (error) {
      return { result: "none", detail: (error as Error).message.slice(0, 200) };
    }
  }

  /** install-reviewbot.ps1 for a new helper, with its helper key and limits in it. */
  helperInstallFile(input: unknown): { filename: string; content: string } {
    const { port } = this.requireHelpers();
    if (!isObject(input)) throw new Error("Send {code, memoryGb, cpus}");
    const address = this.config.get().settings.helpers.address;
    if (!address) throw new Error("Set this ReviewBot's address for helpers first (Helpers → Add helper)");
    const key = encodeHelperKey({ server: address, fingerprint: port.fingerprint, code: String(input.code ?? "") });
    const content = reviewbotInstaller({
      key,
      image: port.image,
      version: port.version,
      memoryGb: Number(input.memoryGb ?? 8),
      cpus: Number(input.cpus ?? 4),
    });
    return { filename: "install-reviewbot.ps1", content };
  }

  updaterAction(action: string) {
    return this.updater.request(action as UpdaterAction);
  }

  /**
   * AI providers with whether a key is stored (never the key), whether their kind is installed,
   * and the installed kinds (the folders of src/ai/providers/). `memory`: for a provider whose batch
   * runs a process here, the memory a batch of its model is planned with and how many were measured.
   */
  listAiProviders() {
    const settings = this.config.get().settings;
    const memory = (p: { kind: string; model: string }) => {
      const module = providerModule(p.kind);
      return module?.tools ? reviewMemory.estimate(memoryKey(p.kind, p.model), module.batchMemoryMb ?? DEFAULT_TOOL_BATCH_MEMORY_MB) : null;
    };
    return {
      order: settings.aiProviderOrder,
      cooldowns: providerCooldowns.list(),
      providers: settings.aiProviders.map((p) => ({ ...p, installed: !!providerModule(p.kind), key: this.keys.info(p.id), memory: memory(p) })),
      kinds: providerKinds(),
    };
  }

  /**
   * The AI agents that can review here: one per installed provider kind (whatever folders this
   * edition's src/ai/providers/ holds), with the configured providers of each kind.
   */
  listAiKinds() {
    const providers = this.config.get().settings.aiProviders;
    return providerKinds().map((k) => ({ ...k, providers: providers.filter((p) => p.kind === k.kind).map((p) => p.id) }));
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

  /** Removes a provider that no stage uses and that is not in the review order, and its stored key. */
  deleteAiProvider(id: string) {
    const config = this.config.get();
    if (!config.settings.aiProviders.some((p) => p.id === id)) throw new Error(`No AI provider ${id}`);
    if (config.settings.aiProviderOrder.includes(id)) throw new Error(`${id} is in the review order; remove it from the order first`);
    const users = config.repos.flatMap((r) => r.stages.filter((s) => s.kind === "ai-review" && s.provider === id).map((s) => `${r.repo} ${s.id}`));
    if (users.length) throw new Error(`${id} is used by ${users.join(", ")}`);
    this.config.update((c) => {
      c.settings.aiProviders = c.settings.aiProviders.filter((p) => p.id !== id);
    });
    this.keys.prune(this.config.get().settings.aiProviders.map((p) => p.id));
    return this.listAiProviders();
  }

  /** Sets the review order: the providers review stages without their own try, first to last. */
  setAiProviderOrder(ids: unknown) {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new Error("order: a list of AI provider ids");
    this.config.update((c) => {
      c.settings.aiProviderOrder = [...ids];
    });
    return this.listAiProviders();
  }

  /** Moves a provider to the front of the review order (adding it if it was not in it). */
  setDefaultAiProvider(id: string) {
    const order = this.config.get().settings.aiProviderOrder;
    return this.setAiProviderOrder([id, ...order.filter((x) => x !== id)]);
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
      stages: r.stages.map((s) => `${s.id} (${s.kind}, group ${s.group}${s.enabled ? "" : ", disabled"})`),
      ...sharing(r),
    }));
  }

  getRepo(name: string): RepoConfig & ReturnType<typeof sharing> {
    const repo = this.requireRepo(name);
    return { ...repo, ...sharing(repo) };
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
      const sent = sentKeys(parsed, patch);
      const next = { ...c.repos[index], ...sent };
      // Stages or databases that went leave the groups that named them (sent groups are checked as they are).
      if (!("acknowledgedSharing" in sent)) next.acknowledgedSharing = pruneSharing(next);
      c.repos[index] = next;
    });
    return this.requireRepo(name);
  }

  /** The database servers (Settings → Databases) and which repositories use each. */
  listDatabaseServers() {
    const repos = this.config.get().repos;
    return (this.databases?.views() ?? []).map((server) => ({
      ...server,
      usedBy: repos.filter((r) => r.databases.some((d) => d.kind === server.kind)).map((r) => ({ repo: r.repo, databases: r.databases.filter((d) => d.kind === server.kind).map((d) => d.id) })),
    }));
  }

  /** Stops a server now; refused while a running check uses it. */
  stopDatabaseServer(kind: string) {
    if (!(DATABASE_KINDS as readonly string[]).includes(kind)) throw new Error(`unknown database type "${kind}"`);
    if (!this.databases) throw new Error("databases are not available in this ReviewBot");
    this.databases.stopNow(kind as DatabaseKind);
    return this.listDatabaseServers();
  }

  /** What the repository's files on its base branch (and its env here) say it needs; changes nothing. */
  async detectDatabases(name: string) {
    const repo = this.requireRepo(name);
    const found = await detectDatabases((file) => this.readFile(repo.repo, repo.baseBranch, file), repo.env, repo.databases);
    return { repo: repo.repo, branch: repo.baseBranch, found, current: repo.databases };
  }

  /** Replaces the repository's databases (validated as a whole with its stages). */
  setDatabases(name: string, input: unknown) {
    const databases = parse(z.array(databaseSchema).max(10), input);
    return this.updateRepo(name, { databases });
  }

  removeRepo(name: string): void {
    const current = this.requireRepo(name);
    this.config.update((c) => {
      c.repos = c.repos.filter((r) => r.repo !== current.repo);
    });
    const prefix = stageKey(current.repo, "");
    shardStats.forgetStages((key) => key.startsWith(prefix));
  }

  listStages(name: string) {
    const repo = this.requireRepo(name);
    return { stages: repo.stages, ...sharing(repo) };
  }

  getStage(name: string, id: string): Stage {
    const stage = this.requireRepo(name).stages.find((s) => s.id === id);
    if (!stage) throw new Error(`${name} has no stage ${id}`);
    return stage;
  }

  /** Adds a stage or replaces the one with the same id; `position` (0-based) moves it. */
  upsertStage(name: string, input: unknown, position?: number) {
    const input_ = parse(stageSchema, input);
    const current = this.requireRepo(name);
    this.config.update((c) => {
      const repo = c.repos.find((r) => r.repo === current.repo)!;
      const index = repo.stages.findIndex((s) => s.id === input_.id);
      // A replaced stage that names no group (nor an old mode) stays in its group.
      const keep = index >= 0 && input_.group === undefined && input_.mode === undefined ? { group: repo.stages[index].group } : {};
      if (index >= 0) repo.stages.splice(index, 1);
      const at = position === undefined ? (index >= 0 ? index : repo.stages.length) : Math.max(0, Math.min(position, repo.stages.length));
      // Without a group it gets one from parseConfig (groupStages): a new one right after the stage before it.
      repo.stages.splice(at, 0, { ...input_, ...keep } as Stage);
    });
    return this.listStages(name);
  }

  deleteStage(name: string, id: string) {
    const current = this.requireRepo(name);
    if (!current.stages.some((s) => s.id === id)) throw new Error(`${name} has no stage ${id}`);
    this.config.update((c) => {
      const repo = c.repos.find((r) => r.repo === current.repo)!;
      repo.stages = repo.stages.filter((s) => s.id !== id);
      repo.acknowledgedSharing = pruneSharing(repo);
    });
    shardStats.forgetStages((key) => key === stageKey(current.repo, id));
    return this.listStages(name);
  }

  replaceStages(name: string, input: unknown) {
    const stages = groupStages(parse(z.array(stageSchema), input));
    const problems = stageProblems(stages);
    if (problems.length) throw new Error(problems.join("; "));
    this.updateRepo(name, { stages });
    return this.listStages(name);
  }

  private requireRepo(name: string): RepoConfig {
    const repo = this.config.repo(name);
    if (!repo) throw new Error(`${name} is not configured`);
    return repo;
  }
}

/**
 * A repository's concurrency warnings (`risks`: the pairs nobody acknowledged) and its
 * acknowledgedSharing groups with the pairs each keeps quiet now (`acknowledged`).
 */
function sharing(repo: RepoConfig) {
  const report = sharingReport(repo.stages, repo.databases, repo.acknowledgedSharing);
  return { risks: report.risks.map((r) => r.text), acknowledged: report.acknowledged };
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
