import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Pure decisions: which events and pull requests ReviewBot handles and when a pull request may
 * merge. No I/O, so it is unit-tested.
 */

export const STATUS_PREFIX = "reviewbot/";
export const statusContext = (stageId: string) => `${STATUS_PREFIX}${stageId}`;

/** Pull request actions that mean "there is a new head to check". */
const HANDLED_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);
/**
 * Pull request actions after which there is nothing to check: read too, so the pull request leaves
 * the queue and its running check stops (the summary is not eligible).
 */
const WITHDRAWN_ACTIONS = new Set(["closed", "converted_to_draft"]);

/**
 * `edited` counts only when the base branch changed: a pull request opened against another branch
 * and then moved onto the configured base has a head nobody checked yet. Title or body edits do not.
 */
const isBaseChange = (event: PullRequestEvent) => event.action === "edited" && !!event.changes?.base;

export type PullRequestSummary = {
  repo: string;
  number: number;
  state: string;
  draft: boolean;
  headSha: string;
  headRepo: string | null;
  baseRef: string;
  labels: string[];
  title?: string;
  author?: string;
  /** Known only when read from the pull request itself (not in a list): whether it was merged. */
  merged?: boolean;
};

/**
 * Only pull requests from a branch of the same repository into its base branch: ReviewBot runs
 * their code, so forks are never run.
 */
export function isEligiblePullRequest(pr: PullRequestSummary, repo: string, baseBranch: string): boolean {
  return (
    pr.state === "open" &&
    !pr.draft &&
    (pr.headRepo ?? "").toLowerCase() === repo.toLowerCase() &&
    pr.repo.toLowerCase() === repo.toLowerCase() &&
    pr.baseRef === baseBranch
  );
}

type PullRequestEvent = {
  action?: string;
  /** On `edited`: what changed (`base` when the pull request was moved to another base branch). */
  changes?: { base?: unknown; title?: unknown; body?: unknown };
  repository?: { full_name?: string };
  pull_request?: {
    number?: number;
    state?: string;
    draft?: boolean;
    title?: string;
    user?: { login?: string };
    head?: { sha?: string; repo?: { full_name?: string } | null };
    base?: { ref?: string; repo?: { full_name?: string } };
    labels?: { name?: string }[];
  };
};

/** Reads a `pull_request` webhook payload; null when it is not one ReviewBot acts on. */
export function pullRequestFromEvent(eventName: string | undefined, payload: unknown): PullRequestSummary | null {
  if (eventName !== "pull_request" || !payload || typeof payload !== "object") return null;
  const event = payload as PullRequestEvent;
  if (!event.action || !(HANDLED_ACTIONS.has(event.action) || WITHDRAWN_ACTIONS.has(event.action) || isBaseChange(event))) return null;
  const pr = event.pull_request;
  const repo = event.repository?.full_name ?? pr?.base?.repo?.full_name;
  if (!pr?.number || !pr.head?.sha || !repo) return null;
  return {
    repo,
    number: pr.number,
    state: event.action === "closed" ? "closed" : (pr.state ?? "open"),
    draft: event.action === "converted_to_draft" || !!pr.draft,
    headSha: pr.head.sha,
    headRepo: pr.head.repo?.full_name ?? null,
    baseRef: pr.base?.ref ?? "",
    labels: (pr.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
    title: pr.title,
    author: pr.user?.login,
  };
}

/** GitHub's `X-Hub-Signature-256` header: HMAC-SHA256 of the raw body with the webhook secret. */
export function verifySignature(secret: string, body: string | Buffer, header: string | undefined): boolean {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export type MergeInput = {
  /** Every enabled stage, by id, with its final state. */
  stages: { id: string; state: string }[];
  /** The head the stages ran on, and the pull request right now. */
  checkedSha: string;
  current: PullRequestSummary;
  /** The base commit the test merge was built on, and the base branch right now. */
  checkedBaseSha: string;
  currentBaseSha: string;
  repo: string;
  baseBranch: string;
  doNotMergeLabel: string;
};

/** GitHub label names are case-insensitive: "Do-Not-Merge" on the pull request is the configured "do-not-merge". */
export function hasLabel(labels: readonly string[], label: string): boolean {
  const wanted = label.trim().toLowerCase();
  return !!wanted && labels.some((l) => l.trim().toLowerCase() === wanted);
}

export type MergeOutcome = { merge: boolean; reason: string; recheck?: boolean };

/**
 * Merge only the exact commit that passed every stage, merged onto the base that is still the base.
 * When the base moved (another pull request merged first), the result is stale: check again.
 */
export function mergeDecision(input: MergeInput): MergeOutcome {
  if (!input.stages.length) return { merge: false, reason: "no stages are configured" };
  const failed = input.stages.filter((s) => s.state !== "success");
  if (failed.length) return { merge: false, reason: `${failed.map((s) => s.id).join(", ")} did not pass` };
  if (!isEligiblePullRequest(input.current, input.repo, input.baseBranch)) return { merge: false, reason: "pull request is no longer open and ready" };
  if (input.current.headSha !== input.checkedSha) return { merge: false, reason: "new commits were pushed after the check" };
  if (hasLabel(input.current.labels, input.doNotMergeLabel)) return { merge: false, reason: `labelled ${input.doNotMergeLabel}` };
  if (input.currentBaseSha !== input.checkedBaseSha) return { merge: false, reason: `${input.baseBranch} moved since the check`, recheck: true };
  return { merge: true, reason: "every stage passed on the current base" };
}

/**
 * Each condition of the merge gate on its own, for the UI and the run record. It decides nothing:
 * `mergeDecision` does, and merges only when every one of these holds.
 */
export function gateChecks(input: MergeInput) {
  return {
    stagesPassed: input.stages.length > 0 && input.stages.every((s) => s.state === "success"),
    open: isEligiblePullRequest(input.current, input.repo, input.baseBranch),
    headUnchanged: input.current.headSha === input.checkedSha,
    noLabel: !hasLabel(input.current.labels, input.doNotMergeLabel),
    baseUnchanged: input.currentBaseSha === input.checkedBaseSha,
  };
}

/**
 * Whether a head still needs a run: some stage has no final (success/failure) status. `error` and
 * `pending` mean the run was interrupted or never finished.
 */
export function needsRun(statuses: ReadonlyMap<string, string>, stageIds: readonly string[]): boolean {
  return stageIds.some((id) => !["success", "failure"].includes(statuses.get(statusContext(id)) ?? ""));
}

/**
 * Whether no stage has any status on a head. Queuing a head posts "Queued" and every run starts with
 * "pending", so unless its event is still on its way or that post failed, nothing queued it. A head
 * with an `error` is not one: it is retried at start, not by every scan.
 */
export function neverSeen(statuses: ReadonlyMap<string, string>, stageIds: readonly string[]): boolean {
  return stageIds.length > 0 && stageIds.every((id) => !statuses.has(statusContext(id)));
}
