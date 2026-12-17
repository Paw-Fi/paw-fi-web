import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import {
  buildSaveReceiptRequest,
  transactionSaveReceipt,
} from "../shared/transaction-save-receipt.ts";

// A keyed (outbox) recurring create goes through create_transaction_save_v1,
// where guard_recurring_series_v1 refusals used to be thrown and answered as
// a retryable 500 SERVER_ERROR: the outbox resent a save that can never
// succeed. They are a final 400 VALIDATION_ERROR like the unkeyed insert.

const ACTOR = "00000000-0000-4000-8000-000000000001";
const expense = { id: "00000000-0000-4000-8000-000000000123" };

function rejectingClient(error: { code: string; message: string }) {
  // deno-lint-ignore no-explicit-any
  const client: any = {
    rpc: () => Promise.resolve({ data: null, error }),
  };
  return client;
}

function request(kind: "expense" | "income") {
  return buildSaveReceiptRequest(
    ACTOR,
    "save-key",
    {
      kind,
      amount_cents: 2500,
      currency: "EUR",
      date: "2026-12-16",
      household_id: null,
    },
    { isRecurring: true },
  )!;
}

async function capturedReport(run: () => Promise<void>) {
  let resolveRecord: (record: EdgeErrorRecord) => void = () => {};
  const reported = new Promise<EdgeErrorRecord>((resolve) => {
    resolveRecord = resolve;
  });
  setEdgeErrorTransportForTests(async (record) => resolveRecord(record));
  try {
    await run();
    return await reported;
  } finally {
    setEdgeErrorTransportForTests(null);
  }
}

for (const kind of ["expense", "income"] as const) {
  Deno.test(
    `a series-guard refusal of a keyed ${kind} create is a final 400`,
    async () => {
      let response: Response | undefined;
      const record = await capturedReport(async () => {
        const result = await transactionSaveReceipt(
          rejectingClient({
            code: "P0001",
            message: "RECURRING_FREQUENCY_UNSUPPORTED",
          }),
          request(kind),
          { expense, split: null },
        );
        response = result.response;
        assertEquals(result.expense, undefined);
      });
      assertEquals(response?.status, 400);
      const body = await response!.json();
      assertEquals(body.success, false);
      assertEquals(body.code, "VALIDATION_ERROR");
      assertEquals(body.reason, "RECURRING_FREQUENCY_UNSUPPORTED");
      // Counted as an expected refusal of the calling function, not an error.
      assertEquals(record.functionName, `save-${kind}`);
      assertEquals(record.severity, "expected");
      assertEquals(record.code, "RECURRING_FREQUENCY_UNSUPPORTED");
      assertEquals(record.retryable, false);
    },
  );
}

Deno.test("other database failures of a keyed create still throw", async () => {
  let threw = false;
  try {
    await transactionSaveReceipt(
      rejectingClient({ code: "P0001", message: "something else" }),
      request("expense"),
      { expense, split: null },
    );
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});
