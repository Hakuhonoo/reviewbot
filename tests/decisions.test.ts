import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { gateChecks, isEligiblePullRequest, mergeDecision, needsRun, neverSeen, pullRequestFromEvent, verifySignature, type PullRequestSummary } from "../src/core/decisions.js";
import { redactSecrets } from "../src/env.js";
import { statusDescription } from "../src/util.js";

const REPO = "Acme/App";
const pr = (patch: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  repo: REPO,
  number: 15,
  state: "open",
  draft: false,
  headSha: "abc123",
  headRepo: REPO,
  baseRef: "main",
  labels: [],
  ...patch,
});

describe("which pull requests run", () => {
  it("only ready pull requests from the same repository into the base branch", () => {
    expect(isEligiblePullRequest(pr(), REPO, "main")).toBe(true);
    expect(isEligiblePullRequest(pr({ headRepo: "acme/app" }), REPO, "main")).toBe(true);
    expect(isEligiblePullRequest(pr({ draft: true }), REPO, "main")).toBe(false);
    expect(isEligiblePullRequest(pr({ headRepo: "someone/fork" }), REPO, "main")).toBe(false);
    expect(isEligiblePullRequest(pr({ headRepo: null }), REPO, "main")).toBe(false);
    expect(isEligiblePullRequest(pr({ baseRef: "release" }), REPO, "main")).toBe(false);
    expect(isEligiblePullRequest(pr({ state: "closed" }), REPO, "main")).toBe(false);
    expect(isEligiblePullRequest(pr({ repo: "acme/other" }), REPO, "main")).toBe(false);
  });

  it("reads new-head pull_request events with their repository and ignores the rest", () => {
    const payload = (action: string) => ({
      action,
      repository: { full_name: REPO },
      pull_request: { number: 7, state: "open", draft: false, title: "Fix", user: { login: "dev" }, head: { sha: "f00", repo: { full_name: REPO } }, base: { ref: "main" }, labels: [{ name: "x" }] },
    });
    expect(pullRequestFromEvent("pull_request", payload("synchronize"))).toMatchObject({ repo: REPO, number: 7, headSha: "f00", labels: ["x"], title: "Fix", author: "dev" });
    expect(pullRequestFromEvent("pull_request", payload("ready_for_review"))).not.toBeNull();
    expect(pullRequestFromEvent("pull_request", payload("labeled"))).toBeNull();
    expect(pullRequestFromEvent("push", payload("synchronize"))).toBeNull();
    expect(pullRequestFromEvent("pull_request", { action: "opened" })).toBeNull();
  });

  it("reads closed and converted_to_draft events as pull requests that are no longer eligible", () => {
    const payload = (action: string, state = "open", draft = false) => ({
      action,
      repository: { full_name: REPO },
      pull_request: { number: 7, state, draft, head: { sha: "f00", repo: { full_name: REPO } }, base: { ref: "main" }, labels: [] },
    });
    const closed = pullRequestFromEvent("pull_request", payload("closed", "closed"));
    expect(closed).toMatchObject({ number: 7, state: "closed" });
    expect(isEligiblePullRequest(closed!, REPO, "main")).toBe(false);
    // Whatever the payload's fields say, the action decides.
    expect(isEligiblePullRequest(pullRequestFromEvent("pull_request", payload("closed"))!, REPO, "main")).toBe(false);
    const draft = pullRequestFromEvent("pull_request", payload("converted_to_draft"));
    expect(draft).toMatchObject({ number: 7, draft: true });
    expect(isEligiblePullRequest(draft!, REPO, "main")).toBe(false);
  });

  it("a pull request moved onto another base branch is a new head to check; other edits are not", () => {
    const edited = (changes: Record<string, unknown> | undefined, base = "main") => ({
      action: "edited",
      ...(changes ? { changes } : {}),
      repository: { full_name: REPO },
      pull_request: { number: 4, state: "open", draft: false, head: { sha: "996b435", repo: { full_name: REPO } }, base: { ref: base }, labels: [] },
    });
    // Opened against a feature branch, then retargeted to main: its "opened" was rightly skipped, so this must count.
    const moved = pullRequestFromEvent("pull_request", edited({ base: { ref: { from: "ui/design-features" }, sha: { from: "fbd36ec" } } }));
    expect(moved).toMatchObject({ number: 4, headSha: "996b435", baseRef: "main" });
    expect(isEligiblePullRequest(moved!, REPO, "main")).toBe(true);
    // Moved away from main: read, but not eligible, so it is not checked.
    const away = pullRequestFromEvent("pull_request", edited({ base: { ref: { from: "main" } } }, "release"));
    expect(away && isEligiblePullRequest(away, REPO, "main")).toBe(false);
    // A title or body edit does not start a check.
    expect(pullRequestFromEvent("pull_request", edited({ title: { from: "Old" } }))).toBeNull();
    expect(pullRequestFromEvent("pull_request", edited({ body: { from: "" } }))).toBeNull();
    expect(pullRequestFromEvent("pull_request", edited(undefined))).toBeNull();
  });
});

describe("webhook signature", () => {
  it("accepts only GitHub's HMAC of the exact body", () => {
    const body = '{"action":"opened"}';
    const header = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    expect(verifySignature("s3cret", body, header)).toBe(true);
    expect(verifySignature("s3cret", Buffer.from(body), header)).toBe(true);
    expect(verifySignature("other", body, header)).toBe(false);
    expect(verifySignature("s3cret", `${body} `, header)).toBe(false);
    expect(verifySignature("s3cret", body, undefined)).toBe(false);
    expect(verifySignature("", body, header)).toBe(false);
  });
});

