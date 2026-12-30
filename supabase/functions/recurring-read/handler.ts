import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import {
  legacyReminderOccurrence,
  readRecurringLifecycleContext,
  withRecurringLifecycleContext,
} from "../shared/recurring-lifecycle-context.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import {
  recurringFailureResponse,
  reportRecurringFailure,
} from "../shared/recurring-failure-reporting.ts";
import { listRecurringSuggestions } from "../shared/recurring-suggestions.ts";
import { startRead } from "../shared/round-trips.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const FUNCTION_NAME = "recurring-read";

type Operation =
  | "badge"
  | "listSeries"
  | "getSeries"
  | "getOccurrence"
  | "getReplacementBudget"
  | "listSuggestions";

interface RequestBody {
  operation?: Operation;
  userId?: string;
  householdId?: string;
  currencies?: string[];
  recurringId?: string;
  occurrenceId?: string;
  afterNextOccurrenceDate?: string;
  afterId?: string;
  limit?: number;
  // Also return series whose historical terms (before a conversion) used a
  // selected currency, for aggregate projections.
  includeHistoricalCurrencies?: boolean;
  // Clients that understand recurring reminders send 1.
  reminderHistoryVersion?: number;
}

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const currency = /^[A-Z]{3}$/;
const operations = new Set<Operation>([
  "badge",
  "listSeries",
  "getSeries",
  "getOccurrence",
  "getReplacementBudget",
  "listSuggestions",
]);
const validUuid = (value?: string) =>
  value && uuid.test(value.trim()) ? value.trim() : null;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const handleRequest = withEdgeErrorReporting(FUNCTION_NAME, async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(
      {
        success: false,
        code: "METHOD_NOT_ALLOWED",
        error: "Use POST.",
      },
      405,
    );
  }

  const url = Deno.env.get("SUPABASE_URL");
  const key = supabaseSecretKey();
  if (!url || !key) {
    return json(
      {
        success: false,
        code: "SERVER_ERROR",
        error: "Server configuration error",
      },
      500,
    );
  }

  let validated = false;
  try {
    const body: RequestBody = await req.json();
    const operation = body.operation;
    const householdId =
      body.householdId === undefined ? null : validUuid(body.householdId);
    const recurringId = validUuid(body.recurringId);
    const occurrenceId = validUuid(body.occurrenceId);
    const afterDate =
      body.afterNextOccurrenceDate === undefined
        ? null
        : normalizeCalendarDateString(body.afterNextOccurrenceDate);
    const afterId = validUuid(body.afterId);
    const limit = body.limit === undefined ? 50 : Math.trunc(body.limit);
    const currencies =
      body.currencies === undefined
        ? null
        : Array.from(
            new Set(body.currencies.map((value) => value.toUpperCase())),
          );

    const invalidCursor =
      (body.afterNextOccurrenceDate === undefined) !==
        (body.afterId === undefined) ||
      (body.afterNextOccurrenceDate !== undefined && (!afterDate || !afterId));
    const invalidCurrencies =
      currencies !== null &&
      (currencies.length === 0 ||
        currencies.some((value) => !currency.test(value)));
    if (
      !operation ||
      !operations.has(operation) ||
      (body.householdId !== undefined && !householdId) ||
      invalidCurrencies ||
      invalidCursor ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      ((operation === "getSeries" || operation === "getReplacementBudget") &&
        !recurringId) ||
      (operation === "getOccurrence" && !occurrenceId)
    ) {
      return json(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid recurring read request",
        },
        400,
      );
    }

    validated = true;
    const supabase = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const auth = await authenticateUserOrInternalSecret(req, supabase);
    const actorUserId = auth.isInternalService
      ? validUuid(body.userId)
      : (auth.userId ?? null);
    if (!auth.success || !actorUserId) {
      return json(
        {
          success: false,
          code: "UNAUTHORIZED",
          error: auth.error ?? "Authentication required",
        },
        auth.statusCode ?? 401,
      );
    }

    // Released clients cannot complete reminders, so reminders are never
    // actionable for them and completed ones read as resolved.
    const legacyClient = body.reminderHistoryVersion !== 1;
    let rpcName: string;
    let rpcArguments: Record<string, unknown>;
    switch (operation) {
      case "badge":
        rpcName = "has_actionable_recurring_occurrences_v1";
        rpcArguments = {
          p_actor_user_id: actorUserId,
          p_household_id: householdId,
          p_currencies: currencies,
          p_include_reminders: !legacyClient,
        };
        break;
      case "listSeries":
        rpcName = "list_recurring_series_summary_v2";
        rpcArguments = {
          p_actor_user_id: actorUserId,
          p_household_id: householdId,
          p_currencies: body.includeHistoricalCurrencies === true
            ? null
            : currencies,
          p_after_next_occurrence_date: afterDate,
          p_after_id: afterId,
          p_limit: limit,
        };
        break;
      case "getSeries":
        rpcName = "get_recurring_series_detail_v2";
        rpcArguments = {
          p_actor_user_id: actorUserId,
          p_recurring_id: recurringId,
        };
        break;
      case "getOccurrence":
        rpcName = "get_recurring_occurrence_detail_v1";
        rpcArguments = {
          p_actor_user_id: actorUserId,
          p_occurrence_id: occurrenceId,
        };
        break;
      case "getReplacementBudget":
        rpcName = "get_recurring_replacement_budget_v1";
        rpcArguments = {
          p_actor_user_id: actorUserId,
          p_recurring_id: recurringId,
        };
        break;
      case "listSuggestions":
        rpcName = "list_recurring_suggestion_evidence_v1";
        rpcArguments = {
          p_actor_user_id: actorUserId,
          p_household_id: householdId,
        };
        break;
    }

    // The id of the one series is known before its row is read.
    const contextRead = operation === "getSeries"
      ? startRead(() =>
        readRecurringLifecycleContext(supabase, actorUserId, [recurringId!])
      )
      : undefined;
    const { data, error } = await supabase.rpc(rpcName, rpcArguments);
    if (error) {
      const code =
        String(error.message).match(/OCCURRENCE_[A-Z_]+/)?.[0] ??
        "OCCURRENCE_FAILED";
      // Not a domain refusal: the read itself failed.
      if (code === "OCCURRENCE_FAILED") {
        await reportRecurringFailure({
          functionName: FUNCTION_NAME,
          phase: operation,
          error,
          status: 400,
          code,
          refusal: false,
          userId: actorUserId,
        });
      }
      return json(
        { success: false, code, error: error.message },
        code === "OCCURRENCE_UNAUTHORIZED"
          ? 403
          : code === "OCCURRENCE_NOT_FOUND"
            ? 404
            : 400,
      );
    }

    if (operation === "listSuggestions") {
      const suggestions = listRecurringSuggestions(data);
      if (suggestions.length === 0) {
        return json({ success: true, data: { items: [] } });
      }
      // The logo and category icon of each one's latest payment.
      const { data: identities, error: identityError } = await supabase.rpc(
        "enrich_merchant_identity_items",
        {
          p_items: suggestions.map(({ transaction_ids, category }) => ({
            id: transaction_ids[transaction_ids.length - 1],
            category,
          })),
        },
      );
      if (identityError) {
        // A card without its logo is still a card.
        await reportRecurringFailure({
          functionName: FUNCTION_NAME,
          phase: "read_suggestion_merchants",
          error: identityError,
          status: 200,
          code: "SERVER_ERROR",
          refusal: false,
          userId: actorUserId,
        });
      }
      return json({
        success: true,
        data: {
          items: suggestions.map((suggestion, index) => ({
            ...identities?.[index],
            ...suggestion,
          })),
        },
      });
    }

    if (operation === "getSeries" || operation === "listSeries") {
      let contextError: unknown = null;
      const enriched = await withRecurringLifecycleContext(
        supabase,
        actorUserId,
        operation === "getSeries" ? [data] : (data?.items ?? []),
        (failure) => {
          contextError = failure;
        },
        data?.id === recurringId ? contextRead : undefined,
      );
      if (!enriched) {
        return await recurringFailureResponse(
          { status: 503, body: { success: false, code: "SERVER_ERROR" } },
          json,
          {
            functionName: FUNCTION_NAME,
            phase: "read_lifecycle_context",
            error: contextError,
            userId: actorUserId,
          },
        );
      }
      const filtered = operation === "listSeries" &&
          body.includeHistoricalCurrencies === true && currencies
        ? enriched.filter((row) =>
          seriesUsesCurrency(row, new Set(currencies.map((c) => c.toUpperCase())))
        )
        : enriched;
      const items = legacyClient
        ? filtered.map((row) =>
          (row.recurrence_rule as Record<string, unknown> | null)?.is_reminder === true
            ? { ...row, actionable_count: 0, latest_actionable_occurrence_date: null }
            : row
        )
        : filtered;
      return json({
        success: true,
        data: operation === "getSeries" ? items[0] : { ...data, items },
      });
    }

    if (
      operation === "getOccurrence" && legacyClient &&
      data?.occurrence?.status === "completed_no_transaction"
    ) {
      return json({
        success: true,
        data: { ...data, occurrence: legacyReminderOccurrence(data.occurrence) },
      });
    }
    return json({ success: true, data });
  } catch (error) {
    if (validated) {
      // Past validation an exception is a defect, not a bad request.
      await reportRecurringFailure({
        functionName: FUNCTION_NAME,
        phase: "unexpected_exception",
        error,
        status: 400,
        code: "VALIDATION_ERROR",
        refusal: false,
      });
    }
    return json(
      {
        success: false,
        code: "VALIDATION_ERROR",
        error: error instanceof Error ? error.message : "Invalid request",
      },
      400,
    );
  }
});

// The reporter runs inside CORS so it sees the handler's own responses,
// including the ones already marked as reported.
export const handler = withCors((req) => handleRequest(req, undefined));

function seriesUsesCurrency(
  row: Record<string, unknown>,
  currencies: Set<string>,
): boolean {
  if (currencies.has(String(row.currency ?? "").toUpperCase())) return true;
  const terms = (row.recurrence_rule as Record<string, unknown> | null)
    ?.effective_terms;
  return Array.isArray(terms) &&
    terms.some((term) =>
      currencies.has(String((term as Record<string, unknown>)?.currency ?? "").toUpperCase())
    );
}
