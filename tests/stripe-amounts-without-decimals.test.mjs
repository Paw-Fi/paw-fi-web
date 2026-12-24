// Yen and won have no smaller unit: Stripe sends 1500 for ¥1,500. The emails
// about payments and refunds, and the support lookup, divided every amount by
// 100 and showed ¥15 (audit L-12). These run the real stripe-webhook and
// creator-user-lookup functions. The invoice list and the sentences of a plan
// change are covered in plan-change-regional-price.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGIONAL_PRICING_MARKETS } from "../supabase/functions/shared/regional-pricing.generated.ts";
import * as website from "../src/lib/stripe-amount.ts";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const env = {
  ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
  SUPABASE_ANON_KEY: "anon", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
  STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
  STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_3", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_4",
};
const errorAlerts = {
  reportEdgeFunctionError: async () => true,
  reportEdgeFunctionErrorInBackground: () => {},
  withEdgeErrorReporting: (_name, run) => run,
};
const inAMonth = Math.floor(Date.now() / 1000) + 30 * 86_400;

/** The Stripe webhook of one subscriber; `notice` returns every email a notice sends. */
const subscriberAtStripe = (() => {
  const emails = [];
  const refunds = {};
  let handler;
  let notices = 0;
  const row = {
    user_id: USER, provider: "stripe", plan: "plus", status: "active", billing_interval: "monthly",
    stripe_subscription_id: "sub_1", stripe_customer_id: "cus_1",
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "rpc") return { data: 0, error: null };
    if (request.name === "users") return { data: { id: USER, email: "user@example.test", full_name: "Aiko" }, error: null };
    if (request.name === "user_stripe_mapping") return { data: { user_id: USER, stripe_customer_id: "cus_1" }, error: null };
    if (request.name === "subscriptions") return { data: request.operation === "select" ? { ...row } : null, error: null };
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    webhooks = { constructEventAsync: async (body) => JSON.parse(body) };
    customers = { retrieve: async (id) => ({ id, invoice_settings: { default_payment_method: "pm_1" } }) };
    prices = { list: async () => ({ data: [] }) };
    products = { retrieve: async () => ({ name: "Moneko Plus" }) };
    refunds = { retrieve: async (id) => structuredClone(refunds[id]) };
    subscriptions = {
      list: async () => ({ data: [] }),
      retrieve: async (id) => ({
        id, status: "active", customer: "cus_1", metadata: { user_id: USER }, current_period_end: inAMonth,
        items: { data: [{ price: { id: "price_1", product: "prod_1", recurring: { interval: "month" } } }] },
      }),
    };
  }
  return {
    async notice(type, object) {
      if (!handler) {
        await loadModule("stripe-webhook/index.ts", {
          env,
          stubs: {
            "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
            "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
            "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
            "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: (value) => value === USER },
            "https://esm.sh/stripe@13.10.0": { default: Stripe },
            "https://esm.sh/stripe@14.21.0": { default: Stripe },
            "shared/email-service.ts": {
              sendUserEmail: async (_to, _name, template) => { emails.push(template); return { success: true }; },
            },
            "shared/edge-error-alert.ts": errorAlerts,
          },
          globals: { setTimeout: (run) => setTimeout(run, 0), console: { log() {}, error() {}, warn() {} } },
        });
      }
      emails.length = 0;
      notices += 1;
      const sent = { ...object, id: `${object.id}_${notices}` };
      refunds[sent.id] = sent;
      const reply = await handler(
        new Request("https://example.invalid/stripe-webhook", {
          method: "POST",
          headers: { "Content-Type": "application/json", "stripe-signature": "x" },
          body: JSON.stringify({ id: `evt_${notices}`, type, data: { object: sent } }),
        }),
      );
      assert.equal(reply.status, 200, await reply.text());
      return [...emails];
    },
  };
})();

const invoice = (fields) => ({
  id: "in", customer: "cus_1", subscription: "sub_1", number: "MNK-0001", status_transitions: { paid_at: 1_780_000_000 },
  hosted_invoice_url: "https://invoice.example/1", invoice_pdf: null, billing_reason: "subscription_cycle",
  lines: { data: [{ price: { id: "price_1", product: "prod_1" } }] }, ...fields,
});
const refund = (fields) => ({ id: "re", customer: "cus_1", ...fields });
const emailsAboutMoney = {
  "the receipt of a payment": (currency, amount) => ["invoice.payment_succeeded", invoice({ currency, amount_paid: amount })],
  "the request to confirm a payment": (currency, amount) => ["invoice.payment_action_required", invoice({ currency, amount_due: amount })],
  "an invoice that is to be paid": (currency, amount) =>
    ["invoice.finalized", invoice({ currency, amount_due: amount, collection_method: "send_invoice" })],
  "the notice of the next charge": (currency, amount) =>
    ["invoice.upcoming", invoice({ currency, amount_due: amount, next_payment_attempt: inAMonth, default_payment_method: "pm_1" })],
  "the confirmation of a refund": (currency, amount) => ["refund.created", refund({ currency, amount, status: "succeeded" })],
  "the notice of a refund that failed": (currency, amount) =>
    ["refund.failed", refund({ currency, amount, status: "failed", failure_reason: "expired_or_canceled_card" })],
};
/** Every amount of money a text states, as it is written. */
const amountsIn = (text) => [...new Set(text.match(/[¥₩$][\d.,]*\d/g) ?? [])];

