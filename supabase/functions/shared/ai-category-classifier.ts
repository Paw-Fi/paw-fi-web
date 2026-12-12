import {
  getSupportedExpenseCategories,
  getSupportedIncomeCategories,
} from "./category-colors.ts";
import {
  AI_CATEGORY_PAST_CHOICES_POLICY,
  AI_CATEGORY_POLICY,
  buildCategoryAssignmentTools,
  isGenericAiCategory,
  type PastCategoryChoice,
  preparePastCategoryChoices,
  readCategoryAssignments,
} from "./ai-category-policy.ts";
import { runWithTimeout } from "./async-timeout.ts";
import { GEMINI_MODEL_FALLBACKS } from "./gemini-models.ts";
import type { createVertexGenerativeAI } from "./vertex-ai-chat.ts";

export interface CategoryEvidence {
  type: "expense" | "income";
  description: string;
  merchant?: string;
  sourceText?: string;
  amount: number;
  currency: string;
  date: string;
}

export interface CategoryAttempt {
  model: string;
  phase: "classification";
  budgetMs: number;
  elapsedMs: number;
  outcome:
    | "specific"
    | "generic"
    | "invalid_response"
    | "provider_error"
    | "cancelled"
    | "timed_out";
  itemCount: number;
  /** Provider-reported usage; absent when the provider omits it. */
  promptTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** Inference settings, exported so evaluation reports can record them. */
export const CATEGORY_CLASSIFIER_TEMPERATURE = 0;
export function categoryClassifierThinkingLevel(
  model: string,
): "LOW" | "MINIMAL" {
  return model === "gemini-3.8-flash" ? "LOW" : "MINIMAL";
}

/** Copy provider-reported token counts onto an attempt for cost measurement. */
function recordTokenUsage(attempt: CategoryAttempt, response: unknown): void {
  const usage = (
    response as {
      response?: { raw?: { usageMetadata?: Record<string, unknown> } };
    } | null
  )?.response?.raw?.usageMetadata;
  if (!usage || typeof usage !== "object") return;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.trunc(value)
      : undefined;
  const prompt = count(usage.promptTokenCount);
  const output = count(usage.candidatesTokenCount);
  const total = count(usage.totalTokenCount);
  if (prompt !== undefined) attempt.promptTokens = prompt;
  if (output !== undefined) attempt.outputTokens = output;
  if (total !== undefined) attempt.totalTokens = total;
}

/** Preserve valid specific labels. Spend the bounded inference budget on
 * missing, invalid and generic categories instead of discarding a usable
 * category when an additional verifier is unavailable. User corrections and
 * remaps are applied once by category-resolution after this boundary.
 */
export async function classifyTransactionCategories(params: {
  genAI: ReturnType<typeof createVertexGenerativeAI>;
  items: CategoryEvidence[];
  expenseCategories: string[];
  incomeCategories: string[];
  initialCategories?: Array<string | null>;
  initialModel?: string;
  reviewInitialCategories?: boolean;
  /**
   * The user's own earlier category choices per item, in the same order as
   * `items`. Sent as structured data beside that transaction; an item without
   * choices leaves the request exactly as it is without this field.
   */
  userChoices?: Array<PastCategoryChoice[] | undefined>;
  sourceParts?: Array<Record<string, unknown>>;
  budgetMs: number;
  deadlineAt?: number;
  signal?: AbortSignal;
  /** Stagger overlapping fallbacks without shortening the primary deadline. */
  hedgeDelayMs?: number;
  onAttempt?: (attempt: CategoryAttempt) => void;
}): Promise<{
  categories: Array<string | null>;
  attempts: CategoryAttempt[];
  reviewed: boolean[];
  error?: unknown;
}> {
  const deadline = Math.min(
    Date.now() + params.budgetMs,
    params.deadlineAt ?? Infinity,
  );
  const startedAt = Date.now();
  const allowed = params.items.map(
    (item) =>
      new Set(
        item.type === "income"
          ? params.incomeCategories
          : params.expenseCategories,
      ),
  );
  // Stored evidence is untrusted input: anything that is not a list of
  // choices counts as no evidence, as in preparePastCategoryChoices.
  const userChoices = Array.isArray(params.userChoices)
    ? params.userChoices
    : undefined;
  if (userChoices?.some((choices) => Array.isArray(choices) && choices.length)) {
    const knownExpense = new Set(getSupportedExpenseCategories());
    const knownIncome = new Set(getSupportedIncomeCategories());
    for (const [index, choices] of userChoices.entries()) {
      if (!params.items[index] || !Array.isArray(choices)) continue;
      const supported = params.items[index].type === "income"
        ? knownIncome
        : knownExpense;
      for (const choice of choices) {
        if (typeof choice?.category !== "string") continue;
        if (supported.has(choice.category)) allowed[index].add(choice.category);
      }
    }
  }
  const categories: Array<string | null> = params.items.map((_, index) => {
    const initial = params.initialCategories?.[index];
    return typeof initial === "string" && allowed[index].has(initial)
      ? initial
      : null;
  });
  const pastChoices = params.items.map((_, index) =>
    preparePastCategoryChoices(userChoices?.[index], allowed[index]),
  );
  const attempts: CategoryAttempt[] = [];
  const reviewed = params.items.map(() => !params.reviewInitialCategories);
  let lastError: unknown;
  // A notification model has already returned a generic answer. Give a
  // different, stronger fallback first access to the recovery budget.
  const previousModelIndex = GEMINI_MODEL_FALLBACKS.findIndex(
    (model) => model === params.initialModel,
  );
  const models =
    previousModelIndex < 0
      ? [...GEMINI_MODEL_FALLBACKS]
      : [
          ...GEMINI_MODEL_FALLBACKS.slice(previousModelIndex + 1),
          ...GEMINI_MODEL_FALLBACKS.slice(0, previousModelIndex),
          GEMINI_MODEL_FALLBACKS[previousModelIndex],
        ];

  const stop = new AbortController();
  const onParentAbort = () => stop.abort(params.signal?.reason);
  if (params.signal?.aborted) onParentAbort();
  else params.signal?.addEventListener("abort", onParentAbort, { once: true });
  const pendingIndexes = () =>
    categories.flatMap((category, itemIndex) =>
      category === null || isGenericAiCategory(category) || !reviewed[itemIndex]
        ? [itemIndex]
        : [],
    );

  async function runAttempt(index: number, overlapping: boolean) {
    const pending = pendingIndexes();
    const remaining = deadline - Date.now();
    if (stop.signal.aborted || !pending.length || remaining <= 0) return;
    const budgetMs =
      !overlapping && index < models.length - 1
        ? Math.ceil(remaining / 2)
        : remaining;
    const startedAt = Date.now();
    const attempt: CategoryAttempt = {
      model: models[index],
      phase: "classification",
      budgetMs,
      elapsedMs: 0,
      outcome: "provider_error",
      itemCount: pending.length,
    };
    try {
      const sourceTexts = [
        ...new Set(
          pending
            .map((i) => params.items[i].sourceText)
            .filter((text): text is string => Boolean(text)),
        ),
      ];
      const model = params.genAI.getGenerativeModel({
        model: models[index],
        systemInstruction: `${AI_CATEGORY_POLICY}${
          pending.some((i) => pastChoices[i].length)
            ? `\n${AI_CATEGORY_PAST_CHOICES_POLICY}`
            : ""
        }\nReturn one exact allowed category per input in the same order by calling categorize_transactions. This is a focused category recovery pass: an earlier generic answer is not evidence that no category fits. Reconsider the actual purchase or income source against the ENTIRE allowed catalog, including broad supported categories and custom categories. Use the original notification/source evidence instead of relying solely on the bank, processor or a short generated description. A transaction sourceTextIndex points to sourceTexts at that index; original image/audio parts are shared source evidence. Match the source evidence to each transaction rather than borrowing another transaction's purchase purpose. Return a generic category only when no more informative allowed category is supported; do not fabricate missing purchase details.`,
        tools: buildCategoryAssignmentTools(pending.length),
      });
      const response = await runWithTimeout({
        timeoutMs: budgetMs,
        timeoutMessage: "Transaction categorization timed out",
        signal: stop.signal,
        operation: (signal) =>
          model.generateContent(
            {
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: JSON.stringify({
                        expenseCategories: params.expenseCategories,
                        incomeCategories: params.incomeCategories,
                        sourceTexts,
                        transactions: pending.map((i) => {
                          const { sourceText, ...fields } = params.items[i];
                          return {
                            ...fields,
                            ...(sourceText
                              ? {
                                  sourceTextIndex:
                                    sourceTexts.indexOf(sourceText),
                                }
                              : {}),
                            ...(pastChoices[i].length
                              ? { pastChoices: pastChoices[i] }
                              : {}),
                          };
                        }),
                      }),
                    },
                    ...(params.sourceParts ?? []),
                  ],
                },
              ],
              toolConfig: {
                functionCallingConfig: {
                  mode: "ANY",
                  allowedFunctionNames: ["categorize_transactions"],
                },
              },
              generationConfig: {
                temperature: CATEGORY_CLASSIFIER_TEMPERATURE,
                maxOutputTokens: Math.min(
                  8192,
                  Math.max(256, pending.length * 128),
                ),
                thinkingConfig: {
                  thinkingLevel: categoryClassifierThinkingLevel(models[index]),
                },
              },
            },
            { signal },
          ),
      });
      recordTokenUsage(attempt, response);
      if (stop.signal.aborted) {
        attempt.outcome = "cancelled";
        return;
      }
      const assigned = readCategoryAssignments(
        response,
        pending.map((i) => allowed[i]),
      );
      if (!assigned) {
        attempt.outcome = "invalid_response";
        return;
      }
      pending.forEach((itemIndex, resultIndex) => {
        // A late generic response must never overwrite a specific winner.
        if (
          assigned[resultIndex] !== null &&
          (categories[itemIndex] === null ||
            isGenericAiCategory(categories[itemIndex]!) ||
            !reviewed[itemIndex])
        ) {
          categories[itemIndex] = assigned[resultIndex];
          reviewed[itemIndex] = true;
        }
      });
      attempt.outcome = assigned.some((category) => category === null)
        ? "invalid_response"
        : assigned.some((category) => isGenericAiCategory(category!))
          ? "generic"
          : "specific";
      if (!pendingIndexes().length)
        stop.abort(new DOMException("Category resolved", "AbortError"));
    } catch (error) {
      if (stop.signal.aborted) {
        attempt.outcome = "cancelled";
        return;
      }
      lastError = error;
      if (
        error instanceof Error &&
        error.message === "Transaction categorization timed out"
      )
        attempt.outcome = "timed_out";
      const status = Number((error as { status?: number })?.status);
      if (status === 401 || status === 403) stop.abort(error);
    } finally {
      attempt.elapsedMs = Date.now() - startedAt;
      attempts.push(attempt);
      params.onAttempt?.(attempt);
    }
  }

  async function waitForFallback(delayMs: number, previous: Promise<void>) {
    if (stop.signal.aborted || delayMs <= 0) return;
    let timer: number | undefined;
    let onAbort: (() => void) | undefined;
    const scheduled = new Promise<void>((resolve) => {
      onAbort = resolve;
      stop.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(resolve, delayMs);
    });
    try {
      // A generic, invalid or failed result can advance fallback immediately.
      await Promise.race([scheduled, previous]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) stop.signal.removeEventListener("abort", onAbort);
    }
  }

  try {
    const hedgeDelayMs = params.hedgeDelayMs;
    if (
      hedgeDelayMs !== undefined &&
      Number.isFinite(hedgeDelayMs) &&
      hedgeDelayMs > 0
    ) {
      const tasks: Promise<void>[] = [];
      for (let index = 0; index < models.length; index++) {
        const previous = tasks[index - 1];
        tasks.push(
          (async () => {
            if (previous)
              await waitForFallback(
                startedAt + index * hedgeDelayMs - Date.now(),
                previous,
              );
            await runAttempt(index, true);
          })(),
        );
      }
      // Parent cancellation settles losers immediately, including clients that
      // fail to honor AbortSignal; their timers and scheduled starts are cleared.
      await Promise.allSettled(tasks);
    } else {
      for (let index = 0; index < models.length; index++) {
        if (stop.signal.aborted) break;
        await runAttempt(index, false);
      }
    }
  } finally {
    params.signal?.removeEventListener("abort", onParentAbort);
    stop.abort(new DOMException("Category review settled", "AbortError"));
  }

  return {
    categories,
    attempts,
    reviewed,
    ...(lastError ? { error: lastError } : {}),
  };
}
