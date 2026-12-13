// delete-wallet-transfer: a delete replayed after a lost reply succeeds
// instead of making the client restore a transfer the server removed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const TOKEN = "session-token";
const USER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const TRANSFER = "11111111-1111-4111-8111-111111111111";

async function replay(removedBy) {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond: (q) =>
      q.table === "account_transfer_sync_tombstones" &&
      q.filters.id === TRANSFER &&
      removedBy &&
      q.filters.created_by_user_id === removedBy
        ? { data: { id: TRANSFER }, error: null }
        : undefined,
  });
  const { send } = await loadHandler("delete-wallet-transfer/index.ts", { client });
  const response = await send({ transferId: TRANSFER }, sessionHeaders(TOKEN));
  return { client, response };
}

test("a replay of this caller's delete succeeds and writes nothing", async () => {
  const { client, response } = await replay(USER);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body, { success: true, data: { id: TRANSFER } });
  assert.ok(!client.queries.some((q) => q.operation !== "select"));
});

test("a transfer this caller did not remove is still not found", async () => {
  for (const removedBy of [null, OTHER]) {
    const { response } = await replay(removedBy);
    assert.equal(response.status, 404, String(removedBy));
    assert.equal(response.body.code, "NOT_FOUND");
  }
});
