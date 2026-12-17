/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { markWebhookEventProcessed } from "../shared/idempotency.ts";

// stripe-webhook answers 500 (and reports an error) when it cannot record a
// processed event. A concurrent delivery of the same event that recorded it
// first is not such a failure.
const client = (error: { code?: string; message: string } | null) =>
  ({
    from: () => ({ insert: () => Promise.resolve({ error }) }),
  }) as never;

Deno.test(
  "a concurrently recorded webhook event counts as recorded",
  async () => {
    const originalLog = console.log;
    const originalError = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      assertEquals(
        await markWebhookEventProcessed(client(null), "evt_1", "invoice.paid"),
        true,
      );
      assertEquals(
        await markWebhookEventProcessed(
          client({ code: "23505", message: "duplicate key" }),
          "evt_1",
          "invoice.paid",
        ),
        true,
      );
      assertEquals(
        await markWebhookEventProcessed(
          client({ code: "57014", message: "timeout" }),
          "evt_1",
          "invoice.paid",
        ),
        false,
      );
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  },
);
