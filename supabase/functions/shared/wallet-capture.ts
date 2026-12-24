import {
  currencyMarkerOf,
  resolveCurrencyMarker,
} from "./currency-normalize.ts";
import { amountPrecisionIssue } from "./currency-precision.ts";
import { VALID_CURRENCIES } from "./currency-validator.ts";
import {
  hasAmbiguousCurrencyEvidenceInOCRText,
  resolveCurrencyFromOCR,
  resolveSingleStrongCurrencyEvidenceFromOCRText,
} from "./ocr-currency-resolver.ts";

export interface WalletTransactionLike {
  currency?: string | null;
  currencyCode?: string | null;
  merchantName?: string | null;
  rawMerchant?: string | null;
  note?: string | null;
  date?: string | null;
  transactionDate?: string | null;
  packageName?: string | null;
  sourcePackage?: string | null;
  accountCurrency?: string | null;
  currencyEvidenceRaw?: string | null;
  currencyEvidenceType?: string | null;
  currencyAmbiguous?: boolean | null;
  isRecurring?: boolean | null;
  recurrenceRule?: {
    frequency?: string | null;
    anchor_date?: string | null;
    end_date?: string | null;
    interval?: number | null;
  } | null;
}

export interface WalletCaptureScopeResolution {
  householdId: string | null;
  requiresHouseholdSplit: boolean;
}

const VALID_CAPTURE_SOURCES = new Set([
  "ios_wallet_shortcut",
  "ios_notification_shortcut",
  "android_notification_listener",
]);
const AI_EXPLICIT_CURRENCY_EVIDENCE = "ai_notification_explicit";
const AI_ACCOUNT_CURRENCY_EVIDENCE = "ai_account_context";
const AI_USER_PREFERENCE_CURRENCY_EVIDENCE = "ai_user_preference";

export const WALLET_CAPTURE_CLAIM_STALE_MS = 10 * 60 * 1000;

/**
 * What a notice is about, as the classifier reads it in any language. One app
 * can send several kinds about one payment; two notices of the same kind
 * through one app are two payments. Also the values the claim accepts.
 */
export const WALLET_CAPTURE_REPORT_KINDS = [
  // The payment itself is the subject: a payment, receipt or transfer notice.
  "payment_confirmation",
  // An account, card or allowance is the subject: a debit or credit posted to
  // it, or what remains on it.
  "account_movement",
  // Only that a transaction exists, with no counterparty or account detail.
  "activity_alert",
] as const;

export type WalletCaptureReportKind =
  (typeof WALLET_CAPTURE_REPORT_KINDS)[number];

/** A known kind of notice, or null: an unknown kind is no evidence. */
export function normalizeWalletCaptureReportKind(
  value: unknown,
): WalletCaptureReportKind | null {
  const kind = typeof value === "string" ? value.trim() : "";
  return (
    WALLET_CAPTURE_REPORT_KINDS.find((candidate) => candidate === kind) ?? null
  );
}

export interface WalletCaptureOriginalAmount {
  amountCents: number;
  currency: string;
}

/**
 * The amount in the merchant's currency that a report states beside the
 * amount charged to the account. Null unless it is a positive amount the
 * ledger can record, in a supported currency other than the charged one:
 * unusable evidence is dropped, it never refuses the capture.
 */
export function resolveWalletCaptureOriginalAmount(params: {
  originalAmount: unknown;
  originalCurrency: unknown;
  currency: string;
}): WalletCaptureOriginalAmount | null {
  const amount = params.originalAmount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  const code = typeof params.originalCurrency === "string"
    ? params.originalCurrency.trim().toUpperCase()
    : "";
  if (
    !code ||
    !(VALID_CURRENCIES as readonly string[]).includes(code) ||
    code === params.currency.trim().toUpperCase() ||
    amountPrecisionIssue(amount, code) !== null
  ) {
    return null;
  }
  const amountCents = Math.round(amount * 100);
  // wallet_capture_events stores an integer.
  return amountCents > 0 && amountCents <= 2_147_483_647
    ? { amountCents, currency: code }
    : null;
}

