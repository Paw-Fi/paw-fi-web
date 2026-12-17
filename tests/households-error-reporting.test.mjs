// Failed reads in the Shared Space endpoints must surface as reported
// failures: never as a 200 with silently missing balances, and never as a
// notification marked delivered although nobody received it.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const SPACE = "00000000-0000-4000-8000-000000000100";
const USER = "00000000-0000-4000-8000-000000000001";
const EVENT = "00000000-0000-4000-8000-000000000301";
const SERVICE_KEY = "service-role-test-key";
const dbFailure = { message: "connection reset", code: "08006" };

async function load(entry, backend, env = {}, globals = {}) {
  const db = scriptedSupabase(backend);
  const reports = [];
  let handler = null;
  await loadModule(entry, {
    stubs: {
      "https://deno.land/std@0.168.0/http/server.ts": {
        serve: (callback) => {
          handler = callback;
        },
      },
      "https://esm.sh/@supabase/supabase-js@2": { createClient: db.createClient },
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionError: async (input) => {
          reports.push(input);
          return true;
        },
      },
    },
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      ...env,
    },
    globals,
  });
  return { handler, reports, db };
}

// ── households-summary ──────────────────────────────────────────────────────

async function summary(failing) {
  const { handler, reports } = await load(
    "households-summary/index.ts",
    (request) => {
      if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
      if (request.name === failing) return { data: null, error: dbFailure };
      if (request.name === "household_members") return { data: { id: "membership" }, error: null };
      return { data: [], error: null };
    },
  );
  const response = await handler(
    new Request("https://example.invalid/households-summary", {
      method: "POST",
      headers: { Authorization: "Bearer session", "Content-Type": "application/json" },
      body: JSON.stringify({ household_id: SPACE, currency: "EUR" }),
    }),
  );
  return { status: response.status, body: await response.json(), reports };
}

for (const [table, code] of [
  ["expense_split_groups", "SUMMARY_SPLIT_GROUPS_READ_FAILED"],
  ["shared_budgets", "SUMMARY_BUDGETS_READ_FAILED"],
]) {
  test(`summary: a failed ${table} read is a reported 500, not zero balances`, async () => {
    const result = await summary(table);
    assert.equal(result.status, 500, JSON.stringify(result.body));
    assert.equal(result.body.balances, undefined);
    assert.equal(result.reports.length, 1);
    assert.equal(result.reports[0].code, code);
    assert.equal(result.reports[0].userId, USER);
    // The report is built in the function's realm: compare its JSON form.
    assert.deepEqual(JSON.parse(JSON.stringify(result.reports[0].context)), {
      householdId: SPACE,
    });
  });
}

// ── push delivery ───────────────────────────────────────────────────────────

async function firebaseEnv() {
  const { privateKey } = await webcrypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.toString("base64")}\n-----END PRIVATE KEY-----\n`;
  return {
    FIREBASE_PROJECT_ID: "test-project",
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: "sender@test-project.invalid",
      private_key_id: "key-id",
      private_key: pem,
    }),
  };
}

const pushes = [];
const providerFetch = async (url) => {
  if (String(url).startsWith("https://oauth2.googleapis.com/")) {
    return Response.json({ access_token: "access-token" });
  }
  pushes.push(String(url));
  return Response.json({ name: "sent" });
};

const event = {
  id: EVENT,
  user_id: USER,
  household_id: SPACE,
  event_type: "expense_added",
  payload: { household_id: SPACE },
  is_sent: false,
};

function deliveryBackend(updates) {
  return (request) => {
    if (request.kind === "rpc") return { data: true, error: null };
    if (request.name === "devices") return { data: null, error: dbFailure };
    if (request.name === "notification_events") {
      if (request.operation === "update") {
        updates.push(request.value);
        return { data: null, error: null };
      }
      return { data: request.single ? event : [event], error: null };
    }
    return { data: request.single ? null : [], error: null };
  };
}

test("fallback worker: a failed device read leaves the event undelivered and reported", async () => {
  const updates = [];
  pushes.length = 0;
  const { handler, reports } = await load(
    "households-process-notifications/index.ts",
    deliveryBackend(updates),
    await firebaseEnv(),
    { fetch: providerFetch },
  );
  const response = await handler(
    new Request("https://example.invalid/households-process-notifications", {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_KEY}` },
    }),
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.failed, 1);
  assert.equal(pushes.length, 0);
  assert.ok(updates.length > 0);
  assert.ok(
    updates.every((update) => update.is_sent !== true),
    "a failed read must not mark the event delivered",
  );
  const report = reports.find((entry) => entry.code === "NOTIFICATION_EVENT_FAILED");
  assert.ok(report, JSON.stringify(reports.map((entry) => entry.code)));
  assert.equal(report.userId, USER);
  assert.equal(report.context.userId, undefined, "user ids stay out of the context");
});

test("primary sender: a failed device read is a reported retryable failure, not 'no devices'", async () => {
  const updates = [];
  pushes.length = 0;
  const { handler, reports } = await load(
    "households-send-push-notification/index.ts",
    deliveryBackend(updates),
    await firebaseEnv(),
    { fetch: providerFetch },
  );
  const response = await handler(
    new Request("https://example.invalid/households-send-push-notification", {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ notification_event_id: EVENT }),
    }),
  );
  assert.equal(response.status, 500);
  assert.equal(pushes.length, 0);
  assert.ok(
    updates.every((update) => update.is_sent !== true),
    "a failed read must not mark the event delivered",
  );
  assert.deepEqual(
    reports.map((entry) => entry.code),
    ["NOTIFICATION_EVENT_FAILED"],
  );
});
