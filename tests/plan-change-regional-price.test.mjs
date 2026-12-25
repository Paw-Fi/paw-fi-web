// A plan change keeps the subscriber on the regional price of their own
// currency, the same price checkout picks, and the preview and the membership
// page show the amount and currency Stripe will charge (audit Q-10, S-W3).
// These run the real preview-subscription-change, update-subscription,
// get-subscription and create-checkout-session functions; Stripe is a stand-in
// that, like Stripe, never changes a subscription's currency.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getRegionalStripePriceLookupKey } from "../supabase/functions/shared/regional-pricing.generated.ts";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const regional = (id, target, interval, usd, others, version) => ({
  id, lookup_key: getRegionalStripePriceLookupKey(target, version), currency: "usd", unit_amount: usd,
  recurring: { interval }, currency_options: Object.fromEntries(
    Object.entries({ usd, ...others }).map(([currency, amount]) => [currency, { unit_amount: amount }]),
  ),
});
// The catalog prices checkout sells, and the older fixed prices of the settings.
const CATALOG = {
  price_reg_m: regional("price_reg_m", "plus_monthly", "month", 1099, { eur: 499, jpy: 890 }),
  price_reg_y: regional("price_reg_y", "plus_yearly", "year", 7999, { eur: 2999, jpy: 5300 }),
};
// A catalog price of an earlier version: 3.99 EUR a month then, 4.99 for new buyers today.
const EARLIER = { price_old_m: regional("price_old_m", "plus_monthly", "month", 999, { eur: 399, isk: 149000 }, 1) };
const FIXED = {
  price_fixed_m: { id: "price_fixed_m", lookup_key: null, currency: "usd", unit_amount: 499, recurring: { interval: "month" } },
  price_fixed_y: { id: "price_fixed_y", lookup_key: null, currency: "usd", unit_amount: 3499, recurring: { interval: "year" } },
};
const amountIn = (price, currency) =>
  price.currency === currency ? price.unit_amount : price.currency_options?.[currency]?.unit_amount;
const stripeRefusal = (message) => Object.assign(new Error(message), { type: "StripeInvalidRequestError" });

