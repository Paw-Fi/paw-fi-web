// Plaid announces seven days ahead that a bank will end the connection
// (PENDING_EXPIRATION in Europe, PENDING_DISCONNECT in the US and Canada) and
// goes on delivering until then. The webhook marked such a link as if the bank
// had already ended it, so it stopped syncing a week too early. It now keeps
// syncing while the apps ask for a new sign-in (relink_state = 'required').
// These run the real webhook handler; only the database and the signature
// check are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LINK, syncJobWith } from "./support/bank-sync-processor.mjs";
import { loadModule, scriptedSupabase, SUPABASE_JS } from "./verify-harness.mjs";

/** What an ITEM webhook writes to a bank link in this state. */
async function itemWebhook(payload, link = { status: "active", item_status: "active", item_health_state: "healthy" }) {
  const db = scriptedSupabase((request) => {
    if (request.name === "claim_bank_webhook_event_v1") return { data: true, error: null };
    if (request.name === "bank_connections" && request.operation === "update") return { data: [{ id: LINK }], error: null };
    if (request.name === "bank_connections") return { data: { id: LINK, removed_at: null, ...link }, error: null };
    if (request.kind === "rpc" || request.name === "bank_webhook_events") return { data: { id: "event" }, error: null };
    throw new Error(`Unexpected request ${request.kind} ${request.operation} ${request.name}`);
  });
  const fn = await loadModule("plaid-webhook/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" },
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "shared/webhook-verification.ts": { verifyPlaidWebhook: async () => ({ valid: true }) },
      "shared/plaid-client.ts": { PLAID_PROVIDER: "plaid" },
    },
  });
  const result = await fn.send({ webhook_type: "ITEM", item_id: "item", ...payload });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const [update] = db.requests.filter(({ name, operation }) => name === "bank_connections" && operation === "update");
  const { status, item_status, item_health_state, relink_state, error_code } = { ...link, ...update.value };
  return { status, item_status, item_health_state, relink_state, error_code };
}

for (const webhook_code of ["PENDING_EXPIRATION", "PENDING_DISCONNECT"]) {
  test(`${webhook_code} asks for a new sign-in and keeps the link syncing`, async () => {
    const link = await itemWebhook({ webhook_code });
    assert.deepEqual(link, {
      status: "active", item_status: "active", item_health_state: "healthy",
      relink_state: "required", error_code: webhook_code,
    });
    const run = await syncJobWith({ plan: "lifetime", status: "active" }, { link });
    assert.deepEqual(run.syncs, [LINK]);
  });
}

test("the notice does not wake a link that already waits for a sign-in", async () => {
  const waiting = { status: "needs_reauth", item_status: "pending_relink", item_health_state: "unhealthy" };
  assert.deepEqual(await itemWebhook({ webhook_code: "PENDING_DISCONNECT" }, waiting), {
    ...waiting, relink_state: "required", error_code: "PENDING_DISCONNECT",
  });
});

test("a bank that has ended the connection stops the sync, as before", async () => {
  for (const payload of [
    { webhook_code: "ERROR", error: { error_code: "ITEM_LOGIN_REQUIRED" } },
    { webhook_code: "USER_PERMISSION_REVOKED" },
  ]) {
    const link = await itemWebhook(payload);
    assert.deepEqual([link.status, link.item_status, link.item_health_state, link.relink_state],
      ["needs_reauth", "pending_relink", "unhealthy", "required"]);
  }
});
