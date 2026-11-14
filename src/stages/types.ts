import type { RepoConfig, Settings, Stage } from "../config/schema.js";
import type { ReviewProgress, StepRun } from "../core/runs.js";
import type { Env } from "../env.js";
import type { BatchResult } from "./review/plan.js";
import type { ReviewVerdict } from "./review/verdict.js";

/**
 * An AI review stage run in two parts (incremental retries, src/core/retry.ts): first only the
 * batches with one of `files` (hashes of paths), then the rest, reusing the `earlier` results.
 */
export type ReviewFocus = { files?: ReadonlySet<string>; earlier?: readonly BatchResult[] };

/** What a stage runner gets: the job, its workspace and ways to report. */
export type StageContext = {
  env: Env;
  repo: RepoConfig;
  settings: Settings;
  stage: Stage;
  /** `slot`: this run's parallel slot (see Job), unique among the runs at the same time. */
  job: { repo: string; number: number; sha: string; baseSha: string; mergeSha: string; slot: number };
  /** The job's shared test-merge worktree. */
  tree: string;
  /** A separate checkout of the same test merge for `workspace: own` stages. */
  createWorkspace: (name: string) => Promise<string>;
  signal: AbortSignal;
  /** Appends to the stage log (file and live tail). */
  log: (text: string) => void;
  /** Short progress text: the pending commit status and the UI. */
  progress: (description: string) => Promise<void>;
  /** Structured progress for the UI: the steps of a command stage, the coverage of a review. */
  detail: (detail: { steps?: StepRun[]; review?: ReviewProgress }) => void;
  /** The stored API key of an AI provider (never given to stage commands). */
  aiKey: (providerId: string) => string | undefined;
  /** Removes secret values from text that leaves the bot (reviews, statuses). */
  redact: (text: string) => string;
  /** Command stages: the addresses of the databases this stage gets (the run's, or its own). */
  databaseEnv?: Record<string, string>;
  /**
   * Command stages: `REVIEWBOT_PROCESS` in the environment of every command (src/core/processes.ts),
   * by which the bot stops what the stage left running.
   */
  processTag?: string;
  /** Review stages only: which batches this part of the run reviews. */
  focus?: ReviewFocus;
};

export type StageOutcome = {
  /** `error`: the stage could not judge the change (infrastructure); a restart runs it again. */
  state: "success" | "failure" | "error";
  description: string;
  /** An AI review stage's verdict, for the run report (already redacted). */
  review?: ReviewVerdict;
  /** An AI review stage's batch results (every batch reviewed so far in this run). */
  batches?: BatchResult[];
};
