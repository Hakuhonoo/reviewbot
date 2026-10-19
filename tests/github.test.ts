import { describe, expect, it } from "vitest";
import { commentsInBody, GITHUB_BODY_LIMIT } from "../src/core/github.js";

describe("report comments moved into the body", () => {
  const comment = (i: number) => ({ path: `src/f${i}.ts`, line: i + 1, body: "x".repeat(500) });

  it("lists every comment when they fit", () => {
    const text = commentsInBody(1000, [comment(0), comment(1)]);
    expect(text).toContain("src/f0.ts:1");
    expect(text).toContain("src/f1.ts:2");
    expect(text).not.toContain("more: see the run details");
  });

  it("stops before GitHub's limit and says how many are left", () => {
    const used = 60_000;
    const text = commentsInBody(used, Array.from({ length: 50 }, (_, i) => comment(i)));
    expect(used + text.length).toBeLessThanOrEqual(GITHUB_BODY_LIMIT);
    expect(text).toMatch(/… \d+ more: see the run details\./);
  });

  it("adds nothing when there is no room at all, or no comments", () => {
    expect(commentsInBody(GITHUB_BODY_LIMIT, [comment(0)])).toBe("");
    expect(commentsInBody(0, [])).toBe("");
  });
});
