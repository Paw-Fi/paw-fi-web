import { buildCategoryGuide } from "../formatting-helpers.ts";
import {
  fetchUserCategoryPreferences,
  fetchUserCategoryRemaps,
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  mergeAllowedCategories,
} from "../user-categories.ts";

type SupabaseLike = {
  from: (table: string) => any;
};

/**
 * Starts a read whose result is awaited later, so independent reads of one
 * turn overlap instead of running one after another. A failure is surfaced
 * where the read is awaited, not as an unhandled rejection before then.
 */
export function startBotRead<T>(read: Promise<T>): Promise<T> {
  read.catch(() => {});
  return read;
}

export async function loadBotCategoryContext(params: {
  supabase: SupabaseLike;
  userId: string;
}) {
  const { supabase, userId } = params;
  const [
    customCategories,
    hiddenCategories,
    categoryPreferences,
    categoryRemaps,
  ] = await Promise.all([
    fetchUserCustomCategories({ supabase, userId }),
    fetchUserHiddenCategories({ supabase, userId }),
    fetchUserCategoryPreferences({ supabase, userId }),
    fetchUserCategoryRemaps({ supabase, userId }),
  ]);
  const { expenseCategories, incomeCategories } = mergeAllowedCategories({
    customCategories,
    hiddenCategories,
    remaps: categoryRemaps,
  });

  return {
    customCategories,
    hiddenCategories,
    categoryPreferences,
    categoryRemaps,
    allowedExpenseCategories: expenseCategories,
    allowedIncomeCategories: incomeCategories,
    categoryGuideForUser: [
      `Expense keys: ${buildCategoryGuide(expenseCategories)}`,
      `Income keys: ${buildCategoryGuide(incomeCategories)}`,
    ].join("\n"),
  };
}

export async function loadGeminiChatHistory(params: {
  supabase: SupabaseLike;
  sessionId: string;
  limit?: number;
}) {
  const { supabase, sessionId, limit = 20 } = params;
  const { data: history } = await supabase
    .from("chat_messages")
    .select("role, content")
    .eq("chat_session_id", sessionId)
    .order("timestamp", { ascending: false })
    .limit(limit);

  const historyParts = (history || []).reverse().map((message: any) => ({
    role: message.role === "assistant" ? "model" : "user",
    parts: [{ text: message.content }],
  }));
  while (historyParts.length > 0 && historyParts[0].role === "model") {
    historyParts.shift();
  }
  return historyParts;
}
