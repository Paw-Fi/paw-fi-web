import {
  isPlaceholderDescription,
  normalizeCategoryMatchKey,
} from "./category-colors.ts";
import {
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  mergeAllowedCategories,
  normalizeStoredUserCategory,
} from "./user-categories.ts";

// deno-lint-ignore no-explicit-any
type ServiceClient = {
  from: (table: string) => any;
  rpc: (...args: any[]) => any;
};

/** Upper bound for the background write, so it can never hold a worker open. */
const RECORD_TIMEOUT_MS = 5000;

/** Rejects when the signal aborts, even if the work itself never settles. */
function settleBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("timeout"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Off unless explicitly enabled, so deploying the code changes nothing. */
export function isCategoryChoiceRecordingEnabled(): boolean {
  const env = (
    globalThis as {
      Deno?: { env?: { get: (key: string) => string | undefined } };
    }
  ).Deno?.env;
  return env?.get("CATEGORY_CHOICE_RECORDING_ENABLED") === "true";
}

/**
 * True only for a signed-in user changing a transaction's category themselves.
 * Assistant and bot requests are excluded: there a model picked the label.
 */
export function isExplicitUserCategoryCorrection(params: {
  isAuthenticatedUser: boolean;
  isAssistantRequest: boolean;
  requestedCategory: unknown;
  previousCategory: unknown;
  updatedCategory: unknown;
}): boolean {
  if (!params.isAuthenticatedUser || params.isAssistantRequest) return false;
  if (params.requestedCategory === undefined) return false;
  const normalize = (value: unknown) =>
    typeof value === "string" ? value.trim().toLowerCase() : "";
  const updated = normalize(params.updatedCategory);
  return updated.length > 0 && updated !== normalize(params.previousCategory);
}

/**
 * Record a user's own category choice for a transaction as evidence.
 *
 * The category must be in the user's current list for that transaction type;
 * anything else is not evidence. The database then reads type, space and
 * merchant identity from the transaction row, checks the actor may act on it,
 * and stores the choice only while the row still holds this category.
 *
 * Never throws: evidence must not affect the save it follows. Logs carry an
 * error code only, never transaction content.
 */
export async function recordUserCategoryChoice(params: {
  supabase: ServiceClient;
  userId: string;
  expenseId: string;
  transactionType: "expense" | "income";
  category: string;
  previousCategory: string | null;
  merchant: string | null;
  description: string | null;
  source: "correction" | "manual_entry";
}): Promise<void> {
  // One limit for the whole recording, reads included, so a stalled
  // database call can never keep the background task alive.
  const deadline = AbortSignal.timeout(RECORD_TIMEOUT_MS);
  try {
    const category = normalizeStoredUserCategory(params.category);
    const [customCategories, hiddenCategories] = await settleBy(
      Promise.all([
        fetchUserCustomCategories({ ...params, signal: deadline }),
        fetchUserHiddenCategories({ ...params, signal: deadline }),
      ]),
      deadline,
    );
    const allowed = mergeAllowedCategories({
      includeLegacyCategories: true,
      customCategories,
      hiddenCategories,
    });
    const allowedForType =
      params.transactionType === "income"
        ? allowed.allowedIncomeSet
        : allowed.allowedExpenseSet;
    if (!allowedForType.has(category)) return;

    const call = params.supabase.rpc("record_user_category_choice", {
      p_user_id: params.userId,
      p_expense_id: params.expenseId,
      p_category: category,
      p_previous_category: params.previousCategory,
      p_merchant_key: normalizeCategoryMatchKey(params.merchant),
      // A system placeholder is not text about this transaction.
      p_description_key: isPlaceholderDescription(params.description)
        ? null
        : normalizeCategoryMatchKey(params.description),
      p_source: params.source,
    });
    const { error } = await (typeof call?.abortSignal === "function"
      ? call.abortSignal(deadline)
      : call);
    if (error)
      console.warn("[category-choices] record failed", {
        code: error.code ?? "unknown",
      });
  } catch {
    console.warn("[category-choices] record failed", { code: "exception" });
  }
}

/**
 * Run evidence recording after a successful category edit without delaying or
 * failing the response. Returns the task so a caller or test can await it.
 */
export function scheduleCategoryCorrectionRecording(params: {
  supabase: ServiceClient;
  isAuthenticatedUser: boolean;
  isAssistantRequest: boolean;
  userId: string | null;
  expenseId: string;
  requestedCategory: unknown;
  previousCategory: unknown;
  updatedExpense: Record<string, unknown> | null | undefined;
}): Promise<void> | null {
  const updated = params.updatedExpense;
  if (
    !params.userId ||
    !updated ||
    !isCategoryChoiceRecordingEnabled() ||
    !isExplicitUserCategoryCorrection({
      isAuthenticatedUser: params.isAuthenticatedUser,
      isAssistantRequest: params.isAssistantRequest,
      requestedCategory: params.requestedCategory,
      previousCategory: params.previousCategory,
      updatedCategory: updated.category,
    })
  )
    return null;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const task = recordUserCategoryChoice({
    supabase: params.supabase,
    userId: params.userId,
    expenseId: params.expenseId,
    transactionType:
      text(updated.type)?.toLowerCase() === "income" ? "income" : "expense",
    category: updated.category as string,
    previousCategory: text(params.previousCategory),
    merchant: text(updated.merchant),
    description: text(updated.raw_text),
    source: "correction",
  });
  // Keep the worker alive for the write when the platform supports it. The
  // task never rejects, so an unawaited run cannot surface as an error.
  (
    globalThis as {
      EdgeRuntime?: { waitUntil: (task: Promise<unknown>) => void };
    }
  ).EdgeRuntime?.waitUntil?.(task);
  return task;
}
