import { normalizePreferenceMatchKey } from "./category-colors.ts";

interface RpcClient {
  rpc: (
    fn: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ error: { code?: string } | null }>;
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
 * Record the category now stored on a transaction as the user's own choice.
 * The database reads the category, type, space and merchant identity from the
 * transaction row and checks the actor may act on it. Never throws: evidence
 * must not affect the save it follows. Logs carry no transaction content.
 */
export async function recordUserCategoryChoice(params: {
  supabase: RpcClient;
  userId: string;
  expenseId: string;
  previousCategory: string | null;
  merchant: string | null;
  description: string | null;
  source: "correction" | "manual_entry";
}): Promise<void> {
  try {
    const { error } = await params.supabase.rpc("record_user_category_choice", {
      p_user_id: params.userId,
      p_expense_id: params.expenseId,
      p_previous_category: params.previousCategory,
      p_merchant_key: normalizePreferenceMatchKey(params.merchant),
      p_description_key: normalizePreferenceMatchKey(params.description),
      p_source: params.source,
    });
    if (error)
      console.warn("[category-choices] record failed", {
        code: error.code ?? "unknown",
      });
  } catch {
    console.warn("[category-choices] record failed", { code: "exception" });
  }
}
