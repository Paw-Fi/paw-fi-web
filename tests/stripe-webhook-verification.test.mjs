// stripe-webhook cannot start on the local stack without Stripe credentials,
// and a synthetic key would make other functions call the real Stripe API.
// These run the real handler with a deterministic Stripe SDK stub: only the
// provider boundary (signature verification) is replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
  STRIPE_SECRET_KEY: "sk_test_synthetic",
  STRIPE_WEBHOOK_SECRET: "whsec_synthetic",
  STRIPE_MONTHLY_PLUS_PLAN_ID: "price_monthly_plus",
  STRIPE_YEARLY_PLUS_PLAN_ID: "price_yearly_plus",
  STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_monthly_premium",
  STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_yearly_premium",
};

async function webhook({ processed = [] } = {}) {
  const verified = [];
  const db = scriptedSupabase((request) => {
    if (request.kind === "table" && request.name === "webhook_events" && request.operation === "select") {
      const eventId = request.filters.find(([, column]) => column === "stripe_event_id")?.[2];
      return { data: processed.includes(eventId) ? { id: "seen" } : null, error: null };
    }
    if (request.kind === "table" && request.name === "webhook_events") {
      processed.push(request.value?.stripe_event_id);
      return { data: null, error: null };
    }
    throw new Error(`Unexpected request ${request.kind} ${request.name} ${request.operation}`);
  });
  class Stripe {
    static createFetchHttpClient() {
      return {};
    }
    webhooks = {
      constructEventAsync: async (body, signature, secret) => {
        verified.push({ signature, secret });
        if (signature !== "t=1,v1=valid" || secret !== env.STRIPE_WEBHOOK_SECRET) {
          throw new Error("No signatures found matching the expected signature for payload");
        }
        return JSON.parse(body);
      },
    };
  }
  let handler;
  await loadModule("stripe-webhook/index.ts", {
    env,
    stubs: {
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (callback) => { handler = callback; } },
      "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "https://esm.sh/stripe@13.10.0": { default: Stripe },
    },
  });
  const send = async (event, headers = {}) => {
    const response = await handler(new Request("https://example.invalid/stripe-webhook", {
      method: "POST", headers, body: JSON.stringify(event),
    }));
    return { status: response.status, body: await response.json() };
  };
  return { send, db, verified, processed };
}

const unhandled = { id: "evt_synthetic_1", type: "radar.early_fraud_warning.created", data: { object: {} } };

test("stripe-webhook refuses unsigned and forged events before reading or writing any account data", async () => {
  const { send, db, verified } = await webhook();
  const unsigned = await send(unhandled);
  assert.equal(unsigned.status, 400);
  assert.equal(unsigned.body.error, "No signature provided");
  const forged = await send(unhandled, { "stripe-signature": "t=1,v1=forged" });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.error, "Webhook verification failed");
  assert.deepEqual(verified, [{ signature: "t=1,v1=forged", secret: env.STRIPE_WEBHOOK_SECRET }]);
  // Only the refusal is counted; no subscription or event row is read or written.
  const alertRpcs = new Set(["record_edge_error_aggregate", "record_edge_error_aggregate_v2"]);
  assert.deepEqual(db.requests.filter((request) => request.kind !== "rpc" || !alertRpcs.has(request.name))
    .map((request) => `${request.kind} ${request.name}`), []);
});

test("stripe-webhook records a verified event once and acknowledges a redelivery as a duplicate", async () => {
  const processed = [];
  const { send } = await webhook({ processed });
  const first = await send(unhandled, { "stripe-signature": "t=1,v1=valid" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(processed, ["evt_synthetic_1"]);
  const again = await send(unhandled, { "stripe-signature": "t=1,v1=valid" });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { received: true, processed: false, reason: "duplicate" });
  assert.deepEqual(processed, ["evt_synthetic_1"], "a redelivery is not processed twice");
});
