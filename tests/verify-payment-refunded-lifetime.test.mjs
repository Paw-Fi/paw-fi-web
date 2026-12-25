// A refunded Lifetime payment never gives Lifetime again (release audit H-2).
// These run the real verify-payment function on one scripted account; Stripe
// is a stand-in that answers with the checkout and the charges of its payment.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SESSION = "cs_test_lifetime_checkout_0001";
const PAYMENT = "pi_lifetime_1";
const paidCharge = { id: "ch_1", paid: true, status: "succeeded", amount: 9900, amount_refunded: 0, refunded: false };
const declinedCharge = { id: "ch_0", paid: false, status: "failed", amount: 9900, amount_refunded: 0, refunded: false };
// What revoke_lifetime_entitlement_v1 leaves after the webhook saw the refund.
const revokedRow = {
  user_id: USER, provider: "stripe", plan: "free", status: "canceled",
  lifetime_source: "stripe", lifetime_source_id: PAYMENT,
};

/** One account, one Lifetime checkout, and Stripe's charges for its payment. */
async function checkout({ charges = [paidCharge], row = null, paymentIntent = PAYMENT } = {}) {
  const state = { row: row && { ...row }, charges, saves: 0, chargeLookups: [] };
  const reports = [];
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: 0, error: null };
    if (request.name === "subscriptions") {
      if (request.operation === "select") return { data: state.row ? { ...state.row } : null, error: null };
      state.saves += 1;
      state.row = { ...state.row, ...JSON.parse(JSON.stringify(request.value)) };
      return { data: null, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    checkout = {
      sessions: {
        retrieve: async () => ({
          id: SESSION, mode: "payment", payment_status: "paid", amount_total: 9900,
          client_reference_id: USER, customer: "cus_1", payment_intent: paymentIntent, subscription: null,
        }),
        listLineItems: async () => ({ data: [{ price: { id: "price_lifetime" } }] }),
      },
    };
    charges = {
      list: async (params) => {
        state.chargeLookups.push({ ...params });
        if (state.charges instanceof Error) throw state.charges;
        return { data: state.charges };
      },
    };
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
        reportEdgeFunctionError: async (report) => { reports.push(report); return true; },
        reportEdgeFunctionErrorInBackground: (report) => { reports.push(report); },
      },
      "shared/stripe-retry.ts": { withRetry: async (run) => run() },
    },
  });
  /** Open the success link of the checkout (again). */
  const openSuccessLink = async () => {
    const reply = await handler(
      new Request("https://example.invalid/verify-payment", {
        method: "POST",
        headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: SESSION }),
      }),
    );
    return { status: reply.status, body: await reply.json() };
  };
  return { state, reports, openSuccessLink };
}
const plan = ({ state }) => [state.row?.plan ?? null, state.row?.status ?? null];

test("a paid Lifetime checkout that was not refunded gives Lifetime", async () => {
  const buyer = await checkout({ charges: [declinedCharge, paidCharge] });
  const reply = await buyer.openSuccessLink();
  assert.deepEqual([reply.status, reply.body.verified], [200, true], JSON.stringify(reply.body));
  assert.deepEqual(plan(buyer), ["lifetime", "active"]);
  assert.deepEqual(buyer.state.chargeLookups, [{ payment_intent: PAYMENT, limit: 100 }]);
});

for (const [how, refundedCharge] of [
  ["Stripe marks the charge refunded", { ...paidCharge, amount_refunded: 9900, refunded: true }],
  ["the refunds add up to the whole charge", { ...paidCharge, amount_refunded: 9900 }],
]) {
  test(`the old success link gives no Lifetime after a full refund (${how})`, async () => {
    const buyer = await checkout({ charges: [declinedCharge, refundedCharge], row: revokedRow });
    const reply = await buyer.openSuccessLink();
    assert.deepEqual(
      [reply.status, reply.body.verified, reply.body.code],
      [200, false, "PAYMENT_REFUNDED"],
      JSON.stringify(reply.body),
    );
    // The Web page ends on its failed state for an answer with `error`.
    assert.equal(typeof reply.body.error, "string");
    assert.deepEqual(plan(buyer), ["free", "canceled"]);
    assert.equal(buyer.state.saves, 0);
  });
}

test("a refund that Stripe's notice has not removed yet gives no confirmation either", async () => {
  const lifetime = { ...revokedRow, plan: "lifetime", status: "active" };
  const buyer = await checkout({ charges: [{ ...paidCharge, amount_refunded: 9900, refunded: true }], row: lifetime });
  const reply = await buyer.openSuccessLink();
  assert.deepEqual([reply.body.verified, reply.body.code], [false, "PAYMENT_REFUNDED"]);
  // Removing Lifetime stays the webhook's job: this check never takes it away.
  assert.deepEqual([plan(buyer), buyer.state.saves], [["lifetime", "active"], 0]);
});

test("a partial refund keeps Lifetime, as the webhook keeps it", async () => {
  const buyer = await checkout({ charges: [{ ...paidCharge, amount_refunded: 9899 }] });
  const reply = await buyer.openSuccessLink();
  assert.deepEqual([reply.status, reply.body.verified], [200, true], JSON.stringify(reply.body));
  assert.deepEqual(plan(buyer), ["lifetime", "active"]);
});

test("when Stripe cannot tell, the buyer is asked to try again and then gets Lifetime", async () => {
  const outage = Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
  const buyer = await checkout({ charges: outage });
  const first = await buyer.openSuccessLink();
  assert.deepEqual(
    [first.status, first.body.code, first.body.retryable, first.body.verified],
    [503, "PAYMENT_VERIFICATION_UNAVAILABLE", true, undefined],
    JSON.stringify(first.body),
  );
  assert.deepEqual([plan(buyer), buyer.state.saves], [[null, null], 0]);
  assert.deepEqual(buyer.reports.map((report) => [report.phase, report.severity]), [
    ["lookup_lifetime_payment_refund", "warning"],
  ]);

  buyer.state.charges = [paidCharge];
  const second = await buyer.openSuccessLink();
  assert.deepEqual([second.status, second.body.verified], [200, true], JSON.stringify(second.body));
  assert.deepEqual(plan(buyer), ["lifetime", "active"]);
});

test("a buyer who already has this Lifetime keeps it while Stripe cannot tell", async () => {
  const lifetime = { ...revokedRow, plan: "lifetime", status: "active" };
  const buyer = await checkout({ charges: new Error("connection lost"), row: lifetime });
  assert.equal((await buyer.openSuccessLink()).status, 503);
  assert.deepEqual([plan(buyer), buyer.state.saves], [["lifetime", "active"], 0]);
});
