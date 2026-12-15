import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler } from "./security-harness.mjs";

test("the retired Goals acknowledgement never reads or writes user data", async () => {
  const client = createScriptedClient();
  const { send } = await loadHandler("acknowledge-goal/index.ts", { client });
  const response = await send("{ malformed legacy request");
  assert.equal(response.status, 410);
  assert.equal(response.body.code, "FEATURE_RETIRED");
  assert.equal((await send(null, {}, { method: "OPTIONS", body: undefined })).status, 204);
  assert.equal((await send(null, {}, { method: "GET", body: undefined })).status, 405);
  assert.deepEqual(client.queries, []);
});
