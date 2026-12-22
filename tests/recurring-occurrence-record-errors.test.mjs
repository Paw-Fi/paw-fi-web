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

// Owner decision 2026-12-22: only the creator, the Space owner or a Space
// admin stops, replaces or deletes another member's Shared-Space series or
// sets its future amount. The refusal is final, never a retryable 503.
//
// Installed mobile builds queue the lifecycle and occurrence writes as
// durable mutations and drop one only when its 400/403 answer is final by
// this predicate (moneko-mobile HEAD, mobile_outbox_sync_provider.dart
// `_isTerminalRecurringOccurrenceCode`); anything else is retried forever.
const installedBuildTreatsAsFinal = (status, code) =>
  (status === 400 || status === 403) &&
  (code === "VALIDATION_ERROR" || (code.startsWith("OCCURRENCE_") && code !== "OCCURRENCE_FAILED"));

test("a member who may not change another member's series is refused, finally for installed apps", async () => {
  const roleRefusal = { code: "P0001", message: "SPACE_ROLE_REQUIRED" };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc" && request.name === "delete_recurring_series_v1") {
      return { data: { success: false, code: "SPACE_ROLE_REQUIRED", error: "Only the person who added this recurring payment, the Space owner or a Space admin can change it" }, error: null };
    }
    if (request.kind === "rpc") return { data: null, error: roleRefusal };
    throw new Error(`Unexpected request ${request.kind} ${request.name}`);
  });
  const stubs = { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient } };
  const headers = { Authorization: "Bearer user-token" };
  const durable = [
    ["recurring-lifecycle/index.ts", { operation: "stop", recurringId: SERIES }],
    ["recurring-lifecycle/index.ts", { operation: "replace", recurringId: SERIES, replacementId: "77777777-7777-4777-8777-777777777777",
      startDate: "2026-02-01", frequency: "monthly", interval: 1 }],
    ["confirm-recurring-occurrence/index.ts", { recurringId: SERIES, scheduledOccurrenceDate: "2026-01-15", paidDate: "2026-01-15",
      amount: 100, updateFutureAmount: true }],
    ["save-recurring-occurrence-override/index.ts", { recurringId: SERIES, scheduledOccurrenceDate: "2026-01-15", paidDate: "2026-01-15",
      amount: 100, updateFutureAmount: true, idempotencyKey: "override-1" }],
    ["update-recurring-occurrence/index.ts", { recurringId: SERIES, scheduledOccurrenceDate: "2026-01-15", amount: 100, updateFutureAmount: true }],
  ];
  for (const [entry, body] of durable) {
    const fn = await loadModule(entry, { env, stubs });
    const result = await fn.send(body, headers);
    const label = `${entry} ${body.operation ?? ""}: ${JSON.stringify(result.body)}`;
    assert.equal(result.status, 403, label);
    assert.equal(result.body.code, "OCCURRENCE_SPACE_ROLE_REQUIRED", label);
    assert.match(result.body.error, /Space admin/, label);
    assert(installedBuildTreatsAsFinal(result.status, result.body.code), label);
  }
  // The database's own code would have been retried forever.
  assert(!installedBuildTreatsAsFinal(403, "SPACE_ROLE_REQUIRED"));

  // Not durable for installed apps (bounded by the attempt budget): the code
  // shared with expenses stays.
  const template = await loadModule("delete-recurring-template/index.ts", { env, stubs });
  const deleted = await template.send({ recurringId: SERIES }, headers);
  assert.equal(deleted.status, 403, JSON.stringify(deleted.body));
  assert.equal(deleted.body.code, "SPACE_ROLE_REQUIRED");
});
