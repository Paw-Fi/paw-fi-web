import {
  assertEquals,
  assertExists,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildSaveReceiptRequest,
  pocketRejectionCode,
  transactionSaveReceipt,
} from "../shared/transaction-save-receipt.ts";

// Pockets V2: an explicitly selected Pocket is saved with the expense in one
// database call, and any rejection is a coded, non-retryable response.

type Call = { name: string; args: Record<string, unknown> };

function fakeClient(result: { data?: unknown; error?: unknown }) {
  const calls: Call[] = [];
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      return Promise.resolve({
        data: result.data ?? null,
        error: result.error ?? null,
      });
    },
  };
  // deno-lint-ignore no-explicit-any
  return { calls, client: client as any };
}

const request = buildSaveReceiptRequest(
  "00000000-0000-0000-0000-000000000001",
  "save-key",
  {
    kind: "expense",
    amount_cents: 2500,
    currency: "EUR",
    date: "2026-12-16",
    household_id: null,
  },
  {},
)!;
const expense = { id: "00000000-0000-4000-8000-000000000123" };
const pocketId = "00000000-0000-4000-8000-0000000000b1";

Deno.test("a create without a Pocket keeps the existing RPC", async () => {
  const { calls, client } = fakeClient({
    data: { outcome: "created", expense },
  });
  const result = await transactionSaveReceipt(client, request, {
    expense,
    split: null,
  });
  assertEquals(result.expense, expense);
  assertEquals(
    calls.map((c) => c.name),
    ["create_transaction_save_v1"],
  );
  assertEquals("p_pocket_id" in calls[0].args, false);
});

Deno.test("a create with a Pocket uses the atomic wrapper", async () => {
  const { calls, client } = fakeClient({
    data: {
      outcome: "created",
      expense,
      pocket_assignment: { state: "include" },
    },
  });
  const result = await transactionSaveReceipt(client, request, {
    expense,
    split: null,
    pocketId,
  });
  assertEquals(result.expense, expense);
  assertEquals(
    calls.map((c) => c.name),
    ["create_transaction_save_with_pocket_v1"],
  );
  assertEquals(calls[0].args.p_pocket_id, pocketId);
  assertEquals(calls[0].args.p_key, "save-key");
});

Deno.test("a rejected Pocket returns a coded 409 and no expense", async () => {
  for (const [detail, code] of [
    ["FEATURE_NOT_ACTIVE", "POCKET_FEATURE_NOT_ACTIVE"],
    ["CLIENT_UPGRADE_REQUIRED", "POCKET_CLIENT_UPGRADE_REQUIRED"],
    ["POCKET_NOT_FOUND", "POCKET_NOT_FOUND"],
    ["INELIGIBLE", "POCKET_INELIGIBLE"],
    ["SOMETHING_NEW", "POCKET_ASSIGNMENT_FAILED"],
  ]) {
    const { client } = fakeClient({
      error: {
        code: "P0001",
        message: "POCKET_ASSIGNMENT_REJECTED",
        details: detail,
      },
    });
    const result = await transactionSaveReceipt(client, request, {
      expense,
      split: null,
      pocketId,
    });
    assertEquals(result.expense, undefined);
    assertExists(result.response);
    assertEquals(result.response!.status, 409);
    const body = await result.response!.json();
    assertEquals(body.success, false);
    assertEquals(body.code, code);
  }
});

Deno.test(
  "an unexpected database error is not mistaken for a Pocket rejection",
  async () => {
    const { client } = fakeClient({
      error: { code: "P0001", message: "something else" },
    });
    let threw = false;
    try {
      await transactionSaveReceipt(client, request, {
        expense,
        split: null,
        pocketId,
      });
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  },
);

Deno.test("rejection codes are stable", () => {
  assertEquals(pocketRejectionCode("NOT_FOUND"), "POCKET_NOT_FOUND");
  assertEquals(pocketRejectionCode(undefined), "POCKET_ASSIGNMENT_FAILED");
});

Deno.test("the selected Pocket is part of the intent only when present", () => {
  const core = {
    kind: "expense" as const,
    amount_cents: 2500,
    currency: "EUR",
    date: "2026-12-16",
    household_id: null,
  };
  const plain = buildSaveReceiptRequest("u", "k", core, {})!;
  assertEquals(Object.hasOwn(plain.intent, "pocket_id"), false);
  assertEquals(
    buildSaveReceiptRequest("u", "k", core, {}, pocketId.toUpperCase())!.intent
      .pocket_id,
    pocketId,
  );
});

Deno.test("created and replayed saves report the committed inclusion", async () => {
  const inclusion = { expenseId: expense.id, pocketId, state: "include" };
  const created = fakeClient({
    data: { outcome: "created", expense, pocket_assignment: inclusion },
  });
  const result = await transactionSaveReceipt(created.client, request, {
    expense,
    split: null,
    pocketId,
  });
  assertEquals(result.pocketAssignment, inclusion);

  const replay = fakeClient({
    data: { outcome: "duplicate", expense, pocket_assignment: inclusion },
  });
  const replayed = await transactionSaveReceipt(replay.client, request);
  const body = await replayed.response!.json();
  assertEquals(body.duplicate, true);
  assertEquals(body.pocketAssignment, inclusion);
});
