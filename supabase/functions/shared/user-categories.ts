import {
  canAutomaticallyChooseCategory,
  getExpenseCategories,
  getIncomeCategories,
  getSupportedExpenseCategories,
  getSupportedIncomeCategories,
  isCategoryAllowed,
  normalizeCategoryForStorage,
  normalizePreferenceMatchKey,
  sanitizeCategoryName,
} from "./category-colors.ts";

type SupabaseClient = {
  from: (table: string) => any;
};

export type CategoryTransactionType = "expense" | "income";

export interface UserCategoryRow {
  name: string;
  transaction_type: CategoryTransactionType;
}

export interface UserCategoryPreferenceRow {
  transaction_type: "expense" | "income";
  match_key: string;
  category_name: string;
  use_count: number;
  last_used_at: string | null;
  is_user_confirmed?: boolean;
}

export interface UserCategoryRemapRow {
  transaction_type: "expense" | "income";
  from_category_name: string;
  to_category_name: string;
  held?: boolean;
  use_count: number;
  last_used_at: string | null;
}

export interface UserHiddenCategoryRow {
  category_name: string;
  transaction_type: CategoryTransactionType;
}

export function normalizeStoredUserCategory(
  raw: string | null | undefined,
): string {
  const sanitized = sanitizeCategoryName(raw);
  if (sanitized) {
    if (sanitized === "default" || sanitized === "unknown") {
      return "other";
    }
    return sanitized;
  }

  return normalizeCategoryForStorage(raw ?? null);
}

export function mergeAllowedCategories(params: {
  customCategories: Array<UserCategoryRow>;
  hiddenCategories?: Array<UserHiddenCategoryRow>;
  includeLegacyCategories?: boolean;
  remaps?: Array<UserCategoryRemapRow>;
}): {
  expenseCategories: string[];
  incomeCategories: string[];
  allowedExpenseSet: Set<string>;
  allowedIncomeSet: Set<string>;
  supportedExpenseSet: Set<string>;
  supportedIncomeSet: Set<string>;
  automaticExpenseSet: Set<string>;
  automaticIncomeSet: Set<string>;
} {
  const supportedExpenseSet = new Set(getSupportedExpenseCategories());
  const supportedIncomeSet = new Set(getSupportedIncomeCategories());
  const expenseSet = new Set(
    params.includeLegacyCategories
      ? supportedExpenseSet
      : getExpenseCategories(),
  );
  const incomeSet = new Set(
    params.includeLegacyCategories ? supportedIncomeSet : getIncomeCategories(),
  );
  const customExpenseOrder: string[] = [];
  const customIncomeOrder: string[] = [];

  for (const row of params.customCategories) {
    const name =
      sanitizeCategoryName(row?.name ?? null) ??
      normalizeCategoryForStorage(row?.name ?? null);
    if (!name || RESERVED_CUSTOM_CATEGORY_NAMES.has(name)) {
      continue;
    }

    if (row.transaction_type === "expense") {
      expenseSet.add(name);
      supportedExpenseSet.add(name);
      customExpenseOrder.push(name);
      continue;
    }

    if (row.transaction_type === "income") {
      incomeSet.add(name);
      supportedIncomeSet.add(name);
      customIncomeOrder.push(name);
      continue;
    }
  }

  for (const row of params.hiddenCategories ?? []) {
    const name =
      sanitizeCategoryName(row?.category_name ?? null) ??
      normalizeCategoryForStorage(row?.category_name ?? null);
    if (!name || name === "other" || name === "uncategorized") {
      continue;
    }

    if (row.transaction_type === "expense") {
      expenseSet.delete(name);
      supportedExpenseSet.delete(name);
      continue;
    }

    if (row.transaction_type === "income") {
      incomeSet.delete(name);
      supportedIncomeSet.delete(name);
      continue;
    }
  }

  const customExpenses = new Set(customExpenseOrder);
  const customIncomes = new Set(customIncomeOrder);
  const automaticExpenseSet = new Set(
    [...expenseSet].filter(
      (key) =>
        customExpenses.has(key) ||
        canAutomaticallyChooseCategory(key, "expense"),
    ),
  );
  const automaticIncomeSet = new Set(
    [...incomeSet].filter(
      (key) =>
        customIncomes.has(key) || canAutomaticallyChooseCategory(key, "income"),
    ),
  );

  // A retired rule source is still useful for this user, provided its target
  // is available. The model needs the source to distinguish, for example,
  // Restaurants from the other purchases that now default to Dining Out.
  for (const rule of params.remaps ?? []) {
    if (rule.held === true) continue;
    const set = rule.transaction_type === "income" ? incomeSet : expenseSet;
    const supported =
      rule.transaction_type === "income"
        ? supportedIncomeSet
        : supportedExpenseSet;
    const source = normalizeStoredUserCategory(rule.from_category_name);
    const target = normalizeStoredUserCategory(rule.to_category_name);
    if (source !== target && supported.has(source) && supported.has(target)) {
      set.add(source);
    }
  }

  // Older saves and fallback responses may still carry "other" as income.
  // The model's income catalogue offers "income" (Other Income) instead.
  supportedIncomeSet.add("other");
  if (params.includeLegacyCategories) incomeSet.add("other");
  expenseSet.add("other");
  expenseSet.add("uncategorized");

  const orderWithCustomPriority = (
    categorySet: Set<string>,
    customOrder: string[],
  ) => {
    const customSet = new Set(customOrder);
    const customCategories = Array.from(customSet)
      .filter((category) => categorySet.has(category))
      .sort();
    const baseCategories = Array.from(categorySet)
      .filter((category) => !customSet.has(category))
      .sort();
    return [...customCategories, ...baseCategories];
  };

  const expenseCategories = orderWithCustomPriority(
    expenseSet,
    customExpenseOrder,
  );
  const incomeCategories = orderWithCustomPriority(
    incomeSet,
    customIncomeOrder,
  );

  return {
    expenseCategories,
    incomeCategories,
    allowedExpenseSet: new Set(expenseCategories),
    allowedIncomeSet: new Set(incomeCategories),
    supportedExpenseSet,
    supportedIncomeSet,
    automaticExpenseSet,
    automaticIncomeSet,
  };
}

