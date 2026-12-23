// An amount edit of a Space split (a series template or an ordinary shared
// expense) whose split has a settled line can never apply: the split would no
// longer match what was paid. update-expense answered it with 500, which
// installed apps retry forever; it is a final 400 VALIDATION_ERROR, the answer
// released apps already cancel a queued edit on (Mobile 6.0.0+, Desktop).
// These run the real handler against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const SPACE = "44444444-4444-4444-8444-444444444444";
const GROUP = "55555555-5555-4555-8555-555555555555";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};

const storedExpense = (isRecurring) => ({
  id: EXPENSE, user_id: USER, household_id: SPACE, contact_id: null, split_group_id: GROUP,
  amount_cents: 4000, currency: "EUR", raw_text: "Insurance", merchant: null, merchant_id: null,
  category: "insurance", date: "2026-12-01", created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z", deleted_at: null, type: "expense", source: null,
  is_recurring: isRecurring,
  recurrence_rule: isRecurring ? { frequency: "monthly", interval: 1, anchor_date: "2026-12-01" } : null,
  bank_account_id: null, account_id: null, provider: null, provider_transaction_id: null,
  provider_fields: null, user_overrides: null, analytics_class: null, classification_source: null,
  privacy_scope: "full",
});

const splitGroup = (settled, payer = USER) => ({
  id: GROUP, expense_id: EXPENSE, household_id: SPACE, payer_user_id: payer, split_type: "equal",
  currency: "EUR", total_amount_cents: 4000, description: "Insurance",
  created_at: "2026-12-01T10:00:00.000Z",
  expense_split_lines: [
    { user_id: USER, amount_cents: 2000, percentage: null, shares: null, is_settled: false,
      created_at: "2026-12-01T10:00:00.000Z" },
    { user_id: OTHER, amount_cents: 2000, percentage: null, shares: null, is_settled: settled,
      created_at: "2026-12-01T10:00:00.000Z" },
  ],
});

async function editAmount({ isRecurring, settledLine, rpcError = null, request = null, payer }) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "table" && request.name === "expenses") {
      return { data: storedExpense(isRecurring), error: null };
    }
    if (request.kind === "table" && request.name === "expense_split_groups") {
      return { data: splitGroup(settledLine, payer), error: null };
    }
    if (request.kind === "table" && request.name === "household_members") {
      const members = [
        { user_id: USER, household_id: SPACE, role: "owner" },
        { user_id: OTHER, household_id: SPACE, role: "member" },
      ];
      return { data: request.single ? members[0] : members, error: null };
    }
    if (request.kind === "table" && request.name === "households") {
      return { data: { id: SPACE, type: "shared", owner_id: USER }, error: null };
    }
    if (request.kind === "rpc" && (request.name.startsWith("households_commit_")
      || request.name === "households_remove_expense_split_with_patch_v3")) {
      return rpcError
        ? { data: null, error: { code: "P0001", message: rpcError } }
        : { data: { split_group_id: GROUP }, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const body = request ?? { expenseId: EXPENSE, userId: USER, updates: { amount_cents: 4400 } };
  const result = await fn.send(body, {
    Authorization: "Bearer user-token",
  });
  const commits = db.requests.filter((request) => request.kind === "rpc"
    && (request.name.startsWith("households_commit_") || request.name.startsWith("households_remove_")));
  const expenseWrites = db.requests.filter((request) => request.name === "expenses" && request.operation !== "select");
  return { ...result, commits, expenseWrites, trips: db.trips() };
}

for (const [label, isRecurring] of [["a series template", true], ["an ordinary Space expense", false]]) {
  test(`an amount edit of ${label} with a settled split line is a final 400, nothing written`, async () => {
    const result = await editAmount({ isRecurring, settledLine: true });
    assert.equal(result.status, 400, JSON.stringify({ body: result.body, trips: result.trips }));
    assert.deepEqual(result.body, {
      success: false,
      error: "Cannot change splits after any lines have been settled",
      code: "VALIDATION_ERROR",
      // The machine reason clients read.
      reason: "SPLIT_LINES_SETTLED",
    });
    assert.deepEqual(result.commits, []);
    assert.deepEqual(result.expenseWrites, []);
  });

  test(`a line settled after ${label} was read: the split write's refusal is the same final 400`, async () => {
    const result = await editAmount({
      isRecurring,
      settledLine: false,
      rpcError: "settlement_split_group_with_settled_lines_is_immutable",
    });
    assert.equal(result.status, 400, JSON.stringify({ body: result.body, trips: result.trips }));
    assert.equal(result.body.code, "VALIDATION_ERROR");
    assert.equal(result.body.error, "Cannot change splits after any lines have been settled");
    assert.equal(result.body.reason, "SPLIT_LINES_SETTLED");
    assert.deepEqual(result.commits.map(({ name }) => name), [
      isRecurring ? "households_commit_recurring_template_split_v1" : "households_commit_expense_split_write_with_patch_v3",
    ]);
  });
}

for (const [label, request, payer] of [
  ["a new amount", { updates: { amount_cents: 4400 } }, null],
  ["a new split", { updates: { raw_text: "Insurance" }, reSplitRequested: true,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: USER, amount: 30 }, { userId: OTHER, amount: 10 }] } }, null],
  ["a named payer", { updates: { payer_user_id: OTHER }, reSplitRequested: true,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: USER, amount: 30 }, { userId: OTHER, amount: 10 }] } }, OTHER],
]) {
  test(`a series whose payer left the Space (no payer stored) takes ${label}`, async () => {
    const result = await editAmount({ isRecurring: true, settledLine: false, payer: null,
      request: { expenseId: EXPENSE, userId: USER, ...request } });
    assert.equal(result.status, 200, JSON.stringify({ body: result.body, trips: result.trips }));
    assert.deepEqual(result.commits.map(({ name, args }) => [name, args.p_payer_user_id]),
      [["households_commit_recurring_template_split_v1", payer]]);
  });
}