for (const [currency, amount, written] of [["jpy", 1500, "¥1,500"], ["krw", 9900, "₩9,900"], ["usd", 1099, "$10.99"]]) {
  for (const [email, notice] of Object.entries(emailsAboutMoney)) {
    test(`${email} says ${written} when Stripe reports ${amount} ${currency.toUpperCase()}`, async () => {
      const emails = await subscriberAtStripe.notice(...notice(currency, amount));
      assert.deepEqual(emails.flatMap((sent) => amountsIn(sent.text)), [written]);
    });
  }
}

test("a Japanese reader gets the receipt in whole yen too", async () => {
  const [receipt] = await subscriberAtStripe.notice(...emailsAboutMoney["the receipt of a payment"]("jpy", 1500));
  // Japanese writes the yen sign in one of two widths.
  assert.deepEqual(receipt.localize("ja").text.match(/[¥￥][\d.,]*\d/g).map((yen) => yen.slice(1)), ["1,500"]);
});

test("the server and the website read a Stripe amount the same way", async () => {
  const server = await import("../supabase/functions/shared/stripe-amount.ts");
  const sold = Object.values(REGIONAL_PRICING_MARKETS);
  // Every currency Moneko sells in, Stripe's special cases, and how Stripe writes codes (lower case).
  for (const currency of [...sold.map((market) => market.currencyCode), "ISK", "UGX", "MGA", "XOF", "jpy", "usd"]) {
    assert.equal(server.stripeCurrencyDigits(currency), website.stripeCurrencyDigits(currency), currency);
    assert.equal(server.stripeAmountToNumber(123456, currency), website.stripeAmountToNumber(123456, currency), currency);
  }
  // The price catalog states the decimals of each currency itself.
  for (const market of sold) assert.equal(server.stripeCurrencyDigits(market.currencyCode), market.minorUnits, market.currencyCode);
  assert.deepEqual(
    ["jpy", "KRW", "usd", "ugx"].map((currency) => [server.stripeAmountToNumber(1500, currency), server.stripeAmountToFixed(1500, currency)]),
    [[1500, "1500"], [1500, "1500"], [15, "15.00"], [15, "15.00"]],
  );
});

/** The support lookup of one customer, as a creator opens it. */
async function supportLookup(currency, amount) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "users") {
      return request.filters.some(([method]) => method === "ilike")
        ? { data: [{ id: USER, email: "user@example.test" }], error: null }
        : { data: { is_creator: true }, error: null };
    }
    if (request.name === "subscriptions") return { data: { provider: "stripe", stripe_customer_id: "cus_1" }, error: null };
    return { data: request.single ? null : [], count: 0, error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    customers = { retrieve: async (id) => ({ id, currency, created: 1_780_000_000, metadata: {} }) };
    paymentMethods = { list: async () => ({ data: [] }) };
    invoices = {
      list: async () => ({
        data: [{ id: "in_1", number: "MNK-0001", status: "paid", amount_paid: amount, amount_due: amount, currency, created: 1_780_000_000, lines: { data: [] } }],
      }),
    };
    charges = {
      list: async () => ({
        data: [{ id: "ch_1", status: "succeeded", paid: true, amount, amount_captured: amount, amount_refunded: amount, currency, created: 1_780_000_000 }],
      }),
    };
  }
  let handler;
  await loadModule("creator-user-lookup/index.ts", {
    env,
    stubs: {
      "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
      "https://esm.sh/stripe@13.10.0": { default: Stripe },
      "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno": { Environment: { PRODUCTION: "Production", SANDBOX: "Sandbox" } },
      "shared/edge-error-alert.ts": errorAlerts,
    },
  });
  const reply = await handler(
    new Request("https://example.invalid/creator-user-lookup", {
      method: "POST",
      headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" },
      body: JSON.stringify({ email: "user@example.test" }),
    }),
  );
  const body = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(body));
  assert.equal(body.errors.stripe, undefined);
  const [paid] = body.stripe.invoices;
  const [charge] = body.stripe.charges;
  return [paid.amountPaid, paid.amountDue, charge.amount, charge.amountCaptured, charge.amountRefunded];
}

test("the support lookup lists a yen customer's invoices and charges in whole yen", async () => {
  assert.deepEqual(await supportLookup("jpy", 1500), [1500, 1500, 1500, 1500, 1500]);
});

test("the support lookup still lists a dollar customer's invoices and charges in dollars", async () => {
  assert.deepEqual(await supportLookup("usd", 1099), [10.99, 10.99, 10.99, 10.99, 10.99]);
});
