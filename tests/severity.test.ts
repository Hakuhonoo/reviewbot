import { describe, expect, it } from "vitest";
import { settingsSchema } from "../src/config/schema.js";
import { buildReport } from "../src/core/report.js";
import type { RunRecord } from "../src/core/runs.js";
import { withLockfileFindings } from "../src/stages/review/plan.js";
import { REVIEW_SCHEMA, gradeVerdict, parseReviewVerdict } from "../src/stages/review/verdict.js";

/** Review findings are rated notice, low, medium, high or critical; ReviewBot, not the model, decides from them what blocks. */

const answer = (structured_output: unknown) => parseReviewVerdict({ structured_output });
const finding = (severity: unknown) => ({ path: "a.ts", line: 1, severity, body: "x" });

describe("severities of review findings", () => {
  it("reads each finding's severity by name; a missing or unknown one is critical, so it still blocks", () => {
    const review = answer({ verdict: "request_changes", summary: "", comments: [finding("low"), finding(" High "), finding(undefined), finding(3), finding("severe")] });
    expect(review.comments.map((c) => c.severity)).toEqual(["low", "high", "critical", "critical", "critical"]);
    // A count from the model is not taken: ReviewBot counts what blocks.
    expect(answer({ verdict: "approve", blocking_issues: 9, summary: "", comments: [] }).blockingIssues).toBe(0);
  });

  it("a finding in a slightly wrong shape is never dropped: a critical one with a string line still blocks", () => {
    const review = answer({
      verdict: "request_changes",
      summary: "",
      comments: [{ path: "a.ts", line: "42", severity: "critical", body: "SQL injection" }, { path: "b.ts", line: 3, severity: "notice", body: "typo" }],
    });
    expect(review.comments).toEqual([
      { path: "a.ts", line: 42, severity: "critical", body: "SQL injection" },
      { path: "b.ts", line: 3, severity: "notice", body: "typo" },
    ]);
    expect(gradeVerdict(review, "medium")).toMatchObject({ verdict: "request_changes", blockingIssues: 1 });
    // A line that is no number at all is line 1; a comment without a path or a text, or not an object, is critical.
    const odd = answer({ verdict: "approve", summary: "", comments: [{ path: "c.ts", line: null, severity: "low", body: "x" }, { line: 2, severity: "notice", body: "no path" }, { path: "d.ts", severity: "notice" }, "a bare string"] });
    expect(odd.comments.map((c) => [c.path, c.line, c.severity])).toEqual([
      ["c.ts", 1, "low"],
      ["(unknown)", 2, "critical"],
      ["d.ts", 1, "critical"],
      ["(unknown)", 1, "critical"],
    ]);
    expect(gradeVerdict(odd, "medium")).toMatchObject({ verdict: "request_changes", blockingIssues: 3 });
  });

  it("the providers are given the names, most serious first", () => {
    expect(REVIEW_SCHEMA.properties.comments.items.properties.severity).toEqual({ type: "string", enum: ["critical", "high", "medium", "low", "notice"] });
  });

  it("findings at or above the minimum block; the ones below do not, but every finding is kept", () => {
    const graded = gradeVerdict(answer({ verdict: "request_changes", summary: "s", comments: [finding("notice"), finding("medium"), finding("critical"), finding("low")] }), "medium");
    expect(graded).toMatchObject({ verdict: "request_changes", blockingIssues: 2, summary: "s" });
    expect(graded.comments.map((c) => c.severity)).toEqual(["notice", "medium", "critical", "low"]);
    expect(gradeVerdict(graded, "medium")).toEqual(graded);
  });

  it("the minimum severity changes only what blocks, never which findings are kept", () => {
    const review = answer({ verdict: "request_changes", summary: "", comments: [finding("notice"), finding("low"), finding("high")] });
    for (const min of ["notice", "low", "medium", "high", "critical"] as const) expect(gradeVerdict(review, min).comments).toEqual(review.comments);
    expect(["notice", "low", "medium", "high", "critical"].map((min) => gradeVerdict(review, min as "notice").blockingIssues)).toEqual([3, 2, 1, 1, 0]);
  });

  it("the severities decide, not the model's verdict", () => {
    // An approval with a serious finding blocks.
    expect(gradeVerdict(answer({ verdict: "approve", summary: "", comments: [finding("high")] }), "medium")).toMatchObject({ verdict: "request_changes", blockingIssues: 1 });
    // Requested changes that are all below the minimum do not.
    expect(gradeVerdict(answer({ verdict: "request_changes", summary: "", comments: [finding("notice"), finding("low")] }), "medium")).toMatchObject({ verdict: "approve", blockingIssues: 0, comments: [{ severity: "notice" }, { severity: "low" }] });
    // Requested changes that name no finding at all block as one (fails closed).
    expect(gradeVerdict(answer({ verdict: "request_changes", summary: "", comments: [] }), "medium")).toMatchObject({ verdict: "request_changes", blockingIssues: 1 });
  });

  it("a review that did not read everything stays not_reviewed", () => {
    const review = answer({ verdict: "not_reviewed", summary: "", comments: [finding("critical")] });
    expect(gradeVerdict(review, "notice")).toEqual(review);
  });

  it("a lockfile with a foreign registry is a critical finding", () => {
    const review = withLockfileFindings({ verdict: "approve", blockingIssues: 0, summary: "", comments: [] }, ["x resolves to https://evil.example/x.tgz"]);
    expect(review.comments).toMatchObject([{ path: "package-lock.json", severity: "critical" }]);
    expect(gradeVerdict(review, "critical").blockingIssues).toBe(1);
  });
});