// deno-lint-ignore no-explicit-any
function withOptionalAbortSignal(query: any, signal?: AbortSignal): any {
  return signal && typeof query?.abortSignal === "function"
    ? query.abortSignal(signal)
    : query;
}

export async function fetchUserCustomCategories(params: {
  supabase: SupabaseClient;
  userId: string;
  /** Optional limit for callers that must not wait indefinitely. */
  signal?: AbortSignal;
}): Promise<UserCategoryRow[]> {
  const { data, error } = await withOptionalAbortSignal(
    params.supabase
      .from("user_transaction_categories")
      .select("name, transaction_type")
      .eq("user_id", params.userId)
      .order("updated_at", { ascending: false }),
    params.signal,
  );

  if (error || !Array.isArray(data)) {
    throw new Error("Failed to load the custom category catalog");
  }

  return data
    .map((row: any) => ({
      name:
        typeof row?.name === "string"
          ? (sanitizeCategoryName(row.name) ?? row.name)
          : "",
      transaction_type:
        row?.transaction_type === "income" ||
        row?.transaction_type === "expense"
          ? (row.transaction_type as CategoryTransactionType)
          : "expense",
    }))
    .filter((row: UserCategoryRow) => row.name.trim().length > 0);
}

export async function fetchUserHiddenCategories(params: {
  supabase: SupabaseClient;
  userId: string;
  /** Optional limit for callers that must not wait indefinitely. */
  signal?: AbortSignal;
}): Promise<UserHiddenCategoryRow[]> {
  const { data, error } = await withOptionalAbortSignal(
    params.supabase
      .from("user_hidden_transaction_categories")
      .select("category_name, transaction_type")
      .eq("user_id", params.userId)
      .order("updated_at", { ascending: false }),
    params.signal,
  );

  if (error || !Array.isArray(data)) {
    throw new Error("Failed to load the hidden category catalog");
  }

  return data
    .map((row: any) => ({
      category_name:
        typeof row?.category_name === "string"
          ? (sanitizeCategoryName(row.category_name) ?? row.category_name)
          : "",
      transaction_type:
        row?.transaction_type === "income" ||
        row?.transaction_type === "expense"
          ? (row.transaction_type as CategoryTransactionType)
          : "expense",
    }))
    .filter(
      (row: UserHiddenCategoryRow) => row.category_name.trim().length > 0,
    );
}

