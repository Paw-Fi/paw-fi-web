import assert from "node:assert/strict";
import { test } from "node:test";
import { countRoundTrips } from "./round-trips.mjs";
import { describeTrip } from "./verify-harness.mjs";

// How often the payment functions people wait for go to Stripe, Apple or the
// database before they answer. A call to Stripe or Apple takes 150 to 400 ms
// wherever the function runs. round-trips.mjs explains the steps.

const USER = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const ok = (data) => ({ data, error: null });
const failed = { data: null, error: { code: "57P01", message: "database unavailable" } };
const SIGN_IN = ["auth getUser"];
const down = () => {
  throw Object.assign(new Error("Stripe says no"), { type: "StripeInvalidRequestError", code: "resource_missing" });
};

/** A Stripe client whose every call is one wait, such as "stripe customers.retrieve". */
const stripeThat = (ask) => {
  const at = (path) =>
    new Proxy(() => {}, {
      get: (_target, name) => (typeof name === "string" && name !== "then" ? at([...path, name]) : undefined),
      apply: (_target, _self, args) => ask(`stripe ${path.join(".")}`, ...args),
    });
  return class Stripe {
    static createFetchHttpClient = () => ({});
    constructor() {
      return at([]);
    }
  };
};

/** One request to a payment function; `replies` answers its calls by name. */
async function pay(entry, replies, body, options = {}) {
  const made = [];
  const counted = await countRoundTrips(
    entry,
    (request) => {
      const trip = request.kind === "service" ? request.name : describeTrip(request);
      if (trip === "auth getUser") return ok({ user: { id: USER } });
      if (!(trip in replies)) throw new Error(`Asked for something new: ${trip}`);
      made.push([trip, JSON.parse(JSON.stringify((request.kind === "service" ? request.args : request.value) ?? null))]);
      const reply = replies[trip];
      return typeof reply === "function" ? reply(request) : reply;
    },
    {
      env: {
        ENV: "production", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
        STRIPE_MONTHLY_PLUS_PLAN_ID: "price_month", STRIPE_YEARLY_PLUS_PLAN_ID: "price_year",
        STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
        ...options.env,
      },
      services: (ask) => {
        const stripe = { default: stripeThat(ask) };
        return {
          stubs: {
            "https://esm.sh/stripe@13.10.0": stripe,
            // Loaded by 6.0.5 only, for the same tests on it (VERIFY_FUNCTIONS_DIR).
            "https://esm.sh/stripe@14.21.0": stripe,
            "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: () => true },
          },
          globals: options.globals?.(ask),
        };
      },
    },
  );
  const answer = await counted.call(body);
  return {
    ...answer,
    /** The arguments of every call of that name. */
    sent: (name) => made.filter(([trip]) => trip === name).map(([, value]) => value),
  };
}

// ── create-checkout-session: from "Continue" to Stripe's payment page ───────

const URL_ = "https://checkout.stripe.com/c/pay";
const PLUS = { plan: "plus", billingInterval: "monthly", country: "DE", currency: "EUR" };
const LIFETIME = { plan: "lifetime", country: "DE", currency: "EUR" };
const oneItem = (price = "price_eur") => ({ data: [{ price: { id: price }, currency: "eur", amount_subtotal: 499 }] });
const openSession = {
  id: "cs_open", url: `${URL_}/open`, client_secret: null, currency: "eur", mode: "subscription",
  metadata: {
    user_id: USER, plan: "plus", billing_interval: "monthly", commitment_months: "0", pricing_country: "DE",
    presentment_currency: "EUR", promo_code: "",
  },
};
const checkout = (body = {}, replies = {}) =>
  pay(
    "create-checkout-session/index.ts",
    {
      "stripe prices.list": { data: [{ id: "price_eur", currency: "eur", unit_amount: 499 }] },
      "select subscriptions": ok(null),
      "select users": ok({ email: "user@example.invalid", full_name: "Zoë" }),
      "select user_stripe_mapping": ok({ stripe_customer_id: "cus_1" }),
      "upsert user_stripe_mapping": ok(null),
      "stripe customers.retrieve": { id: "cus_1" },
      "stripe customers.create": { id: "cus_new" },
      "stripe subscriptions.list": { data: [] },
      "stripe checkout.sessions.list": { data: [] },
      "stripe promotionCodes.list": { data: [{ id: "promo_1" }] },
      // Like Stripe: the items only when they are asked for.
      "stripe checkout.sessions.create": ({ args: [config] }) => ({
        id: "cs_new", url: URL_, client_secret: null, currency: config.currency,
        ...(config.expand?.includes("line_items") ? { line_items: oneItem() } : {}),
      }),
      "stripe checkout.sessions.listLineItems": oneItem(),
      "stripe checkout.sessions.expire": {},
      "upsert stripe_checkout_session_verifications": ok(null),
      ...replies,
    },
    { ...PLUS, ...body },
  );
