// The legacy categories function acts on a phone number from the request
// body with the service role: only Moneko's own services may call it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const TOKEN = "session-token";
const USER = "00000000-0000-4000-8000-000000000001";
const body = { action: "list", phone: "+15550001111" };

async function call(headers) {
  const client = createScriptedClient({ sessions: { [TOKEN]: USER } });
  const { send } = await loadHandler("categories/index.ts", { client });
  return { client, response: await send(body, headers) };
}

test("the public key or a user's session is refused before any read or write", async () => {
  for (const headers of [{}, sessionHeaders(TOKEN)]) {
    const { client, response } = await call(headers);
    assert.equal(response.status, 403);
    assert.deepEqual(client.queries.filter((q) => q.table !== "household_members"), []);
  }
});
