import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

import { getCorsHeaders } from "../shared/cors.ts";
import {
  type EdgeErrorSeverity,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { sendEmail } from "../shared/email-service.ts";
import { sanitizeUrl } from "../shared/email-security.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface FollowupQueueRow {
  id: string;
  user_id: string;
  subscription_id: string | null;
  event_type: "subscription_welcome" | "subscription_cancellation_followup";
  recipient_email: string;
  recipient_name: string | null;
  plan_label: string | null;
  subject: string;
  body_text: string;
  send_after: string;
  status: "pending" | "processing" | "retrying" | "sent" | "failed";
  dedupe_key: string;
  attempt_count: number;
  max_attempts: number;
  last_attempt_at: string | null;
  sent_at: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const SUPABASE_SERVICE_ROLE_KEY =
  (supabaseSecretKey() ?? "").trim();
const SERVICE_ROLE_KEY = (Deno.env.get("SERVICE_ROLE_KEY") ?? "").trim();
const SECRET_SUPABASE_SERVICE_ROLE_API_KEY =
  (Deno.env.get("SECRET_SUPABASE_SERVICE_ROLE_API_KEY") ?? "").trim();
const ALLOW_SERVICE_TOKEN_FALLBACK =
  (Deno.env.get("ALLOW_SERVICE_TOKEN_FALLBACK") ?? "").trim().toLowerCase() === "true";

const QUEUE_TABLE = "subscription_followup_email_queue";
const FOUNDER_FROM = "Yifan from Moneko <yifan.lim@moneko.io>";
const FOUNDER_REPLY_TO = "yifan.lim@moneko.io";
const MAX_BATCH_SIZE = 50;
const RETRY_DELAY_MINUTES = 15;
// Longer than a run can last: an email claimed before that was cut off.
const CLAIM_TIMEOUT_MINUTES = 30;

function reportProcessSubscriptionFollowupEmailsError(
  phase: string,
  error: unknown,
  context?: Record<string, unknown>,
  options: { severity?: EdgeErrorSeverity; code?: string } = {},
): void {
  reportEdgeFunctionErrorInBackground({
    functionName: "process-subscription-followup-emails",
    error,
    phase,
    ...options,
    context,
  });
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false,
  },
});

