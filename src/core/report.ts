import { severityRank, type ReviewComment, type ReviewVerdict, type Severity } from "../stages/review/verdict.js";
import { shortSha, stripAnsi } from "../util.js";
import type { RunRecord, StageRun } from "./runs.js";

/**
 * The one report ReviewBot posts on a pull request after a run. It names only what failed, with just
 * enough to fix it: the failing step and the error lines of its log, and an AI review's findings as
 * one list (place, severity, what is wrong), the most serious first. Every finding is listed, also
 * the ones below the minimum severity and those of a review that passed: the minimum severity
 * decides only what blocks the merge. How the review was split into batches is not the reader's
 * business and is not mentioned; neither is what passed without findings. The report
 * ends with the incremental-retry marker (src/core/retry.ts). Pure, so it is unit-tested; the
 * executor posts it.
 */

export type StageReportInput = {
  /** The error lines of the stage's log, for a stage that failed (see failureExcerpt). */
  logTail?: string;
  /** What an AI review stage concluded. */
  review?: ReviewVerdict;
};

export type RunReport = { body: string };

export const MAX_BODY = 60_000;
/** Per section, so one long log or list cannot push out all the others. */
const EXCERPT_CHARS = 3_000;
const FINDINGS_CHARS = 45_000;
const EXCERPT_LINES = 20;
const FALLBACK_LINES = 12;

const ICON: Record<string, string> = { failure: "❌", error: "⚠️" };

const HEADLINE: Partial<Record<RunRecord["status"], string>> = {
  merged: "Merged",
  passed: "Every stage passed, not merged",
  failed: "Not merged: a stage failed",
  error: "Not merged: a stage could not finish",
};

/**
 * Text from a stage (a log, a model's summary or finding) can never open an HTML comment, so the
 * only incremental-retry marker in a report is ReviewBot's own.
 */
const inert = (text: string) => text.replace(/<!--/g, `<!-${String.fromCharCode(0x200b)}-`);

/** Text in a heading: one line. */
const line = (text: string) => inert(text).replace(/\r?\n/g, " ").trim();

/** A code block whose fence no backtick run in the text can close. */
function fenced(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** A log line that tells what went wrong (compilers, test runners, npm, shells). */
const ERROR_LINE = /\b(errors?|fail(ed|ure|s)?|exception|panic|fatal|assert(ion)?|expected|traceback|not ok|cannot|unable)\b|✗|✘|×|\bTS\d{4}\b|ERR!/i;
/** ReviewBot's own lines around a step (its header, its end): the report says that already. */
const OWN_LINE = /^(━━ .* ━━|✗ .* (failed with exit code \d+|timed out after \d+ min).*|✓ .*)$/;

/**
 * The lines of a failed step's log that locate the problem: the error lines, each with the line after
 * it, at most EXCERPT_LINES; without any, the last lines. Only the step's own part of the log is
 * read when its header is found (`━━ <step> ━━` and its command, as the command stage writes them).
 */
export function failureExcerpt(log: string, step?: { name: string; run: string }): string {
  let lines = stripAnsi(log).replace(/\r(?!\n)/g, "\n").split(/\r?\n/);
  if (step) {
    const header = lines.lastIndexOf(`━━ ${step.name} ━━`);
    if (header >= 0) lines = lines.slice(header + 1 + `$ ${step.run}`.split("\n").length);
  }
  lines = lines.map((l) => l.trimEnd()).filter((l) => l.trim() && !OWN_LINE.test(l.trim()));
  // From the end: test runners, compilers and npm end with the list of what failed, while earlier
  // lines that merely mention an error are often noise (stderr of tests that passed).
  const picked = new Set<number>();
  for (let i = lines.length - 1; i >= 0 && picked.size < EXCERPT_LINES; i--) {
    if (!ERROR_LINE.test(lines[i])) continue;
    if (i + 1 < lines.length && picked.size < EXCERPT_LINES - 1) picked.add(i + 1);
    picked.add(i);
  }
  const chosen = picked.size ? [...picked].sort((a, b) => a - b).map((i) => lines[i]) : lines.slice(-FALLBACK_LINES);
  // The same line again and again (a retry loop) says nothing new.
  const out = chosen.filter((l, i) => l !== chosen[i - 1]).join("\n");
  return out.length > EXCERPT_CHARS ? `${out.slice(0, EXCERPT_CHARS - 1)}…` : out;
}

/** What stands before each finding on GitHub: its severity, easy to tell apart at a glance. */
export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "**🔴 Critical:**",
  high: "**🟠 High:**",
  medium: "**🟡 Medium:**",
  low: "**🔵 Low:**",
  notice: "**⚪ Notice:**",
};

