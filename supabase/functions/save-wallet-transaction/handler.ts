import { SAVED_NOT_ACCESSIBLE } from "../shared/saved-not-accessible.ts";
import { notifyHouseholdTransactionMembers } from "../shared/household-expense-notifications.ts";
/**
 * Supabase Edge Function: save-wallet-transaction
 *
 * Single backend for automatic transaction capture from:
 *   - iOS Apple Wallet (via Shortcuts + App Intents)
 *   - iOS notification automation
 *   - Android notification listener
 *
 * Responsibilities:
 *   1. Authenticate caller (JWT or internal secret)
 *   2. Validate + normalize payload
 *   3. Deduplicate: one payment reported by several channels, in two
 *      currencies, or by two kinds of notice from one app is saved once
 *   4. Categorize via Gemini AI (same approach as analyze-expense)
 *   5. Resolve category using the SAME pipeline as analyze-expense
 *   6. Resolve merchant identity using the SAME pipeline as analyze-expense
 *   7. Save expense row
 *   8. Handle household splits when applicable
 *   9. Apply saved category preferences to future captures
 *  10. Return saved row or duplicate result
 */

import { corsHeaders } from "../shared/cors.ts";
import { runWithTimeout } from "../shared/async-timeout.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { validateCurrency } from "../shared/currency-validator.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { reportVertexAiFailure } from "../shared/report-vertex-ai-failure.ts";
import { normalizeNotificationCounterparty } from "../shared/notification-capture-identity.ts";
import {
  ensureUserCategory,
  fetchCategoryRemapTarget,
  fetchConfirmedCategoryForDescription,
  fetchUserCategoryRemaps,
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  mergeAllowedCategories,
  normalizeStoredUserCategory,
} from "../shared/user-categories.ts";
import {
  isGenericAiCategory,
  type PastCategoryChoice,
} from "../shared/ai-category-policy.ts";
import { classifyTransactionCategories } from "../shared/ai-category-classifier.ts";
import {
  sanitizeCategoryName,
  WALLET_CAPTURE_PLACEHOLDER_DESCRIPTION,
} from "../shared/category-colors.ts";
import {
  isCategoryResolverEnabledFor,
  resolveTransactionCategory,
} from "../shared/category-resolver.ts";
import { assertAccountInScope, getAccountOrNull } from "../shared/accounts.ts";
import {
  buildHouseholdSplitRecords,
  createHouseholdTransactionWithSplit,
  fetchHouseholdAutoSplitSettings,
  type HouseholdAutoSplitSettings,
  type HouseholdMemberRow,
  resolveEffectiveSplit,
} from "../shared/household-auto-split.ts";
import {
  buildLegacyWalletCaptureIdempotencyKey,
  buildWalletCaptureIdempotencyKey,
  explicitWalletCaptureIdempotencyKey,
  getLocalYyyyMmDdInTimeZone,
  aiCurrencyEvidenceMarker,
  hasAmbiguousWalletCaptureCurrencyEvidence,
  isAiCurrencyMarkerContextValid,
  trustedCurrencyEvidenceType,
  isAiUserPreferredCurrencyContextValid,
  isNotificationCaptureSource,
  isWalletCaptureIdempotencyClaimStale,
  normalizeWalletCaptureRecurrenceRule,
  normalizeWalletCaptureReportKind,
  normalizeWalletCaptureSource,
  resolveStrongWalletCaptureCurrencyEvidence,
  resolveWalletCaptureCurrency,
  findCaptureSavedUnderLegacyKey,
  isCaptureStoredInSpace,
  isTransactionInSpace,
  resolveWalletCaptureDefaultAccount,
  resolveWalletCaptureOriginalAmount,
  resolveWalletCaptureScope,
  resolveWalletTransactionCurrency,
  resolveWalletTransactionDate,
  resolveWalletTransactionMerchant,
  resolveWalletTransactionPackageName,
  unavailableCaptureWallet,
  usesAiAccountCurrencyContext,
  usesAiUserPreferredCurrency,
} from "../shared/wallet-capture.ts";
import {
  createVertexGenerativeAI,
  getVertexAiConfigFromEnv,
} from "../shared/vertex-ai-chat.ts";
import { normalizePreferredCurrency } from "../shared/user-preferred-currency.ts";
import { type AnalyzedMerchantIdentity } from "../shared/merchant-analysis.ts";
import { enrichSourceVerifiedMerchantItems } from "../shared/merchant-source-verification.ts";
import { merchantAutoResolutionPatch } from "../shared/merchant-auto-resolution-policy.ts";
import {
  hasPlusEntitlement,
  jsonSubscriptionRequired,
  loadLatestSubscriptionForUser,
} from "../shared/plus-entitlement.ts";
import { queueCapturePlusRequiredNotification } from "../shared/capture-plus-notification.ts";
import { sendWalletPocketNotificationBestEffort } from "../shared/wallet-pocket-notification.ts";
import { GEMINI_MODEL_FALLBACKS } from "../shared/gemini-models.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

// ─── Constants ──────────────────────────────────────────────────────────────