// The merchant part of keys written before 2026-12: only ASCII letters and
// digits survived, so every merchant written in another script produced the
// same empty part. Kept only to recognize a capture saved under such a key.
function legacyAsciiMerchantKeyPart(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Whether two merchant descriptors are the same once case, width, spacing and
 * punctuation are set aside, in any script. Two empty descriptors are not
 * evidence of anything.
 */
export function sameWalletCaptureMerchant(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const key = normalizeMerchantForDedup(left);
  return key.length > 0 && key === normalizeMerchantForDedup(right);
}

// Letters and digits of every script are kept, so merchants written outside
// the Latin alphabet do not all collapse into the same empty key part. The
// result for an ASCII name is unchanged.
function normalizeMerchantForDedup(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function normalizeWalletCaptureSource(
  rawValue: string | null | undefined,
): string | null {
  const normalized = (rawValue ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "android_notification") {
    return "android_notification_listener";
  }
  return VALID_CAPTURE_SOURCES.has(normalized) ? normalized : null;
}

export function isNotificationCaptureSource(
  rawValue: string | null | undefined,
): boolean {
  const normalized = normalizeWalletCaptureSource(rawValue);
  return (
    normalized === "android_notification_listener" ||
    normalized === "ios_notification_shortcut"
  );
}

export function resolveNotificationCaptureSource(
  rawValue: string | null | undefined,
): string {
  const normalized = normalizeWalletCaptureSource(rawValue);
  return normalized === "ios_notification_shortcut"
    ? normalized
    : "android_notification_listener";
}

export function resolveWalletTransactionCurrency(
  tx: WalletTransactionLike,
): string | null {
  const value = (tx.currency ?? tx.currencyCode ?? "").trim();
  return value || null;
}

export function resolveWalletTransactionMerchant(
  tx: WalletTransactionLike,
): string | null {
  const value = (tx.merchantName ?? tx.rawMerchant ?? "").trim();
  return value || null;
}

export function usesAiAccountCurrencyContext(
  tx: WalletTransactionLike,
): boolean {
  return tx.currencyEvidenceType === AI_ACCOUNT_CURRENCY_EVIDENCE;
}

export function usesAiUserPreferredCurrency(
  tx: WalletTransactionLike,
): boolean {
  return tx.currencyEvidenceType === AI_USER_PREFERENCE_CURRENCY_EVIDENCE;
}

export function isAiUserPreferredCurrencyContextValid(params: {
  payloadCurrency: string | null;
  preferredCurrency: string | null;
  accountCurrency: string | null;
}): boolean {
  const payloadCurrency = params.payloadCurrency?.trim().toUpperCase() ?? "";
  const preferredCurrency = params.preferredCurrency?.trim().toUpperCase() ??
    "";
  const accountCurrency = params.accountCurrency?.trim().toUpperCase() ?? "";
  return (
    payloadCurrency.length > 0 &&
    payloadCurrency === preferredCurrency &&
    (!accountCurrency || payloadCurrency === accountCurrency)
  );
}

function walletCaptureCurrencyEvidenceText(tx: WalletTransactionLike): string {
  const verifiedEvidence = tx.currencyEvidenceRaw?.trim();
  if (verifiedEvidence) return verifiedEvidence;

  return [tx.note, tx.rawMerchant, tx.merchantName]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .join("\n");
}

export function resolveWalletCaptureCurrency(params: {
  tx: WalletTransactionLike;
  preferredCurrency?: string | null;
  accountCurrency?: string | null;
  captureSource?: string | null;
}): string | null {
  const payloadCurrency = resolveWalletTransactionCurrency(params.tx);
  const preferredCurrency = (params.preferredCurrency || "").trim() || null;
  const accountCurrency =
    (params.accountCurrency || params.tx.accountCurrency || "").trim() || null;
  const captureSource = normalizeWalletCaptureSource(params.captureSource);

  if (!isNotificationCaptureSource(captureSource)) {
    // A transaction takes its wallet's currency. Without an explicit one, a
    // capture bound to a verified wallet uses that wallet's currency; only an
    // unbound capture uses the preferred currency, as the shortcut documents.
    // The client's own accountCurrency field is not a verified wallet.
    const walletCurrency = (params.accountCurrency || "").trim() || null;
    return payloadCurrency || walletCurrency || preferredCurrency;
  }
  if (
    params.tx.currencyEvidenceType === AI_EXPLICIT_CURRENCY_EVIDENCE ||
    params.tx.currencyEvidenceType === AI_ACCOUNT_CURRENCY_EVIDENCE ||
    params.tx.currencyEvidenceType === AI_USER_PREFERENCE_CURRENCY_EVIDENCE
  ) {
    return payloadCurrency;
  }

  const rawOcrText = walletCaptureCurrencyEvidenceText(params.tx);
  const normalizedPayloadCurrency = (payloadCurrency || "").trim();
  const detectedCurrencyCode = /^[A-Za-z]{3}$/.test(normalizedPayloadCurrency)
    ? normalizedPayloadCurrency.toUpperCase()
    : null;
  const detectedCurrencySymbol = detectedCurrencyCode
    ? params.tx.currencyEvidenceRaw || null
    : params.tx.currencyEvidenceRaw || normalizedPayloadCurrency || null;
  // With no context currency at all, a marker resolves to nothing; the
  // resolver keeps its documented USD fallback only where no marker shows.
  const fallbackCurrency = accountCurrency || preferredCurrency ||
    payloadCurrency || null;

  return resolveCurrencyFromOCR({
    detectedCurrencyCode,
    detectedCurrencySymbol,
    rawOcrText,
    userPreferredCurrency: fallbackCurrency,
  }).finalCurrencyCode;
}

/**
 * The currency evidence type a capture may carry. AI evidence types are
 * vouched for only by the internal classifier (classify-notification-
 * capture); a signed-in client's claim of one is dropped, so its capture is
 * resolved like a legacy one. No app build sends AI evidence types itself.
 */
export function trustedCurrencyEvidenceType(
  type: string | null | undefined,
  isInternalService: boolean,
): string | null {
  const value = typeof type === "string" ? type.trim() : "";
  if (!value) return null;
  const isAiEvidence = value === AI_EXPLICIT_CURRENCY_EVIDENCE ||
    value === AI_ACCOUNT_CURRENCY_EVIDENCE ||
    value === AI_USER_PREFERENCE_CURRENCY_EVIDENCE;
  return isAiEvidence && !isInternalService ? null : value;
}

/**
 * The marker several currencies share ("$", "kr", "Dhs") that is all the
 * currency evidence of an AI classification shows. Null when the evidence
 * names a currency, is absent, or the capture has no AI evidence.
 */
export function aiCurrencyEvidenceMarker(
  tx: WalletTransactionLike,
): string | null {
  return tx.currencyEvidenceType === AI_EXPLICIT_CURRENCY_EVIDENCE ||
      tx.currencyEvidenceType === AI_ACCOUNT_CURRENCY_EVIDENCE ||
      tx.currencyEvidenceType === AI_USER_PREFERENCE_CURRENCY_EVIDENCE
    ? currencyMarkerOf(tx.currencyEvidenceRaw)
    : null;
}

/**
 * Whether an AI classification whose currency evidence is only a shared
 * marker carries the chosen currency: the selected wallet's, otherwise the
 * user's preferred one, and only if that currency is written with the
 * marker. A bare "$" never makes a EUR user's capture USD.
 */
export function isAiCurrencyMarkerContextValid(params: {
  marker: string;
  payloadCurrency: string | null;
  accountCurrency: string | null;
  preferredCurrency: string | null;
}): boolean {
  const context = params.accountCurrency?.trim() ||
    params.preferredCurrency?.trim() || null;
  const resolved = resolveCurrencyMarker({
    marker: params.marker,
    contextCurrency: context,
  });
  return resolved !== null &&
    resolved === params.payloadCurrency?.trim().toUpperCase();
}

export function resolveStrongWalletCaptureCurrencyEvidence(
  tx: WalletTransactionLike,
): string | null {
  if (usesAiAccountCurrencyContext(tx) || usesAiUserPreferredCurrency(tx)) {
    return null;
  }
  if (tx.currencyEvidenceType === AI_EXPLICIT_CURRENCY_EVIDENCE) {
    // A shared marker is not evidence of one currency.
    if (aiCurrencyEvidenceMarker(tx)) return null;
    const currency = resolveWalletTransactionCurrency(tx)?.toUpperCase();
    return currency && /^[A-Z]{3}$/.test(currency) ? currency : null;
  }
  const rawOcrText = walletCaptureCurrencyEvidenceText(tx);
  return resolveSingleStrongCurrencyEvidenceFromOCRText(rawOcrText);
}

export function hasAmbiguousWalletCaptureCurrencyEvidence(
  tx: WalletTransactionLike,
): boolean {
  if (usesAiAccountCurrencyContext(tx) || usesAiUserPreferredCurrency(tx)) {
    return true;
  }
  if (tx.currencyEvidenceType === AI_EXPLICIT_CURRENCY_EVIDENCE) {
    return aiCurrencyEvidenceMarker(tx) !== null;
  }
  const rawOcrText = walletCaptureCurrencyEvidenceText(tx);
  if (resolveSingleStrongCurrencyEvidenceFromOCRText(rawOcrText)) {
    return false;
  }
  if (tx.currencyAmbiguous === true) return true;
  return hasAmbiguousCurrencyEvidenceInOCRText(
    rawOcrText,
    tx.currencyEvidenceRaw,
  );
}

export function resolveWalletTransactionDate(
  tx: WalletTransactionLike,
): string | null {
  const value = (tx.date ?? tx.transactionDate ?? "").trim();
  return value || null;
}

export function resolveWalletTransactionPackageName(
  tx: WalletTransactionLike,
): string | null {
  const value = (tx.packageName ?? tx.sourcePackage ?? "").trim();
  return value || null;
}

function parseUtcOffsetMinutes(timeZone: string): number | null {
  const normalized = timeZone.trim().toUpperCase();
  if (normalized === "UTC" || normalized === "GMT") {
    return 0;
  }

  const match = /^(?:UTC|GMT)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(normalized);
  if (!match) return null;

  const [, sign, hoursRaw, minutesRaw] = match;
  const hours = Number(hoursRaw);
  const minutes = Number(minutesRaw ?? "0");
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours > 23 ||
    minutes > 59
  ) {
    return null;
  }

  const direction = sign === "-" ? -1 : 1;
  return direction * (hours * 60 + minutes);
}

export function getLocalYyyyMmDdInTimeZone(
  timeZone: string | null | undefined,
  date = new Date(),
): string {
  const normalizedTimeZone = (timeZone || "UTC").trim();
  const offsetMinutes = parseUtcOffsetMinutes(normalizedTimeZone);
  if (offsetMinutes !== null) {
    return new Date(date.getTime() + offsetMinutes * 60_000)
      .toISOString()
      .slice(0, 10);
  }

  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: normalizedTimeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const map = new Map(parts.map((part) => [part.type, part.value]));
    const year = map.get("year");
    const month = map.get("month");
    const day = map.get("day");
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch (error) {
    console.warn(
      "[save-wallet-transaction] Failed to derive local date from timezone:",
      normalizedTimeZone,
      error,
    );
  }

  return date.toISOString().slice(0, 10);
}

export async function resolveWalletCaptureDefaultAccount(
  supabase: {
    rpc: (
      name: string,
      args: Record<string, unknown>,
    ) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
  },
  params: {
    userId: string;
    householdId: string | null;
    currency: string;
  },
): Promise<string | null> {
  const { data, error } = await supabase.rpc("resolve_default_account", {
    p_user_id: params.userId,
    p_household_id: params.householdId,
    p_currency: params.currency,
  });
  if (error) {
    throw new Error(
      `DEFAULT_ACCOUNT_RESOLUTION_FAILED:${error.message ?? "unknown error"}`,
    );
  }
  return typeof data === "string" && data ? data : null;
}

export async function resolveWalletCaptureAccountForCurrency(
  supabase: Parameters<typeof resolveWalletCaptureDefaultAccount>[0],
  params: {
    userId: string;
    householdId: string | null;
    accountId: string | null;
    accountCurrency: string | null;
    transactionCurrency: string;
  },
): Promise<string | null> {
  const transactionCurrency = params.transactionCurrency.trim().toUpperCase();
  const accountCurrency = params.accountCurrency?.trim().toUpperCase() ?? null;
  if (params.accountId && accountCurrency === transactionCurrency) {
    return params.accountId;
  }
  return await resolveWalletCaptureDefaultAccount(supabase, {
    userId: params.userId,
    householdId: params.householdId,
    currency: transactionCurrency,
  });
}

/**
 * The key this capture would have been saved under before merchant names of
 * every script were kept, or null when that key is the current one (a client
 * key, or a merchant written in ASCII). A row found under it is the same
 * capture only if its merchant also matches (`sameWalletCaptureMerchant`):
 * the legacy key alone cannot tell non-Latin merchants apart.
 */
export function buildLegacyWalletCaptureIdempotencyKey(
  params: Parameters<typeof buildWalletCaptureIdempotencyKey>[0],
): string | null {
  const legacy = buildWalletCaptureIdempotencyKey(
    params,
    legacyAsciiMerchantKeyPart,
  );
  return legacy === buildWalletCaptureIdempotencyKey(params) ? null : legacy;
}

/** The stored key of a capture sent with its own key; null without one. */
export function explicitWalletCaptureIdempotencyKey(
  userId: string,
  explicitKey?: string | null,
): string | null {
  const key = (explicitKey ?? "").trim();
  return key ? `wallet_capture:${userId}:${key}` : null;
}

export function buildWalletCaptureIdempotencyKey(params: {
  explicitKey?: string | null;
  captureSource: string;
  userId: string;
  householdId: string | null;
  isPortfolio: boolean;
  transactionType?: "expense" | "income" | null;
  merchantName: string;
  amountCents: number;
  currency: string;
  date: string;
  cardLabel?: string | null;
  externalSourceId?: string | null;
  packageName?: string | null;
}, merchantKeyPart = normalizeMerchantForDedup): string {
  const explicitKey = explicitWalletCaptureIdempotencyKey(
    params.userId,
    params.explicitKey,
  );
  if (explicitKey) return explicitKey;

  const scopeKey = params.householdId
    ? `${params.householdId}:${params.isPortfolio ? "portfolio" : "household"}`
    : "personal";
  const normalizedTransactionType = params.transactionType === "income"
    ? "income"
    : "expense";
  const normalizedMerchant = merchantKeyPart(params.merchantName);
  const normalizedCard = (params.cardLabel ?? "").trim().toLowerCase();
  const normalizedPackage = (params.packageName ?? "").trim().toLowerCase();
  const normalizedExternalId = (params.externalSourceId ?? "")
    .trim()
    .toLowerCase();

  return [
    "wallet_capture",
    params.captureSource,
    params.userId,
    scopeKey,
    normalizedTransactionType,
    normalizedMerchant,
    String(params.amountCents),
    params.currency,
    params.date,
    normalizedCard,
    normalizedPackage,
    normalizedExternalId,
  ].join("|");
}

export function isWalletCaptureIdempotencyClaimStale(
  createdAt: string | Date | null | undefined,
  nowMs = Date.now(),
  staleMs = WALLET_CAPTURE_CLAIM_STALE_MS,
): boolean {
  if (!createdAt) return true;

  const createdAtMs = createdAt instanceof Date
    ? createdAt.getTime()
    : new Date(createdAt).getTime();

  if (!Number.isFinite(createdAtMs)) return true;
  return nowMs - createdAtMs >= staleMs;
}

/**
 * Looks for this capture under the key older deployments would have used.
 *
 * The legacy key dropped every non-ASCII letter of the merchant, so different
 * merchants written in another script share it. A row found under it is
 * therefore treated as this capture only when its stored merchant or
 * description also matches; otherwise it is a different purchase and the
 * capture proceeds under its own key. A legacy claim still being processed
 * has nothing to compare yet, so the caller is asked to retry.
 */
export async function findCaptureSavedUnderLegacyKey(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    legacyKey: string | null;
    userId: string;
    merchant: string | null;
    merchantDisplay: string;
    description: string;
    captureSource: string;
    processingTtlMs?: number;
  },
): Promise<
  | { status: "saved"; response: Record<string, unknown> }
  | { status: "processing" }
  | null
