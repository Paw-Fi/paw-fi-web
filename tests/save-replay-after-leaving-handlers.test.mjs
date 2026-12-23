// save-expense and save-income, with the real Edge Function source: a keyed
// save that has no receipt may still have been stored, by
// save-transactions-batch under the same key (Mobile queues a save and sends
// it through both). After the caller left the Space it answers
// SAVED_NOT_ACCESSIBLE, never UNAUTHORIZED, which offers to save it again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "77777777-7777-4777-8777-777777777777";
const SPACE = "22222222-2222-4222-8222-222222222222";
const TOKEN = "user-token";
const KEY = "mobile:save-1";

async function replay(name, { rows = [], key = KEY, readError = null } = {}) {
  const writes = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.operation !== "select") writes.push(q.table);
      if (q.table === "expenses") {
        if (readError) return { data: null, error: readError };
        const found = rows.filter((row) =>
          Object.entries(q.filters).every(([column, value]) => (row[column] ?? null) === value));
        return { data: found.map(({ id }) => ({ id })), error: null };
      }
      return undefined;
    },
    rpc: (rpcName) => {
      if (rpcName === "lookup_transaction_save_v1") return { data: { outcome: "missing" }, error: null };
      if (rpcName.startsWith("create_")) writes.push(rpcName);
      return { data: null, error: null };
    },
  });
  const { send } = await loadHandler(`${name}/index.ts`, {
    client,
    stubs: { "shared/household-expense-notifications.ts": {} },
  });
  const { status, body } = await send({
    amount: 12.5, category: "groceries", currency: "EUR", date: "2026-12-01",
    clientCreatedAt: "2026-12-01T12:00:00+00:00", householdId: SPACE,
    ...(key ? { idempotencyKey: key } : {}),
  }, sessionHeaders(TOKEN));
  assert.deepEqual(writes, [], "a refused save writes nothing");
  return { status, body };
}

for (const name of ["save-expense", "save-income"]) {
  test(`${name}: a save the batch endpoint stored is told apart from one never stored`, async () => {
    for (const row of [
      { id: "row", user_id: USER, idempotency_key: KEY },
      { id: "row", user_id: USER, import_request_key: KEY },
      // Deleted since: it was stored all the same.
      { id: "row", user_id: USER, import_request_key: KEY, deleted_at: "2026-12-02T00:00:00Z" },
    ]) {
      assert.deepEqual(await replay(name, { rows: [row] }), {
        status: 403,
        body: {
          success: false,
          code: "SAVED_NOT_ACCESSIBLE",
          error: "This was already saved in a Space you can no longer access.",
        },
      });
    }
    for (const options of [
      {},
      { rows: [{ id: "row", user_id: OTHER, idempotency_key: KEY }] },
      { rows: [{ id: "row", user_id: USER, idempotency_key: "another" }] },
      { rows: [{ id: "row", user_id: USER, idempotency_key: null }], key: null },
    ]) {
      const { status, body } = await replay(name, options);
      assert.deepEqual([status, body.code], [403, "UNAUTHORIZED"], JSON.stringify(options));
    }
    const failed = await replay(name, { readError: { code: "57014", message: "timeout" } });
    assert.deepEqual([failed.status, failed.body.code], [500, "SERVER_ERROR"]);
  });
}
