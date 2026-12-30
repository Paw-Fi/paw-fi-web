import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { legacyReminderOccurrence } from "../shared/recurring-lifecycle-context.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { reportRecurringFailure } from "../shared/recurring-failure-reporting.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const FUNCTION_NAME = "list-recurring-occurrences";

interface RequestBody {
  userId?: string;
  recurringId?: string;
  // Several series in one request, read with one database call. Each is read
  // exactly as a single request would; the reply holds one result per series.
  recurringIds?: string[];
  beforeScheduledDate?: string;
  limit?: number;
  reminderHistoryVersion?: number;
}
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUuid = (value?: string) =>
  value && uuid.test(value.trim()) ? value.trim() : null;
const maxBatchSize = 50;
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
    const batch = body.recurringIds === undefined
      ? null
      : Array.isArray(body.recurringIds)
      ? [...new Set(body.recurringIds.map((id) => validUuid(id)))]
      : [null];
    const recurringId = batch ? batch[0] : validUuid(body.recurringId);
    const beforeDate =
      body.beforeScheduledDate === undefined
        ? null
        : normalizeCalendarDateString(body.beforeScheduledDate);
    const limit = body.limit === undefined ? 50 : Math.trunc(body.limit);
    if (
      !recurringId ||
      (batch !== null &&
        (batch.length > maxBatchSize || batch.includes(null) ||
          body.recurringId !== undefined ||
          body.beforeScheduledDate !== undefined)) ||
      (body.beforeScheduledDate !== undefined && !beforeDate) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      return json(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid occurrence list request",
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
    let readFailureReported = false;
    // deno-lint-ignore no-explicit-any
    const seriesReply = async ({ data, error }: { data?: any; error?: any }) => {
      if (error) {
        const code =
          String(error.message).match(/OCCURRENCE_[A-Z_]+/)?.[0] ??
          "OCCURRENCE_FAILED";
        // Not a domain refusal: the read itself failed. Reported once per
        // request, however many series of a batch it failed.
        if (code === "OCCURRENCE_FAILED" && !readFailureReported) {
          readFailureReported = true;
          await reportRecurringFailure({
            functionName: FUNCTION_NAME,
            phase: "list_occurrences",
            error,
            status: 400,
            code,
            refusal: false,
            userId: actorUserId,
          });
        }
        return {
          status: code === "OCCURRENCE_UNAUTHORIZED" ? 403 : 400,
          body: { success: false, code, error: error.message },
        };
      }
      // Released clients predate reminders: show reminder slots as resolved,
      // nonfinancial rows so they never offer a financial confirmation.
      if (body.reminderHistoryVersion !== 1 && Array.isArray(data?.items)) {
        const items = data.items.map((row: Record<string, unknown>) => {
          return row.status !== "completed_no_transaction" && row.is_reminder !== true
            ? row
            : legacyReminderOccurrence(row);
        });
        return { status: 200, body: { success: true, data: { ...data, items } } };
      }
      return { status: 200, body: { success: true, data } };
    };

    if (batch !== null) {
      const ids = batch as string[];
      const { data, error } = await supabase.rpc(
        "list_recurring_occurrences_batch_v1",
        {
          p_actor_user_id: actorUserId,
          p_recurring_ids: ids,
          p_limit: limit,
        },
      );
      const results = await Promise.all(
        ids.map((_, index) => seriesReply(error ? { error } : data[index])),
      );
      return json({
        success: true,
        data: {
          series: Object.fromEntries(
            ids.map((id, index) => [id, results[index].body]),
          ),
        },
      });
    }
    const single = await seriesReply(
      await supabase.rpc("list_recurring_occurrences_v2", {
        p_actor_user_id: actorUserId,
        p_recurring_id: recurringId,
        p_before_scheduled_date: beforeDate,
        p_limit: limit,
      }),
    );
    return json(single.body, single.status);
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
