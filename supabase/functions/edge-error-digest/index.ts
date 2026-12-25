import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authenticateInternalSecret } from "../shared/auth.ts";
import { resolveResendApiBaseUrl } from "../shared/resend-api.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { runEdgeErrorDigest } from "./digest.ts";
import { readAlertPolicy } from "./policy.ts";
import { createSupabaseDigestStore } from "./store.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

// Scheduled every minute by the edge-error-digest cron job with the internal
// service secret (20261220090000). The digest's own failures are recorded as
// critical reports: they reach the next email that can be delivered, and the
// recording never sends email itself, so a failing digest cannot loop.

const FUNCTION_NAME = "edge-error-digest";
const RESEND_FROM = "no-reply@moneko.io";

Deno.serve(
  withEdgeErrorReporting(FUNCTION_NAME, async (req) => {
    if (req.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    const auth = await authenticateInternalSecret(req);
    if (!auth.success) {
      return json({ error: auth.error }, auth.statusCode ?? 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = supabaseSecretKey();
    if (!supabaseUrl || !serviceRoleKey) {
      console.error("[edge-error-digest] Missing Supabase config");
      return json({ error: "Server not configured" }, 500);
    }
    const body = await req.json().catch(() => ({}));
    const dryRun = body?.dryRun === true;
    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    const alertsTo = Deno.env.get("EDGE_ERROR_ALERT_TO");
    if (!dryRun && (!resendApiKey || !alertsTo)) {
      await reportEdgeFunctionError({
        functionName: FUNCTION_NAME,
        error: new Error(
          `${resendApiKey ? "EDGE_ERROR_ALERT_TO" : "RESEND_API_KEY"} is not configured`,
        ),
        severity: "critical",
        code: "DIGEST_NOT_CONFIGURED",
        phase: "configuration",
      });
      return json({ error: "Alert delivery is not configured" }, 500);
    }

    const db = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    });

    const result = await runEdgeErrorDigest({
      store: createSupabaseDigestStore(db),
      policy: readAlertPolicy(Deno.env.get("EDGE_ERROR_ALERT_POLICY")),
      now: new Date(),
      environment: Deno.env.get("ENV") || "production",
      dryRun,
      sendEmail: (email) =>
        sendWithResend(resendApiKey ?? "", alertsTo ?? "", email),
      reportFailure: ({ error, code, phase }) =>
        reportEdgeFunctionError({
          functionName: FUNCTION_NAME,
          error,
          severity: "critical",
          code,
          phase,
          retryable: true,
        }),
    });
    console.log("[edge-error-digest] run", {
      windows: result.windows,
      incidents: result.incidents,
      notified: result.notified,
      sent: result.sent,
      deferred: result.deferred ?? false,
    });
    // A failed delivery is already recorded as critical; answer 200 so the
    // generic wrapper does not record it twice.
    return json({ ok: !result.error, ...result }, 200);
  }),
);

async function sendWithResend(
  apiKey: string,
  to: string,
  email: { subject: string; html: string; text: string },
): Promise<{ ok: boolean; error?: string }> {
  const response = await fetch(
    `${resolveResendApiBaseUrl((name) => Deno.env.get(name))}/emails`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        subject: email.subject,
        html: email.html,
        text: email.text,
      }),
      signal: AbortSignal.timeout(20000),
    },
  );
  if (response.ok) return { ok: true };
  const detail = (await response.text().catch(() => "")).slice(0, 300);
  return { ok: false, error: `resend_${response.status}:${detail}` };
}

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
