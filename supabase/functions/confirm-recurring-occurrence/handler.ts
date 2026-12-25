import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { completeRecurringOccurrenceSplitMembers } from "../shared/recurring-occurrence-splits.ts";
import {
  isRecurringOccurrenceRequestBody,
  recurringOccurrenceDatabaseFailure,
  recurringOccurrenceRecordFailure,
} from "../shared/recurring-occurrence-errors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { recurringFailureResponse } from "../shared/recurring-failure-reporting.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const FUNCTION_NAME = "confirm-recurring-occurrence";

interface RequestBody {
  userId?: string;
  recurringId?: string;
  scheduledOccurrenceDate?: string;
  paidDate?: string;
  amount?: number;
  // Terms the client displayed for a slot that predates a conversion.
  expectedTerms?: unknown;
  accountId?: string | null;
  merchant?: string;
  description?: string;
  customSplits?: unknown;
  payerUserId?: string;
  updateFutureAmount?: boolean;
  clientRecordId?: string;
  clientMutationId?: string;
  idempotencyKey?: string;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
const validUuid = (value?: string) =>
  value != null && UUID.test(value.trim()) ? value.trim() : null;

const handleRequest = withEdgeErrorReporting(FUNCTION_NAME, async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return response(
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
    let body: RequestBody;
    try {
      const parsed = await req.json();
      if (!isRecurringOccurrenceRequestBody(parsed)) {
        return response({
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid request",
        }, 400);
      }
      body = parsed;
    } catch {
      return response({
        success: false,
        code: "VALIDATION_ERROR",
        error: "Invalid JSON request",
      }, 400);
    }
    const recurringId = validUuid(body.recurringId);
    const accountId = body.accountId == null ? null : validUuid(body.accountId);
    const clientRecordId = body.clientRecordId == null
      ? null
      : validUuid(body.clientRecordId);
    const scheduledDate = normalizeCalendarDateString(
      body.scheduledOccurrenceDate ?? "",
    );
    const paidDate = normalizeCalendarDateString(body.paidDate ?? "");
    if (
      !recurringId ||
      (body.accountId != null && !accountId) ||
      !scheduledDate ||
      !paidDate ||
      !Number.isFinite(body.amount) ||
      (body.amount ?? 0) <= 0 ||
      (body.clientRecordId != null && !clientRecordId) ||
      (body.expectedTerms !== undefined && !validExpectedTerms(body.expectedTerms))
    ) {
      return response(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid occurrence confirmation request",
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
    const amountCents = Math.round((body.amount ?? 0) * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return response(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid amount",
        },
        400,
      );
    }
    let customSplits: unknown = body.customSplits ?? null;
    if (customSplits != null) {
      const { data: recurring, error: recurringError } = await supabase
        .from("expenses")
        .select("household_id")
        .eq("id", recurringId)
        .maybeSingle();
      if (recurringError) {
        return await recurringFailureResponse(
          recurringOccurrenceDatabaseFailure(recurringError),
          response,
          {
            functionName: FUNCTION_NAME,
            phase: "read_series_scope",
            error: recurringError,
            userId: actorUserId,
          },
        );
      }
      const householdId = recurring?.household_id;
      if (typeof householdId === "string" && householdId.length > 0) {
        const { data: members, error: membersError } = await supabase
          .from("household_members")
          .select("user_id")
          .eq("household_id", householdId)
          .order("joined_at", { ascending: true });
        if (membersError) {
          return await recurringFailureResponse(
            recurringOccurrenceDatabaseFailure(membersError),
            response,
            {
              functionName: FUNCTION_NAME,
              phase: "read_space_members",
              error: membersError,
              userId: actorUserId,
            },
          );
        }
        try {
          customSplits = completeRecurringOccurrenceSplitMembers(
            customSplits,
            (members ?? []).map((member) => String(member.user_id)),
            amountCents,
          );
        } catch (error) {
          return response({
            success: false,
            code: "VALIDATION_ERROR",
            error: error instanceof Error ? error.message : "Invalid split",
          }, 400);
        }
      }
    }
    const { data, error } = await supabase.rpc(
      "confirm_recurring_occurrence_v1",
      {
        p_actor_user_id: actorUserId,
        p_recurring_id: recurringId,
        p_scheduled_occurrence_date: scheduledDate,
        p_paid_date: paidDate,
        p_amount_cents: amountCents,
        p_account_id: accountId,
        p_merchant: body.merchant ?? null,
        p_description: body.description ?? null,
        p_custom_splits: customSplits,
        p_payer_user_id: validUuid(body.payerUserId),
        p_update_future_amount: body.updateFutureAmount === true,
        p_client_record_id: clientRecordId,
        p_idempotency_key: body.idempotencyKey?.trim() ||
          body.clientMutationId?.trim() || null,
        ...(body.expectedTerms === undefined
          ? {}
          : { p_expected_terms: body.expectedTerms }),
      },
    );
    if (error) {
      return await recurringFailureResponse(
        recurringOccurrenceRecordFailure(error),
        response,
        {
          functionName: FUNCTION_NAME,
          phase: "confirm_occurrence",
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
export const handler = withCors((req) => handleRequest(req, undefined));

function validExpectedTerms(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const terms = value as Record<string, unknown>;
  return Number.isSafeInteger(terms.amount_cents) &&
    Number(terms.amount_cents) > 0 &&
    typeof terms.currency === "string" &&
    terms.currency.length === 3 &&
    (terms.account_id == null ||
      (typeof terms.account_id === "string" &&
        validUuid(terms.account_id) !== null));
}