export async function fetchUserCategoryPreferences(params: {
  supabase: SupabaseClient;
  userId: string;
  limit?: number;
  /** Throw when the read fails, for a caller that must not treat it as "none". */
  failOnError?: boolean;
}): Promise<UserCategoryPreferenceRow[]> {
  const limit = Math.max(0, Math.min(200, Math.trunc(params.limit ?? 50)));

  const { data, error } = await params.supabase
    .from("user_category_preferences")
    .select(
      "transaction_type, match_key, category_name, use_count, last_used_at, is_user_confirmed",
    )
    .eq("user_id", params.userId)
    .order("use_count", { ascending: false })
    .order("last_used_at", { ascending: false })
    .limit(limit);

  if (error || !Array.isArray(data)) {
    if (params.failOnError) {
      throw new Error("Failed to load the category preferences");
    }
    return [];
  }

  return data
    .map(
      (row: any): UserCategoryPreferenceRow => ({
        transaction_type:
          row?.transaction_type === "income" ? "income" : "expense",
        match_key: typeof row?.match_key === "string" ? row.match_key : "",
        category_name:
          typeof row?.category_name === "string" ? row.category_name : "other",
        use_count: typeof row?.use_count === "number" ? row.use_count : 0,
        last_used_at:
          typeof row?.last_used_at === "string" ? row.last_used_at : null,
        is_user_confirmed: row?.is_user_confirmed === true,
      }),
    )
    .filter(
      (row) =>
        row.match_key.trim().length > 0 && row.category_name.trim().length > 0,
    );
}

export async function fetchConfirmedCategoryPreferences(params: {
  supabase: SupabaseClient;
  userId: string;
}): Promise<UserCategoryPreferenceRow[]> {
  const rows: UserCategoryPreferenceRow[] = [];
  const pageSize = 200;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await params.supabase
      .from("user_category_preferences")
      .select(
        "transaction_type, match_key, category_name, use_count, last_used_at, is_user_confirmed",
      )
      .eq("user_id", params.userId)
      .eq("is_user_confirmed", true)
      .order("match_key")
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!Array.isArray(data))
      throw new Error("Failed to load confirmed category preferences");
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows.filter(
    (row) => row.match_key?.trim() && row.category_name?.trim(),
  );
}

export function matchConfirmedCategoryPreference(params: {
  description: string | null;
  transactionType: CategoryTransactionType;
  preferences: UserCategoryPreferenceRow[];
  allowed?: Set<string>;
}): string | null {
  const key = normalizePreferenceMatchKey(params.description);
  if (!key) return null;
  const match = params.preferences.find(
    (row) =>
      row.transaction_type === params.transactionType &&
      row.is_user_confirmed === true &&
      row.match_key === key,
  );
  if (!match) return null;
  const category = normalizeStoredUserCategory(match.category_name);
  return params.allowed && !params.allowed.has(category) ? null : category;
}

export async function fetchUserCategoryRemaps(params: {
  supabase: SupabaseClient;
  userId: string;
  limit?: number;
  signal?: AbortSignal;
  legacySourcesFor?: CategoryTransactionType;
}): Promise<UserCategoryRemapRow[]> {
  let query = params.supabase
    .from("user_category_remaps")
    .select("*")
    .eq("user_id", params.userId);

  if (params.legacySourcesFor) {
    const isIncome = params.legacySourcesFor === "income";
    const defaults = new Set(
      isIncome ? getIncomeCategories() : getExpenseCategories(),
    );
    const supported = isIncome
      ? getSupportedIncomeCategories()
      : getSupportedExpenseCategories();
    const legacySources = supported.filter(
      (category) => !defaults.has(category),
    );
    if (legacySources.length === 0) return [];

    // Source and transaction type are unique per user. Filter first so newer
    // custom rules cannot displace the retired sources needed by the model.
    query = query
      .eq("transaction_type", params.legacySourcesFor)
      .in("from_category_name", legacySources);
  } else {
    const limit = Math.max(0, Math.min(200, Math.trunc(params.limit ?? 80)));
    query = query
      .order("use_count", { ascending: false })
      .order("last_used_at", { ascending: false })
      .limit(limit);
  }
  const { data, error } = await withOptionalAbortSignal(query, params.signal);

  if (error) throw error;
  if (!Array.isArray(data)) {
    return [];
  }

  return data
    .map(
      (row: any): UserCategoryRemapRow => ({
        transaction_type:
          row?.transaction_type === "income" ? "income" : "expense",
        from_category_name:
          typeof row?.from_category_name === "string"
            ? row.from_category_name
            : "",
        to_category_name:
          typeof row?.to_category_name === "string" ? row.to_category_name : "",
        ...(row?.held === true ? { held: true } : {}),
        use_count: typeof row?.use_count === "number" ? row.use_count : 0,
        last_used_at:
          typeof row?.last_used_at === "string" ? row.last_used_at : null,
      }),
    )
    .filter(
      (row) =>
        row.from_category_name.trim().length > 0 &&
        row.to_category_name.trim().length > 0,
    );
}

