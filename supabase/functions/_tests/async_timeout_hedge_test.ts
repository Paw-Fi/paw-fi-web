import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { FakeTime } from "https://deno.land/std@0.224.0/testing/time.ts";
import { runHedged } from "../shared/async-timeout.ts";

// One model call that stalls must not cost the whole request: after a delay
// an identical call runs alongside it, and the first answer is used.

interface Call {
  startedAt: number;
  aborted: boolean;
}

/** Each call settles after its scripted delay, unless it is cancelled. */
function scripted(replies: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const operation = (signal: AbortSignal) => {
    const call = { startedAt: Date.now(), aborted: false };
    calls.push(call);
    const [delay, value] = replies[calls.length - 1];
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(delay)
        ? setTimeout(
            () => (value instanceof Error ? reject(value) : resolve(value)),
            delay,
          )
        : undefined;
      signal.addEventListener(
        "abort",
        () => {
          call.aborted = true;
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  };
  return { calls, operation };
}

async function settle<T>(time: FakeTime, promise: Promise<T>, ms: number) {
  const outcome: { value?: T; error?: unknown; at?: number } = {};
  promise.then(
    (value) => {
      outcome.value = value;
      outcome.at = Date.now();
    },
    (error) => {
      outcome.error = error;
      outcome.at = Date.now();
    },
  );
  for (
    let elapsed = 0;
    elapsed < ms && outcome.at === undefined;
    elapsed += 50
  ) {
    await time.tickAsync(50);
  }
  return outcome;
}

Deno.test("hedge: an answer before the delay sends no duplicate", async () => {
  const time = new FakeTime(0);
  try {
    const { calls, operation } = scripted([[1_000, "first"]]);
    const events: string[] = [];
    const outcome = await settle(
      time,
      runHedged({
        operation,
        hedgeAfterMs: 4_000,
        onHedge: (e) => events.push(e),
      }),
      10_000,
    );
    assertEquals(outcome.value, "first");
    assertEquals(outcome.at, 1_000);
    assertEquals(calls.length, 1);
    assertEquals(events, []);
  } finally {
    time.restore();
  }
});

Deno.test(
  "hedge: a stalled call is duplicated once and the duplicate's answer is used",
  async () => {
    const time = new FakeTime(0);
    try {
      const { calls, operation } = scripted([
        [Infinity, "stalled"],
        [900, "duplicate"],
      ]);
      const events: string[] = [];
      const outcome = await settle(
        time,
        runHedged({
          operation,
          hedgeAfterMs: 3_000,
          onHedge: (e) => events.push(e),
        }),
        20_000,
      );
      assertEquals(outcome.value, "duplicate");
      assertEquals(outcome.at, 3_900);
      assertEquals(
        calls.map((call) => call.startedAt),
        [0, 3_000],
      );
      // The stalled call is cancelled, not left running; the answer is kept.
      assertEquals(
        calls.map((call) => call.aborted),
        [true, false],
      );
      assertEquals(events, ["sent", "won"]);
    } finally {
      time.restore();
    }
  },
);

Deno.test(
  "hedge: the original call still wins when it answers first",
  async () => {
    const time = new FakeTime(0);
    try {
      const { calls, operation } = scripted([
        [4_500, "first"],
        [5_000, "duplicate"],
      ]);
      const events: string[] = [];
      const outcome = await settle(
        time,
        runHedged({
          operation,
          hedgeAfterMs: 4_000,
          onHedge: (e) => events.push(e),
        }),
        20_000,
      );
      assertEquals(outcome.value, "first");
      assertEquals(calls[1].aborted, true);
      assertEquals(events, ["sent"]);
    } finally {
      time.restore();
    }
  },
);

Deno.test(
  "hedge: a failure before the delay is thrown at once and never duplicated",
  async () => {
    const time = new FakeTime(0);
    try {
      const failure = new Error("HTTP 429");
      const { calls, operation } = scripted([[100, failure]]);
      const outcome = await settle(
        time,
        runHedged({ operation, hedgeAfterMs: 4_000 }),
        10_000,
      );
      assertEquals(outcome.error, failure);
      assertEquals(outcome.at, 100);
      await time.tickAsync(10_000);
      assertEquals(calls.length, 1);
    } finally {
      time.restore();
    }
  },
);

Deno.test(
  "hedge: one failing call leaves the outcome to the other; both failing throws the later failure",
  async () => {
    const time = new FakeTime(0);
    try {
      const late = scripted([
        [5_000, new Error("first failed")],
        [1_500, "duplicate"],
      ]);
      assertEquals(
        (
          await settle(
            time,
            runHedged({ operation: late.operation, hedgeAfterMs: 4_000 }),
            20_000,
          )
        ).value,
        "duplicate",
      );
      const second = new Error("duplicate failed");
      const both = scripted([
        [6_000, new Error("first failed")],
        [3_000, second],
      ]);
      const outcome = await settle(
        time,
        runHedged({ operation: both.operation, hedgeAfterMs: 4_000 }),
        20_000,
      );
      assertEquals(outcome.error, second);
    } finally {
      time.restore();
    }
  },
);

Deno.test(
  "hedge: no duplicate when it could no longer answer, and cancellation stops every call",
  async () => {
    const time = new FakeTime(0);
    try {
      const short = scripted([[Infinity, "stalled"]]);
      const controller = new AbortController();
      const pending = runHedged({
        operation: short.operation,
        hedgeAfterMs: 4_000,
        signal: controller.signal,
        shouldHedge: () => false,
      });
      const outcome = settle(time, pending, 6_000);
      await time.tickAsync(5_000);
      assertEquals(short.calls.length, 1);
      controller.abort(new Error("request deadline"));
      await assertRejects(() => pending, Error, "request deadline");
      await outcome;
      assertEquals(short.calls[0].aborted, true);

      const sent = scripted([
        [Infinity, "stalled"],
        [Infinity, "stalled"],
      ]);
      const both = new AbortController();
      const running = runHedged({
        operation: sent.operation,
        hedgeAfterMs: 1_000,
        signal: both.signal,
      });
      running.catch(() => undefined);
      await time.tickAsync(2_000);
      both.abort(new Error("request deadline"));
      await assertRejects(() => running, Error, "request deadline");
      assertEquals(
        sent.calls.map((call) => call.aborted),
        [true, true],
      );
    } finally {
      time.restore();
    }
  },
);