describe("the minimum severity setting", () => {
  it("is a name, medium by default", () => {
    expect(settingsSchema.parse({}).minSeverity).toBe("medium");
    expect(settingsSchema.parse({ minSeverity: "high" }).minSeverity).toBe("high");
    expect(() => settingsSchema.parse({ minSeverity: "major" })).toThrow();
  });

  it("a configuration from before the names keeps its level: 1 notice … 5 critical", () => {
    expect([1, 2, 3, 4, 5].map((n) => settingsSchema.parse({ minSeverity: n }).minSeverity)).toEqual(["notice", "low", "medium", "high", "critical"]);
    expect(() => settingsSchema.parse({ minSeverity: 6 })).toThrow();
  });
});

describe("findings on GitHub", () => {
  const run = { id: "r", repo: "acme/app", number: 1, sha: "a".repeat(40), status: "failed", stages: [{ id: "review", name: "Review", kind: "ai-review", mode: "async", state: "failure", description: "" }] } as unknown as RunRecord;

  it("a list of place, severity and what is wrong, the most serious first", () => {
    const review = {
      verdict: "request_changes" as const,
      blockingIssues: 3,
      summary: "",
      comments: [
        { path: "a.ts", line: 1, severity: "medium" as const, body: "Off by one" },
        { path: "a.ts", line: 2, severity: "critical" as const, body: "No permission check" },
        { path: "a.ts", line: 3, severity: "high" as const, body: "Wrong total" },
      ],
    };
    const { body } = buildReport(run, { review: { review } }, { baseBranch: "main" });
    expect(body).toContain("- `a.ts:2` **🔴 Critical:** No permission check\n- `a.ts:3` **🟠 High:** Wrong total\n- `a.ts:1` **🟡 Medium:** Off by one");
  });

  it("a failed review lists its non-blocking findings too, and says how many there are", () => {
    const review = {
      verdict: "request_changes" as const,
      blockingIssues: 1,
      summary: "",
      comments: [
        { path: "a.ts", line: 1, severity: "notice" as const, body: "Naming" },
        { path: "a.ts", line: 2, severity: "high" as const, body: "Wrong total" },
      ],
    };
    const { body } = buildReport(run, { review: { review } }, { baseBranch: "main" });
    expect(body).toContain("#### ❌ Review: changes requested · 1 finding (+1 non-blocking)\n\n- `a.ts:2` **🟠 High:** Wrong total\n- `a.ts:1` **⚪ Notice:** Naming");
  });

  it("a finding of several paragraphs stays one list item", () => {
    const review = { verdict: "request_changes" as const, blockingIssues: 1, summary: "", comments: [{ path: "a.ts", line: 7, severity: "medium" as const, body: "First part.\n\nSecond part." }] };
    const { body } = buildReport(run, { review: { review } }, { baseBranch: "main" });
    expect(body).toContain("- `a.ts:7` **🟡 Medium:** First part.\n\n  Second part.");
  });

  it("a list too long for GitHub ends with how many more there are", () => {
    const comments = Array.from({ length: 200 }, (_, i) => ({ path: `f${i}.ts`, line: 1, severity: "medium" as const, body: "x".repeat(500) }));
    const { body } = buildReport(run, { review: { review: { verdict: "request_changes" as const, blockingIssues: 200, summary: "", comments } } }, { baseBranch: "main" });
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain("`f0.ts:1`");
    expect(body).toMatch(/- … \d+ more: see the run details\./);
  });
});