export async function fetchCategoryRemapTarget(params: {
  supabase: SupabaseClient;
  userId: string;
  transactionType: CategoryTransactionType;
  category: string;
  allowed: Set<string>;
}): Promise<string | null> {
  const { data, error } = await params.supabase
    .from("user_category_remaps")
    .select("to_category_name")
    .eq("user_id", params.userId)
    .eq("transaction_type", params.transactionType)
    .eq("from_category_name", params.category)
    .maybeSingle();
  if (error) throw error;
  if (!data?.to_category_name) return null;
  const target = normalizeStoredUserCategory(data.to_category_name);
  return target !== params.category && params.allowed.has(target)
    ? target
    : null;
}

export async function fetchConfirmedCategoryForDescription(params: {
  supabase: SupabaseClient;
  userId: string;
  transactionType: CategoryTransactionType;
  description: string;
  allowed: Set<string>;
}): Promise<string | null> {
  const key = normalizePreferenceMatchKey(params.description);
  if (!key) return null;
  const { data, error } = await params.supabase
    .from("user_category_preferences")
    .select("category_name")
    .eq("user_id", params.userId)
    .eq("transaction_type", params.transactionType)
    .eq("match_key", key)
    .eq("is_user_confirmed", true)
    .maybeSingle();
  if (error) throw error;
  if (!data?.category_name) return null;
  const category = normalizeStoredUserCategory(data.category_name);
  return params.allowed.has(category) ? category : null;
}

export async function ensureUserCategory(params: {
  supabase: SupabaseClient;
  userId: string;
  categoryName: string;
  transactionType: "expense" | "income";
}): Promise<void> {
  const category =
    sanitizeCategoryName(params.categoryName) ??
    normalizeCategoryForStorage(params.categoryName);
  if (!category || category === "other") return;

  // Built-in and legacy keys already have a registry entry.
  if (isCategoryAllowed(category)) return;

  const transaction_type: CategoryTransactionType = params.transactionType;

  await params.supabase
    .from("user_transaction_categories")
    .upsert(
      {
        user_id: params.userId,
        name: category,
        transaction_type,
      },
      { onConflict: "user_id,name,transaction_type" },
    )
    .select("id")
    .maybeSingle();
}

export const RESERVED_CUSTOM_CATEGORY_NAMES = new Set([
  "other",
  "uncategorized",
  "default",
  "unknown",
]);

export async function upsertUserCustomCategory(params: {
  supabase: SupabaseClient;
  userId: string;
  categoryName: string;
  transactionType: "expense" | "income";
  colorArgb?: number | null;
  iconKey?: string | null;
}): Promise<{ name: string; transactionType: "expense" | "income" }> {
  const name = sanitizeCategoryName(params.categoryName);
  const transactionType =
    params.transactionType === "income" ? "income" : "expense";

  if (!name || RESERVED_CUSTOM_CATEGORY_NAMES.has(name)) {
    throw new Error("Invalid category name");
  }

  const colorArgb = Number.isFinite(params.colorArgb)
    ? Math.trunc(Number(params.colorArgb))
    : null;
  const iconKey =
    typeof params.iconKey === "string" && params.iconKey.trim().length > 0
      ? params.iconKey.trim()
      : "tag";

  const { error } = await params.supabase
    .from("user_transaction_categories")
    .upsert(
      {
        user_id: params.userId,
        name,
        transaction_type: transactionType,
        color_argb: colorArgb,
        icon_key: iconKey,
      },
      { onConflict: "user_id,name,transaction_type" },
    );

  if (error) {
    throw error;
  }

  return { name, transactionType };
}

