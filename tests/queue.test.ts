import { describe, expect, it } from "vitest";
import { JobQueue, type Job } from "../src/core/queue.js";

const R = "acme/app";
const job = (number: number, sha: string, repo = R) => ({ repo, number, sha, reason: "test" });

/** A work function that records overlap and lets the test finish each job. */
function harness() {
  const order: string[] = [];
  let active = 0;
  let maxActive = 0;
  const gates: (() => void)[] = [];
  const work = async (j: Job) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(`${j.repo === R ? "" : `${j.repo}`}${j.number}@${j.sha}`);
    await new Promise<void>((resolve) => gates.push(resolve));
    active -= 1;
  };
  const release = async () => {
    for (let i = 0; i < 50 && !gates.length; i++) await new Promise((r) => setTimeout(r, 1));
    gates.shift()?.();
    await new Promise((r) => setTimeout(r, 1));
  };
  return { order, work, release, maxActive: () => maxActive };
}

describe("job queue", () => {
  it("checks waiting pull requests one after another, never at the same time", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(2, "b"));
    queue.enqueue(job(3, "c"));
    expect(queue.running).toMatchObject({ number: 1, sha: "a" });
    expect(queue.waiting.map((j) => j.number)).toEqual([2, 3]);
    for (let i = 0; i < 3; i++) await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "2@b", "3@c"]);
    expect(h.maxActive()).toBe(1);
  });

  it("serves several repositories from the one queue; the same number in two repositories is two jobs", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(1, "x", "other/repo"));
    queue.enqueue(job(1, "a2"));
    for (let i = 0; i < 3; i++) await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "other/repo1@x", "1@a2"]);
    expect(h.maxActive()).toBe(1);
  });

  it("a newer commit replaces the queued one and keeps its place", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(2, "b1"));
    queue.enqueue(job(3, "c"));
    queue.enqueue(job(2, "b2"));
    for (let i = 0; i < 3; i++) await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "2@b2", "3@c"]);
  });

  it("never queues the commit being checked again, but a newer commit supersedes it", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(1, "a"));
    expect(queue.enqueue(job(1, "a"))).toBe(false);
    expect(queue.isSuperseded({ repo: R, number: 1, sha: "a" })).toBe(false);
    expect(queue.enqueue(job(1, "a2"))).toBe(true);
    expect(queue.isSuperseded({ repo: R, number: 1, sha: "a" })).toBe(true);
    await h.release();
    await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "1@a2"]);
  });

  it("a recheck never overwrites a newer commit that is already waiting", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(9, "x"));
    queue.enqueue(job(1, "new"));
    expect(queue.requeue(job(1, "old"), "base moved")).toBe(false);
    expect(queue.waiting.map((j) => j.sha)).toEqual(["new"]);
    expect(queue.requeue(job(2, "b"), "base moved")).toBe(true);
    for (let i = 0; i < 3; i++) await h.release();
    await queue.idle();
    expect(h.order).toEqual(["9@x", "1@new", "2@b"]);
  });

  it("the job being checked can queue itself again (base moved) while it is still finishing", async () => {
    // As in the bot: the run asks for a recheck at its end, while it is still the current job.
    const order: string[] = [];
    let first = true;
    const queue: JobQueue = new JobQueue(async (j) => {
      order.push(`${j.number}@${j.sha}:${j.reason}`);
      if (first) {
        first = false;
        expect(queue.running?.sha).toBe("a");
        expect(queue.requeue(j, "main moved")).toBe(true);
      }
    });
    queue.enqueue(job(4, "a"));
    await new Promise((r) => setTimeout(r, 5));
    await queue.idle();
    expect(order).toEqual(["4@a:test", "4@a:main moved"]);
  });

  it("a failing job does not stop the queue", async () => {
    const seen: string[] = [];
    const queue = new JobQueue(async (j) => {
      seen.push(j.sha);
      if (j.sha === "bad") throw new Error("boom");
    });
    queue.enqueue(job(1, "bad"));
    queue.enqueue(job(2, "good"));
    await queue.idle();
    expect(seen).toEqual(["bad", "good"]);
  });

  it("paused: nothing starts until resumed; removed jobs never run", async () => {
    const seen: number[] = [];
    const queue = new JobQueue(async (j) => {
      seen.push(j.number);
    });
    queue.setPaused(true);
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(2, "b"));
    await queue.idle();
    expect(seen).toEqual([]);
    expect(queue.remove(R, 1)).toBe(true);
    expect(queue.remove(R, 1)).toBe(false);
    queue.setPaused(false);
    await new Promise((r) => setTimeout(r, 5));
    await queue.idle();
    expect(seen).toEqual([2]);
  });
});
