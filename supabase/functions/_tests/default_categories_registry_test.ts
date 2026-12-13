/// <reference lib="deno.ns" />
// Every category the apps offer by default must be a built-in category on the
// server. "transportation" (Transport) was missing from the registry, so every
// Transport save created a custom user_transaction_categories row, which
// desktop then offered to delete, moving the user's Transport expenses to
// "other"; set_preference also refused it.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  getSupportedExpenseCategories,
  getSupportedIncomeCategories,
  isCategoryAllowed,
} from "../shared/category-colors.ts";
import {
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_INCOME_CATEGORIES,
  SPECIAL_CATEGORIES,
} from "../shared/default-categories.ts";
import { ensureUserCategory } from "../shared/user-categories.ts";

Deno.test("every default category is a built-in category", () => {
  for (const key of [
    ...Object.keys(DEFAULT_EXPENSE_CATEGORIES),
    ...Object.keys(DEFAULT_INCOME_CATEGORIES),
    ...Object.keys(SPECIAL_CATEGORIES),
  ]) {
    assert(isCategoryAllowed(key), `${key} is not in the category registry`);
  }
  const supportedExpense = new Set(getSupportedExpenseCategories());
  for (const key of Object.keys(DEFAULT_EXPENSE_CATEGORIES)) {
    assert(supportedExpense.has(key), `${key} is not a supported expense category`);
  }
  const supportedIncome = new Set(getSupportedIncomeCategories());
  for (const key of Object.keys(DEFAULT_INCOME_CATEGORIES)) {
    assert(supportedIncome.has(key), `${key} is not a supported income category`);
  }
});

Deno.test("saving a default category creates no custom category row", async () => {
  const writes: string[] = [];
  const supabase = {
    from(table: string) {
      writes.push(table);
      const builder = {
        upsert: () => builder,
        select: () => builder,
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
      };
      return builder;
    },
  };
  for (const [categoryName, transactionType] of [
    ["transportation", "expense"],
    ["Transportation", "expense"],
    ["salary", "income"],
  ] as const) {
    await ensureUserCategory({
      // deno-lint-ignore no-explicit-any
      supabase: supabase as any,
      userId: "11111111-1111-4111-8111-111111111111",
      categoryName,
      transactionType,
    });
  }
  assertEquals(writes, []);
});
