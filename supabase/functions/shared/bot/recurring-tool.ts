import type { BotOperationKeys } from "./operation-key.ts";
import { buildInternalInvokeHeaders } from "../auth.ts";
import { VALID_CURRENCIES } from "../currency-validator.ts";
import {
  buildOccurrenceHistoryBarChart,
  computeOccurrenceAnalytics,
  formatInvokeError,
  type OccurrenceDataPoint,
  readInvokeErrorResponseDetails,
} from "../formatting-helpers.ts";
import {
  buildRecurrenceRule,
  buildRecurrenceRuleForUpdate,
  formatDateInTimeZone,
  normalizeDateInput,
} from "./date-utils.ts";
import {
  type BotSpaceMeta,
  hasExplicitBotSpaceScope,
  hasSplitRequest,
  listBotSpaceIds,
  resolveBotSpaceScope,
  resolveHouseholdSplitConfig,
} from "./household-utils.ts";
import {
  describesItem,
  type LastListedTransaction,
  normalizeLastListedTransactionFromRow,
  readActiveRecurringContext,
  resolveLastListedSelection,
  type SessionState,
  storedRowMatches,
  type TransactionMatch,
} from "./session-state.ts";
import {
  invokeTransactionSave,
  normalizeTransactionToolArgs,
  savedNotAccessibleInvokeResult,
  type TransactionSaveRefusal,
} from "./transaction-tool.ts";
import {
  hasExplicitTransactionCurrency,
  resolveWalletForTransactionToolCall,
  resolveWalletTransactionCurrency,
} from "./wallet-scope.ts";
import type { CustomSplits } from "../expenses-helpers.ts";
import { allocateCentsByWeights } from "../household-auto-split.ts";
import {
  type BotToolError,
  toolErrorOf,
  toolFailure,
  toolRefusal,
} from "./tool-errors.ts";

function refusal(code: string, error: string): Record<string, unknown> {
  return { ...toolRefusal(code, error) };
}

// A helper's error as this tool's result, keeping its classification.
function forwardedError(source: {
  error?: string;
  code?: unknown;
  error_kind?: unknown;
  diagnostics?: unknown;
}): Record<string, unknown> {
  return source.error === undefined
    ? { error: source.error }
    : toolErrorOf({ ...source, error: source.error });
}

export type BotToolInvokeFailure = {
  toolName: string;
  targetFunction: string;
  formatted: string;
  error?: unknown;
  context?: Record<string, unknown>;
};

type ExecuteManageRecurringParams = {
  supabase: any;
  internalFunctionKey: string;
  userId: string;
  userCurrency: string;
  /** Nobody chose `userCurrency`; it is only the default. */
  userCurrencyIsFallback?: boolean;
  userTimezone: string;
  userMessageContent: string;
  // Stable identities for this turn's saves (see operation-key.ts).
  operationKeys?: BotOperationKeys;
  args: Record<string, any>;
  spaceMap: Map<string, BotSpaceMeta>;
  lastListedTransactions: LastListedTransaction[];
  sessionState?: SessionState | null;
  logPrefix: string;
  reportFailure?: (failure: BotToolInvokeFailure) => Promise<boolean>;
  rememberListedTransactions?: (
    items: LastListedTransaction[],
  ) => Promise<void>;
  setActiveRecurring?: (context: {
    recurring_id: string;
    description?: string;
    category?: string;
    amount?: number;
    currency?: string;
  }) => Promise<void>;
  clearActiveRecurring?: () => Promise<void>;
};

const recurringActions = [
  "add",
  "update",
  "delete",
  "stop",
  "list_series",
  "list_history",
  "analyze_history",
  "confirm_occurrence",
  "update_occurrence",
  "unconfirm_occurrence",
  "skip_occurrence",
] as const;

type RecurringAction = (typeof recurringActions)[number];

async function reportFailure(
  params: ExecuteManageRecurringParams,
  failure: Omit<BotToolInvokeFailure, "toolName">,
): Promise<boolean> {
  if (!params.reportFailure) return false;
  return await params.reportFailure({
    toolName: "manage_recurring",
    ...failure,
  });
}

function buildRecurringSelectionClarification(
  selection: { error?: string | null; code?: unknown; error_kind?: unknown },
  params: ExecuteManageRecurringParams,
): Record<string, unknown> {
  // Reloading the list only helps a selection that had none to pick from. A
  // described series was searched for, and a number was outside the list.
  if (describesItem(params.args) || params.lastListedTransactions.length > 0) {
    return { ...toolErrorOf(selection) };
  }
  console.warn(`[${params.logPrefix}] recurring selection recovery required`, {
    error: selection.error,
  });
  return {
    status: "context_refresh_required",
    user_response_required: false,
    next_tool: "financial_insight",
    next_tool_purpose: "reload_projected_recurring_transactions",
    retry_tool: "manage_recurring",
    preserve_original_tool_args: true,
  };
}

async function resolveRecurringSelection(params: ExecuteManageRecurringParams) {
  const expenseIdDirect =
    [params.args.recurring_id, params.args.expense_id]
      .find((value) => typeof value === "string" && value.trim())
      ?.trim() || "";
  const spaceNameByHouseholdId = (householdId: string | null | undefined) =>
    householdId ? params.spaceMap.get(householdId)?.name || null : null;

  if (expenseIdDirect) {
    return {
      candidate: {
        id: expenseIdDirect,
        amountMajor: 0,
        currency: "",
        date: "",
        category: "",
        description: "",
      } satisfies LastListedTransaction,
    };
  }

  // Try to resolve from last listed transactions first
  const selected = resolveLastListedSelection(
    params.lastListedTransactions,
    params.args,
    spaceNameByHouseholdId,
  );

  // A described series that is not in the last list is searched for. Another
  // remembered series never stands for it.
  if ("error" in selected && describesItem(params.args)) {
    return await searchRecurringSeries(params, spaceNameByHouseholdId);
  }

  // If selection failed and there's an active recurring context, use it as fallback
  // This handles cases where user is confirming pending occurrences shown in a previous turn
  const picksByNumber = params.args.selection_index != null &&
    String(params.args.selection_index).trim() !== "";
  if ("error" in selected && !picksByNumber && params.sessionState) {
    const activeRecurring = readActiveRecurringContext(params.sessionState);
    if (activeRecurring?.recurring_id) {
      return {
        candidate: {
          id: activeRecurring.recurring_id,
          amountMajor: activeRecurring.amount || 0,
          currency: activeRecurring.currency || "",
          date: "",
          category: activeRecurring.category || "",
          description: activeRecurring.description || "",
        } satisfies LastListedTransaction,
      };
    }

    // Final fallback: if there's exactly one item in lastListedTransactions, use it
    // This handles "confirm them" after AI showed a single recurring with pending occurrences
    if (params.lastListedTransactions.length === 1) {
      return { candidate: params.lastListedTransactions[0] };
    }
  }

  return selected;
}

