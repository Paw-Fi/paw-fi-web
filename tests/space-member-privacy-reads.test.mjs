// Service-role reads of a Shared Space must follow the expenses row policy:
// another member's transaction is visible only when its privacy_scope is
// 'full'; the caller's own transactions always are
// (20260716230000_plaid_analytics_classification.sql, shared/transaction-privacy.ts).
// siri-assistant let 'private' and unset-scope rows through. This runs its real
// handler against a scripted database with one row per owner and scope.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";
import { siriSpendingFixture } from "./support/siri-spending-fixture.mjs";

const CALLER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SPACE = "55555555-5555-4555-8555-555555555555";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};

// One row per owner and privacy scope, all in the Space.
const owners = [
  { key: "own-private", user_id: CALLER, privacy_scope: "private", amount_cents: 1_000 },
  { key: "other-full", user_id: OTHER, privacy_scope: "full", amount_cents: 2_000 },
  { key: "other-private", user_id: OTHER, privacy_scope: "private", amount_cents: 4_000 },
  { key: "other-balances-only", user_id: OTHER, privacy_scope: "balances_only", amount_cents: 8_000 },
  { key: "other-unset", user_id: OTHER, privacy_scope: null, amount_cents: 16_000 },
];

const rows = owners.map((owner) => ({
  id: owner.key,
  ...owner,
  type: "expense",
  household_id: SPACE,
  date: "2026-12-05",
  currency: "EUR",
  category: "groceries",
  deleted_at: null,
  analytics_is_final: true,
  analytics_spending_multiplier: 1,
}));

const db = scriptedSupabase((request) => {
  if (request.kind === "auth") return { data: { user: { id: CALLER } }, error: null };
  if (request.kind === "rpc" && request.name === "siri_spending_snapshot_v1") {
    return siriSpendingFixture(rows, request.args);
  }
  switch (request.name) {
    case "household_members":
      return { data: { id: "membership" }, error: null };
    case "households":
      return { data: { id: SPACE, name: "Home", owner_id: OTHER, is_portfolio: false }, error: null };
    case "user_contacts":
      return { data: { id: "contact", preferred_currency: "EUR" }, error: null };
    default:
      throw new Error(`Unexpected ${request.kind} ${request.name}`);
  }
});

test("siri-assistant: Space spending counts other members' full rows, never their restricted ones", async () => {
  const fn = await loadModule("siri-assistant/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const result = await fn.send({
    action: "spend.total",
    householdId: SPACE,
    currency: "EUR",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    periodLabel: "this month",
  }, { Authorization: "Bearer user-token" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // 10.00 own private + 20.00 shared in full.
  assert.equal(result.body.data.totalCents, 3_000);
  assert.equal(result.body.data.transactionCount, 2);
});
