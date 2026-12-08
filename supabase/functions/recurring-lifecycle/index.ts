import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { recurringOccurrenceDatabaseFailure } from "../shared/recurring-occurrence-errors.ts";
import { recurringLifecycleRequest } from "../shared/recurring-lifecycle-request.ts";
import { VALID_CURRENCIES } from "../shared/currency-validator.ts";
import { sanitizeCategoryName } from "../shared/category-colors.ts";
import {
  fetchUserCustomCategories,
  mergeAllowedCategories,
} from "../shared/user-categories.ts";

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
    if (
      operation.name === "convert_recurring_reminder_v1" &&
      operation.args.p_financial_terms
    ) {
      const { data: series, error } = await db.rpc(
        "get_recurring_series_detail_v2",
        {
          p_actor_user_id: auth.userId,
          p_recurring_id: operation.args.p_series,
        },
      );
      if (error) {
        const failure = recurringOccurrenceDatabaseFailure(error);
        return json(failure.body, failure.status);
      }
      if (!series || typeof series.user_id !== "string") {
        return json({ success: false, code: "OCCURRENCE_NOT_FOUND" }, 400);
      }
      // Templates are owned by the schedule owner, including in a Shared Space.
      // A member's unrelated personal categories must not leak into their template.
      let customCategories;
      try {
        customCategories = await fetchUserCustomCategories({
          supabase: db,
          userId: series.user_id,
        });
      } catch {
        return json({ success: false, code: "SERVER_ERROR" }, 503);
      }
      const catalog = mergeAllowedCategories({ customCategories });
      const selected = sanitizeCategoryName(
        operation.args.p_financial_terms.category,
      );
      const allowed =
        series.type === "income"
          ? catalog.allowedIncomeSet
          : catalog.allowedExpenseSet;
      if (!selected || !allowed.has(selected)) {
        return json(
          {
            success: false,
            code: "VALIDATION_ERROR",
            error: "Category is not available for this schedule",
          },
          400,
        );
      }
      const { data, error: writeError } = await db.rpc(
        "dispatch_recurring_lifecycle_v1",
        {
          p_operation: operation.name,
          p_args: {
            ...operation.args,
            p_financial_terms: {
              ...operation.args.p_financial_terms,
              category: selected,
            },
          },
        },
      );
      if (writeError) {
        const failure = recurringOccurrenceDatabaseFailure(writeError);
        return json(failure.body, failure.status);
      }
      return json({ success: true, data });
    }
    const { data, error } =
      operation.name === "replace_recurring_schedule_v1"
        ? await db.rpc(operation.name, operation.args)
        : operation.name === "set_recurring_count_v1"
          ? await db.rpc("set_recurring_count_with_receipt_v1", operation.args)
          : await db.rpc("dispatch_recurring_lifecycle_v1", {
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
