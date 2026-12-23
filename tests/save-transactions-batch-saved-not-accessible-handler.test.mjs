// save-transactions-batch, with the real Edge Function source: a request for a
// Space the caller has left answers SAVED_NOT_ACCESSIBLE only when every row
// of it is already stored. UNAUTHORIZED keeps meaning "not saved", which the
// apps follow with an offer to save it elsewhere.
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterValue, loadModule, scriptedSupabase, SUPABASE_JS } from "./verify-harness.mjs";

const SPACE = "00000000-0000-4000-8000-000000000100";
const USER = "00000000-0000-4000-8000-000000000001";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "batch-internal-key",
};
const row = (extra) => ({
  type: "expense", amount: 12, currency: "EUR", date: "2026-12-01", category: "groceries", ...extra,
});

async function replayAfterLeaving(body, storedKeys, lookupError = null) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "expenses" && request.operation === "select") {
      if (lookupError) return { data: null, error: lookupError };
      assert.equal(filterValue(request, "user_id"), USER, "only the caller's own rows count");
      // The first row has been deleted since; it was stored all the same.
      const rows = storedKeys.map((key, index) => ({
        id: `row-${index}`, import_request_key: key, deleted_at: index === 0 ? "2026-12-02T00:00:00Z" : null,
      })).filter((stored) => !JSON.stringify(request.filters ?? []).includes("deleted_at") || !stored.deleted_at);
      return { data: rows, count: rows.length, error: null };
    }
    assert.notEqual(request.operation, "insert", "nothing is written");
    return { data: request.single ? null : [], error: null, count: 0 };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const failure = await f.exports.saveTransactionsBatchInternal(
    new Request("https://example.invalid/save-transactions-batch", {
      method: "POST",
      headers: { Authorization: "Bearer session" },
    }),
    { householdId: SPACE, ...body },
  ).then(() => assert.fail("the request must be refused"), (error) => error);
  return [failure.status, failure.code];
}

const STORED = [403, "SAVED_NOT_ACCESSIBLE"];
const NOT_STORED = [403, "UNAUTHORIZED"];

test("every row stored: already saved, whichever way its key was sent", async () => {
  const keyed = { transactions: [row({ idempotencyKey: " a " }), row({ clientMutationId: "b" })] };
  assert.deepEqual(await replayAfterLeaving(keyed, ["a", "b"]), STORED);
  const traced = { debugTraceId: "import-1", transactions: [row(), row()] };
  assert.deepEqual(await replayAfterLeaving(traced, ["import-1:0", "import-1:1"]), STORED);
});

test("no row, only some rows, or a row without a key: not saved", async () => {
  const keyed = { transactions: [row({ idempotencyKey: "a" }), row({ idempotencyKey: "b" })] };
  assert.deepEqual(await replayAfterLeaving(keyed, []), NOT_STORED);
  assert.deepEqual(await replayAfterLeaving(keyed, ["a"]), NOT_STORED);
  const mixed = { transactions: [row({ idempotencyKey: "a" }), row()] };
  assert.deepEqual(await replayAfterLeaving(mixed, ["a"]), NOT_STORED);
});

test("a failed lookup is retryable, never a verdict", async () => {
  const keyed = { transactions: [row({ idempotencyKey: "a" })] };
  assert.deepEqual(
    await replayAfterLeaving(keyed, [], { code: "57014", message: "timeout" }),
    [503, "SERVER_ERROR"],
  );
});