describe("merge decision", () => {
  const base = {
    stages: [
      { id: "checks", state: "success" },
      { id: "review", state: "success" },
      { id: "e2e", state: "success" },
    ],
    checkedSha: "abc123",
    current: pr(),
    checkedBaseSha: "main1",
    currentBaseSha: "main1",
    repo: REPO,
    baseBranch: "main",
    doNotMergeLabel: "do-not-merge",
  };

  it("merges the exact commit that passed every stage on the current base", () => {
    expect(mergeDecision(base)).toMatchObject({ merge: true });
  });

  it("never merges unless every stage succeeded, and never with no stages", () => {
    expect(mergeDecision({ ...base, stages: [{ id: "checks", state: "success" }, { id: "e2e", state: "skipped" }] })).toMatchObject({ merge: false, reason: "e2e did not pass" });
    expect(mergeDecision({ ...base, stages: [{ id: "review", state: "error" }] }).merge).toBe(false);
    expect(mergeDecision({ ...base, stages: [] })).toMatchObject({ merge: false, reason: "no stages are configured" });
  });

  it("checks again instead of merging when the base moved since the check", () => {
    expect(mergeDecision({ ...base, currentBaseSha: "main2" })).toMatchObject({ merge: false, recheck: true });
    // A failed pull request is not rechecked just because the base moved.
    expect(mergeDecision({ ...base, stages: [{ id: "checks", state: "failure" }], currentBaseSha: "main2" }).recheck).toBeUndefined();
  });

  it("does not merge a newer head, a draft or a labelled pull request", () => {
    expect(mergeDecision({ ...base, current: pr({ headSha: "def456" }) }).reason).toMatch(/new commits/);
    expect(mergeDecision({ ...base, current: pr({ labels: ["do-not-merge"] }) }).merge).toBe(false);
    expect(mergeDecision({ ...base, current: pr({ draft: true }) }).merge).toBe(false);
  });

  it("sees the do-not-merge label whatever its case and spaces (GitHub label names are case-insensitive)", () => {
    for (const label of ["Do-Not-Merge", "DO-NOT-MERGE", " do-not-merge "]) {
      expect(mergeDecision({ ...base, current: pr({ labels: [label] }) })).toMatchObject({ merge: false, reason: "labelled do-not-merge" });
      expect(gateChecks({ ...base, current: pr({ labels: [label] }) }).noLabel).toBe(false);
    }
    expect(mergeDecision({ ...base, doNotMergeLabel: "Hold ", current: pr({ labels: ["hold"] }) }).merge).toBe(false);
    // Another label, or no label configured, does not hold the merge.
    expect(mergeDecision({ ...base, current: pr({ labels: ["do-not-merge-yet"] }) }).merge).toBe(true);
    expect(mergeDecision({ ...base, doNotMergeLabel: "", current: pr({ labels: [""] }) }).merge).toBe(true);
  });

  it("the gate checklist names each failed condition and is all true only when the merge is allowed", () => {
    const cases = [
      base,
      { ...base, stages: [] },
      { ...base, stages: [{ id: "checks", state: "success" }, { id: "e2e", state: "skipped" }] },
      { ...base, currentBaseSha: "main2" },
      { ...base, current: pr({ headSha: "def456" }) },
      { ...base, current: pr({ labels: ["do-not-merge"] }) },
      { ...base, current: pr({ draft: true }) },
      { ...base, current: pr({ state: "closed" }) },
    ];
    for (const input of cases) {
      const all = Object.values(gateChecks(input)).every(Boolean);
      expect(all).toBe(mergeDecision(input).merge);
    }
    expect(gateChecks({ ...base, stages: [] }).stagesPassed).toBe(false);
    expect(gateChecks({ ...base, currentBaseSha: "main2" })).toMatchObject({ stagesPassed: true, baseUnchanged: false, headUnchanged: true });
    expect(gateChecks({ ...base, current: pr({ headSha: "def456" }) }).headUnchanged).toBe(false);
    expect(gateChecks({ ...base, current: pr({ labels: ["do-not-merge"] }) }).noLabel).toBe(false);
    expect(gateChecks({ ...base, current: pr({ draft: true }) }).open).toBe(false);
  });
});

describe("statuses", () => {
  it("a head needs a run until every stage has a final status", () => {
    const statuses = new Map([
      ["reviewbot/checks", "success"],
      ["reviewbot/e2e", "failure"],
    ]);
    expect(needsRun(statuses, ["checks", "e2e"])).toBe(false);
    expect(needsRun(statuses, ["checks", "e2e", "review"])).toBe(true);
    expect(needsRun(new Map([["reviewbot/checks", "error"]]), ["checks"])).toBe(true);
    expect(needsRun(new Map([["reviewbot/checks", "pending"]]), ["checks"])).toBe(true);
  });

  it("treats a head as never seen only when no stage has any status on it", () => {
    expect(neverSeen(new Map(), ["checks", "e2e"])).toBe(true);
    expect(neverSeen(new Map([["ci/other", "success"]]), ["checks"])).toBe(true);
    // Queued, running, interrupted or finished: ReviewBot knows the head.
    for (const state of ["pending", "error", "failure", "success"]) expect(neverSeen(new Map([["reviewbot/checks", state]]), ["checks", "e2e"])).toBe(false);
    // No stages: nothing would post a status, so nothing is ever missed.
    expect(neverSeen(new Map(), [])).toBe(false);
  });

  it("keeps descriptions within GitHub's limit on one line", () => {
    expect(statusDescription("x".repeat(200))).toHaveLength(140);
    expect(statusDescription("a\n b")).toBe("a b");
  });

  it("removes secrets from text that leaves the bot", () => {
    expect(redactSecrets("token ghp_1234567890 and ghp_1234567890", ["ghp_1234567890"])).toBe("token [redacted] and [redacted]");
  });
});