/** The user's recurring series that fit the details of the call. */
async function searchRecurringSeries(
  params: ExecuteManageRecurringParams,
  spaceNameByHouseholdId: (id: string | null | undefined) => string | null,
) {
  // The stored date is the start of the series, not the payment the user may
  // mean, and the model may paraphrase the category of a named series.
  const { date: _date, category, ...details } = params.args
    .match as TransactionMatch;
  const match = String(details.description_contains ?? "").trim()
    ? details
    : { ...details, category };
  const pages = await Promise.all(
    [null, ...listBotSpaceIds(params.spaceMap)].map((householdId) =>
      invokeRecurringFunction(
        params,
        "list_series",
        "recurring-read",
        {
          operation: "listSeries",
          userId: params.userId,
          ...(householdId ? { householdId } : {}),
          limit: 100,
        },
        "Failed to search recurring transactions",
      )
    ),
  );
  if (pages.some((page) => page.success !== true)) {
    return toolFailure(
      "RECURRING_LOOKUP_FAILED",
      "Unable to search the recurring transactions right now. Nothing was changed.",
    );
  }
  const found = pages
    .flatMap((page) => (page.data as { items?: unknown[] })?.items ?? [])
    .filter((row) => storedRowMatches(row, match))
    .map(normalizeLastListedTransactionFromRow)
    .filter((item): item is LastListedTransaction => item !== null);
  // The series the conversation is about, when the details fit it.
  const discussedId = readActiveRecurringContext(params.sessionState ?? null)
    ?.recurring_id;
  const discussed = found.find((item) => item.id === discussedId);
  if (discussed) return { candidate: discussed };
  const searched = resolveLastListedSelection(
    found,
    {},
    spaceNameByHouseholdId,
  );
  if ("error" in searched) {
    return toolRefusal(
      "NOT_FOUND",
      "No recurring transaction of the user matches those details. Nothing was changed. Say so, and ask which one they mean.",
    );
  }
  return "choices" in searched ? { ...searched, found } : searched;
}

function normalizeLimit(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 100
    ? limit
    : null;
}

function normalizeCalendarDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
    ? null
    : value;
}

// A recurring function's refusal by a rule the user can act on. The model is
// given what happened and what to do instead, not a generic failure. Only
// the code is reported (as an expected refusal of the tool result).
const RECURRING_RULE_REFUSALS: Record<string, string> = {
  RECURRING_HAS_HISTORY:
    "Nothing was deleted: this recurring transaction already has due or recorded occurrences, and that history is kept, so it cannot be deleted. Tell the user, and offer to stop it instead: stopping ends its future occurrences and keeps its history. If the user agrees, call manage_recurring with action stop for the same recurring transaction.",
  OCCURRENCE_UNAUTHORIZED:
    "Nothing was changed: the user may not change this recurring transaction. It may be another member's private item, or the user may no longer be in its Space.",
  OCCURRENCE_STOP_NOT_ELIGIBLE:
    "Nothing was changed: this recurring transaction is managed by a bank connection or provider and cannot be stopped.",
  SPACE_ROLE_REQUIRED:
    "Nothing was changed: in a shared Space, only the member who added this recurring transaction, the Space owner or a Space admin can stop it, change it (including its future amount) or delete it. Tell the user; any member can still confirm, skip or edit a payment without changing future payments.",
  // Answered by the occurrence and lifecycle endpoints.
  OCCURRENCE_SPACE_ROLE_REQUIRED:
    "Nothing was changed: in a shared Space, only the member who added this recurring transaction, the Space owner or a Space admin can stop it, change it (including its future amount) or delete it. Tell the user; any member can still confirm, skip or edit a payment without changing future payments.",
  // A new future amount the shared split cannot follow (the series editor
  // would not re-split it either).
  OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED:
    "Nothing was changed: the future amount of this shared recurring transaction can't change until its split is reviewed in the app's series editor (for example, the member who pays it has left the Space or part of the split is settled). Tell the user, and offer to record this payment without changing the future amount.",
};

async function recurringRuleRefusalCode(
  error: unknown,
  data: unknown,
): Promise<string | null> {
  let code = (data as { code?: unknown } | null)?.code;
  // A non-2xx answer arrives as an error holding the response.
  if (typeof code !== "string" && error) {
    const body = (await readInvokeErrorResponseDetails(error))?.body;
    try {
      code = body ? JSON.parse(body)?.code : null;
    } catch {
      code = null;
    }
  }
  return typeof code === "string" &&
      Object.hasOwn(RECURRING_RULE_REFUSALS, code)
    ? code
    : null;
}

async function invokeRecurringFunction(
  params: ExecuteManageRecurringParams,
  action: RecurringAction,
  targetFunction: string,
  body: Record<string, unknown>,
  fallbackMessage: string,
  includeData = true,
): Promise<Record<string, unknown>> {
  if (!params.internalFunctionKey.trim()) {
    return {
      ...toolFailure("INTERNAL_KEY_MISSING", "Internal key not configured"),
    };
  }
  const { data, error } = await params.supabase.functions.invoke(
    targetFunction,
    {
      body,
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    },
  );
  if (!error && data?.success === true) {
    return includeData
      ? { success: true, action, data: data.data ?? data }
      : { success: true, action };
  }

  const ruleCode = await recurringRuleRefusalCode(error, data);
  if (ruleCode) {
    return {
      ...toolRefusal(ruleCode, RECURRING_RULE_REFUSALS[ruleCode]),
      action,
    };
  }

  const formatted = formatInvokeError(error ?? data?.error) || fallbackMessage;
  const backendFailureReported = await reportFailure(params, {
    targetFunction,
    formatted,
    error: error ?? data?.error,
    context: { action, recurringId: body.recurringId },
  });
  return {
    error: formatted,
    action,
    ...(typeof data?.code === "string" ? { code: data.code } : {}),
    ...(backendFailureReported ? { _backend_failure_reported: true } : {}),
  };
}

