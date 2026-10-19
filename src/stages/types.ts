import type { RepoConfig, Settings, Stage } from "../config/schema.js";
import type { ReviewProgress, StepRun } from "../core/runs.js";
import type { Env } from "../env.js";
import type { ReviewVerdict } from "./review/verdict.js";

/** What a stage runner gets: the job, its workspace and ways to report. */
export type StageContext = {
  env: Env;
  repo: RepoConfig;
  settings: Settings;
  stage: Stage;
  job: { repo: string; number: number; sha: string; baseSha: string; mergeSha: string };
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
};

export type StageOutcome = {
  /** `error`: the stage could not judge the change (infrastructure); a restart runs it again. */
  state: "success" | "failure" | "error";
  description: string;
  /** An AI review stage's verdict, for the run report (already redacted). */
  review?: ReviewVerdict;
};
