import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { mapWithConcurrency } from "../shared/bounded-concurrency.ts";
import { botPreRequestDelayMs } from "../shared/gemini-retry.ts";

// Import work (document chunks, classification batches) runs a few requests
// at a time. Order, completeness and the deadline behaviour of the previous
// one-at-a-time loops must be unchanged.

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

Deno.test("results keep input order regardless of completion order", async () => {
  const result = await mapWithConcurrency([30, 5, 20, 1, 10], 3, async (ms, index) => {
    await tick(ms);
    return `${index}:${ms}`;
  });
  assertEquals(result, ["0:30", "1:5", "2:20", "3:1", "4:10"]);
});

Deno.test("never more than the limit runs at once, and every item runs exactly once", async () => {
  let running = 0;
  let peak = 0;
  const seen: number[] = [];
  await mapWithConcurrency(Array.from({ length: 20 }, (_, i) => i), 3, async (item) => {
    running += 1;
    peak = Math.max(peak, running);
    await tick(2);
    seen.push(item);
    running -= 1;
  });
  assertEquals(peak, 3);
  assertEquals(seen.sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i));
});

Deno.test("a limit of one is the previous sequential loop", async () => {
  const order: string[] = [];
  await mapWithConcurrency(["a", "b", "c"], 1, async (item) => {
    order.push(`start:${item}`);
    await tick(1);
    order.push(`end:${item}`);
  });
  assertEquals(order, ["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
});

Deno.test("once the deadline passes nothing further starts, and what started is always a prefix", async () => {
  let allowed = 4;
  const started: number[] = [];
  const result = await mapWithConcurrency(
    Array.from({ length: 10 }, (_, i) => i),
    3,
    async (item) => {
      started.push(item);
      await tick(3);
      return item * 2;
    },
    () => allowed-- > 0,
  );
  assertEquals(started, [0, 1, 2, 3]);
  assertEquals(result, [0, 2, 4, 6, ...Array(6).fill(undefined)]);
  // No gap: the first undefined result is followed only by undefined ones.
  const firstGap = result.indexOf(undefined);
  assertEquals(result.slice(firstGap).every((value) => value === undefined), true);
});

Deno.test("the first failure rejects and stops new work", async () => {
  const started: number[] = [];
  await assertRejects(
    () =>
      mapWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7], 2, async (item) => {
        started.push(item);
        await tick(2);
        if (item === 1) throw new Error("batch failed");
        return item;
      }),
    Error,
    "batch failed",
  );
  await tick(10);
  assertEquals(started.length < 8, true);
});

Deno.test("empty input and oversized limits are handled", async () => {
  assertEquals(await mapWithConcurrency([], 3, () => Promise.resolve(1)), []);
  assertEquals(await mapWithConcurrency([1], 50, (item) => Promise.resolve(item + 1)), [2]);
});

Deno.test("bots: no pause before a model turn unless one is configured", () => {
  assertEquals(botPreRequestDelayMs(undefined), 0);
  assertEquals(botPreRequestDelayMs(""), 0);
  assertEquals(botPreRequestDelayMs("1200"), 1200);
  assertEquals(botPreRequestDelayMs(" 250 "), 250);
  assertEquals(botPreRequestDelayMs("-5"), 0);
  assertEquals(botPreRequestDelayMs("999999"), 5000);
  assertEquals(botPreRequestDelayMs("soon"), 0);
});