function sanitizeSeriesListResult(
  result: Record<string, unknown>,
  params: ExecuteManageRecurringParams,
): Record<string, unknown> {
  const data = result.data;
  if (!result.success || !data || typeof data !== "object") return result;
  const rows = Array.isArray((data as Record<string, unknown>).items)
    ? (data as { items: Array<Record<string, unknown>> }).items
    : [];
  return {
    success: true,
    action: result.action,
    data: {
      items: rows.map((row, index) => ({
        index: index + 1,
        date: row.date,
        category: row.category,
        description: row.raw_text,
        merchant: row.merchant,
        amount: Number(row.amount_cents || 0) / 100,
        currency: row.currency,
        type: row.type,
        next_occurrence_date: row.next_occurrence_date,
        latest_actionable_occurrence_date:
          row.latest_actionable_occurrence_date,
        actionable_count: row.actionable_count,
        space:
          typeof row.household_id === "string"
            ? params.spaceMap.get(row.household_id)?.name
            : "personal",
      })),
      has_more: (data as Record<string, unknown>).has_more === true,
    },
  };
}

function sanitizeHistoryResult(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const data = result.data;
  if (!result.success || !data || typeof data !== "object") return result;
  const rows = Array.isArray((data as Record<string, unknown>).items)
    ? (data as { items: Array<Record<string, unknown>> }).items
    : [];
  return {
    success: true,
    action: result.action,
    data: {
      items: rows.map((row, index) => ({
        index: index + 1,
        scheduled_occurrence_date: row.scheduled_occurrence_date,
        status: row.status,
        confirmation_source: row.confirmation_source,
        paid_date: row.paid_date,
        amount:
          row.amount_cents == null ? null : Number(row.amount_cents) / 100,
        currency: row.currency,
        confirmed_at: row.confirmed_at,
      })),
      has_more: (data as Record<string, unknown>).has_more === true,
      next_before_scheduled_date: (data as Record<string, unknown>).next_cursor,
    },
  };
}

async function loadPendingOccurrenceChoices(
  params: ExecuteManageRecurringParams,
  recurringId: string,
): Promise<
  | {
      items: Array<{
        scheduled_occurrence_date: string;
        amount: number;
        currency: string;
      }>;
    }
  | Record<string, unknown>
> {
  const result = await invokeRecurringFunction(
    params,
    "list_history",
    "list-recurring-occurrences",
    { userId: params.userId, recurringId, limit: 100 },
    "Failed to load pending recurring payments",
  );
  if (!result.success) return result;

  const rows =
    result.data &&
    typeof result.data === "object" &&
    Array.isArray((result.data as Record<string, unknown>).items)
      ? (result.data as { items: Array<Record<string, unknown>> }).items
      : [];
  return {
    items: rows
      .filter((row) => row.status === "pending")
      .map((row) => ({
        scheduled_occurrence_date: String(row.scheduled_occurrence_date || ""),
        amount: Number(row.amount_cents || 0) / 100,
        currency: String(row.currency || "").toUpperCase(),
      }))
      .filter((row) =>
        /^\d{4}-\d{2}-\d{2}$/.test(row.scheduled_occurrence_date),
      ),
  };
}

/** A split that is not equal, in amounts: a confirmation takes no other. */
function splitInAmounts(
  { splitType, memberSplits }: CustomSplits,
  amountCents: number,
): CustomSplits {
  if (splitType === "equal") return { splitType, memberSplits };
  const cents = allocateCentsByWeights(
    amountCents,
    memberSplits.map((member) => member[splitType] ?? 0),
  );
  return {
    splitType: "amount",
    memberSplits: memberSplits.map(({ userId }, index) => ({
      userId,
      amount: cents[index] / 100,
    })),
  };
}

/**
 * Who paid one payment of a series and how it is split: as the user said,
 * otherwise as the series is. The confirmation creates only the split it is
 * sent, and the apps send the series' own. If the series' payer has left the
 * Space, the confirmation takes the user as payer.
 */
async function resolvePaymentSplit(
  params: ExecuteManageRecurringParams,
  series: Record<string, any>,
  amountCents: number,
  said: { payerUserId?: string; customSplits?: CustomSplits },
): Promise<
  { payerUserId?: string; customSplits?: CustomSplits } | BotToolError
> {
  const customSplits = said.customSplits &&
    splitInAmounts(said.customSplits, amountCents);
  if (
    !series.split_group_id ||
    series.type === "income" ||
    params.spaceMap.get(series.household_id)?.isPortfolio === true ||
    (said.payerUserId && customSplits)
  ) {
    return { payerUserId: said.payerUserId, customSplits };
  }
  const unavailable = toolFailure(
    "SPLIT_LOOKUP_FAILED",
    "Unable to load how this recurring transaction is split right now. Nothing was changed.",
  );
  const { data: group, error: groupError } = await params.supabase
    .from("expense_split_groups")
    .select("split_type, payer_user_id")
    .eq("id", series.split_group_id)
    .maybeSingle();
  if (groupError || !group) return unavailable;
  const payerUserId = said.payerUserId ?? group.payer_user_id ?? undefined;
  if (customSplits) return { payerUserId, customSplits };

  const { data: lines, error: linesError } = await params.supabase
    .from("expense_split_lines")
    .select("user_id, amount_cents")
    .eq("split_group_id", series.split_group_id)
    .order("user_id");
  if (linesError || !lines?.length) return unavailable;
  const isEqual = group.split_type === "equal";
  return {
    payerUserId,
    customSplits: splitInAmounts({
      splitType: isEqual ? "equal" : "amount",
      memberSplits: lines.map((line: any) => ({
        userId: line.user_id,
        ...(isEqual ? {} : { amount: Number(line.amount_cents) / 100 }),
      })),
    }, amountCents),
  };
}

function buildOccurrenceConfirmationClarification(params: {
  pendingOccurrences: Array<{
    scheduled_occurrence_date: string;
    amount: number;
    currency: string;
  }>;
  scheduledOccurrenceDate: string | null;
  paidDate: string | null;
  amount: number | null;
}) {
  const availableDates = params.pendingOccurrences.map(
    (occurrence) => occurrence.scheduled_occurrence_date,
  );
  const scheduledDateIsPending =
    params.scheduledOccurrenceDate !== null &&
    availableDates.includes(params.scheduledOccurrenceDate);
  return {
    status: "confirmation_details_required",
    user_response_required: true,
    pending_occurrences: params.pendingOccurrences,
    needs_scheduled_occurrence_date: !scheduledDateIsPending,
    needs_paid_date: !params.paidDate,
    needs_amount: params.amount === null,
  };
}

