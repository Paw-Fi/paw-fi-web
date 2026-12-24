// After an App Store purchase moves to another account, the account it left
// holds no purchase any more and can buy on the website. Checkout refused it
// as "managed through an in-app purchase", because it looked at the store of
// the account's row and not at its plan (audit L-13).
// These run the real verify-iap-purchase (the move), both checkout functions,
// update-subscription, preview-subscription-change, verify-payment and
// stripe-webhook on two scripted accounts; Apple and Stripe are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const OLD = "22222222-2222-4222-8222-222222222222";
const NEW = "11111111-1111-4111-8111-111111111111";
const PRODUCT = "io.moneko.plus.monthly";
const PURCHASE = "2000";
const SESSION = "cs_test_old_account_0000001";
const DAY = 86_400_000;
const CHECKOUT = "create-checkout-session/index.ts";
const CHECKOUT_BY_EMAIL = "create-checkout-session-by-email/index.ts";
const jws = (payload) =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
const plain = (value) => JSON.parse(JSON.stringify(value));

/** Two accounts and one App Store purchase, which the old account holds at first. */
function twoAccounts({ lifetime = false } = {}) {
  const transaction = {
    transactionId: "2001", originalTransactionId: PURCHASE, bundleId: "io.moneko.app", productId: PRODUCT,
    purchaseDate: Date.now(), environment: "Production", appAccountToken: NEW, inAppOwnershipType: "PURCHASED",
    ...(lifetime ? { type: "Non-Consumable" } : { type: "Auto-Renewable Subscription", expiresDate: Date.now() + 30 * DAY }),
  };
  const held = {
    id: "row_old", user_id: OLD, provider: "app_store", status: "active", store_product_id: PRODUCT,
    app_store_original_transaction_id: PURCHASE, app_store_transaction_id: PURCHASE,
  };
  const state = {
    signedIn: NEW,
    rows: {
      [OLD]: lifetime
        ? { ...held, plan: "lifetime", lifetime_source: "app_store", lifetime_source_id: PURCHASE }
        : { ...held, plan: "plus", billing_interval: "monthly", current_period_end: new Date(Date.now() + 30 * DAY).toISOString() },
    },
    binding: { id: "binding_1", provider: "app_store", original_transaction_id: PURCHASE, user_id: OLD },
    sessionConfig: null,
  };
  const matching = (request) => {
    const wanted = request.filters.filter(([method]) => method === "eq");
    return Object.values(state.rows).find(
      (row) => wanted.length > 0 && wanted.every(([, column, value]) => row[column] === value),
    );
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: state.signedIn } }, error: null };
    if (request.kind === "rpc") {
      if (request.name !== "revoke_lifetime_entitlement_v1") return { data: 0, error: null };
      // What the database function does (20261205000000_production_schema_baseline.sql).
      const { p_user_id: user, p_source: source, p_source_id: sourceId } = request.args;
      const row = state.rows[user];
      const owned = row?.plan === "lifetime" && row.status === "active" &&
        row.lifetime_source === source && row.lifetime_source_id === sourceId;
      if (owned) {
        Object.assign(row, {
          provider: source, plan: "free", status: "canceled", store_product_id: null,
          app_store_transaction_id: null, app_store_original_transaction_id: null,
        });
      }
      return { data: owned, error: null };
    }
    if (request.name === "subscription_products") {
      return {
        data: { platform: "ios", plan: lifetime ? "lifetime" : "plus", billing_interval: lifetime ? null : "monthly", store_product_id: PRODUCT },
        error: null,
      };
    }
    if (request.name === "users") return { data: { id: state.signedIn, email: "user@example.test", full_name: "Zoë" }, error: null };
    if (request.name === "user_stripe_mapping") return { data: { user_id: state.signedIn, stripe_customer_id: "cus_1" }, error: null };
    if (request.name === "stripe_checkout_session_verifications") {
      return { data: request.operation === "select" ? { user_id: state.signedIn, plan: "plus" } : null, error: null };
    }
    if (request.name === "iap_account_bindings") {
      if (request.operation !== "select") Object.assign(state.binding, plain(request.value));
      return { data: { ...state.binding }, error: null };
    }
    if (request.name === "subscriptions") {
      // No shared members borrow from either account.
      if (request.head) return { data: null, count: 0, error: null };
      if (request.operation === "select") {
        const row = matching(request);
        return { data: row ? { ...row } : request.single ? null : [], error: null };
      }
      const user = request.value.user_id ?? matching(request)?.user_id;
      if (user) state.rows[user] = { ...state.rows[user], ...plain(request.value) };
      return { data: user && request.returning ? { ...state.rows[user] } : null, error: null };
    }
    return { data: request.single ? null : [], count: 0, error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    static createSubtleCryptoProvider() {}
    customers = { retrieve: async (id) => ({ id }) };
    prices = { list: async () => ({ data: [] }), retrieve: async (id) => ({ id, currency: "usd", unit_amount: 499 }) };
    products = { retrieve: async () => ({ name: "Moneko Plus" }) };
    invoices = { retrieve: async () => ({ amount_paid: 499, payment_intent: "pi_1" }) };
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
    subscriptions = { list: async () => ({ data: [] }), retrieve: async () => plain(state.paidAtStripe) };
    checkout = {
      sessions: {
        list: async () => ({ data: [] }),
        create: async (config) => {
          state.sessionConfig = config;
          return { id: SESSION, url: "https://checkout.stripe.com/c/pay", client_secret: null, currency: config.currency };
        },
        listLineItems: async () => ({ data: [{ price: { id: "price_1" }, currency: "usd", amount_subtotal: 499 }] }),
        expire: async () => {},
        retrieve: async (id) => ({
          id, mode: "subscription", payment_status: "paid", client_reference_id: state.signedIn,
          customer: "cus_1", subscription: state.paidAtStripe.id,
        }),
      },
    };
  }
  const handlers = {};
  const post = async (entry, body) => {
    if (!handlers[entry]) {
      await loadModule(entry, {
        env: {
          ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
          SUPABASE_ANON_KEY: "anon", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
          APPLE_BUNDLE_ID: "io.moneko.app", APPLE_APP_ID: "1", APPLE_APP_STORE_ISSUER_ID: "issuer",
          APPLE_APP_STORE_KEY_ID: "key", APPLE_APP_STORE_PRIVATE_KEY: "key", IAP_OWNERSHIP_BINDING_ENABLED: "true",
          STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
          STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
          EMAIL_CHECKOUT_TOKEN: "checkout-token",
        },
        stubs: {
          "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
          "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
          "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handlers[entry] = run; } },
          "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: (value) => value === OLD || value === NEW },
          "https://esm.sh/stripe@13.10.0": { default: Stripe },
          "https://esm.sh/stripe@14.21.0": { default: Stripe },
          "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno": {
            Environment: { SANDBOX: "Sandbox", PRODUCTION: "Production" },
            Status: { ACTIVE: 1, EXPIRED: 2, BILLING_RETRY: 3, BILLING_GRACE_PERIOD: 4, REVOKED: 5 },
            GetTransactionHistoryVersion: {}, Order: {}, ProductType: {},
          },
          "shared/app-store-api.ts": () => ({
            getValidatedAppStorePrivateKey: (value) => value,
            findAppStoreTransactionWithEnvironmentFallback: async () => ({ transaction, environment: "Production" }),
            findAppStoreSubscriptionStatusWithEnvironmentFallback: async () => ({
              subscription: { status: 1, originalTransactionId: PURCHASE, transaction, renewalInfo: { autoRenewStatus: 1 } },
              environment: "Production",
            }),
          }),
          "shared/email-service.ts": { sendUserEmail: async () => ({ success: true }) },
          "shared/edge-error-alert.ts": {
            reportEdgeFunctionError: async () => true,
            reportEdgeFunctionErrorInBackground: () => {},
            withEdgeErrorReporting: (_name, run) => run,
            markEdgeErrorReported: (response) => response,
          },
        },
        globals: { setTimeout: (run) => setTimeout(run, 0), console: { log() {}, error() {}, warn() {} } },
      });
    }
    const reply = await handlers[entry](
      new Request("https://example.invalid/f", {
        method: "POST",
        headers: {
          Authorization: "Bearer a.b.c", "Content-Type": "application/json", "x-checkout-token": "checkout-token",
          "stripe-signature": "x",
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: reply.status, body: await reply.json().catch(() => null) };
  };
  return {
    state,
    /** The new account restores the purchase on its iPhone: Moneko moves it there. */
    move: async () => {
      state.signedIn = NEW;
      const reply = await post("verify-iap-purchase/index.ts", {
        platform: "ios", storeProductId: PRODUCT, appAccountToken: NEW,
        verificationData: { serverVerificationData: jws(transaction), source: "app_store" },
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.equal(state.binding.user_id, NEW);
    },
    /** The row of an account: where its last purchase came from, its plan and status. */
    row: (user) => [state.rows[user]?.provider, state.rows[user]?.plan, state.rows[user]?.status],
    as: (user) => {
      state.signedIn = user;
      return {
        startCheckout: (entry) => post(entry, { plan: "plus", billingInterval: "monthly", userId: user, email: "user@example.test" }),
        changePlan: () => post("update-subscription/index.ts", { action: "change_plan", plan: "plus", billingInterval: "yearly" }),
        reviewPlan: () => post("preview-subscription-change/index.ts", { newPlan: "plus", newBillingInterval: "yearly" }),
        /** The account pays in Stripe's checkout, opens the success link, and Stripe sends its notice. */
        pay: async () => {
          state.paidAtStripe = {
            id: "sub_new", status: "active", customer: "cus_1", metadata: { user_id: user }, latest_invoice: "in_1",
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
            items: { data: [{ price: { id: "price_1", product: "prod_1", recurring: { interval: "month" } } }] },
          };
          const verified = await post("verify-payment/index.ts", { sessionId: SESSION });
          const notice = await post("stripe-webhook/index.ts", {
            id: "evt_1", type: "customer.subscription.created", data: { object: plain(state.paidAtStripe) },
          });
          return [verified.status, verified.body?.verified ?? verified.body, notice.status];
        },
      };
    },
  };
}

for (const entry of [CHECKOUT, CHECKOUT_BY_EMAIL]) {
  const name = entry.split("/")[0];

  test(`after an App Store subscription moved to another account, the account it left can buy on the website (${name})`, async () => {
    const accounts = twoAccounts();
    await accounts.move();
    // The purchase is with the new account; the old account is on the free plan.
    assert.deepEqual([accounts.row(NEW), accounts.row(OLD)], [["app_store", "plus", "active"], ["app_store", "free", "active"]]);

    const reply = await accounts.as(OLD).startCheckout(entry);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.checkoutUrl, "https://checkout.stripe.com/c/pay");
    // No second free trial for an account that was subscribed before.
    assert.equal(accounts.state.sessionConfig.subscription_data?.trial_period_days, undefined);
  });

  test(`the account that received the subscription still cannot start a Stripe checkout (${name})`, async () => {
    const accounts = twoAccounts();
    await accounts.move();
    const reply = await accounts.as(NEW).startCheckout(entry);
    assert.deepEqual([reply.status, reply.body.code], [400, "SUBSCRIPTION_MANAGED_IN_APP"]);
    assert.equal(accounts.state.sessionConfig, null);
  });

  test(`after an App Store Lifetime moved to another account, the account it left can buy on the website (${name})`, async () => {
    const accounts = twoAccounts({ lifetime: true });
    await accounts.move();
    assert.deepEqual([accounts.row(NEW), accounts.row(OLD)], [["app_store", "lifetime", "active"], ["app_store", "free", "canceled"]]);

    const reply = await accounts.as(OLD).startCheckout(entry);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.checkoutUrl, "https://checkout.stripe.com/c/pay");
  });
}

test("what the account the subscription left then buys on the website is its own Plus", async () => {
  const accounts = twoAccounts();
  await accounts.move();
  const old = accounts.as(OLD);
  assert.equal((await old.startCheckout(CHECKOUT)).status, 200);
  assert.deepEqual(await old.pay(), [200, true, 200]);
  assert.deepEqual(accounts.row(OLD), ["stripe", "plus", "active"]);
  assert.equal(accounts.state.rows[OLD].stripe_subscription_id, "sub_new");
  // The App Store purchase stays with the account it moved to.
  assert.deepEqual(accounts.row(NEW), ["app_store", "plus", "active"]);
});

test("the account the subscription left is sent to checkout when it picks a plan, not to the store", async () => {
  const accounts = twoAccounts();
  await accounts.move();
  const change = await accounts.as(OLD).changePlan();
  assert.deepEqual([change.status, change.body.action], [200, "redirect_to_checkout"]);
  const review = await accounts.as(OLD).reviewPlan();
  assert.deepEqual([review.status, review.body.action], [200, "new_subscription"]);
});

test("the account that received the subscription is still told to change its plan in the store", async () => {
  const accounts = twoAccounts();
  await accounts.move();
  const change = await accounts.as(NEW).changePlan();
  assert.deepEqual([change.status, change.body.code], [400, "SUBSCRIPTION_MANAGED_IN_APP"]);
});
