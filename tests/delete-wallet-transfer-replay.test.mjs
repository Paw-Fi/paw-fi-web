// delete-wallet-transfer: a delete replayed after a lost reply succeeds
// instead of making the client restore a transfer the server removed.
//
// The removal note lookup (account_transfer_sync_tombstones) now runs inside
// mutate_wallet_transfer_v2. This file checks the Edge boundary: what the real
// handler sends to the database function and how it answers the outcome.
// Live coverage of the lookup against real PostgreSQL: wallets-journeys.local.mjs
// "regression: version 1 transfers move only between same-currency wallets ..."
// and transfers-journeys.local.mjs "a cross-currency transfer with a fee ..."
// (each deletes the same transfer twice and expects success both times).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const TOKEN = "session-token";
const USER = "00000000-0000-4000-8000-000000000001";
const TRANSFER = "11111111-1111-4111-8111-111111111111";

async function replay(outcome) {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    rpc: () => outcome,
  });
  const { send } = await loadHandler("delete-wallet-transfer/index.ts", { client });
  const response = await send({ transferId: TRANSFER }, sessionHeaders(TOKEN));
  return { client, response };
}

test("a replay of this caller's delete succeeds and writes nothing", async () => {
  // The database function finds this caller's removal note and answers
  // applied with the transfer id, without deleting anything.
  const { client, response } = await replay({
    data: { applied: true, data: { id: TRANSFER } },
    error: null,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body, { success: true, data: { id: TRANSFER } });
  assert.equal(client.rpcCalls.length, 1);
  assert.equal(client.rpcCalls[0].name, "mutate_wallet_transfer_v2");
  assert.deepEqual(JSON.parse(JSON.stringify(client.rpcCalls[0].args)), {
    p_actor_user_id: USER,
    p_operation: "delete",
    p_payload: { transferId: TRANSFER },
  });
  assert.deepEqual(client.queries, [], "the handler reads and writes no table itself");
});

test("a transfer this caller did not remove is still not found", async () => {
  // No transfer and no removal note by this caller (none at all, or another
  // user's): the database function raises TRANSFER_NOT_FOUND.
  const { response } = await replay({
    data: null,
    error: { message: "TRANSFER_NOT_FOUND", code: "P0002" },
  });
  assert.equal(response.status, 404);
  assert.equal(response.body.code, "NOT_FOUND");
  assert.equal(response.body.error, "Transfer not found");
});
