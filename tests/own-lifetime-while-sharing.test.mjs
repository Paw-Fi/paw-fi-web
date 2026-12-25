// Someone who shares another person's plan and pays for a Lifetime of their own
// owns a Lifetime from then on. The payment functions took the shared Lifetime
// for their own and saved nothing. It is their own only when the account is
// bound to nobody. These run the real functions on one scripted account; Stripe
// and Apple are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const SPACE = "33333333-3333-4333-8333-333333333333";
const SESSION = "cs_test_own_lifetime_0000001";
const PAYMENT = "pi_own_lifetime";
const APPLE_PURCHASE = "2000";
const APPLE_PRODUCT = "io.moneko.lifetime";
const plain = (value) => JSON.parse(JSON.stringify(value));
const jws = (payload) =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;

const ownerLifetime = {
  user_id: OWNER, provider: "stripe", plan: "lifetime", status: "active", bound_to_user_id: null,
  lifetime_source: "stripe", lifetime_source_id: "pi_owner",
};
const ownerPlus = {
  user_id: OWNER, provider: "stripe", plan: "plus", status: "active", bound_to_user_id: null,
  stripe_subscription_id: "sub_owner", current_period_end: "2099-01-01T00:00:00Z",
};
/** What the binding writes on a member's row: a copy of the owner's plan without purchase ids. */
const sharing = ({ stripe_subscription_id: _, lifetime_source_id: __, ...plan }) => ({
  ...plan, id: "row", user_id: USER, bound_to_user_id: OWNER, bound_to_household_id: SPACE,
  stripe_subscription_id: null, stripe_customer_id: null,
});
const applePurchase = {
  transactionId: APPLE_PURCHASE, originalTransactionId: APPLE_PURCHASE, bundleId: "io.moneko.app",
  productId: APPLE_PRODUCT, purchaseDate: Date.now(), environment: "Production", appAccountToken: USER,
  inAppOwnershipType: "PURCHASED", type: "Non-Consumable",
};
const charge = {
  id: "ch_1", paid: true, status: "succeeded", amount: 9900, amount_refunded: 0, refunded: false,
  customer: "cus_1", payment_intent: PAYMENT,
};