const ACCOUNT = ["select subscriptions", "select user_stripe_mapping", "select users", "stripe prices.list"];
const CREATE = ["stripe checkout.sessions.create"];
const KEEP = ["upsert stripe_checkout_session_verifications"];

test("the payment page opens after five waits, for a first purchase after seven", async () => {
  const known = await checkout();
  assert.deepEqual([known.status, known.body], [200, { clientSecret: null, checkoutUrl: URL_, sessionId: "cs_new" }]);
  assert.deepEqual(known.steps, [
    SIGN_IN, ACCOUNT, ["stripe checkout.sessions.list", "stripe customers.retrieve", "stripe subscriptions.list"], CREATE, KEEP,
  ]);
  const promo = await checkout({ promoCode: "SPRING" });
  assert.deepEqual(promo.steps[2], [
    "stripe checkout.sessions.list", "stripe customers.retrieve", "stripe promotionCodes.list", "stripe subscriptions.list",
  ]);
  assert.equal(promo.steps.length, 5);
  assert.deepEqual(promo.sent("stripe checkout.sessions.create")[0][0].discounts, [{ promotion_code: "promo_1" }]);
  // The first purchase: the customer is new at Stripe, there is nothing to look up.
  const first = await checkout({}, { "select user_stripe_mapping": ok(null) });
  assert.deepEqual(first.steps, [
    SIGN_IN, ACCOUNT, ["select user_stripe_mapping"], ["stripe customers.create"], ["upsert user_stripe_mapping"], CREATE, KEEP,
  ]);
  assert.equal(first.sent("stripe checkout.sessions.create")[0][0].customer, "cus_new");
  const lifetime = await checkout({ ...LIFETIME, billingInterval: undefined });
  assert.deepEqual(lifetime.steps, [
    SIGN_IN, ACCOUNT, ["stripe checkout.sessions.list", "stripe customers.retrieve"], CREATE, KEEP,
  ]);
});

