// stripe-webhook error classification: the real handler and the real edge
// error reporter run against a deterministic Stripe SDK stub; each stored
// report is read from the record_edge_error_aggregate_v2 call.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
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

async function webhook({ retrieveSubscription } = {}) {
  const processed = [];
  const background = [];
  const db = scriptedSupabase((request) => {
    if (request.kind === "rpc" && request.name === "record_edge_error_aggregate_v2") {
      return { data: null, error: null };
    }
    if (request.kind === "table" && request.name === "webhook_events" && request.operation === "select") {
      return { data: null, error: null };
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
      constructEventAsync: async (body, signature) => {
        if (signature !== "t=1,v1=valid") {
          throw new Error("No signatures found matching the expected signature for payload");
        }
        return JSON.parse(body);
      },
    };
    subscriptions = {
      retrieve: async (id) => retrieveSubscription(id),
    };
  }
  let handler;
  await loadModule("stripe-webhook/index.ts", {
    env,
    globals: { EdgeRuntime: { waitUntil: (task) => background.push(task) } },
    stubs: {
      "node:async_hooks": { AsyncLocalStorage },
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (callback) => { handler = callback; } },
      "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "https://esm.sh/stripe@13.10.0": { default: Stripe },
    },
  });
  const send = async (event, signature = "t=1,v1=valid") => {
    const response = await handler(new Request("https://example.invalid/stripe-webhook", {
      method: "POST", headers: { "stripe-signature": signature }, body: JSON.stringify(event),
    }));
    const body = await response.json();
    await Promise.all(background);
    const reports = db.requests
      .filter((request) => request.kind === "rpc" && request.name === "record_edge_error_aggregate_v2")
      .map((request) => request.args);
    return { status: response.status, body, reports };
  };
  return { send, processed };
}

test("a forged Stripe signature is counted as an expected refusal", async () => {
  const { send } = await webhook();
  const { status, reports } = await send({ id: "evt_forged", type: "invoice.paid", data: { object: {} } }, "t=1,v1=forged");
  assert.equal(status, 400);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].p_severity, "expected");
  assert.equal(reports[0].p_error_code, "WEBHOOK_SIGNATURE_INVALID");
});

test("an acknowledged payment event that can never be processed is reported once as critical", async () => {
  const { send, processed } = await webhook();
  const { status, body, reports } = await send({
    id: "evt_no_customer",
    type: "checkout.session.completed",
    data: { object: { id: "cs_synthetic", customer: null, mode: "payment" } },
  });
  assert.equal(status, 200);
  assert.equal(body.reason, "permanent_error");
  assert.deepEqual(processed, ["evt_no_customer"]);
  assert.equal(reports.length, 1, "the handler and the event-level catch must not both report");
  assert.equal(reports[0].p_severity, "critical");
  assert.equal(reports[0].p_error_code, "NO_CUSTOMER_ID");
  assert.equal(reports[0].p_persistence, "not_persisted");
  assert.equal(reports[0].p_phase, "handle_checkout_session_completed");
});

test("a transient failure answers 500 for redelivery and is reported exactly once", async () => {
  const { send, processed } = await webhook({
    retrieveSubscription: async () => {
      throw new Error("Stripe connection reset");
    },
  });
  const { status, reports } = await send({
    id: "evt_transient",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_synthetic", customer: "cus_synthetic" } },
  });
  assert.equal(status, 500);
  assert.deepEqual(processed, [], "the event stays unprocessed so Stripe redelivers it");
  assert.equal(reports.length, 1, "handler, event catch and request wrapper report one failure once");
  assert.equal(reports[0].p_severity, "error");
  assert.equal(reports[0].p_phase, "handle_subscription_updated");
});
