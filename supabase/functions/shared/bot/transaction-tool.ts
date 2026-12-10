import { buildInternalInvokeHeaders } from "../auth.ts";
import { normalizeCurrencyCode } from "../currency-normalize.ts";
import { CURRENCY_SYMBOLS } from "../currency-symbols.ts";
import { normalizeCalendarDateString } from "../date-normalization.ts";
import { formatInvokeError } from "../formatting-helpers.ts";
import {
  type AnalyzedMerchantIdentity,
  resolveAnalyzedMerchantIdentity,
} from "../merchant-analysis.ts";
import { resolveCurrencyFromOCR } from "../ocr-currency-resolver.ts";
import { enrichSourceVerifiedMerchantItems } from "../merchant-source-verification.ts";
import { analyzedMerchantSaveFields } from "../merchant-auto-resolution-policy.ts";
import {
  normalizeAiToolMoneyCents,
  normalizeAiToolTransactionType,
  normalizeRequiredAiToolString,
} from "./ai-tool-validation.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INVALID_AMOUNT_ERROR =
  "Invalid amount. Ask the user for a value greater than 0.";

type FunctionInvoker = {
  functions: {
    invoke: (
      functionName: string,
      options?: any,
    ) => Promise<{ data: any; error: any }>;
  };
};

export type NormalizedTransactionToolArgs = {
  type: "expense" | "income";
  amount: number;
  category: string;
  date?: string;
  currency?: string;
  description?: string;
  merchant?: string;
  merchantId?: string;
  merchantStructuredName?: string;
  merchantAutoResolutionBlocked?: boolean;
};

export type TransactionSaveParams = {
  type?: string;
  amount: number;
  category: string;
  currency: string;
  date: string;
  description?: string;
  merchant?: string;
  merchantId?: string;
  merchantStructuredName?: string;
  merchantAutoResolutionBlocked?: boolean;
  merchantSourceText?: string;
  householdId?: string | null;
  isPortfolio?: boolean;
  payerUserId?: string;
  customSplits?: unknown;
  isRecurring?: boolean;
  recurrence_rule?: Record<string, unknown> | null;
  source?: string;
  ownerType?: string;
  privacyScope?: string;
  accountId?: string;
  preferredTimezone?: string;
  // Push a stored-transaction confirmation to this user only.
  notifyActor?: boolean;
};

type MerchantIdentityResolver = (
  params: Parameters<typeof resolveAnalyzedMerchantIdentity>[0],
) => Promise<AnalyzedMerchantIdentity | null>;

type BotMerchantTransaction = Pick<
  NormalizedTransactionToolArgs,
  | "merchant"
  | "merchantId"
  | "merchantStructuredName"
  | "currency"
  | "merchantAutoResolutionBlocked"
>;

type TransactionToolFallback = {
  date?: string;
  currency?: string;
  currencyEvidenceText?: string | null;
};

function normalizeDateInput(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length >= 10 ? trimmed.slice(0, 10) : trimmed;
}

function normalizeOptionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function merchantIdentitySaveFields(
  transaction: Pick<
    NormalizedTransactionToolArgs,
    "merchantId" | "merchantStructuredName" | "merchantAutoResolutionBlocked"
  >,
): {
  merchantId?: string;
  merchantStructuredName?: string;
  merchantAutoResolutionBlocked?: boolean;
} {
  if (transaction.merchantAutoResolutionBlocked === true)
    return { merchantAutoResolutionBlocked: true };
  return {
    ...(transaction.merchantId ? { merchantId: transaction.merchantId } : {}),
    ...(transaction.merchantStructuredName
      ? { merchantStructuredName: transaction.merchantStructuredName }
      : {}),
  };
}

