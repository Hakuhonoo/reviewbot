export type ReviewComment = { path: string; line: number; body: string };
export type ReviewVerdict = {
  /** `not_reviewed`: the review could not see or finish the change. That is no judgment of the code. */
  verdict: "approve" | "request_changes" | "not_reviewed";
  blockingIssues: number;
  summary: string;
  comments: ReviewComment[];
};

/** JSON schema of a batch verdict: given to the providers (an API model gets it in the prompt). */
export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes", "not_reviewed"] },
    blocking_issues: { type: "integer", minimum: 0 },
    summary: { type: "string" },
    comments: {
      type: "array",
      items: {
        type: "object",
        properties: { path: { type: "string" }, line: { type: "integer", minimum: 1 }, body: { type: "string" } },
        required: ["path", "line", "body"],
      },
    },
  },
  required: ["verdict", "blocking_issues", "summary", "comments"],
} as const;

/**
 * Reads a provider's structured answer. A failed or malformed run is `not_reviewed`: it
 * never merges, and ReviewBot retries it instead of posting it as findings.
 */
export function parseReviewVerdict(raw: unknown): ReviewVerdict {
  const failed = (summary: string): ReviewVerdict => ({ verdict: "not_reviewed", blockingIssues: 0, summary, comments: [] });
  if (!raw || typeof raw !== "object") return failed("The review produced no result.");
  const result = raw as { structured_output?: unknown; is_error?: boolean };
  if (result.is_error) return failed("The review run failed.");
  const out = result.structured_output as Record<string, unknown> | undefined;
  if (!out || typeof out !== "object") return failed("The review returned no structured verdict.");
  const verdict = out.verdict === "approve" || out.verdict === "request_changes" || out.verdict === "not_reviewed" ? out.verdict : null;
  const blocking = typeof out.blocking_issues === "number" && Number.isInteger(out.blocking_issues) && out.blocking_issues >= 0 ? out.blocking_issues : null;
  if (!verdict || blocking === null) return failed("The review verdict was malformed.");
  const comments = Array.isArray(out.comments)
    ? out.comments
        .filter(
          (c): c is ReviewComment =>
            !!c && typeof c === "object" && typeof (c as ReviewComment).path === "string" && Number.isInteger((c as ReviewComment).line) && typeof (c as ReviewComment).body === "string"
        )
        .map((c) => ({ path: c.path, line: c.line, body: c.body }))
    : [];
  return { verdict, blockingIssues: blocking, summary: typeof out.summary === "string" ? out.summary : "", comments };
}

/** A verdict with every secret value removed from its text (a prompt injection could ask for them). */
export function redactVerdict(review: ReviewVerdict, redact: (text: string) => string): ReviewVerdict {
  return {
    ...review,
    summary: redact(review.summary),
    comments: review.comments.map((c) => ({ ...c, path: redact(c.path), body: redact(c.body) })),
  };
}