> {
  if (!params.legacyKey) return null;

  // Deleted rows count: the unique key kept a deleted capture from being
  // saved again, and that must still hold.
  const { data: saved, error } = await supabase
    .from("expenses")
    .select("id, category, amount_cents, currency, raw_text, merchant")
    .eq("wallet_capture_idempotency_key", params.legacyKey)
    .eq("user_id", params.userId)
    .maybeSingle();
  if (error) throw error;
  if (saved) {
    const sameCapture =
      sameWalletCaptureMerchant(saved.merchant, params.merchant) ||
      sameWalletCaptureMerchant(saved.merchant, params.merchantDisplay) ||
      sameWalletCaptureMerchant(saved.raw_text, params.description);
    if (!sameCapture) return null;
    return {
      status: "saved",
      response: {
        success: true,
        duplicate: true,
        data: {
          id: saved.id,
          category: saved.category,
          amount_cents: saved.amount_cents,
          currency: saved.currency,
          merchant: saved.merchant,
        },
        meta: {
          captureSource: params.captureSource,
          resolvedCategory: saved.category,
          deduplicatedAt: new Date().toISOString(),
        },
      },
    };
  }

  const { data: claim, error: claimError } = await supabase
    .from("idempotency_keys")
    .select("id, result, created_at")
    .eq("key", params.legacyKey)
    .eq("user_id", params.userId)
    .maybeSingle();
  if (claimError) throw claimError;
  return claim &&
    !claim.result &&
    !isWalletCaptureIdempotencyClaimStale(
      claim.created_at,
      Date.now(),
      params.processingTtlMs ?? WALLET_CAPTURE_CLAIM_STALE_MS,
    )
    ? { status: "processing" }
    : null;
}

