import { describe, expect, it } from "vitest";
import { isJobDone, jobSucceeded, stagesToStart, type StageState } from "../src/core/scheduler.js";

const groups = (s: string) => s.split(" ").map(Number);
const states = (s: string) => s.split(" ") as StageState[];

describe("stage scheduling", () => {
  it("a typical flow: checks and review (group 1) start together, e2e (group 2) waits for both", () => {
    const g = groups("1 1 2");
    expect(stagesToStart(g, states("pending pending pending"))).toEqual([0, 1]);
    expect(stagesToStart(g, states("success running pending"))).toEqual([]);
    expect(stagesToStart(g, states("running success pending"))).toEqual([]);
    expect(stagesToStart(g, states("success success pending"))).toEqual([2]);
    expect(isJobDone(g, states("success success success"))).toBe(true);
    expect(jobSucceeded(states("success success success"))).toBe(true);
  });

  it("groups run one after another: a group starts only when every stage before it succeeded", () => {
    const g = groups("1 2 2 3 4");
    // Only the first group runs; the pair after it waits for it.
    expect(stagesToStart(g, states("pending pending pending pending pending"))).toEqual([0]);
    expect(stagesToStart(g, states("running pending pending pending pending"))).toEqual([]);
    // It succeeded: the pair starts together, and the next group waits for both.
    expect(stagesToStart(g, states("success pending pending pending pending"))).toEqual([1, 2]);
    expect(stagesToStart(g, states("success success running pending pending"))).toEqual([]);
    expect(stagesToStart(g, states("success success success pending pending"))).toEqual([3]);
    expect(stagesToStart(g, states("success success success running pending"))).toEqual([]);
    expect(stagesToStart(g, states("success success success success pending"))).toEqual([4]);
  });

  it("two parallel groups in a row stay apart (what sync and async could not say)", () => {
    const g = groups("1 1 2 2");
    expect(stagesToStart(g, states("pending pending pending pending"))).toEqual([0, 1]);
    expect(stagesToStart(g, states("success running pending pending"))).toEqual([]);
    expect(stagesToStart(g, states("success success pending pending"))).toEqual([2, 3]);
  });

  it("a stage that already runs is not started again, its group-mates still start", () => {
    expect(stagesToStart(groups("1 1 1"), states("running pending success"))).toEqual([1]);
  });

  it("a failure stops everything after it", () => {
    const g = groups("1 2 2");
    expect(stagesToStart(g, states("failure pending pending"))).toEqual([]);
    expect(isJobDone(g, states("failure pending pending"))).toBe(true);
  });

  it("one stage per group: strictly one after another", () => {
    const g = groups("1 2 3");
    expect(stagesToStart(g, states("pending pending pending"))).toEqual([0]);
    expect(stagesToStart(g, states("success pending pending"))).toEqual([1]);
    expect(stagesToStart(g, states("success success pending"))).toEqual([2]);
  });

  it("after the first failure nothing new starts", () => {
    const g = groups("1 1 2 3");
    expect(stagesToStart(g, states("failure running pending pending"))).toEqual([]);
    expect(isJobDone(g, states("failure running pending pending"))).toBe(false);
    expect(isJobDone(g, states("failure success pending pending"))).toBe(true);
    expect(isJobDone(g, states("error cancelled pending pending"))).toBe(true);
    expect(jobSucceeded(states("failure success skipped skipped"))).toBe(false);
  });

  it("no stages never counts as success", () => {
    expect(jobSucceeded([])).toBe(false);
    expect(stagesToStart([], [])).toEqual([]);
  });
});
