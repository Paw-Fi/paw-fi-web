import { sanitizeCategoryName } from "../shared/category-colors.ts";
import {
  type CategoryContext,
  type CategoryResolverSession,
  resolveCategory,
} from "../shared/category-resolution.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { matchConfirmedCategoryPreference } from "../shared/user-categories.ts";

export type BatchTransactionType = "expense" | "income";

export type NormalizedBatchTransactionInput =
  | {
      ok: true;
      type: BatchTransactionType;
      amount: number;
    }
  | {
      ok: false;
      error: "Invalid or missing type" | "Invalid amount";
    };

export function normalizeBatchTransactionInput(input: {
  type?: unknown;
  amount?: unknown;
}): NormalizedBatchTransactionInput {
  const amount = normalizeAmount(input.amount);
  if (amount == null || amount === 0) {
    return { ok: false, error: "Invalid amount" };
  }

  const explicitType = normalizeExplicitTransactionType(input.type);
  if (explicitType != null) {
    return { ok: true, type: explicitType, amount: Math.abs(amount) };
  }

  if (amount < 0) {
    return { ok: true, type: "expense", amount: Math.abs(amount) };
  }

  return { ok: false, error: "Invalid or missing type" };
}

export function normalizeBatchCategory(value: unknown): {
  category: string;
  usedFallback: boolean;
} {
  const raw = value == null ? "" : String(value);
  const sanitized = sanitizeCategoryName(raw);
  if (sanitized != null) {
    return { category: sanitized, usedFallback: false };
  }

  return {
    category: raw.trim().length === 0 ? "uncategorized" : "other",
    usedFallback: true,
  };
}

export function resolveBatchCategoryForStorage(input: {
  rawCategory: unknown;
  description?: unknown;
  merchant?: unknown;
  transactionType: BatchTransactionType;
  ctx: CategoryContext;
  categoryAlreadyResolved?: boolean;
  modelChoseCategory?: boolean;
}): {
  category: string;
  usedFallback: boolean;
} {
  const normalizedCategory = normalizeBatchCategory(input.rawCategory);
  const mayKeepUnchanged =
    !input.modelChoseCategory ||
    isSupportedInContext(
      input.ctx,
      normalizedCategory.category,
      input.transactionType,
    );
  const description = resolvePreferenceSourceText({
    transactionType: input.transactionType,
    description: input.description,
    merchant: input.merchant,
  });
  const resolvedCategory =
    input.categoryAlreadyResolved &&
    !normalizedCategory.usedFallback &&
    mayKeepUnchanged
      ? normalizedCategory.category
      : resolveCategory({
          initialGuess: normalizedCategory.category,
          description,
          transactionType: input.transactionType,
          ctx: input.modelChoseCategory
            ? input.ctx
            : {
                ...input.ctx,
                automaticExpenseSet: input.ctx.allowedExpenseSet,
                automaticIncomeSet: input.ctx.allowedIncomeSet,
              },
        });

  if (
    mayKeepUnchanged &&
    !normalizedCategory.usedFallback &&
    !isGenericBatchCategory(normalizedCategory.category) &&
    isGenericBatchCategory(resolvedCategory)
  ) {
    return {
      category: normalizedCategory.category,
      usedFallback: false,
    };
  }

  return {
    category: resolvedCategory,
    usedFallback: normalizedCategory.usedFallback,
  };
}

/** Whether the user taught a category for this shop, whichever it is. */
export function hasTaughtCategory(input: {
  description?: unknown;
  merchant?: unknown;
  transactionType: BatchTransactionType;
  ctx: CategoryContext;
}): boolean {
  return (
    matchConfirmedCategoryPreference({
      description: resolvePreferenceSourceText(input),
      transactionType: input.transactionType,
      preferences: input.ctx.confirmedPreferences ?? [],
    }) !== null
  );
}

/**
 * The same decision with the category resolver switched on. Only the tiers
 * that need no model apply: a learned preference in the verified space, a
 * remembered description, then one rule for the supplied category, which is
 * where this path applies a rule today. No alias or substring matching is
 * used.
 *
 * What may be stored is one rule for every caller:
 *  - a category in the user's current list for the type is stored; for a
 *    model's label, any supported built-in of the type (current or previous
 *    catalog) or the user's own category;
 *  - a category outside the list is stored only when it is the user's own:
 *    `userChoseCategory` (the user picked it for this row; stored as chosen,
 *    before any tier) or `keepUnlistedCategory` (a column of the user's own
 *    imported file; kept when no tier decides otherwise). Such a name is kept
 *    exactly as sanitised, in any language or script;
 *  - any other category outside the list was chosen by a model and is stored
 *    as `other`, which every type allows. It is never kept as a new name.
 */