export async function resolveBotMerchantIdentityFields(params: {
  transaction: BotMerchantTransaction;
  supabase: any;
  userId: string;
  preferredTimezone?: string;
  resolveIdentity?: MerchantIdentityResolver;
  sourceText?: string;
}): Promise<{
  merchantId?: string;
  merchantStructuredName?: string;
  merchantAutoResolutionBlocked?: boolean;
}> {
  const existing = merchantIdentitySaveFields(params.transaction);
  if (existing.merchantAutoResolutionBlocked === true) return existing;
  if (params.sourceText !== undefined) {
    const [item] = await enrichSourceVerifiedMerchantItems({
      body: { text: params.sourceText },
      items: [{ ...params.transaction }],
      merchantContext: {
        supabase: params.supabase,
        userId: params.userId,
        preferredTimezone: params.preferredTimezone,
        logoDevSecretKey: Deno.env.get("LOGO_DEV_SECRET_KEY") ?? "",
        autoResolveCandidates: true,
      },
    });
    return analyzedMerchantSaveFields(item);
  }
  if (existing.merchantId || !params.transaction.merchant) return existing;

  try {
    const identity = await (
      params.resolveIdentity ?? resolveAnalyzedMerchantIdentity
    )({
      merchant: params.transaction.merchant,
      currency: params.transaction.currency,
      supabase: params.supabase,
      userId: params.userId,
      logoDevSecretKey: Deno.env.get("LOGO_DEV_SECRET_KEY") ?? "",
      preferredTimezone: params.preferredTimezone,
    });
    if (!identity?.merchantId) return existing;
    return {
      merchantId: identity.merchantId,
      merchantStructuredName:
        identity.merchantStructuredName ??
        existing.merchantStructuredName ??
        params.transaction.merchant,
    };
  } catch (error) {
    console.warn("[bot-transaction] Optional merchant enrichment failed", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return existing;
  }
}

function collectCurrencyEvidenceText(
  input: Record<string, any>,
  fallback: TransactionToolFallback,
): string {
  return [
    fallback.currencyEvidenceText,
    input.currency_evidence,
    input.currencyEvidence,
    input.raw_text,
    input.rawText,
    input.source_text,
    input.sourceText,
  ]
    .map(normalizeOptionalString)
    .filter(Boolean)
    .join("\n");
}

function resolveTransactionToolCurrency(
  input: Record<string, any>,
  fallback: TransactionToolFallback,
): string | undefined {
  const fallbackCurrency = normalizeOptionalString(fallback.currency);
  const rawCurrency = normalizeOptionalString(input.currency);

  if (!fallbackCurrency) return rawCurrency || undefined;

  const resolution = resolveCurrencyFromOCR({
    detectedCurrencyCode: rawCurrency || null,
    detectedCurrencySymbol:
      normalizeOptionalString(input.currency_symbol) ||
      normalizeOptionalString(input.currencySymbol) ||
      null,
    rawOcrText: collectCurrencyEvidenceText(input, fallback),
    userPreferredCurrency: fallbackCurrency,
  });
  const normalizedRawCurrency = normalizeCurrencyCode(rawCurrency);

  if (
    resolution.reason === "fallback_user_preference" &&
    normalizedRawCurrency &&
    Object.prototype.hasOwnProperty.call(
      CURRENCY_SYMBOLS,
      normalizedRawCurrency,
    )
  ) {
    return normalizedRawCurrency;
  }

  return resolution.finalCurrencyCode;
}

export function normalizeSignedTransactionAmount(
  value: unknown,
):
  | { ok: true; amount: number; cents: number; isNegative: boolean }
  | { ok: false; error: string } {
  const amountResult = normalizeAiToolMoneyCents(value, "amount", {
    required: true,
    allowZero: false,
    allowNegative: true,
    invalidError: INVALID_AMOUNT_ERROR,
  });
  if (!amountResult.ok) return amountResult;

  const cents = amountResult.cents ?? 0;
  return {
    ok: true,
    amount: Math.abs(cents / 100),
    cents,
    isNegative: cents < 0,
  };
}

export function normalizeTransactionToolArgs(
  args: Record<string, any> | null | undefined,
  fallback: TransactionToolFallback = {},
):
  | { ok: true; transaction: NormalizedTransactionToolArgs }
  | {
      ok: false;
      error: string;
    } {
  const input = args && typeof args === "object" ? args : {};

  if (
    [input.from_wallet_name, input.to_wallet_name].some(
      (value) => value != null,
    )
  ) {
    return { ok: false, error: "Wallet moves require create_wallet_transfer." };
  }
  if (typeof input.type !== "string" || !input.type.trim()) {
    return {
      ok: false,
      error:
        "Specify expense or income. Ask if the direction is unclear. Use create_wallet_transfer for movements between the user's own wallets.",
    };
  }
  const typeResult = normalizeAiToolTransactionType(input.type);
  if (!typeResult.ok) return typeResult;

  const amountResult = normalizeSignedTransactionAmount(input.amount);
  if (!amountResult.ok) return amountResult;

  const categoryResult = normalizeRequiredAiToolString(
    input.category,
    "category",
  );
  if (!categoryResult.ok) return categoryResult;

  let date: string | undefined;
  if (fallback.date !== undefined || input.date !== undefined) {
    const normalizedDate = normalizeCalendarDateString(
      normalizeDateInput(input.date, fallback.date || ""),
    );
    if (!normalizedDate) {
      return {
        ok: false,
        error: "Invalid date. Ask the user for a valid calendar date.",
      };
    }
    date = normalizedDate;
  }

  let description: string | undefined;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== "string") {
      return { ok: false, error: "description must be a string." };
    }
    description = input.description.trim() || undefined;
  }

  let merchant: string | undefined;
  if (input.merchant !== undefined && input.merchant !== null) {
    if (typeof input.merchant !== "string") {
      return { ok: false, error: "merchant must be a string." };
    }
    const trimmedMerchant = input.merchant.trim();
    if (trimmedMerchant.length > 255) {
      return {
        ok: false,
        error: "merchant must be less than 256 characters.",
      };
    }
    merchant = trimmedMerchant || undefined;
  }

  const rawMerchantId = input.merchant_id ?? input.merchantId;
  let merchantId: string | undefined;
  if (rawMerchantId !== undefined && rawMerchantId !== null) {
    if (typeof rawMerchantId !== "string" || !UUID_REGEX.test(rawMerchantId)) {
      return { ok: false, error: "merchant_id must be a UUID." };
    }
    merchantId = rawMerchantId;
  }

  const rawMerchantStructuredName =
    input.merchant_structured_name ?? input.merchantStructuredName;
  let merchantStructuredName: string | undefined;
  if (
    rawMerchantStructuredName !== undefined &&
    rawMerchantStructuredName !== null
  ) {
    if (typeof rawMerchantStructuredName !== "string") {
      return {
        ok: false,
        error: "merchant_structured_name must be a string.",
      };
    }
    const value = rawMerchantStructuredName.trim();
    if (value.length > 255) {
      return {
        ok: false,
        error: "merchant_structured_name must be less than 256 characters.",
      };
    }
    merchantStructuredName = value || undefined;
  }

  const rawCurrency = normalizeOptionalString(input.currency);
  const normalizedRawCurrency = normalizeCurrencyCode(rawCurrency);
  if (
    rawCurrency &&
    (!normalizedRawCurrency ||
      !Object.prototype.hasOwnProperty.call(
        CURRENCY_SYMBOLS,
        normalizedRawCurrency,
      ))
  ) {
    return {
      ok: false,
      error: "Unsupported currency. Ask the user to confirm the currency.",
    };
  }

  const currency = resolveTransactionToolCurrency(input, fallback);

  return {
    ok: true,
    transaction: {
      type: amountResult.isNegative ? "expense" : typeResult.type,
      amount: amountResult.amount,
      category: categoryResult.value,
      ...(date ? { date } : {}),
      ...(currency ? { currency } : {}),
      ...(description ? { description } : {}),
      ...(merchant ? { merchant } : {}),
      ...merchantIdentitySaveFields({
        merchantId,
        merchantStructuredName,
        merchantAutoResolutionBlocked:
          input.merchant_auto_resolution_blocked === true ||
          input.merchantAutoResolutionBlocked === true,
      }),
    },
  };
}

