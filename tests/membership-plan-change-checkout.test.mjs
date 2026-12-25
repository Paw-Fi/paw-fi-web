// When the server answers a plan change with "this needs a new purchase", the
// membership page goes to checkout. It used to close the dialog and say the
// subscription was changed, although nothing had changed (audit M-34).
// These drive the production plan cards the way a person clicks through them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { translator } from "./support/i18n.mjs";

const compiled = ts.transpileModule(
  readFileSync(new URL("../src/components/membership/PlanSelector.tsx", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } },
).outputText;
const anything = new Proxy({}, { get: (_target, key) => key });

/**
 * The plan cards of a subscriber on monthly Plus. `waitingAnswer` is a review
 * the page still holds when the cards open; with `answerLater` the answer of
 * a review comes when `arrive` is called, as it does over the network.
 */
function planCards({ status = "active", previewAnswer, changeAnswer, waitingAnswer, answerLater = false }) {
  const seen = { navigations: [], toasts: [], previews: [], changes: [], dialogWasShown: false };
  const states = [];
  let effects = [];
  let index = 0;
  let dirty = true;
  let tree;
  let props = {
    currentPlan: "plus", currentStatus: status, currentBillingInterval: "monthly",
    isLoading: false, isPreviewLoading: false, previewData: waitingAnswer, previewError: null, mutationError: null,
    onPreviewPlanChange: (...request) => {
      seen.previews.push(request);
      props = { ...props, isPreviewLoading: true };
      dirty = true;
      if (!answerLater) answer();
    },
    onChangePlan: async (...request) => {
      seen.changes.push(request);
      return changeAnswer;
    },
    resetPreview: () => {
      props = { ...props, previewData: undefined };
      dirty = true;
    },
  };
  const answer = () => {
    props = { ...props, isPreviewLoading: false, previewData: previewAnswer };
    dirty = true;
  };
  const toast = Object.fromEntries(
    ["info", "error", "success"].map((kind) => [kind, (message) => seen.toasts.push(`${kind}: ${message}`)]),
  );
  const modules = {
    react: {
      useState(initial) {
        const slot = index++;
        states[slot] ??= { value: typeof initial === "function" ? initial() : initial };
        return [states[slot].value, (value) => {
          const next = typeof value === "function" ? value(states[slot].value) : value;
          if (Object.is(next, states[slot].value)) return;
          states[slot].value = next;
          dirty = true;
        }];
      },
      useEffect(run, deps) {
        const slot = index++;
        const previous = states[slot]?.deps;
        if (previous && deps.every((dep, i) => Object.is(dep, previous[i]))) return;
        states[slot] = { deps };
        effects.push(run);
      },
      useMemo: (make) => make(),
      useCallback(run, deps) {
        const slot = index++;
        const previous = states[slot];
        if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return previous.run;
        states[slot] = { run, deps };
        return run;
      },
    },
    "react/jsx-runtime": { jsx: (type, p) => ({ type, props: p }), jsxs: (type, p) => ({ type, props: p }), Fragment: "fragment" },
    "framer-motion": { AnimatePresence: "presence", motion: { div: "div" } },
    "react-toastify": { toast },
    "@tanstack/react-router": { useNavigate: () => (target) => seen.navigations.push(JSON.parse(JSON.stringify(target))) },
    "@/data/pricing-plans": { getPlanOptions: () => [{ id: "plus", name: "Plus", description: "", features: [], popular: true }] },
    "@/lib/regional-pricing": { detectRegionalPricingCountry: () => "US", getMembershipPriceLabels: () => ({}) },
    "@/utils/subscription": { isSystemGrantedFreeTrialUser: () => false },
    "@/i18n/react": { useT: translator, useLocale: () => "en", useLocalized: (value) => value },
    "@/i18n/locales": { getLocaleInfo: () => ({ intl: "en-US" }), lowerInSentence: (text) => text },
    "./SubscriptionDetails": { getPlanLabel: (plan) => plan },
    "./PlanChangeConfirmationDialog": { PlanChangeConfirmationDialog: "confirmation" },
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (name) => modules[name] ?? anything });

  const settle = async () => {
    for (let round = 0; round < 30; round++) {
      if (dirty) {
        dirty = false;
        index = 0;
        tree = exports.PlanSelector(props);
        const pending = effects;
        effects = [];
        for (const run of pending) run();
        if (find((node) => node.type === "confirmation" && node.props.open)) seen.dialogWasShown = true;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const textOf = (node) =>
    typeof node === "string" ? node : Array.isArray(node) ? node.map(textOf).join("") : textOf(node?.props?.children ?? "");
  const findIn = (node, matches) => {
    if (Array.isArray(node)) return node.map((child) => findIn(child, matches)).find(Boolean);
    if (!node?.props) return undefined;
    return matches(node) ? node : findIn(node.props.children, matches);
  };
  const find = (matches) => findIn(tree, matches);
  const click = async (matches) => {
    const target = find(matches);
    assert.ok(target, "the control to click is on the page");
    assert.ok(!target.props.disabled, "the control to click can be used");
    await target.props.onClick({ stopPropagation() {} });
    await settle();
  };
  const billingPeriod = (name) => click((node) => node.type === "button" && textOf(node).includes(name));
  const review = async () => {
    await click((node) => node.type === "Card");
    await click((node) => node.type === "Button" && textOf(node).includes("Review Change"));
  };
  const arrive = async () => {
    answer();
    await settle();
  };
  return { seen, settle, find, billingPeriod, review, arrive };
}

/** A subscriber on monthly Plus who picks yearly, reviews the change and confirms it. */
async function switchToYearly(options) {
  const { seen, settle, find, billingPeriod, review } = planCards(options);
  await settle();
  await billingPeriod("Yearly");
  await review();
  const dialog = find((node) => node.type === "confirmation" && node.props.open);
  if (dialog) {
    await dialog.props.onConfirm();
    await settle();
  }
  return seen;
}

const toCheckout = [{ to: "/checkout", search: { plan: "plus", billing: "yearly", trial: "false" } }];
// The review of a running subscription, as preview-subscription-change answers it.
const reviewOfYearly = {
  action: "update_subscription", billingBehavior: "immediate", currentPlan: "plus", newPlan: "plus", newBillingInterval: "yearly",
  immediateCharge: 7999, currency: "usd",
};
const noSuccess = (seen) => assert.deepEqual(seen.toasts.filter((toast) => toast.startsWith("success")), []);

test("a plan change the server answers with 'go to checkout' opens checkout instead of saying it was changed", async () => {
  const seen = await switchToYearly({
    previewAnswer: reviewOfYearly,
    changeAnswer: { action: "redirect_to_checkout", url: "https://moneko.io/checkout?plan=plus&billing=yearly" },
  });
  assert.deepEqual(seen.changes, [["plus", "yearly"]]);
  assert.deepEqual(seen.navigations, toCheckout);
  noSuccess(seen);
});

test("a link in the answer is never opened as it is: checkout is reached inside the site", async () => {
  const seen = await switchToYearly({
    previewAnswer: reviewOfYearly,
    changeAnswer: { action: "redirect_to_checkout", url: "https://evil.example/checkout" },
  });
  assert.deepEqual(seen.navigations, toCheckout);
});

for (const status of ["paused", "trialing", "past_due", "canceled"]) {
  test(`a subscriber whose subscription is ${status} is sent to checkout without a confirmation of made-up amounts`, async () => {
    // The preview of an account without a running subscription names a new purchase.
    const seen = await switchToYearly({
      status,
      previewAnswer: { action: "new_subscription", isUpgrade: true, currentPlan: "plus", newPlan: "plus", immediateCharge: 7999, currency: "usd" },
      changeAnswer: { action: "redirect_to_checkout", url: "https://moneko.io/checkout?plan=plus&billing=yearly" },
    });
    assert.deepEqual(seen.previews, [["plus", "yearly"]]);
    assert.deepEqual(seen.navigations, toCheckout);
    assert.equal(seen.dialogWasShown, false);
    assert.deepEqual(seen.changes, []);
    noSuccess(seen);
  });
}

const newPurchaseOfYearly = {
  action: "new_subscription", isUpgrade: true, currentPlan: "plus", newPlan: "plus", newBillingInterval: "yearly",
  immediateCharge: 7999, currency: "usd",
};

test("an answer that waited while the plan cards were closed still goes to checkout, not to a dialog that cannot confirm", async () => {
  // The page keeps the answer; the cards open again without a choice on them.
  const { seen, settle } = planCards({ status: "paused", waitingAnswer: newPurchaseOfYearly });
  await settle();
  assert.deepEqual(seen.navigations, toCheckout);
  assert.equal(seen.dialogWasShown, false);
  noSuccess(seen);
});

test("checkout opens with the billing period that was reviewed, not one picked while the answer was on its way", async () => {
  const { seen, settle, billingPeriod, review, arrive } = planCards({
    status: "paused", previewAnswer: newPurchaseOfYearly, answerLater: true,
  });
  await settle();
  await billingPeriod("Yearly");
  await review();
  await billingPeriod("Monthly");
  await arrive();
  assert.deepEqual(seen.previews, [["plus", "yearly"]]);
  assert.deepEqual(seen.navigations, toCheckout);
  assert.equal(seen.dialogWasShown, false);
});

const confirmReview = async ({ settle, find }) => {
  const dialog = find((node) => node.type === "confirmation" && node.props.open);
  assert.ok(dialog, "the reviewed amounts are on the page");
  await dialog.props.onConfirm();
  await settle();
};

test("Confirm changes the subscription to the reviewed plan after the cards were closed and opened again", async () => {
  // The page keeps the review; the cards open again without a choice on them.
  const cards = planCards({ waitingAnswer: reviewOfYearly, changeAnswer: { success: true } });
  await cards.settle();
  await confirmReview(cards);
  assert.deepEqual(cards.seen.changes, [["plus", "yearly"]]);
  assert.deepEqual(cards.seen.toasts, ["success: Your subscription has been updated."]);
});

test("Confirm changes to the billing period whose amounts were shown, not one picked while the review was on its way", async () => {
  const cards = planCards({ previewAnswer: reviewOfYearly, answerLater: true, changeAnswer: { success: true } });
  await cards.settle();
  await cards.billingPeriod("Yearly");
  await cards.review();
  await cards.billingPeriod("Monthly");
  await cards.arrive();
  await confirmReview(cards);
  assert.deepEqual(cards.seen.previews, [["plus", "yearly"]]);
  assert.deepEqual(cards.seen.changes, [["plus", "yearly"]]);
});

test("a confirmed change that needs a new purchase opens checkout with the reviewed billing period", async () => {
  const cards = planCards({
    previewAnswer: reviewOfYearly, answerLater: true, changeAnswer: { action: "redirect_to_checkout" },
  });
  await cards.settle();
  await cards.billingPeriod("Yearly");
  await cards.review();
  await cards.billingPeriod("Monthly");
  await cards.arrive();
  await confirmReview(cards);
  assert.deepEqual(cards.seen.navigations, toCheckout);
  noSuccess(cards.seen);
});

test("a change that Stripe made still closes with the success message and stays on the page", async () => {
  const seen = await switchToYearly({
    previewAnswer: reviewOfYearly,
    changeAnswer: { success: true, isUpgrade: false },
  });
  assert.deepEqual(seen.changes, [["plus", "yearly"]]);
  assert.deepEqual(seen.toasts, ["success: Your subscription has been updated."]);
  assert.deepEqual(seen.navigations, []);
});
