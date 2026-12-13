/** How serious a finding is, from the least to the most serious. See SEVERITY_SCALE. */
export const SEVERITIES = ["notice", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];
export type ReviewComment = { path: string; line: number; severity: Severity; body: string };
export type ReviewVerdict = {
  /** `not_reviewed`: the review could not see or finish the change. That is no judgment of the code. */
  verdict: "approve" | "request_changes" | "not_reviewed";
  /** Findings at or above the minimum severity (see gradeVerdict): ReviewBot counts them, not the model. `comments` keeps every finding, blocking or not. */
  blockingIssues: number;
  summary: string;
  comments: ReviewComment[];
};

/** Where a severity stands on the scale: 0 (notice) to 4 (critical). */
export const severityRank = (severity: Severity): number => SEVERITIES.indexOf(severity);

/** The default of `settings.minSeverity`: medium, high and critical findings block; every finding is posted. */
export const DEFAULT_MIN_SEVERITY: Severity = "medium";

/** The scale given to every provider, so all of them rate findings the same way. */
export const SEVERITY_SCALE = `Rate every finding with one of these severities:
critical: a security gap, a missing permission check, data loss or corruption, a broken migration, a crash on a main path;
high: a bug that gives wrong results or breaks a feature;
medium: a bug in an edge case, an unhandled error that leaves the user stuck or the data inconsistent, a race;
low: an inefficiency, confusing code, a gap that is unlikely to matter;
notice: style, naming, wording, an optional suggestion.
Do not write "blocking" or "non-blocking" in a comment: its severity says it.`;

/** JSON schema of a batch verdict: given to the providers (an API model gets it in the prompt). */
export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes", "not_reviewed"] },
    summary: { type: "string" },
    comments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          line: { type: "integer", minimum: 1 },
          severity: { type: "string", enum: ["critical", "high", "medium", "low", "notice"] },
          body: { type: "string" },
        },
        required: ["path", "line", "severity", "body"],
      },
    },
  },
  required: ["verdict", "summary", "comments"],
} as const;

/** A severity as the model gave it; anything else is critical, so a finding that cannot be rated still blocks. */
function readSeverity(value: unknown): Severity {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (SEVERITIES as readonly string[]).includes(name) ? (name as Severity) : "critical";
}

/**
 * Reads a provider's structured answer. A failed or malformed run is `not_reviewed`: it
 * never merges, and ReviewBot retries it instead of posting it as findings. What blocks is decided
 * later from the severities (gradeVerdict), not from a count the model gives.
 */
export function parseReviewVerdict(raw: unknown): ReviewVerdict {
  const failed = (summary: string): ReviewVerdict => ({ verdict: "not_reviewed", blockingIssues: 0, summary, comments: [] });
  if (!raw || typeof raw !== "object") return failed("The review produced no result.");
  const result = raw as { structured_output?: unknown; is_error?: boolean };
  if (result.is_error) return failed("The review run failed.");
  const out = result.structured_output as Record<string, unknown> | undefined;
  if (!out || typeof out !== "object") return failed("The review returned no structured verdict.");
  const verdict = out.verdict === "approve" || out.verdict === "request_changes" || out.verdict === "not_reviewed" ? out.verdict : null;
  if (!verdict) return failed("The review verdict was malformed.");
  const comments = Array.isArray(out.comments)
    ? out.comments
        .filter(
          (c): c is Record<string, unknown> =>
            !!c && typeof c === "object" && typeof (c as ReviewComment).path === "string" && Number.isInteger((c as ReviewComment).line) && typeof (c as ReviewComment).body === "string"
        )
        .map((c) => ({ path: c.path as string, line: c.line as number, severity: readSeverity(c.severity), body: c.body as string }))
    : [];
  return { verdict, blockingIssues: 0, summary: typeof out.summary === "string" ? out.summary : "", comments };
}

/**
 * What of a batch verdict blocks, by `settings.minSeverity`: the findings at or above it block; the
 * ones below do not, but every finding is kept and posted with its severity, so none is lost. The
 * verdict follows from them, whatever the model said: a serious finding blocks an "approve", and
 * findings below the minimum alone do not block. A requested change that names no finding at all
 * blocks as one (it fails closed). Idempotent.
 */
export function gradeVerdict(review: ReviewVerdict, minSeverity: Severity): ReviewVerdict {
  if (review.verdict === "not_reviewed") return review;
  const blocking = review.comments.filter((c) => severityRank(c.severity) >= severityRank(minSeverity));
  const unnamed = review.verdict === "request_changes" && !review.comments.length ? 1 : 0;
  const blockingIssues = blocking.length + unnamed;
  return { ...review, verdict: blockingIssues ? "request_changes" : "approve", blockingIssues };
}

/** A verdict with every secret value removed from its text (a prompt injection could ask for them). */
export function redactVerdict(review: ReviewVerdict, redact: (text: string) => string): ReviewVerdict {
  return {
    ...review,
    summary: redact(review.summary),
    comments: review.comments.map((c) => ({ ...c, path: redact(c.path), body: redact(c.body) })),
  };
}
