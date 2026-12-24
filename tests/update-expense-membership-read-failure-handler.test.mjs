// A failed read of the editor's Space membership is not "no permission"
// (release audit L-9). update-expense ignored the read's error, found no
// membership and answered 403 UNAUTHORIZED, which both apps treat as final:
// they cancelled the queued edit for good. It is a server error the apps
// retry. This runs the real handler against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const SPACE = "44444444-4444-4444-8444-444444444444";
const created = "2026-12-01T10:00:00.000Z";
const stored = {
  id: EXPENSE, user_id: USER, household_id: SPACE, contact_id: null, split_group_id: null,
  amount_cents: 4000, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null,
  category: "groceries", date: "2026-12-01", created_at: created, updated_at: created, deleted_at: null,
  type: "expense", source: null, is_recurring: false, recurrence_rule: null, bank_account_id: null,
  account_id: null, provider: null, provider_transaction_id: null, provider_fields: null,
  user_overrides: null, analytics_class: null, classification_source: null, privacy_scope: "full",
};

async function edit(membership) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "household_members") return membership;
    if (request.name === "households") return { data: { id: SPACE, is_portfolio: false, owner_id: USER }, error: null };
    if (request.name === "expenses" && request.operation === "select") return { data: stored, error: null };
    if (request.name === "expenses") return { data: { ...stored, ...request.value }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key", SUPABASE_ANON_KEY: "anon-key",
      INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} } },
  });
  const reply = await fn.send({ expenseId: EXPENSE, userId: USER, updates: { raw_text: "Dinner with friends" } },
    { Authorization: "Bearer user-token" });
  const writes = db.requests.filter((request) => request.kind === "rpc" || (request.name === "expenses" && request.operation !== "select"));
  return { status: reply.status, code: reply.body.code, writes: writes.length };
}

test("a failed membership read is a server error the apps retry, not a final refusal", async () => {
  const failed = await edit({ data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } });
  assert.deepEqual(failed, { status: 500, code: "SERVER_ERROR", writes: 0 });
});

test("someone who is not a member is still refused for good, and a member's edit is saved", async () => {
  assert.deepEqual(await edit({ data: null, error: null }), { status: 403, code: "UNAUTHORIZED", writes: 0 });
  const saved = await edit({ data: { user_id: USER, role: "member" }, error: null });
  assert.equal(saved.status, 200);
  assert.ok(saved.writes > 0);
});
