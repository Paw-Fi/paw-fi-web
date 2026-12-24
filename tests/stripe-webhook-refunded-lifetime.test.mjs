// A Stripe notice that arrives (again) after the refund must not bring
// Lifetime back (release audit H-2). Stripe repeats a notice for up to three
// days while its handling fails, for example while the welcome email cannot be
// delivered. These run the real stripe-webhook function on one scripted
// account; Stripe and the email provider are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SESSION = "cs_test_lifetime_checkout_0001";
const PAYMENT = "pi_lifetime_1";
const paidCharge = {
  id: "ch_1", paid: true, status: "succeeded", amount: 9900, amount_refunded: 0, refunded: false,
  customer: "cus_1", payment_intent: PAYMENT,
};
const refundedCharge = { ...paidCharge, amount_refunded: 9900, refunded: true };
const checkoutNotice = {
  id: "evt_checkout", type: "checkout.session.completed",
  data: { object: { id: SESSION, mode: "payment", customer: "cus_1", payment_intent: PAYMENT, client_reference_id: USER, metadata: { user_id: USER, plan: "lifetime" } } },
};
const invoiceNotice = {
  id: "evt_invoice", type: "invoice.payment_succeeded",
  data: { object: { id: "in_1", customer: "cus_1", payment_intent: PAYMENT, amount_paid: 9900, currency: "usd", lines: { data: [{ price: { id: "price_lifetime" } }] } } },
};
const refundNotice = { id: "evt_refund", type: "charge.refunded", data: { object: refundedCharge } };

async function account() {
  const state = { row: null, charges: [paidCharge], emailWorks: true, processed: new Set() };
  const db = scriptedSupabase((request) => {
    if (request.kind === "rpc") {
      if (request.name === "revoke_lifetime_entitlement_v1") {
        // What the database function does for the payment that owns Lifetime.
        const owns = state.row?.plan === "lifetime" && state.row.lifetime_source_id === request.args.p_source_id;
        if (owns) state.row = { ...state.row, plan: "free", status: "canceled" };
        return { data: owns, error: null };
      }
      return { data: 0, error: null };
    }
    if (request.name === "webhook_events") {
      if (request.operation === "insert") {
        state.processed.add(request.value.event_id ?? request.value.id);
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }
    if (request.name === "stripe_checkout_session_verifications") return { data: { user_id: USER, plan: "lifetime" }, error: null };
    if (request.name === "user_stripe_mapping") return { data: { user_id: USER }, error: null };
    if (request.name === "users") return { data: { id: USER, email: "user@example.test", full_name: "Zoë" }, error: null };
    if (request.name === "subscriptions") {
      if (request.operation === "select") return { data: state.row ? { ...state.row } : null, error: null };
      state.row = { ...state.row, ...JSON.parse(JSON.stringify(request.value)) };
      return { data: null, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  const charges = async () => {
    if (state.charges instanceof Error) throw state.charges;
    return { data: state.charges };
  };
  class Stripe {
    static createFetchHttpClient() {}
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
    checkout = {
      sessions: {
        retrieve: async () => ({ id: SESSION, payment_status: "paid", amount_total: 9900, payment_intent: { id: PAYMENT, status: "succeeded" } }),
        listLineItems: async () => ({ data: [{ price: { id: "price_lifetime" } }] }),
      },
    };
    charges = { list: charges };
    paymentIntents = { retrieve: async () => ({ id: PAYMENT, metadata: { plan: "lifetime", user_id: USER } }) };
  }
  let handler = null;
  await loadModule("stripe-webhook/index.ts", {
    env: {
      ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
      STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_LIFETIME_PRICE_ID: "price_lifetime",
      STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
      STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
    },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
      "https://esm.sh/stripe@13.10.0": { default: Stripe },
      "shared/email-service.ts": {
        sendUserEmail: async () => (state.emailWorks ? { success: true } : { success: false, error: "address bounced" }),
      },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => true },
    },
  });
  /** Stripe delivers a notice; the HTTP status decides whether it repeats it. */
  const notice = async (event) => {
    const reply = await handler(
      new Request("https://example.invalid/stripe-webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": "x" },
        body: JSON.stringify(event),
      }),
    );
    return reply.status;
  };
  return { state, notice, plan: () => [state.row?.plan ?? null, state.row?.status ?? null] };
}

for (const [name, purchaseNotice] of [["checkout", checkoutNotice], ["invoice", invoiceNotice]]) {
  test(`the ${name} notice of a paid Lifetime purchase gives Lifetime`, async () => {
    const buyer = await account();
    assert.equal(await buyer.notice(purchaseNotice), 200);
    assert.deepEqual(buyer.plan(), ["lifetime", "active"]);
    assert.equal(buyer.state.row.lifetime_source_id, PAYMENT);
  });

  test(`the ${name} notice repeated after the refund does not bring Lifetime back`, async () => {
    const buyer = await account();
    // The purchase is granted, but its welcome email bounces: Stripe is told
    // to repeat the notice.
    buyer.state.emailWorks = false;
    assert.equal(await buyer.notice(purchaseNotice), 500);
    assert.deepEqual(buyer.plan(), ["lifetime", "active"]);

    // The owner refunds the payment; the refund notice removes Lifetime.
    buyer.state.charges = [refundedCharge];
    await buyer.notice(refundNotice);
    assert.deepEqual(buyer.plan(), ["free", "canceled"]);

    // Stripe repeats the purchase notice.
    buyer.state.emailWorks = true;
    assert.equal(await buyer.notice(purchaseNotice), 200);
    assert.deepEqual(buyer.plan(), ["free", "canceled"]);
  });

  test(`the ${name} notice is repeated, not dropped, while Stripe cannot tell about refunds`, async () => {
    const buyer = await account();
    buyer.state.charges = new Error("connection lost");
    assert.equal(await buyer.notice(purchaseNotice), 500);
    assert.deepEqual(buyer.plan(), [null, null]);

    buyer.state.charges = [paidCharge];
    assert.equal(await buyer.notice(purchaseNotice), 200);
    assert.deepEqual(buyer.plan(), ["lifetime", "active"]);
  });
}
