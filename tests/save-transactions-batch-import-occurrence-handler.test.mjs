// save-transactions-batch, with the real Edge Function source: a file import
// skips a row as a duplicate only per occurrence of rows stored elsewhere. A
// row this same request already stored (a resend after a lost reply, or the
// part an earlier attempt managed) is its request replay; it must not also
// count as a stored duplicate of the identical rows next to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, settle, SUPABASE_JS } from "./verify-harness.mjs";

const OWNER = "00000000-0000-4000-8000-000000000001";
const STORED = "00000000-0000-4000-8000-000000000900";
const JOB = "00000000-0000-4000-8000-000000000777";
const LEASE = "00000000-0000-4000-8000-000000000778";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "occurrence-internal-key",
};
const inValues = (request, column) =>
  request.filters.find(([method, name]) => method === "in" && name === column)?.[2] ?? [];

async function resend(body, headers) {
  let next = 500;
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: OWNER } }, error: null };
    if (request.kind === "rpc" && request.name === "file_import_existing_keys") {
      // The first row was stored by an earlier attempt; it is also the one
      // stored row with this semantic key.
      return {
        data: [
          { request_key: request.args.p_request_keys[0], existing_id: STORED, semantic_key: null, occurrences: 1 },
          { request_key: null, existing_id: null, semantic_key: request.args.p_semantic_keys[0], occurrences: 1 },
        ],
        error: null,
      };
    }
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "users") return { data: { full_name: "Ana" }, error: null };
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: OWNER, preferred_currency: "KRW" }, error: null };
    if (request.name === "expenses" && request.operation === "select") {
      const requestKeys = inValues(request, "import_request_key");
      if (requestKeys.length) return { data: [{ id: STORED, import_request_key: requestKeys[0] }], error: null };
      const semanticKeys = inValues(request, "import_semantic_key");
      if (semanticKeys.length) return { data: [{ import_semantic_key: semanticKeys[0] }], error: null };
    }
    if (request.name === "expenses" && request.operation === "insert") {
      const row = { ...request.value, id: `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}` };
      return { data: request.single ? row : [row], error: null };
    }
    if (request.operation === "select") return { data: request.single ? null : [], error: null, count: 0 };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.exports.saveTransactionsBatchInternal(
    new Request("https://example.invalid/save-transactions-batch", { method: "POST", headers }),
    body,
  );
  await settle();
  return JSON.parse(JSON.stringify(result.results))
    .map(({ index, success, duplicate, duplicateKind }) => [index, success, duplicate === true ? duplicateKind : "-"])
    .sort(([a], [b]) => a - b);
}

const ride = {
  type: "expense", amount: 1400, currency: "KRW", date: "2026-12-16", category: "uncategorized",
  description: "지하철", accountId: null, clientCreatedAt: "2026-12-16T03:00:00.000Z", isRecurring: false,
};

test("a resent import request saves the identical row its first attempt did not", async () => {
  const verdicts = await resend({
    debugTraceId: "import-1-00000000:0-2", manualImportMode: true, skipSemanticDuplicates: true,
    transactions: [ride, ride],
  }, { Authorization: "Bearer session" });
  assert.deepEqual(verdicts, [[0, false, "request"], [1, true, "-"]]);
});

test("the import worker's resent group saves the identical row its first attempt did not", async () => {
  const verdicts = await resend({
    userId: OWNER, manualImportMode: true, fileImportLease: LEASE, skipSemanticDuplicates: true,
    transactions: [0, 1].map((index) => ({ ...ride, idempotencyKey: `file-import-v1:${JOB}:${index}` })),
  }, { Authorization: "Bearer service", "X-Moneko-Internal-Key": env.INTERNAL_SERVICE_SECRET });
  assert.deepEqual(verdicts, [[0, false, "request"], [1, true, "-"]]);
});