const failed = (s: StageRun) => s.state === "failure" || s.state === "error";

/** One finding as a list item: `path:line`, its severity, what is wrong (later lines indented, so they stay in the item). */
function findingItem(c: ReviewComment): string {
  const place = `\`${inert(c.path).replace(/`/g, "'")}:${c.line}\``;
  const body = inert(c.body).trim().split(/\r?\n/).map((l, i) => (i && l.trim() ? `  ${l}` : l.trimEnd())).join("\n");
  return `- ${place} ${SEVERITY_LABEL[c.severity]} ${body}`;
}

/** The findings, the most serious first, as many as fit in FINDINGS_CHARS. */
function findingsList(comments: readonly ReviewComment[]): string {
  const sorted = [...comments].sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  const items: string[] = [];
  let size = 0;
  for (const [i, c] of sorted.entries()) {
    const item = findingItem(c);
    const rest = `- … ${sorted.length - i} more: see the run details.`;
    if (size + item.length + 1 + rest.length > FINDINGS_CHARS) {
      items.push(rest);
      break;
    }
    items.push(item);
    size += item.length + 1;
  }
  return items.join("\n");
}

export function buildReport(run: RunRecord, details: Record<string, StageReportInput>, links: { runUrl?: string; baseBranch: string; marker?: string }): RunReport {
  const head: string[] = [`### ReviewBot: ${HEADLINE[run.status] ?? run.status}`];
  const commit = `Commit \`${shortSha(run.sha)}\`${run.baseSha ? ` on \`${links.baseBranch}\` \`${shortSha(run.baseSha)}\`` : ""}`;
  const sections: string[] = [];
  // Every finding of a review is listed with its severity; only the ones at or above the minimum
  // severity block (see gradeVerdict). A review that passed lists the findings it still made.
  const reviewed = (s: StageRun) => s.state === "success" && !!details[s.id]?.review?.comments.length && details[s.id]?.review?.verdict === "approve";
  for (const s of run.stages.filter((s) => failed(s) || reviewed(s))) {
    const d = details[s.id] ?? {};
    const icon = ICON[s.state];
    if (s.state === "success" && d.review) {
      const n = d.review.comments.length;
      sections.push(`#### ✅ ${line(s.name)}: approved · ${n} non-blocking finding${n === 1 ? "" : "s"}\n\n${findingsList(d.review.comments)}`);
      continue;
    }
    if (d.review) {
      const r = d.review;
      // Findings of a review that did not read every line are not findings: they are not posted.
      if (r.verdict === "not_reviewed") {
        sections.push(`#### ${icon} ${line(s.name)}: not fully reviewed\n\nNot every changed line was read, so no findings are listed: a person decides, or the next run reviews it again.`);
        continue;
      }
      const more = r.comments.length - r.blockingIssues;
      const what = `changes requested · ${r.blockingIssues} finding${r.blockingIssues === 1 ? "" : "s"}${more > 0 ? ` (+${more} non-blocking)` : ""}`;
      const list = r.comments.length ? findingsList(r.comments) : "The review asked for changes without naming a line: see the run details.";
      sections.push(`#### ${icon} ${line(s.name)}: ${what}\n\n${list}`);
    } else {
      // A command stage's description names its failing step ("Lint failed (exit 1)").
      const title = `#### ${icon} ${line(s.name)}: ${line(s.description)}`;
      sections.push(d.logTail ? `${title}\n\n${fenced(inert(d.logTail))}` : title);
    }
  }
  // A run that failed without a stage to show (it could not start, a ReviewBot error) says why.
  if (!sections.length && run.outcome && run.status !== "merged") head.push(line(run.outcome));
  head.push(links.runUrl ? `${commit} · [run details](${links.runUrl})` : commit);
  const notRun = run.stages.filter((s) => s.state === "skipped" || s.state === "cancelled" || s.state === "pending");
  const tail = [notRun.length && sections.length ? `Not checked yet: ${notRun.map((s) => line(s.name)).join(", ")}.` : "", links.marker ?? ""].filter(Boolean);

  // Too long for GitHub: drop whole sections from the end, so no code block is left open.
  const notice = "… (more failures did not fit; the full logs are in the run details)";
  const size = () => [...head, ...sections, ...tail].join("\n\n").length;
  let cut = false;
  while (sections.length && size() > MAX_BODY - notice.length) {
    sections.pop();
    cut = true;
  }
  if (cut) sections.push(notice);
  return { body: [...head, ...sections, ...tail].join("\n\n") };
}