export async function executeManageRecurringTool(
  params: ExecuteManageRecurringParams,
): Promise<Record<string, unknown>> {
  const requestedAction = String(params.args.action || "")
    .trim()
    .toLowerCase();
  if (!recurringActions.includes(requestedAction as RecurringAction)) {
    return refusal(
      "INVALID_ARGUMENT",
      `action must be one of: ${recurringActions.join(", ")}.`,
    );
  }
  const action = requestedAction as RecurringAction;
  console.log(`[${params.logPrefix}] [RecurringSeriesReadTrace]`, {
    action,
    selectionIndex: Number.isSafeInteger(Number(params.args.selection_index))
      ? Number(params.args.selection_index)
      : null,
    hasRecurringId:
      typeof params.args.recurring_id === "string" ||
      typeof params.args.expense_id === "string",
    scheduled:
      normalizeCalendarDate(params.args.scheduled_occurrence_date) || "none",
    paid: normalizeCalendarDate(params.args.paid_date) || "none",
    hasAmount:
      Number.isFinite(Number(params.args.amount)) &&
      Number(params.args.amount) > 0,
  });

  if (action === "list_series") {
    const limit = normalizeLimit(params.args.limit, 25);
    if (limit === null || limit > 25) {
      return refusal("INVALID_ARGUMENT", "limit must be between 1 and 25.");
    }
    const normalizedScope = String(
      params.args.space_scope || params.args.scope || "",
    )
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const hasExplicitScope = hasExplicitBotSpaceScope(params.args);
    const requestedScope = resolveBotSpaceScope(params.args, params.spaceMap);
    const requestedCurrencies = Array.isArray(params.args.currencies)
      ? params.args.currencies.map((value: unknown) =>
          String(value).trim().toUpperCase(),
        )
      : params.args.currency
        ? [String(params.args.currency).trim().toUpperCase()]
        : [];
    if (
      requestedCurrencies.some(
        (value: string) => !VALID_CURRENCIES.includes(value),
      )
    ) {
      return refusal(
        "INVALID_ARGUMENT",
        "currencies must contain valid ISO currency codes.",
      );
    }
    const currencies =
      requestedCurrencies.length > 0
        ? Array.from(new Set(requestedCurrencies))
        : undefined;
    // A recurring selection must be read as one logical list. Calling the
    // existing single-scope RPC once per accessible space keeps its access
    // checks intact while ensuring the saved selection memory contains every
    // item the user was shown.
    const allAccessibleScopes = [null, ...listBotSpaceIds(params.spaceMap)];
    let scopes: Array<string | null>;
    if (!hasExplicitScope || ["all", "all_spaces"].includes(normalizedScope)) {
      scopes = allAccessibleScopes;
    } else if (["personal", "personal_account"].includes(normalizedScope)) {
      scopes = [null];
    } else if (
      ["shared", "shared_space", "private_space"].includes(normalizedScope)
    ) {
      const wantsPrivate = normalizedScope === "private_space";
      scopes = listBotSpaceIds(
        params.spaceMap,
        wantsPrivate ? "private" : "shared",
      );
    } else if (requestedScope.householdId) {
      scopes = [requestedScope.householdId];
    } else {
      return refusal("NOT_FOUND", "Unknown space");
    }
    const results = await Promise.all(
      scopes.map((householdId) =>
        invokeRecurringFunction(
          params,
          action,
          "recurring-read",
          {
            operation: "listSeries",
            userId: params.userId,
            ...(householdId ? { householdId } : {}),
            ...(currencies ? { currencies } : {}),
            limit,
          },
          "Failed to list recurring transactions",
        ),
      ),
    );
    const failedResult = results.find((result) => result.success !== true);
    if (failedResult) return failedResult;
    const allRows = results.flatMap((result) => {
      const data = result.data;
      return data &&
        typeof data === "object" &&
        Array.isArray((data as Record<string, unknown>).items)
        ? (data as { items: unknown[] }).items
        : [];
    });
    const rows = allRows
      .sort((left: any, right: any) => {
        const leftDate = String(left?.next_occurrence_date || "9999-12-31");
        const rightDate = String(right?.next_occurrence_date || "9999-12-31");
        return (
          leftDate.localeCompare(rightDate) ||
          String(left?.id || "").localeCompare(String(right?.id || ""))
        );
      })
      .slice(0, limit);
    const result = {
      success: true,
      action,
      data: {
        items: rows,
        has_more:
          allRows.length > limit ||
          results.some(
            (result) =>
              (result.data as Record<string, unknown> | undefined)?.has_more ===
              true,
          ),
      },
    };
    const selectionItems = rows
      .map(normalizeLastListedTransactionFromRow)
      .filter((item): item is LastListedTransaction => item !== null);
    console.log(`[${params.logPrefix}] [RecurringSeriesReadTrace]`, {
      scope:
        hasExplicitScope && !["all", "all_spaces"].includes(normalizedScope)
          ? requestedScope.householdId
            ? "named-space"
            : normalizedScope || "personal"
          : "all-accessible-spaces",
      queriedScopes: scopes.length,
      currencies: currencies || "all",
      requestedLimit: limit,
      success: result.success === true,
      returnedCount: rows.length,
      series: rows.map((row: any) => ({
        id: String(row?.id || "").slice(0, 8),
        currency: row?.currency || null,
        next: row?.next_occurrence_date || null,
        pending: row?.actionable_count || 0,
      })),
    });
    if (result.success) {
      await params.rememberListedTransactions?.(selectionItems);

      // If there's exactly one recurring transaction with pending occurrences,
      // set it as the active recurring context to help with follow-up confirmations.
      // Check for actionable_count > 0 which indicates pending occurrences.
      const rowsWithPending = rows.filter(
        (row: any) => Number(row?.actionable_count || 0) > 0,
      );
      if (rowsWithPending.length === 1 && params.setActiveRecurring) {
        const row = rowsWithPending[0] as Record<string, any>;
        await params.setActiveRecurring({
          recurring_id: String(row.id || ""),
          description: row.raw_text || row.description || row.merchant,
          category: row.category,
          amount: row.amount_cents ? Number(row.amount_cents) / 100 : undefined,
          currency: row.currency,
        });
      }
    }
    return sanitizeSeriesListResult(result, params);
  }

  if (action === "list_history") {
    const resolved = await resolveRecurringSelection(params);
    if ("needs_disambiguation" in resolved) return resolved;
    if ("error" in resolved) {
      return buildRecurringSelectionClarification(resolved, params);
    }
    const limit = normalizeLimit(params.args.limit, 50);
    if (limit === null) {
      return refusal("INVALID_ARGUMENT", "limit must be between 1 and 100.");
    }
    const beforeScheduledDate =
      params.args.before_scheduled_date === undefined
        ? undefined
        : normalizeCalendarDate(params.args.before_scheduled_date);
    if (
      params.args.before_scheduled_date !== undefined &&
      !beforeScheduledDate
    ) {
      return refusal(
        "INVALID_ARGUMENT",
        "before_scheduled_date must use YYYY-MM-DD.",
      );
    }
    const result = await invokeRecurringFunction(
      params,
      action,
      "list-recurring-occurrences",
      {
        userId: params.userId,
        recurringId: resolved.candidate.id,
        ...(beforeScheduledDate ? { beforeScheduledDate } : {}),
        limit,
      },
      "Failed to list recurring payment history",
    );
    const historyRows =
      result.data &&
      typeof result.data === "object" &&
      Array.isArray((result.data as Record<string, unknown>).items)
        ? (result.data as { items: Array<Record<string, unknown>> }).items
        : [];
    console.log(`[${params.logPrefix}] [RecurringSeriesReadTrace]`, {
      action: "list_history",
      recurring: resolved.candidate.id.slice(0, 8),
      before: beforeScheduledDate || "none",
      success: result.success === true,
      returnedCount: historyRows.length,
      occurrences: historyRows
        .slice(0, 8)
        .map(
          (row) =>
            `${String(row.scheduled_occurrence_date || "?")}:${String(row.status || "?")}`,
        ),
    });
    return sanitizeHistoryResult(result);
  }

  if (action === "analyze_history") {
    const resolved = await resolveRecurringSelection(params);
    if ("needs_disambiguation" in resolved) return resolved;
    if ("error" in resolved) {
      return buildRecurringSelectionClarification(resolved, params);
    }

    // Fetch all available occurrence history (up to 100 records)
    const result = await invokeRecurringFunction(
      params,
      action,
      "list-recurring-occurrences",
      {
        userId: params.userId,
        recurringId: resolved.candidate.id,
        limit: 100,
      },
      "Failed to load recurring payment history for analysis",
    );

    if (!result.success) return result;

    const historyRows =
      result.data &&
      typeof result.data === "object" &&
      Array.isArray((result.data as Record<string, unknown>).items)
        ? (result.data as { items: Array<Record<string, unknown>> }).items
        : [];

    if (historyRows.length === 0) {
      return {
        success: true,
        action,
        analytics: null,
        message: "No payment history found for this recurring transaction.",
      };
    }

    // Convert to OccurrenceDataPoint format
    const occurrenceDataPoints: OccurrenceDataPoint[] = historyRows.map(
      (row) => ({
        date: String(row.scheduled_occurrence_date || ""),
        amount: row.amount_cents != null ? Number(row.amount_cents) / 100 : 0,
        currency: String(row.currency || "").toUpperCase(),
        status: String(row.status || "pending"),
      }),
    );

    // Compute analytics
    const analytics = computeOccurrenceAnalytics(occurrenceDataPoints);

    // Determine what analytics to focus on based on analytics_type
    const analyticsType = String(
      params.args.analytics_type || "summary",
    ).toLowerCase();

    // Build chart if requested or if asking about max/min/trend
    const includeChart =
      params.args.include_chart === true ||
      ["max", "min", "trend"].includes(analyticsType);

    let chartUrl: string | undefined;
    if (includeChart) {
      chartUrl = buildOccurrenceHistoryBarChart(occurrenceDataPoints, {
        title: resolved.candidate.description
          ? `${resolved.candidate.description} - Payment History`
          : "Payment History",
        highlightMax: analyticsType === "max" || analyticsType === "summary",
        highlightMin: analyticsType === "min",
        showPending: false,
        currency: analytics.currency,
      });
    }

    // Build focused response based on analytics_type
    let focusedResult: Record<string, unknown>;
    switch (analyticsType) {
      case "max":
        focusedResult = {
          highest_payment: analytics.max
            ? {
                amount: analytics.max.amount,
                date: analytics.max.date,
                currency: analytics.currency,
              }
            : null,
          total_confirmed_payments: analytics.confirmedCount,
        };
        break;
      case "min":
        focusedResult = {
          lowest_payment: analytics.min
            ? {
                amount: analytics.min.amount,
                date: analytics.min.date,
                currency: analytics.currency,
              }
            : null,
          total_confirmed_payments: analytics.confirmedCount,
        };
        break;
      case "trend":
        focusedResult = {
          trend: analytics.trend,
          average_payment: analytics.average,
          currency: analytics.currency,
          total_confirmed_payments: analytics.confirmedCount,
        };
        break;
      default:
        // summary - return all analytics
        focusedResult = {
          highest_payment: analytics.max
            ? {
                amount: analytics.max.amount,
                date: analytics.max.date,
                currency: analytics.currency,
              }
            : null,
          lowest_payment: analytics.min
            ? {
                amount: analytics.min.amount,
                date: analytics.min.date,
                currency: analytics.currency,
              }
            : null,
          average_payment: analytics.average,
          total_spent: analytics.total,
          trend: analytics.trend,
          confirmed_payments: analytics.confirmedCount,
          skipped_occurrences: analytics.skippedCount,
          pending_occurrences: analytics.pendingCount,
          currency: analytics.currency,
        };
    }

    console.log(`[${params.logPrefix}] [RecurringSeriesReadTrace]`, {
      action: "analyze_history",
      recurring: resolved.candidate.id.slice(0, 8),
      analyticsType,
      confirmedCount: analytics.confirmedCount,
      max: analytics.max?.amount,
      min: analytics.min?.amount,
      trend: analytics.trend,
      hasChart: !!chartUrl,
    });

    return {
      success: true,
      action,
      analytics: focusedResult,
      ...(chartUrl ? { chart_url: chartUrl } : {}),
    };
  }

  if (
    action === "confirm_occurrence" ||
    action === "update_occurrence" ||
    action === "unconfirm_occurrence" ||
    action === "skip_occurrence"
  ) {
    const resolved = await resolveRecurringSelection(params);
    if ("needs_disambiguation" in resolved) return resolved;
    if ("error" in resolved) {
      return buildRecurringSelectionClarification(resolved, params);
    }
    const recurringId = resolved.candidate.id;
    const seriesResult = await invokeRecurringFunction(
      params,
      action,
      "recurring-read",
      { operation: "getSeries", userId: params.userId, recurringId },
      "Unable to load the recurring transaction",
    );
    if (!seriesResult.success) return seriesResult;
    const series = seriesResult.data as Record<string, any>;
    if (action === "confirm_occurrence") {
      const scheduledOccurrenceDate = normalizeCalendarDate(
        params.args.scheduled_occurrence_date,
      );
      // Some model turns use the generic date field after the user says
      // "today". For a confirmation that is the paid date; the scheduled
      // occurrence must be selected from the pending schedule instead.
      const paidDate = normalizeCalendarDate(
        params.args.paid_date ?? params.args.date,
      );
      const amount = Number(params.args.amount);
      const validAmount = Number.isFinite(amount) && amount > 0 ? amount : null;
      const pendingResult = await loadPendingOccurrenceChoices(
        params,
        recurringId,
      );
      const pendingOccurrences =
        "items" in pendingResult &&
        Array.isArray((pendingResult as { items?: unknown }).items)
          ? (
              pendingResult as {
                items: Array<{
                  scheduled_occurrence_date: string;
                  amount: number;
                  currency: string;
                }>;
              }
            ).items
          : null;
      if (!pendingOccurrences) return pendingResult;
      const confirmationClarification =
        buildOccurrenceConfirmationClarification({
          pendingOccurrences,
          scheduledOccurrenceDate,
          paidDate,
          amount: validAmount,
        });
      if (
        confirmationClarification.needs_scheduled_occurrence_date ||
        confirmationClarification.needs_paid_date ||
        confirmationClarification.needs_amount
      ) {
        // Store the active recurring context so subsequent confirmations can find it
        // This handles the multi-turn flow where user says "confirm them" without specifying which recurring
        if (params.setActiveRecurring) {
          await params.setActiveRecurring({
            recurring_id: recurringId,
            description: series.raw_text || series.description,
            category: series.category,
            amount: series.amount_cents
              ? Number(series.amount_cents) / 100
              : undefined,
            currency: series.currency,
          });
        }
        return confirmationClarification;
      }
      const hasWalletHint =
        params.args.wallet_name !== undefined ||
        params.args.wallet_id !== undefined ||
        params.args.account_id !== undefined;
      const wallet = hasWalletHint
        ? await resolveWalletForTransactionToolCall(
            params.supabase,
            params.userId,
            series.household_id || null,
            params.args,
            params.logPrefix,
          )
        : { accountId: series.account_id || null, error: undefined };
      if (wallet.error) return forwardedError(wallet);
      const hasSplitHints = hasSplitRequest(params.args);
      const hasPayerHint =
        typeof params.args.payer_name === "string" &&
        params.args.payer_name.trim().length > 0;
      const splitConfig =
        series.household_id && (hasSplitHints || hasPayerHint)
          ? await resolveHouseholdSplitConfig(
              params.supabase,
              series.household_id,
              params.userId,
              validAmount!,
              params.args,
            )
          : {};
      if ("error" in splitConfig) return forwardedError(splitConfig);
      const paymentSplit = await resolvePaymentSplit(
        params,
        series,
        Math.round(validAmount! * 100),
        splitConfig,
      );
      if ("error" in paymentSplit) return { ...paymentSplit, action };
      const { payerUserId, customSplits } = paymentSplit;
      // The payment gets only the texts it is sent; the apps send the series'.
      const merchant = params.args.merchant || series.merchant;
      const description = params.args.description || series.raw_text;
      return await invokeRecurringFunction(
        params,
        action,
        "confirm-recurring-occurrence",
        {
          userId: params.userId,
          recurringId,
          scheduledOccurrenceDate,
          // One occurrence is confirmed once per message; the confirmation
          // function returns the stored transaction for a repeated key.
          ...(params.operationKeys
            ? {
              idempotencyKey: await params.operationKeys.actionKey(
                "confirm_occurrence",
                [recurringId, scheduledOccurrenceDate],
              ),
            }
            : {}),
          paidDate: paidDate!,
          amount: validAmount!,
          accountId: wallet.accountId || null,
          ...(merchant ? { merchant } : {}),
          ...(description ? { description } : {}),
          ...(params.args.update_future_amount !== undefined
            ? { updateFutureAmount: params.args.update_future_amount === true }
            : {}),
          ...(payerUserId ? { payerUserId } : {}),
          ...(customSplits ? { customSplits } : {}),
        },
        "Failed to confirm recurring occurrence",
        false,
      );
    }

    if (action === "update_occurrence") {
      const scheduledOccurrenceDate = normalizeCalendarDate(
        params.args.scheduled_occurrence_date,
      );
      if (!scheduledOccurrenceDate) {
        return refusal(
          "INVALID_ARGUMENT",
          "scheduled_occurrence_date must use YYYY-MM-DD.",
        );
      }
      const paidDate =
        params.args.paid_date === undefined
          ? undefined
          : normalizeCalendarDate(params.args.paid_date);
      if (params.args.paid_date !== undefined && !paidDate) {
        return refusal("INVALID_ARGUMENT", "paid_date must use YYYY-MM-DD.");
      }
      const amount =
        params.args.amount === undefined
          ? undefined
          : Number(params.args.amount);
      if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) {
        return refusal("INVALID_ARGUMENT", "amount must be greater than 0.");
      }
      const optionalFields = [
        params.args.paid_date,
        params.args.amount,
        params.args.account_id,
        params.args.wallet_id,
        params.args.wallet_name,
        params.args.merchant,
        params.args.description,
      ];
      if (optionalFields.every((value) => value === undefined)) {
        return refusal(
          "NO_CHANGES",
          "Provide at least one occurrence field to update.",
        );
      }
      const hasWalletHint =
        params.args.wallet_name !== undefined ||
        params.args.wallet_id !== undefined ||
        params.args.account_id !== undefined;
      const wallet = hasWalletHint
        ? await resolveWalletForTransactionToolCall(
            params.supabase,
            params.userId,
            series.household_id || null,
            params.args,
            params.logPrefix,
          )
        : null;
      if (wallet?.error) return forwardedError(wallet);
      return await invokeRecurringFunction(
        params,
        action,
        "update-recurring-occurrence",
        {
          userId: params.userId,
          recurringId,
          scheduledOccurrenceDate,
          ...(paidDate ? { paidDate } : {}),
          ...(amount !== undefined ? { amount } : {}),
          ...(wallet ? { accountId: wallet.accountId || null } : {}),
          ...(params.args.merchant !== undefined
            ? { merchant: params.args.merchant }
            : {}),
          ...(params.args.description !== undefined
            ? { description: params.args.description }
            : {}),
          ...(params.args.update_future_amount !== undefined
            ? { updateFutureAmount: params.args.update_future_amount === true }
            : {}),
        },
        "Failed to update recurring occurrence",
        false,
      );
    }

    const targetFunction =
      action === "unconfirm_occurrence"
        ? "unconfirm-recurring-occurrence"
        : "skip-recurring-occurrence";
    const scheduledOccurrenceDate = normalizeCalendarDate(
      params.args.scheduled_occurrence_date,
    );
    if (!scheduledOccurrenceDate) {
      return refusal(
        "INVALID_ARGUMENT",
        "scheduled_occurrence_date must use YYYY-MM-DD.",
      );
    }
    return await invokeRecurringFunction(
      params,
      action,
      targetFunction,
      { userId: params.userId, recurringId, scheduledOccurrenceDate },
      action === "unconfirm_occurrence"
        ? "Failed to unconfirm recurring occurrence"
        : "Failed to skip recurring occurrence",
      false,
    );
  }

  if (action === "delete" || action === "stop") {
    const resolved = await resolveRecurringSelection(params);
    if ("needs_disambiguation" in resolved) return resolved;
    if ("error" in resolved) {
      return buildRecurringSelectionClarification(resolved, params);
    }

    const expenseId = resolved.candidate.id;
    if (!expenseId) {
      return buildRecurringSelectionClarification(
        toolRefusal(
          "NOT_FOUND",
          "No matching recurring transaction ID was resolved.",
        ),
        params,
      );
    }
    if (action === "stop") {
      // The app's Stop schedule: same endpoint, database checks and result.
      return await invokeRecurringFunction(
        params,
        action,
        "recurring-lifecycle",
        { userId: params.userId, operation: "stop", recurringId: expenseId },
        "Failed to stop recurring transaction",
        false,
      );
    }
    const deleted = await invokeRecurringFunction(
      params,
      action,
      "delete-recurring-template",
      { userId: params.userId, recurringId: expenseId },
      "Failed to delete recurring transaction",
      false,
    );
    // The model offers to stop it instead; the user's reply then resolves to
    // this series without listing it again.
    if (deleted.code === "RECURRING_HAS_HISTORY" && params.setActiveRecurring) {
      const candidate = resolved.candidate;
      await params.setActiveRecurring({
        recurring_id: expenseId,
        ...(candidate.description
          ? { description: candidate.description }
          : {}),
        ...(candidate.category ? { category: candidate.category } : {}),
        ...(candidate.amountMajor ? { amount: candidate.amountMajor } : {}),
        ...(candidate.currency ? { currency: candidate.currency } : {}),
      });
    }
    return deleted;
  }

  if (action === "add") {
    const scope = resolveBotSpaceScope(params.args, params.spaceMap);
    const householdId = scope.householdId;
    const date = normalizeDateInput(
      params.args.anchor_date ?? params.args.date,
      formatDateInTimeZone(params.userTimezone),
    );
    const normalized = normalizeTransactionToolArgs(params.args, {
      date,
      currency: params.userCurrency,
      currencyIsFallback: params.userCurrencyIsFallback,
      currencyEvidenceText: params.userMessageContent,
    });
    if (!normalized.ok) return toolErrorOf(normalized);

    const transaction = normalized.transaction;
    const recurrenceRule = buildRecurrenceRule(
      params.args,
      transaction.date!,
    ) || {
      frequency: String(params.args.frequency || "monthly").toLowerCase(),
      interval: 1,
      anchor_date: transaction.date!,
      projection_enabled: true,
    };
    const splitConfig =
      householdId && scope.spaceMeta?.isPortfolio !== true
        ? await resolveHouseholdSplitConfig(
            params.supabase,
            householdId,
            params.userId,
            transaction.amount,
            params.args,
          )
        : {};
    if ("error" in splitConfig) return forwardedError(splitConfig);
    const wallet = await resolveWalletForTransactionToolCall(
      params.supabase,
      params.userId,
      householdId,
      params.args,
      params.logPrefix,
    );
    if (wallet.error) return forwardedError(wallet);
    const currency = resolveWalletTransactionCurrency({
      wallet,
      walletName:
        params.args.wallet_name ||
        params.args.wallet_id ||
        params.args.account_id,
      transactionCurrency: transaction.currency,
      fallbackCurrency: params.userCurrency,
      hasExplicitCurrency: hasExplicitTransactionCurrency(params.args),
    });
    if (currency.error || !currency.currency) return forwardedError(currency);

    const saveOutcome = await invokeTransactionSave(
      params.supabase,
      params.internalFunctionKey,
      params.userId,
      {
        amount: transaction.amount,
        category: transaction.category,
        currency: currency.currency,
        currencyIsFallback: !wallet.accountId && transaction.currencyIsFallback,
        date: transaction.date!,
        description: transaction.description,
        merchant: transaction.merchant,
        merchantSourceText: params.userMessageContent,
        type: transaction.type,
        householdId,
        isPortfolio: scope.spaceMeta?.isPortfolio ?? false,
        accountId: wallet.accountId ?? undefined,
        payerUserId: splitConfig.payerUserId,
        customSplits: splitConfig.customSplits,
        isRecurring: true,
        recurrence_rule: recurrenceRule,
        source: params.args.source,
        ownerType: params.args.owner_type,
        privacyScope: params.args.privacy_scope,
        idempotencyKey: await params.operationKeys?.saveKey({
          type: transaction.type,
          amount: transaction.amount,
          currency: currency.currency,
          date: transaction.date!,
          householdId,
          accountId: wallet.accountId,
          isRecurring: true,
        }),
      },
    );
    // Refused before anything was sent: the user or the model corrects it.
    const refused = (saveOutcome as { refusal?: TransactionSaveRefusal })
      .refusal;
    if (refused) return { ...refused, action };
    const { data, error } = saveOutcome;
    const success = !error && data?.success === true;
    if (success) {
      // Set the newly created recurring as active context for follow-up operations
      // (e.g., "remind me 4 days before" right after adding)
      const newRecurringId = data?.data?.id || data?.id;
      if (newRecurringId && params.setActiveRecurring) {
        await params.setActiveRecurring({
          recurring_id: String(newRecurringId),
          description: transaction.description,
          category: transaction.category,
          amount: transaction.amount,
          currency: currency.currency,
        });
      }
      return { success: true, action };
    }
    const stored = await savedNotAccessibleInvokeResult(error);
    if (stored) return { ...stored, action };

    const formatted =
      formatInvokeError(error ?? data?.error) ||
      "Failed to save recurring transaction";
    const backendFailureReported = await reportFailure(params, {
      targetFunction:
        transaction.type === "income" ? "save-income" : "save-expense",
      formatted,
      error: error ?? data?.error,
      context: {
        action,
        type: transaction.type,
        householdId,
      },
    });
    return {
      error: formatted,
      action,
      ...(backendFailureReported ? { _backend_failure_reported: true } : {}),
    };
  }

  const resolved = await resolveRecurringSelection(params);
  if ("needs_disambiguation" in resolved) return resolved;
  if ("error" in resolved) {
    return buildRecurringSelectionClarification(resolved, params);
  }
  const expenseId = resolved.candidate.id;
  if (!expenseId) {
    return buildRecurringSelectionClarification(
      toolRefusal(
        "NOT_FOUND",
        "No matching recurring transaction ID was resolved.",
      ),
      params,
    );
  }

  const existingResult = await invokeRecurringFunction(
    params,
    action,
    "recurring-read",
    {
      operation: "getSeries",
      userId: params.userId,
      recurringId: expenseId,
    },
    "That recurring transaction is no longer available.",
  );
  if (!existingResult.success) return existingResult;
  const existing = existingResult.data as Record<string, any>;

  const hasExplicitScope = hasExplicitBotSpaceScope(params.args);
  const scope = hasExplicitScope
    ? resolveBotSpaceScope(params.args, params.spaceMap)
    : {
        householdId: existing.household_id || null,
        spaceMeta: existing.household_id
          ? params.spaceMap.get(existing.household_id)
          : undefined,
      };
  const householdId = scope.householdId;
  const date = normalizeDateInput(
    params.args.anchor_date ?? params.args.date,
    formatDateInTimeZone(params.userTimezone),
  );
  const updates: Record<string, unknown> = {
    is_recurring: true,
    recurrence_rule: buildRecurrenceRuleForUpdate(
      params.args,
      existing.recurrence_rule,
      existing.date || date,
    ),
  };

  if (params.args.amount != null) {
    const amount = Number(params.args.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return refusal(
        "INVALID_ARGUMENT",
        "Invalid amount. Amount must be greater than 0.",
      );
    }
    updates.amount_cents = Math.round(amount * 100);
  }
  if (params.args.category != null) updates.category = params.args.category;
  if (params.args.currency != null) {
    const currency = String(params.args.currency).trim().toUpperCase();
    if (!VALID_CURRENCIES.includes(currency)) {
      return refusal(
        "INVALID_ARGUMENT",
        "currency must be a valid ISO currency code.",
      );
    }
    updates.currency = currency;
  }
  if (params.args.description != null) {
    updates.raw_text = params.args.description;
  }
  if (params.args.merchant !== undefined) {
    updates.merchant = params.args.merchant;
  }
  if (params.args.source != null) updates.source = params.args.source;
  if (params.args.date != null || params.args.anchor_date != null) {
    updates.date = date;
  }
  if (hasExplicitScope) updates.household_id = householdId;

  const hasExplicitWallet =
    params.args.wallet_name !== undefined ||
    params.args.wallet_id !== undefined ||
    params.args.account_id !== undefined;
  if (hasExplicitWallet) {
    const wallet = await resolveWalletForTransactionToolCall(
      params.supabase,
      params.userId,
      householdId,
      params.args,
      params.logPrefix,
    );
    if (wallet.error) return forwardedError(wallet);
    const currency = resolveWalletTransactionCurrency({
      wallet,
      walletName:
        params.args.wallet_name ||
        params.args.wallet_id ||
        params.args.account_id,
      transactionCurrency: updates.currency || existing.currency,
      fallbackCurrency: params.userCurrency,
      hasExplicitCurrency: hasExplicitTransactionCurrency(params.args),
    });
    if (currency.error || !currency.currency) return forwardedError(currency);
    updates.account_id = wallet.accountId || null;
    updates.currency = currency.currency;
  }

  const hasSplitHints = hasSplitRequest(params.args);
  const hasPayerHint =
    typeof params.args.payer_name === "string" &&
    params.args.payer_name.trim().length > 0;
  const amountMajor =
    params.args.amount != null
      ? Number(params.args.amount)
      : Number(existing.amount_cents || 0) / 100;
  const splitConfig =
    householdId &&
    scope.spaceMeta?.isPortfolio !== true &&
    (hasSplitHints || hasPayerHint)
      ? await resolveHouseholdSplitConfig(
          params.supabase,
          householdId,
          params.userId,
          amountMajor,
          params.args,
        )
      : {};
  if ("error" in splitConfig) return forwardedError(splitConfig);

  const requestBody: Record<string, unknown> = {
    userId: params.userId,
    expenseId,
    updates,
    clientTimezone: params.userTimezone,
  };
  if (splitConfig.payerUserId) {
    updates.payer_user_id = splitConfig.payerUserId;
    requestBody.payerUserId = splitConfig.payerUserId;
  }
  const customSplits = splitConfig.customSplits;
  if (
    householdId &&
    customSplits &&
    Array.isArray(customSplits.memberSplits) &&
    customSplits.memberSplits.length > 0
  ) {
    requestBody.householdId = householdId;
    if (
      existing.split_group_id && householdId === existing.household_id
    ) {
      requestBody.splitUpdate = customSplits;
      // Without it a new amount keeps the stored split.
      requestBody.reSplitRequested = true;
    } else {
      requestBody.customSplits = customSplits;
    }
  }

  const { data, error } = await params.supabase.functions.invoke(
    "update-expense",
    {
      body: requestBody,
      headers: buildInternalInvokeHeaders(params.internalFunctionKey),
    },
  );
  const success = !error && data?.success === true;
  if (success) return { success: true };

  const ruleCode = await recurringRuleRefusalCode(error, data);
  if (ruleCode) {
    return {
      ...toolRefusal(ruleCode, RECURRING_RULE_REFUSALS[ruleCode]),
      action,
    };
  }

  const formatted =
    formatInvokeError(error ?? data?.error) ||
    "Failed to update recurring transaction";
  const backendFailureReported = await reportFailure(params, {
    targetFunction: "update-expense",
    formatted,
    error: error ?? data?.error,
    context: { action, expenseId, updateKeys: Object.keys(updates) },
  });
  return {
    error: formatted,
    action,
    ...(backendFailureReported ? { _backend_failure_reported: true } : {}),
  };
}
