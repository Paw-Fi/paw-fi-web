import assert from "node:assert/strict";
import { test } from "node:test";
import { countRoundTrips } from "./round-trips.mjs";
import { describeTrip } from "./verify-harness.mjs";

// How often the payment functions people wait for go to Stripe or the database
// before they answer. A call to Stripe takes 150 to 400 ms wherever the
// function runs. round-trips.mjs explains the steps.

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
      },
      ...options,
      services: (ask) => {
        const stripe = { default: stripeThat(ask) };
        return {
          stubs: {
            "https://esm.sh/stripe@13.10.0": stripe,
            // Loaded by 6.0.5 only, for the same tests on it (VERIFY_FUNCTIONS_DIR).
            "https://esm.sh/stripe@14.21.0": stripe,
            "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: () => true },
          },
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

test("the payment page opens after five or six waits", async () => {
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
  assert.deepEqual(first.steps, [SIGN_IN, ACCOUNT, ["stripe customers.create"], ["upsert user_stripe_mapping"], CREATE, KEEP]);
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
