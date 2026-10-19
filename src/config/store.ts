import { EventEmitter } from "node:events";
import { readJson, writeFileAtomic } from "../util.js";
import { parseConfig, type Config, type RepoConfig } from "./schema.js";

/**
 * The configuration file in the data volume. Every change is validated as a whole before it is
 * written; listeners (forwarders, UI) hear about it through the "change" event.
 */
export class ConfigStore extends EventEmitter {
  private config: Config;

  constructor(private readonly file: string) {
    super();
    // The bot plus one listener per open admin tab.
    this.setMaxListeners(100);
    const raw = readJson<unknown>(file);
    this.config = parseConfig(raw ?? {});
    if (!raw) this.save();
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
    this.config = parseConfig(draft);
    this.save();
    this.emit("change", this.get());
    return this.get();
  }

  /** Replaces the whole configuration (validated). */
  replace(raw: unknown): Config {
    this.config = parseConfig(raw);
    this.save();
    this.emit("change", this.get());
    return this.get();
  }

  private save() {
    writeFileAtomic(this.file, `${JSON.stringify(this.config, null, 2)}\n`);
  }
}
