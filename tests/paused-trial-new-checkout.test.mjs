// A person whose Stripe trial is paused can start a new checkout, and the
// paused trial is ended once the new checkout completes, so it can never
// charge as well (owner decision 20 of 2026-12-24).
// These run the real checkout, verify-payment and stripe-webhook functions on
// one scripted account; Stripe is a stand-in that keeps its own subscriptions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SESSION = "cs_test_new_checkout_0000001";
const pausedTrial = {
  user_id: USER, provider: "stripe", plan: "plus", status: "paused",
  stripe_subscription_id: "sub_old", stripe_customer_id: "cus_1",
};
const plusItems = { data: [{ price: { id: "price_1", product: "prod_1", recurring: { interval: "month" } } }] };
const atStripe = (id, status) => ({
  id, status, customer: "cus_1", items: plusItems, metadata: { user_id: USER },
  current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400, latest_invoice: "in_new",
});
const outage = () => Object.assign(new Error("connection lost"), { type: "StripeConnectionError" });
const gone = (id) =>
  Object.assign(new Error(`No such subscription: '${id}'`), { type: "StripeInvalidRequestError", code: "resource_missing" });

/** One account and Stripe's view of its subscriptions, in order of what happened. */
function account({ row = pausedTrial, oldStatus = "paused" } = {}) {
  const events = [];
  const emails = [];
  const state = {
    row: row && { ...row },
    subscriptions: oldStatus ? { sub_old: atStripe("sub_old", oldStatus) } : {},
    cancelFails: false,
    sessionConfig: null,
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: 0, error: null };
    if (request.name === "users") return { data: { id: USER, email: "user@example.test", full_name: "Zoë" }, error: null };
    if (request.name === "user_stripe_mapping") return { data: { user_id: USER, stripe_customer_id: "cus_1" }, error: null };
    if (request.name === "stripe_checkout_session_verifications") {
      return { data: request.operation === "select" ? { user_id: USER, plan: "plus" } : null, error: null };
    }
    if (request.name === "subscriptions") {
      if (request.operation === "select") {
        const wanted = request.filters.find(([method, column]) => method === "eq" && column === "stripe_subscription_id")?.[2];
        const found = state.row && (wanted === undefined || state.row.stripe_subscription_id === wanted);
        return { data: found ? { ...state.row } : null, error: null };
      }
      state.row = { ...state.row, ...JSON.parse(JSON.stringify(request.value)) };
      events.push(`saved ${state.row.stripe_subscription_id} ${state.row.plan} ${state.row.status}`);
      return { data: null, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
    customers = { retrieve: async (id) => ({ id }) };
    prices = { list: async () => ({ data: [] }) };
    products = { retrieve: async () => ({ name: "Moneko Plus" }) };
    subscriptions = {
      list: async ({ status }) => ({
        data: Object.values(state.subscriptions)
          .filter((subscription) => status === "all" || subscription.status === status)
          .map((subscription) => ({ ...subscription })),
      }),
      retrieve: async (id) => {
        if (!state.subscriptions[id]) throw gone(id);
        return { ...state.subscriptions[id] };
      },
      cancel: async (id, options) => {
        events.push(`cancel ${id}`);
        assert.equal(options.prorate, false);
        if (state.cancelFails) throw outage();
        if (!state.subscriptions[id]) throw gone(id);
        state.subscriptions[id].status = "canceled";
        return { ...state.subscriptions[id] };
      },
    };
    invoices = { retrieve: async () => ({ amount_paid: 499, payment_intent: "pi_new" }) };
    refunds = { create: async ({ payment_intent }) => void events.push(`refund ${payment_intent}`) };
    checkout = {
      sessions: {
        list: async () => ({ data: [] }),
        create: async (config) => {
          state.sessionConfig = config;
          return { id: SESSION, url: "https://checkout.stripe.com/c/pay", client_secret: null, currency: config.currency };
        },
        listLineItems: async () => ({ data: [{ price: { id: "price_1" }, currency: "usd", amount_subtotal: 499 }] }),
        expire: async () => {},
        retrieve: async () => ({
          id: SESSION, mode: "subscription", payment_status: "paid", client_reference_id: USER,
          customer: "cus_1", subscription: "sub_new",
        }),
      },
    };
  }
  const handlers = {};
  const load = async (entry) => {
    if (handlers[entry]) return handlers[entry];
    await loadModule(entry, {
      env: {
        ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
        SUPABASE_ANON_KEY: "anon", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
        STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
        STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
        EMAIL_CHECKOUT_TOKEN: "checkout-token",
      },
      stubs: {
        "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
        "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
        "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handlers[entry] = run; } },
        "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: (value) => value === USER },
        "https://esm.sh/stripe@13.10.0": { default: Stripe },
        "https://esm.sh/stripe@14.21.0": { default: Stripe },
        "shared/email-service.ts": {
          sendUserEmail: async (_to, _name, template) => { emails.push(template.subject); return { success: true }; },
        },
        "shared/edge-error-alert.ts": {
          reportEdgeFunctionError: async () => true,
          reportEdgeFunctionErrorInBackground: () => {},
        },
      },
      globals: { setTimeout: (run) => setTimeout(run, 0) },
    });
    return handlers[entry];
  };
  const post = async (entry, body) => {
    const handler = await load(entry);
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
  let noticeNumber = 0;
  const notice = (type, object) => post("stripe-webhook/index.ts", { id: `evt_${++noticeNumber}`, type, data: { object } });
  return {
    state, events, emails,
    startCheckout: (entry = "create-checkout-session/index.ts") =>
      post(entry, { plan: "plus", billingInterval: "monthly", userId: USER, email: "user@example.test" }),
    /** The person pays: Stripe now has the new subscription. */
    pay: () => { state.subscriptions.sub_new = atStripe("sub_new", "active"); },
    openSuccessLink: () => post("verify-payment/index.ts", { sessionId: SESSION }),
    subscriptionNotice: (type, id) => notice(type, { ...state.subscriptions[id] }),
    checkoutCompleted: () =>
      notice("checkout.session.completed", {
        id: SESSION, mode: "subscription", payment_status: "paid", customer: "cus_1",
        subscription: "sub_new", client_reference_id: USER, metadata: { user_id: USER, plan: "plus" },
      }),
    plan: () => [state.row.stripe_subscription_id, state.row.plan, state.row.status],
    stripeStatus: (id) => state.subscriptions[id]?.status ?? null,
  };
}
const hasNewPlus = (user) => assert.deepEqual(user.plan(), ["sub_new", "plus", "active"]);

for (const entry of ["create-checkout-session/index.ts", "create-checkout-session-by-email/index.ts"]) {
  const name = entry.split("/")[0];
  test(`a person with a paused trial can start a new checkout, without a second trial (${name})`, async () => {
  const user = account();
  const reply = await user.startCheckout(entry);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.checkoutUrl, "https://checkout.stripe.com/c/pay");
  assert.equal(user.state.sessionConfig.payment_method_collection, "always");
  assert.equal(user.state.sessionConfig.subscription_data.trial_period_days, undefined);
  // Nothing ends before the person has paid.
  assert.deepEqual([user.events, user.stripeStatus("sub_old")], [[], "paused"]);
  });

  // An account that once shared somebody's Plus: "free", "active", nothing at Stripe.
  test(`an account that is back on the free plan can start a checkout (${name})`, async () => {
    const user = account({ row: { ...pausedTrial, plan: "free", status: "active", stripe_subscription_id: null }, oldStatus: null });
    const reply = await user.startCheckout(entry);
    assert.deepEqual([reply.status, reply.body.code], [200, undefined]);
  });

  for (const status of ["active", "trialing", "past_due", "incomplete"]) {
    test(`a Stripe subscription that is ${status} still blocks a second checkout (${name})`, async () => {
      const user = account({ row: { ...pausedTrial, status }, oldStatus: status });
      const reply = await user.startCheckout(entry);
      assert.deepEqual([reply.status, reply.body.code], [409, "ACTIVE_STRIPE_SUBSCRIPTION_EXISTS"]);
    });
  }
}

for (const [order, steps] of [
  ["the subscription notice comes first", ["created", "completed"]],
  ["the checkout notice comes first", ["completed", "created"]],
  ["the success page is first", ["verify", "created", "completed"]],
]) {
  test(`the new subscription gives Plus and ends the paused trial (${order})`, async () => {
    const user = account();
    user.pay();
    for (const step of steps) {
      const reply = step === "verify"
        ? await user.openSuccessLink()
        : step === "created"
          ? await user.subscriptionNotice("customer.subscription.created", "sub_new")
          : await user.checkoutCompleted();
      assert.equal(reply.status, 200, `${step}: ${JSON.stringify(reply.body)}`);
      if (step === "verify") assert.equal(reply.body.verified, true, JSON.stringify(reply.body));
      // From the first step on, the account has the Plus that was paid for.
      hasNewPlus(user);
    }
    assert.deepEqual([user.stripeStatus("sub_old"), user.stripeStatus("sub_new")], ["canceled", "active"]);
    // The account named the new subscription before the old one was ended, and
    // the new one was never canceled or refunded as a duplicate.
    assert.equal(user.events[0], "saved sub_new plus active");
    assert.deepEqual(user.events.filter((event) => !event.startsWith("saved")), ["cancel sub_old"]);

    // Stripe announces the end of the paused trial: Plus stays, no email says "canceled".
    const sent = user.emails.length;
    assert.equal((await user.subscriptionNotice("customer.subscription.deleted", "sub_old")).status, 200);
    hasNewPlus(user);
    assert.equal(user.emails.length, sent);
  });
}

test("the paused trial is ended on a later try when Stripe could not be reached", async () => {
  const user = account();
  user.pay();
  await user.subscriptionNotice("customer.subscription.created", "sub_new");
  user.state.cancelFails = true;
  // Stripe repeats a notice that was answered with an error.
  assert.equal((await user.checkoutCompleted()).status, 500);
  assert.equal(user.stripeStatus("sub_old"), "paused");
  hasNewPlus(user);

  user.state.cancelFails = false;
  assert.equal((await user.checkoutCompleted()).status, 200);
  assert.equal(user.stripeStatus("sub_old"), "canceled");
  hasNewPlus(user);
});

test("a repeated checkout notice finds nothing left to end", async () => {
  const user = account();
  user.pay();
  assert.equal((await user.checkoutCompleted()).status, 200);
  const before = [...user.events];
  assert.equal((await user.checkoutCompleted()).status, 200);
  assert.deepEqual(user.events.filter((event) => event.startsWith("cancel")), ["cancel sub_old"]);
  assert.deepEqual(user.events.slice(0, before.length), before);
});

test("a checkout without a paused trial ends nothing", async () => {
  const user = account({ row: null, oldStatus: null });
  user.pay();
  assert.equal((await user.checkoutCompleted()).status, 200);
  assert.deepEqual(user.events, []);
});

test("the success page still refuses a second subscription next to a running one", async () => {
  const user = account({ row: { ...pausedTrial, status: "active" }, oldStatus: "active" });
  user.pay();
  const reply = await user.openSuccessLink();
  assert.deepEqual([reply.status, reply.body.code], [409, "EXISTING_ENTITLEMENT_CONFLICT"]);
  assert.deepEqual(user.events, []);
});

test("a new subscription next to a running one is still canceled and refunded", async () => {
  const user = account({ row: { ...pausedTrial, status: "active" }, oldStatus: "active" });
  user.pay();
  assert.equal((await user.subscriptionNotice("customer.subscription.created", "sub_new")).status, 200);
  assert.deepEqual(user.events, ["cancel sub_new", "refund pi_new"]);
  assert.deepEqual(user.plan(), ["sub_old", "plus", "active"]);
});

test("a new subscription whose first payment is still open is not canceled as a duplicate", async () => {
  const user = account();
  user.state.subscriptions.sub_new = atStripe("sub_new", "incomplete");
  assert.equal((await user.subscriptionNotice("customer.subscription.created", "sub_new")).status, 200);
  assert.deepEqual(user.events.filter((event) => !event.startsWith("saved")), []);
  assert.equal(user.stripeStatus("sub_new"), "incomplete");
});

test("a paused trial that comes back to life next to the new Plus is canceled and refunded", async () => {
  // The safety net for a trial that could not be ended in three days of tries.
  const user = account({ row: { ...pausedTrial, stripe_subscription_id: "sub_new", status: "active" } });
  user.pay();
  user.state.subscriptions.sub_old.status = "active";
  assert.equal((await user.subscriptionNotice("customer.subscription.resumed", "sub_old")).status, 200);
  assert.deepEqual(user.events, ["cancel sub_old", "refund pi_new"]);
  hasNewPlus(user);
});
