import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { recurringOccurrenceDatabaseFailure } from "../shared/recurring-occurrence-errors.ts";
import { recurringLifecycleRequest } from "../shared/recurring-lifecycle-request.ts";
import { VALID_CURRENCIES } from "../shared/currency-validator.ts";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: corsHeaders });

Deno.serve(
  withCors(async (req) => {
    if (req.method === "OPTIONS")
      return new Response("ok", { headers: corsHeaders });
    if (req.method !== "POST")
      return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);
    if (Deno.env.get("RECURRING_LIFECYCLE_WRITES") !== "true") {
      return json({ success: false, code: "RECURRING_WRITES_DISABLED" }, 503);
    }
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key)
      return json({ success: false, code: "SERVER_ERROR" }, 503);
    const db = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const auth = await authenticateUserOrInternalSecret(req, db);
    if (!auth.success || auth.isInternalService || !auth.userId) {
      return json({ success: false, code: "UNAUTHORIZED" }, 401);
    }
    const input = await req.json().catch(() => null);
    const operation = recurringLifecycleRequest(input, auth.userId);
    if (!operation)
      return json({ success: false, code: "VALIDATION_ERROR" }, 400);
    if (
      operation.name === "convert_recurring_reminder_v1" &&
      (Deno.env.get("RECURRING_REMINDER_CONVERSION") !== "true" ||
        Deno.env.get("RECURRING_REMINDER_WRITES") !== "true")
    ) {
      return json({ success: false, code: "RECURRING_WRITES_DISABLED" }, 503);
    }
    if (
      operation.name === "convert_recurring_reminder_v1" &&
      operation.args.p_financial_terms &&
      !VALID_CURRENCIES.includes(operation.args.p_financial_terms.currency)
    ) {
      return json(
        {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Unsupported native currency",
        },
        400,
      );
    }
    if (
      (operation.name === "complete_recurring_reminder_v1" ||
        operation.name === "revise_recurring_reminder_completion_v1") &&
      Deno.env.get("RECURRING_REMINDER_WRITES") !== "true"
    ) {
      return json({ success: false, code: "RECURRING_WRITES_DISABLED" }, 503);
    }
    const { data, error } = await db.rpc("dispatch_recurring_lifecycle_v1", {
      p_operation: operation.name,
      p_args: operation.args,
    });
    if (error) {
      const failure = recurringOccurrenceDatabaseFailure(error);
      return json(failure.body, failure.status);
    }
    return json({ success: true, data });
  }),
);
