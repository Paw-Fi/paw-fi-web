// Someone who bought Plus in the App Store or Play Store and tries to cancel
// or change it on the website is told to do that in the store. They used to
// get "Failed to cancel subscription. Please try again.", because the request
// went to Stripe, which has no subscription for them (audit L-34).
// These run the real update-subscription and preview-subscription-change
// functions, and the production membership page with its data hook on top.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { english } from "./support/i18n.mjs";
import { interpolate } from "../src/i18n/format.ts";
import { translator } from "./support/i18n.mjs";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const IN_THE_STORE = english("checkout.your_subscription_is_managed_through_an_in");

/** One account and the server functions that act on it. */
function account(row) {
  const state = {
    row: {
      id: "22222222-2222-4222-8222-222222222222", user_id: USER, plan: "plus", status: "active",
      billing_interval: "monthly", stripe_subscription_id: null, stripe_customer_id: null,
      current_period_end: "2027-01-12T00:00:00+00:00", cancel_at_period_end: false, ...row,
    },
    stripeCalls: [],
    saved: [],
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.name === "subscriptions") {
      if (request.operation === "select") return { data: { ...state.row }, error: null };
      state.saved.push(JSON.parse(JSON.stringify(request.value)));
      return { data: null, error: null };
    }
    return { data: request.single ? null : [], error: null };
  });
  // Like Stripe's library, which refuses a call without a subscription id.
  const atStripe = (what) => async (id, params) => {
    state.stripeCalls.push(what);
    if (typeof id !== "string") throw new Error(`Stripe: Argument "id" must be a string, but got: ${id}`);
    return {
      id, status: "active", customer: "cus_1", currency: "usd", current_period_end: 1_782_592_000,
      cancel_at_period_end: Boolean(params?.cancel_at_period_end), schedule: null,
      items: { data: [{ id: "si_1", price: { id: "price_1", currency: "usd", unit_amount: 1099 } }] },
    };
  };
  class Stripe {
    static createFetchHttpClient() {}
    subscriptions = { retrieve: atStripe("retrieve"), update: atStripe("update"), cancel: atStripe("cancel") };
    prices = { list: async () => ({ data: [] }), retrieve: async (id) => ({ id, currency: "usd", unit_amount: 1099 }) };
    invoices = { createPreview: async () => ({ currency: "usd", amount_due: 0, subtotal: 0, total: 0, lines: { data: [] } }) };
  }
  const call = async (entry, body) => {
    let handler;
    await loadModule(entry, {
      env: {
        SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "key", STRIPE_SECRET_KEY: "sk_test_x",
        STRIPE_MONTHLY_PLUS_PLAN_ID: "price_1", STRIPE_YEARLY_PLUS_PLAN_ID: "price_2",
      },
      stubs: {
        "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
        "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: db.createClient },
        "https://deno.land/std@0.177.0/http/server.ts": { serve: (run) => { handler = run; } },
        "https://esm.sh/stripe@13.10.0": { default: Stripe },
        "https://esm.sh/stripe@14.21.0": { default: Stripe },
        "shared/edge-error-alert.ts": {
          reportEdgeFunctionError: async () => true,
          reportEdgeFunctionErrorInBackground: () => {},
          withEdgeErrorReporting: (_name, run) => run,
        },
      },
      globals: { setTimeout: (run) => setTimeout(run, 0), console: { log() {}, error() {}, warn() {} } },
    });
    return handler(
      new Request("https://example.invalid/f", {
        method: "POST",
        headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  };
  const answer = async (entry, body) => {
    const reply = await call(entry, body);
    return { status: reply.status, body: await reply.json().catch(() => null) };
  };
  return {
    state,
    call,
    update: (body) => answer("update-subscription/index.ts", body),
    preview: (interval) =>
      answer("preview-subscription-change/index.ts", { newPlan: "plus", newBillingInterval: interval }),
  };
}

const anything = new Proxy({}, { get: (_target, key) => key });
const load = (path, modules) => {
  const compiled = ts.transpileModule(readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  runInNewContext(compiled, {
    exports, encodeURIComponent, Response, console: { log() {}, error() {}, warn() {} },
    require: (name) => modules[name] ?? anything,
  });
  return exports;
};

/** The real plan cards with what the page hands them: drawn once, then their effects run. */
function showPlanCards(props, toast) {
  const effects = [];
  const { PlanSelector } = load("components/membership/PlanSelector.tsx", {
    react: {
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useEffect: (run) => effects.push(run),
      useMemo: (make) => make(),
      useCallback: (run) => run,
    },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "fragment" },
    "framer-motion": { AnimatePresence: "presence", motion: { div: "div" } },
    "react-toastify": { toast },
    "@tanstack/react-router": { useNavigate: () => () => {} },
    "@/data/pricing-plans": { getPlanOptions: () => [] },
    "@/lib/regional-pricing": { detectRegionalPricingCountry: () => "US", getMembershipPriceLabels: () => ({}) },
    "@/utils/subscription": { isSystemGrantedFreeTrialUser: () => false },
    "@/i18n/react": { useT: translator, useLocale: () => "en", useLocalized: (value) => value },
    "@/i18n/locales": { getLocaleInfo: () => ({ intl: "en-US" }), lowerInSentence: (text) => text },
    "./SubscriptionDetails": { getPlanLabel: (plan) => plan },
    "./PlanChangeConfirmationDialog": { PlanChangeConfirmationDialog: "confirmation" },
  });
  PlanSelector(props);
  for (const run of effects) run();
}

/**
 * The membership page of this account, after the person has acted on it:
 * the messages it showed, and the failures it handed to the plan cards, which
 * show a failure's own message (PlanSelector.tsx, `previewError.message`).
 * With `planCardsOpen` the plan cards are the open tab and show theirs too.
 */
async function onTheMembershipPage(user, act, { planCardsOpen = false } = {}) {
  const toasts = [];
  const handedToPlanCards = [];
  const reviews = [];
  // Like react-toastify: a message whose id is still on screen is not shown a second time.
  const onScreen = new Set();
  const toast = Object.fromEntries(
    ["info", "error", "success"].map((kind) => [kind, (message, options) => {
      if (onScreen.has(options?.toastId)) return;
      if (options?.toastId !== undefined) onScreen.add(options.toastId);
      toasts.push(`${kind}: ${message}`);
    }]),
  );
  // Like react-query: a mutation keeps its last failure, and the page reads it when it is drawn again.
  const failures = [];
  let mutation = 0;
  const hook = load("hooks/use-subscription.ts", {
    "@tanstack/react-query": {
      useQueryClient: () => ({ setQueryData() {}, invalidateQueries: async () => {} }),
      useQuery: () => ({
        data: { subscription: { ...user.state.row }, features: [], invoices: [], payment_method: null },
        isLoading: false, isSuccess: true, error: null,
      }),
      useMutation: ({ mutationFn, onSuccess, onError }) => {
        const nth = mutation++;
        const mutateAsync = async (variables) => {
          try {
            const result = await mutationFn(variables);
            await onSuccess?.(result, variables);
            return result;
          } catch (error) {
            failures[nth] = error;
            onError?.(error);
            throw error;
          }
        };
        return {
          isPending: false, error: failures[nth] ?? null, data: undefined, reset() {}, mutateAsync,
          // Like react-query's mutate: a failure is kept for the page instead of thrown.
          mutate: (variables) => reviews.push(mutateAsync(variables).catch((error) => handedToPlanCards.push(error.message))),
        };
      },
    },
    "@/i18n/client": { translateClient: (key, vars) => interpolate(english(key), vars) },
    "@/lib/supabase": {
      supabase: {
        functions: {
          // Like supabase-js: an answer that is not 2xx comes back as an error that carries the response.
          invoke: async (name, options) => {
            const reply = await user.call(`${name}/index.ts`, options.body);
            if (reply.ok) return { data: await reply.json(), error: null };
            return {
              data: null,
              error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
                name: "FunctionsHttpError", context: reply,
              }),
            };
          },
        },
      },
    },
  });
  const { MembershipDashboard } = load("components/membership/MembershipDashboard.tsx", {
    react: { useState: (initial) => [initial, () => {}] },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "fragment" },
    "framer-motion": { AnimatePresence: "presence", motion: { div: "div" } },
    "react-toastify": { toast },
    "@/contexts/auth-context": { useAuth: () => ({ user: { id: USER } }) },
    "@/hooks/use-subscription": hook,
    "@/i18n/react": { useT: translator, useLocale: () => "en" },
    "@/i18n/locales": { getLocaleInfo: () => ({ intl: "en-US", dir: "ltr" }), lowerInSentence: (text) => text },
    "./SubscriptionDetails": { getPlanLabel: (plan) => plan, getStatusLabel: (status) => status, SubscriptionDetails: "details" },
    "./CancelReasonDialog": { CancelReasonDialog: "cancel-dialog" },
  });
  const find = (node, matches) => {
    if (Array.isArray(node)) return node.map((child) => find(child, matches)).find(Boolean);
    if (!node?.props) return undefined;
    return matches(node) ? node : find(node.props.children, matches);
  };
  const draw = () => {
    mutation = 0;
    return MembershipDashboard();
  };
  const page = draw();
  // What the page does not report itself is not reported at all.
  await Promise.resolve(act((matches) => find(page, matches))).catch(() => {});
  await Promise.all(reviews);
  if (planCardsOpen) showPlanCards(find(draw(), (node) => node.type === "PlanSelector").props, toast);
  return { toasts, handedToPlanCards };
}