serve(withEdgeErrorReporting("process-subscription-followup-emails", async (req: Request) => {
  const corsHeaders = getCorsHeaders(req.headers.get("origin") ?? undefined);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST" && req.method !== "GET") {
    return jsonResponse(
      { success: false, error: "Method not allowed. Use GET or POST." },
      405,
      corsHeaders,
    );
  }

  if (!SUPABASE_URL || !hasConfiguredServiceRoleKey()) {
    reportProcessSubscriptionFollowupEmailsError(
      "config_validation",
      new Error(
        "Missing SUPABASE_URL and/or service role key (SUPABASE_SERVICE_ROLE_KEY or SERVICE_ROLE_KEY)",
      ),
    );
    return jsonResponse(
      {
        success: false,
        error:
          "Missing SUPABASE_URL and/or service role key (SUPABASE_SERVICE_ROLE_KEY or SERVICE_ROLE_KEY)",
      },
      500,
      corsHeaders,
    );
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const bearerToken = extractBearerToken(authHeader);
  const apikeyHeader = (req.headers.get("apikey") ?? "").trim();
  const internalKeyHeader = (req.headers.get("X-Moneko-Internal-Key") ?? "").trim();
  const acceptedKeys = getAcceptedServiceRoleKeys();
  const presentedTokens = getPresentedServiceTokens({
    bearerToken,
    apikeyHeader,
  });
  const authResult = resolveServiceAuthorization({
    internalKeyHeader,
    presentedTokens,
  });

  if (!authResult.authorized) {
    reportProcessSubscriptionFollowupEmailsError(
      "authorization",
      new Error("Unauthorized"),
      {
        authPath: authResult.path,
        hasInternalKeyHeader: internalKeyHeader.length > 0,
        internalKeyLength: internalKeyHeader.length,
        internalKeyKind: detectTokenKind(internalKeyHeader || null),
        hasBearerToken: Boolean(bearerToken),
        bearerTokenLength: bearerToken?.length ?? 0,
        bearerTokenKind: detectTokenKind(bearerToken),
        hasApikeyHeader: apikeyHeader.length > 0,
        apikeyLength: apikeyHeader.length,
        apikeyKind: detectTokenKind(apikeyHeader || null),
        presentedTokenCount: presentedTokens.length,
        presentedTokenKinds: presentedTokens.map((token) => detectTokenKind(token)),
        acceptedKeyCount: acceptedKeys.length,
        acceptedKeyLengths: acceptedKeys.map((key) => key.length),
        acceptedKeyKinds: acceptedKeys.map((key) => detectTokenKind(key)),
        hasSupabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY.length > 0,
        hasServiceRoleKey: SERVICE_ROLE_KEY.length > 0,
        hasSecretSupabaseServiceRoleApiKey: SECRET_SUPABASE_SERVICE_ROLE_API_KEY.length > 0,
        allowServiceTokenFallback: ALLOW_SERVICE_TOKEN_FALLBACK,
      },
      { severity: "warning", code: "SCHEDULER_UNAUTHORIZED" },
    );

    console.error("[process-subscription-followup-emails] unauthorized request", {
        authPath: authResult.path,
        hasInternalKeyHeader: internalKeyHeader.length > 0,
        internalKeyLength: internalKeyHeader.length,
        internalKeyKind: detectTokenKind(internalKeyHeader || null),
        hasBearerToken: Boolean(bearerToken),
        bearerTokenLength: bearerToken?.length ?? 0,
        bearerTokenKind: detectTokenKind(bearerToken),
        hasApikeyHeader: apikeyHeader.length > 0,
        apikeyLength: apikeyHeader.length,
        apikeyKind: detectTokenKind(apikeyHeader || null),
        presentedTokenCount: presentedTokens.length,
      presentedTokenKinds: presentedTokens.map((token) => detectTokenKind(token)),
        acceptedKeyCount: acceptedKeys.length,
        acceptedKeyLengths: acceptedKeys.map((key) => key.length),
        acceptedKeyKinds: acceptedKeys.map((key) => detectTokenKind(key)),
        hasSupabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY.length > 0,
        hasServiceRoleKey: SERVICE_ROLE_KEY.length > 0,
      hasSecretSupabaseServiceRoleApiKey: SECRET_SUPABASE_SERVICE_ROLE_API_KEY.length > 0,
        allowServiceTokenFallback: ALLOW_SERVICE_TOKEN_FALLBACK,
        projectRefHeader: req.headers.get("x-forwarded-host") ?? null,
    });
    return jsonResponse(
      { success: false, error: "Unauthorized" },
      401,
      corsHeaders,
    );
  }

  try {
    const result = await processDueEmails();

    return jsonResponse(
      {
        success: true,
        ...result,
      },
      200,
      corsHeaders,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    reportProcessSubscriptionFollowupEmailsError("process_due_emails", error, {
      message,
    });

    console.error("[process-subscription-followup-emails] fatal error", {
      error: message,
    });

    return jsonResponse(
      {
        success: false,
        error: message,
      },
      500,
      corsHeaders,
    );
  }
}));

async function processDueEmails(): Promise<{
  fetched: number;
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  skipped: number;
}> {
  const nowIso = new Date().toISOString();

  // A run that was cut off left its email "processing": hand it back.
  const { error: cutOffError } = await supabase
    .from(QUEUE_TABLE)
    .update({ status: "retrying", updated_at: nowIso })
    .eq("status", "processing")
    .lt(
      "last_attempt_at",
      new Date(Date.now() - CLAIM_TIMEOUT_MINUTES * 60 * 1000).toISOString(),
    );

  if (cutOffError) {
    throw new Error(`Failed to hand back queue rows: ${cutOffError.message}`);
  }

  const { data: dueRows, error: dueRowsError } = await supabase
    .from(QUEUE_TABLE)
    .select("*")
    .in("status", ["pending", "retrying"])
    .lte("send_after", nowIso)
    .order("send_after", { ascending: true })
    .limit(MAX_BATCH_SIZE);

  if (dueRowsError) {
    throw new Error(`Failed to fetch due queue rows: ${dueRowsError.message}`);
  }

  const queueRows = (dueRows ?? []) as FollowupQueueRow[];

  let claimed = 0;
  let sent = 0;
  let retried = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of queueRows) {
    const claimedRow = await claimQueueRow(row, nowIso);
    if (!claimedRow) {
      skipped += 1;
      continue;
    }

    claimed += 1;

    const emailResult = claimedRow.attempt_count > claimedRow.max_attempts
      ? { success: false, error: "The last attempt was cut off" }
      : await sendEmail({
        to: claimedRow.recipient_email,
        subject: claimedRow.subject,
        text: claimedRow.body_text,
        html: textToSimpleHtml(claimedRow.body_text),
        from: FOUNDER_FROM,
        replyTo: FOUNDER_REPLY_TO,
        // A run may be cut off after sending: the provider then drops the copy.
        idempotencyKey: `subscription-followup/${claimedRow.id}`,
        // The queue retries; this job reports an email it gives up on.
        failureReport: "caller",
      });

    if (emailResult.success) {
      await markQueueRowSent(claimedRow.id);
      sent += 1;
      continue;
    }

    const nextStatus =
      claimedRow.attempt_count >= claimedRow.max_attempts ? "failed" : "retrying";

    await markQueueRowAttemptFailed({
      rowId: claimedRow.id,
      status: nextStatus,
      errorMessage: emailResult.error ?? "Unknown email sending error",
    });

    if (nextStatus === "failed") {
      reportProcessSubscriptionFollowupEmailsError(
        "send_followup_email",
        new Error("Follow-up email failed after the last attempt"),
        { queueRowId: claimedRow.id, attempts: claimedRow.attempt_count },
        { severity: "warning", code: "FOLLOWUP_EMAIL_FAILED" },
      );
      failed += 1;
    } else {
      retried += 1;
    }
  }

  return {
    fetched: queueRows.length,
    claimed,
    sent,
    retried,
    failed,
    skipped,
  };
}

