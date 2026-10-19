import type { PullRequestSummary } from "./decisions.js";
import { runOk } from "./run.js";
import { statusDescription } from "../util.js";
import type { ReviewComment } from "../stages/review/verdict.js";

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

async function api<T>(path: string, args: string[] = []): Promise<T> {
  return JSON.parse(await runOk("gh", ["api", path, ...args])) as T;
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

/** GitHub refuses a review body over 65,536 characters; a little is kept free. */
export const GITHUB_BODY_LIMIT = 65_000;

/**
 * The comments as a list for the body (when GitHub rejected an inline line), only as many as fit
 * next to a body of `used` characters, so the second request is not refused for its size too.
 */
export function commentsInBody(used: number, comments: readonly ReviewComment[]): string {
  if (!comments.length) return "";
  const room = GITHUB_BODY_LIMIT - used;
  let out = "\n\n**Comments**";
  for (const [i, c] of comments.entries()) {
    const line = `\n- \`${c.path}:${c.line}\` ${c.body}`;
    const rest = `\n- … ${comments.length - i} more: see the run details.`;
    if (out.length + line.length + rest.length > room) return out.length + rest.length <= room ? out + rest : "";
    out += line;
  }
  return out;
}

/**
 * Posts the run report as one pull request review: the body, and inline comments on the lines the
 * reviews named. When GitHub rejects a line (not part of the diff), the comments move into the body.
 */
export async function postReport(repo: string, number: number, sha: string, body: string, comments: ReviewComment[]): Promise<void> {
  const payload = (inline: ReviewComment[], extra = "") =>
    JSON.stringify({
      commit_id: sha,
      event: "COMMENT",
      body: body + extra,
      comments: inline.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body })),
    });
  try {
    await runOk("gh", ["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], { input: payload(comments) });
  } catch {
    await runOk("gh", ["api", "-X", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], {
      input: payload([], commentsInBody(body.length, comments)),
    });
  }
}

/** Current commit of a branch. */
export async function getBranchSha(repo: string, branch: string): Promise<string> {
  return (await api<{ object: { sha: string } }>(`repos/${repo}/git/ref/heads/${encodeURIComponent(branch).replace(/%2F/g, "/")}`)).object.sha;
}

/** Merges exactly `sha`; GitHub refuses if anything was pushed after it. */
export async function mergePullRequest(repo: string, number: number, sha: string, method: "merge" | "squash" | "rebase"): Promise<void> {
  await runOk("gh", ["pr", "merge", String(number), "--repo", repo, `--${method}`, "--match-head-commit", sha]);
}
