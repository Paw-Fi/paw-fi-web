import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import {
  isRecurringOccurrenceRequestBody,
  recurringOccurrenceDatabaseFailure,
  recurringOccurrenceRecordFailure,
} from "../shared/recurring-occurrence-errors.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { sanitizeCategoryName } from "../shared/category-colors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { recurringFailureResponse } from "../shared/recurring-failure-reporting.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const FUNCTION_NAME = "save-recurring-occurrence-override";

interface RequestBody {
  userId?: string;
  recurringId?: string;
  scheduledOccurrenceDate?: string;
  paidDate?: string;
  amount?: number;
  category?: string;
  currency?: string;
  accountId?: string | null;
  merchant?: string;
  description?: string;
  source?: string;
  customSplits?: unknown;
  payerUserId?: string;
  updateFutureAmount?: boolean;
  clientMutationId?: string;
  idempotencyKey?: string;
}

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUuid = (value?: string) =>
  value != null && uuid.test(value.trim()) ? value.trim() : null;
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const handleRequest = withEdgeErrorReporting(FUNCTION_NAME, async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return response(
      { success: false, code: "METHOD_NOT_ALLOWED", error: "Use POST." },
      405,
    );
  }
  const url = Deno.env.get("SUPABASE_URL");
  const key = supabaseSecretKey();
  if (!url || !key) {
    return response(
      {
        success: false,
        code: "SERVER_ERROR",
        error: "Server configuration error",
      },
      500,
    );
  }
  try {
    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch {
      return response({
        success: false,
        code: "VALIDATION_ERROR",
        error: "Invalid JSON request",
      }, 400);
    }
    if (!isRecurringOccurrenceRequestBody(parsed)) {
      return response({
        success: false,
        code: "VALIDATION_ERROR",
        error: "Invalid request",
      }, 400);
    }
    const body = parsed as RequestBody;
    const recurringId = validUuid(body.recurringId);
    const accountId = body.accountId == null ? null : validUuid(body.accountId);
    const payerUserId = body.payerUserId == null
      ? null
      : validUuid(body.payerUserId);
    const scheduledDate = normalizeCalendarDateString(
      body.scheduledOccurrenceDate ?? "",
    );
    const paidDate = normalizeCalendarDateString(body.paidDate ?? "");
    const amountCents = Math.round((body.amount ?? 0) * 100);
    const idempotencyKey = body.idempotencyKey?.trim() ||
      body.clientMutationId?.trim() || null;
    // Stored like every other path stores a category. No category means the
    // occurrence keeps the series category; it is never classified here.
    const hasCategory = Boolean(body.category?.trim());
    const category = hasCategory ? sanitizeCategoryName(body.category) : null;
    if (
      !recurringId ||
      !scheduledDate ||
      !paidDate ||
      (body.accountId != null && !accountId) ||
      (body.payerUserId != null && !payerUserId) ||
      !Number.isSafeInteger(amountCents) ||
      amountCents <= 0 ||
      !idempotencyKey ||
      (hasCategory && !category)
    ) {
      return response(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid occurrence override request",
        },
        400,
      );
    }
    const supabase = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const auth = await authenticateUserOrInternalSecret(req, supabase);
    const actorUserId = auth.isInternalService
      ? validUuid(body.userId)
      : (auth.userId ?? null);
    if (!auth.success || !actorUserId) {
      return response(
        {
          success: false,
          code: "UNAUTHORIZED",
          error: auth.error ?? "Authentication required",
        },
        auth.statusCode ?? 401,
      );
    }
    const { data, error } = await supabase.rpc(
      "save_recurring_occurrence_override_v1",
      {
        p_actor_user_id: actorUserId,
        p_recurring_id: recurringId,
        p_scheduled_occurrence_date: scheduledDate,
        p_paid_date: paidDate,
        p_amount_cents: amountCents,
        p_account_id: accountId,
        p_merchant: body.merchant ?? null,
        p_description: body.description ?? null,
        p_source: body.source?.trim() || null,
        p_custom_splits: body.customSplits ?? null,
        p_payer_user_id: payerUserId,
        p_update_future_amount: body.updateFutureAmount === true,
        p_idempotency_key: idempotencyKey,
        p_category: category,
        p_currency: body.currency?.trim().toUpperCase() || null,
      },
    );
    if (error) {
      return await recurringFailureResponse(
        recurringOccurrenceRecordFailure(error),
        response,
        {
          functionName: FUNCTION_NAME,
          phase: "save_occurrence_override",
          error,
          userId: actorUserId,
        },
      );
    }
    return response({ success: true, data });
  } catch (error) {
    return await recurringFailureResponse(
      recurringOccurrenceDatabaseFailure({}),
      response,
      { functionName: FUNCTION_NAME, phase: "unexpected_exception", error },
    );
  }
});

// The reporter runs inside CORS so it sees the handler's own responses,
// including the ones already marked as reported.
Deno.serve(withCors((req) => handleRequest(req, undefined)));
