import type { PullRequestSummary } from "./decisions.js";
import { parseMarker } from "./retry.js";
import { run, runOk } from "./run.js";
import { statusDescription } from "../util.js";

/** GitHub calls through the `gh` CLI, authenticated by GH_TOKEN in the bot's own environment. */

type ApiPull = {
  number: number;
  state: string;
  draft: boolean;
  title: string;
  user: { login: string } | null;
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
  labels: { name: string }[];
};

function toSummary(repo: string, pr: ApiPull): PullRequestSummary {
  return {
    repo,
    number: pr.number,
    state: pr.state,
    draft: pr.draft,
    headSha: pr.head.sha,
    headRepo: pr.head.repo?.full_name ?? null,
    baseRef: pr.base.ref,
    labels: pr.labels.map((l) => l.name),
    title: pr.title,
    author: pr.user?.login,
  };
}

/** All of the answer is kept: cut to the last 200 KB (as run does), long JSON (a PR's reports) would not parse. */
async function api<T>(path: string, args: string[] = []): Promise<T> {
  return JSON.parse(await runOk("gh", ["api", path, ...args], { keepAll: true })) as T;
}

export async function listOpenPullRequests(repo: string): Promise<PullRequestSummary[]> {
  const pulls = await api<ApiPull[]>(`repos/${repo}/pulls?state=open&per_page=100`);
  return pulls.map((p) => toSummary(repo, p));
}

export async function getPullRequest(repo: string, number: number): Promise<PullRequestSummary> {
  return toSummary(repo, await api<ApiPull>(`repos/${repo}/pulls/${number}`));
}

export type CommitState = "pending" | "success" | "failure" | "error";

export async function setStatus(repo: string, sha: string, context: string, state: CommitState, description: string, targetUrl?: string): Promise<void> {
  await runOk("gh", [
    "api",
    "-X",
    "POST",
    `repos/${repo}/statuses/${sha}`,
    "-f",
    `state=${state}`,
    "-f",
    `context=${context}`,
    "-f",
    `description=${statusDescription(description)}`,
    ...(targetUrl ? ["-f", `target_url=${targetUrl}`] : []),
  ]);
}

/** Latest state per context for a commit (GitHub lists statuses newest first). */
export async function getStatuses(repo: string, sha: string): Promise<Map<string, CommitState>> {
  const statuses = await api<{ context: string; state: CommitState }[]>(`repos/${repo}/commits/${sha}/statuses?per_page=100`);
  const latest = new Map<string, CommitState>();
  for (const s of statuses) if (!latest.has(s.context)) latest.set(s.context, s.state);
  return latest;
}

/**
 * Posts the run report as one pull request review. The findings are a list in its body, not inline
 * comments: the report is what a person or an agent fixes from, read top to bottom.
 */
export async function postReport(repo: string, number: number, sha: string, body: string): Promise<void> {
  await runOk("gh", ["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], {
    input: JSON.stringify({ commit_id: sha, event: "COMMENT", body }),
  });
}

let ownLogin: Promise<string> | null = null;

/** The account of GH_TOKEN: the author of ReviewBot's reports. */
function login(): Promise<string> {
  ownLogin ??= api<{ login: string }>("user").then((u) => u.login);
  ownLogin.catch(() => (ownLogin = null));
  return ownLogin;
}

/**
 * The body of ReviewBot's last report on a pull request: the last review of the GH_TOKEN account
 * that ends with an incremental-retry marker, or null. Reviews of other people and bots, and other
 * reviews of the same account (a person or another AI posting with it), are passed over.
 */
export async function lastReport(repo: string, number: number): Promise<string | null> {
  const me = await login();
  const pages = await api<PullReview[][]>(`repos/${repo}/pulls/${number}/reviews?per_page=100`, ["--paginate", "--slurp"]);
  return lastOwnReport(pages.flat(), me);
}

type PullReview = { user: { login: string } | null; body: string | null };

/** Of the reviews (oldest first, as GitHub lists them), the body of the last one by `me` with a marker. */
export function lastOwnReport(reviews: readonly PullReview[], me: string): string | null {
  const own = reviews.filter((r) => r.user?.login === me && parseMarker(r.body) !== null);
  return own.length ? (own[own.length - 1].body ?? null) : null;
}

/** Current commit of a branch. */
export async function getBranchSha(repo: string, branch: string): Promise<string> {
  return (await api<{ object: { sha: string } }>(`repos/${repo}/git/ref/heads/${encodeURIComponent(branch).replace(/%2F/g, "/")}`)).object.sha;
}

/** Merges exactly `sha`; GitHub refuses if anything was pushed after it. */
export async function mergePullRequest(repo: string, number: number, sha: string, method: "merge" | "squash" | "rebase"): Promise<void> {
  await runOk("gh", ["pr", "merge", String(number), "--repo", repo, `--${method}`, "--match-head-commit", sha]);
}

/** A file of the repository on `ref`, as text; null when it does not exist (or is not a file). */
export async function readRepoFile(repo: string, ref: string, file: string): Promise<string | null> {
  const result = await run("gh", ["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`]);
  if (result.code === 0) return result.stdout;
  if (/HTTP 404|Not Found|is a directory/i.test(result.stderr + result.stdout)) return null;
  throw new Error(`could not read ${file}: ${(result.stderr || result.stdout).trim().slice(-300)}`);
}
