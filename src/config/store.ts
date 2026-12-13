import { EventEmitter } from "node:events";
import { readJson, writeFileAtomic } from "../util.js";
import { parseConfig, type Config, type RepoConfig } from "./schema.js";

/**
 * The configuration file in the data volume. Every change is validated as a whole before it is
 * written; listeners (forwarders, UI) hear about it through the "change" event.
 */
/**
 * A configuration saved before parallel runs existed keeps checking one pull request at a time: its
 * repository env was written for that (one database name, fixed ports), and the self-updater
 * upgrades without anyone looking. New configurations get the default (5). Returns the raw config
 * with `maxParallelRuns: 1`, or null when it already has the field.
 */
export function withSerialRuns(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return null;
  const config = raw as { settings?: unknown };
  const settings = config.settings && typeof config.settings === "object" ? (config.settings as Record<string, unknown>) : {};
  if ("maxParallelRuns" in settings) return null;
  return { ...config, settings: { ...settings, maxParallelRuns: 1 } };
}

export class ConfigStore extends EventEmitter {
  private config: Config;

  constructor(private readonly file: string) {
    super();
    // The bot plus one listener per open admin tab.
    this.setMaxListeners(100);
    const raw = readJson<unknown>(file);
    const old = raw ? withSerialRuns(raw) : null;
    this.config = parseConfig(old ?? raw ?? {});
    if (!raw || old) this.save(this.config);
  }

  get(): Config {
    return structuredClone(this.config);
  }

  repo(name: string): RepoConfig | undefined {
    const repo = this.config.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase());
    return repo ? structuredClone(repo) : undefined;
  }

  /** Applies a change to a copy, validates the result and saves it; throws without saving on error. */
  update(change: (draft: Config) => void): Config {
    const draft = structuredClone(this.config);
    change(draft);
    // Valid and on the disk before it takes effect: a failed write changes nothing.
    const next = parseConfig(draft);
    this.save(next);
    this.config = next;
    this.emit("change", this.get());
    return this.get();
  }

  /** Replaces the whole configuration (validated). */
  replace(raw: unknown): Config {
    const next = parseConfig(raw);
    this.save(next);
    this.config = next;
    this.emit("change", this.get());
    return this.get();
  }

  private save(config: Config) {
    writeFileAtomic(this.file, `${JSON.stringify(config, null, 2)}\n`);
  }
}