/** The person confirms "cancel subscription". */
const cancel = (find) => find((node) => node.type === "cancel-dialog").props.onSubmit(null);
/** The person presses "Resume", which takes a cancellation back. */
const resume = async (find) =>
  find((node) => node.props.onClick && [node.props.children].flat().includes(english("membership.resume"))).props.onClick();
/** The person picks yearly on the plan cards and asks for the review of the change. */
const reviewYearly = (find) => find((node) => node.type === "PlanSelector").props.onPreviewPlanChange("plus", "yearly");

for (const provider of ["app_store", "play_store"]) {
  for (const [what, body, row] of [
    ["cancel", { action: "cancel" }],
    ["cancel at once", { action: "cancel_immediately" }],
    ["take back a cancellation", { action: "resume" }, { cancel_at_period_end: true }],
    ["switch to yearly", { action: "change_plan", plan: "plus", billingInterval: "yearly" }],
    ["go back to free", { action: "change_plan", plan: "free", billingInterval: "monthly" }],
  ]) {
    test(`a ${provider} subscriber who tries to ${what} on the website is sent to the store`, async () => {
      const user = account({ provider, ...row });
      const reply = await user.update(body);
      assert.deepEqual([reply.status, reply.body], [400, { error: IN_THE_STORE, code: "SUBSCRIPTION_MANAGED_IN_APP" }]);
      // Stripe has nothing for this account and is not asked; nothing is saved.
      assert.deepEqual([user.state.stripeCalls, user.state.saved], [[], []]);
    });
  }

  test(`a ${provider} subscriber who reviews another billing period is sent to the store`, async () => {
    const user = account({ provider });
    const reply = await user.preview("yearly");
    assert.deepEqual([reply.status, reply.body.code, reply.body.error], [400, "SUBSCRIPTION_MANAGED_IN_APP", IN_THE_STORE]);
    assert.deepEqual(user.state.stripeCalls, []);
  });
}

