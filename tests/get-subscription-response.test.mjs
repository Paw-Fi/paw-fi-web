// get-subscription answers from get_user_subscription, which returns only a
// few columns, and fills the rest from the subscriptions row. Mobile waits
// for a Stripe purchase to show up by matching plan, status, period end and
// billing interval (and, for yearly, the payment interval and commitment):
// with any of them missing, every Android purchase ended in "not activated".
// These run the real handler against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  STRIPE_SECRET_KEY: "sk_test",
};
const periodEnd = "2027-01-12T00:00:00+00:00";

function storedRow(overrides = {}) {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    user_id: USER,
    provider: "stripe",
    plan: "plus",
    status: "active",
    billing_interval: "monthly",
    payment_interval: null,
    commitment_months: null,
    commitment_end: null,
    current_period_end: periodEnd,
    cancel_at_period_end: false,
    stripe_subscription_id: null,
    stripe_customer_id: null,
    bound_to_user_id: null,
    bound_to_household_id: null,
    store_product_id: null,
    app_store_in_app_ownership_type: null,
    created_at: "2026-12-12T00:00:00+00:00",
    updated_at: "2026-12-12T00:00:00+00:00",
    ...overrides,
  };
}

// The columns get_user_subscription returns (20250629_subscription_functions.sql).
const rpcColumns = [
  "id", "plan", "status", "current_period_end", "next_payment_date",
  "cancel_at_period_end", "stripe_subscription_id", "stripe_customer_id",
  "created_at", "updated_at",
];
const rpcRow = (row) =>
  Object.fromEntries(rpcColumns.map((column) => [
    column,
    column === "next_payment_date"
      ? (row.cancel_at_period_end ? null : row.current_period_end)
      : row[column],
  ]));

async function getSubscription(row) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") {
      return request.token === "user-token"
        ? { data: { user: { id: USER } }, error: null }
        : { data: { user: null }, error: { message: "invalid token" } };
    }
    if (request.kind === "table" && request.name === "subscriptions") {
      return { data: row, error: null };
    }
    if (request.kind === "rpc" && request.name === "get_user_subscription") {
      return { data: row ? [rpcRow(row)] : [], error: null };
    }
    if (request.kind === "rpc" && request.name === "get_subscription_plan_features") {
      return { data: [], error: null };
    }
    throw new Error(`Unexpected request ${request.kind} ${request.name}`);
  });
  let handler = null;
  class Stripe {
    static createFetchHttpClient() {
      return {};
    }
    invoices = { list: async () => ({ data: [] }) };
    subscriptions = { retrieve: async () => ({}) };
  }
  await loadModule("get-subscription/index.ts", {
    env,
    stubs: {
      "https://deno.land/std@0.177.0/http/server.ts": {
        serve: (callback) => {
          handler = callback;
        },
      },
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "https://esm.sh/stripe@13.10.0": { default: Stripe },
    },
  });
  const response = await handler(new Request("https://example.invalid/get-subscription", {
    method: "GET",
    headers: { Authorization: "Bearer user-token" },
  }));
  return { status: response.status, body: await response.json() };
}

test("get-subscription returns the billing interval of a monthly Stripe purchase", async () => {
  const result = await getSubscription(storedRow());
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.subscription.billing_interval, "monthly");
});

test("get-subscription returns every field the mobile activation wait compares", async () => {
  const row = storedRow({ billing_interval: "yearly" });
  const { body } = await getSubscription(row);
  const subscription = body.subscription;
  // subscriptionMatchesPlanOption and Subscription.isSubscribed
  // (moneko-mobile subscription_checkout_shared.dart, subscription.dart).
  assert.equal(subscription.plan, "plus");
  assert.equal(subscription.status, "active");
  assert.equal(subscription.current_period_end, periodEnd);
  assert.equal(subscription.billing_interval, "yearly");
  assert.equal(subscription.provider, "stripe");
  assert.equal(subscription.payment_interval, null);
  assert.equal(subscription.commitment_months, null);
  assert.equal(subscription.commitment_end, null);
  assert.equal(subscription.is_system_granted_trial, false);
});

test("get-subscription keeps an App Store commitment's payment interval and term", async () => {
  const row = storedRow({
    provider: "app_store",
    billing_interval: "yearly",
    payment_interval: "monthly",
    commitment_months: 12,
    commitment_end: "2027-12-12T00:00:00+00:00",
    store_product_id: "moneko.plus.yearly.monthly",
  });
  const { body } = await getSubscription(row);
  assert.equal(body.subscription.billing_interval, "yearly");
  assert.equal(body.subscription.payment_interval, "monthly");
  assert.equal(body.subscription.commitment_months, 12);
  assert.equal(body.subscription.commitment_end, "2027-12-12T00:00:00+00:00");
});
