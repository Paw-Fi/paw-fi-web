// Buying Plus on the iPhone with an old Stripe subscription on the account.
// These run the real purchase, App Store notice and Stripe webhook functions
// on one scripted account; Apple and Stripe are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, SUPABASE_JS } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const PRODUCT = "io.moneko.plus.monthly";
const APPLE = "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno";
const STRIPE = "https://esm.sh/stripe@13.10.0";
const DAY = 86_400_000;
const pausedTrial = {
  id: "row", user_id: USER, provider: "stripe", plan: "plus", status: "paused",
  stripe_subscription_id: "sub_old", stripe_customer_id: "cus_old",
  current_period_end: new Date(Date.now() - 30 * DAY).toISOString(),
};
const jws = (payload) =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
const transaction = {
  transactionId: "2000", originalTransactionId: "2000", bundleId: "io.moneko.app",
  productId: PRODUCT, purchaseDate: Date.now(), expiresDate: Date.now() + 30 * DAY,
  environment: "Production", appAccountToken: USER, inAppOwnershipType: "PURCHASED",
  type: "Auto-Renewable Subscription",
};

/** The account, and everything that happened to it and at Stripe, in order. */
function account(subscription, { cancel = () => ({}), saveFails = false, owner = null } = {}) {
  const events = [];
  const reports = [];
  const state = { row: subscription && { ...subscription } };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: 0, error: null };
    if (request.name === "subscription_products") {
      return { data: { platform: "ios", plan: "plus", billing_interval: "monthly", store_product_id: PRODUCT }, error: null };
    }
    if (request.name === "users") {
      return { data: { id: USER, email: "user@example.test", full_name: "Zoë" }, error: null };
    }
    if (request.name === "user_stripe_mapping") return { data: { user_id: USER }, error: null };
    if (request.name === "subscriptions") {
      if (request.operation === "select") {
        const row = request.filters.some(([, , value]) => value === OWNER) ? owner : state.row;
        return { data: row ? { ...row } : null, error: null };
      }
      if (saveFails) return { data: null, error: { message: "database unavailable" } };
      state.row = { ...state.row, ...JSON.parse(JSON.stringify(request.value)) };
      events.push(`saved ${state.row.provider} ${state.row.plan} ${state.row.status}`);
      return { data: null, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    static createSubtleCryptoProvider() {}
    subscriptions = {
      retrieve: async () => state.atStripe,
      cancel: async (id, options) => {
        events.push(`cancel ${id}`);
        assert.equal(options.prorate, false);
        return cancel();
      },
    };
    invoices = { retrieve: async () => ({ amount_paid: 999, payment_intent: "pi_charged" }) };
    refunds = { create: async ({ payment_intent }) => void events.push(`refund ${payment_intent}`) };
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
  }
  const load = (entry) =>
    loadModule(entry, {
      env: {
        ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
        SUPABASE_ANON_KEY: "anon", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
        APPLE_BUNDLE_ID: "io.moneko.app", APPLE_APP_ID: "1", APPLE_APP_STORE_ISSUER_ID: "issuer",
        APPLE_APP_STORE_KEY_ID: "key", APPLE_APP_STORE_PRIVATE_KEY: "key", IAP_OWNERSHIP_BINDING_ENABLED: "false",
        STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
        STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
      },
      stubs: {
        [SUPABASE_JS]: { createClient: db.createClient },
        "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
        "https://deno.land/std@0.177.0/http/server.ts": { serve: (handler) => { load.handler = handler; } },
        [STRIPE]: { default: Stripe },
        "https://esm.sh/stripe@14.21.0": { default: Stripe },
        [APPLE]: {
          Environment: { SANDBOX: "Sandbox", PRODUCTION: "Production" },
          Status: { ACTIVE: 1, EXPIRED: 2, BILLING_RETRY: 3, BILLING_GRACE_PERIOD: 4, REVOKED: 5 },
          GetTransactionHistoryVersion: {}, Order: {}, ProductType: {},
        },
        "shared/app-store-api.ts": () => ({
          getValidatedAppStorePrivateKey: (value) => value,
          findAppStoreTransactionWithEnvironmentFallback: async () => ({ transaction, environment: "Production" }),
          findAppStoreSubscriptionStatusWithEnvironmentFallback: async () => ({
            subscription: { status: 1, originalTransactionId: "2000", transaction, renewalInfo: { autoRenewStatus: 1 } },
            environment: "Production",
          }),
        }),
        "shared/edge-error-alert.ts": {
          reportEdgeFunctionError: async (report) => { reports.push(report); return true; },
        },
      },
      globals: { setTimeout: (run) => setTimeout(run, 0) },
    });
  const post = async (entry, body) => {
    await load(entry);
    const reply = await load.handler(
      new Request("https://example.invalid/f", {
        method: "POST",
        headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json", "stripe-signature": "x" },
        body: JSON.stringify(body),
      }),
    );
    return { status: reply.status, body: await reply.json().catch(() => null) };
  };
  return {
    state, events, reports,
    buy: () =>
      post("verify-iap-purchase/index.ts", {
        platform: "ios", storeProductId: PRODUCT, appAccountToken: USER,
        verificationData: { serverVerificationData: jws(transaction), source: "app_store" },
      }),
    appleNotice: () =>
      post("app-store-notifications/index.ts", {
        signedPayload: jws({ notificationType: "SUBSCRIBED", data: { environment: "Production", signedTransactionInfo: jws(transaction) } }),
      }),
    stripeNotice: (type, subscription) => {
      state.atStripe = subscription;
      return post("stripe-webhook/index.ts", { id: "evt_1", type, data: { object: subscription } });
    },
  };
}
const outage = () => {
  throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
};
const hasIphonePlus = ({ state }) =>
  assert.deepEqual([state.row.provider, state.row.plan, state.row.status], ["app_store", "plus", "active"]);

