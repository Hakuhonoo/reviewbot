import { describe, expect, it } from "vitest";
import { isJobDone, jobSucceeded, stagesToStart, type StageMode, type StageState } from "../src/core/scheduler.js";

const modes = (s: string) => s.split(" ") as StageMode[];
const states = (s: string) => s.split(" ") as StageState[];

describe("stage scheduling", () => {
  it("a typical flow: checks and review (async) start together, e2e (sync) waits for both", () => {
    const m = modes("async async sync");
    expect(stagesToStart(m, states("pending pending pending"))).toEqual([0, 1]);
    expect(stagesToStart(m, states("success running pending"))).toEqual([]);
    expect(stagesToStart(m, states("running success pending"))).toEqual([]);
    expect(stagesToStart(m, states("success success pending"))).toEqual([2]);
    expect(isJobDone(m, states("success success success"))).toBe(true);
    expect(jobSucceeded(states("success success success"))).toBe(true);
  });

  it("a sync stage is a step of its own: the stages after it wait until it succeeded", () => {
    const m = modes("sync async async sync async");
    // Only the first stage runs; the async pair after it waits for it.
    expect(stagesToStart(m, states("pending pending pending pending pending"))).toEqual([0]);
    expect(stagesToStart(m, states("running pending pending pending pending"))).toEqual([]);
    // It succeeded: the async pair starts together, and the next sync stage waits for both.
    expect(stagesToStart(m, states("success pending pending pending pending"))).toEqual([1, 2]);
    expect(stagesToStart(m, states("success success running pending pending"))).toEqual([]);
    expect(stagesToStart(m, states("success success success pending pending"))).toEqual([3]);
    expect(stagesToStart(m, states("success success success running pending"))).toEqual([]);
    expect(stagesToStart(m, states("success success success success pending"))).toEqual([4]);
  });

  it("an async stage before a sync stage runs first; the sync stage waits for it", () => {
    expect(stagesToStart(modes("async sync"), states("pending pending"))).toEqual([0]);
    expect(stagesToStart(modes("async sync"), states("running pending"))).toEqual([]);
    expect(stagesToStart(modes("async sync"), states("success pending"))).toEqual([1]);
    expect(stagesToStart(modes("sync async"), states("pending pending"))).toEqual([0]);
    expect(stagesToStart(modes("sync async"), states("success pending"))).toEqual([1]);
  });

  it("a failed sync stage stops everything after it", () => {
    const m = modes("sync async async");
    expect(stagesToStart(m, states("failure pending pending"))).toEqual([]);
    expect(isJobDone(m, states("failure pending pending"))).toBe(true);
  });

  it("all sync: strictly one after another", () => {
    const m = modes("sync sync sync");
    expect(stagesToStart(m, states("pending pending pending"))).toEqual([0]);
    expect(stagesToStart(m, states("success pending pending"))).toEqual([1]);
    expect(stagesToStart(m, states("success success pending"))).toEqual([2]);
  });

  it("after the first failure nothing new starts", () => {
    const m = modes("async async sync async");
    expect(stagesToStart(m, states("failure running pending pending"))).toEqual([]);
    expect(isJobDone(m, states("failure running pending pending"))).toBe(false);
    expect(isJobDone(m, states("failure success pending pending"))).toBe(true);
    expect(isJobDone(m, states("error cancelled pending pending"))).toBe(true);
    expect(jobSucceeded(states("failure success skipped skipped"))).toBe(false);
  });

  it("no stages never counts as success", () => {
    expect(jobSucceeded([])).toBe(false);
  });
});
