// update-expense's "prevent future dates" block resolved the caller's
// timezone (reading user_contacts when the request named none) and computed
// today's date, then compared nothing: the comparison was removed in
// 39b66e2b, and saves never refused future dates. The dead block is gone, so
// edits match saves without the extra read. These run the real handler
// against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};

const stored = {
  id: EXPENSE, user_id: USER, household_id: null, contact_id: null, split_group_id: null,
  amount_cents: 1299, currency: "EUR", raw_text: "Lunch", merchant: null, merchant_id: null,
  category: "dining out", date: "2026-12-01", created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z", deleted_at: null, type: "expense", source: null,
  is_recurring: false, recurrence_rule: null, bank_account_id: null, account_id: null,
  provider: null, provider_transaction_id: null, provider_fields: null, user_overrides: null,
  analytics_class: null, classification_source: null, privacy_scope: "full",
};

async function editDate(date, extra = {}) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "table" && request.name === "expenses") {
      return request.operation === "update"
        ? { data: { ...stored, ...request.value }, error: null }
        : { data: stored, error: null };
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
  const result = await fn.send({ expenseId: EXPENSE, userId: USER, updates: { date }, ...extra }, {
    Authorization: "Bearer user-token",
  });
  const writes = db.requests
    .filter((request) => request.name === "expenses" && request.operation === "update")
    .map((request) => request.value.date);
  const contactReads = db.requests.filter((request) => request.name === "user_contacts").length;
  return { ...result, writes, contactReads };
}

test("a date edit applies without resolving the caller's timezone", async () => {
  const result = await editDate("2026-12-05");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.writes, ["2026-12-05"]);
  assert.equal(result.contactReads, 0);
});

test("a future date is accepted on edit, as on save", async () => {
  const result = await editDate("2099-01-01", { clientTimezoneOffsetMinutes: 480 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.writes, ["2099-01-01"]);
});
