import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { encodeBase64 } from "https://deno.land/std@0.224.0/encoding/base64.ts";
import { Webhook } from "https://esm.sh/svix@1.24.0?target=deno";

import { corsHeaders } from "../shared/cors.ts";
import {
  buildInternalInvokeHeaders,
  resolveInternalFunctionKey,
} from "../shared/auth.ts";
import { sendEmail, type EmailOptions } from "../shared/email-service.ts";
import { resolveResendApiBaseUrl } from "../shared/resend-api.ts";
import { emailImportMessage } from "../shared/email-import-message.ts";
import { loadRecipientEmailLanguage } from "../shared/email-language.ts";
import { pluralize } from "../shared/email-utils.ts";
import { buildImportSemanticKey } from "../shared/import-dedupe.ts";
import {
  filterSupportedImportAttachments,
  normalizeEmailAddress,
  resolveInboundEmailText,
  shouldProcessInboundRecipients,
} from "../shared/email-import.ts";
import {
  checkInboundSender,
  senderAddress,
} from "../shared/email-sender-alignment.ts";
import { resolveVerifiedSenderAccountIds } from "../shared/email-sender-verification.ts";
import {
  createEmailImportAccountResolver,
  EmailImportAccountLookupError,
} from "../shared/email-import-account.ts";
import {
  analyzedMerchantSaveFields,
  blockAnalyzedMerchantIdentity,
} from "../shared/merchant-auto-resolution-policy.ts";
import { readAiProcessingChoice } from "../shared/ai-processing-choice.ts";
import { type AnalyzeRequestBody } from "../shared/analyze-core.ts";
import {
  preserveAnalyzedMerchantIdentity,
  runEnrichedTransactionAnalysis,
} from "../shared/analyzed-merchant-enrichment.ts";
import { sourceQuotes } from "../shared/source-number-provenance.ts";
import { type ImportGroundingDecision } from "../shared/email-import-grounding-decision.ts";
import {
  classifyEmailImportWithAi,
  emailImportSafeRejectionCodes,
  EmailImportTooManyTransactionsError,
  shouldEscalateEmailImportAiFailure,
} from "../shared/email-import-ai-decision.ts";
import {
  createEmailImportReviewToken,
  EMAIL_IMPORT_REVIEW_MAX_ITEMS,
  hashEmailImportReviewToken,
  heldEmailImportReviewCandidate,
  isEmailImportDestinationAvailable,
  loadSavedEmailImportRows,
  recordHeldEmailImportReviewItems,
} from "../shared/email-import-review.ts";
import { getLocalDate, localDateTimeToUtcIso } from "../shared/timezone.ts";
import {
  fetchUserCategoryPreferences,
  fetchUserCategoryRemaps,
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  mergeAllowedCategories,
} from "../shared/user-categories.ts";
import {
  applyOwnedInboundEventUpdate,
  buildEmailImportDebugTraceId,
  type InboundEventLeaseOwner,
} from "../shared/email-import-event-state.ts";
import { saveTransactionsBatchInternal } from "../save-transactions-batch/index.ts";
import {
  markEdgeErrorReported,
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { createFollowupEmailBuilder } from "./email-templates/import-followup-email.ts";
import { buildImportReviewRequiredEmail } from "./email-templates/import-review-required-email.ts";
import {
  createImportUnavailableEmailBuilder,
  importUnavailableReasons,
} from "./email-templates/import-unavailable-email.ts";
import {
  hasPlusEntitlement,
  loadLatestSubscriptionForUser,
} from "../shared/plus-entitlement.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const APP_URL = Deno.env.get("APP_URL") || "https://moneko.io";
const DEFAULT_IMPORT_INBOX_EMAIL = "files@inbound.moneko.io";
const SUPPORT_EMAIL = "hello@moneko.io";
const EMAIL_FROM = "Moneko <no-reply@moneko.io>";
const APP_TRANSACTIONS_URL = "moneko://home";
const MAX_SUPPORTED_ATTACHMENTS = 5;
const MAX_SUPPORTED_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") || "";
const FIREBASE_SERVICE_ACCOUNT_JSON =
  Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON") || "";
const FIREBASE_PROJECT_ID = Deno.env.get("FIREBASE_PROJECT_ID") || "";
const APNS_BUNDLE_ID = Deno.env.get("IOS_BUNDLE_ID") || "com.moneko.mobile";
const NETWORK_TIMEOUT_MS = Number.parseInt(
  Deno.env.get("EMAIL_IMPORT_NETWORK_TIMEOUT_MS") || "50000",
  10,
);
const PROCESSING_LEASE_MS = Number.parseInt(
  Deno.env.get("EMAIL_IMPORT_PROCESSING_LEASE_MS") || "360000",
  10,
);
const MAX_PROCESSING_ATTEMPTS = Number.parseInt(
  Deno.env.get("EMAIL_IMPORT_MAX_PROCESSING_ATTEMPTS") || "8",
  10,
);
const ACTIVE_LEASE_TAKEOVER_ATTEMPTS = Number.parseInt(
  Deno.env.get("EMAIL_IMPORT_ACTIVE_LEASE_TAKEOVER_ATTEMPTS") || "3",
  10,
);
const REQUEST_SOFT_DEADLINE_MS = Number.parseInt(
  Deno.env.get("EMAIL_IMPORT_REQUEST_SOFT_DEADLINE_MS") || "300000",
  10,
);

// This handler's retry/review-release paths use exceptions. The shared sender
// returns delivery failures as values, so bridge that contract at this boundary.
async function sendInboundEmail(options: EmailOptions) {
  const result = await sendEmail(options);
  if (!result.success) {
    throw new Error(result.error || "EMAIL_DELIVERY_FAILED");
  }
  return result;
}

interface ResendReceivedEvent {
  type: string;
  created_at?: string;
  data?: {
    email_id?: string;
    created_at?: string;
    from?: string;
    subject?: string;
    to?: string[];
    attachments?: Array<Record<string, unknown>>;
  };
}

interface ResolvedOwner {
  userId: string;
  fullName: string | null;
  defaultEmail: string;
  enabled: boolean;
  preferredCurrency: string;
  preferredTimezone: string | null;
  householdId: string | null;
  isPortfolio: boolean;
  accountId: string | null;
}

interface AttachmentProcessingResult {
  filename: string;
  success: boolean;
  itemCount: number;
  error?: string;
  items?: Array<Record<string, unknown>>;
}

class RetryableInboundError extends Error {}

// Failures whose cause was already reported, here or by the email service;
// the delivery's failure handler does not report them again.
const reportedInboundErrors = new WeakSet<object>();
function markInboundErrorReported(error: unknown): void {
  if (error && typeof error === "object") reportedInboundErrors.add(error);
}

type InboundEventStatus =
  | "received"
  | "processing"
  | "awaiting_review"
  | "ignored"
  | "processed"
  | "failed";

interface ExistingInboundEvent {
  id: string;
  status: InboundEventStatus;
  user_id: string | null;
  error_text: string | null;
  processed_at: string | null;
  created_at: string | null;
  processing_attempt_count: number;
  lock_expires_at: string | null;
  last_svix_id: string | null;
  last_svix_timestamp: string | null;
}

type ClaimInboundEventResult =
  | {
      kind: "claimed";
      owner: InboundEventLeaseOwner;
      recovered: boolean;
    }
  | {
      kind: "duplicate";
      rowId: string | null;
      status: InboundEventStatus | null;
      processedAt: string | null;
      inProgress: boolean;
      reason: string;
    };

function chunkDiagnosticText(value: string): string[] {
  return value.match(/[\s\S]{1,450}/g) ?? [];
}

function validPositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.trunc(value);
}

function addMillisecondsIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function isFinalInboundStatus(status: InboundEventStatus | null): boolean {
  return (
    status === "processed" ||
    status === "awaiting_review" ||
    status === "ignored" ||
    status === "failed"
  );
}

function normalizeConfiguredEmailList(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => normalizeEmailAddress(item))
    .filter((item): item is string => item != null);
}

function resolveImportInboxEmails(): string[] {
  const configuredList = normalizeConfiguredEmailList(
    Deno.env.get("EMAIL_IMPORT_INBOX_EMAILS"),
  );
  if (configuredList.length > 0) return configuredList;

  const single = normalizeEmailAddress(
    Deno.env.get("EMAIL_IMPORT_INBOX_EMAIL"),
  );
  if (single) return [single];

  return [DEFAULT_IMPORT_INBOX_EMAIL];
}

const IMPORT_INBOX_EMAILS = resolveImportInboxEmails();
const PRIMARY_IMPORT_INBOX_EMAIL =
  IMPORT_INBOX_EMAILS[0] || DEFAULT_IMPORT_INBOX_EMAIL;
const buildFollowupEmail = createFollowupEmailBuilder({
  appTransactionsUrl: APP_TRANSACTIONS_URL,
  importInboxEmail: PRIMARY_IMPORT_INBOX_EMAIL,
  supportEmail: SUPPORT_EMAIL,
});
const buildUnavailableEmail = createImportUnavailableEmailBuilder({
  importInboxEmail: PRIMARY_IMPORT_INBOX_EMAIL,
  supportEmail: SUPPORT_EMAIL,
});

function shouldProcessInboundToConfiguredInboxes(
  recipients?: string[] | null,
): boolean {
  return IMPORT_INBOX_EMAILS.some((inbox) =>
    shouldProcessInboundRecipients(recipients ?? undefined, inbox),
  );
}

function ensureSoftDeadline(startedAtMs: number, stage: string): void {
  const deadlineMs = validPositiveInt(REQUEST_SOFT_DEADLINE_MS, 130000);
  if (Date.now() - startedAtMs > deadlineMs) {
    throw new Error(`SOFT_DEADLINE_EXCEEDED:${stage}`);
  }
}

function matchesRetryableFailurePattern(message: string): boolean {
  return /(SOFT_DEADLINE_EXCEEDED|EMAIL_IMPORT_AI_DECISION_MALFORMED_RESULT|timeout|timed out|abort|429|500|502|503|504|overloaded|temporarily unavailable|resource_exhausted|ATTACHMENT_FETCH_FAILED)/i.test(
    message,
  );
}

function isRetryableAnalyzeFailure(result: {
  status?: number;
  code?: string;
  error?: string;
}): boolean {
  if (typeof result.status === "number" && result.status >= 500) {
    return true;
  }

  if (result.code === "AI_TEMPORARILY_UNAVAILABLE") {
    return true;
  }

  return matchesRetryableFailurePattern(String(result.error || ""));
}