export async function invokeTransactionSave(
  supabase: FunctionInvoker,
  internalKey: string,
  userId: string,
  params: TransactionSaveParams,
) {
  const amountResult = normalizeSignedTransactionAmount(params.amount);
  if (!amountResult.ok) return { data: null, error: amountResult.error };

  const categoryResult = normalizeRequiredAiToolString(
    params.category,
    "category",
  );
  if (!categoryResult.ok) return { data: null, error: categoryResult.error };

  const normalizedDate = normalizeCalendarDateString(params.date);
  if (!normalizedDate) {
    return {
      data: null,
      error: "Invalid date. Ask the user for a valid calendar date.",
    };
  }

  const normalizedHouseholdId =
    typeof params.householdId === "string" && params.householdId.trim()
      ? params.householdId.trim()
      : null;
  if (normalizedHouseholdId && !UUID_REGEX.test(normalizedHouseholdId)) {
    return { data: null, error: "You do not have access to that space." };
  }

  let description: string | undefined;
  if (params.description !== undefined && params.description !== null) {
    if (typeof params.description !== "string") {
      return { data: null, error: "description must be a string." };
    }
    description = params.description.trim() || undefined;
  }

  let merchant: string | undefined;
  if (params.merchant !== undefined && params.merchant !== null) {
    if (typeof params.merchant !== "string") {
      return { data: null, error: "merchant must be a string." };
    }
    const trimmedMerchant = params.merchant.trim();
    if (trimmedMerchant.length > 255) {
      return {
        data: null,
        error: "merchant must be less than 256 characters.",
      };
    }
    merchant = trimmedMerchant || undefined;
  }

  const requestedType =
    String(params.type || "expense").toLowerCase() === "income"
      ? "income"
      : "expense";
  const type = amountResult.isNegative ? "expense" : requestedType;
  const merchantIdentity = await resolveBotMerchantIdentityFields({
    transaction: params,
    supabase,
    userId,
    preferredTimezone: params.preferredTimezone,
    sourceText: params.merchantSourceText ?? "",
  });
  const commonBody = {
    userId,
    amount: amountResult.amount,
    category: categoryResult.value,
    currency: params.currency,
    date: normalizedDate,
    description,
    merchant,
    ...merchantIdentity,
    accountId: params.accountId,
    householdId: normalizedHouseholdId,
    isPortfolio: params.isPortfolio === true,
    isRecurring: params.isRecurring === true,
    recurrence_rule:
      params.isRecurring === true ? params.recurrence_rule || null : undefined,
    clientCreatedAt: new Date().toISOString(),
    ...(params.notifyActor === true && params.isRecurring !== true
      ? { actorNotification: { version: 1 } }
      : {}),
  };

  const body =
    type === "income"
      ? {
          ...commonBody,
          source: params.source,
          ownerType:
            params.ownerType === "space"
              ? "household"
              : params.ownerType || "me",
          privacyScope: params.privacyScope || "full",
          payerUserId: params.payerUserId,
          customSplits: params.customSplits,
        }
      : {
          ...commonBody,
          payerUserId: params.payerUserId,
          customSplits: params.customSplits,
        };

  return await supabase.functions.invoke(
    type === "income" ? "save-income" : "save-expense",
    {
      body,
      headers: buildInternalInvokeHeaders(internalKey),
    },
  );
}

