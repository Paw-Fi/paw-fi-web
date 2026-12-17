// Handler-level proof, with the real Edge Function source, that a Shared-Space
// transaction whose privacy_scope is not 'full' is never split by another
// member and is never described in the Space's notification rows.
// (households-compute-splits and save-income import modules that Deno cannot
// load offline, so they run here in the verification harness; update-expense
// and delete-expense are covered in supabase/functions/_tests.)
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
const EXPENSE = "00000000-0000-4000-8000-000000000201";
const INTERNAL_KEY = "privacy-internal-key";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
};
const members = [{ user_id: OWNER }, { user_id: MEMBER }];

// ── households-compute-splits ───────────────────────────────────────────────

async function computeSplits({ caller, privacyScope, role = "member" }) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: caller } }, error: null };
    if (request.kind === "rpc") return { data: { split_lines: [] }, error: null };
    if (request.name === "household_members")
      return { data: request.single ? { id: "membership", role } : members, error: null };
    if (request.name === "expenses" && request.operation === "select")
      return {
        data: {
          id: EXPENSE,
          user_id: OWNER,
          household_id: SPACE,
          amount_cents: 1000,
          currency: "EUR",
          type: "expense",
          account_id: "wallet",
          split_group_id: null,
          privacy_scope: privacyScope,
        },
        error: null,
      };
    if (request.operation === "select") return { data: null, error: null };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  let handler = null;
  await loadModule("households-compute-splits/index.ts", {
    stubs: {
      "https://deno.land/std@0.168.0/http/server.ts": {
        serve: (callback) => {
          handler = callback;
        },
      },
      "https://esm.sh/@supabase/supabase-js@2": { createClient: db.createClient },
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionError: async () => true,
        reportEdgeFunctionErrorInBackground: () => {},
        withEdgeErrorReporting: (_name, handler) => handler,
      },
    },
    env,
  });
  const response = await handler(
    new Request("https://example.invalid/households-compute-splits", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer session" },
      body: JSON.stringify({
        expense_id: EXPENSE,
        household_id: SPACE,
        payer_user_id: OWNER,
        split_type: "equal",
        currency: "EUR",
        total_amount_cents: 1000,
        splits: members,
      }),
    }),
  );
  await settle();
  return { status: response.status, body: await response.json(), trips: db.trips(), db };
}

test("compute-splits: another member's private transaction does not exist for the caller", async () => {
  for (const privacyScope of ["private", "balances_only", null]) {
    const result = await computeSplits({ caller: MEMBER, privacyScope });
    assert.equal(result.status, 404, String(privacyScope));
    assert.deepEqual(result.body, { error: "Expense not found" });
    assert.deepEqual(
      result.trips.filter((trip) => !trip.startsWith("select") && trip !== "auth getUser"),
      [],
      "nothing is split and nobody is notified",
    );
  }
});

test("compute-splits: the owner splits a private transaction without a Space notification", async () => {
  const owner = await computeSplits({ caller: OWNER, privacyScope: "private" });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.ok(owner.trips.includes("rpc households_commit_expense_split_write_v3"));
  assert.ok(!owner.trips.includes("insert notification_events"));

  // Another member's 'full' transaction may be split by a Space admin (the
  // same rule as direct expense edits) and is announced as before; a plain
  // member is refused before any write.
  const plain = await computeSplits({ caller: MEMBER, privacyScope: "full" });
  assert.equal(plain.status, 403, JSON.stringify(plain.body));
  assert.ok(!plain.trips.includes("rpc households_commit_expense_split_write_v3"));
  const member = await computeSplits({ caller: MEMBER, privacyScope: "full", role: "admin" });
  assert.equal(member.status, 200, JSON.stringify(member.body));
  const inserted = member.db.requests.filter(
    (request) => describeTrip(request) === "insert notification_events",
  );
  assert.equal(inserted.length, 1);
  assert.deepEqual(Array.from(inserted[0].value, (row) => row.user_id), [OWNER]);
});

// ── save-income ─────────────────────────────────────────────────────────────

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