export interface CaptureWalletRow {
  user_id?: string | null;
  household_id?: string | null;
  currency?: string | null;
  is_archived?: boolean | null;
}

/**
 * A capture is saved without a review even when its destination is gone: with
 * no wallet when the chosen one was archived or deleted, and to Personal with
 * no wallet when the user left the chosen Space (owner decision, 2026-12-23).
 *
 * Whether the chosen wallet is gone in that sense. Null means it is not: it
 * can still be used, or it belongs somewhere else, which stays refused. The
 * currency is the one the wallet had; for a deleted wallet only the device can
 * still know it. Without it the capture is treated like one that never had a
 * wallet.
 */
export function unavailableCaptureWallet(
  wallet: CaptureWalletRow | null | undefined,
  params: {
    userId: string;
    householdId: string | null;
    leftSpace: boolean;
    /** The wallet's currency as the device stored it with the choice. */
    deviceCurrency: unknown;
  },
): { currency: string | null } | null {
  if (!wallet) {
    const stored = typeof params.deviceCurrency === "string"
      ? params.deviceCurrency.trim().toUpperCase()
      : "";
    return { currency: VALID_CURRENCIES.includes(stored) ? stored : null };
  }
  const inScope = params.householdId
    ? wallet.household_id === params.householdId
    : wallet.household_id == null && wallet.user_id === params.userId;
  if (!inScope) return params.leftSpace ? { currency: null } : null;
  if (!params.leftSpace && wallet.is_archived !== true) return null;
  return { currency: wallet.currency?.trim().toUpperCase() || null };
}

