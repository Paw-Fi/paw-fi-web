// save-transactions-batch, with the real Edge Function source: a batch sent
// again after its first reply was lost. A row the user deleted meanwhile keeps
// its key: it is answered as already saved, never as a failure, and the other
// rows of the batch are saved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, settle, SUPABASE_JS } from "./verify-harness.mjs";

const OWNER = "00000000-0000-4000-8000-000000000001";
const LIVE = "00000000-0000-4000-8000-000000000900";
const DELETED = "00000000-0000-4000-8000-000000000901";
const DELETED_AT = "2026-12-20T00:00:00Z";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "deleted-replay-key",
};
const STORED = [
  { id: DELETED, import_request_key: "deleted", deleted_at: DELETED_AT },
  { id: LIVE, import_request_key: "live", deleted_at: null },
];

// `raced`: the rows are stored only after the batch read its keys.
async function resend({ raced = false, lookupError = null } = {}) {
  const inserted = [];
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: OWNER } }, error: null };
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "users") return { data: { full_name: "Ana" }, error: null };
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: OWNER, preferred_currency: "EUR" }, error: null };
    if (request.name === "expenses" && request.operation === "select") {
      const filters = request.filters ?? [];
      const liveOnly = filters.some(([method, column]) => method === "is" && column === "deleted_at");
      const keys = filters.filter(([, column]) => column === "import_request_key").flatMap(([, , value]) => value);
      const rows = STORED.filter((row) => keys.includes(row.import_request_key) && !(liveOnly && row.deleted_at));
      if (request.single) return lookupError ? { data: null, error: lookupError } : { data: rows[0] ?? null, error: null };
      return raced ? { data: [], error: null, count: 0 } : { data: rows, error: null, count: rows.length };
    }
    if (request.name === "expenses" && request.operation === "insert") {
      if (STORED.some((row) => row.import_request_key === request.value.import_request_key))
        return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      inserted.push(request.value.import_request_key);
      return { data: { ...request.value, id: "new-row" }, error: null };
    }
    if (request.operation === "select") return { data: request.single ? null : [], error: null, count: 0 };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const { results } = await f.exports.saveTransactionsBatchInternal(
    new Request("https://example.invalid/save-transactions-batch", {
      method: "POST", headers: { Authorization: "Bearer session" },
    }),
    { transactions: ["deleted", "live", "new"].map((idempotencyKey) => ({
      type: "expense", amount: 12, currency: "EUR", date: "2026-12-16", category: "groceries", accountId: null, idempotencyKey,
    })) },
  );
  await settle();
  return {
    inserted,
    rows: JSON.parse(JSON.stringify(results)).sort((a, b) => a.index - b.index)
      .map(({ id, success, duplicate, duplicateKind }) => [id, success, duplicate === true ? duplicateKind : "-"]),
  };
}

const ANSWER = { inserted: ["new"], rows: [[DELETED, false, "request"], [LIVE, false, "request"], ["new-row", true, "-"]] };

test("a row deleted since is answered as already saved and the rest of the batch is saved", async () => {
  assert.deepEqual(await resend(), ANSWER);
});

test("the same when an earlier attempt stored the rows while this one ran", async () => {
  assert.deepEqual(await resend({ raced: true }), ANSWER);
});

test("a stored row that cannot be read is a failed row, never a replay", async () => {
  const { rows } = await resend({ raced: true, lookupError: { code: "57014", message: "timeout" } });
  assert.deepEqual(rows, [["", false, "-"], ["", false, "-"], ["new-row", true, "-"]]);
});
