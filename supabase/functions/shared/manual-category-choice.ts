import { isGenericAiCategory } from "./ai-category-policy.ts";
import {
  isCategoryChoiceRecordingEnabled,
  recordUserCategoryChoice,
} from "./category-choices.ts";
import { normalizeStoredUserCategory } from "./user-categories.ts";

// deno-lint-ignore no-explicit-any
type ServiceClient = {
  from: (table: string) => any;
  rpc: (...args: any[]) => any;
};

/**
 * `categorySource` on a manual save says who chose the category: `"user"`
 * (the user picked it), `"suggested"` or `"default"`. Only the exact value
 * `"user"` changes anything; absent or any other value is today's behaviour.
 */
export function isUserCategorySource(categorySource: unknown): boolean {
  return categorySource === "user";
}

/**
 * After a successful manual save, record the category the user picked as
 * evidence, without delaying or failing the response. Returns the task so a
 * caller or test can await it, or null when nothing is recorded.
 *
 * Recorded only for a signed-in user's own request (never an internal service
 * or an assistant, where a model picked the label), only when the request said
 * the user chose the category, and never for a generic category. Everything
 * recorded comes from the saved row, not from the request.
 */
export function scheduleManualCategoryChoiceRecording(params: {
  supabase: ServiceClient;
  categorySource: unknown;
  isAuthenticatedUser: boolean;
  isAssistantRequest: boolean;
  userId: string | null;
  transactionType: "expense" | "income";
  savedTransaction: Record<string, unknown> | null | undefined;
}): Promise<void> | null {
  const saved = params.savedTransaction;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const expenseId = text(saved?.id);
  const category = text(saved?.category);
  if (
    !isUserCategorySource(params.categorySource) ||
    !params.isAuthenticatedUser ||
    params.isAssistantRequest ||
    !params.userId ||
    !expenseId ||
    !category ||
    isGenericAiCategory(normalizeStoredUserCategory(category)) ||
    !isCategoryChoiceRecordingEnabled()
  )
    return null;
  const task = recordUserCategoryChoice({
    supabase: params.supabase,
    userId: params.userId,
    expenseId,
    transactionType: params.transactionType,
    category,
    previousCategory: null,
    merchant: text(saved?.merchant),
    description: text(saved?.raw_text),
    source: "manual_entry",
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