/**
 * Whether an earlier attempt already stored this capture in a Space its user
 * has since left: as its own transaction, merged into the same purchase
 * reported by another source, or as a confirmed recurring payment. Such a
 * capture must not be saved a second time to Personal. Deleted rows count:
 * they were stored. One stored in Personal is not in the Space; its replay is
 * answered like any other. A failed read throws, which is retryable.
 */
export async function isCaptureStoredInSpace(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    userId: string;
    householdId: string;
    captureKey: string | null;
    occurrenceKey?: string | null;
  },
): Promise<boolean> {
  const { userId, householdId, captureKey, occurrenceKey } = params;
  const first = async (
    query: PromiseLike<{ data: unknown; error: unknown }>,
  ): Promise<Record<string, unknown> | null> => {
    const { data, error } = await query;
    if (error) throw error;
    return (data as Record<string, unknown>[] | null)?.[0] ?? null;
  };
  const [saved, merged, confirmed] = await Promise.all([
    captureKey
      ? first(
        supabase
          .from("expenses")
          .select("household_id")
          .eq("user_id", userId)
          .eq("wallet_capture_idempotency_key", captureKey)
          .limit(1),
      )
      : null,
    captureKey
      ? first(
        supabase
          .from("wallet_capture_events")
          .select("duplicate_of_expense_id")
          .eq("user_id", userId)
          .eq("exact_event_key", captureKey)
          .eq("status", "duplicate")
          .limit(1),
      )
      : null,
    occurrenceKey
      ? first(
        supabase
          .from("recurring_occurrences")
          .select("actual_transaction_id")
          .eq("confirmed_by_user_id", userId)
          .eq("idempotency_key", occurrenceKey)
          .eq("status", "confirmed")
          .limit(1),
      )
      : null,
  ]);
  if (saved) return saved.household_id === householdId;
  if (!merged && !confirmed) return false;
  return await isTransactionInSpace(
    supabase,
    merged?.duplicate_of_expense_id ?? confirmed?.actual_transaction_id,
    householdId,
  );
}