/** One subscriber: the account row, and Stripe's subscription with its fixed currency. */
function subscriber({ currency = "eur", price = "price_reg_m", catalogSynced = true, provider = "stripe" } = {}) {
  const prices = { ...(catalogSynced ? CATALOG : {}), ...EARLIER, ...FIXED };
  const state = {
    row: {
      id: "22222222-2222-4222-8222-222222222222", user_id: USER, provider, plan: "plus", status: "active",
      billing_interval: prices[price].recurring.interval === "year" ? "yearly" : "monthly",
      stripe_subscription_id: provider === "stripe" ? "sub_1" : null,
      stripe_customer_id: provider === "stripe" ? "cus_1" : null,
      current_period_end: "2027-01-12T00:00:00+00:00", cancel_at_period_end: false,
    },
    itemPrice: price,
    invoices: [],
    changes: [],
    saved: [],
    sessionConfig: null,
    stripeDown: false,
  };
  const subscriptionAtStripe = () => ({
    id: "sub_1", status: "active", customer: "cus_1", currency,
    current_period_start: 1_780_000_000, current_period_end: 1_782_592_000,
    default_payment_method: null, metadata: { user_id: USER },
    items: { data: [{ id: "si_1", price: structuredClone(prices[state.itemPrice]) }] },
  });
  const priceFor = (id) => {
    const amount = prices[id] && amountIn(prices[id], currency);
    if (!Number.isInteger(amount)) {
      throw stripeRefusal(`The price specified supports currencies of \`usd\` which doesn't include the expected currency of \`${currency}\`.`);
    }
    return amount;
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") {
      return { data: request.name === "get_user_subscription" ? [{ ...state.row }] : [], error: null };
    }
    if (request.name === "subscriptions") {
      if (request.operation === "select") return { data: { ...state.row }, error: null };
      state.saved.push(JSON.parse(JSON.stringify(request.value)));
      return { data: null, error: null };
    }
    if (request.name === "users") return { data: { id: USER, email: "user@example.test" }, error: null };
    if (request.name === "user_stripe_mapping") return { data: { user_id: USER, stripe_customer_id: "cus_1" }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  class Stripe {
    static createFetchHttpClient() {}
    prices = {
      list: async ({ lookup_keys }) => {
        if (state.stripeDown) throw new Error("connection lost");
        return { data: Object.values(prices).filter((candidate) => lookup_keys.includes(candidate.lookup_key)).map((candidate) => structuredClone(candidate)) };
      },
      retrieve: async (id) => {
        if (state.stripeDown) throw new Error("connection lost");
        return structuredClone(prices[id]);
      },
    };
    customers = { retrieve: async (id) => ({ id }) };
    subscriptions = {
      list: async () => ({ data: [] }),
      retrieve: async () => subscriptionAtStripe(),
      update: async (_id, params) => {
        priceFor(params.items[0].price);
        state.changes.push(params.items[0].price);
        state.itemPrice = params.items[0].price;
        return subscriptionAtStripe();
      },
    };
    invoices = {
      list: async () => ({ data: structuredClone(state.invoices) }),
      // Stripe bills the new price in the subscription's own currency.
      createPreview: async ({ subscription_details }) => {
        const amount = priceFor(subscription_details.items[0].price);
        return {
          currency, amount_due: amount - 200, subtotal: amount - 200, total: amount - 200,
          lines: { data: [
            { description: "Unused time", amount: -200, proration: true, period: {} },
            { description: "Moneko Plus", amount, proration: false, period: {} },
          ] },
        };
      },
    };
    checkout = {
      sessions: {
        list: async () => ({ data: [] }),
        create: async (config) => {
          state.sessionConfig = config;
          return { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay", client_secret: null, currency: config.currency };
        },
        listLineItems: async () => ({
          data: [{ price: { id: state.sessionConfig.line_items[0].price }, currency: state.sessionConfig.currency, amount_subtotal: 1 }],
        }),
        expire: async () => {},
      },
    };
  }
  const call = async (entry, method, body) => {
    let handler;
    await loadModule(entry, {
      env: {
        ENV: "production", SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key",
        SUPABASE_ANON_KEY: "anon", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
        STRIPE_MONTHLY_PLUS_PLAN_ID: "price_fixed_m", STRIPE_YEARLY_PLUS_PLAN_ID: "price_fixed_y",
        STRIPE_MONTHLY_PREMIUM_PLAN_ID: "price_premium_m", STRIPE_YEARLY_PREMIUM_PLAN_ID: "price_premium_y",
      },
      stubs: {
        "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
        "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
        "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
        "https://deno.land/std@0.177.0/uuid/mod.ts": { validate: (value) => value === USER },
        "https://esm.sh/stripe@13.10.0": { default: Stripe },
        "https://esm.sh/stripe@14.21.0": { default: Stripe },
        "shared/edge-error-alert.ts": {
          reportEdgeFunctionError: async () => true,
          reportEdgeFunctionErrorInBackground: () => {},
          withEdgeErrorReporting: (_name, run) => run,
        },
      },
      globals: { setTimeout: (run) => setTimeout(run, 0) },
    });
    const reply = await handler(
      new Request("https://example.invalid/f", {
        method,
        headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      }),
    );
    return { status: reply.status, body: await reply.json().catch(() => null) };
  };
  return {
    state,
    preview: (interval) =>
      call("preview-subscription-change/index.ts", "POST", { newPlan: "plus", newBillingInterval: interval }),
    change: (interval) =>
      call("update-subscription/index.ts", "POST", { action: "change_plan", plan: "plus", billingInterval: interval }),
    membershipPage: () => call("get-subscription/index.ts", "GET"),
    /** What a new buyer of this country is sold at checkout. */
    checkoutPrice: async (country, billingInterval) => {
      state.row = null;
      const reply = await call("create-checkout-session/index.ts", "POST", {
        plan: "plus", billingInterval, country, userId: USER, email: "user@example.test",
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return [state.sessionConfig.line_items[0].price, state.sessionConfig.currency];
    },
  };
}

for (const [who, currency, country, monthly, yearly] of [
  ["a euro subscriber", "eur", "IE", 499, 2999],
  ["a yen subscriber", "jpy", "JP", 890, 5300],
  ["a dollar subscriber", "usd", "US", 1099, 7999],
]) {
  test(`${who} who moves to yearly gets the yearly price of that currency, the one checkout sells`, async () => {
    const user = subscriber({ currency });
    const preview = await user.preview("yearly");
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    // The preview is Stripe's own calculation: 2 units of credit for unused time.
    assert.deepEqual(
      [preview.body.currency, preview.body.futureRecurringAmount, preview.body.immediateCharge],
      [currency, yearly, yearly - 200],
    );
    // The membership page's Confirm sends exactly the plan and period named here.
    assert.deepEqual([preview.body.newPlan, preview.body.newBillingInterval], ["plus", "yearly"]);

    const change = await user.change("yearly");
    assert.equal(change.status, 200, JSON.stringify(change.body));
    assert.deepEqual(user.state.changes, ["price_reg_y"]);
    assert.equal(user.state.saved.at(-1).current_price_id, "price_reg_y");
    assert.deepEqual(await subscriber({ currency }).checkoutPrice(country, "yearly"), ["price_reg_y", currency]);
  });

  test(`${who} sees on the membership page what each billing period costs in that currency`, async () => {
    const page = await subscriber({ currency }).membershipPage();
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.deepEqual({ ...page.body.plan_prices }, { currency, monthly, yearly });
  });
}

test("a yearly subscriber who moves to monthly gets the monthly price of that currency", async () => {
  const user = subscriber({ currency: "eur", price: "price_reg_y" });
  assert.equal((await user.preview("monthly")).body.futureRecurringAmount, 499);
  assert.equal((await user.change("monthly")).status, 200);
  assert.deepEqual(user.state.changes, ["price_reg_m"]);
});

test("a subscriber on an older fixed price keeps the fixed prices of the settings", async () => {
  // Unchanged: whether these subscribers should move to today's price is the owner's call.
  const user = subscriber({ currency: "usd", price: "price_fixed_m" });
  assert.equal((await user.preview("yearly")).body.futureRecurringAmount, 3499);
  assert.equal((await user.change("yearly")).status, 200);
  assert.deepEqual(user.state.changes, ["price_fixed_y"]);
  assert.deepEqual({ ...(await user.membershipPage()).body.plan_prices }, { currency: "usd", monthly: 499, yearly: 3499 });
});

test("the membership page shows what a subscriber pays now, and what the other period would cost", async () => {
  const user = subscriber({ currency: "eur", price: "price_old_m" });
  assert.deepEqual({ ...(await user.membershipPage()).body.plan_prices }, { currency: "eur", monthly: 399, yearly: 2999 });
  assert.equal((await user.change("yearly")).status, 200);
  assert.deepEqual(user.state.changes, ["price_reg_y"]);
});

test("before the catalog exists at Stripe, a dollar subscriber falls back to the fixed prices like checkout", async () => {
  const user = subscriber({ currency: "usd", price: "price_old_m", catalogSynced: false });
  assert.equal((await user.change("yearly")).status, 200);
  assert.deepEqual(user.state.changes, ["price_fixed_y"]);
  assert.deepEqual(
    await subscriber({ currency: "usd", price: "price_old_m", catalogSynced: false }).checkoutPrice("US", "yearly"),
    ["price_fixed_y", "usd"],
  );
});

for (const [why, options] of [
  ["Stripe has no price for the subscriber's currency", { currency: "eur", price: "price_old_m", catalogSynced: false }],
  ["the subscription's currency is not sold", { currency: "isk", price: "price_old_m" }],
]) {
  test(`a plan change is refused without touching Stripe when ${why}`, async () => {
    const user = subscriber(options);
    const preview = await user.preview("yearly");
    assert.deepEqual([preview.status, preview.body.code], [500, "PLAN_PRICING_UNAVAILABLE"]);
    const change = await user.change("yearly");
    assert.deepEqual([change.status, change.body.code], [500, "PLAN_PRICING_UNAVAILABLE"]);
    assert.deepEqual([user.state.changes, user.state.saved], [[], []]);
  });
}

test("the membership page still loads when Stripe cannot give the prices", async () => {
  const user = subscriber({ currency: "eur" });
  user.state.stripeDown = true;
  const page = await user.membershipPage();
  assert.equal(page.status, 200);
  assert.equal(page.body.subscription.plan, "plus");
  assert.equal(page.body.plan_prices ?? null, null);
});

test("an App Store subscriber gets no Stripe prices on the membership page", async () => {
  const page = await subscriber({ provider: "app_store" }).membershipPage();
  assert.equal(page.status, 200);
  assert.equal(page.body.plan_prices ?? null, null);
});

// Yen have no smaller unit: Stripe sends 890 for 890 yen, and 499 for 4.99 euros (audit L-12).
for (const [who, currency, paid, shown, sentence] of [
  ["a yen subscriber", "jpy", 890, 890, "You'll be charged 5100 JPY immediately (including prorated credit for unused time). New rate: 5300 JPY per year."],
  ["a euro subscriber", "eur", 499, 4.99, "You'll be charged 27.99 EUR immediately (including prorated credit for unused time). New rate: 29.99 EUR per year."],
]) {
  test(`${who} sees past invoices in the amounts that were paid`, async () => {
    const user = subscriber({ currency });
    user.state.invoices = [{
      id: "in_1", amount_paid: paid, currency, status: "paid", created: 1_780_000_000, hosted_invoice_url: null, invoice_pdf: null,
    }];
    const page = await user.membershipPage();
    assert.deepEqual(page.body.invoices.map((invoice) => [invoice.amount_paid, invoice.currency]), [[shown, currency]]);
  });

  test(`${who} is told the amounts of a plan change as they are charged`, async () => {
    const preview = await subscriber({ currency }).preview("yearly");
    assert.equal(preview.body.message, `Switching to yearly billing. ${sentence}`);
  });
}

test("someone without a running subscription is told the price of a new one as it is charged", async () => {
  const user = subscriber({ currency: "usd" });
  user.state.row.status = "paused";
  const preview = await user.preview("yearly");
  assert.deepEqual([preview.body.action, preview.body.message], ["new_subscription", "You'll be charged 34.99 USD per year"]);
});
