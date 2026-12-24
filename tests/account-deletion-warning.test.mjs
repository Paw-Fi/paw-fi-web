// What the delete-account confirmation says about the account's subscription
// (release audit H-1): the server ends a subscription paid to Moneko at once,
// without a refund, and cannot cancel one bought in a store.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { accountDeletionSubscriptionNotice } from "../src/lib/account-deletion-warning.ts";

/** What get-subscription answers for an account with this row. */
const account = (row = {}) => ({
  subscription: { provider: "stripe", plan: "plus", status: "active", stripe_subscription_id: null, bound_to_user_id: null, ...row },
});

test("a store subscriber is told to cancel in the store", () => {
  for (const row of [
    { provider: "app_store" },
    { provider: "app_store", app_store_in_app_ownership_type: "PURCHASED" },
    { provider: "play_store" },
    // Access has run out on the server; the store may still be charging.
    { provider: "app_store", status: "past_due" },
  ]) assert.equal(accountDeletionSubscriptionNotice(account(row)), "cancelInStore", JSON.stringify(row));
});

test("a subscriber who pays Moneko is told that it ends without refund", () => {
  for (const status of ["active", "trialing", "past_due"]) {
    assert.equal(accountDeletionSubscriptionNotice(account({ status, stripe_subscription_id: "sub_1" })), "endsWithoutRefund", status);
  }
  assert.equal(accountDeletionSubscriptionNotice(account({ plan: "premium", stripe_subscription_id: "sub_1" })), "endsWithoutRefund");
});

test("an account that pays nothing gets no subscription sentence", () => {
  const nothingBilled = {
    "no subscription row": { subscription: null },
    free: account({ plan: "free" }),
    "trial without payment details": account({ status: "trialing" }),
    "trial that ended unpaid": account({ status: "paused", stripe_subscription_id: "sub_1" }),
    "ended at Stripe": account({ status: "canceled", stripe_subscription_id: "sub_1" }),
    "Lifetime, card": account({ plan: "lifetime" }),
    "Lifetime, App Store": account({ provider: "app_store", plan: "lifetime" }),
    "ended in the store": account({ provider: "app_store", status: "canceled" }),
    "store row back on free": account({ provider: "app_store", plan: "free" }),
    // Plus shared by a Space owner copies the owner's provider and plan.
    "borrowed, owner pays Moneko": account({ bound_to_user_id: "owner" }),
    "borrowed, owner pays the store": account({ provider: "app_store", bound_to_user_id: "owner" }),
  };
  for (const [name, known] of Object.entries(nothingBilled)) {
    assert.equal(accountDeletionSubscriptionNotice(known), "none", name);
  }
});

test("a subscription that could not be loaded is not taken for none", () => {
  // Still loading, or the request failed: the store keeps charging whoever was not told.
  assert.equal(accountDeletionSubscriptionNotice(undefined), "cancelInStore");
});

test("both sentences are translated into every language", () => {
  const catalog = JSON.parse(readFileSync(new URL("../src/i18n/translations.json", import.meta.url), "utf8"));
  const store = catalog["account.delete_account_store_subscription_warning"];
  const endsNow = catalog["account.delete_account_subscription_ends_warning"];
  assert.ok(store && endsNow, "both messages exist");
  // Shared with Mobile and Desktop: the same English text.
  assert.equal(store.en, "Deleting your account does not cancel a subscription bought in the App Store or Google Play. Cancel it there first, or you will keep being charged.");
  assert.equal(endsNow.en, "Deleting your account ends your subscription immediately, without a refund.");
  const languages = Object.keys(catalog["account.delete_account_warning"]);
  assert.equal(languages.length, 15);
  for (const language of languages) {
    for (const message of [store, endsNow]) {
      assert.ok(message[language]?.trim(), language);
      if (language !== "en") assert.notEqual(message[language], message.en, language);
    }
    // The stores keep their names in every script.
    assert.ok(store[language].includes("App Store") && store[language].includes("Google Play"), language);
  }
});

test("the confirmation shows the sentence above the general warning", () => {
  const page = readFileSync(new URL("../src/routes/dashboard/user-settings/index.tsx", import.meta.url), "utf8");
  const sentence = page.indexOf('"delete_account_store_subscription_warning"');
  const general = page.indexOf('t("delete_account_warning")');
  assert.ok(sentence > 0 && general > sentence, "the store sentence is shown, before the general warning");
  assert.ok(page.includes('"delete_account_subscription_ends_warning"'));
  // Not known (loading or failed) must not count as "no subscription".
  assert.ok(page.includes("accountDeletionSubscriptionNotice("));
  assert.ok(page.includes("subscriptionKnown ? { subscription } : undefined"));
});