export async function learnUserCategoryPreference(params: {
  supabase: SupabaseClient;
  userId: string;
  transactionType: "expense" | "income";
  categoryName: string;
  sourceText?: string | null;
  descriptionText?: string | null;
  isUserConfirmed?: boolean;
}): Promise<void> {
  // A model output is not a training label. Only an explicit user correction
  // may create/update memory; otherwise mistakes reinforce themselves forever.
  if (params.isUserConfirmed !== true) return;
  const category =
    sanitizeCategoryName(params.categoryName) ??
    normalizeCategoryForStorage(params.categoryName);
  if (!category) return;

  const matchKey = normalizePreferenceMatchKey(
    params.sourceText || params.descriptionText || null,
  );
  if (!matchKey) return;

  const existing = await params.supabase
    .from("user_category_preferences")
    .select("use_count, is_user_confirmed")
    .eq("user_id", params.userId)
    .eq("transaction_type", params.transactionType)
    .eq("match_key", matchKey)
    .maybeSingle();

  const nextCount =
    existing.error || !existing.data
      ? 1
      : Math.max(1, Number(existing.data.use_count || 0) + 1);

  const now = new Date().toISOString();

  const { error: saveError } = await params.supabase
    .from("user_category_preferences")
    .upsert(
      {
        user_id: params.userId,
        transaction_type: params.transactionType,
        match_key: matchKey,
        category_name: category,
        is_user_confirmed: params.isUserConfirmed === true,
        use_count: nextCount,
        last_used_at: now,
      },
      { onConflict: "user_id,transaction_type,match_key" },
    )
    .select("id")
    .maybeSingle();
  if (saveError) throw saveError;
}

export function applyPreferencesToItems(params: {
  items: Array<{
    type: "expense" | "income";
    description?: string;
    category: string;
  }>;
  preferences: UserCategoryPreferenceRow[];
  allowedExpenseCategories: Set<string>;
  allowedIncomeCategories: Set<string>;
}): Array<{
  type: "expense" | "income";
  description?: string;
  category: string;
}> {
  if (!params.preferences.length) return params.items;

  const prefMapExpense = new Map<string, UserCategoryPreferenceRow>();
  const prefMapIncome = new Map<string, UserCategoryPreferenceRow>();

  for (const pref of params.preferences) {
    if (pref.is_user_confirmed !== true) continue;
    const key = pref.match_key.trim();
    if (!key) continue;
    if (pref.transaction_type === "income") {
      prefMapIncome.set(key, pref);
    } else {
      prefMapExpense.set(key, pref);
    }
  }

  return params.items.map((item) => {
    const key = normalizePreferenceMatchKey(item.description || null);
    if (!key) return item;

    const allowed =
      item.type === "income"
        ? params.allowedIncomeCategories
        : params.allowedExpenseCategories;
    const preference = (
      item.type === "income" ? prefMapIncome : prefMapExpense
    ).get(key);
    if (!preference) return item;
    const preferred = normalizeStoredUserCategory(preference.category_name);
    return allowed.has(preferred) ? { ...item, category: preferred } : item;
  });
}

export function applyCategoryRemap(params: {
  categoryName: string;
  transactionType: "expense" | "income";
  remaps: UserCategoryRemapRow[];
  allowedExpenseCategories?: Set<string>;
  allowedIncomeCategories?: Set<string>;
}): string {
  if (!params.remaps.length) {
    return normalizeStoredUserCategory(params.categoryName);
  }

  const source = normalizeStoredUserCategory(params.categoryName);

  const targetRow = params.remaps.find((row) => {
    if (row.held === true || row.transaction_type !== params.transactionType)
      return false;
    const from = normalizeStoredUserCategory(row.from_category_name);
    return from === source;
  });

  if (!targetRow) {
    return source;
  }

  const remapped = normalizeStoredUserCategory(targetRow.to_category_name);

  if (params.transactionType === "income") {
    if (!params.allowedIncomeCategories) return remapped;
    return params.allowedIncomeCategories.has(remapped) ? remapped : source;
  }

  if (!params.allowedExpenseCategories) return remapped;
  return params.allowedExpenseCategories.has(remapped) ? remapped : source;
}