function account(row, owner = ownerLifetime) {
  const state = { rows: { [USER]: { ...row }, [OWNER]: { ...owner } }, canceled: [], reports: [] };
  const matching = (request) => {
    const wanted = request.filters.filter(([method]) => method === "eq");
    return Object.values(state.rows).find(
      (entry) => wanted.length > 0 && wanted.every(([, column, value]) => entry[column] === value),
    );
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: 0, error: null };
    if (request.name === "subscriptions") {
      if (request.operation === "select") {
        const found = matching(request);
        return { data: found ? { ...found } : request.single ? null : [], count: 0, error: null };
      }
      state.rows[USER] = { ...state.rows[USER], ...plain(request.value) };
      return { data: null, error: null };
    }
    if (request.name === "subscription_products") {
      return { data: { platform: "ios", plan: "lifetime", billing_interval: null, store_product_id: APPLE_PRODUCT }, error: null };
    }
    if (request.name === "stripe_checkout_session_verifications") return { data: { user_id: USER, plan: "lifetime" }, error: null };
    if (request.name === "user_stripe_mapping") return { data: { user_id: USER, stripe_customer_id: "cus_1" }, error: null };
    if (request.name === "users") return { data: { id: USER, email: "user@example.test", full_name: "Zoë" }, error: null };
    return { data: request.single ? null : [], count: 0, error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    static createSubtleCryptoProvider() {}
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
    checkout = {
      sessions: {
        list: async () => ({ data: [] }),
        create: async (config) => ({ id: SESSION, url: "https://checkout.stripe.com/c/pay", currency: config.currency }),
        retrieve: async () => ({
          id: SESSION, mode: "payment", payment_status: "paid", amount_total: 9900, client_reference_id: USER,
          customer: "cus_1", payment_intent: { id: PAYMENT, status: "succeeded" }, subscription: null,
        }),
        listLineItems: async () => ({ data: [{ price: { id: "price_lifetime" }, currency: "usd", amount_subtotal: 9900 }] }),
        expire: async () => {},
      },
    };
    customers = { retrieve: async (id) => ({ id }) };
    prices = {
      list: async () => ({ data: [{ id: "price_lifetime", currency: "usd", unit_amount: 9900 }] }),
      retrieve: async (id) => ({ id, currency: "usd", unit_amount: 9900 }),
    };
    products = { retrieve: async () => ({ name: "Moneko Lifetime" }) };
    charges = { list: async () => ({ data: [charge] }), retrieve: async () => charge };
    refunds = {
      retrieve: async (id) => ({
        id, status: "failed", failure_reason: "expired_or_canceled_card", amount: 9900, currency: "usd",
        customer: "cus_1", charge: charge.id, payment_intent: PAYMENT,
      }),
    };
    paymentIntents = { retrieve: async () => ({ id: PAYMENT, metadata: { plan: "lifetime", user_id: USER } }) };
    subscriptions = {
      list: async () => ({ data: [] }),
      cancel: async (id) => void state.canceled.push(id),
    };
  }
  const post = async (entry, body) => {
    let handler = null;
    await loadModule(entry, {
      env: {
        ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key", SUPABASE_ANON_KEY: "anon",
        STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_LIFETIME_PRICE_ID: "price_lifetime",
        STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
        STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
        EMAIL_CHECKOUT_TOKEN: "checkout-token",
        APPLE_BUNDLE_ID: "io.moneko.app", APPLE_APP_ID: "1", APPLE_APP_STORE_ISSUER_ID: "issuer",
        APPLE_APP_STORE_KEY_ID: "key", APPLE_APP_STORE_PRIVATE_KEY: "key", IAP_OWNERSHIP_BINDING_ENABLED: "false",
      },
      stubs: {
        "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
        "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
        "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
        "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: (value) => value === USER },
        "https://esm.sh/stripe@13.10.0": { default: Stripe },
        "https://esm.sh/stripe@14.21.0": { default: Stripe },
        "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno": {
          Environment: { SANDBOX: "Sandbox", PRODUCTION: "Production" },
          Status: { ACTIVE: 1, EXPIRED: 2, BILLING_RETRY: 3, BILLING_GRACE_PERIOD: 4, REVOKED: 5 },
          GetTransactionHistoryVersion: {}, Order: {}, ProductType: {},
        },
        "shared/app-store-api.ts": () => ({
          getValidatedAppStorePrivateKey: (value) => value,
          findAppStoreTransactionWithEnvironmentFallback: async () => ({ transaction: applePurchase, environment: "Production" }),
        }),
        "shared/email-service.ts": { sendUserEmail: async () => ({ success: true }) },
        "shared/edge-error-alert.ts": {
          reportEdgeFunctionError: async (report) => { state.reports.push(report.context?.phase ?? report.phase); return true; },
        },
      },
    });
    const reply = await handler(
      new Request("https://example.invalid/f", {
        method: "POST",
        headers: {
          Authorization: "Bearer a.b.c", "Content-Type": "application/json", "stripe-signature": "x",
          "x-checkout-token": "checkout-token",
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: reply.status, body: await reply.json().catch(() => null) };
  };
  const stripeNotice = (type, object) => post("stripe-webhook/index.ts", { id: `evt_${type}`, type, data: { object } });
  return {
    state,
    plan: () => {
      const { plan, status, bound_to_user_id: shares, lifetime_source: source, lifetime_source_id: purchase } = state.rows[USER];
      return { plan, status, shares, source, purchase };
    },
    startCheckout: (entry) => post(entry, { plan: "lifetime", userId: USER, email: "user@example.test" }),
    "the success page": () => post("verify-payment/index.ts", { sessionId: SESSION }),
    "Stripe's checkout notice": () =>
      stripeNotice("checkout.session.completed", {
        id: SESSION, mode: "payment", customer: "cus_1", payment_intent: PAYMENT, client_reference_id: USER,
        metadata: { user_id: USER, plan: "lifetime" },
      }),
    "Stripe's invoice notice": () =>
      stripeNotice("invoice.payment_succeeded", {
        id: "in_1", customer: "cus_1", payment_intent: PAYMENT, amount_paid: 9900, currency: "usd",
        lines: { data: [{ price: { id: "price_lifetime" } }] },
      }),
    refundFails: () => stripeNotice("refund.failed", { id: "re_1" }),
    "Apple's notice": () =>
      post("app-store-notifications/index.ts", {
        signedPayload: jws({
          notificationType: "ONE_TIME_CHARGE",
          data: { environment: "Production", signedTransactionInfo: jws(applePurchase) },
        }),
      }),
  };
}
const own = (source, purchase) => ({ plan: "lifetime", status: "active", shares: null, source, purchase });

for (const [notify, source, purchase] of [
  ["the success page", "stripe", PAYMENT],
  ["Stripe's checkout notice", "stripe", PAYMENT],
  ["Stripe's invoice notice", "stripe", PAYMENT],
  ["Apple's notice", "app_store", APPLE_PURCHASE],
]) {
  for (const [what, owner] of [["Lifetime", ownerLifetime], ["Plus", ownerPlus]]) {
    test(`a Lifetime paid while sharing somebody's ${what} is saved as their own (${notify})`, async () => {
      const payer = account(sharing(owner), owner);
      const reply = await payer[notify]();
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.deepEqual(payer.plan(), own(source, purchase));
      assert.deepEqual(payer.state.canceled, [], "the owner's subscription is not touched");
      assert.deepEqual(payer.state.reports, []);

      // The same payment again, by whichever way: it is known, nothing changes.
      assert.equal((await payer[notify]()).status, 200);
      assert.deepEqual([payer.plan(), payer.state.reports], [own(source, purchase), []]);
    });
  }

  test(`a second Lifetime of their own is still reported and changes nothing (${notify})`, async () => {
    const payer = account({ ...ownerLifetime, id: "row", user_id: USER, lifetime_source: "manual", lifetime_source_id: "by hand" });
    assert.equal((await payer[notify]()).status, 200);
    assert.deepEqual(payer.plan(), own("manual", "by hand"));
    assert.deepEqual(payer.state.reports, ["multiple_active_lifetime_grants_detected"]);
  });
}

test("a refund that fails gives the own Lifetime back, also when the account shares a plan by then", async () => {
  for (const owner of [ownerLifetime, ownerPlus]) {
    // The refund took the own Lifetime, and the account was bound to its Space's owner.
    const payer = account({ ...sharing(owner), lifetime_source: "stripe", lifetime_source_id: PAYMENT }, owner);
    assert.equal((await payer.refundFails()).status, 200);
    assert.deepEqual(payer.plan(), own("stripe", PAYMENT));
  }
  // Another payment than the one that was refunded gives nothing.
  const other = account({ ...sharing(ownerLifetime), lifetime_source_id: "pi_other" });
  assert.equal((await other.refundFails()).status, 200);
  assert.equal(other.plan().shares, OWNER);
});

for (const entry of ["create-checkout-session/index.ts", "create-checkout-session-by-email/index.ts"]) {
  test(`a shared Lifetime that has ended does not refuse an own one (${entry})`, async () => {
    // Support took the owner's Lifetime back by hand; the member's row still shows the copy.
    const member = account(sharing(ownerLifetime), { ...ownerLifetime, plan: "free" });
    const reply = await member.startCheckout(entry);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));

    const lifetimeOfTheirOwn = account({ ...ownerLifetime, id: "row", user_id: USER });
    assert.equal((await lifetimeOfTheirOwn.startCheckout(entry)).body.code, "LIFETIME_ALREADY_OWNED");
    assert.equal((await account(sharing(ownerLifetime)).startCheckout(entry)).body.code, "BOUND_TO_HOUSEHOLD");
  });
}