function isRetryableAttachmentError(error: unknown): boolean {
  if (error instanceof RetryableInboundError) return true;
  if (error instanceof EmailImportAccountLookupError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return matchesRetryableFailurePattern(message);
}

function summarizeAttachmentFailures(
  attachmentResults: AttachmentProcessingResult[],
): string {
  const uniqueErrors = Array.from(
    new Set(
      attachmentResults
        .filter((item) => item.success === false)
        .map((item) => String(item.error || "").trim())
        .filter((value) => value.length > 0),
    ),
  );

  if (uniqueErrors.length === 0) {
    return "NO_TRANSACTIONS_FOUND";
  }

  return uniqueErrors.join(" | ").slice(0, 500);
}

function summarizeMerchantEnrichment(items: unknown): Array<{
  index: number;
  merchantDetected: boolean;
  merchantId: string | null;
  merchantDomain: string | null;
  structuredMerchantDetected: boolean;
  resolutionSource: string | null;
  candidateCount: number;
}> {
  if (!Array.isArray(items)) return [];
  return items.map((item: any, index: number) => ({
    index,
    merchantDetected:
      typeof item?.merchant === "string" && item.merchant.trim().length > 0,
    merchantId: typeof item?.merchant_id === "string" ? item.merchant_id : null,
    merchantDomain:
      typeof item?.merchant_domain === "string" ? item.merchant_domain : null,
    structuredMerchantDetected:
      typeof item?.merchant_structured_name === "string" &&
      item.merchant_structured_name.trim().length > 0,
    resolutionSource:
      typeof item?.merchant_resolution_source === "string"
        ? item.merchant_resolution_source
        : null,
    candidateCount: Array.isArray(item?.merchant_candidates)
      ? item.merchant_candidates.length
      : 0,
  }));
}

function scheduleBackgroundTask(
  promise: Promise<unknown>,
  label: string,
): void {
  const observed = promise.catch((error) => {
    console.error("[resend-inbound-webhook] background task failed", {
      label,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  const edgeRuntime = (
    globalThis as unknown as {
      EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void };
    }
  ).EdgeRuntime;

  if (typeof edgeRuntime?.waitUntil === "function") {
    edgeRuntime.waitUntil(observed);
    return;
  }

  void observed;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const safeTimeoutMs = validPositiveInt(timeoutMs, 25000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), safeTimeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status = 400, code?: string) {
  return jsonResponse({ success: false, error: message, code }, status);
}

function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    trimmed,
  )
    ? trimmed
    : null;
}

function buildSyntheticRequest(): Request {
  const internalKey = resolveInternalFunctionKey();
  if (!internalKey) {
    throw new Error("Internal function key is not configured");
  }

  return new Request("https://moneko.internal/save-transactions-batch", {
    method: "POST",
    headers: buildInternalInvokeHeaders(internalKey),
  });
}

async function claimInboundEvent(params: {
  supabase: any;
  emailId: string;
  senderEmail: string;
  normalizedSenderEmail: string;
  svixId: string | null;
  svixTimestamp: string | null;
  deliveryUserId: string | null;
}): Promise<ClaimInboundEventResult> {
  const {
    supabase,
    emailId,
    senderEmail,
    normalizedSenderEmail,
    svixId,
    svixTimestamp,
    deliveryUserId,
  } = params;
  const lockExpiresAt = addMillisecondsIso(
    validPositiveInt(PROCESSING_LEASE_MS, 180000),
  );

  const { data, error } = await supabase
    .from("email_import_events")
    .insert({
      provider_email_id: emailId,
      delivery_user_id: deliveryUserId,
      user_id: deliveryUserId,
      sender_email: senderEmail,
      normalized_sender_email: normalizedSenderEmail,
      status: "processing",
      lock_expires_at: lockExpiresAt,
      processing_attempt_count: 1,
      last_svix_id: svixId,
      last_svix_timestamp: svixTimestamp,
    })
    .select("id, processing_attempt_count")
    .single();

  if (!error && data?.id) {
    return {
      kind: "claimed",
      owner: {
        rowId: data.id as string,
        attemptCount:
          typeof data.processing_attempt_count === "number"
            ? data.processing_attempt_count
            : 1,
      },
      recovered: false,
    };
  }

  if (error?.code !== "23505") {
    throw new Error(error?.message || "Failed to claim inbound event");
  }

  const existing = await getInboundEventByEmailId({
    supabase,
    emailId,
    deliveryUserId,
  });
  if (!existing) {
    return {
      kind: "duplicate",
      rowId: null,
      status: null,
      processedAt: null,
      inProgress: false,
      reason: "MISSING_EXISTING_EVENT",
    };
  }

  if (isFinalInboundStatus(existing.status)) {
    return {
      kind: "duplicate",
      rowId: existing.id,
      status: existing.status,
      processedAt: existing.processed_at,
      inProgress: false,
      reason: "FINALIZED",
    };
  }

  const currentAttempts = validPositiveInt(
    existing.processing_attempt_count,
    0,
  );

  if (existing.status === "processing" && existing.lock_expires_at) {
    const lockExpiresAtMs = Date.parse(existing.lock_expires_at);
    const activeTakeoverThreshold = validPositiveInt(
      ACTIVE_LEASE_TAKEOVER_ATTEMPTS,
      3,
    );
    if (
      Number.isFinite(lockExpiresAtMs) &&
      lockExpiresAtMs > Date.now() &&
      currentAttempts < activeTakeoverThreshold
    ) {
      return {
        kind: "duplicate",
        rowId: existing.id,
        status: existing.status,
        processedAt: existing.processed_at,
        inProgress: true,
        reason: "IN_PROGRESS",
      };
    }
  }

  if (currentAttempts >= validPositiveInt(MAX_PROCESSING_ATTEMPTS, 8)) {
    await finalizeInboundEventById({
      supabase,
      rowId: existing.id,
      userId: deliveryUserId,
      status: "failed",
      errorText: "MAX_PROCESSING_ATTEMPTS_EXCEEDED",
    });
    return {
      kind: "duplicate",
      rowId: existing.id,
      status: "failed",
      processedAt: new Date().toISOString(),
      inProgress: false,
      reason: "MAX_ATTEMPTS_EXCEEDED",
    };
  }

  if (existing.status === "processing" && existing.lock_expires_at) {
    const lockExpiresAtMs = Date.parse(existing.lock_expires_at);
    if (Number.isFinite(lockExpiresAtMs) && lockExpiresAtMs > Date.now()) {
      console.warn("[resend-inbound-webhook] taking over active lease", {
        emailId,
        rowId: existing.id,
        currentAttempts,
        lockExpiresAt: existing.lock_expires_at,
      });
    }
  }

  const recovered = await tryTakeoverInboundEvent({
    supabase,
    row: existing,
    svixId,
    svixTimestamp,
  });

  if (!recovered) {
    return {
      kind: "duplicate",
      rowId: existing.id,
      status: existing.status,
      processedAt: existing.processed_at,
      inProgress: true,
      reason: "TAKEOVER_RACE_LOST",
    };
  }

  return {
    kind: "claimed",
    owner: recovered,
    recovered: true,
  };
}

function mapInboundEventRow(row: any): ExistingInboundEvent | null {
  const statusCandidate = typeof row?.status === "string" ? row.status : null;
  const status: InboundEventStatus | null =
    statusCandidate === "received" ||
    statusCandidate === "processing" ||
    statusCandidate === "awaiting_review" ||
    statusCandidate === "ignored" ||
    statusCandidate === "processed" ||
    statusCandidate === "failed"
      ? statusCandidate
      : null;

  if (!row?.id || !status) return null;

  return {
    id: String(row.id),
    status,
    user_id: typeof row.user_id === "string" ? row.user_id : null,
    error_text: typeof row.error_text === "string" ? row.error_text : null,
    processed_at:
      typeof row.processed_at === "string" ? row.processed_at : null,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    processing_attempt_count:
      typeof row.processing_attempt_count === "number"
        ? Math.max(0, Math.trunc(row.processing_attempt_count))
        : 0,
    lock_expires_at:
      typeof row.lock_expires_at === "string" ? row.lock_expires_at : null,
    last_svix_id:
      typeof row.last_svix_id === "string" ? row.last_svix_id : null,
    last_svix_timestamp:
      typeof row.last_svix_timestamp === "string"
        ? row.last_svix_timestamp
        : null,
  };
}

async function getInboundEventByEmailId(params: {
  supabase: any;
  emailId: string;
  deliveryUserId: string | null;
}): Promise<ExistingInboundEvent | null> {
  const { supabase, emailId, deliveryUserId } = params;
  let query = supabase
    .from("email_import_events")
    .select(
      "id, status, user_id, error_text, processed_at, created_at, processing_attempt_count, lock_expires_at, last_svix_id, last_svix_timestamp",
    )
    .eq("provider_email_id", emailId);
  query = deliveryUserId
    ? query.eq("delivery_user_id", deliveryUserId)
    : query.is("delivery_user_id", null);
  const { data, error } = await query.maybeSingle();

  if (error || !data) return null;
  return mapInboundEventRow(data);
}

async function tryTakeoverInboundEvent(params: {
  supabase: any;
  row: ExistingInboundEvent;
  svixId: string | null;
  svixTimestamp: string | null;
}): Promise<InboundEventLeaseOwner | null> {
  const { supabase, row, svixId, svixTimestamp } = params;
  const nextAttempts = validPositiveInt(row.processing_attempt_count, 0) + 1;

  let query = supabase
    .from("email_import_events")
    .update({
      status: "processing",
      lock_expires_at: addMillisecondsIso(
        validPositiveInt(PROCESSING_LEASE_MS, 180000),
      ),
      processed_at: null,
      error_text: null,
      processing_attempt_count: nextAttempts,
      last_svix_id: svixId,
      last_svix_timestamp: svixTimestamp,
    })
    .eq("id", row.id)
    .eq(
      "processing_attempt_count",
      validPositiveInt(row.processing_attempt_count, 0),
    );

  if (row.status === "processing") {
    query = query.eq("status", "processing");
    query = row.lock_expires_at
      ? query.eq("lock_expires_at", row.lock_expires_at)
      : query.is("lock_expires_at", null);
  } else {
    query = query.eq("status", "received");
  }

  const { data, error } = await query.select("id").maybeSingle();
  if (error || !data?.id) return null;
  return {
    rowId: data.id as string,
    attemptCount: nextAttempts,
  };
}

async function heartbeatInboundEvent(params: {
  supabase: any;
  owner: InboundEventLeaseOwner;
  svixId: string | null;
  svixTimestamp: string | null;
}): Promise<void> {
  const { supabase, owner, svixId, svixTimestamp } = params;
  await applyOwnedInboundEventUpdate({
    supabase,
    owner,
    patch: {
      status: "processing",
      lock_expires_at: addMillisecondsIso(
        validPositiveInt(PROCESSING_LEASE_MS, 180000),
      ),
      last_svix_id: svixId,
      last_svix_timestamp: svixTimestamp,
    },
  });
}

async function finalizeInboundEvent(params: {
  supabase: any;
  owner: InboundEventLeaseOwner;
  userId?: string | null;
  status: "ignored" | "processed" | "failed" | "awaiting_review";
  errorText?: string;
  result?: Record<string, unknown>;
}) {
  await applyOwnedInboundEventUpdate({
    supabase: params.supabase,
    owner: params.owner,
    patch: {
      user_id: params.userId ?? null,
      status: params.status,
      error_text: params.errorText ?? null,
      result: params.result ?? null,
      processed_at: new Date().toISOString(),
      lock_expires_at: null,
    },
  });
}

async function finalizeInboundEventById(params: {
  supabase: any;
  rowId: string;
  userId?: string | null;
  status: "ignored" | "processed" | "failed" | "awaiting_review";
  errorText?: string;
  result?: Record<string, unknown>;
}) {
  const { data, error } = await params.supabase
    .from("email_import_events")
    .update({
      user_id: params.userId ?? null,
      status: params.status,
      error_text: params.errorText ?? null,
      result: params.result ?? null,
      processed_at: new Date().toISOString(),
      lock_expires_at: null,
    })
    .eq("id", params.rowId)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(`INBOUND_EVENT_UPDATE_FAILED:${error.message}`);
  }
  if (!data?.id) {
    throw new Error("INBOUND_EVENT_UPDATE_MISSING");
  }
}

async function markInboundEventRetryableFailure(params: {
  supabase: any;
  owner: InboundEventLeaseOwner;
  userId?: string | null;
  errorText: string;
}): Promise<void> {
  await applyOwnedInboundEventUpdate({
    supabase: params.supabase,
    owner: params.owner,
    patch: {
      user_id: params.userId ?? null,
      status: "processing",
      error_text: params.errorText,
      processed_at: null,
      lock_expires_at: addMillisecondsIso(-1000),
    },
  });
}

async function updateInboundEvent(params: {
  supabase: any;
  owner: InboundEventLeaseOwner | null;
  userId?: string | null;
  status: "ignored" | "processed" | "failed" | "awaiting_review";
  errorText?: string;
  result?: Record<string, unknown>;
}) {
  if (!params.owner) return;
  await finalizeInboundEvent({
    supabase: params.supabase,
    owner: params.owner,
    userId: params.userId ?? null,
    status: params.status,
    ...(typeof params.errorText === "string"
      ? { errorText: params.errorText }
      : {}),
    ...(params.result ? { result: params.result } : {}),
  });
}

async function resolveOwnerBySender(params: {
  supabase: any;
  normalizedSenderEmail: string;
  userId: string | null;
  receivedAt: string;
}): Promise<ResolvedOwner | null> {
  const { supabase, normalizedSenderEmail, userId, receivedAt } = params;
  if (
    !userId ||
    !(
      await resolveVerifiedSenderAccountIds(
        supabase,
        normalizedSenderEmail,
        receivedAt,
      )
    ).includes(userId)
  )
    return null;

  const [{ data: user }, { data: contact, error: contactError }] =
    await Promise.all([
      supabase
        .from("users")
        .select("email, full_name")
        .eq("id", userId)
        .maybeSingle(),
      supabase
        .from("user_contacts")
        .select(
          "email_import_enabled, email_import_household_id, email_import_is_portfolio, email_import_account_id, preferred_currency, preferred_timezone",
        )
        .eq("user_id", userId)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

  // Reported once by the delivery's failure handler, which retries it.
  if (contactError) throw contactError;

  const defaultEmail =
    normalizeEmailAddress(user?.email) || normalizedSenderEmail;
  const accountId = sanitizeUuid(contact?.email_import_account_id ?? null);

  return {
    userId,
    fullName: typeof user?.full_name === "string" ? user.full_name : null,
    defaultEmail,
    enabled: contact?.email_import_enabled === true,
    preferredCurrency:
      typeof contact?.preferred_currency === "string" &&
      contact.preferred_currency.trim().length > 0
        ? contact.preferred_currency.trim().toUpperCase()
        : "USD",
    preferredTimezone:
      typeof contact?.preferred_timezone === "string" &&
      contact.preferred_timezone.trim().length > 0
        ? contact.preferred_timezone.trim()
        : null,
    householdId: sanitizeUuid(contact?.email_import_household_id ?? null),
    isPortfolio: contact?.email_import_is_portfolio === true,
    accountId,
  };
}

async function loadCategoryContext(params: { supabase: any; userId: string }) {
  const { supabase, userId } = params;
  const [customCategories, hiddenCategories, preferences, remaps] =
    await Promise.all([
      fetchUserCustomCategories({ supabase, userId }),
      fetchUserHiddenCategories({ supabase, userId }),
      fetchUserCategoryPreferences({ supabase, userId, limit: 60 }),
      fetchUserCategoryRemaps({ supabase, userId }),
    ]);

  const merged = mergeAllowedCategories({
    customCategories,
    hiddenCategories,
    remaps,
  });

  return {
    allowedExpenseCategories: merged.expenseCategories,
    allowedIncomeCategories: merged.incomeCategories,
    categoryPreferences: preferences,
  };
}

/**
 * The transactions of one email. Equal ones are all kept, as in a file
 * import: two bus tickets of the same price are two payments. Only a
 * transaction in the email's text that repeats one in its files (a receipt
 * with its PDF) is the same payment, and is left out once per copy.
 */
function deduplicateImportedTransactions(params: {
  fileItems: Array<Record<string, unknown>>;
  bodyItems: Array<Record<string, unknown>>;
  userId: string;
  householdId: string | null;
  accountId: string | null;
}): Array<Record<string, unknown>> {
  const keyOf = (item: Record<string, unknown>): string | null => {
    const amount = Number(item.amount);
    const date = typeof item.date === "string" ? item.date : "";
    if (!Number.isFinite(amount) || amount <= 0 || !date) return null;
    return buildImportSemanticKey({
      userId: params.userId,
      householdId: params.householdId,
      accountId: params.accountId,
      type: item.type === "income" ? "income" : "expense",
      amountCents: Math.round(amount * 100),
      currency: typeof item.currency === "string" ? item.currency : null,
      date,
      category: typeof item.category === "string" ? item.category : null,
      description: typeof item.description === "string" ? item.description : "",
    });
  };
  const fileCounts = new Map<string, number>();
  for (const item of params.fileItems) {
    const key = keyOf(item);
    if (key) fileCounts.set(key, (fileCounts.get(key) ?? 0) + 1);
  }
  const ownBodyItems = params.bodyItems.filter((item) => {
    const key = keyOf(item);
    const count = key ? (fileCounts.get(key) ?? 0) : 0;
    if (!key || count === 0) return true;
    fileCounts.set(key, count - 1);
    return false;
  });
  return [...params.fileItems, ...ownBodyItems];
}

/**
 * The keys the transactions of a mail are saved under. A retry analyses the
 * mail again and may list its transactions differently, so a key says what the
 * transaction is, never where it stands in the list: the retry finds what an
 * earlier attempt saved, and takes no other transaction for it. Equal
 * transactions are counted in the order of the mail, which does not depend on
 * how they are worded.
 */
function emailImportRequestKeys(
  emailId: string,
  userId: string,
  items: Array<Record<string, unknown>>,
): Map<Record<string, unknown>, string> {
  const equalItems = new Map<string, number>();
  return new Map(items.map((item) => {
    const transaction = [
      item.type === "income" ? "income" : "expense",
      Math.round(Number(item.amount) * 100),
      String(item.currency ?? "").toUpperCase(),
      item.date,
    ].join(":");
    const count = equalItems.get(transaction) ?? 0;
    equalItems.set(transaction, count + 1);
    return [item, `email-import:${emailId}:${userId}:${transaction}:${count}`];
  }));
}

async function createInboundReview(params: {
  supabase: any;
  eventId: string;
  eventAttemptCount: number;
  userId: string;
  eventResult: Record<string, unknown>;
  candidates: Array<{
    candidate: Record<string, unknown>;
    issues: unknown;
    evidenceText: string;
  }>;
}): Promise<{ reviewId: string; token: string } | null> {
  if (params.candidates.length === 0) return null;
  const token = createEmailImportReviewToken();
  const tokenHash = await hashEmailImportReviewToken(token);
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  const { data: reviewId, error } = await params.supabase.rpc(
    "create_email_import_review",
    {
      p_event_id: params.eventId,
      p_processing_attempt_count: params.eventAttemptCount,
      p_user_id: params.userId,
      p_token_hash: tokenHash,
      p_expires_at: expiresAt,
      p_items: params.candidates,
      p_event_result: params.eventResult,
    },
  );
  if (error || !reviewId) throw new Error("EMAIL_IMPORT_REVIEW_CREATE_FAILED");
  return { reviewId, token };
}

async function releaseInboundReviewAfterDeliveryFailure(params: {
  supabase: any;
  reviewId: string;
  eventId: string;
  eventAttemptCount: number;
}): Promise<boolean> {
  const { data: released, error } = await params.supabase.rpc(
    "release_email_import_review_delivery",
    {
      p_review_id: params.reviewId,
      p_event_id: params.eventId,
      p_processing_attempt_count: params.eventAttemptCount,
    },
  );
  if (error) {
    throw new Error("EMAIL_IMPORT_REVIEW_RELEASE_FAILED");
  }
  return released === true;
}

function boundedReviewEvidence(
  sourceText: string,
  candidate: Record<string, unknown>,
  issues: Array<{
    choices?: Array<{ evidence?: unknown }>;
  }> = [],
): string {
  const terms = [
    candidate.amount,
    candidate.currency,
    candidate.date,
    candidate.merchant,
    candidate.description,
    ...issues.flatMap((issue) =>
      (issue.choices ?? []).map((choice) => choice.evidence),
    ),
  ]
    .filter(
      (value): value is string | number =>
        typeof value === "string" || typeof value === "number",
    )
    .map((value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const windows = Array.from(
    new Set(
      terms.flatMap(
        (term) =>
          sourceText.match(new RegExp(`.{0,180}${term}.{0,180}`, "i"))?.[0] ??
          [],
      ),
    ),
  ).join("\n");
  // The excerpt the amount was read from was already checked against the
  // whole email. It is kept verbatim so the same check holds at submit time
  // even when the amount is written in words or the spacing differs.
  const amountEvidence =
    typeof candidate.amountEvidence === "string" &&
    !sourceQuotes(windows, candidate.amountEvidence)
      ? `${candidate.amountEvidence}\n`
      : "";
  return `${amountEvidence}${windows}`.slice(0, 1200);
}

function sortImportedTransactions(
  items: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return [...items].sort((left, right) => {
    const leftDate = typeof left.date === "string" ? left.date : "";
    const rightDate = typeof right.date === "string" ? right.date : "";
    if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);

    const leftType = left.type === "income" ? "income" : "expense";
    const rightType = right.type === "income" ? "income" : "expense";
    if (leftType !== rightType) return leftType.localeCompare(rightType);

    const leftAmount = Number(left.amount ?? 0);
    const rightAmount = Number(right.amount ?? 0);
    if (leftAmount !== rightAmount) return leftAmount - rightAmount;

    const leftDescription =
      typeof left.description === "string"
        ? left.description
        : typeof left.merchant === "string"
          ? left.merchant
          : "";
    const rightDescription =
      typeof right.description === "string"
        ? right.description
        : typeof right.merchant === "string"
          ? right.merchant
          : "";
    return leftDescription.localeCompare(rightDescription);
  });
}

function buildImportFollowupAppUrl(
  saveResults: Array<{
    id?: string;
    success?: boolean;
    duplicate?: boolean;
    duplicateKind?: string;
  }>,
): string {
  // An item an earlier attempt of this email saved (a replay of its own
  // request key) is as saved as one saved now.
  const savedResults = saveResults.filter(
    (item) =>
      (item.success === true ||
        (item.duplicate === true && item.duplicateKind === "request")) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0,
  );

  if (savedResults.length === 1) {
    return `moneko://expense/${encodeURIComponent(savedResults[0].id!.trim())}`;
  }

  return APP_TRANSACTIONS_URL;
}

async function getFcmAccessToken(): Promise<string | null> {
  if (!FIREBASE_SERVICE_ACCOUNT_JSON) {
    return null;
  }

  try {
    const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);
    const header = {
      alg: "RS256",
      typ: "JWT",
      kid: serviceAccount.private_key_id,
    };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: serviceAccount.client_email,
      sub: serviceAccount.client_email,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    };

    const encodedHeader = btoa(JSON.stringify(header))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const encodedClaims = btoa(JSON.stringify(claims))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const unsignedToken = `${encodedHeader}.${encodedClaims}`;

    const privateKeyPem = String(serviceAccount.private_key || "")
      .replace(/\\n/g, "\n")
      .trim();
    const match = privateKeyPem.match(
      /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/,
    );
    if (!match?.[1]) return null;

    const binaryKey = Uint8Array.from(
      atob(match[1].replace(/\r|\n/g, "")),
      (c) => c.charCodeAt(0),
    );
    const key = await crypto.subtle.importKey(
      "pkcs8",
      binaryKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(unsignedToken),
    );
    const encodedSignature = btoa(
      String.fromCharCode(...Array.from(new Uint8Array(signature))),
    )
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsignedToken}.${encodedSignature}`,
      }),
    });
    if (!response.ok) return null;

    const payload = await response.json();
    return payload.access_token as string;
  } catch {
    return null;
  }
}

async function fetchActiveDevices(
  supabase: any,
  userId: string,
): Promise<Array<{ token: string; platform: string | null }>> {
  const { data, error } = await supabase
    .from("devices")
    .select("push_token, platform")
    .eq("user_id", userId)
    .eq("is_active", true)
    .not("push_token", "is", null);

  if (error || !Array.isArray(data)) {
    return [];
  }

  return data
    .map((row: any) => ({
      token: typeof row?.push_token === "string" ? row.push_token.trim() : "",
      platform: typeof row?.platform === "string" ? row.platform : null,
    }))
    .filter((row: { token: string }) => row.token.length > 0)
    .filter(
      (row, index, rows) =>
        rows.findIndex((item) => item.token === row.token) === index,
    );
}

async function sendFcmV1Notification(params: {
  supabase: any;
  deviceToken: string;
  title: string;
  body: string;
  data: Record<string, string>;
  accessToken: string;
  platform?: string;
}): Promise<boolean> {
  const { supabase, deviceToken, title, body, data, accessToken, platform } =
    params;

  if (!FIREBASE_PROJECT_ID) return false;

  try {
    const isWeb =
      typeof platform === "string" &&
      /^(web|webpush|web_push|browser)$/i.test(platform);
    const message = {
      message: {
        token: deviceToken,
        notification: { title, body },
        data: {
          ...data,
          click_action: "FLUTTER_NOTIFICATION_CLICK",
        },
        android: {
          priority: "high",
          notification: {
            sound: "default",
            click_action: "FLUTTER_NOTIFICATION_CLICK",
          },
        },
        apns: {
          headers: {
            "apns-topic": APNS_BUNDLE_ID,
            "apns-push-type": "alert",
            "apns-priority": "10",
          },
          payload: {
            aps: {
              sound: "default",
              badge: 1,
            },
            click_action: "FLUTTER_NOTIFICATION_CLICK",
            deep_link: data.deep_link || "moneko://home",
          },
        },
        ...(isWeb
          ? {
              webpush: {
                data: {
                  ...data,
                  deep_link: data.deep_link || "moneko://home",
                },
                fcm_options: {
                  link: APP_URL,
                },
              },
            }
          : {}),
      },
    };

    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(message),
      },
    );

    if (response.ok) return true;

    const errorText = await response.text();
    if (
      errorText.includes("UNREGISTERED") ||
      errorText.includes("INVALID_ARGUMENT")
    ) {
      await supabase
        .from("devices")
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq("push_token", deviceToken);
    }

    return false;
  } catch {
    return false;
  }
}

/** These pushes are sent only once: one in English is better than none. */
function pushLanguage(owner: ResolvedOwner): Promise<string> {
  return loadRecipientEmailLanguage(owner.defaultEmail, owner.userId).catch(
    () => "en",
  );
}

async function sendImportProcessedNotification(params: {
  supabase: any;
  owner: ResolvedOwner;
  senderEmail: string;
  savedCount: number;
  isIncomplete: boolean;
  deepLink: string;
}): Promise<void> {
  const { supabase, owner, senderEmail, savedCount, isIncomplete, deepLink } =
    params;

  const devices = await fetchActiveDevices(supabase, owner.userId);
  if (!devices.length) return;

  const accessToken = await getFcmAccessToken();
  if (!accessToken) return;

  const { title, body } = emailImportMessage(
    { savedCount, isIncomplete },
    await pushLanguage(owner),
  );
  const data = {
    event_type: "email_import_processed",
    notification_type: "email_import_processed",
    sender_email: senderEmail,
    saved_count: String(savedCount),
    // The Space the transactions went to; empty for Personal.
    household_id: owner.householdId ?? "",
    deep_link: deepLink,
  };

  await Promise.allSettled(
    devices.map((device) =>
      sendFcmV1Notification({
        supabase,
        deviceToken: device.token,
        title,
        body,
        data,
        accessToken,
        platform: device.platform ?? undefined,
      }),
    ),
  );
}

async function sendImportReviewRequiredNotification(params: {
  supabase: any;
  owner: ResolvedOwner;
  reviewId: string;
  savedCount: number;
  reviewCount: number;
}): Promise<void> {
  const { supabase, owner, reviewId, savedCount, reviewCount } = params;
  const devices = await fetchActiveDevices(supabase, owner.userId);
  if (!devices.length) return;

  const accessToken = await getFcmAccessToken();
  if (!accessToken) return;

  const { title, body } = emailImportMessage(
    { savedCount, reviewCount },
    await pushLanguage(owner),
  );
  const data = {
    event_type: "email_import_review_required",
    notification_type: "email_import_review_required",
    notification_id: `email_import_review:${reviewId}`,
    review_id: reviewId,
    review_count: String(reviewCount),
    saved_count: String(savedCount),
    // Opens for its signed-in owner. The secret of the link in the email stays
    // out of a push.
    deep_link: `moneko://import-review/${reviewId}`,
  };

  await Promise.allSettled(
    devices.map((device) =>
      sendFcmV1Notification({
        supabase,
        deviceToken: device.token,
        title,
        body,
        data,
        accessToken,
        platform: device.platform ?? undefined,
      }),
    ),
  );
}

async function fetchResendJson(path: string): Promise<any> {
  const response = await fetchWithTimeout(
    `${resolveResendApiBaseUrl((name) => Deno.env.get(name))}${path}`,
    {
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
    },
    NETWORK_TIMEOUT_MS,
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => "Unknown error");
    throw new Error(`Resend API ${response.status}: ${errorText}`);
  }

  return await response.json();
}

