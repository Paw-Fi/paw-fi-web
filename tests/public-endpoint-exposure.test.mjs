// send-email was reachable with only the public anon key and relayed arbitrary
// HTML email from the Moneko sender. These run the real handler with scripted
// dependencies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./verify-harness.mjs";

const SERVICE_KEY = "synthetic-service-role-key";

async function sendEmailHandler() {
  const sent = [];
  let handler;
  const loaded = await loadModule("send-email/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY },
    stubs: {
      "shared/edge-error-alert.ts": {},
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (callback) => { handler = callback; } },
      "https://esm.sh/@supabase/supabase-js@2.49.4": {
        createClient: () => ({ from: () => { throw new Error("Unexpected database access"); } }),
      },
      "shared/email-service.ts": {
        sendEmail: async (options) => { sent.push(options); return { success: true, id: "email-1" }; },
        sendUserEmail: async (...args) => { sent.push(args); return { success: true, id: "email-2" }; },
      },
    },
  });
  const send = (headers, body = {
    type: "direct", to: "victim@example.test", subject: "Reset your password", html: "<a href=//evil>x</a>",
  }) => handler(new Request("https://example.invalid/send-email", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
  return { send, sent, loaded };
}

test("send-email refuses every caller except the service role before parsing or sending", async () => {
  const { send, sent } = await sendEmailHandler();
  for (const headers of [
    {},
    { Authorization: "Bearer public-anon-key" },
    { Authorization: "Bearer a-signed-in-user-token" },
    { Authorization: `Bearer ${SERVICE_KEY}x` },
    { apikey: SERVICE_KEY },
  ]) {
    const response = await send(headers);
    assert.equal(response.status, 401, JSON.stringify(headers));
    assert.deepEqual(await response.json(), { success: false, error: "Unauthorized" });
  }
  const forgedWebhook = await send({ Authorization: "Bearer public-anon-key" }, {
    type: "INSERT", table: "early_access", schema: "public", record: { email: "victim@example.test" },
  });
  assert.equal(forgedWebhook.status, 401);
  assert.deepEqual(sent, []);
});

test("send-email still delivers for the database trigger's service-role bearer", async () => {
  const { send, sent } = await sendEmailHandler();
  const response = await send({ Authorization: `Bearer ${SERVICE_KEY}` });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).success, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "victim@example.test");
});
