/// <reference lib="deno.ns" />

// Supabase Edge Function: expense-daily-nudges
// Queues the pushes for people whose entries are missing: a reminder to log, a
// bank that needs a new sign-in, an email import that is about to expire.
// pg_cron calls it every 15 minutes. The database decides who gets one, and
// checks again right before it is sent (migration 20261229080100).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "../shared/cors.ts";
import {
  markEdgeErrorReported,
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { isServiceRoleRequest } from "../shared/notification-delivery.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

// Each on its own: a failure of one does not hold up the others.
const REMINDERS = [
  {
    name: "logExpense",
    rpc: "enqueue_log_expense_reminders_v1",
    code: "LOG_REMINDERS_NOT_QUEUED",
  },
  {
    name: "bankSignIn",
    rpc: "enqueue_bank_sign_in_reminders_v1",
    code: "BANK_REMINDERS_NOT_QUEUED",
  },
  {
    name: "emailImportReview",
    rpc: "enqueue_email_import_review_reminders_v1",
    code: "IMPORT_REVIEW_REMINDERS_NOT_QUEUED",
  },
];

function answer(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(
  withEdgeErrorReporting("expense-daily-nudges", async (req: Request) => {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    if (req.method !== "POST")
      return answer(405, { error: "Method not allowed" });

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serverKey = supabaseSecretKey();
    if (!supabaseUrl || !serverKey) {
      return answer(500, { error: "Server not configured" });
    }
    if (
      !isServiceRoleRequest(
        req,
        serverKey,
        Deno.env.get("SUPABASE_SECRET_KEYS"),
      )
    ) {
      return answer(401, { error: "Unauthorized" });
    }

    const supabase = createClient(supabaseUrl, serverKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: { headers: { "X-Client-Info": "moneko-expense-daily-nudges" } },
    });

    const queued: Record<string, number | null> = {};
    for (const { name, rpc, code } of REMINDERS) {
      const { data, error } = await supabase.rpc(rpc);
      queued[name] = error ? null : data;
      if (!error) continue;
      console.error("[expense-daily-nudges] not queued", name, error);
      // Everybody is due for an hour, so the next run in 15 minutes catches up.
      await reportEdgeFunctionError({
        functionName: "expense-daily-nudges",
        error,
        code,
        phase: "queue_reminders",
        retryable: true,
        recovery: "retrying",
        persistence: "not_persisted",
      });
    }

    if (Object.values(queued).includes(null)) {
      return markEdgeErrorReported(answer(500, { ok: false, queued }));
    }
    return answer(200, { ok: true, queued });
  }),
);