const VALID_CAPTURE_SOURCES = new Set([
  "ios_wallet_shortcut",
  "ios_notification_shortcut",
  "android_notification_listener",
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const IDEMPOTENCY_PROCESSING_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_KEY_TTL_HOURS = 24;
const GEMINI_CATEGORIZATION_MODELS = GEMINI_MODEL_FALLBACKS;
const WALLET_CATEGORIZATION_TIMEOUT_MS = 6_000;
const WALLET_CATEGORIZATION_HEDGE_DELAY_MS = 1_500;

type GenerativeAIClient = ReturnType<typeof createVertexGenerativeAI>;
const readRuntimeEnv = (name: string): string | null => {
  const env = (
    globalThis as {
      Deno?: { env?: { get?: (key: string) => string | undefined } };
    }
  ).Deno?.env;
  if (!env?.get) return null;
  return env.get(name) ?? null;
};

// ─── Types ──────────────────────────────────────────────────────────────────

interface TransactionPayload {
  merchantName?: string | null;
  merchantEntityType?: "organization" | "person" | "unknown" | null;
  merchantSourceText?: string | null;
  rawMerchant?: string | null;
  type?: string | null;
  amount: number;
  currency?: string | null;
  currencyCode?: string | null;
  date?: string | null;
  transactionDate?: string | null;
  cardLabel?: string | null;
  network?: string | null;
  note?: string | null;
  externalSourceId?: string | null;
  packageName?: string | null;
  sourcePackage?: string | null;
  notificationKey?: string | null;
  notificationPostTime?: string | null;
  sourceAppLabel?: string | null;
  accountCurrency?: string | null;
  currencyEvidenceRaw?: string | null;
  currencyEvidenceType?: string | null;
  currencyAmbiguous?: boolean | null;
  /**
   * The same payment in the merchant's currency, when the notice states it
   * beside the amount charged to the account (`amount`).
   */
  originalAmount?: number | null;
  originalCurrency?: string | null;
  /** What the notice is about; see WALLET_CAPTURE_REPORT_KINDS. */
  reportKind?: string | null;
  categoryHint?: string | null;
  categoryHintModel?: string | null;
  categoryHintVerified?: boolean;
  isRecurring?: boolean | null;
  recurrenceRule?: {
    frequency?: string | null;
    anchor_date?: string | null;
    end_date?: string | null;
    interval?: number | null;
  } | null;
}

interface RequestBody {
  captureSource: string;
  userId?: string | null;
  householdId?: string | null;
  isPortfolio?: boolean;
  accountId?: string | null;
  accountCurrency?: string | null;
  idempotencyKey?: string | null;
  clientCreatedAt?: string | null;
  suppressNotification?: boolean;
  transaction: TransactionPayload;
}

interface WalletCaptureIdempotencyRow {
  id: string;
  result?: Record<string, unknown> | null;
  created_at?: string | null;
}

interface WalletCaptureClaimResult {
  status: "claimed" | "cached" | "processing";
  claimId?: string;
  cachedResponse?: Record<string, unknown>;
}

interface WalletCaptureEventClaimResult {
  status: "claimed" | "duplicate" | "processing";
  claimId?: string;
  duplicateResponse?: Record<string, unknown>;
  /**
   * The exchange rate contradicts the stated original amount: it is not
   * stored on the transaction unless another report confirms it.
   */
  originalAmountUnconfirmed?: boolean;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

function truncateForLog(
  value: string | null | undefined,
  maxLength = 160,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength)}...`;
}

function trimmedLength(value: unknown): number | null {
  return typeof value === "string" ? value.trim().length : null;
}

function hasTrimmedText(value: unknown): boolean {
  return (trimmedLength(value) ?? 0) > 0;
}

function buildWalletCaptureRequestLogContext(
  req: Request,
  body: RequestBody,
): Record<string, unknown> {
  const tx =
    body?.transaction && typeof body.transaction === "object"
      ? body.transaction
      : null;

  const safeHeaders = Object.fromEntries(
    [
      "content-type",
      "user-agent",
      "x-client-platform",
      "x-client-version",
      "x-request-id",
      "cf-ray",
    ]
      .map((key) => [key, req.headers.get(key)] as const)
      .filter(([, value]) => typeof value === "string" && value.length > 0),
  );

  const captureSource = normalizeWalletCaptureSource(body?.captureSource);
  if (isNotificationCaptureSource(captureSource)) {
    const bodyRecord = body as unknown as Record<string, unknown>;
    const transactionRecord = tx as unknown as Record<string, unknown> | null;
    return {
      captureSource,
      redacted: true,
      bodyKeys: Object.keys(bodyRecord).sort(),
      transactionKeys: transactionRecord
        ? Object.keys(transactionRecord).sort()
        : [],
      hasUserId: hasTrimmedText(body.userId),
      hasHouseholdId: hasTrimmedText(body.householdId),
      hasAccountId: hasTrimmedText(body.accountId),
      hasIdempotencyKey: hasTrimmedText(body.idempotencyKey),
      hasClientCreatedAt: hasTrimmedText(body.clientCreatedAt),
      isPortfolio: body?.isPortfolio === true,
      headers: safeHeaders,
      transaction: tx
        ? {
            type: truncateForLog(tx.type ?? null, 16),
            amountType: typeof tx.amount,
            amountIsFinite:
              typeof tx.amount === "number" && Number.isFinite(tx.amount),
            currency: truncateForLog(resolveWalletTransactionCurrency(tx), 12),
            currencyAmbiguous: tx.currencyAmbiguous === true,
            hasAccountSelection: Boolean(body.accountId),
            merchantNameLength: trimmedLength(tx.merchantName),
            rawMerchantLength: trimmedLength(tx.rawMerchant),
            noteLength: trimmedLength(tx.note),
            hasPackageName: hasTrimmedText(
              resolveWalletTransactionPackageName(tx),
            ),
            hasNotificationKey: hasTrimmedText(tx.notificationKey),
            hasNotificationPostTime: hasTrimmedText(tx.notificationPostTime),
            hasSourceAppLabel: hasTrimmedText(tx.sourceAppLabel),
            hasCategoryHint: hasTrimmedText(tx.categoryHint),
            hasRecurrenceRule: tx.recurrenceRule != null,
          }
        : null,
    };
  }

  return {
    captureSource: captureSource ?? body?.captureSource ?? null,
    userId: truncateForLog(body?.userId ?? null, 80),
    householdId: truncateForLog(body?.householdId ?? null, 80),
    isPortfolio: body?.isPortfolio === true,
    clientCreatedAt: body?.clientCreatedAt ?? null,
    idempotencyKey: truncateForLog(body?.idempotencyKey ?? null, 120),
    headers: safeHeaders,
    transaction: tx
      ? {
          type: truncateForLog(tx.type ?? null, 16),
          amount: typeof tx.amount === "number" ? tx.amount : null,
          currency: truncateForLog(resolveWalletTransactionCurrency(tx), 12),
          accountCurrency: truncateForLog(tx.accountCurrency ?? null, 12),
          currencyEvidenceRaw: truncateForLog(
            tx.currencyEvidenceRaw ?? null,
            32,
          ),
          currencyEvidenceType: truncateForLog(
            tx.currencyEvidenceType ?? null,
            32,
          ),
          currencyAmbiguous: tx.currencyAmbiguous === true,
          date: truncateForLog(resolveWalletTransactionDate(tx), 32),
          merchantName: truncateForLog(tx.merchantName ?? null, 120),
          rawMerchant: truncateForLog(tx.rawMerchant ?? null, 120),
          note: truncateForLog(tx.note ?? null, 200),
          cardLabel: truncateForLog(tx.cardLabel ?? null, 80),
          packageName: truncateForLog(
            resolveWalletTransactionPackageName(tx),
            160,
          ),
          externalSourceId: truncateForLog(tx.externalSourceId ?? null, 120),
          notificationKey: truncateForLog(tx.notificationKey ?? null, 160),
          notificationPostTime: truncateForLog(
            tx.notificationPostTime ?? null,
            80,
          ),
          sourceAppLabel: truncateForLog(tx.sourceAppLabel ?? null, 120),
        }
      : null,
  };
}

function logWalletCaptureValidationFailure(
  reason: string,
  requestContext: Record<string, unknown> | null,
  details?: Record<string, unknown>,
): void {
  console.warn("[save-wallet-transaction] Validation failed", {
    reason,
    ...(details && requestContext?.redacted !== true ? { details } : {}),
    ...(requestContext ? { request: requestContext } : {}),
  });
}

function errorResponse(message: string, status = 400, code?: string): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: message,
      code: code ?? "VALIDATION_ERROR",
    }),
    {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function successResponse(
  body: Record<string, unknown>,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Build a deterministic description string for the expense `raw_text` column.
 * Falls back through available text fields so we always store something useful.
 */
function buildDescription(tx: TransactionPayload): string {
  const parts: string[] = [];

  const merchant = resolveWalletTransactionMerchant(tx);
  if (merchant) parts.push(merchant);

  if (tx.note && tx.note.trim()) parts.push(tx.note.trim());

  if (parts.length === 0) return WALLET_CAPTURE_PLACEHOLDER_DESCRIPTION;
  return parts.join(" – ");
}

function extractCalendarDatePrefix(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return normalizeCalendarDateString(trimmed);
}

async function storeWalletCaptureIdempotencyResult(
  supabase: any,
  claimId: string,
  key: string,
  userId: string,
  result: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const expiresAt = new Date(
    Date.now() + IDEMPOTENCY_KEY_TTL_HOURS * 60 * 60 * 1000,
  ).toISOString();

  const { data, error } = await supabase
    .from("idempotency_keys")
    .update({ result, expires_at: expiresAt })
    .eq("id", claimId)
    .is("result", null)
    .select("result")
    .maybeSingle();

  if (!error && data?.result) {
    return data.result as Record<string, unknown>;
  }

  if (error) {
    console.error(
      "[save-wallet-transaction] Failed to persist idempotency result:",
      error,
    );
  }

  const existing = await readWalletCaptureIdempotencyRow(supabase, key, userId);
  if (existing?.result) {
    return existing.result;
  }

  return result;
}

function buildDuplicateWalletCaptureResponse(
  cached: Record<string, unknown>,
  captureSource: string,
): Record<string, unknown> {
  const cachedMeta =
    cached["meta"] && typeof cached["meta"] === "object"
      ? (cached["meta"] as Record<string, unknown>)
      : {};

  return {
    ...cached,
    success: true,
    duplicate: true,
    meta: {
      ...cachedMeta,
      captureSource,
      deduplicatedAt: new Date().toISOString(),
    },
  };
}

async function readWalletCaptureIdempotencyRow(
  supabase: any,
  key: string,
  userId: string,
): Promise<WalletCaptureIdempotencyRow | null> {
  const { data, error } = await supabase
    .from("idempotency_keys")
    .select("id, result, created_at")
    .eq("key", key)
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  return {
    id: data.id as string,
    result: (data.result ?? null) as Record<string, unknown> | null,
    created_at: data.created_at as string | null,
  };
}

async function releaseWalletCaptureIdempotencyClaim(
  supabase: any,
  claimId: string | null,
): Promise<void> {
  if (!claimId) return;

  const { error } = await supabase
    .from("idempotency_keys")
    .delete()
    .eq("id", claimId)
    .is("result", null);

  if (error) {
    console.error(
      "[save-wallet-transaction] Failed to release idempotency claim:",
      error,
    );
  }
}

async function claimWalletCaptureIdempotencyKey(
  supabase: any,
  key: string,
  captureSource: string,
  userId: string,
  allowStaleTakeover = true,
): Promise<WalletCaptureClaimResult> {
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + IDEMPOTENCY_PROCESSING_TTL_MS,
  ).toISOString();

  const { data, error } = await supabase
    .from("idempotency_keys")
    .insert({
      key,
      user_id: userId,
      result: null,
      created_at: now.toISOString(),
      expires_at: expiresAt,
    })
    .select("id")
    .single();

  if (!error && data?.id) {
    return {
      status: "claimed",
      claimId: data.id as string,
    };
  }

  if (error?.code !== "23505") {
    throw error ?? new Error("Failed to claim idempotency key");
  }

  const existing = await readWalletCaptureIdempotencyRow(supabase, key, userId);
  if (existing?.result) {
    return {
      status: "cached",
      cachedResponse: buildDuplicateWalletCaptureResponse(
        existing.result,
        captureSource,
      ),
    };
  }

  if (
    allowStaleTakeover &&
    existing?.id &&
    isWalletCaptureIdempotencyClaimStale(
      existing.created_at,
      Date.now(),
      IDEMPOTENCY_PROCESSING_TTL_MS,
    )
  ) {
    const { error: deleteError } = await supabase
      .from("idempotency_keys")
      .delete()
      .eq("id", existing.id)
      .is("result", null);

    if (!deleteError) {
      return claimWalletCaptureIdempotencyKey(
        supabase,
        key,
        captureSource,
        userId,
        false,
      );
    }
  }

  return { status: "processing" };
}

function normalizeWalletCaptureMerchantKey(value: string): string {
  return normalizeNotificationCounterparty(value);
}

function buildWalletCaptureScopeKey(
  householdId: string | null,
  isPortfolio: boolean,
): string {
  return householdId
    ? `${householdId}:${isPortfolio ? "portfolio" : "household"}`
    : "personal";
}

function parseOptionalDate(value: string | null | undefined): Date | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function resolveWalletCapturePostedAt(
  tx: TransactionPayload,
  clientCreatedAt: string | null | undefined,
): Date | null {
  return (
    parseOptionalDate(tx.notificationPostTime) ??
    parseOptionalDate(clientCreatedAt)
  );
}

function buildAndroidLogicalFingerprint(params: {
  userId: string;
  scopeKey: string;
  accountId: string | null;
  transactionType: "expense" | "income";
  amountCents: number;
  currency: string;
  date: string;
  merchantKey: string;
}): string {
  return [
    "android_wallet_capture",
    params.userId,
    params.scopeKey,
    params.accountId ?? "no-account",
    params.transactionType,
    String(params.amountCents),
    params.currency,
    params.date,
    params.merchantKey,
  ].join("|");
}

function buildServerScopedAndroidIdempotencyKey(params: {
  explicitKey?: string | null;
  userId: string;
}): string | null {
  const explicitKey = (params.explicitKey ?? "").trim();
  if (!explicitKey) return null;
  return ["wallet_capture", "android", params.userId, explicitKey].join("|");
}

function buildWalletLogicalDuplicateResponse(
  row: Record<string, unknown>,
  captureSource: string,
): Record<string, unknown> | null {
  const expenseId = typeof row.expenseId === "string" ? row.expenseId : null;
  if (!expenseId) return null;

  const amountCents = Number(row.amountCents);
  const currency = typeof row.currency === "string" ? row.currency : null;
  const category = typeof row.category === "string" ? row.category : "other";
  const reason =
    typeof row.reason === "string" ? row.reason : "wallet_capture_duplicate";

  return {
    success: true,
    duplicate: true,
    data: {
      id: expenseId,
      category,
      amount_cents: Number.isFinite(amountCents) ? amountCents : null,
      currency,
    },
    meta: {
      captureSource,
      resolvedCategory: category,
      deduplicatedAt: new Date().toISOString(),
      deduplicationReason: reason,
    },
  };
}

async function claimWalletCaptureEvent(params: {
  supabase: any;
  userId: string;
  /** The destination the device asked for, also when it is gone. */
  scopeKey: string;
  householdId: string | null;
  isPortfolio: boolean;
  accountId: string | null;
  captureSource: string;
  sourcePackage: string | null;
  sourceAppLabel: string | null;
  exactEventKey: string;
  transactionType: "expense" | "income";
  merchantDisplay: string;
  amountCents: number;
  currency: string;
  date: string;
  notificationPostedAt: Date | null;
  crossSourceMatchEligible: boolean;
  currencyEvidenceRaw: string | null;
  currencyEvidenceType: string | null;
  currencyAmbiguous: boolean;
  originalAmountCents: number | null;
  originalCurrency: string | null;
  reportKind: string | null;
}): Promise<WalletCaptureEventClaimResult> {
  const { scopeKey } = params;
  const merchantKey = normalizeWalletCaptureMerchantKey(params.merchantDisplay);
  const logicalFingerprint = buildAndroidLogicalFingerprint({
    userId: params.userId,
    scopeKey,
    accountId: params.accountId,
    transactionType: params.transactionType,
    amountCents: params.amountCents,
    currency: params.currency,
    date: params.date,
    merchantKey,
  });

  const baseRpcArgs = {
    p_user_id: params.userId,
    p_scope_key: scopeKey,
    p_household_id: params.householdId,
    p_is_portfolio: params.isPortfolio,
    p_account_id: params.accountId,
    p_capture_source: params.captureSource,
    p_source_package: params.sourcePackage,
    p_source_app_label: params.sourceAppLabel,
    p_exact_event_key: params.exactEventKey,
    p_logical_fingerprint: logicalFingerprint,
    p_merchant_key: merchantKey || null,
    p_transaction_type: params.transactionType,
    p_amount_cents: params.amountCents,
    p_currency: params.currency,
    p_transaction_date: params.date,
    p_notification_posted_at:
      params.notificationPostedAt?.toISOString() ?? null,
  };

  // Deploy the v3 migration first. Failure is retryable; never bypass the
  // cross-source claim by falling back to a less restrictive RPC.
  const { data, error } = await params.supabase.rpc(
    "claim_wallet_capture_event_v3",
    {
      ...baseRpcArgs,
      p_currency_evidence_raw: params.currencyEvidenceRaw,
      p_currency_evidence_type: params.currencyEvidenceType,
      p_currency_is_ambiguous: params.currencyAmbiguous,
      p_cross_source_match_eligible: params.crossSourceMatchEligible,
      p_original_amount_cents: params.originalAmountCents,
      p_original_currency: params.originalCurrency,
      p_report_kind: params.reportKind,
    },
  );

  if (error) {
    throw new Error(`WALLET_CAPTURE_DEDUP_FAILED:${error.message}`);
  }

  const claim =
    data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const status = typeof claim.status === "string" ? claim.status : null;
  const claimId =
    typeof claim.claimId === "string" ? claim.claimId : undefined;

  if (status === "duplicate") {
    // A transaction split between Space members takes the charged amount in a
    // step of its own, which rewrites it together with the members' shares.
    // The transaction then carries this report's amount.
    const appliedToSplit =
      claim.chargedAmountDeferred === true &&
      (await applyChargedAmountToSplitCapture(params.supabase, claimId));
    const result = appliedToSplit
      ? {
          ...claim,
          amountCents: params.amountCents,
          currency: params.currency,
        }
      : claim;
    // Bounded codes only: which evidence joined this report to a saved payment.
    console.info("[save-wallet-transaction] capture outcome", {
      captureSource: params.captureSource,
      outcome: "merged",
      reason: typeof result.reason === "string" ? result.reason : null,
      evidence: typeof result.evidence === "string" ? result.evidence : null,
      chargedAmountApplied:
        result.chargedAmountApplied === true || appliedToSplit,
    });
    return {
      status: "duplicate",
      claimId,
      duplicateResponse:
        buildWalletLogicalDuplicateResponse(result, params.captureSource) ??
        undefined,
    };
  }

  if (status === "processing") {
    return { status: "processing", claimId };
  }

  if (status === "claimed" && claimId) {
    return {
      status: "claimed",
      claimId,
      originalAmountUnconfirmed: claim.originalAmountUnconfirmed === true,
    };
  }

  throw new Error("WALLET_CAPTURE_DEDUP_INVALID_RESPONSE");
}

/**
 * True when the database corrected the transaction; false when it declined
 * for good (the transaction changed since capture, or its split has
 * settlement activity) and the transaction stays as the first report saved
 * it. A call that fails is not an answer: it throws, so the capture is
 * answered as a retryable failure with nothing cached, and the claim offers
 * the correction again to the retry.
 */
async function applyChargedAmountToSplitCapture(
  supabase: any,
  claimId: string | undefined,
): Promise<boolean> {
  if (!claimId) return false;
  const { data, error } = await supabase.rpc(
    "apply_wallet_capture_charged_amount_to_split_v1",
    { p_claim_id: claimId },
  );
  if (error) {
    throw new Error(`WALLET_CAPTURE_SPLIT_CORRECTION_FAILED:${error.message}`);
  }
  return data === true;
}

async function finalizeWalletCaptureEvent(
  supabase: any,
  claimId: string | null,
  expenseId: string,
  result: Record<string, unknown>,
): Promise<void> {
  if (!claimId) return;
  const { error } = await supabase.rpc(
    "finalize_android_wallet_capture_event",
    {
      p_claim_id: claimId,
      p_expense_id: expenseId,
      p_result: result,
    },
  );
  if (error) {
    console.error(
      "[save-wallet-transaction] Failed to finalize wallet capture event:",
      error,
    );
  }
}

async function releaseWalletCaptureEvent(
  supabase: any,
  claimId: string | null,
  errorText: string,
): Promise<void> {
  if (!claimId) return;
  const { error } = await supabase.rpc("release_android_wallet_capture_event", {
    p_claim_id: claimId,
    p_error: errorText,
  });
  if (error) {
    console.error(
      "[save-wallet-transaction] Failed to release wallet capture event:",
      error,
    );
  }
}

/**
 * Reports a server failure answered with 5xx before anything was stored. The
 * device retries the capture with the same idempotency key.
 */
function reportCaptureServerFailure(params: {
  error: unknown;
  code: string;
  phase: string;
  userId: string | null;
  captureSource: string | null;
  severity?: "warning" | "error";
}): Promise<boolean> {
  return reportEdgeFunctionError({
    functionName: "save-wallet-transaction",
    error: params.error,
    severity: params.severity ?? "error",
    code: params.code,
    phase: params.phase,
    retryable: true,
    persistence: "not_persisted",
    userId: params.userId,
    context: { captureSource: params.captureSource },
  });
}

function requireWalletCaptureClaimId(claimId: string | null): string {
  if (!claimId) {
    throw new Error("Missing idempotency claim id");
  }
  return claimId;
}

/**
 * Work the answer does not wait for. It must handle its own failures. A
 * runtime that cannot stay alive after the answer finishes the work first.
 */
async function finishAfterAnswer(work: Promise<unknown>): Promise<void> {
  const runtime = (
    globalThis as {
      EdgeRuntime?: { waitUntil: (task: Promise<unknown>) => void };
    }
  ).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(work);
  else await work;
}

// ─── Merchant identity ──────────────────────────────────────────────────────

/**
 * The canonical identity (logo) of the capture's explicit merchant, or null.
 * Notification/statement text remains raw evidence and must never be sent to
 * merchant discovery as a guessed business name. A failure is no identity.
 */
async function identifyCaptureMerchant(params: {
  supabase: any;
  userId: string;
  tx: TransactionPayload;
  merchant: string;
  isNotificationCapture: boolean;
  captureSource: string;
  transactionType: "expense" | "income";
  currency: string;
  date: string;
  preferredTimezone: string | null;
  deadlineAt: number;
}): Promise<AnalyzedMerchantIdentity | null> {
  const { tx, isNotificationCapture, captureSource } = params;
  try {
    const sourceText = isNotificationCapture
      ? (tx.merchantSourceText ?? "")
      : [tx.merchantName, tx.rawMerchant, tx.note]
          .filter((value) => typeof value === "string" && value.trim())
          .join("\n");
    const [analyzed] = await enrichSourceVerifiedMerchantItems({
      deadlineAt: params.deadlineAt,
      body: { text: sourceText },
      items: [
        {
          merchant: params.merchant,
          amount: tx.amount,
          currency: params.currency,
          date: params.date,
          type: params.transactionType,
        },
      ],
      merchantContext: {
        supabase: params.supabase,
        userId: params.userId,
        logoDevSecretKey: readRuntimeEnv("LOGO_DEV_SECRET_KEY") ?? "",
        preferredTimezone: params.preferredTimezone ?? undefined,
        autoResolveCandidates: true,
      },
    });
    const merchantId = sanitizeUuid(
      typeof analyzed.merchant_id === "string" ? analyzed.merchant_id : null,
    );
    if (!merchantId || analyzed.merchant_auto_resolution_blocked === true) {
      return null;
    }
    return {
      merchantId,
      merchantDomain:
        typeof analyzed.merchant_domain === "string"
          ? analyzed.merchant_domain
          : null,
      merchantStructuredName:
        typeof analyzed.merchant_structured_name === "string"
          ? analyzed.merchant_structured_name
          : null,
      merchantResolutionSource:
        typeof analyzed.merchant_resolution_source === "string"
          ? analyzed.merchant_resolution_source
          : null,
    };
  } catch (_) {
    console.warn(
      "[save-wallet-transaction] Optional merchant enrichment failed; continuing without canonical identity",
      isNotificationCapture
        ? { captureSource, redacted: true }
        : { captureSource },
    );
    return null;
  }
}

/**
 * Gives a saved capture the identity that was not known yet when it was
 * saved. Only while the transaction is as it was saved: one whose merchant
 * was edited, that has an identity by now or that was deleted stays as it is.
 * The database lifts the capture's abstention together with this change.
 */
async function addMerchantIdentity(params: {
  supabase: any;
  userId: string;
  expenseId: string;
  merchant: string;
  identity: AnalyzedMerchantIdentity;
  structuredName: string;
  captureSource: string;
}): Promise<void> {
  try {
    const { error } = await params.supabase
      .from("expenses")
      .update({
        merchant_id: params.identity.merchantId,
        merchant_structured_name: params.structuredName,
        updated_at: new Date().toISOString(),
      })
      .eq("id", params.expenseId)
      .eq("user_id", params.userId)
      .eq("merchant", params.merchant)
      .eq("user_overrides->>merchant_auto_resolution_blocked", "true")
      .is("merchant_id", null)
      .is("deleted_at", null);
    if (error) throw error;
  } catch (_) {
    console.warn(
      "[save-wallet-transaction] Optional merchant identity not stored; capture remains saved",
      { captureSource: params.captureSource },
    );
  }
}

// ─── Shared semantic category classification ──────────────────────────────

/**
 * Use Gemini AI to categorize a single wallet transaction.
 * Uses the same classifier as text and document analysis.
 *
 * Retain a usable hint on failure, but distinguish that fallback from a
 * reviewed category which can activate a category-wide rule.
 */
async function categorizeWithAI(params: {
  genAI?: GenerativeAIClient | null;
  /** Counted (hashed) as the affected user of a degraded categorization. */
  userId?: string | null;
  merchantName: string;
  transactionType: "expense" | "income";
  amount: number;
  currency: string;
  date: string;
  note?: string | null;
  expenseCategories: string[];
  incomeCategories: string[];
  captureId?: string | null;
  initialCategory?: string | null;
  initialCategoryModel?: string | null;
  sourceText?: string;
  /** The user's matching past choices. Omitted: the request is as today. */
  userChoices?: PastCategoryChoice[];
  /**
   * End of the whole categorisation step. Lookups that ran before the model
   * call come out of the same budget instead of extending it.
   */
  deadlineAt?: number;
}): Promise<{ category: string; reviewed: boolean }> {
  const startedAt = Date.now();
  const attempts: Array<{
    model: string;
    budgetMs: number;
    elapsedMs: number;
    outcome: string;
  }> = [];
  const logOutcome = (outcome: string) =>
    console.info("[save-wallet-transaction] categorization outcome", {
      captureId: params.captureId,
      outcome,
      elapsedMs: Date.now() - startedAt,
      budgetMs: WALLET_CATEGORIZATION_TIMEOUT_MS,
      hedgeDelayMs: WALLET_CATEGORIZATION_HEDGE_DELAY_MS,
      attempts,
      expenseCategoryCount: params.expenseCategories.length,
      incomeCategoryCount: params.incomeCategories.length,
      upstreamModel: params.initialCategoryModel ?? null,
    });
  try {
    if (!params.genAI) {
      const allowed =
        params.transactionType === "income"
          ? params.incomeCategories
          : params.expenseCategories;
      if (
        params.initialCategory &&
        allowed.includes(params.initialCategory) &&
        !isGenericAiCategory(params.initialCategory)
      ) {
        logOutcome("category_review_unavailable_preserved");
        return { category: params.initialCategory, reviewed: false };
      }
      logOutcome("category_degraded_unconfigured");
      return { category: "other", reviewed: false };
    }

    const result = await classifyTransactionCategories({
      genAI: params.genAI,
      items: [
        {
          type: params.transactionType,
          merchant: params.merchantName,
          description: params.note ?? "",
          sourceText: params.sourceText,
          amount: params.amount,
          currency: params.currency,
          date: params.date,
        },
      ],
      expenseCategories: params.expenseCategories,
      incomeCategories: params.incomeCategories,
      budgetMs: WALLET_CATEGORIZATION_TIMEOUT_MS,
      hedgeDelayMs: WALLET_CATEGORIZATION_HEDGE_DELAY_MS,
      initialCategories: params.initialCategory
        ? [params.initialCategory]
        : undefined,
      initialModel: params.initialCategoryModel ?? undefined,
      reviewInitialCategories: true,
      ...(params.userChoices?.length
        ? { userChoices: [params.userChoices] }
        : {}),
      ...(params.deadlineAt !== undefined
        ? { deadlineAt: params.deadlineAt }
        : {}),
      onAttempt: (attempt) => attempts.push(attempt),
    });
    const category = result.categories[0];
    if (!category) throw result.error ?? new Error("Invalid category response");
    logOutcome(
      !result.reviewed[0]
        ? "category_review_unavailable_preserved"
        : isGenericAiCategory(category)
          ? "category_unresolved"
          : "categorized",
    );
    return { category, reviewed: result.reviewed[0] === true };
  } catch (error) {
    console.error("[save-wallet-transaction] AI categorization failed:", error);

    logOutcome("category_degraded");
    const reporting = reportVertexAiFailure({
      functionName: "save-wallet-transaction",
      error,
      phase: "ai_categorization",
      userId: params.userId,
      // The transaction is still saved, with the fallback category: a
      // degraded success that alerts only when it becomes frequent.
      severity: "warning",
      recovery: "degraded",
      retryable: true,
      code: error instanceof Error &&
          error.message === "Transaction categorization timed out"
        ? "CATEGORIZATION_TIMEOUT"
        : "CATEGORIZATION_FAILED",
      modelName:
        attempts.filter((attempt) => attempt.outcome !== "cancelled").at(-1)
          ?.model ?? GEMINI_CATEGORIZATION_MODELS[0],
      context: {
        captureId: params.captureId,
        outcome: "category_degraded",
        elapsedMs: Date.now() - startedAt,
        budgetMs: WALLET_CATEGORIZATION_TIMEOUT_MS,
        hedgeDelayMs: WALLET_CATEGORIZATION_HEDGE_DELAY_MS,
        attempts,
        fallbackModelName: GEMINI_CATEGORIZATION_MODELS.slice(1).join(","),
        transactionType: params.transactionType,
        currency: params.currency,
      },
    });

    // Preserve the digest while keeping telemetry I/O off the capture save path.
    const runtime = (
      globalThis as {
        EdgeRuntime?: { waitUntil: (task: Promise<unknown>) => void };
      }
    ).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(reporting);
    else await reporting;

    return { category: "other", reviewed: false };
  }
}

// ─── Handler ────────────────────────────────────────────────────────────────

export const handler = withEdgeErrorReporting<void>("save-wallet-transaction", async (req: Request) => {
  // ── CORS preflight ────────────────────────────────────────────────────
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const captureStartedAt = Date.now();
  let transactionPersisted = false;
  let idempotencyClaimId: string | null = null;
  let captureEventClaimId: string | null = null;
  let requestDebugContext: Record<string, unknown> | null = null;
  let reportUserId: string | null = null;

  try {
    // ── Method gate ───────────────────────────────────────────────────
    if (req.method !== "POST") {
      return errorResponse("Method not allowed. Use POST.", 405);
    }

    // ── Parse body ────────────────────────────────────────────────────
    const rawBodyText = await req.text();
    let body: RequestBody;
    try {
      body = JSON.parse(rawBodyText) as RequestBody;
    } catch (parseError) {
      console.error("[save-wallet-transaction] Invalid JSON payload", {
        error: parseError,
        headers: {
          contentType: req.headers.get("content-type"),
          userAgent: req.headers.get("user-agent"),
          requestId: req.headers.get("x-request-id"),
        },
        rawBodyLength: rawBodyText.length,
      });
      return errorResponse("Invalid JSON payload", 400, "INVALID_JSON");
    }

    requestDebugContext = buildWalletCaptureRequestLogContext(req, body);
    console.log(
      "[save-wallet-transaction] Incoming wallet capture payload",
      requestDebugContext,
    );

    // ── Validate captureSource ────────────────────────────────────────
    const captureSource = normalizeWalletCaptureSource(body.captureSource);
    if (!captureSource) {
      logWalletCaptureValidationFailure(
        "invalid_capture_source",
        requestDebugContext,
        {
          receivedCaptureSource: body.captureSource ?? null,
          allowedCaptureSources: Array.from(VALID_CAPTURE_SOURCES),
        },
      );
      return errorResponse(
        `captureSource must be one of: ${Array.from(VALID_CAPTURE_SOURCES).join(
          ", ",
        )}`,
        400,
      );
    }
    const isNotificationCapture = isNotificationCaptureSource(captureSource);

    // ── Validate transaction object ───────────────────────────────────
    const tx = body.transaction;
    if (!tx || typeof tx !== "object") {
      logWalletCaptureValidationFailure(
        "missing_transaction_object",
        requestDebugContext,
      );
      return errorResponse("transaction object is required", 400);
    }

    // Amount
    if (
      typeof tx.amount !== "number" ||
      !Number.isFinite(tx.amount) ||
      tx.amount <= 0
    ) {
      logWalletCaptureValidationFailure("invalid_amount", requestDebugContext, {
        amount: tx.amount ?? null,
      });
      return errorResponse("transaction.amount must be a positive number", 400);
    }

    // Date
    const rawDate = resolveWalletTransactionDate(tx);
    const normalizedProvidedDate = rawDate
      ? normalizeCalendarDateString(rawDate)
      : null;
    if (rawDate && !normalizedProvidedDate) {
      logWalletCaptureValidationFailure(
        "invalid_date_using_fallback",
        requestDebugContext,
        {
          receivedDate: rawDate,
          fallbackDateSource: body.clientCreatedAt ? "clientCreatedAt" : "now",
        },
      );
    } else if (rawDate && rawDate.trim().startsWith("00")) {
      console.log(
        "[save-wallet-transaction] Coerced short-year transaction date",
        isNotificationCapture
          ? { captureSource, redacted: true }
          : { rawDate, normalizedDate: normalizedProvidedDate },
      );
    }

    // Merchant — allow note/package fallback for notification-based captures.
    const merchantForStorage = resolveWalletTransactionMerchant(tx);
    // A raw notification/statement label remains display evidence.  Only the
    // explicit semantic merchant field is eligible for structured reuse.
    const structuredMerchantForStorage =
      typeof tx.merchantName === "string"
        ? tx.merchantName.trim() || null
        : null;
    const shouldResolveStructuredMerchant =
      !isNotificationCapture || tx.merchantEntityType === "organization";
    const merchantDisplay = (
      merchantForStorage ??
      tx.note ??
      resolveWalletTransactionPackageName(tx) ??
      ""
    ).trim();
    if (!merchantDisplay) {
      logWalletCaptureValidationFailure(
        "missing_transaction_descriptor",
        requestDebugContext,
      );
      return errorResponse(
        "At least one transaction descriptor is required",
        400,
      );
    }

    // ── Environment ───────────────────────────────────────────────────
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      await reportEdgeFunctionError({
        functionName: "save-wallet-transaction",
        error: new Error("Server configuration error"),
        code: "SERVER_CONFIGURATION_MISSING",
        phase: "configuration",
      });
      return errorResponse("Server configuration error", 500, "SERVER_ERROR");
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: { "X-Client-Info": "moneko-save-wallet-transaction" },
      },
    });

    let genAI: GenerativeAIClient | null = null;
    try {
      genAI = createVertexGenerativeAI(getVertexAiConfigFromEnv());
    } catch (error) {
      console.warn(
        "[save-wallet-transaction] Vertex AI not configured; using fallback category 'other'",
        error,
      );
    }

    // ── Authenticate ──────────────────────────────────────────────────
    const authResult = await authenticateUserOrInternalSecret(req, supabase);
    if (!authResult.success) {
      console.warn("[save-wallet-transaction] Authentication failed", {
        request: requestDebugContext,
        statusCode: authResult.statusCode ?? 401,
        error: authResult.error ?? "Unauthorized",
      });
      return errorResponse(
        authResult.error || "Unauthorized",
        authResult.statusCode ?? 401,
        "UNAUTHORIZED",
      );
    }

    let userId: string | null = null;

    if (authResult.isInternalService) {
      // Internal callers must provide userId in body
      userId = sanitizeUuid(body.userId);
      if (!userId) {
        logWalletCaptureValidationFailure(
          "missing_internal_user_id",
          requestDebugContext,
          { providedUserId: body.userId ?? null },
        );
        return errorResponse(
          "userId is required for internal service calls",
          400,
        );
      }
    } else {
      // JWT-authenticated: use the user from the token, never trust body
      userId = authResult.userId ?? null;
    }

    if (!userId) {
      logWalletCaptureValidationFailure(
        "unable_to_resolve_user_identity",
        requestDebugContext,
      );
      return errorResponse("Unable to resolve user identity", 400);
    }
    reportUserId = userId;

    // Only the internal classifier vouches for AI currency evidence; a
    // client's claim of it is resolved like a legacy capture.
    const claimedEvidenceType = typeof tx.currencyEvidenceType === "string"
      ? tx.currencyEvidenceType.trim() || null
      : null;
    if (
      claimedEvidenceType !==
        trustedCurrencyEvidenceType(
          claimedEvidenceType,
          authResult.isInternalService === true,
        )
    ) {
      console.warn(
        "[save-wallet-transaction] Ignored a client's AI currency evidence type",
        { captureSource },
      );
      tx.currencyEvidenceType = null;
    }

    const requestedIsPortfolio = body.isPortfolio === true;
    const requestedHouseholdId = sanitizeUuid(body.householdId);
    const bodyRecord = body as unknown as Record<string, unknown>;
    const hasCamelAccountId = Object.prototype.hasOwnProperty.call(
      bodyRecord,
      "accountId",
    );
    const hasSnakeAccountId = Object.prototype.hasOwnProperty.call(
      bodyRecord,
      "account_id",
    );
    const hasRequestedAccountId = hasCamelAccountId || hasSnakeAccountId;
    const requestedAccountIdRaw = hasCamelAccountId
      ? bodyRecord.accountId
      : hasSnakeAccountId
        ? bodyRecord.account_id
        : undefined;
    const requestedAccountId =
      requestedAccountIdRaw == null ||
      String(requestedAccountIdRaw).trim().length === 0
        ? null
        : sanitizeUuid(String(requestedAccountIdRaw));

    // What the checks below read depends only on the caller and the request,
    // so it is read together instead of one after another. Each result is
    // applied in its place: every refusal and failure keeps its order.
    const startRead = <T>(read: () => PromiseLike<T>): Promise<T> => {
      const pending = Promise.resolve().then(read);
      // A read that an earlier refusal makes unnecessary is never awaited.
      pending.catch(() => undefined);
      return pending;
    };
    const subscriptionRead = startRead(() =>
      loadLatestSubscriptionForUser(supabase, userId),
    );
    const contactRead = startRead(() =>
      supabase
        .from("user_contacts")
        .select(
          "id, preferred_currency, preferred_language, preferred_timezone, wallet_capture_enabled",
        )
        .eq("user_id", userId)
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    const spaceReads = requestedHouseholdId
      ? {
          membership: startRead(() =>
            supabase
              .from("household_members")
              .select("id")
              .eq("household_id", requestedHouseholdId)
              .eq("user_id", userId)
              .maybeSingle(),
          ),
          split: requestedIsPortfolio
            ? null
            : {
                members: startRead(() =>
                  supabase
                    .from("household_members")
                    .select("user_id")
                    .eq("household_id", requestedHouseholdId),
                ),
                settings: startRead(() =>
                  fetchHouseholdAutoSplitSettings(
                    supabase,
                    requestedHouseholdId,
                  ),
                ),
              },
        }
      : null;
    const walletReads = requestedAccountId
      ? {
          inScope: startRead(() =>
            assertAccountInScope(supabase, requestedAccountId, {
              userId,
              householdId: requestedHouseholdId,
            }),
          ),
          account: startRead(() =>
            getAccountOrNull(supabase, requestedAccountId),
          ),
        }
      : null;

    try {
      const subscription = await subscriptionRead;
      if (!hasPlusEntitlement(subscription)) {
        try {
          await queueCapturePlusRequiredNotification({
            supabase,
            userId,
            captureSource,
          });
        } catch (notificationError) {
          console.warn(
            "[save-wallet-transaction] Failed to queue Plus-required notification",
            notificationError,
          );
        }
        return jsonResponse(jsonSubscriptionRequired("wallet capture"), 403);
      }
    } catch (error) {
      console.error(
        "[save-wallet-transaction] Failed to verify subscription:",
        error,
      );
      await reportCaptureServerFailure({
        error,
        code: "SUBSCRIPTION_CHECK_FAILED",
        phase: "subscription_check",
        userId,
        captureSource,
      });
      return errorResponse(
        "Failed to verify subscription",
        500,
        "SERVER_ERROR",
      );
    }

    // ── Normalize inputs ──────────────────────────────────────────────
    const amountCents = Math.round(tx.amount * 100);
    // Where the capture is saved. It becomes Personal, with no wallet, when
    // the user is no longer in the requested Space.
    let isPortfolio = requestedIsPortfolio;
    let householdId = requestedHouseholdId;
    let leftSpace = false;
    if (
      hasRequestedAccountId &&
      requestedAccountIdRaw != null &&
      String(requestedAccountIdRaw).trim().length > 0 &&
      !requestedAccountId
    ) {
      return errorResponse("Invalid accountId", 400, "VALIDATION_ERROR");
    }
    const explicitCaptureKey = isNotificationCapture
      ? buildServerScopedAndroidIdempotencyKey({
          explicitKey: body.idempotencyKey,
          userId,
        })
      : body.idempotencyKey;
    const description = buildDescription(tx);
    const transactionType =
      typeof tx.type === "string" && tx.type.trim().toLowerCase() === "income"
        ? "income"
        : "expense";

    let householdMembers: HouseholdMemberRow[] = [];
    let householdAutoSplitSettings: HouseholdAutoSplitSettings = {
      autoSplitEnabled: true,
      defaultConfig: null,
    };
    let requiresHouseholdSplit = false;
    if (householdId && spaceReads) {
      const { data: membership, error: membershipError } =
        await spaceReads.membership;

      if (membershipError) {
        await reportCaptureServerFailure({
          error: membershipError,
          code: "HOUSEHOLD_MEMBERSHIP_READ_FAILED",
          phase: "household_scope",
          userId,
          captureSource,
        });
        return errorResponse(
          "Failed to verify household membership",
          500,
          "SERVER_ERROR",
        );
      }

      if (!membership?.id) {
        // The user left the Space: the capture is saved to Personal, unless
        // an earlier attempt already stored it in that Space.
        try {
          if (
            await isCaptureStoredInSpace(supabase, {
              userId,
              householdId,
              captureKey: explicitWalletCaptureIdempotencyKey(
                userId,
                explicitCaptureKey,
              ),
            })
          )
            return jsonResponse(SAVED_NOT_ACCESSIBLE, 403);
        } catch (storedError) {
          await reportCaptureServerFailure({
            error: storedError,
            code: "CAPTURE_REPLAY_LOOKUP_FAILED",
            phase: "household_scope",
            userId,
            captureSource,
          });
          return errorResponse(
            "Failed to verify the wallet capture",
            500,
            "SERVER_ERROR",
          );
        }
        leftSpace = true;
        householdId = null;
        isPortfolio = false;
      }
    }

    if (householdId) {
      if (spaceReads?.split) {
        const { data: members, error: membersError } =
          await spaceReads.split.members;

        householdMembers =
          membersError || !Array.isArray(members) ? [] : members;
        if (!membersError && householdMembers.length > 0) {
          householdAutoSplitSettings = await spaceReads.split.settings;
        }
      }

      try {
        const scopeResolution = resolveWalletCaptureScope({
          requestedHouseholdId: householdId,
          isPortfolio,
          hasMembership: true,
          householdMemberCount: householdMembers.length,
        });
        requiresHouseholdSplit = scopeResolution.requiresHouseholdSplit;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "UNAUTHORIZED_HOUSEHOLD_SCOPE") {
          return errorResponse(
            "Unauthorized household scope",
            403,
            "UNAUTHORIZED",
          );
        }
        if (message === "NO_ACTIVE_HOUSEHOLD_MEMBERS") {
          return errorResponse("No active household members", 400);
        }
        throw error;
      }
    }

    let accountId: string | null = null;
    let selectedAccountCurrency: string | null = null;
    if (walletReads) {
      const isAccountInScope = !leftSpace && (await walletReads.inScope);
      const account = await walletReads.account;
      if (isAccountInScope) {
        accountId = requestedAccountId;
        selectedAccountCurrency =
          typeof account?.currency === "string"
            ? account.currency.trim().toUpperCase()
            : null;
      } else {
        const unavailable = unavailableCaptureWallet(account, {
          userId,
          householdId: requestedHouseholdId,
          leftSpace,
          deviceCurrency: body.accountCurrency,
        });
        if (!unavailable) {
          return errorResponse(
            "Provided accountId does not belong to this scope or currency",
            400,
            "VALIDATION_ERROR",
          );
        }
        // Saved with no wallet, never with the primary one. An amount without
        // a currency still means the currency of the wallet it was meant for.
        selectedAccountCurrency = unavailable.currency;
      }
    }

    // ── Resolve user contact ──────────────────────────────────────────
    let contactId: string | null = null;
    let preferredCurrency: string | null = null;
    let preferredTimezone: string | null = null;
    let preferredLanguage: string | null = null;
    {
      const { data: contact, error: contactError } = await contactRead;

      if (contactError) {
        console.error(
          "[save-wallet-transaction] Failed to look up user contact:",
          contactError,
        );
        await reportCaptureServerFailure({
          error: contactError,
          code: "CONTACT_LOOKUP_FAILED",
          phase: "contact_lookup",
          userId,
          captureSource,
        });
        return errorResponse(
          "Failed to resolve user contact",
          500,
          "SERVER_ERROR",
        );
      }

      if (contact && contact.wallet_capture_enabled === false) {
        console.log("[save-wallet-transaction] Wallet capture disabled", {
          captureSource,
          ...(isNotificationCapture ? { redacted: true } : { userId }),
        });
        return errorResponse(
          "Wallet capture is disabled",
          403,
          "WALLET_CAPTURE_DISABLED",
        );
      }

      if (contact) {
        contactId = contact.id;
        preferredCurrency =
          typeof contact.preferred_currency === "string"
            ? normalizePreferredCurrency(contact.preferred_currency)
            : null;
        preferredTimezone =
          typeof contact.preferred_timezone === "string"
            ? contact.preferred_timezone.trim() || null
            : null;
        preferredLanguage = contact.preferred_language ?? null;
      } else {
        console.log(
          "[save-wallet-transaction] No user_contact row found; proceeding with null contact_id.",
          isNotificationCapture
            ? { captureSource, redacted: true }
            : { userId },
        );
      }
    }

    const payloadCurrency = resolveWalletTransactionCurrency(tx);
    const normalizedPayloadCurrency = (payloadCurrency ?? "")
      .trim()
      .toUpperCase();

    if (
      normalizedPayloadCurrency &&
      validateCurrency(normalizedPayloadCurrency) !== normalizedPayloadCurrency
    ) {
      logWalletCaptureValidationFailure(
        "invalid_explicit_currency",
        requestDebugContext,
        { payloadCurrency },
      );
      return errorResponse(
        "Currency must be a supported 3-letter currency code",
        400,
        "VALIDATION_ERROR",
      );
    }

    const strongCurrencyEvidence = isNotificationCapture
      ? resolveStrongWalletCaptureCurrencyEvidence(tx)
      : null;
    const payloadCurrencyCode =
      resolveWalletTransactionCurrency(tx)?.trim().toUpperCase() ?? null;
    if (
      isNotificationCapture &&
      usesAiAccountCurrencyContext(tx) &&
      (!selectedAccountCurrency ||
        payloadCurrencyCode !== selectedAccountCurrency.toUpperCase())
    ) {
      logWalletCaptureValidationFailure(
        "ai_account_currency_context_mismatch",
        requestDebugContext,
        {
          accountId,
          accountCurrency: selectedAccountCurrency,
          payloadCurrency: payloadCurrencyCode,
        },
      );
      return errorResponse(
        "Transaction currency does not match the selected wallet currency",
        400,
        "VALIDATION_ERROR",
      );
    }
    if (
      isNotificationCapture &&
      usesAiUserPreferredCurrency(tx) &&
      !isAiUserPreferredCurrencyContextValid({
        payloadCurrency: payloadCurrencyCode,
        preferredCurrency,
        accountCurrency: selectedAccountCurrency,
      })
    ) {
      logWalletCaptureValidationFailure(
        "ai_user_preferred_currency_mismatch",
        requestDebugContext,
        {
          accountCurrency: selectedAccountCurrency,
          preferredCurrency,
          payloadCurrency: payloadCurrencyCode,
        },
      );
      return errorResponse(
        "Transaction currency does not match the user's preferred currency",
        400,
        "VALIDATION_ERROR",
      );
    }
    // Evidence that is only a marker several currencies share ("$") stands
    // for the chosen currency, never one of its own.
    const currencyEvidenceMarker = isNotificationCapture
      ? aiCurrencyEvidenceMarker(tx)
      : null;
    if (
      currencyEvidenceMarker &&
      !isAiCurrencyMarkerContextValid({
        marker: currencyEvidenceMarker,
        payloadCurrency: payloadCurrencyCode,
        accountCurrency: selectedAccountCurrency,
        preferredCurrency,
      })
    ) {
      logWalletCaptureValidationFailure(
        "ai_ambiguous_currency_marker",
        requestDebugContext,
        {
          accountCurrency: selectedAccountCurrency,
          preferredCurrency,
          payloadCurrency: payloadCurrencyCode,
        },
      );
      return errorResponse(
        "The notification shows only a currency symbol several currencies use, and it does not match the chosen currency",
        400,
        "VALIDATION_ERROR",
      );
    }
    const notificationCurrencyAmbiguous =
      isNotificationCapture && hasAmbiguousWalletCaptureCurrencyEvidence(tx);
    if (
      accountId &&
      selectedAccountCurrency &&
      strongCurrencyEvidence &&
      strongCurrencyEvidence !== selectedAccountCurrency
    ) {
      logWalletCaptureValidationFailure(
        "explicit_currency_conflicts_with_wallet",
        requestDebugContext,
        {
          accountId,
          accountCurrency: selectedAccountCurrency,
          strongCurrencyEvidence,
        },
      );
      return errorResponse(
        "Transaction currency does not match the selected wallet currency",
        400,
        "VALIDATION_ERROR",
      );
    }

    const resolvedCaptureCurrency = resolveWalletCaptureCurrency({
      tx,
      preferredCurrency,
      accountCurrency: selectedAccountCurrency,
      captureSource,
    });
    // A currency is never guessed: with no payload currency, no preferred
    // currency, no wallet and no strong currency evidence in the text, the
    // resolver's last resort would be a made-up default. Refuse before any claim.
    const hasCurrencyBasis = Boolean(
      normalizedPayloadCurrency ||
        preferredCurrency ||
        selectedAccountCurrency ||
        strongCurrencyEvidence,
    );
    if (!resolvedCaptureCurrency || !hasCurrencyBasis) {
      logWalletCaptureValidationFailure(
        "missing_currency_refused",
        requestDebugContext,
        {
          preferredCurrency,
          payloadCurrency,
          accountCurrency: selectedAccountCurrency,
        },
      );
      return errorResponse(
        "A currency is required for this capture",
        400,
        "VALIDATION_ERROR",
      );
    }
    const currency = validateCurrency(resolvedCaptureCurrency);

    // An Apple Pay payment abroad: the chosen wallet holds another currency. It
    // goes to the primary wallet of its own currency or to none, like a
    // notification capture, which arrives here with that already decided.
    const isAbroad =
      !isNotificationCapture &&
      accountId !== null &&
      selectedAccountCurrency !== null &&
      selectedAccountCurrency !== currency;
    if (isAbroad || (!accountId && !hasRequestedAccountId && !leftSpace)) {
      try {
        accountId = await resolveWalletCaptureDefaultAccount(supabase, {
          userId,
          householdId,
          currency,
        });
      } catch (error) {
        console.error(
          "[save-wallet-transaction] Failed to look up default wallet:",
          error,
        );
        await reportCaptureServerFailure({
          error,
          code: "DEFAULT_WALLET_LOOKUP_FAILED",
          phase: "default_wallet",
          userId,
          captureSource,
        });
        return errorResponse(
          "Failed to look up a same-currency default wallet",
          500,
          "SERVER_ERROR",
        );
      }
    }

    if (accountId) {
      // Of the requested wallet only the currency is left to check.
      const isAccountCurrencyInScope =
        accountId === requestedAccountId
          ? selectedAccountCurrency === currency
          : await assertAccountInScope(supabase, accountId, {
              userId,
              householdId,
              currency,
            });
      if (!isAccountCurrencyInScope) {
        return errorResponse(
          "Provided accountId does not belong to this scope or currency",
          400,
          "VALIDATION_ERROR",
        );
      }
    }

    const clientCreatedAtPrefix = extractCalendarDatePrefix(
      body.clientCreatedAt,
    );
    const fallbackDateBase = body.clientCreatedAt
      ? new Date(body.clientCreatedAt)
      : new Date();
    const fallbackDate = Number.isNaN(fallbackDateBase.getTime())
      ? new Date()
      : fallbackDateBase;
    const normalizedClientCreatedDate =
      clientCreatedAtPrefix ??
      (body.clientCreatedAt && !Number.isNaN(fallbackDateBase.getTime())
        ? getLocalYyyyMmDdInTimeZone(preferredTimezone, fallbackDateBase)
        : null);
    const normalizedDate =
      normalizedProvidedDate ??
      normalizedClientCreatedDate ??
      getLocalYyyyMmDdInTimeZone(preferredTimezone, fallbackDate);

    if (!normalizedDate) {
      logWalletCaptureValidationFailure(
        "missing_or_invalid_date",
        requestDebugContext,
        {
          receivedDate: rawDate ?? null,
          clientCreatedAt: body.clientCreatedAt ?? null,
          preferredTimezone,
        },
      );
      return errorResponse(
        "transaction.date must be a valid calendar date",
        400,
      );
    }
    const recurrenceRule = normalizeWalletCaptureRecurrenceRule(
      tx,
      normalizedDate,
    );
    const isRecurring = recurrenceRule != null;
    // What a notice says beyond one amount is read by the internal classifier
    // only; a client's claim of it is ignored. A recurring template is not a
    // completed payment and carries neither.
    const trustsReportEvidence =
      authResult.isInternalService === true && !isRecurring;
    const originalAmount = trustsReportEvidence
      ? resolveWalletCaptureOriginalAmount({
          originalAmount: tx.originalAmount,
          originalCurrency: tx.originalCurrency,
          currency,
        })
      : null;
    const reportKind = trustsReportEvidence
      ? normalizeWalletCaptureReportKind(tx.reportKind)
      : null;
    // The claim has the last word: an original amount the exchange rate
    // contradicts is not stored on the transaction.
    let storedOriginalAmount = originalAmount;

    console.log(
      "[save-wallet-transaction] Processing:",
      isNotificationCapture
        ? {
            captureSource,
            transactionType,
            currency,
            isPortfolio,
            hasHouseholdScope: Boolean(householdId),
            hasAccountSelection: Boolean(accountId),
          }
        : {
            userId,
            captureSource,
            transactionType,
            merchant: merchantDisplay,
            amount: tx.amount,
            currency,
            date: normalizedDate,
            householdId,
            isPortfolio,
            accountId,
            preferredTimezone,
            usedProvidedDate: Boolean(normalizedProvidedDate),
            usedClientCreatedAtDate:
              !normalizedProvidedDate && Boolean(normalizedClientCreatedDate),
          },
    );

    const idempotencyKeyParts: Parameters<
      typeof buildWalletCaptureIdempotencyKey
    >[0] = {
      explicitKey: explicitCaptureKey,
      captureSource,
      userId,
      // The requested destination: a retry that is saved elsewhere because
      // the Space is gone meanwhile is still the same capture.
      householdId: requestedHouseholdId,
      isPortfolio: requestedIsPortfolio,
      transactionType,
      merchantName: merchantDisplay,
      amountCents,
      currency,
      date: normalizedDate,
      cardLabel: tx.cardLabel,
      externalSourceId: tx.externalSourceId,
      packageName: resolveWalletTransactionPackageName(tx),
    };
    const requestIdempotencyKey =
      buildWalletCaptureIdempotencyKey(idempotencyKeyParts);

    // A capture first sent before merchant names of every script were kept in
    // the key was saved under a key that dropped them. A retry of it must not
    // be saved a second time under the new key.
    const earlierCapture = await findCaptureSavedUnderLegacyKey(supabase, {
      legacyKey: buildLegacyWalletCaptureIdempotencyKey(idempotencyKeyParts),
      userId,
      merchant: merchantForStorage,
      merchantDisplay,
      description,
      captureSource,
      processingTtlMs: IDEMPOTENCY_PROCESSING_TTL_MS,
    });
    if (earlierCapture?.status === "saved") {
      return successResponse(earlierCapture.response);
    }
    if (earlierCapture?.status === "processing") {
      return errorResponse(
        "An identical wallet capture is already being processed",
        409,
        "REQUEST_IN_PROGRESS",
      );
    }

    const claimResult = await claimWalletCaptureIdempotencyKey(
      supabase,
      requestIdempotencyKey,
      captureSource,
      userId,
    );
    if (claimResult.status === "cached" && claimResult.cachedResponse) {
      return successResponse(claimResult.cachedResponse);
    }
    if (claimResult.status === "processing") {
      return errorResponse(
        "An identical wallet capture is already being processed",
        409,
        "REQUEST_IN_PROGRESS",
      );
    }
    idempotencyClaimId = claimResult.claimId ?? null;

    try {
      const captureClaim = await claimWalletCaptureEvent({
        supabase,
        userId,
        scopeKey: buildWalletCaptureScopeKey(
          requestedHouseholdId,
          requestedIsPortfolio,
        ),
        householdId,
        isPortfolio,
        accountId,
        captureSource,
        sourcePackage: resolveWalletTransactionPackageName(tx),
        sourceAppLabel: tx.sourceAppLabel ?? null,
        exactEventKey: requestIdempotencyKey,
        transactionType,
        merchantDisplay,
        amountCents,
        currency,
        date: normalizedDate,
        notificationPostedAt: resolveWalletCapturePostedAt(
          tx,
          body.clientCreatedAt,
        ),
        currencyEvidenceRaw:
          typeof tx.currencyEvidenceRaw === "string"
            ? tx.currencyEvidenceRaw.trim() || null
            : null,
        currencyEvidenceType:
          typeof tx.currencyEvidenceType === "string"
            ? tx.currencyEvidenceType.trim() || null
            : notificationCurrencyAmbiguous
              ? "ambiguous_symbol"
              : null,
        currencyAmbiguous: notificationCurrencyAmbiguous,
        originalAmountCents: originalAmount?.amountCents ?? null,
        originalCurrency: originalAmount?.currency ?? null,
        reportKind,
        // Reporting apps name one payee differently or omit it, so merchant
        // text is not match evidence. A recurring template is not a completed
        // purchase.
        crossSourceMatchEligible: !isRecurring,
      });

      if (captureClaim.status === "duplicate") {
        const duplicateResponse = captureClaim.duplicateResponse;
        if (!duplicateResponse) {
          throw new Error("WALLET_CAPTURE_DUPLICATE_MISSING_RESPONSE");
        }
        // Another report of this payment was stored in the Space before the
        // user left it.
        if (
          leftSpace &&
          requestedHouseholdId &&
          (await isTransactionInSpace(
            supabase,
            (duplicateResponse.data as Record<string, unknown>).id,
            requestedHouseholdId,
          ))
        ) {
          await releaseWalletCaptureIdempotencyClaim(
            supabase,
            idempotencyClaimId,
          );
          return jsonResponse(SAVED_NOT_ACCESSIBLE, 403);
        }
        return successResponse(
          await storeWalletCaptureIdempotencyResult(
            supabase,
            requireWalletCaptureClaimId(idempotencyClaimId),
            requestIdempotencyKey,
            userId,
            duplicateResponse,
          ),
        );
      }

      if (captureClaim.status === "processing") {
        await releaseWalletCaptureIdempotencyClaim(
          supabase,
          idempotencyClaimId,
        );
        return errorResponse(
          "An identical wallet capture is already being processed",
          409,
          "REQUEST_IN_PROGRESS",
        );
      }

      captureEventClaimId = captureClaim.claimId ?? null;
      if (captureClaim.originalAmountUnconfirmed) storedOriginalAmount = null;
    } catch (dedupError) {
      console.error(
        "[save-wallet-transaction] Wallet logical deduplication failed:",
        dedupError,
      );
      await reportCaptureServerFailure({
        error: dedupError,
        code: "CAPTURE_DEDUP_FAILED",
        phase: "deduplication",
        userId,
        captureSource,
      });
      await releaseWalletCaptureIdempotencyClaim(supabase, idempotencyClaimId);
      return errorResponse(
        "Failed to deduplicate wallet capture",
        500,
        "SERVER_ERROR",
      );
    }

    const enrichmentDeadlineAt = Date.now() + WALLET_CATEGORIZATION_TIMEOUT_MS;
    // ── Merchant identity ─────────────────────────────────────────────
    // Deduplication claims have already succeeded above, so retries and known
    // duplicates do not consume merchant-search quota. The optional logo is
    // looked up next to the category and never holds up the save: what is not
    // known by then is added to the saved transaction.
    let knownMerchantIdentity = null as AnalyzedMerchantIdentity | null;
    const merchantLookup =
      structuredMerchantForStorage && shouldResolveStructuredMerchant
        ? identifyCaptureMerchant({
            supabase,
            userId,
            tx,
            merchant: structuredMerchantForStorage,
            isNotificationCapture,
            captureSource,
            transactionType,
            currency,
            date: normalizedDate,
            preferredTimezone,
            deadlineAt: enrichmentDeadlineAt,
          }).then((identity) => (knownMerchantIdentity = identity))
        : null;

    // ── Category resolution ───────────────────────────────────────────
    // Step 1: Load user category context (custom categories, preferences, remaps)
    let resolvedCategory = "other";
    let categoryResolutionOrigin = "context_unavailable";
    try {
      // Load category rules with the catalogue so retired sources are offered
      // only to the user who still has an active rule for them.
      const [
        customCategories,
        hiddenCategories,
        categoryResolverEnabled,
        remaps,
      ] = await Promise.all([
        fetchUserCustomCategories({ supabase, userId }),
        fetchUserHiddenCategories({ supabase, userId }),
        isCategoryResolverEnabledFor({ supabase, userId }),
        runWithTimeout({
          operation: (signal) =>
            fetchUserCategoryRemaps({
              supabase,
              userId,
              signal,
              legacySourcesFor: transactionType,
            }),
          timeoutMs: 2000,
          timeoutMessage: "Category rules lookup timed out",
        }),
      ]);
      const {
        allowedExpenseSet,
        allowedIncomeSet,
        supportedExpenseSet,
        supportedIncomeSet,
        automaticExpenseSet,
        automaticIncomeSet,
      } = mergeAllowedCategories({
        customCategories,
        hiddenCategories,
        remaps,
      });

      // Convert allowed category sets to sorted arrays for the AI prompt
      const expenseCategoryList = Array.from(allowedExpenseSet).sort();
      const incomeCategoryList = Array.from(allowedIncomeSet).sort();

      const allowedCategories =
        transactionType === "income" ? allowedIncomeSet : allowedExpenseSet;
      const supportedCategories =
        transactionType === "income" ? supportedIncomeSet : supportedExpenseSet;
      const automaticCategories =
        transactionType === "income" ? automaticIncomeSet : automaticExpenseSet;
      // Only the internal service (classify-notification-capture) can vouch
      // that an upstream review confirmed the hint. A signed-in client's claim
      // is ignored, so its hint is reviewed like any other.
      const categoryHintVerified =
        authResult.isInternalService === true &&
        tx.categoryHintVerified === true;
      if (tx.categoryHintVerified === true && !categoryHintVerified) {
        console.warn(
          "[save-wallet-transaction] Ignored a client's categoryHintVerified",
          { captureId: idempotencyClaimId, captureSource },
        );
      }
      if (categoryResolverEnabled) {
        const hinted =
          typeof tx.categoryHint === "string"
            ? sanitizeCategoryName(tx.categoryHint)
            : null;
        const resolution = await resolveTransactionCategory({
          supabase,
          userId,
          // Membership of this space was verified above, before any claim.
          householdId,
          transactionType,
          allowed: allowedCategories,
          supported: supportedCategories,
          automatic: automaticCategories,
          // Anchors come from the values stored on the row.
          transaction: {
            merchant: merchantForStorage,
            description,
            amount: tx.amount,
            currency,
            date: normalizedDate,
          },
          hint: { category: tx.categoryHint, verified: categoryHintVerified },
          classify: (pastChoices) =>
            categorizeWithAI({
              captureId: idempotencyClaimId,
              userId,
              genAI,
              merchantName: merchantDisplay,
              transactionType,
              amount: tx.amount,
              currency,
              date: normalizedDate,
              note: tx.note,
              initialCategory:
                hinted &&
                allowedCategories.has(hinted) &&
                !isGenericAiCategory(hinted)
                  ? hinted
                  : null,
              initialCategoryModel: tx.categoryHintModel,
              sourceText:
                typeof tx.merchantSourceText === "string"
                  ? tx.merchantSourceText
                  : undefined,
              expenseCategories: expenseCategoryList,
              incomeCategories: incomeCategoryList,
              userChoices: pastChoices,
              // The resolver's lookups and the model share today's budget.
              deadlineAt: enrichmentDeadlineAt,
            }),
        });
        resolvedCategory = resolution.category;
        categoryResolutionOrigin = resolution.origin;
        // Ids, counts and codes only: never the transaction or its category.
        console.log("[save-wallet-transaction] Category resolution:", {
          captureId: idempotencyClaimId,
          captureSource,
          categoryResolutionOrigin,
          preferenceId: resolution.log.preferenceId,
          evidenceCount: resolution.log.evidenceCount,
          classifyCalled: resolution.log.classifyCalled,
          degraded: resolution.log.degraded,
          expenseCategoryCount: expenseCategoryList.length,
          incomeCategoryCount: incomeCategoryList.length,
        });
      } else {
        const hint =
          typeof tx.categoryHint === "string" && tx.categoryHint.trim()
            ? normalizeStoredUserCategory(tx.categoryHint)
            : null;
        const categoryHint =
          hint && allowedCategories.has(hint) && !isGenericAiCategory(hint)
            ? hint
            : null;
        const upstreamCategoryStatus = !hint
          ? "missing"
          : !allowedCategories.has(hint)
            ? "invalid"
            : categoryHint
              ? "specific"
              : "generic";
        const lookup = {
          supabase,
          userId,
          transactionType,
          allowed: supportedCategories,
        } as const;
        const verifiedHint = categoryHintVerified ? hint : null;
        const readConfirmedCategory = () =>
          fetchConfirmedCategoryForDescription({ ...lookup, description });
        // The verified source may have since been hidden; only the target has
        // to be in the current catalog for an existing rule to apply.
        const upstreamRead = verifiedHint
          ? startRead(() =>
              fetchCategoryRemapTarget({ ...lookup, category: verifiedHint }),
            )
          : null;
        const confirmedRead = verifiedHint
          ? startRead(readConfirmedCategory)
          : null;
        const upstreamRemap = await upstreamRead;
        const useVerifiedHint =
          verifiedHint !== null &&
          (upstreamRemap !== null ||
            (supportedCategories.has(verifiedHint) &&
              !isGenericAiCategory(verifiedHint)));
        const base = useVerifiedHint
          ? { category: verifiedHint, reviewed: true }
          : await categorizeWithAI({
              captureId: idempotencyClaimId,
              userId,
              genAI,
              merchantName: merchantDisplay,
              transactionType,
              amount: tx.amount,
              currency,
              date: normalizedDate,
              note: tx.note,
              initialCategory: categoryHint,
              initialCategoryModel: tx.categoryHintModel,
              sourceText:
                typeof tx.merchantSourceText === "string"
                  ? tx.merchantSourceText
                  : undefined,
              expenseCategories: expenseCategoryList,
              incomeCategories: incomeCategoryList,
              deadlineAt: enrichmentDeadlineAt,
            });
        const usableCategories = useVerifiedHint
          ? supportedCategories
          : allowedCategories;
        // Automatic-only limits the model's answer; a verified upstream label
        // that is supported (previous-catalog keys included) is stored as is.
        const aiCategory =
          usableCategories.has(base.category) &&
          (useVerifiedHint || automaticCategories.has(base.category))
            ? base.category
            : "other";

        // Category rules apply only to the original, supported category,
        // never to another rule's result or an unavailable review's fallback.
        const remapped =
          upstreamRemap ??
          (!useVerifiedHint &&
          base.reviewed &&
          allowedCategories.has(base.category) &&
          base.category !== verifiedHint
            ? await fetchCategoryRemapTarget({
                ...lookup,
                category: base.category,
              })
            : null);
        const confirmedCategory =
          remapped === null
            ? await (confirmedRead ?? readConfirmedCategory())
            : null;
        resolvedCategory = remapped ?? confirmedCategory ?? aiCategory;
        categoryResolutionOrigin =
          remapped !== null
            ? "explicit_remap"
            : confirmedCategory !== null
              ? "confirmed_preference"
              : useVerifiedHint
                ? "upstream_specific"
                : base.reviewed
                  ? "semantic_recovery"
                  : "review_unavailable";

        console.log(
          "[save-wallet-transaction] Category resolution:",
          isNotificationCapture
            ? {
                captureId: idempotencyClaimId,
                captureSource,
                categoryResolutionOrigin,
                upstreamCategoryStatus,
                aiCategory,
                resolved: resolvedCategory,
                changedByUserRuleOrAllowedSet: resolvedCategory !== aiCategory,
                expenseCategoryCount: expenseCategoryList.length,
                incomeCategoryCount: incomeCategoryList.length,
              }
            : {
                merchant: merchantDisplay,
                aiCategory,
                resolved: resolvedCategory,
              },
        );
      }
    } catch (catError) {
      console.error(
        "[save-wallet-transaction] Category resolution failed:",
        catError,
      );
      await reportCaptureServerFailure({
        error: catError,
        code: "CATEGORY_RESOLUTION_FAILED",
        phase: "category_resolution",
        userId,
        captureSource,
        severity: "warning",
      });
      await releaseWalletCaptureEvent(
        supabase,
        captureEventClaimId,
        "category_resolution_failed",
      );
      await releaseWalletCaptureIdempotencyClaim(supabase, idempotencyClaimId);
      return errorResponse(
        "Failed to resolve the user's category mapping",
        503,
        "SERVER_ERROR",
      );
    }

    // ── Save transaction ──────────────────────────────────────────────
    // Build the complete split before the parent exists. A required split is
    // committed by one database RPC, so no observer can see a parent-only row.
    const transactionId = crypto.randomUUID();
    const resolvedMerchantIdentity = knownMerchantIdentity;
    const merchantAutoResolutionBlocked = resolvedMerchantIdentity === null;
    const merchantStructuredNameForStorage = merchantAutoResolutionBlocked
      ? null
      : (resolvedMerchantIdentity?.merchantStructuredName ??
        structuredMerchantForStorage);
    // The charged amount is the transaction; the merchant's amount is kept
    // beside it. Nothing here is converted.
    const originalAmountPatch = storedOriginalAmount
      ? {
          original_amount_cents: storedOriginalAmount.amountCents,
          original_currency: storedOriginalAmount.currency,
        }
      : {};
    const transactionRecord = {
      id: transactionId,
      contact_id: contactId,
      user_id: userId,
      type: transactionType,
      amount_cents: amountCents,
      category: resolvedCategory,
      date: normalizedDate,
      raw_text: description,
      merchant: merchantForStorage,
      merchant_structured_name: merchantStructuredNameForStorage,
      ...(resolvedMerchantIdentity
        ? { merchant_id: resolvedMerchantIdentity.merchantId }
        : {}),
      ...merchantAutoResolutionPatch(merchantAutoResolutionBlocked),
      currency,
      breakdown: null,
      receipt_image_url: null,
      created_at: body.clientCreatedAt || new Date().toISOString(),
      is_recurring: isRecurring,
      recurrence_rule: recurrenceRule,
      household_id: householdId,
      account_id: accountId,
      wallet_capture_idempotency_key: requestIdempotencyKey,
      ...originalAmountPatch,
    };
    let preparedHouseholdSplit: ReturnType<
      typeof buildHouseholdSplitRecords
    > | null = null;
    if (householdId && requiresHouseholdSplit) {
      const effectiveSplit = resolveEffectiveSplit(
        null,
        householdAutoSplitSettings,
      );
      if (effectiveSplit.kind === "customSplits") {
        preparedHouseholdSplit = buildHouseholdSplitRecords({
          householdId,
          transactionId,
          payerUserId: userId,
          amountCents,
          currency,
          description,
          members: householdMembers,
          customSplits: effectiveSplit.customSplits,
          reconcileMemberChanges: effectiveSplit.source === "default",
        });
        if (!preparedHouseholdSplit.ok) {
          await releaseWalletCaptureEvent(
            supabase,
            captureEventClaimId,
            "household_split_invalid",
          );
          await releaseWalletCaptureIdempotencyClaim(
            supabase,
            idempotencyClaimId,
          );
          return errorResponse(
            preparedHouseholdSplit.error,
            400,
            "VALIDATION_ERROR",
          );
        }
      }
    }
    // The category and merchant work since the membership check can take
    // seconds. A direct insert (no split RPC to re-check membership) must not
    // write into a Space the user left in the meantime. The device retries,
    // and the retry is saved to Personal.
    if (householdId && preparedHouseholdSplit?.ok !== true) {
      const { data: stillMember, error: stillMemberError } = await supabase
        .from("household_members")
        .select("id")
        .eq("household_id", householdId)
        .eq("user_id", userId)
        .maybeSingle();
      if (stillMemberError || !stillMember?.id) {
        await releaseWalletCaptureEvent(
          supabase,
          captureEventClaimId,
          "household_membership_lost",
        );
        await releaseWalletCaptureIdempotencyClaim(
          supabase,
          idempotencyClaimId,
        );
        return errorResponse(
          "The destination Space changed while saving",
          503,
          "SERVER_ERROR",
        );
      }
    }
    const atomicResult =
      preparedHouseholdSplit?.ok === true
        ? await createHouseholdTransactionWithSplit({
            supabase,
            actorUserId: userId,
            transaction: transactionRecord,
            group: preparedHouseholdSplit.group,
            lines: preparedHouseholdSplit.lines,
            targetAccountId: accountId,
            isRecurringTemplate: isRecurring,
          })
        : null;
    const { data: insertedTransaction, error: expenseError } =
      atomicResult ??
      (await supabase
        .from("expenses")
        .insert(transactionRecord)
        .select()
        .single());
    let expense =
      atomicResult == null
        ? insertedTransaction
        : (insertedTransaction as Record<string, unknown>)?.expense;

    if (expenseError) {
      if (expenseError.code === "23505") {
        const { data: existingExpense } = await supabase
          .from("expenses")
          .select(
            "id, category, amount_cents, currency, raw_text, merchant, household_id, account_id, split_group_id",
          )
          .eq("wallet_capture_idempotency_key", requestIdempotencyKey)
          .is("deleted_at", null)
          .maybeSingle();

        if (existingExpense) {
          const responseExistingExpense = existingExpense;
          const duplicateResponse = {
            success: true,
            duplicate: true,
            data: {
              id: responseExistingExpense.id,
              category: responseExistingExpense.category ?? resolvedCategory,
              amount_cents: responseExistingExpense.amount_cents ?? amountCents,
              currency: responseExistingExpense.currency ?? currency,
              merchant: responseExistingExpense.merchant ?? merchantForStorage,
            },
            meta: {
              captureSource,
              resolvedCategory:
                responseExistingExpense.category ?? resolvedCategory,
              deduplicatedAt: new Date().toISOString(),
            },
          };

          await finalizeWalletCaptureEvent(
            supabase,
            captureEventClaimId,
            responseExistingExpense.id,
            duplicateResponse,
          );

          return successResponse(
            await storeWalletCaptureIdempotencyResult(
              supabase,
              requireWalletCaptureClaimId(idempotencyClaimId),
              requestIdempotencyKey,
              userId,
              duplicateResponse,
            ),
          );
        }
      }

      console.error(
        "[save-wallet-transaction] Error saving expense:",
        expenseError,
      );
      await reportCaptureServerFailure({
        error: expenseError,
        code: "EXPENSE_INSERT_FAILED",
        phase: "insert_expense",
        userId,
        captureSource,
      });
      await releaseWalletCaptureEvent(
        supabase,
        captureEventClaimId,
        "expense_insert_failed",
      );
      await releaseWalletCaptureIdempotencyClaim(supabase, idempotencyClaimId);
      return errorResponse("Failed to save expense", 500, "SERVER_ERROR");
    }

    transactionPersisted = true;
    // The established household RPC predates canonical merchant fields and may
    // omit them from its explicit insert payload. Enrich the already committed
    // parent best-effort; split creation remains unchanged and authoritative.
    if (
      atomicResult != null &&
      (resolvedMerchantIdentity ||
        structuredMerchantForStorage ||
        merchantAutoResolutionBlocked) &&
      (expense?.merchant_id !== resolvedMerchantIdentity?.merchantId ||
        expense?.merchant_structured_name !==
          merchantStructuredNameForStorage ||
        (merchantAutoResolutionBlocked &&
          expense?.user_overrides?.merchant_auto_resolution_blocked !== true))
    ) {
      const identityPatch = {
        merchant_structured_name: merchantStructuredNameForStorage,
        ...(resolvedMerchantIdentity
          ? { merchant_id: resolvedMerchantIdentity.merchantId }
          : {}),
        ...merchantAutoResolutionPatch(
          merchantAutoResolutionBlocked,
          expense?.user_overrides ?? {},
        ),
      };
      const { data: enrichedExpense, error: identityUpdateError } =
        await supabase
          .from("expenses")
          .update(identityPatch)
          .eq("id", transactionId)
          .eq("user_id", userId)
          .select()
          .maybeSingle();
      if (identityUpdateError) {
        console.warn(
          "[save-wallet-transaction] Optional household merchant identity update failed; capture remains saved",
          isNotificationCapture
            ? { captureSource, redacted: true }
            : { captureSource },
        );
      } else if (enrichedExpense) {
        expense = enrichedExpense;
      }
    }

    // The household RPC inserts a fixed list of columns, so the original
    // amount of a split capture is written afterwards. It is not part of the
    // split, and a failure leaves a correct transaction without it.
    if (atomicResult != null && storedOriginalAmount) {
      const { error: originalAmountError } = await supabase
        .from("expenses")
        .update(originalAmountPatch)
        .eq("id", transactionId)
        .eq("user_id", userId);
      if (originalAmountError) {
        console.warn(
          "[save-wallet-transaction] Original amount not stored on a split capture; capture remains saved",
          { captureSource, code: originalAmountError.code ?? null },
        );
      }
    }

    console.info("[save-wallet-transaction] capture outcome", {
      captureId: idempotencyClaimId,
      captureSource,
      outcome: "persisted",
      categoryResolutionOrigin,
      requestedCategory: resolvedCategory,
      persistedCategory: expense.category ?? null,
      categoryChangedAtPersistence: expense.category !== resolvedCategory,
      elapsedMs: Date.now() - captureStartedAt,
    });

    // The answer waits only for what a retry of this capture is answered from
    // and for the category; the rest runs beside it and may end after it.
    const acknowledge = async (
      responseBody: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const [storedResponse] = await Promise.all([
        storeWalletCaptureIdempotencyResult(
          supabase,
          requireWalletCaptureClaimId(idempotencyClaimId),
          requestIdempotencyKey,
          userId,
          responseBody,
        ),
        finalizeWalletCaptureEvent(
          supabase,
          captureEventClaimId,
          expense.id,
          responseBody,
        ),
        // The category exists; predictions do not train memory.
        ensureUserCategory({
          supabase,
          userId,
          categoryName: resolvedCategory,
          transactionType,
        }).catch((categoryError: unknown) => {
          console.error(
            "[save-wallet-transaction] Failed to ensure category (non-blocking):",
            categoryError,
          );
        }),
      ]);
      return storedResponse;
    };
    const afterAnswer: Promise<unknown>[] = [];
    if (merchantLookup && !resolvedMerchantIdentity) {
      afterAnswer.push(
        merchantLookup.then(
          (identity) =>
            identity &&
            addMerchantIdentity({
              supabase,
              userId,
              expenseId: transactionId,
              merchant: expense.merchant ?? merchantForStorage,
              identity,
              structuredName:
                identity.merchantStructuredName ?? structuredMerchantForStorage!,
              captureSource,
            }),
        ),
      );
    }

    // ── Household split ───────────────────────────────────────────────
    const responseExpense = expense;

    if (householdId && isPortfolio) {
      // Portfolio: save with household_id but no split
      const responseBody = {
        success: true,
        duplicate: false,
        data: {
          id: expense.id,
          category: resolvedCategory,
          amount_cents: amountCents,
          currency,
          merchant: merchantForStorage,
          is_recurring: isRecurring,
        },
        meta: {
          captureSource,
          resolvedCategory,
        },
      };
      const confirmOnPhone = async () => {
        if (transactionType === "expense" && body.suppressNotification !== true) {
          await sendWalletPocketNotificationBestEffort({
            supabase,
            userId,
            householdId,
            isPortfolio,
            amountCents,
            currency,
            category: resolvedCategory,
            dateYmd: normalizedDate,
            expenseId: expense.id,
            language: preferredLanguage,
          });
        }
      };
      afterAnswer.push(confirmOnPhone());
      const storedResponse = await acknowledge(responseBody);
      await finishAfterAnswer(Promise.allSettled(afterAnswer));
      return successResponse(storedResponse);
    }

    const notifyMembers = async () => {
      if (householdId && requiresHouseholdSplit) {
        if (!isNotificationCapture) {
          let actorName: string | null = null;
          try {
            const { data: appUser } = await supabase
              .from("users")
              .select("full_name")
              .eq("id", userId)
              .maybeSingle();
            if (
              appUser?.full_name &&
              String(appUser.full_name).trim().length > 0
            ) {
              actorName = appUser.full_name as string;
            }
          } catch (_) {
            /* non-critical */
          }

          const { error: notifyError } = await notifyHouseholdTransactionMembers(
            supabase,
            {
              p_household_id: householdId,
              p_expense_id: expense.id,
              p_actor_user_id: userId,
              p_event_type:
                transactionType === "income" ? "income_added" : "expense_added",
              p_expense_data: {
                actor_name: actorName,
                amount_cents: amountCents,
                currency,
                category: resolvedCategory,
                note: description,
                is_recurring: isRecurring,
              },
            },
          );

          if (notifyError) {
            console.error(
              "[save-wallet-transaction] Error notifying household:",
              notifyError,
            );
          }
        }
      }
    };
    afterAnswer.push(
      notifyMembers().catch((notifyError: unknown) => {
        console.error(
          "[save-wallet-transaction] Error notifying household:",
          notifyError,
        );
      }),
    );

    // ── Success response ──────────────────────────────────────────────
    const responseBody = {
      success: true,
      duplicate: false,
      data: {
        id: responseExpense.id,
        category: responseExpense.category ?? resolvedCategory,
        amount_cents: amountCents,
        currency,
        merchant: responseExpense.merchant ?? merchantForStorage,
        is_recurring: isRecurring,
      },
      meta: {
        captureSource,
        resolvedCategory,
      },
    };
    const confirmOnPhone = async () => {
      if (transactionType === "expense" && body.suppressNotification !== true) {
        await sendWalletPocketNotificationBestEffort({
          supabase,
          userId,
          householdId,
          isPortfolio,
          amountCents,
          currency,
          category: resolvedCategory,
          dateYmd: normalizedDate,
          expenseId: responseExpense.id,
          language: preferredLanguage,
        });
      }
    };
    afterAnswer.push(confirmOnPhone());
    const storedResponse = await acknowledge(responseBody);
    await finishAfterAnswer(Promise.allSettled(afterAnswer));
    return successResponse(storedResponse);
  } catch (error) {
    console.error("[save-wallet-transaction] Unhandled error:", {
      error,
      captureId: idempotencyClaimId,
      outcome: transactionPersisted
        ? "persisted_response_failed"
        : "request_failed",
      elapsedMs: Date.now() - captureStartedAt,
      request: requestDebugContext,
    });
    if (
      typeof Deno.env.get("SUPABASE_URL") === "string" &&
      typeof supabaseSecretKey() === "string" &&
      idempotencyClaimId
    ) {
      try {
        const cleanupClient = createClient(
          Deno.env.get("SUPABASE_URL")!,
          supabaseSecretKey()!,
          {
            auth: {
              autoRefreshToken: false,
              persistSession: false,
              detectSessionInUrl: false,
            },
          },
        );
        await releaseWalletCaptureEvent(
          cleanupClient,
          captureEventClaimId,
          "unhandled_error",
        );
        await releaseWalletCaptureIdempotencyClaim(
          cleanupClient,
          idempotencyClaimId,
        );
      } catch (_) {
        // Best-effort cleanup only.
      }
    }
    await reportEdgeFunctionError({
      functionName: "save-wallet-transaction",
      error,
      code: "UNHANDLED_EXCEPTION",
      phase: "unhandled",
      retryable: true,
      // A stored transaction is found again by its idempotency key on retry.
      persistence: transactionPersisted ? "persisted" : "unknown",
      userId: reportUserId,
      // Never the request summary: it holds merchant, card and note text.
      context: {
        step: "unhandled",
        captureSource: requestDebugContext?.captureSource ?? null,
        captureId: idempotencyClaimId,
      },
    });
    return errorResponse(
      "Failed to save wallet transaction",
      500,
      "SERVER_ERROR",
    );
  }
});
