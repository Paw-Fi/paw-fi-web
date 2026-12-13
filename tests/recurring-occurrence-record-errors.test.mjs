// Recording a recurring payment that hits a unique violation can never
// succeed on retry, yet confirm-recurring-occurrence and
// save-recurring-occurrence-override answered it as a retryable 503, so
// mobile and desktop retried it forever. It is now a terminal 400 with an
// OCCURRENCE_ code, the response both apps already treat as final; transient
// database failures stay retryable. These run the real handlers against a
// scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SERIES = "66666666-6666-4666-8666-666666666666";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};
const endpoints = {
  "confirm-recurring-occurrence/index.ts": {},
  "save-recurring-occurrence-override/index.ts": { idempotencyKey: "override-1" },
};

async function record(entry, rpcError) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: null, error: rpcError };
    throw new Error(`Unexpected request ${request.kind} ${request.name}`);
  });
  const fn = await loadModule(entry, {
    env,
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient } },
  });
  return fn.send({
    recurringId: SERIES,
    scheduledOccurrenceDate: "2026-01-15",
    paidDate: "2026-01-15",
    amount: 100,
    ...endpoints[entry],
  }, { Authorization: "Bearer user-token" });
}

const uniqueViolation = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "idx_expenses_import_request_key"',
};

test("a unique violation while recording a payment is a terminal rejection", async () => {
  for (const entry of Object.keys(endpoints)) {
    const result = await record(entry, uniqueViolation);
    assert.equal(result.status, 400, `${entry}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.success, false);
    assert.equal(result.body.code, "OCCURRENCE_DUPLICATE_RECORD");
  }
});

test("transient database failures stay retryable", async () => {
  for (const entry of Object.keys(endpoints)) {
    for (const code of ["40001", "40P01", "57014", "PGRST202"]) {
      const result = await record(entry, { code, message: "transient" });
      assert.equal(result.status, 503, `${entry} ${code}`);
      assert.equal(result.body.code, "SERVER_ERROR");
    }
  }
});

test("the RPC's own domain rejections are unchanged", async () => {
  for (const entry of Object.keys(endpoints)) {
    const result = await record(entry, { code: "P0001", message: "OCCURRENCE_CONFLICT" });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "OCCURRENCE_CONFLICT");
  }
});
