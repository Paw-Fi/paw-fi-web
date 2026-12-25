/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import { isUnchangedReplay } from "../update-expense/replay-detection.ts";

// The row as update-expense reads it after the original request committed.
const committed = {
  amount_cents: 800000,
  currency: "PHP",
  raw_text: "Quarterly tax",
  category: "taxes",
  date: "2026-12-09",
  created_at: "2026-12-09T04:06:51+00:00",
  account_id: null,
  household_id: "household-1",
  merchant: "Revenue office",
};

function replay(updates: Record<string, unknown>, hasStructuralIntent = false) {
  return isUnchangedReplay({
    updates,
    stored: committed,
    hasStructuralIntent,
  });
}

Deno.test("a retried edit that already committed is recognized", () => {
  assert(replay({ category: "taxes" }));
  assert(
    replay({
      amount_cents: 800000,
      currency: "php",
      raw_text: "Quarterly tax",
      date: "2026-12-09",
      created_at: "2026-12-09T04:06:51.000Z",
      account_id: null,
      household_id: "household-1",
    }),
  );
});

Deno.test("a real change is never treated as a replay", () => {
  for (const updates of [
    { category: "savings" },
    { amount_cents: 800001 },
    { currency: "USD" },
    { raw_text: "Quarterly tax " },
    { date: "2026-12-10" },
    { created_at: "2026-12-09T04:06:52Z" },
    { account_id: "wallet-1" },
    { household_id: null },
    { category: "taxes", amount_cents: 1 },
  ]) {
    assertEquals(replay(updates), false, JSON.stringify(updates));
  }
});

Deno.test("fields that cannot be compared count as changes", () => {
  assertEquals(replay({ merchant: "Revenue office" }), false);
  assertEquals(replay({ receipt_image_url: null }), false);
  assertEquals(replay({ category: "taxes", is_recurring: false }), false);
  assertEquals(replay({ created_at: "not a date" }), false);
});

Deno.test("split, payer and empty requests always notify", () => {
  assertEquals(replay({ category: "taxes" }, true), false);
  assertEquals(replay({}), false);
});

const updateExpenseSource = await Deno.readTextFile(
  new URL("../update-expense/handler.ts", import.meta.url),
);

Deno.test(
  "update-expense decides replay before writing and gates only notifications",
  () => {
    const decision = updateExpenseSource.indexOf(
      "const isReplayOfAppliedEdit = isUnchangedReplay({",
    );
    assert(decision > 0);
    assert(
      decision < updateExpenseSource.indexOf("const updatePayload:"),
      "replay must be judged against the row read before this write",
    );
    const notification = updateExpenseSource.slice(
      updateExpenseSource.indexOf("!isReplayOfAppliedEdit"),
      updateExpenseSource.indexOf("notifyHouseholdTransactionMembers("),
    );
    assertStringIncludes(notification, "expense_edited");
    assertEquals(
      updateExpenseSource.match(/isReplayOfAppliedEdit/g)?.length,
      2,
      "only the household notification may be skipped",
    );
  },
);