for (const [who, notify] of [["the purchase", "buy"], ["Apple's notice", "appleNotice"]]) {
  test(`${who} starts Plus on an account with a paused Stripe trial, then ends the trial`, async () => {
    const user = account(pausedTrial);
    const reply = await user[notify]();
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    hasIphonePlus(user);
    // Stripe announces the cancellation. While the account still named the
    // trial, that would have removed the Plus just bought.
    assert.deepEqual(user.events, ["saved app_store plus active", "cancel sub_old"]);
    assert.deepEqual(user.reports, []);
  });

  test(`${who} keeps Plus when Stripe can't be reached; the cancellation is retried, then reported`, async () => {
    const user = account(pausedTrial, { cancel: outage });
    assert.equal((await user[notify]()).status, 200);
    hasIphonePlus(user);
    assert.deepEqual(user.events, ["saved app_store plus active", "cancel sub_old", "cancel sub_old", "cancel sub_old"]);
    assert.deepEqual(
      user.reports.map(({ code, userId, recovery, context }) => [code, userId, recovery, context.stripeSubscriptionId]),
      [["REPLACED_STRIPE_SUBSCRIPTION_NOT_CANCELED", USER, "failed", "sub_old"]],
    );
  });

  test(`${who} leaves the trial alone when Plus could not be saved`, async () => {
    const user = account(pausedTrial, { saveFails: true });
    assert.equal((await user[notify]()).status, 500);
    assert.deepEqual(user.events, []);
    assert.equal(user.state.row.stripe_subscription_id, "sub_old");
  });
}

test("a trial Stripe no longer has needs no report", async () => {
  const gone = () => {
    throw Object.assign(new Error("No such subscription"), { type: "StripeInvalidRequestError", code: "resource_missing" });
  };
  const user = account(pausedTrial, { cancel: gone });
  assert.equal((await user.buy()).status, 200);
  assert.deepEqual([user.events.length, user.reports], [2, []]);
});

test("someone who lost their shared Plus can buy their own", async () => {
  // As remove_household_subscription_binding leaves the account.
  const user = account({ ...pausedTrial, plan: "free", status: "active", stripe_subscription_id: null, stripe_customer_id: null });
  assert.equal((await user.buy()).status, 200);
  hasIphonePlus(user);
  assert.deepEqual(user.events, ["saved app_store plus active"]);
});

/** What sharing writes on the member's row: a copy of the owner's plan, nothing of their own at Stripe. */
const shares = (plan) => ({
  ...plan, id: "row", user_id: USER, bound_to_user_id: OWNER, stripe_subscription_id: null, stripe_customer_id: null,
});

test("someone still bound to a shared trial that has ended can buy their own", async () => {
  // Such a trial ends without a notice, so the member's row keeps saying "trialing".
  const owner = { ...pausedTrial, user_id: OWNER, status: "trialing", stripe_subscription_id: null, stripe_customer_id: null };
  const user = account(shares(owner), { owner });
  const reply = await user.buy();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  hasIphonePlus(user);
  assert.equal(user.state.row.bound_to_user_id, null);
  assert.deepEqual(user.events, ["saved app_store plus active"]);
});

test("while the shared plan runs, a purchase is refused and nothing changes", async () => {
  const owner = { ...pausedTrial, user_id: OWNER, status: "active", current_period_end: new Date(Date.now() + 30 * DAY).toISOString() };
  const user = account(shares(owner), { owner });
  const reply = await user.buy();
  assert.deepEqual([reply.status, reply.body.code], [400, "BOUND_TO_HOUSEHOLD"]);
  assert.deepEqual([user.events, user.state.row.bound_to_user_id], [[], OWNER]);
});

for (const status of ["active", "trialing", "past_due"]) {
  test(`a Stripe subscription that is ${status} still has to be canceled first`, async () => {
    const user = account({ ...pausedTrial, status });
    const reply = await user.buy();
    assert.deepEqual([reply.status, reply.body.code], [409, "SUBSCRIPTION_MANAGED_BY_STRIPE"]);
    assert.deepEqual(user.events, []);
  });
}

test("an old trial that resumes and charges during an iPhone Plus is canceled and refunded", async () => {
  const user = account({ ...pausedTrial, provider: "app_store", status: "active", stripe_subscription_id: null });
  const reply = await user.stripeNotice("customer.subscription.resumed", {
    id: "sub_old", customer: "cus_old", status: "active", latest_invoice: "in_1", items: { data: [] },
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(user.events, ["cancel sub_old", "refund pi_charged"]);
  hasIphonePlus(user);
});
