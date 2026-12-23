// Siri's "you spent X across N expenses" summed raw amounts of every final
// row, so income, transfer principals and refunds raised the total, while its
// category breakdown weighted each row by analytics_spending_multiplier
// (1 spending, 0 income/transfers, -1 refunds). The total and the count now
// use the breakdown's rule. These run the real handler against a scripted
// database that provides the spending snapshot for seeded rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";
import { siriSpendingFixture } from "./support/siri-spending-fixture.mjs";

const CALLER = "11111111-1111-4111-8111-111111111111";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
};

const row = (id, type, category, amount_cents, analytics_spending_multiplier) => ({
  id, type, category, amount_cents, analytics_spending_multiplier,
  user_id: CALLER, household_id: null, privacy_scope: "full", currency: "EUR",
  date: "2026-12-05", deleted_at: null, analytics_is_final: true,
});
const groceries = row("groceries", "expense", "groceries", 5_000, 1);
const dining = row("dining", "expense", "dining out", 2_500, 1);
const salary = row("salary", "income", "salary", 100_000, 0);
const transfer = row("transfer", "expense", "transfers", 40_000, 0);
const refund = row("refund", "income", "groceries", 1_000, -1);

async function spendTotal(transactions, currency = "EUR") {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: CALLER } }, error: null };
    if (request.kind === "table" && request.name === "user_contacts")
      return { data: { id: "contact", preferred_currency: "EUR" }, error: null };
    if (request.kind === "rpc" && request.name === "siri_spending_snapshot_v1")
      return siriSpendingFixture(transactions, request.args);
    throw new Error(`Unexpected request ${request.kind} ${request.name}`);
  });
  const fn = await loadModule("siri-assistant/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  return fn.send({
    action: "spend.total",
    currency,
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    periodLabel: "this month",
  }, { Authorization: "Bearer user-token" });
}

test("the spoken total is spending: expenses less refunds, without income or transfers", async () => {
  const result = await spendTotal([groceries, dining, salary, transfer, refund]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // 50.00 + 25.00 - 10.00 refunded.
  assert.equal(result.body.data.totalCents, 6_500);
  // The rows that move spending, as in the category breakdown.
  assert.equal(result.body.data.transactionCount, 3);
  assert.match(result.body.data.speech, /across 3 expenses/);
  assert.match(result.body.data.speech, /Groceries was your top category/);
});

test("a period with only income and transfers has no spending", async () => {
  const result = await spendTotal([salary, transfer]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.totalCents, undefined);
  assert.match(result.body.data.speech, /could not find any expenses/);
});

test("a yen total is spoken without decimals (B-52)", async () => {
  const result = await spendTotal(
    [{ ...groceries, currency: "JPY", amount_cents: 150_000 }],
    "JPY",
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.match(result.body.data.speech, /¥1500(?!\.\d)/);
});
