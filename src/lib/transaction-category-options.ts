import {
  DEFAULT_CATEGORY_LABELS,
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_INCOME_CATEGORIES,
  EXPENSE_SPECIAL_CATEGORY_KEYS,
  INCOME_SPECIAL_CATEGORY_KEYS,
} from "../../supabase/functions/shared/default-categories";

const expenseOptions = [
  ...Object.keys(DEFAULT_EXPENSE_CATEGORIES),
  ...EXPENSE_SPECIAL_CATEGORY_KEYS,
];
const incomeOptions = [
  ...Object.keys(DEFAULT_INCOME_CATEGORIES),
  ...INCOME_SPECIAL_CATEGORY_KEYS,
];
const allOptions = Object.keys(DEFAULT_CATEGORY_LABELS);

export function transactionCategoryOptions(
  type: "expense" | "income" | "all",
  userCategories: readonly string[],
): string[] {
  const defaults = type === "all" ? allOptions : type === "income" ? incomeOptions : expenseOptions;
  return [...new Set([...defaults, ...userCategories])].filter(
    (category) => category && category !== "all",
  );
}

export function categoryOptionLabel(category: string): string {
  return Object.hasOwn(DEFAULT_CATEGORY_LABELS, category)
    ? DEFAULT_CATEGORY_LABELS[category as keyof typeof DEFAULT_CATEGORY_LABELS]
    : category;
}