export async function invokeTransactionDelete(
  supabase: FunctionInvoker,
  internalKey: string,
  userId: string,
  expenseId: string,
  fallbackError = "Failed to delete transaction",
): Promise<{
  data: any;
  error: any;
  success: boolean;
  formatted: string;
}> {
  const normalizedExpenseId =
    typeof expenseId === "string" ? expenseId.trim() : "";
  if (!UUID_REGEX.test(normalizedExpenseId)) {
    return {
      data: null,
      error: "Invalid transaction id.",
      success: false,
      formatted: "Invalid transaction id.",
    };
  }

  if (!internalKey) {
    return {
      data: null,
      error: "Internal key not configured",
      success: false,
      formatted: "Internal key not configured",
    };
  }

  const { data, error } = await supabase.functions.invoke("delete-expense", {
    body: { userId, expenseIds: normalizedExpenseId },
    headers: buildInternalInvokeHeaders(internalKey),
  });
  const success = !error && data?.success === true;
  const rawError = error ?? data?.error ?? data;
  const errorMessageSource = error ?? data?.error ?? null;
  const formatted = success
    ? ""
    : errorMessageSource
      ? formatInvokeError(errorMessageSource) || fallbackError
      : fallbackError;

  return {
    data,
    error: rawError,
    success,
    formatted,
  };
}
