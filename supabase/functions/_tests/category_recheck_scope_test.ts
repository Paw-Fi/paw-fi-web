import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type ExpenseItem,
  finalizeAnalyzedCategories,
} from "../shared/analyze-core.ts";

// The email body import replaces every extracted category with its own
// reviewer's decision, so it skips the extractor's model re-check. Saved
// user choices, rules and allowed-category validation must still apply, and
// every other entry point must keep the re-check.

const EXPENSE = ["coffee & tea", "groceries", "restaurants", "other"];
const INCOME = ["salary", "other"];

function fakeClassifier(answer: string) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    genAI: {
      getGenerativeModel: () => ({
        // deno-lint-ignore no-explicit-any
        generateContent: (request: any) => {
          calls += 1;
          const payload = JSON.parse(request.contents[0].parts[0].text);
          return Promise.resolve({
            response: {
              functionCalls: () => [{
                name: "categorize_transactions",
                args: {
                  categories: payload.transactions.map(() => answer),
                },
              }],
            },
          });
        },
      }),
      // deno-lint-ignore no-explicit-any
    } as any,
  };
}

const item = (overrides: Partial<ExpenseItem> = {}): ExpenseItem => ({
  type: "expense",
  amount: 12,
  currency: "EUR",
  date: "2026-12-10",
  category: "restaurants",
  description: "flat white",
  ...overrides,
} as ExpenseItem);

const finalize = (
  items: ExpenseItem[],
  // deno-lint-ignore no-explicit-any
  genAI: any,
  extra: Record<string, unknown> = {},
  skipCategoryRecheck?: boolean,
) =>
  finalizeAnalyzedCategories({
    genAI,
    items,
    sourceText: "flat white 12",
    expenseCategories: EXPENSE,
    incomeCategories: INCOME,
    allowedExpenseSet: new Set(EXPENSE),
    allowedIncomeSet: new Set(INCOME),
    language: "en",
    preferences: [],
    confirmedPreferences: [],
    remaps: [],
    ...extra,
    execution: {
      deadlineAt: Date.now() + 60000,
      ...(skipCategoryRecheck ? { skipCategoryRecheck } : {}),
    },
  });

Deno.test("category re-check: every other entry point keeps it", async () => {
  const model = fakeClassifier("coffee & tea");
  const [result] = await finalize([item()], model.genAI);
  assertEquals(model.calls, 1);
  assertEquals(result.category, "coffee & tea");
});

Deno.test("category re-check: skipped only on request, with no model call", async () => {
  const model = fakeClassifier("coffee & tea");
  const [result] = await finalize([item()], model.genAI, {}, true);
  assertEquals(model.calls, 0);
  // The extracted label stands for the caller's own reviewer to decide.
  assertEquals(result.category, "restaurants");
});

Deno.test("category re-check: skipping keeps saved rules, remembered choices and validation", async () => {
  const model = fakeClassifier("coffee & tea");
  const [ruled, remembered, invalid] = await finalize(
    [
      item({ category: "restaurants", description: "dinner" }),
      item({ category: "restaurants", description: "weekly shop" }),
      item({ category: "not a category", description: "mystery" }),
    ],
    model.genAI,
    {
      remaps: [{
        user_id: "user",
        transaction_type: "expense",
        from_category_name: "restaurants",
        to_category_name: "groceries",
        use_count: 3,
        last_used_at: null,
      }],
      confirmedPreferences: [{
        transaction_type: "expense",
        match_key: "weekly shop",
        category_name: "coffee & tea",
        use_count: 1,
        last_used_at: null,
        is_user_confirmed: true,
      }],
    },
    true,
  );
  assertEquals(model.calls, 0);
  assertEquals(ruled.category, "groceries");
  assertEquals(remembered.category, "coffee & tea");
  assertEquals(invalid.category, "other");
});
