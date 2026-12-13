import { describe, expect, it } from "vitest";
import { ReviewSlots } from "../src/core/review-slots.js";

/** The batch slots and the review memory budget shared by the batches of every run (src/core/review-slots.ts). */

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Asks for a slot and records when it was given. */
function ask(slots: ReviewSlots, started: string[], run: string, name: string, memoryMb: number, budgetMb: number, signal?: AbortSignal, maxBatches = 100) {
  return slots.acquire(run, { memoryMb, budgetMb, maxBatches }, signal).then((release) => {
    started.push(name);
    return release;
  });
}

describe("the review memory budget", () => {
  it("starts as many batches as fit, and the next one when one finishes", async () => {
    const slots = new ReviewSlots(() => null);
    const started: string[] = [];
    const a = ask(slots, started, "r1", "a", 500, 1000);
    const b = ask(slots, started, "r1", "b", 500, 1000);
    void ask(slots, started, "r1", "c", 500, 1000);
    await tick();
    expect(started).toEqual(["a", "b"]);
    expect(slots.usage()).toEqual({ batches: 2, usedMb: 1000, runs: 1, waiting: 1 });
    (await a)();
    await tick();
    expect(started).toEqual(["a", "b", "c"]);
    // Releasing twice gives back nothing more.
    (await a)();
    (await b)();
    expect(slots.usage().usedMb).toBe(500);
  });

  it("tryAcquire takes the place at once when it fits and nothing waits before it, else takes nothing", async () => {
    const slots = new ReviewSlots(() => null);
    const first = slots.tryAcquire("r1", { memoryMb: 600, budgetMb: 1000, maxBatches: 10 });
    expect(first).toBeTypeOf("function");
    expect(slots.tryAcquire("r1", { memoryMb: 600, budgetMb: 1000, maxBatches: 10 })).toBeNull();
    expect(slots.usage()).toEqual({ batches: 1, usedMb: 600, runs: 1, waiting: 0 });
    // One that waits keeps its turn: a small one that would fit does not jump it.
    const started: string[] = [];
    void ask(slots, started, "r2", "waits", 600, 1000);
    await tick();
    expect(slots.tryAcquire("r3", { memoryMb: 100, budgetMb: 1000, maxBatches: 10 })).toBeNull();
    first!();
    await tick();
    expect(started).toEqual(["waits"]);
  });

  it("calls onWait once when the batch does not fit at once, and not when it does", async () => {
    const slots = new ReviewSlots(() => null);
    const waits: string[] = [];
    await slots.acquire("r1", { memoryMb: 800, budgetMb: 1000, maxBatches: 10 }, undefined, () => waits.push("a"));
    void slots.acquire("r1", { memoryMb: 800, budgetMb: 1000, maxBatches: 10 }, undefined, () => waits.push("b"));
    await tick();
    expect(waits).toEqual(["b"]);
  });

  it("a batch larger than the whole budget still runs, alone", async () => {
    const slots = new ReviewSlots(() => null);
    const started: string[] = [];
    const big = ask(slots, started, "r1", "big", 3000, 1000);
    void ask(slots, started, "r2", "small", 100, 1000);
    await tick();
    expect(started).toEqual(["big"]);
    (await big)();
    await tick();
    expect(started).toEqual(["big", "small"]);
  });

  it("gives memory that comes free to the run that holds the least, so parallel runs share it evenly", async () => {
    const slots = new ReviewSlots(() => null);
    const started: string[] = [];
    // Run 1 alone takes the whole budget and queues more.
    const first = [ask(slots, started, "r1", "r1-1", 100, 300), ask(slots, started, "r1", "r1-2", 100, 300), ask(slots, started, "r1", "r1-3", 100, 300)];
    void ask(slots, started, "r1", "r1-4", 100, 300);
    void ask(slots, started, "r1", "r1-5", 100, 300);
    await tick();
    expect(started).toEqual(["r1-1", "r1-2", "r1-3"]);
    // Run 2 comes later: it waits behind run 1's queue, but gets the memory that comes free first.
    void ask(slots, started, "r2", "r2-1", 100, 300);
    void ask(slots, started, "r2", "r2-2", 100, 300);
    (await first[0])();
    await tick();
    expect(started.at(-1)).toBe("r2-1");
    (await first[1])();
    await tick();
    // Run 1 holds 1 batch, run 2 holds 1: a tie goes to the batch that waits longest.
    expect(started.at(-1)).toBe("r1-4");
    expect(slots.usage()).toEqual({ batches: 3, usedMb: 300, runs: 2, waiting: 2 });
    (await first[2])();
    await tick();
    // Now 1 each again, a tie: r1-5 waits longer than r2-2.
    expect(started.at(-1)).toBe("r1-5");
  });

  it("a small batch does not overtake the run whose turn it is", async () => {
    const slots = new ReviewSlots(() => null);
    const started: string[] = [];
    const held = ask(slots, started, "r1", "r1-1", 600, 1000);
    void ask(slots, started, "r2", "r2-big", 600, 1000);
    void ask(slots, started, "r1", "r1-small", 100, 1000);
    await tick();
    // r2 holds nothing, so it is its turn; its batch does not fit yet, and r1's small one waits too.
    expect(started).toEqual(["r1-1"]);
    (await held)();
    await tick();
    expect(started).toEqual(["r1-1", "r2-big", "r1-small"]);
  });

  it("a cancelled wait leaves the queue and lets the next one in", async () => {
    const slots = new ReviewSlots(() => null);
    const started: string[] = [];
    const held = ask(slots, started, "r1", "r1-1", 600, 1000);
    const controller = new AbortController();
    const cancelled = ask(slots, started, "r2", "r2-big", 600, 1000, controller.signal);
    void ask(slots, started, "r3", "r3-small", 300, 1000);
    await tick();
    expect(started).toEqual(["r1-1"]);
    controller.abort();
    await expect(cancelled).rejects.toThrow("cancelled");
    await tick();
    expect(started).toEqual(["r1-1", "r3-small"]);
    (await held)();
    expect(slots.usage()).toEqual({ batches: 1, usedMb: 300, runs: 1, waiting: 0 });
  });

  it("waits while the container has less free memory than the batch, counting batches that just started as grown", async () => {
    let free = 1000;
    const slots = new ReviewSlots(() => free, 5);
    const started: string[] = [];
    // With nothing running, a batch starts whatever the container says.
    free = 100;
    const first = await ask(slots, started, "r1", "a", 300, 4096);
    // a started just now and may still grow to 300: 700 free leaves 400 for b, not 500.
    free = 700;
    void ask(slots, started, "r1", "b", 500, 4096);
    await tick();
    expect(started).toEqual(["a"]);
    // b looks again by itself, without another batch ending.
    free = 800;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual(["a", "b"]);
    first();
  });

  it("an aborted signal never gets a slot", async () => {
    const slots = new ReviewSlots(() => null);
    const controller = new AbortController();
    controller.abort();
    await expect(slots.acquire("r1", { memoryMb: 100, budgetMb: 1000, maxBatches: 8 }, controller.signal)).rejects.toThrow("cancelled");
    expect(slots.usage()).toEqual({ batches: 0, usedMb: 0, runs: 0, waiting: 0 });
  });
});