export async function handleResendInboundWebhook(
  req: Request,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return errorResponse("Method not allowed", 405, "METHOD_NOT_ALLOWED");
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
  const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
  const RESEND_WEBHOOK_SECRET = Deno.env.get("RESEND_WEBHOOK_SECRET");
  const LOGO_DEV_SECRET_KEY = Deno.env.get("LOGO_DEV_SECRET_KEY") ?? "";

  const missingConfig = [
    !SUPABASE_URL ? "SUPABASE_URL" : null,
    !SUPABASE_SERVICE_ROLE_KEY ? "SUPABASE_SECRET_KEYS" : null,
    !GEMINI_API_KEY ? "GEMINI_API_KEY" : null,
    !RESEND_WEBHOOK_SECRET ? "RESEND_WEBHOOK_SECRET" : null,
    !RESEND_API_KEY ? "RESEND_API_KEY" : null,
  ].filter((value): value is string => value !== null);

  if (missingConfig.length > 0) {
    console.error("[resend-inbound-webhook] missing configuration", {
      missingConfig,
    });
    return errorResponse(
      `Server configuration error: missing ${missingConfig.join(", ")}`,
      500,
      "SERVER_ERROR",
    );
  }

  const requiredSupabaseUrl = SUPABASE_URL!;
  const requiredServiceRoleKey = SUPABASE_SERVICE_ROLE_KEY!;
  const requiredGeminiApiKey = GEMINI_API_KEY!;
  const requiredWebhookSecret = RESEND_WEBHOOK_SECRET!;
  const svixId = req.headers.get("svix-id");
  const svixTimestamp = req.headers.get("svix-timestamp");
  const svixSignature = req.headers.get("svix-signature");

  const rawPayload = await req.text();

  let event: ResendReceivedEvent;
  try {
    const webhook = new Webhook(requiredWebhookSecret);
    event = webhook.verify(rawPayload, {
      "svix-id": svixId || "",
      "svix-timestamp": svixTimestamp || "",
      "svix-signature": svixSignature || "",
    }) as ResendReceivedEvent;
  } catch (error) {
    console.error("[resend-inbound-webhook] verification failed", error);
    return errorResponse("Invalid webhook", 401, "UNAUTHORIZED");
  }

  console.log("[resend-inbound-webhook] webhook verified", {
    type: event.type,
    emailId: event.data?.email_id ?? null,
  });

  if (event.type !== "email.received" || !event.data?.email_id) {
    return jsonResponse({ success: true, ignored: true });
  }
  const emailData = event.data as NonNullable<ResendReceivedEvent["data"]> & {
    email_id: string;
  };

  console.log("[resend-inbound-webhook] received email", {
    emailId: emailData.email_id,
    createdAt: emailData.created_at ?? event.created_at ?? null,
    recipientCount: Array.isArray(emailData.to) ? emailData.to.length : 0,
    attachmentCount: Array.isArray(emailData.attachments)
      ? emailData.attachments.length
      : null,
  });

  if (!shouldProcessInboundToConfiguredInboxes(emailData.to)) {
    console.log("[resend-inbound-webhook] ignored recipient mismatch", {
      emailId: emailData.email_id,
      recipientCount: Array.isArray(emailData.to) ? emailData.to.length : 0,
      expectedInboxes: IMPORT_INBOX_EMAILS,
    });
    return jsonResponse({
      success: true,
      ignored: true,
      reason: "RECIPIENT_MISMATCH",
    });
  }

  const senderEmail = senderAddress(emailData.from);
  if (!senderEmail) {
    return errorResponse("Invalid sender email", 400, "INVALID_EMAIL");
  }

  const supabase = createClient(requiredSupabaseUrl, requiredServiceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Client-Info": "moneko-resend-inbound-webhook" },
    },
  });

  const receivedAt =
    emailData.created_at || event.created_at || new Date().toISOString();
  let recipientIds: string[];
  try {
    recipientIds = await resolveVerifiedSenderAccountIds(
      supabase,
      senderEmail,
      receivedAt,
    );
  } catch (error) {
    // Resend redelivers the email.
    await reportEdgeFunctionError({
      functionName: "resend-inbound-webhook",
      error,
      code: "SENDER_LOOKUP_FAILED",
      phase: "sender_lookup",
      retryable: true,
      recovery: "retrying",
      persistence: "not_persisted",
      context: { providerEmailId: emailData.email_id },
    });
    return markEdgeErrorReported(
      errorResponse(
        "Unable to resolve verified receipt destinations",
        503,
        "SERVER_ERROR",
      ),
    );
  }
  const deliveryResults: Array<Record<string, unknown>> = [];
  let deliveryFailed = false;
  for (const deliveryUserId of recipientIds.length ? recipientIds : [null]) {
    const claim = await claimInboundEvent({
      supabase,
      emailId: emailData.email_id,
      senderEmail,
      normalizedSenderEmail: senderEmail,
      svixId,
      svixTimestamp,
      deliveryUserId,
    });
    if (claim.kind === "duplicate") {
      const duplicatePayload = {
        success: true,
        duplicate: true,
        status: claim.status,
        in_progress: claim.inProgress,
        processed_at: claim.processedAt,
        reason: claim.reason,
      };
      deliveryResults.push(duplicatePayload);
      if (claim.inProgress) deliveryFailed = true;
      continue;
    }
    const leaseOwner = claim.owner;
    const processingStartedAtMs = Date.now();

    const processingPromise = (async () => {
      const backgroundStartedAtMs = Date.now();
      let currentStage = "started";
      const setStage = (
        stage: string,
        detail?: Record<string, unknown>,
      ): void => {
        currentStage = stage;
        console.log("[resend-inbound-webhook] background stage", {
          emailId: emailData.email_id,
          stage,
          elapsedMs: Date.now() - backgroundStartedAtMs,
          ...(detail ?? {}),
        });
      };
      const heartbeat = setInterval(() => {
        console.log("[resend-inbound-webhook] background heartbeat", {
          emailId: emailData.email_id,
          stage: currentStage,
          elapsedMs: Date.now() - backgroundStartedAtMs,
          attemptCount: leaseOwner.attemptCount,
        });
      }, 30000);

      console.log("[resend-inbound-webhook] background processing started", {
        emailId: emailData.email_id,
        recovered: claim.recovered,
        attemptCount: leaseOwner.attemptCount,
        merchantEnrichment: {
          logoDevConfigured: LOGO_DEV_SECRET_KEY.length > 0,
          autoResolveCandidates: true,
        },
      });

      try {
        setStage("owner_lookup_start");
        ensureSoftDeadline(processingStartedAtMs, "owner_lookup");
        const owner = await resolveOwnerBySender({
          supabase,
          normalizedSenderEmail: senderEmail,
          userId: deliveryUserId,
          receivedAt,
        });
        setStage("owner_lookup_complete", {
          resolvedUserId: owner?.userId ?? null,
          enabled: owner?.enabled ?? null,
        });

        console.log("[resend-inbound-webhook] owner lookup", {
          emailId: emailData.email_id,
          resolvedUserId: owner?.userId ?? null,
          enabled: owner?.enabled ?? null,
          householdId: owner?.householdId ?? null,
          isPortfolio: owner?.isPortfolio ?? null,
          accountId: owner?.accountId ?? null,
        });

        if (!owner) {
          const unavailable = buildUnavailableEmail({
            senderEmail,
            reason: importUnavailableReasons.senderNotWhitelisted,
          });
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            status: "ignored",
            errorText: "SENDER_NOT_WHITELISTED",
          });
          if (recipientIds.length <= 1)
            try {
              await sendInboundEmail({
                to: senderEmail,
                from: EMAIL_FROM,
                subject: unavailable.subject,
                html: unavailable.html,
                text: unavailable.text,
                localize: unavailable.localize,
              });
            } catch (sideEffectError) {
              console.error(
                "[resend-inbound-webhook] unavailable email failed after finalization",
                sideEffectError,
              );
            }
          return jsonResponse({ success: true, ignored: true });
        }

        if (!owner.enabled) {
          const unavailable = buildUnavailableEmail({
            senderEmail,
            reason: importUnavailableReasons.importDisabled,
          });
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "ignored",
            errorText: "EMAIL_IMPORT_DISABLED",
          });
          if (recipientIds.length <= 1)
            try {
              await sendInboundEmail({
                to: senderEmail,
                from: EMAIL_FROM,
                subject: unavailable.subject,
                html: unavailable.html,
                text: unavailable.text,
                localize: unavailable.localize,
                recipientUserId: owner.userId,
              });
            } catch (sideEffectError) {
              console.error(
                "[resend-inbound-webhook] unavailable email failed after finalization",
                sideEffectError,
              );
            }
          return jsonResponse({
            success: true,
            ignored: true,
            reason: "EMAIL_IMPORT_DISABLED",
          });
        }

        const resolveImportAccountId = createEmailImportAccountResolver({
          supabase,
          userId: owner.userId,
          householdId: owner.householdId,
          accountId: owner.accountId,
        });

        try {
          const subscription = await loadLatestSubscriptionForUser(
            supabase,
            owner.userId,
          );
          if (!hasPlusEntitlement(subscription)) {
            const unavailable = buildUnavailableEmail({
              senderEmail,
              reason: importUnavailableReasons.subscriptionRequired,
            });
            await updateInboundEvent({
              supabase,
              owner: leaseOwner,
              userId: owner.userId,
              status: "ignored",
              errorText: "SUBSCRIPTION_REQUIRED",
            });
            if (recipientIds.length <= 1)
              try {
                await sendInboundEmail({
                  to: senderEmail,
                  from: EMAIL_FROM,
                  subject: unavailable.subject,
                  html: unavailable.html,
                  text: unavailable.text,
                  localize: unavailable.localize,
                  recipientUserId: owner.userId,
                });
              } catch (sideEffectError) {
                console.error(
                  "[resend-inbound-webhook] subscription email failed after finalization",
                  sideEffectError,
                );
              }
            return jsonResponse({
              success: true,
              ignored: true,
              reason: "SUBSCRIPTION_REQUIRED",
            });
          }
        } catch (subscriptionError) {
          await reportEdgeFunctionError({
            functionName: "resend-inbound-webhook",
            error: subscriptionError,
            code: "SUBSCRIPTION_CHECK_FAILED",
            phase: "subscription_check",
            retryable: true,
            recovery: "retrying",
            persistence: "not_persisted",
            userId: owner.userId,
            context: {
              operation: "subscriptions.select_entitlement",
              providerEmailId: emailData.email_id,
            },
          });
          await markInboundEventRetryableFailure({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            errorText: "SUBSCRIPTION_CHECK_FAILED",
          });
          return jsonResponse(
            { success: false, error: "Failed to verify subscription" },
            500,
          );
        }

        // Every import is read by AI. A long email is read in parts, and the
        // choice counts again for each: it can change meanwhile.
        const isAiOff = async () =>
          (await readAiProcessingChoice(supabase, owner.userId)) === false;
        const refuseWithoutAi = async () => {
          const unavailable = buildUnavailableEmail({
            senderEmail,
            reason: importUnavailableReasons.aiProcessingOff,
          });
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "ignored",
            errorText: "AI_PROCESSING_OFF",
          });
          if (recipientIds.length <= 1)
            try {
              await sendInboundEmail({
                to: senderEmail,
                from: EMAIL_FROM,
                subject: unavailable.subject,
                html: unavailable.html,
                text: unavailable.text,
                localize: unavailable.localize,
                recipientUserId: owner.userId,
              });
            } catch (sideEffectError) {
              console.error(
                "[resend-inbound-webhook] AI email failed after finalization",
                sideEffectError,
              );
            }
          return jsonResponse({
            success: true,
            ignored: true,
            reason: "AI_PROCESSING_OFF",
          });
        };
        if (await isAiOff()) return await refuseWithoutAi();

        setStage("initial_heartbeat_start");
        await heartbeatInboundEvent({
          supabase,
          owner: leaseOwner,
          svixId,
          svixTimestamp,
        });
        setStage("initial_heartbeat_complete");
        ensureSoftDeadline(processingStartedAtMs, "resend_fetch_metadata");

        setStage("resend_fetch_metadata_start");
        const [emailContentResult, attachmentListResponse] = await Promise.all([
          fetchResendJson(`/emails/receiving/${emailData.email_id}`),
          fetchResendJson(`/emails/receiving/${emailData.email_id}/attachments`)
            .then((value) => ({ data: value, error: null }))
            .catch((error) => ({ data: null, error })),
        ]);
        setStage("resend_fetch_metadata_complete", {
          attachmentFetchFailed: attachmentListResponse.error != null,
        });

        console.log("[resend-inbound-webhook] fetched email metadata", {
          emailId: emailData.email_id,
          hasText:
            typeof (emailContentResult as { text?: string | null })?.text ===
            "string",
          attachmentFetchFailed: attachmentListResponse.error != null,
        });

        const emailContent = emailContentResult as {
          text?: string;
          html?: string;
          headers?: Record<string, string>;
          authentication?: Record<string, string> | null;
        } | null;

        const senderCheck = checkInboundSender({
          from: emailData.from,
          headers: emailContent?.headers,
          authentication: emailContent?.authentication,
        });
        console.log("[resend-inbound-webhook] sender check", {
          emailId: emailData.email_id,
          senderCheck,
          verdicts: emailContent?.authentication ?? null,
        });
        if (senderCheck === "failed") {
          const unavailable = buildUnavailableEmail({
            senderEmail,
            reason: importUnavailableReasons.senderNotVerified,
          });
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "ignored",
            errorText: "SENDER_NOT_VERIFIED",
          });
          try {
            await sendInboundEmail({
              to: senderEmail,
              from: EMAIL_FROM,
              subject: unavailable.subject,
              html: unavailable.html,
              text: unavailable.text,
              localize: unavailable.localize,
              recipientUserId: owner.userId,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] unavailable email failed after finalization",
              sideEffectError,
            );
          }
          return jsonResponse({ success: true, ignored: true });
        }

        if (attachmentListResponse.error != null) {
          // Finishing with the text alone would lose the files without a word.
          // This attempt has saved nothing yet: Resend delivers the mail again.
          // Only text whose webhook names no files does not need the list.
          const isTextOnly =
            emailData.attachments?.length === 0 &&
            Boolean(emailContent?.text || emailContent?.html);
          console.warn("[resend-inbound-webhook] attachment list unavailable", {
            emailId: emailData.email_id,
            isTextOnly,
            error: String(attachmentListResponse.error),
          });
          if (!isTextOnly) throw new Error("ATTACHMENT_FETCH_FAILED");
        }

        const allSupportedAttachments = filterSupportedImportAttachments(
          Array.isArray((attachmentListResponse.data as any)?.data)
            ? (attachmentListResponse.data as any).data
            : [],
        );
        const supportedAttachments = allSupportedAttachments.slice(
          0,
          MAX_SUPPORTED_ATTACHMENTS,
        );
        const resolvedEmailBody = resolveInboundEmailText({
          text: emailContent?.text,
          html: emailContent?.html,
        });
        const emailBodyText = resolvedEmailBody.text;

        console.log("[resend-inbound-webhook] supported attachments", {
          emailId: emailData.email_id,
          attachmentCount: supportedAttachments.length,
          emailBodyTextLength: emailBodyText.length,
          emailBodySource: resolvedEmailBody.source,
          attachments: supportedAttachments.map((attachment) => ({
            filename: attachment.filename,
            contentType: attachment.contentType,
            sizeBytes: attachment.sizeBytes,
          })),
        });

        if (supportedAttachments.length === 0 && !emailBodyText) {
          const unavailable = buildUnavailableEmail({
            senderEmail,
            reason: importUnavailableReasons.noSupportedContent,
          });
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "ignored",
            errorText: "NO_SUPPORTED_IMPORT_CONTENT",
          });
          try {
            await sendInboundEmail({
              to: senderEmail,
              from: EMAIL_FROM,
              subject: unavailable.subject,
              html: unavailable.html,
              text: unavailable.text,
              localize: unavailable.localize,
              recipientUserId: owner.userId,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] unavailable email failed after finalization",
              sideEffectError,
            );
          }
          return jsonResponse({ success: true, ignored: true });
        }

        setStage("load_category_context_start");
        const categoryContext = await loadCategoryContext({
          supabase,
          userId: owner.userId,
        });
        setStage("load_category_context_complete", {
          expenseCategoryCount: categoryContext.allowedExpenseCategories.length,
          incomeCategoryCount: categoryContext.allowedIncomeCategories.length,
          preferenceCount: categoryContext.categoryPreferences.length,
        });

        // The day of a transaction whose text names none: the day the mail
        // arrived in the user's calendar.
        const receivedDate = getLocalDate(
          owner.preferredTimezone,
          new Date(receivedAt),
        );
        const attachmentResults: AttachmentProcessingResult[] = [];
        const analyzedItems: Array<Record<string, unknown>> = [];
        let rejectedItemCount = 0;
        const reviewCandidates: Array<{
          candidate: Record<string, unknown>;
          issues: unknown;
          evidenceText: string;
        }> = [];
        const unresolvedAiItems: Array<{
          item: Record<string, unknown>;
          reasons: string[];
        }> = [];

        for (
          let attachmentIndex = 0;
          attachmentIndex < supportedAttachments.length;
          attachmentIndex++
        ) {
          const attachment = supportedAttachments[attachmentIndex];
          if (await isAiOff()) return await refuseWithoutAi();
          try {
            setStage("attachment_start", {
              attachmentIndex: attachmentIndex + 1,
              attachmentCount: supportedAttachments.length,
              filename: attachment.filename,
              contentType: attachment.contentType,
              sizeBytes: attachment.sizeBytes,
            });
            ensureSoftDeadline(processingStartedAtMs, "attachment_processing");
            setStage("attachment_heartbeat_start", {
              filename: attachment.filename,
            });
            await heartbeatInboundEvent({
              supabase,
              owner: leaseOwner,
              svixId,
              svixTimestamp,
            });
            setStage("attachment_heartbeat_complete", {
              filename: attachment.filename,
            });
            console.log("[resend-inbound-webhook] processing attachment", {
              emailId: emailData.email_id,
              filename: attachment.filename,
              contentType: attachment.contentType,
              sizeBytes: attachment.sizeBytes,
            });
            if (
              attachment.sizeBytes != null &&
              attachment.sizeBytes > MAX_SUPPORTED_ATTACHMENT_BYTES
            ) {
              attachmentResults.push({
                filename: attachment.filename,
                success: false,
                itemCount: 0,
                error:
                  "Attachment is too large. The current limit is 20 MB per file.",
              });
              continue;
            }

            setStage("attachment_download_start", {
              filename: attachment.filename,
            });
            const response = await fetchWithTimeout(
              attachment.downloadUrl,
              {},
              NETWORK_TIMEOUT_MS,
            );
            setStage("attachment_download_response", {
              filename: attachment.filename,
              status: response.status,
              contentLength: response.headers.get("content-length") ?? null,
            });
            if (!response.ok) {
              throw new Error(
                `Failed to download attachment (${response.status})`,
              );
            }
            const contentLengthHeader =
              response.headers.get("content-length") || "";
            const contentLength = Number.parseInt(contentLengthHeader, 10);
            if (
              Number.isFinite(contentLength) &&
              contentLength > MAX_SUPPORTED_ATTACHMENT_BYTES
            ) {
              attachmentResults.push({
                filename: attachment.filename,
                success: false,
                itemCount: 0,
                error:
                  "Attachment is too large. The current limit is 20 MB per file.",
              });
              continue;
            }
            setStage("attachment_read_bytes_start", {
              filename: attachment.filename,
            });
            const bytes = new Uint8Array(await response.arrayBuffer());
            setStage("attachment_read_bytes_complete", {
              filename: attachment.filename,
              bytesLength: bytes.length,
            });
            if (bytes.length > MAX_SUPPORTED_ATTACHMENT_BYTES) {
              attachmentResults.push({
                filename: attachment.filename,
                success: false,
                itemCount: 0,
                error:
                  "Attachment is too large. The current limit is 20 MB per file.",
              });
              continue;
            }
            const analyzeBody: AnalyzeRequestBody = {
              userId: owner.userId,
              date: receivedDate,
              currency: owner.preferredCurrency,
              attachments: [
                {
                  filename: attachment.filename,
                  contentType: attachment.contentType,
                  data: encodeBase64(bytes),
                },
              ],
              allowedExpenseCategories:
                categoryContext.allowedExpenseCategories,
              allowedIncomeCategories: categoryContext.allowedIncomeCategories,
              categoryPreferences: categoryContext.categoryPreferences,
            };

            setStage("attachment_analyze_start", {
              filename: attachment.filename,
              bytesLength: bytes.length,
            });
            const result = await runEnrichedTransactionAnalysis({
              body: analyzeBody,
              apiKey: requiredGeminiApiKey,
              merchantDeadlineAt:
                processingStartedAtMs +
                validPositiveInt(REQUEST_SOFT_DEADLINE_MS, 130000) -
                1000,
              merchantContext: {
                supabase,
                userId: owner.userId,
                logoDevSecretKey: LOGO_DEV_SECRET_KEY,
                preferredTimezone: owner.preferredTimezone ?? undefined,
                autoResolveCandidates: true,
              },
              onProgress: (progress) => {
                console.log("[resend-inbound-webhook] analyze progress", {
                  emailId: emailData.email_id,
                  filename: attachment.filename,
                  elapsedMs: Date.now() - backgroundStartedAtMs,
                  type: progress.type,
                  current: progress.current ?? null,
                  total: progress.total ?? null,
                  message: progress.message ?? null,
                });
              },
            });
            setStage("attachment_analyze_complete", {
              filename: attachment.filename,
              success: result.success,
              itemCount: Array.isArray(result.items) ? result.items.length : 0,
              status: result.status ?? null,
              code: result.code ?? null,
            });
            const resultCurrencies = Array.isArray(result.items)
              ? Array.from(
                  new Set(
                    result.items
                      .map((item: { currency?: unknown } | null | undefined) =>
                        typeof item?.currency === "string"
                          ? item.currency.trim().toUpperCase()
                          : "",
                      )
                      .filter((currency: string) => currency.length > 0),
                  ),
                )
              : [];
            console.log("[resend-inbound-webhook] analyze result", {
              emailId: emailData.email_id,
              filename: attachment.filename,
              success: result.success,
              itemCount: Array.isArray(result.items) ? result.items.length : 0,
              requestCurrency: owner.preferredCurrency,
              resultCurrencies,
              status: result.status ?? null,
              code: result.code ?? null,
              error: result.success ? null : (result.error ?? null),
              merchantEnrichment: summarizeMerchantEnrichment(result.items),
            });
            if (!result.success && isRetryableAnalyzeFailure(result)) {
              throw new RetryableInboundError(
                result.error ||
                  result.code ||
                  "RETRYABLE_ATTACHMENT_ANALYSIS_FAILURE",
              );
            }
            if (
              !result.success ||
              !Array.isArray(result.items) ||
              result.items.length === 0
            ) {
              attachmentResults.push({
                filename: attachment.filename,
                success: false,
                itemCount: 0,
                error: result.error || "No transactions found",
              });
              continue;
            }

            const mappedItems: Array<Record<string, unknown>> = [];
            for (const item of result.items) {
              const accountId = await resolveImportAccountId(item.currency);
              mappedItems.push({
                type: item.type,
                amount: item.amount,
                category: item.category,
                currency: item.currency,
                date: item.date,
                ...(typeof item.description === "string" &&
                item.description.trim().length > 0
                  ? { description: item.description.trim() }
                  : {}),
                ...(typeof item.merchant === "string" &&
                item.merchant.trim().length > 0
                  ? { merchant: item.merchant.trim() }
                  : {}),
                ...analyzedMerchantSaveFields(item),
                ...(Array.isArray(item.breakdown) && item.breakdown.length > 0
                  ? { breakdown: item.breakdown }
                  : {}),
                ...(item.payerUserId ? { payerUserId: item.payerUserId } : {}),
                ...(item.customSplits
                  ? { customSplits: item.customSplits }
                  : {}),
                ...(accountId ? { accountId } : {}),
              });
            }

            analyzedItems.push(...mappedItems);
            attachmentResults.push({
              filename: attachment.filename,
              success: true,
              itemCount: mappedItems.length,
              items: mappedItems,
            });
            setStage("attachment_complete", {
              filename: attachment.filename,
              mappedItemCount: mappedItems.length,
              aggregateItemCount: analyzedItems.length,
            });
          } catch (error) {
            setStage("attachment_error", {
              filename: attachment.filename,
              retryable: isRetryableAttachmentError(error),
              error: error instanceof Error ? error.message : String(error),
            });
            if (isRetryableAttachmentError(error)) {
              throw error;
            }
            console.error(
              "[resend-inbound-webhook] attachment processing failed",
              {
                emailId: emailData.email_id,
                filename: attachment.filename,
                error: error instanceof Error ? error.message : String(error),
              },
            );
            // Final for this attachment: the import continues without it.
            await reportEdgeFunctionError({
              functionName: "resend-inbound-webhook",
              error,
              code: "EMAIL_ATTACHMENT_PROCESSING_FAILED",
              phase: "attachment_processing",
              recovery: "failed",
              persistence: "not_persisted",
              userId: owner.userId,
              context: { providerEmailId: emailData.email_id },
            });
            attachmentResults.push({
              filename: attachment.filename,
              success: false,
              itemCount: 0,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        // The reply names the files that were not read.
        for (const { filename } of allSupportedAttachments.slice(
          MAX_SUPPORTED_ATTACHMENTS,
        )) {
          attachmentResults.push({
            filename,
            success: false,
            itemCount: 0,
            error: `Not imported. Moneko reads up to ${MAX_SUPPORTED_ATTACHMENTS} files per email. Forward this file in another email.`,
          });
        }
        const fileItemCount = analyzedItems.length;

        if (emailBodyText) {
          if (await isAiOff()) return await refuseWithoutAi();
          try {
            setStage("email_body_analyze_start", {
              textLength: emailBodyText.length,
            });
            ensureSoftDeadline(processingStartedAtMs, "email_body_processing");
            await heartbeatInboundEvent({
              supabase,
              owner: leaseOwner,
              svixId,
              svixTimestamp,
            });
            const result = await runEnrichedTransactionAnalysis({
              body: {
                userId: owner.userId,
                date: receivedDate,
                currency: owner.preferredCurrency,
                text: emailBodyText,
                allowDeterministicTextFallback: false,
                allowedExpenseCategories:
                  categoryContext.allowedExpenseCategories,
                allowedIncomeCategories:
                  categoryContext.allowedIncomeCategories,
                categoryPreferences: categoryContext.categoryPreferences,
              },
              apiKey: requiredGeminiApiKey,
              merchantDeadlineAt:
                processingStartedAtMs +
                validPositiveInt(REQUEST_SOFT_DEADLINE_MS, 130000) -
                1000,
              merchantContext: {
                supabase,
                userId: owner.userId,
                logoDevSecretKey: LOGO_DEV_SECRET_KEY,
                preferredTimezone: owner.preferredTimezone ?? undefined,
                autoResolveCandidates: true,
              },
              // Every body candidate is re-decided by the email reviewer
              // below, category included, so the extractor's own category
              // re-check would only be thrown away.
              execution: { skipCategoryRecheck: true },
            });
            if (!result.success && isRetryableAnalyzeFailure(result)) {
              const retryableError = new RetryableInboundError(
                result.error ||
                  result.code ||
                  "RETRYABLE_EMAIL_BODY_ANALYSIS_FAILURE",
              );
              await reportEdgeFunctionError({
                functionName: "resend-inbound-webhook",
                error: retryableError,
                severity: "warning",
                code: "EMAIL_BODY_ANALYSIS_RETRYABLE",
                phase: "email_body_analysis",
                retryable: true,
                recovery: "retrying",
                persistence: "not_persisted",
                userId: owner.userId,
                context: {
                  operation: "email_body_analysis_retryable_failure",
                  providerEmailId: emailData.email_id,
                  emailBodySource: resolvedEmailBody.source,
                  resultCode: result.code || null,
                  resultStatus: result.status || null,
                },
              });
              markInboundErrorReported(retryableError);
              throw retryableError;
            }
            const analyzedBodyItems: any[] = Array.isArray(result.items)
              ? result.items
              : [];
            console.log(
              "[resend-inbound-webhook] email body merchant enrichment",
              {
                emailId: emailData.email_id,
                merchantEnrichment: summarizeMerchantEnrichment(result.items),
              },
            );
            let bodyItems = analyzedBodyItems;
            if (bodyItems.length > 0) {
              // The extractor only proposes candidates. The multilingual AI
              // reviewer is the sole authority for accept, repair, or review.
              const extractedItems = bodyItems;
              bodyItems = [];
              for (const item of extractedItems) {
                unresolvedAiItems.push({
                  item: item as unknown as Record<string, unknown>,
                  reasons: ["REQUIRES_AI_SEMANTIC_GROUNDING"],
                });
              }
            }
            if (
              unresolvedAiItems.length > 0 ||
              (bodyItems.length === 0 && reviewCandidates.length === 0)
            ) {
              let aiDecisions: ImportGroundingDecision[] = [];
              try {
                aiDecisions = await classifyEmailImportWithAi({
                  sourceText: emailBodyText,
                  receivedDate,
                  preferredCurrency: owner.preferredCurrency,
                  allowedExpenseCategories:
                    categoryContext.allowedExpenseCategories,
                  allowedIncomeCategories:
                    categoryContext.allowedIncomeCategories,
                  rejectedCandidates: unresolvedAiItems,
                });
              } catch (error) {
                if (
                  error instanceof EmailImportTooManyTransactionsError ||
                  shouldEscalateEmailImportAiFailure(unresolvedAiItems.length)
                ) {
                  throw error;
                }
                console.info(
                  "[resend-inbound-webhook] no-candidate AI classifier unavailable",
                  { providerEmailId: emailData.email_id },
                );
              }
              const decisionCounts = {
                accept: 0,
                autoRepair: 0,
                review: 0,
                reject: 0,
              };
              for (const decision of aiDecisions) {
                if (decision.kind === "accept") {
                  decisionCounts.accept += 1;
                  bodyItems.push(
                    decision.transaction as unknown as (typeof bodyItems)[number],
                  );
                } else if (decision.kind === "auto_repair") {
                  decisionCounts.autoRepair += 1;
                  bodyItems.push(
                    decision.transaction as unknown as (typeof bodyItems)[number],
                  );
                } else if (decision.kind === "review") {
                  decisionCounts.review += 1;
                  reviewCandidates.push({
                    candidate: blockAnalyzedMerchantIdentity(
                      decision.candidate,
                    ),
                    issues: decision.issues,
                    evidenceText: boundedReviewEvidence(
                      emailBodyText,
                      decision.candidate,
                      decision.issues,
                    ),
                  });
                } else {
                  decisionCounts.reject += 1;
                }
              }
              // Where the extractor proposed nothing and the reviewer found
              // nothing, a rejection only says that the text holds no
              // transaction (a note sent along with a file).
              if (
                unresolvedAiItems.length > 0 ||
                decisionCounts.reject < aiDecisions.length
              ) {
                rejectedItemCount = decisionCounts.reject;
              }
              console.info(
                "[resend-inbound-webhook] email import AI review classified",
                {
                  providerEmailId: emailData.email_id,
                  decisionCounts,
                  rejectionReasonCodes:
                    emailImportSafeRejectionCodes(aiDecisions),
                },
              );
              bodyItems = preserveAnalyzedMerchantIdentity({
                items: bodyItems,
                analyzedItems: analyzedBodyItems,
              });
            }
            if (bodyItems.length === 0) {
              // A note accompanying a file is valid even when it does not
              // describe another transaction, so only surface this result when
              // the body was the sole import source.
              if (supportedAttachments.length === 0) {
                const failureMessage = result.error || "No transactions found";
                console.info(
                  "[resend-inbound-webhook] email body contained no importable transaction",
                  {
                    providerEmailId: emailData.email_id,
                    resultCode: result.code || null,
                  },
                );
                attachmentResults.push({
                  filename: "Email body",
                  success: false,
                  itemCount: 0,
                  error: failureMessage,
                });
              }
            } else {
              const mappedItems: Array<Record<string, unknown>> = [];
              for (const item of bodyItems) {
                const clientCreatedAt =
                  typeof item.transactionTime === "string" &&
                  owner.preferredTimezone
                    ? localDateTimeToUtcIso({
                        date: item.date,
                        time: item.transactionTime,
                        timeZone: owner.preferredTimezone,
                        referenceInstant:
                          emailData.created_at || event.created_at || null,
                      })
                    : null;
                const accountId = await resolveImportAccountId(item.currency);
                mappedItems.push({
                  type: item.type,
                  amount: item.amount,
                  category: item.category,
                  currency: item.currency,
                  date: item.date,
                  ...(typeof item.description === "string" &&
                  item.description.trim().length > 0
                    ? { description: item.description.trim() }
                    : {}),
                  ...(typeof item.merchant === "string" &&
                  item.merchant.trim().length > 0
                    ? { merchant: item.merchant.trim() }
                    : {}),
                  ...analyzedMerchantSaveFields(item),
                  ...(Array.isArray(item.breakdown) && item.breakdown.length > 0
                    ? { breakdown: item.breakdown }
                    : {}),
                  ...(item.payerUserId
                    ? { payerUserId: item.payerUserId }
                    : {}),
                  ...(item.customSplits
                    ? { customSplits: item.customSplits }
                    : {}),
                  ...(clientCreatedAt ? { clientCreatedAt } : {}),
                  ...(accountId ? { accountId } : {}),
                });
              }
              analyzedItems.push(...mappedItems);
              attachmentResults.push({
                filename: "Email body",
                success: true,
                itemCount: mappedItems.length,
                items: mappedItems,
              });
            }
            setStage("email_body_analyze_complete", {
              success: result.success,
              itemCount: Array.isArray(result.items) ? result.items.length : 0,
            });
          } catch (error) {
            if (isRetryableAttachmentError(error)) throw error;
            console.error(
              "[resend-inbound-webhook] email body processing failed",
              {
                emailId: emailData.email_id,
                error: error instanceof Error ? error.message : String(error),
              },
            );
            // Without attachments the email imports nothing; with them, only
            // the body's transactions are missing. Too many transactions is no
            // defect: the reply tells the user how to send them.
            if (!(error instanceof EmailImportTooManyTransactionsError)) {
              const hasAttachments = supportedAttachments.length > 0;
              await reportEdgeFunctionError({
                functionName: "resend-inbound-webhook",
                error,
                severity: hasAttachments ? "warning" : "error",
                code: "EMAIL_BODY_PROCESSING_FAILED",
                phase: "email_body_processing",
                recovery: hasAttachments ? "degraded" : "failed",
                persistence: "not_persisted",
                userId: owner.userId,
                context: {
                  operation: "email_body_processing_exception",
                  providerEmailId: emailData.email_id,
                  emailBodySource: resolvedEmailBody.source,
                },
              });
            }
            attachmentResults.push({
              filename: "Email body",
              success: false,
              itemCount: 0,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        setStage("aggregate_analyze_complete", {
          analyzedItemCount: analyzedItems.length,
          attachmentResultCount: attachmentResults.length,
        });
        if (
          !(
            await resolveVerifiedSenderAccountIds(
              supabase,
              senderEmail,
              receivedAt,
            )
          ).includes(owner.userId)
        ) {
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "ignored",
            errorText: "SENDER_AUTHORIZATION_REVOKED",
          });
          return jsonResponse({
            success: true,
            ignored: true,
            reason: "SENDER_AUTHORIZATION_REVOKED",
          });
        }
        console.log("[resend-inbound-webhook] aggregate analyze summary", {
          emailId: emailData.email_id,
          analyzedItemCount: analyzedItems.length,
          analyzedCurrencies: Array.from(
            new Set(
              analyzedItems
                .map((item) =>
                  typeof item.currency === "string"
                    ? item.currency.trim().toUpperCase()
                    : "",
                )
                .filter((currency) => currency.length > 0),
            ),
          ),
          attachmentResults: attachmentResults.map((item) => ({
            filename: item.filename,
            success: item.success,
            itemCount: item.itemCount,
            error: item.error ?? null,
          })),
        });

        if (analyzedItems.length === 0 && reviewCandidates.length === 0) {
          const followup = buildFollowupEmail({
            senderEmail,
            subjectLine: emailData.subject || "",
            savedCount: 0,
            duplicateCount: 0,
            failedCount: attachmentResults.length,
            rejectedCount: rejectedItemCount,
            transactions: [],
            attachmentResults,
          });
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "failed",
            errorText: summarizeAttachmentFailures(attachmentResults),
            result: {
              emailSummary: {
                providerEmailId: emailData.email_id,
                senderEmail,
                subjectLine: emailData.subject || "",
                recipients: Array.isArray(emailData.to) ? emailData.to : [],
                receivedAt: emailData.created_at || event.created_at || null,
              },
              rejectedCount: rejectedItemCount,
              attachmentResults,
            },
          });
          try {
            await sendInboundEmail({
              to: senderEmail,
              from: EMAIL_FROM,
              subject: followup.subject,
              html: followup.html,
              text: followup.text,
              localize: followup.localize,
              recipientUserId: owner.userId,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] follow-up email failed after finalization",
              sideEffectError,
            );
          }
          return jsonResponse({ success: true, failed: true });
        }

        const uniqueAnalyzedItems = deduplicateImportedTransactions({
          fileItems: analyzedItems.slice(0, fileItemCount),
          bodyItems: analyzedItems.slice(fileItemCount),
          userId: owner.userId,
          householdId: owner.householdId,
          accountId: owner.accountId,
        });
        if (uniqueAnalyzedItems.length !== analyzedItems.length) {
          console.log(
            "[resend-inbound-webhook] removed duplicate import items",
            {
              emailId: emailData.email_id,
              duplicateCount: analyzedItems.length - uniqueAnalyzedItems.length,
            },
          );
        }
        // A Space the user has left can never be saved to, so retrying is
        // pointless and Personal was not chosen. Every transaction waits in
        // the review instead, where the user chooses an available destination
        // or declines it.
        const isDestinationAvailable = await isEmailImportDestinationAvailable({
          supabase,
          userId: owner.userId,
          householdId: owner.householdId,
        });
        // Nor is a mail saved that nothing shows to be from the owner of its
        // From address: anyone can write that address. The user confirms its
        // transactions in the review.
        const isSenderConfirmed = senderCheck === "aligned";
        const isHeld = !isDestinationAvailable || !isSenderConfirmed;
        const sortedItems = sortImportedTransactions(uniqueAnalyzedItems);
        const requestKeys = emailImportRequestKeys(
          emailData.email_id,
          owner.userId,
          uniqueAnalyzedItems,
        );
        const sortedAnalyzedItems = isHeld ? [] : sortedItems;
        // Held items keep the request key the save below would use. An
        // earlier attempt may already have saved some of them (into the Space,
        // before the user left): those are recorded as saved and are never
        // saved again.
        const heldItems = isHeld
          ? sortedItems.map((item) => ({
              item,
              requestKey: requestKeys.get(item)!,
            }))
          : [];
        const savedHeldRows = await loadSavedEmailImportRows({
          supabase,
          userId: owner.userId,
          requestKeys: heldItems.map(({ requestKey }) => requestKey),
        });
        const heldSavedCount = heldItems.filter(({ requestKey }) =>
          savedHeldRows.has(requestKey),
        ).length;
        reviewCandidates.unshift(
          ...heldItems.map(({ item }) => heldEmailImportReviewCandidate(item)),
        );
        const hasUnsavedReviewItem = reviewCandidates.length > heldSavedCount;
        if (isHeld && !hasUnsavedReviewItem) {
          // An earlier attempt saved everything: nothing is left to hold.
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "processed",
            result: {
              emailSummary: {
                providerEmailId: emailData.email_id,
                senderEmail,
                subjectLine: emailData.subject || "",
                receivedAt: emailData.created_at || event.created_at || null,
              },
              importContext: {
                householdId: owner.householdId,
                isPortfolio: owner.isPortfolio,
                accountId: owner.accountId,
              },
              ...(isDestinationAvailable
                ? {}
                : { destinationUnavailable: true }),
              savedCount: heldSavedCount,
              failedCount: 0,
              rejectedCount: rejectedItemCount,
              attachmentResults,
            },
          });
          const followup = buildFollowupEmail({
            senderEmail,
            subjectLine: emailData.subject || "",
            savedCount: heldSavedCount,
            duplicateCount: 0,
            failedCount: 0,
            rejectedCount: rejectedItemCount,
            transactions: heldItems
              .filter(({ requestKey }) => savedHeldRows.has(requestKey))
              .map(({ item }) => item),
            attachmentResults,
          });
          try {
            await sendInboundEmail({
              to: owner.defaultEmail,
              from: EMAIL_FROM,
              subject: followup.subject,
              html: followup.html,
              text: followup.text,
              localize: followup.localize,
              recipientUserId: owner.userId,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] follow-up email failed after finalization",
              sideEffectError,
            );
          }
          return jsonResponse({ success: true });
        }
        // One import event can have only one review (email_import_reviews is
        // unique per event, whatever its status), and a review holds at most
        // EMAIL_IMPORT_REVIEW_MAX_ITEMS. An import needing more is rejected
        // whole, before anything is saved or a review is created, so no
        // transaction is saved without the rest or silently left out. The
        // user is told how to proceed; a redelivery finds the event final.
        if (reviewCandidates.length > EMAIL_IMPORT_REVIEW_MAX_ITEMS) {
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "failed",
            errorText: "EMAIL_IMPORT_TOO_MANY_TO_REVIEW",
            result: {
              emailSummary: {
                providerEmailId: emailData.email_id,
                senderEmail,
                subjectLine: emailData.subject || "",
                receivedAt: emailData.created_at || event.created_at || null,
              },
              importContext: {
                householdId: owner.householdId,
                isPortfolio: owner.isPortfolio,
                accountId: owner.accountId,
              },
              ...(isDestinationAvailable
                ? {}
                : { destinationUnavailable: true }),
              savedCount: 0,
              alreadySavedCount: heldSavedCount,
              notImportedCount:
                uniqueAnalyzedItems.length +
                reviewCandidates.length -
                heldItems.length -
                heldSavedCount,
              maxReviewItems: EMAIL_IMPORT_REVIEW_MAX_ITEMS,
              attachmentResults,
            },
          });
          const unavailable = buildUnavailableEmail({
            senderEmail,
            reason: isDestinationAvailable
              ? importUnavailableReasons.tooManyToReview
              : importUnavailableReasons.tooManyToHold,
            alreadySavedCount: heldSavedCount,
          });
          try {
            await sendInboundEmail({
              to: owner.defaultEmail,
              from: EMAIL_FROM,
              subject: unavailable.subject,
              html: unavailable.html,
              text: unavailable.text,
              localize: unavailable.localize,
              recipientUserId: owner.userId,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] too-many-to-review email failed after finalization",
              sideEffectError,
            );
          }
          return jsonResponse({
            success: true,
            failed: true,
            reason: "EMAIL_IMPORT_TOO_MANY_TO_REVIEW",
          });
        }

        if (sortedAnalyzedItems.length === 0) {
          const eventResult = {
            emailSummary: {
              providerEmailId: emailData.email_id,
              senderEmail,
              subjectLine: emailData.subject || "",
              receivedAt: emailData.created_at || event.created_at || null,
            },
            importContext: {
              householdId: owner.householdId,
              isPortfolio: owner.isPortfolio,
              accountId: owner.accountId,
            },
            savedCount: 0,
            duplicateCount: 0,
            needsReviewCount: reviewCandidates.length,
            rejectedCount: rejectedItemCount,
            failedCount: 0,
            attachmentResults,
          };
          const review = await createInboundReview({
            supabase,
            eventId: leaseOwner.rowId,
            eventAttemptCount: leaseOwner.attemptCount,
            userId: owner.userId,
            eventResult,
            candidates: reviewCandidates,
          });
          if (!review)
            throw new Error("EMAIL_IMPORT_REVIEW_MISSING_CANDIDATES");
          if (heldItems.length > 0) {
            try {
              await recordHeldEmailImportReviewItems({
                supabase,
                reviewId: review.reviewId,
                items: heldItems.map(({ requestKey }) => ({
                  requestKey,
                  savedTransactionId: savedHeldRows.get(requestKey) ?? null,
                })),
              });
            } catch (error) {
              // Never hand out a review that could save an item twice.
              await releaseInboundReviewAfterDeliveryFailure({
                supabase,
                reviewId: review.reviewId,
                eventId: leaseOwner.rowId,
                eventAttemptCount: leaseOwner.attemptCount,
              });
              throw error;
            }
          }
          const email = buildImportReviewRequiredEmail({
            reviewUrl: `${APP_URL}/import-review/${review.reviewId}#${review.token}`,
            savedCount: 0,
            reviewCount: reviewCandidates.length,
            rejectedCount: rejectedItemCount,
            attachmentResults,
            ...(isSenderConfirmed ? {} : { unconfirmedSender: senderEmail }),
          });
          try {
            await sendInboundEmail({
              to: owner.defaultEmail,
              from: EMAIL_FROM,
              subject: email.subject,
              html: email.html,
              text: email.text,
              localize: email.localize,
              recipientUserId: owner.userId,
            });
          } catch (error) {
            await releaseInboundReviewAfterDeliveryFailure({
              supabase,
              reviewId: review.reviewId,
              eventId: leaseOwner.rowId,
              eventAttemptCount: leaseOwner.attemptCount,
            });
            // The email service reported the delivery failure.
            markInboundErrorReported(error);
            console.error("[resend-inbound-webhook] review delivery failed", {
              emailId: emailData.email_id,
              message: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
          try {
            await sendImportReviewRequiredNotification({
              supabase,
              owner,
              reviewId: review.reviewId,
              savedCount: 0,
              reviewCount: reviewCandidates.length,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] review notification failed",
              sideEffectError,
            );
          }
          return jsonResponse({ success: true, awaitingReview: true });
        }

        ensureSoftDeadline(processingStartedAtMs, "save_transactions");
        setStage("pre_save_heartbeat_start", {
          transactionCount: sortedAnalyzedItems.length,
        });
        await heartbeatInboundEvent({
          supabase,
          owner: leaseOwner,
          svixId,
          svixTimestamp,
        });
        setStage("pre_save_heartbeat_complete", {
          transactionCount: sortedAnalyzedItems.length,
        });

        setStage("save_transactions_start", {
          transactionCount: sortedAnalyzedItems.length,
        });
        const saveResult = await saveTransactionsBatchInternal(
          buildSyntheticRequest(),
          {
            debugTraceId: buildEmailImportDebugTraceId(emailData.email_id),
            userId: owner.userId,
            manualImportMode: true,
            skipSemanticDuplicates: true,
            ...(owner.householdId ? { householdId: owner.householdId } : {}),
            ...(owner.householdId ? { isPortfolio: owner.isPortfolio } : {}),
            transactions: sortedAnalyzedItems.map((item) => ({
              ...item,
              idempotencyKey: requestKeys.get(item),
            })) as any,
          },
        );
        setStage("save_transactions_complete", {
          resultCount: saveResult.results.length,
          succeeded: saveResult.summary.succeeded,
          failed: saveResult.summary.failed,
        });

        console.log("[resend-inbound-webhook] batch save result", {
          emailId: emailData.email_id,
          resultCount: saveResult.results.length,
          succeeded: saveResult.summary.succeeded,
          failed: saveResult.summary.failed,
          duplicateCount: saveResult.results.filter(
            (item) => item.duplicate === true,
          ).length,
        });

        // A replay of an item's own request key found the transaction an
        // earlier attempt of this same email saved (a retry after a partial
        // save): it is saved, not a duplicate of some other transaction.
        const isSavedResult = (item: {
          success?: boolean;
          duplicate?: boolean;
          duplicateKind?: string;
        }) =>
          item.success === true ||
          (item.duplicate === true && item.duplicateKind === "request");
        const duplicateCount = saveResult.results.filter(
          (item) => item.duplicate === true && !isSavedResult(item),
        ).length;
        const failedCount = saveResult.results.filter(
          (item) => item.success === false && item.duplicate !== true,
        ).length;
        if (failedCount > 0) {
          throw new RetryableInboundError("INCOMPLETE_EMAIL_IMPORT_BATCH_SAVE");
        }
        const savedCount = saveResult.results.filter(isSavedResult).length;
        const failureReasons = Array.from(
          new Set(
            saveResult.results
              .filter(
                (item) => item.success === false && item.duplicate !== true,
              )
              .map((item) => String(item.error || "").trim())
              .filter((reason) => reason.length > 0),
          ),
        );
        const savedTransactions = saveResult.results
          .filter(isSavedResult)
          .map((item) => sortedAnalyzedItems[item.index])
          .filter((item): item is Record<string, unknown> => item != null);
        const appTransactionsUrl = buildImportFollowupAppUrl(
          saveResult.results,
        );

        const followup = buildFollowupEmail({
          senderEmail,
          subjectLine: emailData.subject || "",
          savedCount,
          duplicateCount,
          failedCount,
          rejectedCount: rejectedItemCount,
          failureReasons,
          transactions: savedTransactions,
          attachmentResults,
          appTransactionsUrl,
        });
        const eventResult = {
          emailSummary: {
            providerEmailId: emailData.email_id,
            senderEmail,
            subjectLine: emailData.subject || "",
            recipients: Array.isArray(emailData.to) ? emailData.to : [],
            receivedAt: emailData.created_at || event.created_at || null,
          },
          importContext: {
            householdId: owner.householdId,
            isPortfolio: owner.isPortfolio,
            accountId: owner.accountId,
          },
          savedCount,
          duplicateCount,
          needsReviewCount: reviewCandidates.length,
          rejectedCount: rejectedItemCount,
          failedCount,
          failureReasons,
          attachmentResults,
        };
        const review =
          reviewCandidates.length > 0
            ? await createInboundReview({
                supabase,
                eventId: leaseOwner.rowId,
                eventAttemptCount: leaseOwner.attemptCount,
                userId: owner.userId,
                eventResult,
                candidates: reviewCandidates,
              })
            : null;
        if (reviewCandidates.length > 0 && !review) {
          throw new Error("EMAIL_IMPORT_REVIEW_MISSING_CANDIDATES");
        }
        setStage("finalize_processed_start", {
          savedCount,
          duplicateCount,
          failedCount,
        });
        if (reviewCandidates.length === 0) {
          await updateInboundEvent({
            supabase,
            owner: leaseOwner,
            userId: owner.userId,
            status: "processed",
            result: eventResult,
          });
        }
        setStage("finalize_processed_complete", {
          savedCount,
          duplicateCount,
          failedCount,
        });

        if (reviewCandidates.length > 0) {
          const email = buildImportReviewRequiredEmail({
            reviewUrl: `${APP_URL}/import-review/${review!.reviewId}#${
              review!.token
            }`,
            savedCount,
            reviewCount: reviewCandidates.length,
            rejectedCount: rejectedItemCount,
            attachmentResults,
          });
          try {
            await sendInboundEmail({
              to: owner.defaultEmail,
              from: EMAIL_FROM,
              subject: email.subject,
              html: email.html,
              text: email.text,
              localize: email.localize,
              recipientUserId: owner.userId,
            });
          } catch (error) {
            await releaseInboundReviewAfterDeliveryFailure({
              supabase,
              reviewId: review!.reviewId,
              eventId: leaseOwner.rowId,
              eventAttemptCount: leaseOwner.attemptCount,
            });
            // The email service reported the delivery failure.
            markInboundErrorReported(error);
            console.error("[resend-inbound-webhook] review delivery failed", {
              emailId: emailData.email_id,
              message: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
          try {
            await sendImportReviewRequiredNotification({
              supabase,
              owner,
              reviewId: review!.reviewId,
              savedCount,
              reviewCount: reviewCandidates.length,
            });
          } catch (sideEffectError) {
            console.error(
              "[resend-inbound-webhook] review notification failed",
              sideEffectError,
            );
          }
        }

        if (reviewCandidates.length === 0) {
          try {
            ensureSoftDeadline(processingStartedAtMs, "send_followup_email");
            setStage("send_followup_email_start");
            await sendInboundEmail({
              to: owner.defaultEmail,
              from: EMAIL_FROM,
              subject: followup.subject,
              html: followup.html,
              text: followup.text,
              localize: followup.localize,
              recipientUserId: owner.userId,
            });
            setStage("send_followup_email_complete");
          } catch (sideEffectError) {
            setStage("send_followup_email_error", {
              error:
                sideEffectError instanceof Error
                  ? sideEffectError.message
                  : String(sideEffectError),
            });
            console.error(
              "[resend-inbound-webhook] follow-up email failed after finalization",
              sideEffectError,
            );
          }
        }

        if (reviewCandidates.length === 0) {
          try {
            ensureSoftDeadline(processingStartedAtMs, "push_notification");
            setStage("push_notification_start");
            await sendImportProcessedNotification({
              supabase,
              owner,
              senderEmail,
              savedCount,
              isIncomplete:
                rejectedItemCount > 0 ||
                attachmentResults.some(({ success }) => !success),
              deepLink: appTransactionsUrl,
            });
            setStage("push_notification_complete");
          } catch (sideEffectError) {
            setStage("push_notification_error", {
              error:
                sideEffectError instanceof Error
                  ? sideEffectError.message
                  : String(sideEffectError),
            });
            console.error(
              "[resend-inbound-webhook] push notification failed after finalization",
              sideEffectError,
            );
          }
        }

        return jsonResponse({
          success: true,
          data: {
            savedCount,
            duplicateCount,
            failedCount,
          },
        });
      } catch (error) {
        const failedStage = currentStage;
        setStage("background_error", {
          error: error instanceof Error ? error.message : String(error),
        });
        console.error("[resend-inbound-webhook] failed", error);
        if (
          !(
            error &&
            typeof error === "object" &&
            reportedInboundErrors.has(error)
          )
        ) {
          const retryableFailure = isRetryableAttachmentError(error);
          const incompleteSave =
            error instanceof Error &&
            error.message === "INCOMPLETE_EMAIL_IMPORT_BATCH_SAVE";
          // Resend redelivers the email. A transient failure is a warning
          // until it repeats; a partly stored batch or a defect is an error.
          await reportEdgeFunctionError({
            functionName: "resend-inbound-webhook",
            error,
            severity: retryableFailure && !incompleteSave ? "warning" : "error",
            code: incompleteSave
              ? "EMAIL_IMPORT_BATCH_SAVE_INCOMPLETE"
              : retryableFailure
                ? "EMAIL_IMPORT_RETRYABLE_FAILURE"
                : "EMAIL_IMPORT_PROCESSING_FAILED",
            phase: failedStage,
            retryable: true,
            recovery: "retrying",
            persistence: "unknown",
            userId: deliveryUserId,
            context: {
              providerEmailId: emailData.email_id,
              attemptCount: leaseOwner.attemptCount,
            },
          });
        }
        try {
          await markInboundEventRetryableFailure({
            supabase,
            owner: leaseOwner,
            userId: deliveryUserId,
            errorText: error instanceof Error ? error.message : String(error),
          });
        } catch (updateError) {
          console.error(
            "[resend-inbound-webhook] failed to mark retryable failure",
            updateError,
          );
        }
        return errorResponse(
          "Failed to process inbound email",
          500,
          "SERVER_ERROR",
        );
      } finally {
        clearInterval(heartbeat);
        console.log("[resend-inbound-webhook] background processing finished", {
          emailId: emailData.email_id,
          finalStage: currentStage,
          elapsedMs: Date.now() - backgroundStartedAtMs,
          attemptCount: leaseOwner.attemptCount,
        });
      }
    })();

    scheduleBackgroundTask(
      processingPromise,
      `email-import:${emailData.email_id}`,
    );

    const response = await processingPromise;
    if (response.status >= 400) deliveryFailed = true;
    deliveryResults.push(await response.json());
    console.log("[resend-inbound-webhook] completed account delivery", {
      emailId: emailData.email_id,
      rowId: leaseOwner.rowId,
      attemptCount: leaseOwner.attemptCount,
      recovered: claim.recovered,
    });
  }
  // Why none of several accounts imports the email, the first that applies.
  const refusals = [
    ["SUBSCRIPTION_REQUIRED", importUnavailableReasons.subscriptionRequired],
    ["AI_PROCESSING_OFF", importUnavailableReasons.aiProcessingOff],
    ["EMAIL_IMPORT_DISABLED", importUnavailableReasons.importDisabled],
  ] as const;
  if (
    !deliveryFailed &&
    deliveryResults.length > 1 &&
    deliveryResults.every(
      (result) =>
        result.ignored === true &&
        refusals.some(([reason]) => reason === result.reason),
    )
  ) {
    const [, reason] = refusals.find(([reason]) =>
      deliveryResults.some((result) => result.reason === reason),
    )!;
    const unavailable = buildUnavailableEmail({ senderEmail, reason });
    await sendInboundEmail({
      to: senderEmail,
      from: EMAIL_FROM,
      subject: unavailable.subject,
      html: unavailable.html,
      text: unavailable.text,
      localize: unavailable.localize,
    });
  }
  // Each failed delivery reported its own cause; one still in progress
  // elsewhere is expected and Resend redelivers it.
  return markEdgeErrorReported(
    jsonResponse(
      { success: !deliveryFailed, deliveries: deliveryResults },
      deliveryFailed ? 503 : 200,
    ),
  );
}

if (import.meta.main) {
  Deno.serve(
    withEdgeErrorReporting(
      "resend-inbound-webhook",
      handleResendInboundWebhook,
    ),
  );
}
