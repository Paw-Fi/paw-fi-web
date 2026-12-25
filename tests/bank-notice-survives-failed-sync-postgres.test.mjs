// Plaid announces seven days ahead that a bank will end the connection, and
// the apps ask for a new sign-in until then. One failed sync wrote its own
// code over the notice, and the next good sync took the request away (second
// review of 6.0.5, point 9). The real sync function runs on the real schema;
// only Plaid is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { internalHeaders, loadE2EHandler, runOnPostgres } from "./e2e-harness.mjs";
import { createUser, fullSchema, grantPlus, newId } from "./full-schema-postgres.mjs";

// Postgres arrays, empty in every sync here; the stand-in would send them as JSON.
const NO_ROWS = Object.fromEntries(
  ["removed_provider_transaction_ids", "removed_bank_account_ids", "processed_bank_account_ids", "inactive_bank_account_ids"]
    .map((name) => [`p_${name}`, "{}"]),
);

/** A bank link in this state; `sync` lets Plaid answer, or fail with a code, and tells what is left. */
async function bankLink(t, state) {
  const db = await fullSchema(t);
  const user = await createUser(db);
  await grantPlus(db, user);
  const id = newId();
  await db.query(
    `insert into public.bank_connections(id, user_id, provider, plaid_item_id, provider_item_id, access_token_encrypted,
       status, item_status, item_health_state, cursor, relink_state, error_code)
     values ($1, $2, 'plaid', 'item', 'item', 'token', 'active', 'active', 'healthy', 'c0', $3, $4)`,
    [id, user, state.relink_state, state.error_code],
  );
  let failure;
  const reports = [];
  const plaid = async (url) => {
    if (failure)
      return Response.json({ error_type: "ITEM_ERROR", error_code: failure, error_message: failure }, { status: 400 });
    return Response.json(String(url).endsWith("/transactions/sync")
      ? { added: [], modified: [], removed: [], next_cursor: "c1", has_more: false }
      : { accounts: [], item: {}, inflow_streams: [], outflow_streams: [] });
  };
  const { send } = await loadE2EHandler("plaid-sync-transactions/index.ts", db, {
    script: (request) => runOnPostgres(db, request.name === "apply_plaid_sync_batch_v2"
      ? { ...request, args: { ...request.args, ...NO_ROWS } }
      : request),
    env: { PLAID_CLIENT_ID: "id", PLAID_SECRET: "secret", PLAID_ENV: "sandbox" },
    globals: { fetch: plaid },
    stubs: {
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionError: async ({ code }) => reports.push(code),
        withEdgeErrorReporting: (_name, handler) => handler,
      },
      "shared/token-encryption.ts": { decryptSecret: async (token) => token },
    },
  });
  return async (code) => {
    failure = code;
    reports.length = 0;
    const reply = await send({ connectionId: id }, internalHeaders);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const { rows: [link] } = await db.query(
      "select status, item_health_state as health, relink_state, error_code, error_message from public.bank_connections where id = $1", [id]);
    const { rows: [run] } = await db.query(
      "select status, error_code from public.bank_sync_audit where bank_connection_id = $1 order by started_at desc limit 1", [id]);
    return { link, run, answer: reply.body.connections[0].errorCode, reports: [...reports] };
  };
}

const healthy = { status: "active", health: "healthy", error_message: null };

for (const notice of ["PENDING_EXPIRATION", "PENDING_DISCONNECT"]) {
  test(`${notice}: failed syncs do not take the request for a new sign-in away`, async (t) => {
    const asked = { relink_state: "required", error_code: notice };
    const sync = await bankLink(t, asked);
    // The failure stays as visible as before: the link, the run, the answer and the report.
    assert.deepEqual(await sync("INSTITUTION_DOWN"), {
      link: { status: "error", health: "unhealthy", error_message: "Plaid transaction sync failed", ...asked },
      run: { status: "failed", error_code: "INSTITUTION_DOWN" },
      answer: "INSTITUTION_DOWN",
      reports: ["INSTITUTION_DOWN"],
    });
    assert.deepEqual((await sync()).link, { ...healthy, ...asked });

    // A cursor Plaid no longer accepts is repaired by the database.
    const repaired = await sync("INVALID_CURSOR");
    assert.deepEqual([repaired.link.health, repaired.link.error_message, repaired.answer],
      ["stale_cursor", "Transaction history needs a safe replay", "INVALID_CURSOR"]);
    assert.deepEqual((await sync()).link, { ...healthy, ...asked });
  });
}

test("a link without the notice keeps the code of its failure, and new accounts stay offered", async (t) => {
  const plain = await bankLink(t, { relink_state: null, error_code: null });
  for (const code of ["INSTITUTION_DOWN", "INVALID_CURSOR"]) {
    const { link } = await plain(code);
    assert.deepEqual([link.relink_state, link.error_code], [null, code]);
    assert.deepEqual((await plain()).link, { ...healthy, relink_state: null, error_code: null });
  }
  const offered = await bankLink(t, { relink_state: "new_accounts_available", error_code: "NEW_ACCOUNTS_AVAILABLE" });
  for (const code of ["INSTITUTION_DOWN", "INVALID_CURSOR"]) {
    await offered(code);
    assert.deepEqual((await offered()).link, { ...healthy, relink_state: "new_accounts_available", error_code: null });
  }
  // The bank did end the connection: the notice makes way for the sign-in it announced.
  const ended = await bankLink(t, { relink_state: "required", error_code: "PENDING_EXPIRATION" });
  const { link } = await ended("ITEM_LOGIN_REQUIRED");
  assert.deepEqual([link.status, link.relink_state, link.error_code], ["needs_reauth", "required", "ITEM_LOGIN_REQUIRED"]);
});
