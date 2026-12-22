// save-wallet is idempotent on the client's mutation id: a repeated create (a
// lost reply, a queued replay) answers with the wallet it already created,
// before the free-plan limit counts that wallet. A request without the id
// creates a wallet as before. These run the real handler with a scripted
// Supabase client; supabase/tests/local/wallets-journeys.local.mjs runs it
// against the real database and its unique index.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SPACE = "22222222-2222-4222-8222-222222222222";
const WALLET = "33333333-3333-4333-8333-333333333333";
const stored = {
  id: WALLET, user_id: USER, household_id: null, name: "Cash", currency: "EUR",
  is_default: true, is_archived: false, client_mutation_id: "mobile:wallet_1",
};

async function saveWallet({
  existing = null, activeWallets = 0, insertError = null, lookupError = null, restoreError = null,
} = {}) {
  let lookups = 0;
  const reports = [];
  const client = createScriptedClient({
    sessions: { "session-token": USER },
    respond: (q) => {
      if (q.table === "subscriptions") return { data: { plan: "free", status: "active" }, error: null };
      if (q.table === "household_members") return { data: { id: "membership-1" }, error: null };
      if (q.table !== "accounts") return undefined;
      if (q.operation === "select" && "client_mutation_id" in q.filters) {
        lookups += 1;
        if (lookupError) return { data: null, error: lookupError };
        // An overlapping request stores the wallet between the first lookup
        // and this request's insert.
        return { data: insertError && lookups === 1 ? null : existing, error: null };
      }
      if (q.calls.some(([name, options]) => name === "select" && options?.head)) {
        return { data: null, error: null, count: activeWallets };
      }
      // The default handover demotes the current default, and a refused
      // create restores it.
      if (q.operation === "update" && q.value?.is_default === false) {
        return { data: [{ id: "55555555-5555-4555-8555-555555555555" }], error: null };
      }
      if (q.operation === "update" && q.value?.is_default === true) return { data: null, error: restoreError };
      if (q.operation === "insert") {
        return insertError
          ? { data: null, error: insertError }
          : { data: { ...q.value, id: "44444444-4444-4444-8444-444444444444" }, error: null };
      }
      return undefined;
    },
  });
  const { send } = await loadHandler("save-wallet/index.ts", {
    client,
    stubs: { "shared/edge-error-alert.ts": { reportEdgeFunctionError: async (input) => { reports.push(input); } } },
  });
  return { send: (body) => send(body, sessionHeaders("session-token")), client, reports };
}

const inserts = (client) => client.queries.filter((q) => q.table === "accounts" && q.operation === "insert");

test("a repeated create returns the wallet it already created and creates nothing", async () => {
  const { send, client } = await saveWallet({ existing: stored, activeWallets: 2 });
  const response = await send({ name: "Cash", currency: "EUR", clientMutationId: " mobile:wallet_1 " });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { success: true, data: stored });
  assert.deepEqual(inserts(client), []);
  const lookup = client.queries.find((q) => "client_mutation_id" in q.filters);
  assert.deepEqual(lookup.filters, { user_id: USER, client_mutation_id: "mobile:wallet_1" });
  // At the free limit the repeat is still answered, never refused with
  // WALLET_LIMIT_REACHED for the wallet it created itself.
  assert.equal(client.queries.some((q) => q.table === "subscriptions"), false);
});

test("a first create stores its mutation id with the wallet", async () => {
  const { send, client } = await saveWallet();
  const response = await send({ name: "Cash", currency: "EUR", clientMutationId: "mobile:wallet_1" });
  assert.equal(response.status, 200);
  assert.equal(inserts(client).length, 1);
  assert.equal(inserts(client)[0].value.client_mutation_id, "mobile:wallet_1");
});

test("a create without a mutation id behaves as before", async () => {
  const { send, client } = await saveWallet();
  const response = await send({ name: "Cash", currency: "EUR" });
  assert.equal(response.status, 200);
  assert.equal(inserts(client).length, 1);
  assert.equal(inserts(client)[0].value.client_mutation_id ?? null, null);
  assert.equal(client.queries.some((q) => "client_mutation_id" in q.filters), false);
});

test("an overlapping repeat that loses the insert returns the winner's wallet", async () => {
  const { send, client } = await saveWallet({
    existing: stored,
    insertError: { code: "23505", message: "duplicate key value violates unique constraint" },
  });
  const response = await send({ name: "Cash", currency: "EUR", clientMutationId: "mobile:wallet_1" });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { success: true, data: stored });
  assert.equal(inserts(client).length, 1);
});

test("an overlapping default handover that loses to its repeat keeps the winner's default without a critical alert", async () => {
  const duplicate = { code: "23505", message: "duplicate key value violates unique constraint" };
  const { send, reports } = await saveWallet({ existing: stored, insertError: duplicate, restoreError: duplicate });
  const response = await send({ name: "Cash", currency: "EUR", isDefault: true, clientMutationId: "mobile:wallet_1" });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { success: true, data: stored });
  assert.deepEqual(reports, []);

  // Any other failed restore still alerts.
  const failed = await saveWallet({
    existing: stored, insertError: duplicate, restoreError: { code: "57014", message: "statement timeout" },
  });
  assert.equal((await failed.send({ name: "Cash", currency: "EUR", isDefault: true, clientMutationId: "mobile:wallet_1" })).status, 200);
  assert.deepEqual(failed.reports.map(({ code, severity }) => [code, severity]), [["WALLET_DEFAULT_RESTORE_FAILED", "critical"]]);
});

test("the same id for another scope or currency is refused, never answered with the other wallet", async () => {
  for (const body of [
    { name: "Cash", currency: "EUR", householdId: SPACE, clientMutationId: "mobile:wallet_1" },
    { name: "Cash", currency: "USD", clientMutationId: "mobile:wallet_1" },
  ]) {
    const { send, client } = await saveWallet({ existing: stored });
    const response = await send(body);
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(response.body.code, "VALIDATION_ERROR");
    assert.deepEqual(inserts(client), []);
  }
});

test("an invalid mutation id is refused before anything is read", async () => {
  for (const clientMutationId of [42, { id: "x" }, "x".repeat(256)]) {
    const { send, client } = await saveWallet();
    const response = await send({ name: "Cash", currency: "EUR", clientMutationId });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "VALIDATION_ERROR");
    assert.deepEqual(client.queries, []);
  }
});

test("a failed lookup is a server error, never a second wallet", async () => {
  const { send, client } = await saveWallet({ lookupError: { message: "private database details" } });
  const response = await send({ name: "Cash", currency: "EUR", clientMutationId: "mobile:wallet_1" });
  assert.equal(response.status, 500);
  assert.equal(response.body.code, "SERVER_ERROR");
  assert.equal(JSON.stringify(response.body).includes("private"), false);
  assert.deepEqual(inserts(client), []);
});