export async function resolveBatchCategoryWithResolver(input: {
  rawCategory: unknown;
  description?: unknown;
  merchant?: unknown;
  merchantId?: string | null;
  transactionType: BatchTransactionType;
  ctx: CategoryContext;
  categoryAlreadyResolved?: boolean;
  /** The user picked this row's category themselves. Never set for a model. */
  userChoseCategory?: boolean;
  /** The rows are the user's own imported file. Never set for a model. */
  keepUnlistedCategory?: boolean;
  modelChoseCategory?: boolean;
  session: CategoryResolverSession;
  /** The space this batch was verified for; null is personal. */
  householdId: string | null;
}): Promise<{
  category: string;
  usedFallback: boolean;
  origin: string;
}> {
  const normalizedCategory = normalizeBatchCategory(input.rawCategory);
  const supplied = normalizedCategory.usedFallback
    ? null
    : normalizedCategory.category;
  if (supplied !== null && input.userChoseCategory === true) {
    return { category: supplied, usedFallback: false, origin: "explicit" };
  }
  const allowed =
    input.transactionType === "income"
      ? input.ctx.allowedIncomeSet
      : input.ctx.allowedExpenseSet;
  const mayStoreSupplied =
    supplied !== null &&
    (input.keepUnlistedCategory === true ||
      (input.modelChoseCategory
        ? isSupportedInContext(input.ctx, supplied, input.transactionType)
        : allowed.has(supplied)));
  // An already resolved category skips the tiers, as before, while it may be
  // stored; one that is no longer in the list is resolved like any other.
  if (input.categoryAlreadyResolved && mayStoreSupplied) {
    return { ...normalizedCategory, origin: "already_resolved" };
  }
  const resolution = await input.session.resolve({
    ctx: input.ctx,
    householdId: input.householdId,
    transactionType: input.transactionType,
    transaction: {
      merchant: normalizeOptionalText(input.merchant),
      merchantId: input.merchantId ?? null,
      // The text this path already uses to match a remembered description.
      description: resolvePreferenceSourceText(input),
    },
    hint: { category: normalizedCategory.category, verified: true },
  });

  if (
    mayStoreSupplied &&
    !isGenericBatchCategory(normalizedCategory.category) &&
    isGenericBatchCategory(resolution.category)
  ) {
    return {
      category: normalizedCategory.category,
      usedFallback: false,
      origin: "supplied",
    };
  }

  return {
    category: resolution.category,
    usedFallback: normalizedCategory.usedFallback,
    origin:
      supplied !== null && !mayStoreSupplied && resolution.origin === "fallback"
        ? "unlisted"
        : resolution.origin,
  };
}

export function normalizeBatchDateInput(input: {
  value: unknown;
  manualImportMode?: boolean;
  referenceYear?: number;
}): string | null {
  if (typeof input.value !== "string") {
    return normalizeCalendarDateString(input.value);
  }

  const recovered = recoverZeroPaddedTwoDigitYearDate(
    input.value,
    input.referenceYear,
  );
  if (recovered != null) {
    return normalizeCalendarDateString(recovered);
  }
  if (/^\d{2}[/-]\d{2}[/-]\d{2}$/.test(input.value.trim())) {
    return null;
  }
  return normalizeCalendarDateString(input.value);
}

function normalizeExplicitTransactionType(
  value: unknown,
): BatchTransactionType | null {
  if (typeof value !== "string") return null;

  const normalized = value.trim().toLowerCase();
  if (normalized === "expense" || normalized === "income") {
    return normalized;
  }

  return null;
}

// A model's label is stored as sent when it is a supported built-in of the
// type (current or previous catalog) or one of the user's own categories; the
// automatic-only list limits what a model is offered, not what is saved.
function isSupportedInContext(
  ctx: CategoryContext,
  category: string,
  transactionType: BatchTransactionType,
): boolean {
  const supported =
    transactionType === "income"
      ? (ctx.supportedIncomeSet ?? ctx.allowedIncomeSet)
      : (ctx.supportedExpenseSet ?? ctx.allowedExpenseSet);
  return supported.has(category);
}

function normalizeOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function resolvePreferenceSourceText(input: {
  transactionType: BatchTransactionType;
  description?: unknown;
  merchant?: unknown;
}): string | null {
  const description = normalizeOptionalText(input.description);
  const merchant = normalizeOptionalText(input.merchant);
  return input.transactionType === "income"
    ? (merchant ?? description)
    : (description ?? merchant);
}

function isGenericBatchCategory(category: string): boolean {
  const normalized = category.trim().toLowerCase();
  return normalized === "other" || normalized === "uncategorized";
}

function normalizeAmount(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function recoverZeroPaddedTwoDigitYearDate(
  value: string,
  referenceYear?: number,
): string | null {
  const match = /^00(\d{2})-(\d{2})-(\d{2})(?:[Tt\s].*)?$/.exec(value.trim());
  if (!match) return null;

  const year = expandTwoDigitYear(Number(match[1]), referenceYear);
  return `${year}-${match[2]}-${match[3]}`;
}

function expandTwoDigitYear(year: number, referenceYear?: number): number {
  const safeReferenceYear =
    Number.isInteger(referenceYear) &&
    referenceYear != null &&
    referenceYear >= 1900 &&
    referenceYear <= 9999
      ? referenceYear
      : new Date().getUTCFullYear();
  const century = Math.floor(safeReferenceYear / 100) * 100;
  let expanded = century + year;

  if (expanded > safeReferenceYear + 20) {
    expanded -= 100;
  } else if (expanded < safeReferenceYear - 80) {
    expanded += 100;
  }

  return expanded;
}
