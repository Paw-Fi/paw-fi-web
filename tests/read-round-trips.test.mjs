import assert from "node:assert/strict";
import { test } from "node:test";
import { countRoundTrips } from "./round-trips.mjs";
import { describeTrip } from "./verify-harness.mjs";

// How often the reads people wait for go to the database (or Stripe) before
// they answer. round-trips.mjs explains the steps; a new entry in a list below
// is a wait every reader gets.

const USER = "11111111-1111-4111-8111-111111111111";
const ok = (data) => ({ data, error: null });
const failed = { data: null, error: { code: "57P01", message: "database unavailable" } };
const SIGN_IN = ["auth getUser"];

/** Answers by the name of the call; one nobody expects fails the test. */
const answers = (replies) => (request) => {
  const trip = request.kind === "service" ? request.name : describeTrip(request);
  if (trip === "auth getUser") return replies[trip] ?? ok({ user: { id: USER } });
  if (!(trip in replies)) throw new Error(`Asked for something new: ${trip}`);
  const reply = replies[trip];
  return typeof reply === "function" ? reply(request) : reply;
};

// ── get-subscription: every start of the app ────────────────────────────────

const subscription = {
  id: "22222222-2222-4222-8222-222222222222", user_id: USER, provider: "stripe", plan: "plus", status: "active",
  billing_interval: "monthly", payment_interval: null, commitment_months: null, commitment_end: null,
  current_period_end: "2027-01-12T00:00:00+00:00", cancel_at_period_end: false, stripe_subscription_id: null,
  stripe_customer_id: null, bound_to_user_id: null, bound_to_household_id: null, store_product_id: null,
  app_store_in_app_ownership_type: null, created_at: "2026-12-12T00:00:00+00:00", updated_at: "2026-12-12T00:00:00+00:00",
};
const invoice = {
  id: "in_1", amount_paid: 499, currency: "eur", status: "paid", created: 1765500000,
  hosted_invoice_url: "https://stripe.invalid/in_1", invoice_pdf: "https://stripe.invalid/in_1.pdf",
};
const features = [{ feature: "bank_sync", included: true, limit_value: null }];

async function readSubscription(row, replies = {}) {
  let clients = 0;
  const counted = await countRoundTrips(
    "get-subscription/index.ts",
    answers({
      "select subscriptions": ok(row),
      "rpc get_user_subscription": ok(row ? [{ ...row }] : []),
      "rpc get_subscription_plan_features": ok(features),
      "stripe invoices": { data: [invoice] },
      "stripe subscription": { default_payment_method: { id: "pm_1", card: { brand: "visa", last4: "4242", exp_month: 1, exp_year: 2030 } }, items: { data: [] } },
      ...replies,
    }),
    {
      services: (ask) => ({
        stubs: {
          "https://esm.sh/stripe@13.10.0": {
            default: class Stripe {
              static createFetchHttpClient = () => ({});
              constructor() {
                clients += 1;
              }
              invoices = { list: () => ask("stripe invoices") };
              subscriptions = { retrieve: () => ask("stripe subscription") };
              prices = { list: () => ask("stripe prices"), retrieve: () => ask("stripe prices") };
            },
          },
        },
      }),
    },
  );
  return { ...(await counted.call(null, { method: "GET" })), clients };
}
const BOTH = ["rpc get_user_subscription", "select subscriptions"];
const FEATURES = "rpc get_subscription_plan_features";
const withCustomer = { ...subscription, plan: "lifetime", stripe_customer_id: "cus_1" };

test("the subscription of someone without a Stripe customer waits three times and never loads Stripe", async () => {
  const { steps, body, clients } = await readSubscription(subscription);
  assert.deepEqual(steps, [SIGN_IN, BOTH, [FEATURES]]);
  assert.deepEqual(body.features, features);
  assert.equal(clients, 0);
  const free = await readSubscription(null);
  assert.deepEqual(free.steps, [SIGN_IN, BOTH]);
  assert.equal(free.body.plan, "free");
  assert.equal(free.clients, 0);
});

test("invoices and payment method come while the plan's features are read", async () => {
  const lifetime = await readSubscription(withCustomer);
  assert.deepEqual(lifetime.steps, [SIGN_IN, BOTH, [FEATURES, "stripe invoices"]]);
  assert.equal(lifetime.body.invoices[0].amount_paid, 4.99);
  assert.equal(lifetime.body.payment_method, null);
  const recurring = await readSubscription({ ...withCustomer, stripe_subscription_id: "sub_1" });
  assert.deepEqual(recurring.steps, [SIGN_IN, BOTH, [FEATURES, "stripe invoices", "stripe subscription"]]);
  assert.equal(recurring.body.payment_method.last4, "4242");
});

test("a failing part of the subscription answers as before", async () => {
  const row = { ...withCustomer, stripe_subscription_id: "sub_1" };
  const lost = () => {
    throw new Error("Stripe is down");
  };
  // Without the invoices the payment method isn't shown either.
  const noInvoices = await readSubscription(row, { "stripe invoices": lost });
  assert.deepEqual([noInvoices.status, noInvoices.body.invoices, noInvoices.body.payment_method], [200, [], null]);
  const noMethod = await readSubscription(row, { "stripe subscription": lost });
  assert.deepEqual([noMethod.status, noMethod.body.invoices.length, noMethod.body.payment_method], [200, 1, null]);
  const noFeatures = await readSubscription(row, { [FEATURES]: failed });
  assert.deepEqual([noFeatures.status, noFeatures.body.features, noFeatures.body.invoices.length], [200, null, 1]);
  const noAnswer = await readSubscription(row, { "rpc get_user_subscription": failed });
  assert.deepEqual([noAnswer.status, noAnswer.body], [500, { error: "Failed to get subscription" }]);
  const noRow = await readSubscription(row, { "select subscriptions": failed });
  assert.deepEqual([noRow.status, noRow.body.subscription.is_system_granted_trial], [200, false]);
});
