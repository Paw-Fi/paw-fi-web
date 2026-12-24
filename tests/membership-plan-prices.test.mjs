// The membership page shows the amount and currency Stripe charges: the
// subscriber's own prices, or what checkout charges in the visitor's country.
// It showed "$10.99" and "$79.99" to everyone (audit S-W3), and the
// confirmation of a plan change divided yen by 100 (audit Q-10).
// These render the production plan cards and confirmation dialog.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { translator } from "./support/i18n.mjs";

// VERIFY_SRC_DIR points the same tests at another checkout of src/, to show
// what an earlier version displayed.
const srcDir = process.env.VERIFY_SRC_DIR
  ? new URL(`file://${process.env.VERIFY_SRC_DIR.replace(/\/?$/, "/")}`)
  : new URL("../src/", import.meta.url);
const catalog = await import(new URL("data/regional-pricing.generated.ts", srcDir));
const stripeAmount = await import(new URL("lib/stripe-amount.ts", srcDir)).catch(() => ({}));

const anything = new Proxy({}, { get: (_target, key) => key });

/** Runs a production source file with the given modules in place of its imports. */
function load(path, modules, globals = {}) {
  const compiled = ts.transpileModule(readFileSync(new URL(path, srcDir), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  runInNewContext(compiled, { exports, Intl, require: (name) => modules[name] ?? anything, ...globals });
  return exports;
}

const react = {
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (make) => make(),
  useCallback: (run) => run,
};
const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "fragment" };
const i18n = {
  "@/i18n/react": { useT: translator, useLocale: () => "en", useLocalized: (value) => value },
  "@/i18n/locales": { getLocaleInfo: () => ({ intl: "en-US" }), lowerInSentence: (text) => text },
};

/** Every text the rendered component shows. */
function texts(node, found = []) {
  if (typeof node === "string" || typeof node === "number") found.push(String(node));
  else if (Array.isArray(node)) node.forEach((child) => texts(child, found));
  else if (node?.props) texts(node.props.children, found);
  return found;
}

/** The plan cards as someone in `country` sees them. */
function planCards({ country = "US", planPrices, billingInterval }) {
  const regionalPricing = load(
    "lib/regional-pricing.ts",
    {
      "@/data/regional-pricing.generated": catalog,
      "@/lib/stripe-amount": stripeAmount,
      "@/lib/timezone-to-country": { getCountryCodeFromTimezone: () => null },
    },
    { window: { localStorage: { getItem: () => country } }, navigator: { languages: ["en-US"] } },
  );
  const { PlanSelector } = load("components/membership/PlanSelector.tsx", {
    react,
    "react/jsx-runtime": jsx,
    ...i18n,
    "framer-motion": { AnimatePresence: "presence", motion: { div: "div" } },
    "@/data/pricing-plans": load("data/pricing-plans.ts", {}),
    "@/lib/regional-pricing": regionalPricing,
    "@/utils/subscription": { isSystemGrantedFreeTrialUser: () => false },
    "@tanstack/react-router": { useNavigate: () => () => {} },
    "./SubscriptionDetails": { getPlanLabel: (plan) => plan },
  });
  return texts(
    PlanSelector({
      currentPlan: planPrices ? "plus" : "free",
      currentStatus: planPrices ? "active" : "none",
      currentBillingInterval: billingInterval,
      planPrices,
    }),
  ).join(" | ");
}

/** The confirmation of a plan change, as Stripe previewed it. */
function confirmation(preview) {
  const { PlanChangeConfirmationDialog } = load("components/membership/PlanChangeConfirmationDialog.tsx", {
    react,
    "react/jsx-runtime": jsx,
    ...i18n,
    "@/lib/stripe-amount": stripeAmount,
    "./SubscriptionDetails": { getPlanLabel: (plan) => plan },
  });
  return texts(
    PlanChangeConfirmationDialog({
      open: true,
      preview: {
        action: "update_subscription", isUpgrade: false, isDowngrade: false, isSamePlan: true,
        currentPlan: "plus", newPlan: "plus", newBillingInterval: "yearly", billingBehavior: "immediate",
        ...preview,
      },
    }),
  ).join(" | ");
}

test("a euro subscriber sees euro prices on the plan cards, not the dollar list prices", () => {
  const planPrices = { currency: "eur", monthly: 499, yearly: 2999 };
  const monthly = planCards({ planPrices, billingInterval: "monthly" });
  assert.match(monthly, /€4\.99 \| \/month/);
  const yearly = planCards({ planPrices, billingInterval: "yearly" });
  assert.match(yearly, /€29\.99 \| \/year/);
  // "Regularly" is what twelve months at the monthly price cost.
  assert.match(yearly, /Regularly €59\.88/);
  for (const shown of [monthly, yearly]) assert.doesNotMatch(shown, /\$|10\.99|79\.99|131\.88/);
});

test("a yen subscriber sees whole yen", () => {
  const planPrices = { currency: "jpy", monthly: 890, yearly: 5300 };
  assert.match(planCards({ planPrices, billingInterval: "monthly" }), /[¥￥]890 \| \/month/);
  const yearly = planCards({ planPrices, billingInterval: "yearly" });
  assert.match(yearly, /[¥￥]5,300 \| \/year/);
  assert.match(yearly, /Regularly [¥￥]10,680/);
});

test("a subscriber on an older fixed price sees that price", () => {
  const planPrices = { currency: "usd", monthly: 499, yearly: 3499 };
  assert.match(planCards({ planPrices, billingInterval: "monthly" }), /\$4\.99 \| \/month/);
  assert.match(planCards({ planPrices, billingInterval: "yearly" }), /\$34\.99 \| \/year/);
});

test("someone who has not bought yet sees what checkout charges in their country", () => {
  assert.match(planCards({ country: "IE", billingInterval: "yearly" }), /€29\.99 \| \/year/);
  assert.match(planCards({ country: "JP", billingInterval: "monthly" }), /[¥￥]890 \| \/month/);
  // Unchanged for the United States.
  assert.match(planCards({ country: "US", billingInterval: "monthly" }), /\$10\.99 \| \/month/);
  const yearly = planCards({ country: "US", billingInterval: "yearly" });
  assert.match(yearly, /\$79\.99 \| \/year/);
  assert.match(yearly, /Regularly \$131\.88/);
});

test("the confirmation shows yen as Stripe charges them, not divided by 100", () => {
  const shown = confirmation({
    currency: "jpy", immediateCharge: 5100, futureRecurringAmount: 5300,
    preview: { amountDue: 5100, subtotal: 5100, total: 5100, lineItems: [
      { description: "Unused time", amount: -200, proration: true },
      { description: "Moneko Plus", amount: 5300, proration: false },
    ] },
  });
  assert.match(shown, /Due Today \| 5,100 JPY/);
  assert.match(shown, /Future Annual Rate \| 5,300 JPY/);
  assert.match(shown, /-200 JPY/);
  assert.doesNotMatch(shown, /51\.00|53\.00|2\.00/);
});

test("the confirmation still shows cents for euro and dollar", () => {
  assert.match(confirmation({ currency: "eur", immediateCharge: 2799, futureRecurringAmount: 2999 }), /Due Today \| 27\.99 EUR/);
  assert.match(confirmation({ currency: "usd", immediateCharge: 7799, futureRecurringAmount: 7999 }), /Future Annual Rate \| 79\.99 USD/);
});

test("every currency Moneko sells has the decimals Stripe uses for it", () => {
  for (const market of Object.values(catalog.REGIONAL_PRICING_MARKETS)) {
    assert.equal(stripeAmount.stripeCurrencyDigits(market.currencyCode), market.minorUnits, market.currencyCode);
  }
  assert.equal(stripeAmount.stripeAmountToNumber(890, "jpy"), 890);
  assert.equal(stripeAmount.stripeAmountToNumber(499, "EUR"), 4.99);
  // Stripe sends Icelandic króna and Ugandan shilling with two decimals.
  assert.deepEqual(["isk", "ugx"].map((currency) => stripeAmount.stripeAmountToNumber(500, currency)), [5, 5]);
});