const SETTLED_SPLIT_MOVE = "Cannot move split expenses after any lines have been settled";

test("an explicit re-split of a split with a settled line is the same final 400 with its reason", async () => {
  const result = await editAmount({
    isRecurring: false,
    settledLine: true,
    request: {
      expenseId: EXPENSE,
      userId: USER,
      updates: { raw_text: "Insurance" },
      reSplitRequested: true,
      splitUpdate: { memberSplits: [{ userId: USER, amount: 30 }, { userId: OTHER, amount: 10 }] },
    },
  });
  assert.equal(result.status, 400, JSON.stringify({ body: result.body, trips: result.trips }));
  assert.deepEqual(result.body, {
    success: false,
    error: "Cannot change splits after any lines have been settled",
    code: "VALIDATION_ERROR",
    reason: "SPLIT_LINES_SETTLED",
  });
  assert.deepEqual(result.commits, []);
  assert.deepEqual(result.expenseWrites, []);
});

test("moving a split with a settled line to Personal is a final 400 with its reason", async () => {
  const result = await editAmount({
    isRecurring: false,
    settledLine: true,
    request: { expenseId: EXPENSE, userId: USER, updates: { household_id: null } },
  });
  assert.equal(result.status, 400, JSON.stringify({ body: result.body, trips: result.trips }));
  assert.deepEqual(result.body, {
    success: false,
    error: SETTLED_SPLIT_MOVE,
    code: "VALIDATION_ERROR",
    reason: "SPLIT_LINES_SETTLED",
  });
  assert.deepEqual(result.commits, []);
  assert.deepEqual(result.expenseWrites, []);
});

test("a payment recorded after the move was read: the split removal's refusal has the same reason", async () => {
  const result = await editAmount({
    isRecurring: false,
    settledLine: false,
    rpcError: "settlement_split_group_with_payments_cannot_be_removed",
    request: { expenseId: EXPENSE, userId: USER, updates: { household_id: null } },
  });
  assert.equal(result.status, 400, JSON.stringify({ body: result.body, trips: result.trips }));
  assert.deepEqual(result.body, {
    success: false,
    error: SETTLED_SPLIT_MOVE,
    code: "VALIDATION_ERROR",
    reason: "SPLIT_LINES_SETTLED",
  });
  assert.deepEqual(result.commits.map(({ name }) => name), ["households_remove_expense_split_with_patch_v3"]);
});
