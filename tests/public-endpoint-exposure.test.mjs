// Two routes were reachable with only the public anon key: one returned every
// configured provider secret, the other relayed arbitrary HTML email from the
// Moneko sender. These run the real handlers with scripted dependencies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./verify-harness.mjs";

const SECRET = "sk_live_synthetic_secret_value";
const SERVICE_KEY = "synthetic-service-role-key";

test("log-dev-env-values is retired and never reads or returns configuration", async () => {
  const reads = [];
  const env = new Proxy({ STRIPE_SECRET_KEY: SECRET, INTERNAL_SERVICE_SECRET: SECRET }, {
    get(target, key) {
      reads.push(key);
      return target[key];
    },
  });
  const loaded = await loadModule("log-dev-env-values/index.ts", { env });
  const send = (method) => loaded.handler(new Request("https://example.invalid/log-dev-env-values", {
    method, headers: { Authorization: `Bearer ${SERVICE_KEY}` },
  }));
  const retired = await send("POST");
  const text = await retired.text();
  assert.equal(retired.status, 410);
  assert.equal(JSON.parse(text).code, "FEATURE_RETIRED");
  assert.equal(text.includes(SECRET), false);
  assert.equal((await send("OPTIONS")).status, 204);
  assert.equal((await send("GET")).status, 405);
  assert.deepEqual(reads.filter((key) => key !== "ALLOWED_ORIGINS"), [], "only CORS configuration is read");
  assert.equal(loaded.logText().includes(SECRET), false);
});

async function sendEmailHandler() {
  const sent = [];
  let handler;
  const loaded = await loadModule("send-email/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY },
    stubs: {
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
