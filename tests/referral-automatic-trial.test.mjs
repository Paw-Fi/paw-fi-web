// A referral link works for a new account that has the 7-day trial Moneko gives
// at sign-up (release audit M-10). The real accept-referral function runs on a
// scripted account; Stripe is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterValue, loadModule, scriptedSupabase } from "./verify-harness.mjs";

const REFEREE = "11111111-1111-4111-8111-111111111111";
const REFERRER = "22222222-2222-4222-8222-222222222222";
const REFUSAL = "Referral is only available for new users without premium access";

/** What update-subscription writes for `grant_paywall_return_trial`. */
const automaticTrial = {
  provider: "stripe", plan: "plus", status: "trialing", stripe_subscription_id: null, stripe_customer_id: null,
  store_product_id: null, bound_to_user_id: null, bound_to_household_id: null,
};

/** One referee with the given subscription row, and Stripe with or without the promotion code. */
async function referral({ subscription, promotionCodes = [{ id: "promo_1", code: "LIFETIME50", active: true }] }) {
  const stripeCalls = [];
  const saved = [];
  // The function runs in its own realm; keep what it passes as plain values of this one.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: REFEREE } }, error: null };
    if (request.name === "referral_codes") {
      return { data: { id: "code-1", user_id: REFERRER, code: "FRIEND01", is_active: true }, error: null };
    }
    if (request.name === "user_contacts") return { data: { id: "contact-1", preferred_currency: "EUR" }, error: null };
    if (request.name === "subscriptions") return { data: subscription && { ...subscription }, error: null };
    if (request.name === "users") {
      return filterValue(request, "id") === REFERRER
        ? { data: { id: REFERRER, email: "referrer@example.test" }, error: null }
        : { data: { id: REFEREE, email: "referee@example.test", full_name: "Zoë" }, error: null };
    }
    if (request.name === "user_stripe_mapping") return { data: { stripe_customer_id: "cus_1" }, error: null };
    if (request.name === "referral_acceptances") {
      if (request.operation !== "select") saved.push(plain(request.value));
      return { data: request.single ? null : [], error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    customers = { retrieve: async (id) => ({ id }) };
    promotionCodes = {
      list: async (query) => {
        stripeCalls.push(["promotionCodes.list", plain(query)]);
        return { data: promotionCodes.filter(({ code, active }) => code === query.code && active === query.active) };
      },
    };
    checkout = {
      sessions: {
        create: async (config) => {
          stripeCalls.push(["checkout.sessions.create", plain(config)]);
          return { id: "cs_test_referral", url: "https://checkout.stripe.com/c/pay/referral" };
        },
      },
    };
  }
  let handler;
  await loadModule("accept-referral/index.ts", {
    env: {
      ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
      SUPABASE_ANON_KEY: "anon", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_LIFETIME_PRICE_ID: "price_lifetime",
      STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
      STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
    },
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "https://deno.land/std@0.168.0/http/server.ts": { serve: (run) => { handler = run; } },
      "https://esm.sh/stripe@14.21.0": { default: Stripe },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => true },
    },
    globals: { setTimeout: (run) => setTimeout(run, 0) },
  });
  const reply = await handler(
    new Request("https://example.invalid/functions/v1/accept-referral", {
      method: "POST",
      headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" },
      body: JSON.stringify({ code: "friend01" }),
    }),
  );
  return { status: reply.status, body: await reply.json(), stripeCalls, saved };
}

test("a new account with the automatic 7-day trial can accept a referral", async () => {
  const { status, body, stripeCalls, saved } = await referral({ subscription: automaticTrial });

  assert.deepEqual([status, body], [200, {
    success: true, checkoutUrl: "https://checkout.stripe.com/c/pay/referral", sessionId: "cs_test_referral",
  }]);
  const checkout = stripeCalls.find(([name]) => name === "checkout.sessions.create")[1];
  assert.deepEqual(
    [checkout.mode, checkout.line_items, checkout.discounts, checkout.metadata.checkout_type],
    ["payment", [{ price: "price_lifetime", quantity: 1 }], [{ promotion_code: "promo_1" }], "referral_acceptance"],
  );
  assert.deepEqual(saved.map(({ referee_user_id: referee, status: state }) => [referee, state]), [[REFEREE, "pending"]]);
});

test("an account without any subscription row can accept a referral, as before", async () => {
  assert.equal((await referral({ subscription: null })).status, 200);
});

// Second review of 6.0.5, point 6: 39 accounts that once shared somebody's Plus.
test("an account that is back on the free plan can accept a referral", async () => {
  for (const provider of ["stripe", "app_store"]) {
    const { status, body, saved } = await referral({ subscription: { ...automaticTrial, provider, plan: "free", status: "active" } });
    assert.deepEqual([status, body.error, saved.length], [200, undefined, 1], provider);
  }
});

for (const [name, subscription] of Object.entries({
  "a paid Plus plan": { ...automaticTrial, status: "active", stripe_subscription_id: "sub_1", stripe_customer_id: "cus_1" },
  "a Stripe trial that was started at checkout": { ...automaticTrial, stripe_subscription_id: "sub_trial", stripe_customer_id: "cus_1" },
  "an App Store trial": { ...automaticTrial, provider: "app_store", store_product_id: "yearly" },
  "a trial shared by a Space owner": { ...automaticTrial, bound_to_user_id: REFERRER, bound_to_household_id: "space-1" },
  "Lifetime": { ...automaticTrial, plan: "lifetime", status: "active" },
  "a canceled Lifetime": { ...automaticTrial, plan: "lifetime", status: "canceled" },
})) {
  test(`${name} still refuses a referral, and nothing is asked of Stripe`, async () => {
    const { status, body, stripeCalls, saved } = await referral({ subscription });
    assert.deepEqual([status, body.error, stripeCalls, saved], [400, REFUSAL, [], []]);
  });
}

test("without an active Stripe promotion code LIFETIME50 every referral is refused before checkout", async () => {
  for (const promotionCodes of [[], [{ id: "promo_1", code: "LIFETIME50", active: false }]]) {
    const { status, body, stripeCalls, saved } = await referral({ subscription: automaticTrial, promotionCodes });
    assert.deepEqual([status, body], [400, {
      error: "Referral discount unavailable",
      details: "The promotion code 'LIFETIME50' is not valid or has expired.",
    }]);
    assert.deepEqual(stripeCalls, [["promotionCodes.list", { code: "LIFETIME50", active: true, limit: 1 }]]);
    assert.deepEqual(saved, []);
  }
});
