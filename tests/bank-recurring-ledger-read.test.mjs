// After every sync the server looks for payments that repeat in the user's bank
// rows. It read the complete bank data of each row (8 MB for the largest link)
// for one value in it, the bank's category. The key of a detected series is made
// from that category, so it must be the same as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const BANK = "00000000-0000-4000-8000-000000000002";
const day = (offset) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const LEDGER = [-92, -62, -31, -1].map((offset, index) => ({
  bank_account_id: BANK,
  provider_transaction_id: `payment-${index}`,
  account_id: null,
  amount_cents: 2500,
  currency: "EUR",
  date: day(offset),
  type: "expense",
  category: "fitness",
  merchant: "Synthetic Gym",
  raw_text: "Synthetic Gym",
  analytics_class: "consumer_spend",
  classification_review_state: "not_required",
  user_overrides: {},
  raw_provider_payload: {
    transaction_id: `payment-${index}`,
    counterparties: [{ name: "Synthetic Gym", type: "merchant" }],
    personal_finance_category: {
      primary: "PERSONAL_CARE",
      detailed: "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS",
    },
  },
}));

/** The requested columns of a row; `a->b` is answered as `b`, as PostgREST does. */
const pick = (row, columns) =>
  Object.fromEntries(
    columns.split(",").map((column) => {
      const path = column.trim().split("->");
      return [path.at(-1), path.reduce((value, key) => value?.[key], row)];
    }),
  );

test("a detected series keeps its key, read with only the bank's category", async () => {
  const { exports } = await loadModule("shared/plaid-recurring.ts");
  let ledger;
  const added = [];
  const db = scriptedSupabase((request) => {
    if (request.name === "expenses" && request.operation === "insert") {
      added.push(request.value);
      return { data: null, error: null };
    }
    const isLedger = request.filters.some(
      ([method, column]) => method === "eq" && column === "provider_pending",
    );
    if (!isLedger) return { data: [], error: null };
    ledger = LEDGER.map((row) => pick(row, request.columns));
    return { data: ledger, error: null };
  });
  await exports.refreshPlaidRecurringTemplates({
    supabase: db.createClient(),
    accessToken: "unused",
    userId: "00000000-0000-4000-8000-000000000001",
    householdId: null,
    // An account type without Plaid streams: only the ledger is read.
    accounts: [
      { id: BANK, providerAccountId: "a", currency: "EUR", type: "other" },
    ],
    linkedWalletsByBankAccountId: new Map(),
  });
  assert.equal(added.length, 1);
  assert.equal(
    added[0].idempotency_key,
    `bank-recurring:v1:pattern:${BANK}|expense|EUR|fitness & gym|synthetic gym:monthly`,
  );
  assert.equal(JSON.stringify(ledger).includes("counterparties"), false);
});