test("a checkout is refused, continued and stopped as before", async () => {
  const result = async (body, replies) => {
    const { status, body: answer, sent } = await checkout(body, replies);
    const created = sent("stripe checkout.sessions.create").map(([config]) => config.customer);
    return [status, answer.code ?? answer.error ?? answer.sessionId, created.join(), sent("stripe checkout.sessions.expire").flat().join()];
  };
  const stored = (row) => ({ "select subscriptions": ({ filters }) => ok(filters.some(([, , value]) => value === OWNER) ? { plan: "plus", status: "active", bound_to_user_id: null, current_period_end: "2099-01-01T00:00:00Z" } : row) });
  const shared = stored({ provider: "stripe", plan: "plus", status: "active", bound_to_user_id: OWNER, bound_to_household_id: "home" });
  const live = { "stripe subscriptions.list": { data: [{ id: "sub_1", status: "past_due" }] } };
  const noUser = { "select users": ok(null) };
  const noPrice = { "stripe prices.list": { data: [] } };
  const open = { "stripe checkout.sessions.list": { data: [openSession] } };
  // Each line also fails everything that is checked later.
  assert.deepEqual(await result({}, { ...noPrice, ...shared, ...noUser, ...live }), [500, "CHECKOUT_PRICING_UNAVAILABLE", "", ""]);
  assert.deepEqual(await result({}, { ...shared, ...noUser, ...live }), [400, "BOUND_TO_HOUSEHOLD", "", ""]);
  const inStore = stored({ provider: "app_store", plan: "plus", status: "active", bound_to_user_id: null });
  assert.deepEqual(await result({}, { ...inStore, ...noUser, ...live }), [400, "SUBSCRIPTION_MANAGED_IN_APP", "", ""]);
  const owned = stored({ provider: "stripe", plan: "lifetime", status: "active", bound_to_user_id: null });
  assert.deepEqual(await result({ ...LIFETIME }, { ...owned, ...noUser }), [409, "LIFETIME_ALREADY_OWNED", "", ""]);
  assert.deepEqual(await result({}, { ...noUser, ...live }), [404, "User not found", "", ""]);
  assert.deepEqual(await result({ promoCode: "SPRING" }, { ...live, ...open, "stripe promotionCodes.list": { data: [] } }), [409, "ACTIVE_STRIPE_SUBSCRIPTION_EXISTS", "", ""]);
  assert.deepEqual(await result({}, { "stripe subscriptions.list": down, ...open }), [500, "Internal server error", "", ""]);
  // Somebody who comes back to a page they had already opened.
  assert.deepEqual(await result({}, open), [200, "cs_open", "", ""]);
  // Its price has changed since: that page ends and a new one is made.
  let asked = 0;
  assert.deepEqual(
    await result({}, { ...open, "stripe checkout.sessions.listLineItems": () => (asked++ ? oneItem() : oneItem("price_old")) }),
    [200, "cs_new", "cus_1", "cs_open"],
  );
  // The stored customer is gone at Stripe: a new one, and nothing of the old one counts.
  assert.deepEqual(await result({}, { "stripe customers.retrieve": down, "stripe subscriptions.list": ({ args: [{ customer }] }) => (customer === "cus_1" ? down() : { data: [] }) }), [200, "cs_new", "cus_new", ""]);
  assert.deepEqual(await result({ promoCode: "SPRING" }, { "stripe promotionCodes.list": { data: [] } }), [400, "Invalid promotion code", "", ""]);
  assert.deepEqual(await result({ promoCode: "SPRING" }, { "stripe promotionCodes.list": down }), [400, "Invalid promotion code", "", ""]);
  // Stripe made a page with another price, or its proof can't be stored: nobody gets it.
  const wrongPrice = {
    "stripe checkout.sessions.create": { id: "cs_new", url: URL_, currency: "eur", line_items: oneItem("price_other") },
    "stripe checkout.sessions.listLineItems": oneItem("price_other"),
  };
  assert.deepEqual(await result({}, wrongPrice), [500, "CHECKOUT_PRICE_ID_MISMATCH", "cus_1", "cs_new"]);
  assert.deepEqual(await result({}, { "upsert stripe_checkout_session_verifications": failed }), [500, "Failed to prepare checkout session", "cus_1", "cs_new"]);
  // A page without its items is asked for them.
  assert.deepEqual(await result({}, { "stripe checkout.sessions.create": { id: "cs_new", url: URL_, currency: "eur" } }), [200, "cs_new", "cus_1", ""]);
});

// ── verify-payment: back in Moneko after paying ─────────────────────────────

const SESSION = "cs_test_a_paid_checkout_1";
const month = 30 * 86_400;
const now = Math.floor(Date.now() / 1000);
const boughtPlus = {
  id: "sub_new", status: "active", customer: "cus_1", current_period_end: now + month, trial_start: null, trial_end: null,
  cancel_at_period_end: false, default_payment_method: null, metadata: { user_id: USER },
  items: { data: [{ price: { id: "price_month", recurring: { interval: "month" } } }] },
};
const lifetimeLine = { data: [{ price: { id: "price_life" } }], has_more: false };
/** Stripe's session: what was bought only as far as it is asked for. */
const paid = (session, { expands = true } = {}) => ({ args: [id, params] }) => {
  const wants = (name) => expands && params?.expand?.includes(name);
  const { subscription, line_items, ...rest } = session;
  return {
    id, payment_status: "paid", client_reference_id: USER, customer: "cus_1", ...rest,
    subscription: wants("subscription") ? subscription : (subscription?.id ?? null),
    ...(wants("line_items") ? { line_items } : {}),
  };
};
const plusSession = { mode: "subscription", subscription: boughtPlus, payment_intent: null };
const lifetimeSession = { mode: "payment", subscription: null, payment_intent: "pi_1", amount_total: 9900, line_items: lifetimeLine };
const verify = (session, replies = {}, options = {}) =>
  pay(
    "verify-payment/index.ts",
    {
      "stripe checkout.sessions.retrieve": paid(session, options),
      "stripe checkout.sessions.listLineItems": lifetimeLine,
      "stripe subscriptions.retrieve": boughtPlus,
      "stripe charges.list": { data: [{ paid: true, amount: 9900, amount_refunded: 0 }] },
      "select subscriptions": ok(null),
      "upsert subscriptions": ok(null),
      "rpc cascade_subscription_upgrade": ok(0),
      ...replies,
    },
    { sessionId: SESSION },
    { env: { STRIPE_LIFETIME_PRICE_ID: "price_life" } },
  );
