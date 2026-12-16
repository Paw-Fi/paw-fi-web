import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_CATEGORY_ARTWORK,
  DEFAULT_CATEGORY_LABELS,
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_EXPENSE_GROUPS,
  DEFAULT_INCOME_CATEGORIES,
  RETIRED_DEFAULT_CATEGORY_LABELS,
  SPECIAL_CATEGORIES,
} from "../supabase/functions/shared/default-categories.ts";
import {
  getSupportedExpenseCategories,
  getSupportedIncomeCategories,
} from "../supabase/functions/shared/category-colors.ts";
import { resolveCategory } from "../supabase/functions/shared/category-resolution.ts";
import { mergeAllowedCategories } from "../supabase/functions/shared/user-categories.ts";
import { buildBankExpenseMutationPlan } from "../supabase/functions/shared/bank-expense-projection.ts";
import {
  resolveBatchCategoryForStorage,
  resolveBatchCategoryWithResolver,
} from "../supabase/functions/save-transactions-batch/request-normalization.ts";
import labels from "../supabase/functions/shared/default-category-translations.generated.json" with { type: "json" };

test("the published catalog has 38 ordered expenses, 10 incomes and unchanged special keys", () => {
  assert.equal(Object.keys(DEFAULT_EXPENSE_GROUPS).length, 7);
  assert.deepEqual(Object.values(DEFAULT_EXPENSE_GROUPS).map((group) => group.length), [6, 8, 7, 6, 2, 5, 4]);
  assert.deepEqual(Object.values(DEFAULT_EXPENSE_GROUPS).flat(), Object.keys(DEFAULT_EXPENSE_CATEGORIES));
  assert.equal(Object.keys(DEFAULT_INCOME_CATEGORIES).length, 10);
  assert.equal(DEFAULT_INCOME_CATEGORIES.gift, "Gifts Received");
  assert.deepEqual(Object.keys(SPECIAL_CATEGORIES), ["savings", "investments", "transfers", "uncategorized"]);
  const supportedExpense = getSupportedExpenseCategories();
  for (const key of [...Object.keys(DEFAULT_EXPENSE_CATEGORIES), ...Object.keys(RETIRED_DEFAULT_CATEGORY_LABELS)]) {
    assert.ok(supportedExpense.includes(key), key);
  }
  for (const key of Object.keys(DEFAULT_INCOME_CATEGORIES)) {
    assert.ok(getSupportedIncomeCategories().includes(key), key);
  }
});

test("the catalog includes every category and group in all 15 languages, with published artwork", () => {
  assert.equal(Object.keys(labels).length, 15);
  for (const [locale, catalog] of Object.entries(labels)) {
    for (const key of [...Object.keys(DEFAULT_CATEGORY_LABELS), ...Object.keys(DEFAULT_EXPENSE_GROUPS)]) {
      assert.ok(catalog[key]?.trim(), `${locale}/${key}`);
    }
  }
  for (const artwork of Object.values(DEFAULT_CATEGORY_ARTWORK)) {
    assert.ok(existsSync(new URL(`../public/assets/category/${artwork}.webp`, import.meta.url)), artwork);
  }
});

test("only a user rule or remembered preference may retain a retired automatic output", () => {
  const input = {
    initialGuess: "gifts and donations",
    description: "誕生日プレゼント",
    transactionType: "expense",
  };
  const fallback = mergeAllowedCategories({ customCategories: [], includeLegacyCategories: true });
  assert.equal(resolveCategory({ ...input, ctx: { ...fallback, remaps: [], preferences: [] } }), "other");
  const rule = {
    transaction_type: "expense",
    from_category_name: "gifts and donations",
    to_category_name: "taxes and fees",
  };
  assert.equal(resolveCategory({
    ...input,
    ctx: { ...fallback, remaps: [rule], preferences: [] },
  }), "taxes and fees");
  assert.equal(resolveCategory({
    ...input,
    ctx: {
      ...fallback,
      remaps: [],
      preferences: [],
      confirmedPreferences: [{
        transaction_type: "expense",
        match_key: "誕生日プレゼント",
        category_name: "gifts and donations",
        is_user_confirmed: true,
      }],
    },
  }), "gifts and donations");
});

test("a user's custom category is selectable even if its key matches a retired built-in", () => {
  const customCategories = [{ name: "restaurants", transaction_type: "expense" }];
  const merged = mergeAllowedCategories({ customCategories });
  assert.ok(merged.automaticExpenseSet.has("restaurants"));
  assert.equal(resolveCategory({
    initialGuess: "restaurants",
    description: "夕食",
    transactionType: "expense",
    ctx: { ...merged, preferences: [], remaps: [] },
  }), "restaurants");
  const hidden = mergeAllowedCategories({
    customCategories,
    hiddenCategories: [{ category_name: "restaurants", transaction_type: "expense" }],
  });
  assert.equal(hidden.automaticExpenseSet.has("restaurants"), false);
});

test("the same Plaid code yields the new category only for a newly imported row", () => {
  const prior = {
    id: "stored",
    provider_transaction_id: "posted",
    category: "coffee & tea",
  };
  const transactions = [{
    transaction_id: "posted",
    personal_finance_category: { detailed: "FOOD_AND_DRINK_COFFEE" },
  }];
  const results = buildBankExpenseMutationPlan({
    records: [
      { provider_transaction_id: "posted", category: "coffee & snacks" },
      { provider_transaction_id: "new", category: "coffee & snacks" },
    ],
    transactions,
    existingRows: [prior],
    providerPendingTransactionIds: new Map(),
    cursorGeneration: 1,
  });
  assert.equal(results.updates[0].category, "coffee & tea");
  assert.equal(results.inserts[0].category, "coffee & snacks");
});

test("batch save keeps previous-catalog keys from every caller and refuses only invented model labels", async () => {
  const ctx = {
    ...mergeAllowedCategories({ customCategories: [], includeLegacyCategories: true }),
    preferences: [],
    remaps: [],
  };
  const params = {
    rawCategory: "taxes and fees",
    categoryAlreadyResolved: true,
    transactionType: "expense",
    ctx,
  };
  assert.equal(resolveBatchCategoryForStorage({ ...params, modelChoseCategory: true }).category, "taxes and fees");
  assert.equal(resolveBatchCategoryForStorage({
    ...params, rawCategory: "artisanal widgets", modelChoseCategory: true,
  }).category, "other");
  assert.equal(resolveBatchCategoryForStorage(params).category, "taxes and fees");
  const session = {
    resolve: async () => ({ category: "other", origin: "fallback" }),
  };
  assert.equal((await resolveBatchCategoryWithResolver({
    ...params, session, householdId: null, modelChoseCategory: true,
  })).category, "taxes and fees");
  assert.equal((await resolveBatchCategoryWithResolver({
    ...params, rawCategory: "artisanal widgets", session, householdId: null, modelChoseCategory: true,
  })).category, "other");
  assert.equal((await resolveBatchCategoryWithResolver({
    ...params, session, householdId: null, keepUnlistedCategory: true,
  })).category, "taxes and fees");
});