async function claimQueueRow(
  row: FollowupQueueRow,
  nowIso: string,
): Promise<FollowupQueueRow | null> {
  const { data, error } = await supabase
    .from(QUEUE_TABLE)
    .update({
      status: "processing",
      attempt_count: row.attempt_count + 1,
      last_attempt_at: nowIso,
      updated_at: nowIso,
      error_message: null,
    })
    .eq("id", row.id)
    .in("status", ["pending", "retrying"])
    .lte("send_after", nowIso)
    .select("*")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to claim queue row ${row.id}: ${error.message}`);
  }

  return (data as FollowupQueueRow | null) ?? null;
}

async function markQueueRowSent(rowId: string): Promise<void> {
  const nowIso = new Date().toISOString();

  const { error } = await supabase
    .from(QUEUE_TABLE)
    .update({
      status: "sent",
      sent_at: nowIso,
      updated_at: nowIso,
      error_message: null,
    })
    .eq("id", rowId);

  if (error) {
    throw new Error(`Failed to mark queue row ${rowId} as sent: ${error.message}`);
  }
}

async function markQueueRowAttemptFailed(params: {
  rowId: string;
  status: "retrying" | "failed";
  errorMessage: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const retryAtIso = new Date(
    Date.now() + RETRY_DELAY_MINUTES * 60 * 1000,
  ).toISOString();

  const updatePayload: Record<string, unknown> = {
    status: params.status,
    error_message: params.errorMessage,
    updated_at: nowIso,
  };

  if (params.status === "retrying") {
    updatePayload.send_after = retryAtIso;
  }

  const { error } = await supabase
    .from(QUEUE_TABLE)
    .update(updatePayload)
    .eq("id", params.rowId);

  if (error) {
    throw new Error(
      `Failed to mark queue row ${params.rowId} as ${params.status}: ${error.message}`,
    );
  }
}

function textToSimpleHtml(text: string): string {
  const escapedText = escapeHtml(text).split("\n").join("<br />");
  return `<div>${escapedText.replace(
    /(https:\/\/moneko\.io(?:\/[^\s<]*)?|moneko:\/\/(?:home|insights|expenses\/log|pockets|recurring))/g,
    (url) => `<a href="${sanitizeUrl(url)}" style="color:#7458FF;">${url}</a>`,
  )}</div>`;
}

function escapeHtml(value: string): string {
  return value
    .split("&").join("&amp;")
    .split("<").join("&lt;")
    .split(">").join("&gt;")
    .split('"').join("&quot;")
    .split("'").join("&#39;");
}

function extractBearerToken(authHeader: string): string | null {
  if (!authHeader.startsWith("Bearer ")) {
    return null;
  }

  const token = authHeader.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function getAcceptedServiceRoleKeys(): string[] {
  return [
    SUPABASE_SERVICE_ROLE_KEY,
    SERVICE_ROLE_KEY,
    SECRET_SUPABASE_SERVICE_ROLE_API_KEY,
  ].filter((key) => key.length > 0);
}

function hasConfiguredServiceRoleKey(): boolean {
  return getAcceptedServiceRoleKeys().length > 0;
}

function isAuthorizedServiceToken(token: string): boolean {
  const normalized = token.trim();
  if (!normalized) return false;
  return getAcceptedServiceRoleKeys().some((key) => constantTimeCompare(key, normalized));
}

function isAuthorizedServiceRequest(tokens: string[]): boolean {
  if (tokens.length === 0) {
    return false;
  }

  return tokens.some((token) => isAuthorizedServiceToken(token));
}

function resolveServiceAuthorization(params: {
  internalKeyHeader: string;
  presentedTokens: string[];
}): {
  authorized: boolean;
  path: "internal_header" | "service_token_fallback" | "none";
} {
  if (params.internalKeyHeader && isAuthorizedServiceToken(params.internalKeyHeader)) {
    return {
      authorized: true,
      path: "internal_header",
    };
  }

  if (ALLOW_SERVICE_TOKEN_FALLBACK && isAuthorizedServiceRequest(params.presentedTokens)) {
    return {
      authorized: true,
      path: "service_token_fallback",
    };
  }

  return {
    authorized: false,
    path: "none",
  };
}

function getPresentedServiceTokens(params: {
  bearerToken: string | null;
  apikeyHeader: string;
}): string[] {
  const tokens: string[] = [];

  if (params.bearerToken && params.bearerToken.length > 0) {
    tokens.push(params.bearerToken.trim());
  }

  if (params.apikeyHeader.length > 0) {
    tokens.push(params.apikeyHeader);
  }

  return [...new Set(tokens)];
}

function detectTokenKind(token: string | null): "jwt" | "sb_secret" | "other" | "missing" {
  if (!token) {
    return "missing";
  }

  if (token.startsWith("eyJ")) {
    return "jwt";
  }

  if (token.startsWith("sb_secret_") || token.startsWith("sb_sec")) {
    return "sb_secret";
  }

  return "other";
}

function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json",
    },
  });
}