test("the membership page tells an App Store subscriber who cancels to do it in the store", async () => {
  const { toasts } = await onTheMembershipPage(account({ provider: "app_store" }), cancel);
  assert.deepEqual(toasts, [`error: ${IN_THE_STORE}`]);
});

test("the membership page tells an App Store subscriber who takes back a cancellation to do it in the store", async () => {
  const user = account({ provider: "app_store", cancel_at_period_end: true });
  assert.deepEqual((await onTheMembershipPage(user, resume)).toasts, [`error: ${IN_THE_STORE}`]);
});

test("with the plan cards open, an App Store subscriber who takes back a cancellation is told once, not twice", async () => {
  // "Resume" sits above the tabs: the page reports the refusal, and so do the open plan cards.
  const user = account({ provider: "app_store", cancel_at_period_end: true });
  const { toasts } = await onTheMembershipPage(user, resume, { planCardsOpen: true });
  assert.deepEqual(toasts, [`error: ${IN_THE_STORE}`]);
});

test("the plan cards tell a Play Store subscriber who reviews another billing period to do it in the store", async () => {
  const { handedToPlanCards } = await onTheMembershipPage(account({ provider: "play_store" }), reviewYearly);
  assert.deepEqual(handedToPlanCards, [IN_THE_STORE]);
});

test("a Stripe subscriber still cancels on the website", async () => {
  const user = account({ provider: "stripe", stripe_subscription_id: "sub_1", stripe_customer_id: "cus_1" });
  const { toasts } = await onTheMembershipPage(user, cancel);
  assert.deepEqual(user.state.stripeCalls, ["retrieve", "update"]);
  assert.deepEqual(user.state.saved.map((saved) => saved.cancel_at_period_end), [true]);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /^success: /);
});

test("a Stripe subscriber still takes back a cancellation on the website", async () => {
  const user = account({
    provider: "stripe", stripe_subscription_id: "sub_1", stripe_customer_id: "cus_1", cancel_at_period_end: true,
  });
  const { toasts } = await onTheMembershipPage(user, resume);
  assert.deepEqual(user.state.stripeCalls, ["update"]);
  assert.deepEqual(user.state.saved.map((saved) => saved.cancel_at_period_end), [false]);
  assert.deepEqual(toasts.filter((toast) => toast.startsWith("error")), []);
});

test("any other failure of a cancellation keeps the general message", async () => {
  // A Stripe subscriber whose stored subscription id is missing: Stripe cannot be asked.
  const { toasts } = await onTheMembershipPage(account({ provider: "stripe" }), cancel);
  assert.deepEqual(toasts, ["error: Failed to cancel subscription. Please try again."]);
});

test("a store purchase that has ended can still buy on the website", async () => {
  const user = account({ provider: "app_store", status: "canceled" });
  const change = await user.update({ action: "change_plan", plan: "plus", billingInterval: "yearly" });
  assert.deepEqual([change.status, change.body.action], [200, "redirect_to_checkout"]);
  const cancel = await user.update({ action: "cancel" });
  assert.deepEqual([cancel.status, cancel.body.error], [400, "No active subscription to cancel"]);
});

test("an App Store Lifetime keeps its own answers", async () => {
  const user = account({ provider: "app_store", plan: "lifetime" });
  const cancel = await user.update({ action: "cancel" });
  assert.deepEqual([cancel.status, cancel.body.error], [400, "Lifetime subscriptions are permanent and cannot be canceled."]);
  const change = await user.update({ action: "change_plan", plan: "plus", billingInterval: "yearly" });
  assert.equal(change.status, 400);
  assert.match(change.body.error, /^Lifetime subscriptions cannot be changed/);
});
