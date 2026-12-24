// A payer who is not a member of the Space is refused (release audit L-7).
// The split builder used to take the Space's first member instead, without a
// word: someone else was recorded as having paid. These run the real
// save-expense and update-expense handlers against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const LEFT = "99999999-9999-4999-8999-999999999999";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const SPACE = "44444444-4444-4444-8444-444444444444";
const created = "2026-12-01T10:00:00.000Z";
// The first member in the order the database returns them is not the saver.
const members = [{ id: "m2", user_id: OTHER, household_id: SPACE, role: "member" },
  { id: "m1", user_id: USER, household_id: SPACE, role: "owner" }];
const personal = {
  id: EXPENSE, user_id: USER, household_id: null, contact_id: null, split_group_id: null,
  amount_cents: 4000, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null,
  category: "groceries", date: "2026-12-01", created_at: created, updated_at: created, deleted_at: null,
  type: "expense", source: null, is_recurring: false, recurrence_rule: null, bank_account_id: null,
  account_id: null, provider: null, provider_transaction_id: null, provider_fields: null,
  user_overrides: null, analytics_class: null, classification_source: null, privacy_scope: "full",
};

async function call(entry, body) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "household_members") {
      return { data: request.single ? members.find(({ user_id }) => user_id === USER) : members, error: null };
    }
    if (request.name === "households") {
      return { data: { id: SPACE, is_portfolio: false, owner_id: USER, ai_use_default_split: true, ai_default_split_config: null }, error: null };
    }
    if (request.name === "expenses" && request.operation === "select") return { data: entry.startsWith("update") ? personal : null, error: null };
    if (request.kind === "rpc" && request.name.startsWith("households_")) return { data: { split_group_id: "55555555-5555-4555-8555-555555555555", expense: { ...personal, household_id: SPACE } }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule(entry, {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key", SUPABASE_ANON_KEY: "anon-key",
      INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} } },
  });
  const reply = await fn.send(body, { Authorization: "Bearer user-token" });
  const writes = JSON.parse(JSON.stringify(db.requests.filter((request) => (request.kind === "rpc" && request.name.startsWith("households_"))
    || (request.name === "expenses" && request.operation !== "select"))));
  const payers = writes.map((write) => (write.args ?? write.params ?? write.value)?.p_payer_user_id).filter(Boolean);
  return { status: reply.status, body: reply.body, writes, payers };
}

const save = (payerUserId) => call("save-expense/index.ts", { amount: 40, currency: "EUR", date: "2026-12-01", description: "Dinner",
  category: "groceries", householdId: SPACE, clientCreatedAt: created, ...(payerUserId ? { payerUserId } : {}) });
const moveIntoSpace = (payerUserId) => call("update-expense/index.ts", { expenseId: EXPENSE, userId: USER, householdId: SPACE,
  updates: { household_id: SPACE }, ...(payerUserId ? { payerUserId } : {}) });

for (const [what, send] of [["a new shared expense", save], ["an expense moved into a Space", moveIntoSpace]]) {
  test(`${what} paid by someone who is not in the Space is refused, nothing written`, async () => {
    const refused = await send(LEFT);
    assert.deepEqual([refused.status, refused.body.code, refused.body.error, refused.payers],
      [400, "VALIDATION_ERROR", "Payer must be a current household member", []], JSON.stringify(refused.body));
    assert.deepEqual(refused.writes, []);
  });

  test(`${what} paid by a member, or by nobody named, is saved with that payer`, async () => {
    const named = await send(OTHER);
    assert.deepEqual([named.status, named.payers], [200, [OTHER]], JSON.stringify(named.body));
    const unnamed = await send(null);
    assert.deepEqual([unnamed.status, unnamed.payers], [200, [USER]], JSON.stringify(unnamed.body));
  });
}