const SAVE = [["select subscriptions"], ["upsert subscriptions"], ["rpc cascade_subscription_upgrade"]];

test("two tabs that open a first purchase together share one Stripe customer", async () => {
  const secondTab = (replies) => {
    let stored = null;
    return checkout({}, {
      // While this tab looks up the price, the other one stores its customer.
      "stripe prices.list": () => {
        queueMicrotask(() => (stored = { stripe_customer_id: "cus_other_tab" }));
        return { data: [{ id: "price_eur", currency: "eur", unit_amount: 499 }] };
      },
      "select user_stripe_mapping": () => ok(stored),
      ...replies,
    });
  };
  const second = await secondTab();
  assert.equal(second.status, 200);
  assert.deepEqual(second.sent("stripe customers.create"), []);
  assert.equal(second.sent("stripe checkout.sessions.create")[0][0].customer, "cus_other_tab");
  // What was paid there is found: no second subscription.
  const paid = await secondTab({ "stripe subscriptions.list": { data: [{ id: "sub_1", status: "active" }] } });
  assert.deepEqual([paid.status, paid.body.code], [409, "ACTIVE_STRIPE_SUBSCRIPTION_EXISTS"]);
});

test("a payment is confirmed after one question to Stripe for Plus and two for Lifetime", async () => {
  const plus = await verify(plusSession);
  assert.deepEqual(plus.steps, [SIGN_IN, ["stripe checkout.sessions.retrieve"], ...SAVE]);
  assert.deepEqual([plus.body.verified, plus.body.subscription.plan, plus.body.subscription.stripe_subscription_id], [true, "plus", "sub_new"]);
  const lifetime = await verify(lifetimeSession);
  assert.deepEqual(lifetime.steps, [SIGN_IN, ["stripe checkout.sessions.retrieve"], ["stripe charges.list"], ...SAVE]);
  assert.deepEqual([lifetime.body.verified, lifetime.body.subscription.plan], [true, "lifetime"]);
  // Stripe's answer without the details: they are asked for, and the same is stored.
  for (const [session, whole] of [[plusSession, plus], [lifetimeSession, lifetime]]) {
    const asked = await verify(session, {}, { expands: false });
    assert.equal(asked.steps.length, whole.steps.length + 1);
    assert.deepEqual(asked.body, whole.body);
    const stored = ([{ updated_at: _when, ...row }]) => row;
    assert.deepEqual(stored(asked.sent("upsert subscriptions")), stored(whole.sent("upsert subscriptions")));
  }
  // More lines than one answer holds are read completely.
  const many = await verify({ ...lifetimeSession, line_items: { data: [{ price: { id: "price_other" } }], has_more: true } });
  assert.deepEqual([many.body.verified, many.steps.length], [true, lifetime.steps.length + 1]);
});

// ── manage-payment-method: the saved cards ──────────────────────────────────

