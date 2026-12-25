// Someone who buys Lifetime must not keep paying for the Plus subscription it
// replaces. stripe-webhook ends that subscription when its notice comes first.
// The success page can be faster: then verify-payment saves Lifetime, and the
// account no longer names the old subscription for the webhook to find. These
// run the real verify-payment function; Stripe is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SESSION = "cs_test_lifetime_checkout_0002";
const plusRow = {
  user_id: USER, provider: "stripe", plan: "plus", status: "active", billing_interval: "yearly",
  stripe_subscription_id: "sub_running", stripe_customer_id: "cus_1", current_period_end: "2027-06-01T00:00:00Z",
};

/** One account that has paid for Lifetime. `onCancel` answers Stripe's cancel call. */
async function buyer({ row, onCancel = () => ({ status: "canceled" }), saveError = null }) {
  const state = { row: row && { ...row }, canceled: [], reports: [] };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: 0, error: null };
    if (request.name === "subscriptions") {
      if (request.operation === "select") return { data: state.row ? { ...state.row } : null, error: null };
      if (saveError) return { data: null, error: saveError };
      state.row = { ...state.row, ...JSON.parse(JSON.stringify(request.value)) };
      return { data: null, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    checkout = { sessions: {
      retrieve: async () => ({
        id: SESSION, mode: "payment", payment_status: "paid", amount_total: 9900,
        client_reference_id: USER, customer: "cus_1", payment_intent: "pi_lifetime_2", subscription: null,
      }),
      listLineItems: async () => ({ data: [{ price: { id: "price_lifetime" } }] }),
    } };
    charges = { list: async () => ({ data: [{ id: "ch_1", paid: true, amount: 9900, amount_refunded: 0, refunded: false }] }) };
    subscriptions = { cancel: async (id, options) => {
      state.canceled.push({ id, options: { ...options }, planThen: state.row?.plan });
      return onCancel();
    } };
  }
  let handler = null;
  await loadModule("verify-payment/index.ts", {
    env: {
      SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key", SUPABASE_ANON_KEY: "anon",
      STRIPE_SECRET_KEY: "sk_test_x", STRIPE_LIFETIME_PRICE_ID: "price_lifetime",
    },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
      "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: (value) => value === USER },
      "https://esm.sh/stripe@13.10.0": { default: Stripe },
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionError: async (report) => { state.reports.push(report); return true; },
        reportEdgeFunctionErrorInBackground: (report) => { state.reports.push(report); },
      },
      "shared/stripe-retry.ts": { withRetry: async (run) => run() },
    },
  });
  const openSuccessPage = async () => {
    const reply = await handler(new Request("https://example.invalid/verify-payment", {
      method: "POST",
      headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: SESSION }),
    }));
    return { status: reply.status, body: await reply.json() };
  };
  return { state, openSuccessPage };
}

for (const [who, row] of [
  ["a paying Plus subscriber", plusRow],
  ["someone whose trial is paused", { ...plusRow, status: "paused" }],
]) {
  test(`Lifetime bought by ${who} ends the old subscription, also when the page is faster than Stripe's notice`, async () => {
    const { state, openSuccessPage } = await buyer({ row });
    const reply = await openSuccessPage();
    assert.deepEqual([reply.status, reply.body.verified], [200, true], JSON.stringify(reply.body));
    assert.deepEqual([state.row.plan, state.row.status, state.row.stripe_subscription_id], ["lifetime", "active", null]);
    // Lifetime is saved first: Stripe announces the cancellation, and the
    // account must no longer name that subscription by then.
    assert.deepEqual(state.canceled, [{ id: "sub_running", options: { prorate: false }, planThen: "lifetime" }]);
    assert.deepEqual(state.reports, []);

    // The page can be opened again at any time.
    assert.equal((await openSuccessPage()).body.verified, true);
    assert.equal(state.canceled.length, 1);
  });
}

test("a subscription Stripe no longer has is no error", async () => {
  const { state, openSuccessPage } = await buyer({
    row: plusRow,
    onCancel: () => { throw Object.assign(new Error("No such subscription"), { code: "resource_missing" }); },
  });
  assert.equal((await openSuccessPage()).body.verified, true);
  assert.deepEqual([state.row.plan, state.reports], ["lifetime", []]);
});

test("a cancellation that fails is reported with the subscription, and the buyer still has Lifetime", async () => {
  const { state, openSuccessPage } = await buyer({
    row: plusRow, onCancel: () => { throw new Error("connection lost"); },
  });
  assert.equal((await openSuccessPage()).body.verified, true);
  assert.equal(state.row.plan, "lifetime");
  assert.deepEqual(
    state.reports.map(({ functionName, code, context }) => [functionName, code, context.stripeSubscriptionId]),
    [["verify-payment", "REPLACED_STRIPE_SUBSCRIPTION_NOT_CANCELED", "sub_running"]],
  );
});

test("nothing is cancelled when Lifetime could not be saved, or when there is no subscription", async () => {
  const failed = await buyer({ row: plusRow, saveError: { message: "connection lost" } });
  assert.equal((await failed.openSuccessPage()).body.verified, false);
  assert.deepEqual([failed.state.row.plan, failed.state.canceled], ["plus", []]);

  for (const row of [null, { ...plusRow, plan: "free", status: "canceled", stripe_subscription_id: null }]) {
    const { state, openSuccessPage } = await buyer({ row });
    assert.equal((await openSuccessPage()).body.verified, true);
    assert.deepEqual([state.row.plan, state.canceled], ["lifetime", []]);
  }
});