describe("the parallel batch limit", () => {
  it("bounds the batches running at once, all runs and providers together, and shares them evenly", async () => {
    const slots = new ReviewSlots(() => null);
    const started: string[] = [];
    // API batches (0 MB) and tool batches (with memory) count alike.
    const a = [ask(slots, started, "r1", "r1-api-1", 0, 4096, undefined, 3), ask(slots, started, "r1", "r1-api-2", 0, 4096, undefined, 3), ask(slots, started, "r1", "r1-api-3", 0, 4096, undefined, 3)];
    void ask(slots, started, "r1", "r1-api-4", 0, 4096, undefined, 3);
    void ask(slots, started, "r2", "r2-tool-1", 500, 4096, undefined, 3);
    await tick();
    expect(started).toEqual(["r1-api-1", "r1-api-2", "r1-api-3"]);
    // The slot that comes free goes to run 2, which has none.
    (await a[0])();
    await tick();
    expect(started.at(-1)).toBe("r2-tool-1");
    expect(slots.usage()).toEqual({ batches: 3, usedMb: 500, runs: 2, waiting: 1 });
    (await a[1])();
    await tick();
    expect(started.at(-1)).toBe("r1-api-4");
  });

  it("an API batch takes no memory: neither the budget nor the container's free memory holds it back", async () => {
    const slots = new ReviewSlots(() => 0);
    const started: string[] = [];
    await ask(slots, started, "r1", "tool", 900, 1000);
    await ask(slots, started, "r2", "api-1", 0, 1000);
    await ask(slots, started, "r2", "api-2", 0, 1000);
    expect(started).toEqual(["tool", "api-1", "api-2"]);
  });
});

describe("holding new stages back", () => {
  it("while less memory is being applied nothing new starts, not even with nothing running; then the waiting ones start", async () => {
    const slots = new ReviewSlots(() => null, 10);
    let hold = true;
    slots.setHold(() => hold);
    const started: string[] = [];
    void ask(slots, started, "r1", "first", 0, 4096);
    await tick();
    expect(started).toEqual([]);
    expect(slots.tryAcquire("r2", { memoryMb: 0, budgetMb: 4096, maxBatches: 10 })).toBeNull();
    hold = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(started).toEqual(["first"]);
  });
});