const card = (id) => ({ id, card: { brand: "visa", last4: "4242", exp_month: 1, exp_year: 2090 } });
const cards = (replies = {}) =>
  pay(
    "manage-payment-method/index.ts",
    {
      "select subscriptions": ok({ stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", bound_to_user_id: null }),
      "stripe paymentMethods.list": { data: [card("pm_1"), card("pm_2")] },
      "stripe customers.retrieve": { invoice_settings: { default_payment_method: "pm_2" } },
      "stripe subscriptions.retrieve": { default_payment_method: "pm_1" },
      ...replies,
    },
    { action: "list_payment_methods" },
  );

test("the saved cards come after three waits", async () => {
  const listed = await cards();
  assert.deepEqual(listed.steps, [
    SIGN_IN, ["select subscriptions"], ["stripe customers.retrieve", "stripe paymentMethods.list", "stripe subscriptions.retrieve"],
  ]);
  const chosen = async (replies) => {
    const { status, body } = await cards(replies);
    return [status, body.payment_methods?.filter((method) => method.is_default).map(({ id }) => id).join()];
  };
  const noDefault = { "stripe customers.retrieve": { invoice_settings: {} } };
  assert.deepEqual(await chosen(), [200, "pm_2"]);
  assert.deepEqual(await chosen(noDefault), [200, "pm_1"]);
  assert.deepEqual(await chosen({ ...noDefault, "stripe subscriptions.retrieve": {} }), [200, ""]);
  // The subscription only matters when the customer has no default card.
  assert.deepEqual(await chosen({ "stripe subscriptions.retrieve": down }), [200, "pm_2"]);
  assert.deepEqual(await chosen({ ...noDefault, "stripe subscriptions.retrieve": down }), [500, undefined]);
  assert.deepEqual(await chosen({ "stripe paymentMethods.list": down }), [500, undefined]);
});

// ── update-subscription: the trial of a new account ─────────────────────────

const trial = (replies = {}) =>
  pay(
    "update-subscription/index.ts",
    {
      "select subscriptions": { data: null, error: { code: "PGRST116", message: "no rows" } },
      "select users": ok({ id: USER, paywall_return_trial_granted_at: null }),
      "update users": ok({ id: USER }),
      "insert subscriptions": ok(null),
      ...replies,
    },
    { action: "grant_paywall_return_trial" },
  );

test("a new account gets its trial after four waits", async () => {
  const given = await trial();
  assert.deepEqual(given.steps, [SIGN_IN, ["select subscriptions", "select users"], ["update users"], ["insert subscriptions"]]);
  assert.equal(given.body.success, true);
  const [row] = given.sent("insert subscriptions");
  assert.deepEqual([row.user_id, row.plan, row.status], [USER, "plus", "trialing"]);
  const result = async (replies) => {
    const { status, body, sent } = await trial(replies);
    return [status, body.error, sent("update users").length, sent("insert subscriptions").length];
  };
  // What the account already has is said first, whatever the other read says.
  assert.deepEqual(await result({ "select subscriptions": ok({ id: "row", plan: "plus" }), "select users": failed }), [409, "Subscription already exists. Trial was not granted.", 0, 0]);
  assert.deepEqual(await result({ "select subscriptions": failed, "select users": failed }), [500, "Failed to fetch subscription", 0, 0]);
  assert.deepEqual(await result({ "select users": failed }), [500, "Failed to validate trial eligibility", 0, 0]);
  assert.deepEqual(await result({ "update users": ok(null) }), [409, "Return trial already granted previously", 1, 0]);
  // Two requests at once: the second gives its mark back.
  assert.deepEqual(await result({ "insert subscriptions": { data: null, error: { code: "23505", message: "duplicate" } } }), [409, "Subscription already exists. Trial was not granted.", 2, 1]);
});

// ── verify-iap-purchase: right after buying in the App Store ────────────────

const PRODUCT = "io.moneko.plus.monthly";
const jws = (payload) => `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
const bought = {
  transactionId: "2000", originalTransactionId: "2000", bundleId: "io.moneko.app", productId: PRODUCT,
  purchaseDate: Date.now(), expiresDate: Date.now() + month * 1000, environment: "Production", appAccountToken: USER,
  inAppOwnershipType: "PURCHASED", type: "Auto-Renewable Subscription",
};
/** The same subscription a month after a free trial. */
const renewed = { ...bought, originalTransactionId: "1000" };
const trialPurchase = { ...renewed, transactionId: "1000", expiresDate: Date.now() - 1000, offerDiscountType: "FREE_TRIAL" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const appleState = (transaction, status = 1) =>
  json({ data: [{ lastTransactions: [{ originalTransactionId: transaction.originalTransactionId, status, signedTransactionInfo: jws(transaction), signedRenewalInfo: jws({ autoRenewStatus: 1 }) }] }] });
const buy = (transaction, replies = {}) =>
  pay(
    "verify-iap-purchase/index.ts",
    {
      "select subscription_products": ok({ platform: "ios", plan: "plus", billing_interval: "monthly", store_product_id: PRODUCT }),
      "select subscriptions": ok(null),
      "apple transactions/2000": () => json({ signedTransactionInfo: jws(transaction) }),
      "apple transactions/1000": () => json({ signedTransactionInfo: jws(trialPurchase) }),
      "apple subscriptions/2000": () => appleState(transaction),
      "select users": ok({ id: USER }),
      "insert iap_events": ok({ id: "event" }),
      "upsert subscriptions": ok(null),
      "update app_store_notification_backlog": ok(null),
      "rpc cascade_subscription_upgrade": ok(0),
      ...replies,
    },
    {
      platform: "ios", storeProductId: PRODUCT, appAccountToken: USER,
      verificationData: { serverVerificationData: jws(transaction), source: "app_store" },
    },
    {
      env: {
        APPLE_BUNDLE_ID: "io.moneko.app", APPLE_APP_ID: "1", APPLE_APP_STORE_ISSUER_ID: "issuer", APPLE_APP_STORE_KEY_ID: "key",
        APPLE_APP_STORE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nMTIz\n-----END PRIVATE KEY-----", IAP_OWNERSHIP_BINDING_ENABLED: "false",
      },
      globals: (ask) => ({
        // Signing takes real time: here the questions to Apple leave together.
        crypto: { ...crypto, subtle: { importKey: async () => "key", sign: async () => new ArrayBuffer(64) } },
        fetch: (url) => ask(`apple ${new URL(url).pathname.split("/").slice(3).join("/")}`),
      }),
    },
  );
const stored = ({ sent }) => {
  const [{ updated_at: _when, ...row }] = sent("upsert subscriptions");
  return row;
};

test("a purchase in the App Store waits once for Apple", async () => {
  const wait = (...apple) => [
    SIGN_IN, ["select subscription_products", "select subscriptions"], apple, ["select users"], ["insert iap_events"],
    ["upsert subscriptions"], ["select subscriptions", "update app_store_notification_backlog"], ["rpc cascade_subscription_upgrade"],
  ];
  const first = await buy(bought);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.steps, wait("apple subscriptions/2000", "apple transactions/2000"));
  const row = stored(first);
  assert.deepEqual([row.plan, row.status, row.app_store_transaction_id, row.trial_start], ["plus", "active", "2000", null]);
  // A later purchase also asks for the first one, which was a trial.
  const later = await buy(renewed);
  assert.deepEqual(later.steps, wait("apple subscriptions/2000", "apple transactions/1000", "apple transactions/2000"));
  assert.equal(stored(later).trial_start, new Date(trialPurchase.purchaseDate).toISOString());
  // The trial is already known.
  const known = await buy(renewed, { "select subscriptions": ok({ provider: "app_store", plan: "plus", status: "canceled", app_store_original_transaction_id: "1000", trial_start: "2026-11-01T00:00:00.000Z" }) });
  assert.deepEqual(known.steps, first.steps);
  assert.equal(stored(known).trial_start, "2026-11-01T00:00:00.000Z");
});

test("Apple's early answer about a purchase counts only when it knows the purchase", async () => {
  const row = stored(await buy(renewed));
  const early = [
    () => appleState(trialPurchase, 2), () => json({ errorCode: 4040010 }, 404), () => json({}, 500), () => json({ data: [] }),
    () => { throw new Error("connection lost"); },
  ];
  for (const answer of early) {
    let asked = 0;
    const again = await buy(renewed, { "apple subscriptions/2000": () => (asked++ ? appleState(renewed) : answer()) });
    assert.deepEqual([asked, again.status], [2, 200]);
    assert.deepEqual(stored(again), row);
  }
  // Without the first purchase only the dates of the trial are missing.
  const noFirst = await buy(renewed, { "apple transactions/1000": () => json({}, 400), "apple history/1000": () => json({}, 400) });
  assert.deepEqual(stored(noFirst), { ...row, trial_start: null, trial_end: null });
  const refunded = await buy(renewed, { "apple transactions/2000": () => json({ signedTransactionInfo: jws({ ...renewed, revocationDate: 1 }) }) });
  assert.deepEqual([refunded.status, refunded.body, refunded.sent("upsert subscriptions")], [400, { error: "Purchase was refunded" }, []]);
  const unknown = await buy(bought, { "select subscription_products": ok(null), "select subscriptions": failed });
  assert.deepEqual([unknown.status, unknown.body], [400, { error: "Unknown product" }]);
});
