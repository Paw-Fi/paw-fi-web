import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";

interface RequestBody {
  userId?: string;
  recurringId?: string;
  beforeScheduledDate?: string;
  limit?: number;
  reminderHistoryVersion?: number;
}
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUuid = (value?: string) =>
  value && uuid.test(value.trim()) ? value.trim() : null;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(
  withCors(async (req) => {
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
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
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
    try {
      const body: RequestBody = await req.json();
      const recurringId = validUuid(body.recurringId);
      const beforeDate =
        body.beforeScheduledDate === undefined
          ? null
          : normalizeCalendarDateString(body.beforeScheduledDate);
      const limit = body.limit === undefined ? 50 : Math.trunc(body.limit);
      if (
        !recurringId ||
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
      const { data, error } = await supabase.rpc(
        "list_recurring_occurrences_v2",
        {
          p_actor_user_id: actorUserId,
          p_recurring_id: recurringId,
          p_before_scheduled_date: beforeDate,
          p_limit: limit,
        },
      );
      if (error) {
        const code =
          String(error.message).match(/OCCURRENCE_[A-Z_]+/)?.[0] ??
          "OCCURRENCE_FAILED";
        return json(
          { success: false, code, error: error.message },
          code === "OCCURRENCE_UNAUTHORIZED" ? 403 : 400,
        );
      }
      if (body.reminderHistoryVersion !== 1 && Array.isArray(data?.items)) {
        const items = data.items.map((row: Record<string, unknown>) => {
          if (
            row.status !== "completed_no_transaction" &&
            row.is_reminder !== true
          )
            return row;
          const {
            completion_notes: _notes,
            completion_date: _date,
            ...legacy
          } = row;
          return {
            ...legacy,
            status: "skipped",
            amount_cents: null,
            actual_transaction_id: null,
          };
        });
        return json({ success: true, data: { ...data, items } });
      }
      return json({ success: true, data });
    } catch (error) {
      return json(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: error instanceof Error ? error.message : "Invalid request",
        },
        400,
      );
    }
  }),
);
