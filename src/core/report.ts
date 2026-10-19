import type { ReviewComment, ReviewVerdict } from "../stages/review/verdict.js";
import { shortSha } from "../util.js";
import type { RunRecord, StageRun } from "./runs.js";

/**
 * The one report ReviewBot posts on a pull request after a run: every stage that ran, why a stage
 * failed (its failing step and the end of its log), each AI review's summary, and the review
 * findings as inline comments. Pure, so it is unit-tested; the executor posts it.
 */

export type StageReportInput = {
  /** The end of the stage's log, for a stage that failed. */
  logTail?: string;
  /** What an AI review stage concluded. */
  review?: ReviewVerdict;
};

export type RunReport = { body: string; comments: ReviewComment[] };

export const MAX_BODY = 60_000;
/** Per section, so one long log or summary cannot push out all the others. */
const LOG_CHARS = 8_000;
const SECTION_CHARS = 20_000;
const LOG_LINES = 40;

const ICON: Record<string, string> = { success: "✅", failure: "❌", error: "⚠️", cancelled: "⏹️", skipped: "⏭️", pending: "⏸️", running: "⏳" };
const STATE_TEXT: Record<string, string> = { success: "passed", failure: "failed", error: "error", cancelled: "cancelled", skipped: "not run", pending: "not run", running: "running" };

const HEADLINE: Partial<Record<RunRecord["status"], string>> = {
  merged: "Merged",
  passed: "Every stage passed, not merged",
  failed: "Not merged: a stage failed",
  error: "Not merged: a stage could not finish",
};

function duration(stage: StageRun): string {
  if (!stage.startedAt || !stage.finishedAt) return "";
  const s = Math.max(0, Math.round((stage.finishedAt - stage.startedAt) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** Text in a table cell: one line, no column breaks. */
const cell = (text: string) => text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();

/** A code block whose fence no backtick run in the text can close. */
function fenced(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** The last lines of a log, without terminal colour codes. */
export function logTail(text: string, lines = LOG_LINES): string {
  const clean = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n");
  return clean.split("\n").filter((l, i, all) => l.trim() || i < all.length - 1).slice(-lines).join("\n").trimEnd();
}

export function buildReport(run: RunRecord, details: Record<string, StageReportInput>, links: { runUrl?: string; baseBranch: string }): RunReport {
  const parts: string[] = [];
  parts.push(`### ReviewBot: ${HEADLINE[run.status] ?? run.status}`);
  if (run.outcome) parts.push(cell(run.outcome));
  const commit = `Commit \`${shortSha(run.sha)}\`${run.baseSha ? ` on \`${links.baseBranch}\` \`${shortSha(run.baseSha)}\`` : ""}`;
  parts.push(links.runUrl ? `${commit} · [run details](${links.runUrl})` : commit);

  parts.push(
    ["| Stage | Result | Time |", "|---|---|---|", ...run.stages.map((s) => `| ${cell(s.name)} | ${ICON[s.state] ?? ""} ${cell(s.description || STATE_TEXT[s.state] || s.state)} | ${duration(s)} |`)].join("\n")
  );

  const comments: ReviewComment[] = [];
  for (const s of run.stages) {
    const d = details[s.id] ?? {};
    if (d.review) {
      const r = d.review;
      const verdict = r.verdict === "approve" ? "approve" : r.verdict === "request_changes" ? "changes requested" : "not fully reviewed";
      const blocking = r.verdict === "not_reviewed" ? "" : ` · ${r.blockingIssues} blocking`;
      const summary = r.summary.trim().slice(0, SECTION_CHARS);
      parts.push(`#### ${s.name}: ${verdict}${blocking}\n\n${summary || "No summary."}`);
      // Findings of a review that did not read every line are not findings: they are not posted.
      if (r.verdict !== "not_reviewed") comments.push(...r.comments);
    } else if ((s.state === "failure" || s.state === "error") && d.logTail) {
      const step = s.steps?.find((x) => x.state === "failure" || x.state === "error");
      parts.push(`#### ${ICON[s.state]} ${s.name}${step ? `: ${step.name}` : ""}\n\n${fenced(d.logTail.slice(-LOG_CHARS))}`);
    }
  }

  // Too long for GitHub: drop whole sections from the end, so no code block is left open.
  const notice = "… (more sections did not fit; the full logs are in the run details)";
  let cut = false;
  while (parts.length > 4 && parts.join("\n\n").length > MAX_BODY - notice.length) {
    parts.pop();
    cut = true;
  }
  if (cut) parts.push(notice);
  return { body: parts.join("\n\n"), comments };
}