/**
 * Whether the transaction a capture was stored as is in this Space. One that
 * no longer exists was stored there too: saving the capture again would bring
 * back a payment that was removed.
 */
export async function isTransactionInSpace(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  transactionId: unknown,
  householdId: string,
): Promise<boolean> {
  if (typeof transactionId !== "string" || !transactionId) return true;
  const { data, error } = await supabase
    .from("expenses")
    .select("household_id")
    .eq("id", transactionId)
    .limit(1);
  if (error) throw error;
  const row = data?.[0];
  return !row || row.household_id === householdId;
}

export function resolveWalletCaptureScope(params: {
  requestedHouseholdId: string | null;
  isPortfolio: boolean;
  hasMembership: boolean;
  householdMemberCount: number;
}): WalletCaptureScopeResolution {
  if (!params.requestedHouseholdId) {
    return {
      householdId: null,
      requiresHouseholdSplit: false,
    };
  }

  if (!params.hasMembership) {
    throw new Error("UNAUTHORIZED_HOUSEHOLD_SCOPE");
  }

  if (params.isPortfolio) {
    return {
      householdId: params.requestedHouseholdId,
      requiresHouseholdSplit: false,
    };
  }

  if (params.householdMemberCount <= 0) {
    throw new Error("NO_ACTIVE_HOUSEHOLD_MEMBERS");
  }

  return {
    householdId: params.requestedHouseholdId,
    requiresHouseholdSplit: true,
  };
}

export function normalizeWalletCaptureRecurrenceRule(
  tx: WalletTransactionLike,
  fallbackDate: string,
): Record<string, unknown> | null {
  if (tx.isRecurring !== true || !tx.recurrenceRule) return null;
  const frequency = String(tx.recurrenceRule.frequency ?? "")
    .trim()
    .toLowerCase();
  if (
    !["daily", "weekly", "biweekly", "monthly", "yearly", "custom"].includes(
      frequency,
    )
  ) {
    return null;
  }
  const normalizeDate = (value: string | null | undefined): string | null => {
    const raw = String(value ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const parsed = new Date(`${raw}T00:00:00.000Z`);
    return Number.isNaN(parsed.getTime()) ? null : raw;
  };
  const anchorDate = normalizeDate(
    tx.recurrenceRule.anchor_date ?? fallbackDate,
  );
  if (!anchorDate) return null;
  const endDate = normalizeDate(tx.recurrenceRule.end_date);
  const interval = Number(tx.recurrenceRule.interval);
  return {
    frequency,
    anchor_date: anchorDate,
    ...(endDate ? { end_date: endDate } : {}),
    ...(Number.isInteger(interval) && interval > 1 && interval <= 365
      ? { interval }
      : {}),
  };
}
