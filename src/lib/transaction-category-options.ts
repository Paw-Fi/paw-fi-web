import {
  DEFAULT_CATEGORY_LABELS,
  DEFAULT_CATEGORY_ARTWORK,
  DEFAULT_CATEGORY_COLORS,
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_EXPENSE_GROUPS,
  DEFAULT_INCOME_CATEGORIES,
  EXPENSE_SPECIAL_CATEGORY_KEYS,
  INCOME_SPECIAL_CATEGORY_KEYS,
} from "../../supabase/functions/shared/default-categories.ts";
import labels from "../../supabase/functions/shared/default-category-translations.generated.json";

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
  const defaults =
    type === "all"
      ? allOptions
      : type === "income"
        ? incomeOptions
        : expenseOptions;
  return [...new Set([...defaults, ...userCategories])].filter(
    (category) => category && category !== "all",
  );
}

export function categoryOptionLabel(
  category: string,
  locale = typeof navigator === "undefined" ? "en" : navigator.language,
): string {
  const catalogs: Record<string, Record<string, string>> = labels;
  const normalized = locale.replaceAll("-", "_");
  const [language, ...subtags] = normalized.split("_");
  const traditionalChinese =
    language === "zh" &&
    subtags.some((tag) => ["Hant", "TW", "HK", "MO"].includes(tag));
  const catalog =
    catalogs[traditionalChinese ? "zh_TW" : normalized] ??
    catalogs[language] ??
    catalogs.en;
  const key = category.trim().toLowerCase();
  return Object.hasOwn(catalog, key) ? catalog[key] : category;
}

export function categoryOptionArtwork(category: string): string | null {
  const artwork = (DEFAULT_CATEGORY_ARTWORK as Record<string, string>)[
    category
  ];
  return typeof artwork === "string"
    ? `/assets/category/${artwork}.webp`
    : null;
}

export function categoryOptionColor(category: string): string | undefined {
  const key = category.trim().toLowerCase();
  return Object.hasOwn(DEFAULT_CATEGORY_COLORS, key)
    ? DEFAULT_CATEGORY_COLORS[key as keyof typeof DEFAULT_CATEGORY_COLORS]
    : undefined;
}

export function transactionCategoryGroups(categories: readonly string[]) {
  const remaining = new Set(categories);
  const groups = {
    ...DEFAULT_EXPENSE_GROUPS,
    money_in_out: [
      ...Object.keys(DEFAULT_INCOME_CATEGORIES),
      "savings",
      "investments",
      "transfers",
    ],
  };
  return [
    ...Object.entries(groups).map(([key, keys]) => ({
      key,
      categories: keys.filter((category) => remaining.delete(category)),
    })),
    { key: "misc", categories: [...remaining] },
  ].filter((group) => group.categories.length > 0);
}
