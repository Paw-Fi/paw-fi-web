// Supabase Edge Function: sort-bank-payments
// Finds a category for bank payments whose bank named none. The apps call it
// after a sync. Without the user's clear yes to AI it does nothing, and
// everything else about their banks works the same.
//
// AI is asked once per payee and only about the category, and it is told no
// more than that takes (ai-payload.ts). It cannot change an amount, a date or a
// direction, and it is not offered the categories of money that only moved:
// such money counts as nothing, and a guess must not decide that. What looks
// like a transfer stays a question for the user. So does money from a person: it
// can be a gift or a friend who paid back, and AI has no way to know.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { classifyTransactionCategories } from "../shared/ai-category-classifier.ts";
import { isGenericAiCategory } from "../shared/ai-category-policy.ts";
import {
  aiProcessingOffBody,
  readAiProcessingChoice,
} from "../shared/ai-processing-choice.ts";
import { authenticateUser } from "../shared/auth.ts";
import { applyUserCategories } from "../shared/bank-payment-categories.ts";
import { loadCategoryContext } from "../shared/category-resolution.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { reportVertexAiFailure } from "../shared/report-vertex-ai-failure.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";
import {
  createVertexGenerativeAI,
  getVertexAiConfigFromEnv,
} from "../shared/vertex-ai-chat.ts";
import { bankPaymentForAi } from "./ai-payload.ts";

const FUNCTION_NAME = "sort-bank-payments";
const PAYEES_PER_RUN = 96;
const PAYEES_PER_MODEL_CALL = 32;
const MODEL_BUDGET_MS = 30_000;
const ONLY_THE_USER_KNOWS = [
  "transfers",
  "debt payments",
  "savings",
  "investments",
  "gift",
];

interface UnsortedPayee {
  expense_ids: string[];
  household_id: string | null;
  type: "expense" | "income";
  merchant: string | null;
  raw_text: string | null;
  currency: string;
}

interface Answer {
  expense_ids: string[];
  /** Null: AI found none, and is not asked about these again. */
  category: string | null;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(
  withCors(
    withEdgeErrorReporting<void>(FUNCTION_NAME, async (req) => {
      if (req.method === "OPTIONS") {
        return new Response("ok", { headers: corsHeaders });
      }
      if (req.method !== "POST") {
        return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);
      }
      const url = Deno.env.get("SUPABASE_URL");
      const key = supabaseSecretKey();
      if (!url || !key)
        return json({ success: false, code: "SERVER_ERROR" }, 500);

      const supabase = createClient(url, key, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false,
        },
        global: { headers: { "X-Client-Info": `moneko-${FUNCTION_NAME}` } },
      });
      const auth = await authenticateUser(req, supabase);
      if (!auth.success || !auth.userId) {
        return json(
          { success: false, code: "UNAUTHORIZED" },
          auth.statusCode ?? 401,
        );
      }
      const userId = auth.userId;
      if ((await readAiProcessingChoice(supabase, userId)) !== true) {
        return json(aiProcessingOffBody(), 403);
      }

      const { data, error } = await supabase.rpc(
        "get_unsorted_bank_payments_v1",
        {
          p_user_id: userId,
          p_limit: PAYEES_PER_RUN,
        },
      );
      if (error) throw error;
      const payees = (data || []) as UnsortedPayee[];

      let answers: Answer[] = [];
      let isAiAvailable = true;
      if (payees.length) {
        try {
          answers = await askAi(supabase, userId, payees);
        } catch (aiError) {
          isAiAvailable = false;
          await reportVertexAiFailure({
            functionName: FUNCTION_NAME,
            error: aiError,
            phase: "sort_bank_payments",
            severity: "warning",
            code: "BANK_PAYMENTS_NOT_SORTED",
            retryable: true,
            // The payments count already. They only have no category yet.
            recovery: "degraded",
            userId,
          });
        }
      }

      let sorted = 0;
      if (answers.length) {
        const { data: count, error: saveError } = await supabase.rpc(
          "save_ai_bank_categories_v1",
          { p_user_id: userId, p_answers: answers },
        );
        if (saveError) throw saveError;
        sorted = Number(count || 0);
      }
      return json({
        success: true,
        sorted,
        hasMore: isAiAvailable && payees.length === PAYEES_PER_RUN,
      });
    }),
  ),
);

/** The model has no "other" for money that came in, only "Other Income". */
function saysNothing(category: string) {
  return isGenericAiCategory(category) || category === "income";
}

async function askAi(
  supabase: Parameters<typeof applyUserCategories>[0]["supabase"],
  userId: string,
  payees: UnsortedPayee[],
): Promise<Answer[]> {
  const genAI = createVertexGenerativeAI(getVertexAiConfigFromEnv());
  const ctx = await loadCategoryContext({ supabase, userId });
  const offered = (allowed: Set<string>) =>
    [...allowed]
      .filter((category) => !ONLY_THE_USER_KNOWS.includes(category))
      .sort();
  const expenseCategories = offered(ctx.allowedExpenseSet);
  const incomeCategories = offered(ctx.allowedIncomeSet);

  const parts: UnsortedPayee[][] = [];
  for (let i = 0; i < payees.length; i += PAYEES_PER_MODEL_CALL) {
    parts.push(payees.slice(i, i + PAYEES_PER_MODEL_CALL));
  }
  const results = await Promise.all(
    parts.map((part) =>
      classifyTransactionCategories({
        genAI,
        items: part.map(bankPaymentForAi),
        expenseCategories,
        incomeCategories,
        budgetMs: MODEL_BUDGET_MS,
      }),
    ),
  );
  const answered = parts
    .flatMap((part, i) =>
      part.map((payee, j) => ({
        ...payee,
        category: results[i].categories[j],
        merchant_structured_name: payee.merchant,
      })),
    )
    // Without any answer a payee is asked about again.
    .filter((payee) => payee.category !== null);
  if (!answered.length) {
    throw (
      results.find((result) => result.error)?.error ??
      new Error("AI gave no valid category")
    );
  }

  const found = answered.filter((payee) => !saysNothing(payee.category!));
  const answers: Answer[] = answered
    .filter((payee) => !found.includes(payee))
    .map(({ expense_ids }) => ({ expense_ids, category: null }));
  // The user's own rules apply to a category from AI like to any other.
  for (const householdId of new Set(found.map((payee) => payee.household_id))) {
    const sorted = await applyUserCategories({
      supabase,
      userId,
      householdId,
      payments: found.filter((payee) => payee.household_id === householdId),
    });
    answers.push(
      ...sorted.map(({ expense_ids, category }) => ({ expense_ids, category })),
    );
  }
  return answers;
}
