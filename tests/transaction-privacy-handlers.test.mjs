// Handler-level proof, with the real Edge Function source, that a Shared-Space
// income whose privacy_scope is not 'full' is never described in the Space's
// notification rows. (save-income imports modules that Deno cannot load
// offline, so it runs here in the verification harness; update-expense and
// delete-expense are covered in supabase/functions/_tests.)
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeTrip,
  loadModule,
  scriptedSupabase,
  settle,
  SUPABASE_JS,
} from "./verify-harness.mjs";

const SPACE = "00000000-0000-4000-8000-000000000100";
const OWNER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const INTERNAL_KEY = "privacy-internal-key";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
};
const members = [{ user_id: OWNER }, { user_id: MEMBER }];

async function saveIncome(privacyScope) {
  const db = scriptedSupabase((request) => {
    // The Space's default split commits the income and its split together.
    if (request.name === "households_create_transaction_with_split_v1")
      return { data: { expense: { ...request.args.p_expense } }, error: null };
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "households")
      return {
        data: request.single
          ? { id: SPACE, is_portfolio: false }
          : [{ id: SPACE, is_portfolio: false }],
        error: null,
      };
    if (request.name === "household_members")
      return {
        data: request.single ? { id: "membership", user_id: OWNER, role: "owner" } : members,
        error: null,
      };
    if (request.name === "expenses" && request.operation === "insert")
      return { data: { ...request.value }, error: null };
    if (request.operation === "select") return { data: request.single ? null : [], error: null };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("save-income/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.send(
    {
      userId: OWNER,
      amount: 2500,
      currency: "EUR",
      category: "salary",
      date: "2026-12-01",
      description: "Bonus",
      merchant: "Employer",
      householdId: SPACE,
      privacyScope,
    },
    { "X-Moneko-Internal-Key": INTERNAL_KEY },
  );
  await settle();
  return { ...result, trips: db.trips(), db };
}

test("save-income: a private income is not announced to the other members", async () => {
  for (const privacyScope of ["private", "balances_only"]) {
    const result = await saveIncome(privacyScope);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.privacyScope, privacyScope);
    assert.ok(!result.trips.includes("rpc notify_household_members_expense"), privacyScope);
    assert.ok(!result.trips.includes("insert notification_events"), privacyScope);
  }

  const shared = await saveIncome("full");
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const notified = shared.db.requests.filter(
    (request) => describeTrip(request) === "rpc notify_household_members_expense",
  );
  assert.equal(notified.length, 1);
  assert.equal(notified[0].args.p_event_type, "income_added");
  assert.equal(notified[0].args.p_expense_data.source, "Employer");
});
