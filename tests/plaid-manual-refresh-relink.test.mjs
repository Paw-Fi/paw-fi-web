// "Sync bank" (plaid-item-control request_refresh) on an item whose bank login
// expired got Plaid ITEM_LOGIN_REQUIRED and answered a generic 500, leaving the
// connection "Connected" with no way to reconnect until a webhook or a
// scheduled sync marked it. It now marks the connection as plaid-sync-
// transactions does and answers 409 reason "reconnect_required". These run
// the real handler with the Plaid client, decryption and access checks stubbed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const CONNECTION = "77777777-7777-4777-8777-777777777777";
const env = { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" };
const plain = (value) => JSON.parse(JSON.stringify(value));

class PlaidError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "PlaidError";
    this.code = code;
  }
}

async function requestRefresh(plaidCode) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "rpc") return { data: request.name === "claim_plaid_manual_refresh" ? true : null, error: null };
    if (request.name === "bank_connections" && request.operation === "select") {
      return {
        data: {
          id: CONNECTION, user_id: USER, provider: "plaid", household_id: null, status: "active",
          item_status: "healthy", item_health_state: "healthy", relink_state: null, metadata: {},
          country_code: "US", access_token_encrypted: "sealed", plaid_access_token_encrypted: null,
          last_successful_sync_at: null, next_manual_refresh_eligible_at: null, removed_at: null,
        },
        error: null,
      };
    }
    if (request.name === "bank_sync_jobs") return { data: null, count: 0, error: null };
    if (request.name === "bank_connections" && request.operation === "update") return { data: null, error: null };
    throw new Error(`Unexpected request ${request.kind} ${request.operation} ${request.name}`);
  });
  const fn = await loadModule("plaid-item-control/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/auth.ts": { authenticateUserOrInternal: async () => ({ success: true, userId: USER }) },
      "shared/plaid-connection-access.ts": {
        resolvePlaidConnectionAccess: async () => ({ canManage: true, canView: true }),
      },
      "shared/plaid-access.ts": {
        loadPlaidUserAccessState: async () => ({ isConvertedPaidUser: true, isTrialingUser: false }),
        canUsePlaidBankSync: () => true,
      },
      "shared/plaid-lifecycle.ts": { canRequestPlaidManualRefresh: () => ({ allowed: true }) },
      "shared/token-encryption.ts": { decryptSecret: async () => "access-token" },
      "shared/plaid-client.ts": {
        PLAID_PROVIDER: "plaid",
        PlaidError,
        requestPlaidTransactionsRefresh: async () => {
          throw new PlaidError("Plaid refused the refresh", plaidCode);
        },
      },
      "shared/plaid-remove.ts": {},
      "shared/plaid-institution-logo.ts": {},
      "shared/bank-sync.ts": {},
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  const result = await fn.send({ action: "request_refresh", connectionId: CONNECTION }, { Authorization: "Bearer user-token" });
  const updates = db.requests
    .filter((request) => request.name === "bank_connections" && request.operation === "update")
    .map((request) => plain(request.value));
  const released = db.requests.some((request) => request.name === "release_plaid_manual_refresh_v1");
  return { ...result, updates, released };
}

test("a login-required item asks for a reconnect and is marked for one", async () => {
  const result = await requestRefresh("ITEM_LOGIN_REQUIRED");
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.reason, "reconnect_required");
  assert.equal(result.body.errorCode, "ITEM_LOGIN_REQUIRED");
  assert.equal(result.body.relinkState, "required");
  assert.deepEqual(result.updates, [{
    status: "needs_reauth",
    item_status: "pending_relink",
    item_health_state: "unhealthy",
    relink_state: "required",
    error_code: "ITEM_LOGIN_REQUIRED",
    error_message: "Bank re-authentication is required",
  }]);
  assert.equal(result.released, true);
});

test("an item that shares no accounts asks for a reconnect with account selection", async () => {
  const result = await requestRefresh("NO_ACCOUNTS");
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.reason, "reconnect_required");
  assert.equal(result.body.relinkState, "no_accounts");
  assert.equal(result.updates[0].relink_state, "no_accounts");
});

test("other Plaid failures are unchanged: a generic failure, the connection untouched", async () => {
  const result = await requestRefresh("INTERNAL_SERVER_ERROR");
  assert.equal(result.status, 500);
  assert.equal(result.body.errorCode, "plaid_item_control_failed");
  assert.deepEqual(result.updates, []);
  assert.equal(result.released, true);
});
