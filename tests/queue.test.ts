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
    expect(queue.running).toMatchObject([{ number: 1, sha: "a" }]);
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

  it("the branch going back to the commit whose check a newer one superseded: that commit is checked again", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(1, "a"));
    // A push of b supersedes the check of a; then b is undone with a force-push back to a (the
    // caller read the pull request: a is its head now).
    expect(queue.enqueue(job(1, "b"))).toBe(true);
    expect(queue.enqueue(job(1, "a"), "webhook", true)).toBe(true);
    expect(queue.waiting.map((j) => j.sha)).toEqual(["a"]);
    expect(queue.isSuperseded({ repo: R, number: 1, sha: "a" })).toBe(false);
    await h.release();
    await h.release();
    await queue.idle();
    // b never runs; a runs again after its stopped check ended.
    expect(h.order).toEqual(["1@a", "1@a"]);
  });

  it("a repeated or late event for the commit being checked never replaces the newer commit waiting", async () => {
    const h = harness();
    const queue = new JobQueue(h.work);
    queue.enqueue(job(1, "a"));
    expect(queue.enqueue(job(1, "b"))).toBe(true);
    expect(queue.enqueue(job(1, "a"))).toBe(false);
    expect(queue.waiting.map((j) => j.sha)).toEqual(["b"]);
    await h.release();
    await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "1@b"]);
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
        expect(queue.runningFor(j)?.sha).toBe("a");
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

  it("runs up to the limit at the same time, and starts the next one as soon as one ends", async () => {
    const h = harness();
    const queue = new JobQueue(h.work, undefined, undefined, () => 2);
    for (let n = 1; n <= 4; n++) queue.enqueue(job(n, `s${n}`));
    expect(queue.running.map((j) => j.number)).toEqual([1, 2]);
    expect(queue.waiting.map((j) => j.number)).toEqual([3, 4]);
    await h.release();
    expect(queue.running.map((j) => j.number)).toEqual([2, 3]);
    for (let i = 0; i < 3; i++) await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@s1", "2@s2", "3@s3", "4@s4"]);
    expect(h.maxActive()).toBe(2);
  });

  it("never checks one pull request twice at once: a newer commit waits, the ones behind it start", async () => {
    const h = harness();
    const queue = new JobQueue(h.work, undefined, undefined, () => 5);
    queue.enqueue(job(1, "a"));
    expect(queue.enqueue(job(1, "a"))).toBe(false);
    expect(queue.enqueue(job(1, "a2"))).toBe(true);
    expect(queue.isSuperseded({ repo: R, number: 1, sha: "a" })).toBe(true);
    queue.enqueue(job(2, "b"));
    expect(queue.running.map((j) => `${j.number}@${j.sha}`)).toEqual(["1@a", "2@b"]);
    expect(queue.waiting.map((j) => j.sha)).toEqual(["a2"]);
    await h.release();
    expect(queue.running.map((j) => `${j.number}@${j.sha}`)).toEqual(["2@b", "1@a2"]);
    await h.release();
    await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "2@b", "1@a2"]);
  });

  it("a recheck queued by a running job starts only after that job ended", async () => {
    const order: string[] = [];
    let first = true;
    let overlap = false;
    const running = new Set<number>();
    const queue: JobQueue = new JobQueue(async (j) => {
      if (running.has(j.number)) overlap = true;
      running.add(j.number);
      order.push(`${j.number}:${j.reason}`);
      if (first) {
        first = false;
        expect(queue.requeue(j, "main moved")).toBe(true);
        await new Promise((r) => setTimeout(r, 10));
      }
      running.delete(j.number);
    }, undefined, undefined, () => 3);
    queue.enqueue(job(4, "a"));
    await new Promise((r) => setTimeout(r, 5));
    await queue.idle();
    expect(order).toEqual(["4:test", "4:main moved"]);
    expect(overlap).toBe(false);
  });

  it("reads the limit before every start: raising it starts more at once, lowering it lets the running finish", async () => {
    const h = harness();
    let limit = 1;
    const queue = new JobQueue(h.work, undefined, undefined, () => limit);
    for (let n = 1; n <= 4; n++) queue.enqueue(job(n, `s${n}`));
    expect(queue.running).toHaveLength(1);
    limit = 3;
    queue.pump();
    expect(queue.running.map((j) => j.number)).toEqual([1, 2, 3]);
    limit = 1;
    queue.pump();
    expect(queue.running).toHaveLength(3);
    await h.release();
    await h.release();
    expect(queue.running.map((j) => j.number)).toEqual([3]);
    await h.release();
    expect(queue.running.map((j) => j.number)).toEqual([4]);
    await h.release();
    await queue.idle();
  });

  it("paused: the running jobs finish, nothing new starts", async () => {
    const h = harness();
    const queue = new JobQueue(h.work, undefined, undefined, () => 2);
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(2, "b"));
    queue.enqueue(job(3, "c"));
    queue.setPaused(true);
    await h.release();
    await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "2@b"]);
    expect(queue.waiting.map((j) => j.number)).toEqual([3]);
  });

  it("gives each running job the lowest free slot, never one another running job has", async () => {
    const h = harness();
    let limit = 3;
    const queue = new JobQueue(h.work, undefined, undefined, () => limit);
    for (let n = 1; n <= 5; n++) queue.enqueue(job(n, `s${n}`));
    expect(queue.running.map((j) => [j.number, j.slot])).toEqual([[1, 0], [2, 1], [3, 2]]);
    expect(queue.waiting.every((j) => j.slot === undefined)).toBe(true);
    // #1 ends: #4 takes its slot 0, not a new one.
    await h.release();
    expect(queue.running.map((j) => [j.number, j.slot])).toEqual([[2, 1], [3, 2], [4, 0]]);
    // Lowered while three run: nothing starts until fewer run, and the slots stay unique.
    limit = 1;
    await h.release();
    await h.release();
    expect(queue.running.map((j) => [j.number, j.slot])).toEqual([[4, 0]]);
    await h.release();
    expect(queue.running.map((j) => [j.number, j.slot])).toEqual([[5, 0]]);
    await h.release();
    await queue.idle();
  });

  it("a recheck does not keep the slot of the run that asked for it", async () => {
    const slots: (number | undefined)[] = [];
    let first = true;
    const queue: JobQueue = new JobQueue(async (j) => {
      slots.push(j.slot);
      if (first) {
        first = false;
        queue.requeue(j, "main moved");
        expect(queue.waiting[0].slot).toBeUndefined();
      }
    }, undefined, undefined, () => 2);
    queue.enqueue(job(1, "a"));
    await new Promise((r) => setTimeout(r, 5));
    await queue.idle();
    expect(slots).toEqual([0, 0]);
  });

  it("moves a waiting pull request to a new place; the queue starts them in that order", async () => {
    const h = harness();
    let changes = 0;
    const queue = new JobQueue(h.work, () => undefined, () => void (changes += 1));
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(2, "b"));
    queue.enqueue(job(3, "c"));
    queue.enqueue(job(4, "d"));
    const before = changes;
    expect(queue.move(R, 4, 0)).toBe(0);
    expect(changes).toBe(before + 1);
    expect(queue.waiting.map((j) => j.number)).toEqual([4, 2, 3]);
    // Past the end: last; below zero: first.
    expect(queue.move(R, 4, 99)).toBe(2);
    expect(queue.move(R, 3, -5)).toBe(0);
    expect(queue.waiting.map((j) => j.number)).toEqual([3, 2, 4]);
    // The running one and an unknown one are not waiting: nothing moves.
    expect(queue.move(R, 1, 0)).toBeNull();
    expect(queue.move(R, 9, 0)).toBeNull();
    expect(queue.running.map((j) => j.number)).toEqual([1]);
    for (let i = 0; i < 4; i++) await h.release();
    await queue.idle();
    expect(h.order).toEqual(["1@a", "3@c", "2@b", "4@d"]);
  });

  it("a newer commit of a moved pull request keeps the place it was moved to", () => {
    const queue = new JobQueue(async () => new Promise<void>(() => undefined));
    queue.enqueue(job(1, "a"));
    queue.enqueue(job(2, "b"));
    queue.enqueue(job(3, "c"));
    queue.move(R, 3, 0);
    queue.enqueue(job(3, "c2"));
    queue.enqueue(job(5, "e"));
    expect(queue.waiting.map((j) => `${j.number}@${j.sha}`)).toEqual(["3@c2", "2@b", "5@e"]);
  });
});
