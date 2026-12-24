// Another member's expense moves only into a Space that member is in (owner
// decision on release audit Q-22). A Space owner or admin may edit another
// member's expense, and could move it into a Space of their own where the
// person who recorded it can no longer see or change it. Moving to Personal
// and every other move stay as they were. These run the real update-expense
// and update-transactions-batch handlers against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterValue, loadModule, scriptedSupabase } from "./verify-harness.mjs";

const OWNER = "11111111-1111-4111-8111-111111111111";
const CREATOR = "33333333-3333-4333-8333-333333333333";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const SPACE = "44444444-4444-4444-8444-444444444444";
const TARGET = "66666666-6666-4666-8666-666666666666";
const created = "2026-12-01T10:00:00.000Z";
const stored = (creator) => ({
  id: EXPENSE, user_id: creator, household_id: SPACE, contact_id: null, split_group_id: null,
  amount_cents: 4000, currency: "EUR", raw_text: "Dinner", merchant: null, merchant_id: null,
  category: "groceries", date: "2026-12-01", created_at: created, updated_at: created, deleted_at: null,
  type: "expense", source: null, is_recurring: false, recurrence_rule: null, bank_account_id: null,
  account_id: null, provider: null, provider_transaction_id: null, provider_fields: null,
  user_overrides: null, analytics_class: null, classification_source: null, privacy_scope: "full",
});

/** `spaces` is { [space]: { [user]: role } }; `failing` is a Space whose member reads fail. */
function database(spaces, creator, failing = null) {
  return scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: OWNER } }, error: null };
    if (request.name === "household_members") {
      const space = filterValue(request, "household_id");
      if (space === failing) return { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
      const named = filterValue(request, "user_id") ?? request.filters.find(([method, column]) => method === "in" && column === "user_id")?.[2];
      const members = Object.entries(spaces[space] ?? {}).map(([user_id, role]) => ({ id: `${space}:${user_id}`, user_id, household_id: space, role }))
        .filter(({ user_id }) => named === undefined || [named].flat().includes(user_id));
      return { data: request.single ? members[0] ?? null : members, error: null };
    }
    if (request.name === "households") return { data: { id: filterValue(request, "id"), is_portfolio: false, owner_id: OWNER, ai_use_default_split: false }, error: null };
    if (request.name === "expenses" && request.operation === "select") {
      // update-expense reads the row; the batch asks whose rows these are.
      return { data: request.single ? stored(creator) : creator === OWNER ? [] : [{ id: EXPENSE, user_id: creator }], error: null };
    }
    if (request.name === "expenses") return { data: { ...stored(creator), ...request.value }, error: null };
    if (request.kind === "rpc" && request.name === "bulk_update_transactions") return { data: [{ ...stored(creator), household_id: TARGET }], error: null };
    if (request.kind === "rpc" && request.name.startsWith("households_")) return { data: { split_group_id: null, expense: stored(creator) }, error: null };
    return { data: request.single ? null : [], error: null };
  });
}

async function send(entry, body, { creator = CREATOR, creatorInTarget = false, failing = null } = {}) {
  const db = database({ [SPACE]: { [OWNER]: "owner", [CREATOR]: "member" },
    [TARGET]: { [OWNER]: "member", ...(creatorInTarget ? { [CREATOR]: "member" } : {}) } }, creator, failing);
  const fn = await loadModule(entry, {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key", SUPABASE_ANON_KEY: "anon-key",
      INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {}, reportEdgeFunctionErrorInBackground: () => {},
        withEdgeErrorReporting: (_name, handler) => handler } },
  });
  const reply = await fn.send(body, { Authorization: "Bearer user-token" });
  const writes = db.requests.filter((request) => request.kind === "rpc" || (request.name === "expenses" && request.operation !== "select"));
  return { status: reply.status, body: reply.body, writes: writes.length };
}

const single = (target, options) => send("update-expense/index.ts",
  { expenseId: EXPENSE, userId: OWNER, updates: { household_id: target } }, options);
const batch = (target, options) => send("update-transactions-batch/index.ts",
  { transactionIds: [EXPENSE], householdId: SPACE, updates: { household_id: target } }, options);

for (const [what, move, code] of [["one expense", single, "VALIDATION_ERROR"], ["a batch", batch, "REJECTED"]]) {
  test(`${what}: an owner cannot move another member's expense into a Space that member is not in`, async () => {
    const refused = await move(TARGET);
    assert.deepEqual([refused.status, refused.body.code, refused.body.reason, refused.writes],
      [400, code, "CREATOR_NOT_IN_TARGET_SPACE", 0], JSON.stringify(refused.body));
    assert.equal(refused.body.error, "The person who added this expense is not a member of that Space");
  });

  test(`${what}: the move is made when that member is in the Space, when it is the owner's own expense, and to Personal`, async () => {
    for (const [target, options] of [[TARGET, { creatorInTarget: true }], [TARGET, { creator: OWNER }], [null, {}]]) {
      const moved = await move(target, options);
      assert.equal(moved.status, 200, JSON.stringify([target, options, moved.body]));
      assert.ok(moved.writes > 0, JSON.stringify([target, options]));
    }
  });

  test(`${what}: a failed read of the Space's members can be retried, and nothing is written`, async () => {
    const failed = await move(TARGET, { creatorInTarget: true, failing: TARGET });
    assert.ok(failed.status >= 500, JSON.stringify(failed));
    assert.equal(failed.writes, 0);
  });
}
