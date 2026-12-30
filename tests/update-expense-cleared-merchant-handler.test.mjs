// Clearing the merchant of a bank transaction is the user's choice (release
// audit L-10). The bank sync keeps a stored column only when user_overrides
// names it (apply_plaid_sync_batch_v1: `user_overrides ? 'merchant'`).
// update-expense compared `updates.merchant ?? stored merchant` with the
// bank's value, so a cleared merchant (null) looked unchanged, was not
// recorded, and the bank's name came back with the next update of the row.
// These run the real update-expense handler on a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const BANK_ACCOUNT = "99999999-9999-4999-8999-999999999999";
const created = "2026-12-01T10:00:00.000Z";
const bankValues = {
  amount_cents: 4000, currency: "EUR", date: "2026-12-01", type: "expense", category: "groceries",
  raw_text: "SYNTHETIC MARKET #2", merchant: "Synthetic Market", source: "plaid", is_recurring: false,
  recurrence_rule: null, household_id: null, account_id: null,
};
const bankRow = {
  id: EXPENSE, user_id: USER, contact_id: null, split_group_id: null, merchant_id: null,
  merchant_structured_name: "Synthetic Market", created_at: created, updated_at: created, deleted_at: null,
  bank_account_id: BANK_ACCOUNT, provider: "plaid", provider_transaction_id: "txn-1",
  provider_fields: bankValues, user_overrides: {}, analytics_class: null, classification_source: null,
  privacy_scope: "full", ...bankValues,
};

async function edit(stored, updates) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "expenses" && request.operation === "select") return { data: stored, error: null };
    if (request.name === "expenses") return { data: { ...stored, ...request.value }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key",
      SUPABASE_ANON_KEY: "anon-key", INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const reply = await fn.send({ expenseId: EXPENSE, userId: USER, updates }, { Authorization: "Bearer user-token" });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const write = db.requests.find(({ name, operation }) => name === "expenses" && operation === "update")?.value;
  // What PostgREST receives: a key with an undefined value is not sent.
  return JSON.parse(JSON.stringify(write));
}

test("a cleared merchant of a bank transaction is recorded as the user's choice", async () => {
  for (const cleared of ["", "   ", null]) {
    const write = await edit(bankRow, { merchant: cleared });
    assert.equal(write.merchant, null, JSON.stringify(cleared));
    assert.deepEqual(["merchant" in write.user_overrides, write.user_overrides.merchant], [true, null],
      `the bank sync keeps only a column named in user_overrides: ${JSON.stringify([cleared, write.user_overrides])}`);
  }
});

test("a rename is recorded as before, and the bank's own name needs no record", async () => {
  const renamed = await edit(bankRow, { merchant: "Corner shop (mine)" });
  assert.equal(renamed.user_overrides.merchant, "Corner shop (mine)");
  // Back to the bank's name: nothing to keep.
  const mine = { ...bankRow, merchant: "Corner shop (mine)", user_overrides: { merchant: "Corner shop (mine)" } };
  assert.equal("merchant" in (await edit(mine, { merchant: "Synthetic Market" })).user_overrides, false);
  // The bank knows no merchant and the user removes their own: the same as the bank.
  const unnamed = { ...mine, provider_fields: { ...bankValues, merchant: null } };
  const write = await edit(unnamed, { merchant: "" });
  assert.deepEqual([write.merchant, "merchant" in write.user_overrides], [null, false]);
});

test("an edit that does not name the merchant keeps the recorded choice, cleared or renamed", async () => {
  for (const [merchant, recorded] of [[null, null], ["Corner shop (mine)", "Corner shop (mine)"]]) {
    const stored = { ...bankRow, merchant, merchant_structured_name: merchant, user_overrides: { merchant: recorded } };
    const write = await edit(stored, { category: "entertainment" });
    assert.deepEqual(["merchant" in write, "merchant" in write.user_overrides, write.user_overrides.merchant],
      [false, true, recorded], JSON.stringify(write.user_overrides));
  }
});

test("an edit of something else keeps what the user decided, also when the bank says the same by now", async () => {
  // An entry of the user that took in the bank's payment has its day recorded: the bank can name another one later.
  const stored = { ...bankRow, user_overrides: { date: bankValues.date, merchant: bankValues.merchant } };
  const { date, merchant, category } = (await edit(stored, { category: "gifts" })).user_overrides;
  assert.deepEqual([date, merchant, category], [bankValues.date, bankValues.merchant, "gifts"]);
  // Another day is another decision, and the bank's own day none.
  assert.equal((await edit(stored, { date: "2026-12-03" })).user_overrides.date, "2026-12-03");
  const moved = { ...stored, date: "2026-12-03", user_overrides: { date: "2026-12-03" } };
  assert.equal("date" in (await edit(moved, { date: bankValues.date })).user_overrides, false);
});
