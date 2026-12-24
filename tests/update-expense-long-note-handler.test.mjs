// A transaction whose note is already longer than 1,000 characters stays
// editable (release audit L-11). Creating has no note limit, editing refuses
// more than 1,000 characters, and Desktop resends the note with every edit:
// such a row could not be changed at all. An edit that does not make an
// already longer note longer is accepted; the limit for everything else is
// unchanged. These run the real update-expense handler on a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const created = "2026-12-01T10:00:00.000Z";
// Not only Latin letters: the limit counts what is stored, in any script.
const note = (length) => "บันทึก메모заметка".repeat(200).slice(0, length);
const row = (raw_text, user_id = USER) => ({
  id: EXPENSE, user_id, household_id: null, contact_id: null, split_group_id: null,
  amount_cents: 4000, currency: "EUR", raw_text, merchant: null, merchant_id: null,
  category: "groceries", date: "2026-12-01", created_at: created, updated_at: created, deleted_at: null,
  type: "expense", source: null, is_recurring: false, recurrence_rule: null, bank_account_id: null,
  account_id: null, provider: null, provider_transaction_id: null, provider_fields: null,
  user_overrides: null, analytics_class: null, classification_source: null, privacy_scope: "full",
});

async function edit(stored, updates) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "expenses" && request.operation === "select") return { data: stored, error: null };
    if (request.name === "expenses") return { data: { ...stored, ...request.value }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key",
      SUPABASE_ANON_KEY: "anon-key", INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const reply = await fn.send({ expenseId: EXPENSE, userId: USER, updates }, { Authorization: "Bearer user-token" });
  const write = db.requests.find(({ name, operation }) => name === "expenses" && operation === "update")?.value;
  return { status: reply.status, code: reply.body.code, write: write && JSON.parse(JSON.stringify(write)) };
}

test("a row with a longer note can be edited when the note is resent unchanged (as Desktop does) or shortened", async () => {
  const long = note(1500);
  const resent = await edit(row(long), { amount_cents: 4200, category: "entertainment", raw_text: long, merchant: null });
  assert.deepEqual([resent.status, resent.write?.amount_cents, resent.write?.raw_text], [200, 4200, long]);
  const shorter = await edit(row(long), { raw_text: note(1200) });
  assert.deepEqual([shorter.status, shorter.write?.raw_text], [200, note(1200)]);
  const short = await edit(row(long), { raw_text: "Dinner" });
  assert.deepEqual([short.status, short.write?.raw_text], [200, "Dinner"]);
});

test("a note cannot be made longer than 1,000 characters, and a longer one cannot grow", async () => {
  for (const [stored, sent] of [[note(1500), note(1501)], ["Dinner", note(1001)], [null, note(1001)], [note(1000), note(1001)]]) {
    const refused = await edit(row(stored), { raw_text: sent });
    assert.deepEqual([refused.status, refused.code, refused.write], [400, "VALIDATION_ERROR", undefined],
      JSON.stringify([stored?.length, sent.length]));
  }
  const atLimit = await edit(row("Dinner"), { raw_text: note(1000) });
  assert.deepEqual([atLimit.status, atLimit.write?.raw_text.length], [200, 1000]);
});

test("someone who may not edit the row gets the same refusal whatever the note", async () => {
  for (const sent of [note(1400), note(1600), "Dinner"]) {
    const refused = await edit(row(note(1500), OTHER), { raw_text: sent });
    assert.deepEqual([refused.status, refused.code, refused.write], [403, "UNAUTHORIZED", undefined], String(sent.length));
  }
});
