// What stripe-webhook does with the events Stripe sends after the subscription
// of a deleted account was cancelled (release audit H-1): the account, its
// subscriptions row and its customer mapping are gone by then. Every event
// must be acknowledged, or Stripe would send it again for days. The real
// handler and the real error reporter run against a Stripe SDK stand-in.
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
const deletedUser = "00000000-0000-4000-8000-000000000001";
const cancelled = {
  id: "sub_deleted_account",
  customer: "cus_deleted_account",
  status: "canceled",
  ended_at: 1_798_000_000,
  metadata: { user_id: deletedUser },
  items: { data: [{ price: { id: "price_monthly_plus", product: "prod_plus" } }] },
};

/** The webhook for an account whose rows no longer exist. */
async function webhook() {
  const processed = [];
  const background = [];
  const writes = [];
  const db = scriptedSupabase((request) => {
    if (request.kind === "rpc" && request.name === "record_edge_error_aggregate_v2") return { data: null, error: null };
    if (request.kind === "table" && request.name === "webhook_events") {
      if (request.operation === "select") {
        const eventId = request.filters.find(([method, column]) => method === "eq" && column === "stripe_event_id")?.[2];
        return { data: processed.includes(eventId) ? { id: 1 } : null, error: null };
      }
      processed.push(request.value?.stripe_event_id);
      return { data: null, error: null };
    }
    // Deleted with the account: nothing names the subscription or the customer.
    if (request.kind === "table" && request.operation === "select" &&
      ["subscriptions", "user_stripe_mapping", "users"].includes(request.name)) {
      return { data: null, error: null };
    }
    writes.push(`${request.operation} ${request.name}`);
    throw new Error(`Unexpected request ${request.kind} ${request.name} ${request.operation}`);
  });
  class Stripe {
    static createFetchHttpClient() {
      return {};
    }
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
    subscriptions = { retrieve: async () => cancelled };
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
  const send = async (event) => {
    const before = db.requests.length;
    const response = await handler(new Request("https://example.invalid/stripe-webhook", {
      method: "POST", headers: { "stripe-signature": "t=1,v1=valid" }, body: JSON.stringify(event),
    }));
    const body = await response.json();
    await Promise.all(background);
    const reports = db.requests.slice(before)
      .filter((request) => request.kind === "rpc" && request.name === "record_edge_error_aggregate_v2")
      .map((request) => request.args);
    return { status: response.status, body, reports };
  };
  return { send, processed, writes };
}

test("the cancel event of a deleted account's subscription is acknowledged quietly, once", async () => {
  const { send, processed, writes } = await webhook();
  const event = { id: "evt_cancelled", type: "customer.subscription.deleted", data: { object: cancelled } };

  const first = await send(event);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { received: true, processed: true, event_id: "evt_cancelled" });
  assert.deepEqual(first.reports, [], "nothing is wrong: the account was deleted on purpose");
  assert.deepEqual(processed, ["evt_cancelled"], "recorded, so Stripe does not send it again");
  assert.deepEqual(writes, [], "no account is changed and no email is sent");

  const again = await send(event);
  assert.equal(again.status, 200);
  assert.equal(again.body.reason, "duplicate");
});

test("the other events a cancellation can bring are acknowledged too", async () => {
  const { send, processed, writes } = await webhook();
  const events = [
    // Sent when something else changed first; the handler reads the subscription from Stripe again.
    { id: "evt_updated", type: "customer.subscription.updated", data: { object: cancelled, previous_attributes: {} } },
    // A plan change that was scheduled ends with the subscription.
    { id: "evt_schedule", type: "subscription_schedule.canceled", data: { object: {
      id: "sub_sched_1", subscription: cancelled.id, phases: [{ items: [{ price: "price_yearly_plus" }] }],
    } } },
  ];
  for (const event of events) {
    const { status, body, reports } = await send(event);
    assert.equal(status, 200, event.type);
    assert.equal(body.processed, true, event.type);
    assert.deepEqual(reports.filter((report) => report.p_severity === "critical"), [], event.type);
  }
  assert.deepEqual(processed, events.map((event) => event.id));
  assert.deepEqual(writes, []);
});
