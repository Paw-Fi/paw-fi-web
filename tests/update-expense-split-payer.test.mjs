// B-14: a split that names no payer never makes the editor the payer. These
// run the real handler against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const EDITOR = "11111111-1111-4111-8111-111111111111";
const PAYER = "33333333-3333-4333-8333-333333333333";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const HOME = "44444444-4444-4444-8444-444444444444";
const TRIP = "66666666-6666-4666-8666-666666666666";
const GROUP = "55555555-5555-4555-8555-555555555555";

const stored = (overrides) => ({
  id: EXPENSE, user_id: PAYER, household_id: HOME, contact_id: null, split_group_id: GROUP,
  amount_cents: 6000, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null,
  category: "restaurants", date: "2026-12-01", created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z", deleted_at: null, type: "expense", source: null,
  is_recurring: false, recurrence_rule: null, bank_account_id: null, account_id: null, provider: null,
  provider_transaction_id: null, provider_fields: null, user_overrides: null, analytics_class: null,
  classification_source: null, privacy_scope: "full", ...overrides,
});

const line = (user_id, amount_cents) => ({
  user_id, amount_cents, percentage: null, shares: null, is_settled: false,
  created_at: "2026-12-01T10:00:00.000Z",
});

async function edit(body, expense = {}) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: EDITOR } }, error: null };
    if (request.name === "expenses") return { data: stored(expense), error: null };
    if (request.name === "expense_split_groups") {
      return {
        data: {
          id: GROUP, expense_id: EXPENSE, household_id: HOME, payer_user_id: PAYER, split_type: "equal",
          currency: "EUR", total_amount_cents: 6000, description: "Dinner",
          created_at: "2026-12-01T10:00:00.000Z",
          expense_split_lines: [line(EDITOR, 3000), line(PAYER, 3000)],
        },
        error: null,
      };
    }
    if (request.name === "household_members") {
      const members = [{ user_id: EDITOR, role: "owner" }, { user_id: PAYER, role: "member" }];
      return { data: request.single ? members[0] : members, error: null };
    }
    if (request.name === "households") {
      return { data: { id: HOME, type: "shared", owner_id: EDITOR }, error: null };
    }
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
  const result = await fn.send(
    { expenseId: EXPENSE, userId: EDITOR, ...body },
    { Authorization: "Bearer user-token" },
  );
  const commits = db.requests.filter((request) => request.kind === "rpc"
    && request.name.startsWith("households_commit_"));
  assert.equal(commits.length, 1, JSON.stringify({ body: result.body, trips: db.trips() }));
  return commits[0].args;
}
const payerOf = async (...args) => (await edit(...args)).p_payer_user_id;

const split = {
  splitType: "percentage",
  memberSplits: [{ userId: EDITOR, percentage: 70 }, { userId: PAYER, percentage: 30 }],
};

test("a re-split without a payer keeps the stored payer", async () => {
  assert.equal(await payerOf({ updates: {}, splitUpdate: split }), PAYER);
});

test("a move to another Space with a split and no payer keeps who paid", async () => {
  const move = { updates: { household_id: TRIP }, householdId: TRIP, customSplits: split };
  assert.equal(await payerOf(move), PAYER);
  assert.equal(await payerOf({ ...move, payerUserId: EDITOR }), EDITOR);
});

test("a first split without a payer is paid by whoever added the transaction", async () => {
  const add = { updates: {}, householdId: HOME, customSplits: split };
  assert.equal(await payerOf(add, { split_group_id: null }), PAYER);
});

// B-41: the bots send a new amount and a new split in one edit.
test("a new amount and a re-split are both stored", async () => {
  const both = await edit({
    updates: { amount_cents: 8000 }, splitUpdate: split, reSplitRequested: true,
  });
  assert.equal(both.p_total_amount_cents, 8000);
  assert.deepEqual(
    both.p_lines.map((line) => [line.user_id, line.amount_cents]),
    [[EDITOR, 5600], [PAYER, 2400]],
  );
});
