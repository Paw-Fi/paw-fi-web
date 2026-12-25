// Second review of 6.0.5, point 13c: changing a split gives the odd cents to
// the same person as a new split and as both apps show it, whatever order the
// database or the app lists the members in. The real function runs on a
// scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const EXPENSE = "44444444-4444-4444-8444-444444444444";
const HOME = "55555555-5555-4555-8555-555555555555";
const GROUP = "66666666-6666-4666-8666-666666666666";

/** Whose row comes first: C opened the Space, A joined last. */
const STORED = [C, B, A].map((user_id) => ({ user_id, role: user_id === C ? "owner" : "member" }));
/** The order an app sends: the signed-in member first. */
const SENT = [B, C, A];

/** Cents of A, B and C after a re-split of `total` cents. */
async function reSplit(total, splitType, parts) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: B } }, error: null };
    if (request.name === "expenses") {
      return {
        data: {
          id: EXPENSE, user_id: B, household_id: HOME, contact_id: null, split_group_id: GROUP,
          amount_cents: total, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null,
          category: "restaurants", date: "2026-12-01", created_at: "2026-12-01T10:00:00.000Z",
          updated_at: "2026-12-01T10:00:00.000Z", deleted_at: null, type: "expense", source: null,
          is_recurring: false, recurrence_rule: null, bank_account_id: null, account_id: null, provider: null,
          provider_transaction_id: null, provider_fields: null, user_overrides: null, analytics_class: null,
          classification_source: null, privacy_scope: "full",
        },
        error: null,
      };
    }
    if (request.name === "expense_split_groups") {
      return {
        data: {
          id: GROUP, expense_id: EXPENSE, household_id: HOME, payer_user_id: B, split_type: "amount",
          currency: "EUR", total_amount_cents: total, description: "Dinner", created_at: "2026-12-01T10:00:00.000Z",
          expense_split_lines: STORED.map(({ user_id }, index) => ({
            user_id, amount_cents: index === 0 ? total : 0, percentage: null, shares: null, is_settled: false,
            created_at: "2026-12-01T10:00:00.000Z",
          })),
        },
        error: null,
      };
    }
    if (request.name === "household_members") return { data: request.single ? STORED[1] : STORED, error: null };
    if (request.name === "households") return { data: { id: HOME, type: "shared", owner_id: C }, error: null };
    if (request.kind === "rpc" && request.name.startsWith("households_commit_")) {
      return { data: { split_group_id: GROUP }, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: {
      SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key",
      SUPABASE_ANON_KEY: "anon-key", INTERNAL_SERVICE_SECRET: "test-internal-key",
    },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const { status, body } = await fn.send({
    expenseId: EXPENSE, userId: B, updates: {}, reSplitRequested: true,
    splitUpdate: {
      splitType,
      memberSplits: SENT.map((userId) => ({
        userId, ...(parts ? { [splitType]: parts[[A, B, C].indexOf(userId)] } : {}),
      })),
    },
  }, { Authorization: "Bearer user-token" });
  const [commit] = db.requests.filter((request) => request.kind === "rpc" && request.name.startsWith("households_commit_"));
  assert.ok(commit, `${status} ${JSON.stringify(body)}`);
  return [A, B, C].map((id) => commit.args.p_lines.find((line) => line.user_id === id)?.amount_cents);
}

/** The same split of a new entry. */
async function newSplit(total, splitType, parts) {
  const { buildHouseholdSplitRecords } = await loadModule("shared/household-auto-split.ts", {}).then((module) => module.exports ?? module);
  const result = buildHouseholdSplitRecords({
    householdId: HOME, transactionId: EXPENSE, payerUserId: B, amountCents: total, currency: "EUR", description: null,
    members: STORED,
    customSplits: {
      splitType,
      memberSplits: SENT.map((userId) => ({ userId, ...(parts ? { [splitType]: parts[[A, B, C].indexOf(userId)] } : {}) })),
    },
  });
  assert.equal(result.ok, true, result.error);
  return [A, B, C].map((id) => result.lines.find((line) => line.user_id === id)?.amount_cents);
}

const CASES = [
  ["equal", null, 1000, [334, 333, 333]],
  ["equal", null, 5, [3, 1, 1]],
  ["percentage", [30, 30, 40], 1000, [300, 300, 400]],
  ["percentage", [30, 30, 40], 5, [2, 1, 2]],
  ["shares", [2, 2, 1], 1000, [400, 400, 200]],
  ["shares", [2, 2, 1], 6, [3, 2, 1]],
  // Typed amounts one cent away from the total.
  ["amount", [3.33, 3.33, 3.33], 1000, [333, 333, 334]],
];

for (const [splitType, parts, total, expected] of CASES) {
  test(`${total} cents, ${splitType}${parts ? ` ${parts.join(" / ")}` : ""}`, async () => {
    assert.deepEqual(await newSplit(total, splitType, parts), expected, "a new split");
    assert.deepEqual(await reSplit(total, splitType, parts), expected, "a changed split");
  });
}
