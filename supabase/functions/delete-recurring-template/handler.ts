import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import {
  markEdgeErrorReported,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { reportRecurringFailure } from "../shared/recurring-failure-reporting.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const FUNCTION_NAME = "delete-recurring-template";

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
      { success: false, code: "METHOD_NOT_ALLOWED", error: "Use POST." },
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

  try {
    // Malformed JSON is a bad request, not a server failure to retry.
    const body = await req.json().catch(() => null);
    const recurringId =
      typeof body?.recurringId === "string" && uuid.test(body.recurringId)
        ? body.recurringId
        : null;
    if (!recurringId) {
      return json(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Invalid recurring template",
        },
        400,
      );
    }

    const supabase = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const auth = await authenticateUserOrInternalSecret(req, supabase);
    const actorUserId = auth.isInternalService ? body.userId : auth.userId;
    if (
      !auth.success ||
      typeof actorUserId !== "string" ||
      !uuid.test(actorUserId)
    ) {
      return json(
        {
          success: false,
          code: "UNAUTHORIZED",
          error: auth.error ?? "Authentication required",
        },
        auth.statusCode ?? 401,
      );
    }

    const { data, error } = await supabase.rpc("delete_recurring_series_v1", {
      p_actor_user_id: actorUserId,
      p_recurring_id: recurringId,
    });
    if (error) throw error;

    const result = data as Record<string, unknown> | null;
    if (result?.success !== true) {
      const code = result?.code === "NOT_FOUND" ? "NOT_FOUND" : "UNAUTHORIZED";
      // A refusal (e.g. RECURRING_HAS_HISTORY) is counted; an already
      // deleted series is an ordinary replay.
      if (code !== "NOT_FOUND") {
        const refusal = String(result?.code ?? code);
        await reportRecurringFailure({
          functionName: FUNCTION_NAME,
          phase: "delete_series",
          error: refusal,
          status: 403,
          code: refusal,
          userId: actorUserId,
        });
      }
      return json(
        result ?? {
          success: false,
          code,
          error: "Unable to delete recurring template",
        },
        code === "NOT_FOUND" ? 404 : 403,
      );
    }

    return json(result);
  } catch (error) {
    await reportRecurringFailure({
      functionName: FUNCTION_NAME,
      phase: "delete_series",
      error,
      status: 500,
      code: "DELETE_RECURRING_FAILED",
    });
    return markEdgeErrorReported(json(
      {
        success: false,
        code: "DELETE_RECURRING_FAILED",
        error: error instanceof Error
          ? error.message
          : "Unable to delete recurring template",
      },
      500,
    ));
  }
});

// The reporter runs inside CORS so it sees the handler's own responses,
// including the ones already marked as reported.
export const handler = withCors((req) => handleRequest(req, undefined));
