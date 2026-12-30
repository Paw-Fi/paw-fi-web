import { buildInternalInvokeHeaders } from "../auth.ts";
import {
  currencyMarkerOf,
  normalizeCurrencyCode,
  resolveCurrencyMarker,
} from "../currency-normalize.ts";
import { CURRENCY_SYMBOLS } from "../currency-symbols.ts";
import {
  canonicalCalendarDate,
  normalizeCalendarDateString,
} from "../date-normalization.ts";
import {
  formatInvokeError,
  readInvokeErrorResponseDetails,
} from "../formatting-helpers.ts";
import { isCategoryResolverConfigured } from "../category-resolver.ts";
import {
  addIdentityToSavedTransaction,
  type AnalyzedMerchantIdentity,
  resolveAnalyzedMerchantIdentity,
} from "../merchant-analysis.ts";
import { readExtractedCurrency, readStatedCurrency } from "../extracted-currency.ts";
import { unresolvedCurrencyMarkerInText } from "../ocr-currency-resolver.ts";
import { enrichSourceVerifiedMerchantItems } from "../merchant-source-verification.ts";
import { analyzedMerchantSaveFields } from "../merchant-auto-resolution-policy.ts";
import { recallAnalyzedMerchant } from "./analyzed-merchant-memo.ts";
import {
  normalizeAiToolMoneyCents,
  normalizeAiToolTransactionType,
  normalizeRequiredAiToolString,
} from "./ai-tool-validation.ts";
import {
  type BotToolError,
  toolErrorOf,
  toolFailure,
  toolRefusal,
} from "./tool-errors.ts";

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
  /** `currency` is the default, and the user has not chosen one. */
  currencyIsFallback?: true;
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
  currencyIsFallback?: boolean;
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
  // Stable identity of this save (see operation-key.ts). The persistence
  // function stores at most one transaction per key and returns that row.
  idempotencyKey?: string;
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

type MerchantSaveFields = ReturnType<typeof analyzedMerchantSaveFields>;

type BotMerchantCheck = {
  transaction: BotMerchantTransaction;
  supabase: any;
  userId: string;
  preferredTimezone?: string;
  resolveIdentity?: MerchantIdentityResolver;
  sourceText?: string;
};

type TransactionToolFallback = {
  date?: string;
  currency?: string;
  /** `currency` is only the default: the user has not chosen one. */
  currencyIsFallback?: boolean;
  /** The user's message, for checking currency evidence the model quotes. */
  currencyEvidenceText?: string | null;
};

function normalizeOptionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function merchantIdentitySaveFields(
  transaction: Pick<
    NormalizedTransactionToolArgs,
    "merchantId" | "merchantStructuredName" | "merchantAutoResolutionBlocked"
  >,
): MerchantSaveFields {
  if (transaction.merchantAutoResolutionBlocked === true)
    return { merchantAutoResolutionBlocked: true };
  return {
    ...(transaction.merchantId ? { merchantId: transaction.merchantId } : {}),
    ...(transaction.merchantStructuredName
      ? { merchantStructuredName: transaction.merchantStructuredName }
      : {}),
  };
}

/** The merchant decision of a save that is known without asking a model. */
function decidedMerchantIdentity(
  params: BotMerchantCheck,
): MerchantSaveFields | undefined {
  const existing = merchantIdentitySaveFields(params.transaction);
  if (existing.merchantAutoResolutionBlocked === true) return existing;
  // The analysis tool has just verified this exact merchant text for this
  // user against the original input: reuse its decision instead of asking a
  // model again with only the chat message as the source.
  return params.transaction.merchant?.trim()
    ? recallAnalyzedMerchant(params.userId, params.transaction.merchant)
    : undefined;
}

export async function resolveBotMerchantIdentityFields(
  params: BotMerchantCheck,
): Promise<MerchantSaveFields> {
  const decided = decidedMerchantIdentity(params);
  if (decided) return decided;
  const existing = merchantIdentitySaveFields(params.transaction);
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

/**
 * Whether a save has to carry the merchant identity itself, and so waits for
 * the merchant check: a recurring template hands it to its payments, and the
 * category resolver finds the user's past choices by it.
 */
export function saveWaitsForMerchant(isRecurring: boolean): boolean {
  return isRecurring || isCategoryResolverConfigured();
}

/**
 * What a save that does not wait for the merchant check, which asks a model,
 * carries: the decision if it is known already, otherwise an abstention.
 * `unchecked` then says that addBotMerchantIdentity has to finish the row.
 */
export function merchantIdentityBeforeCheck(
  check: BotMerchantCheck,
): { fields: MerchantSaveFields; unchecked: boolean } {
  const decided = decidedMerchantIdentity(check);
  return {
    fields: decided ?? { merchantAutoResolutionBlocked: true },
    unchecked: !decided && !!check.transaction.merchant?.trim(),
  };
}

/**
 * Runs the merchant check of a transaction that is saved, and gives the
 * stored row the identity it finds, so the row ends up as if the save had
 * waited for it. Never throws.
 */
export async function addBotMerchantIdentity(
  check: BotMerchantCheck,
  savedRow: { id?: unknown; merchant?: unknown } | null | undefined,
): Promise<void> {
  const { id, merchant } = savedRow ?? {};
  if (typeof id !== "string" || !id || typeof merchant !== "string") return;
  try {
    const { merchantId, merchantStructuredName } =
      await resolveBotMerchantIdentityFields(check);
    if (!merchantId) return;
    await addIdentityToSavedTransaction({
      supabase: check.supabase,
      userId: check.userId,
      transactionId: id,
      merchant,
      merchantId,
      structuredName: merchantStructuredName ?? merchant,
    });
  } catch (error) {
    console.warn("[bot-transaction] Merchant identity not stored", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }
}

/**
 * The currency an update_transaction call changes a transaction to. A value
 * naming one supported currency ("usd", "US$", "€") is its code. A marker
 * several currencies share ("$", "kr", "Fr.") stands for the chosen currency
 * (the transaction's wallet's, otherwise the user's default) only if that
 * currency is written with it; otherwise nothing is changed and the user is
 * asked.
 */
export function resolveTransactionUpdateCurrency(params: {
  currency: unknown;
  contextCurrency: string | null | undefined;
}): { currency: string } | BotToolError {
  const raw = typeof params.currency === "string" ? params.currency.trim() : "";
  const marker = currencyMarkerOf(raw);
  if (marker) {
    const resolved = resolveCurrencyMarker({
      marker,
      contextCurrency: params.contextCurrency,
    });
    return resolved ? { currency: resolved } : toolRefusal(
      "CURRENCY_UNRESOLVED",
      "The currency could not be determined, so nothing was changed. Ask the user which currency they mean; do not assume their default currency.",
    );
  }
  const named = normalizeCurrencyCode(raw);
  return named && Object.prototype.hasOwnProperty.call(CURRENCY_SYMBOLS, named)
    ? { currency: named }
    : toolRefusal(
      "CURRENCY_UNSUPPORTED",
      "Unsupported currency, so nothing was changed. Ask the user to confirm the currency.",
    );
}

/** Also reads the currency of a budget, which is stated the same way. */
export function resolveTransactionToolCurrency(
  input: Record<string, any>,
  fallback: TransactionToolFallback,
): { currency?: string; currencyIsFallback?: true } | BotToolError {
  const fallbackCurrency = normalizeOptionalString(fallback.currency);
  const rawCurrency = normalizeOptionalString(input.currency);

  if (!fallbackCurrency) {
    // Without a currency of the user's, only a currency the message names
    // can be saved; a marker several currencies share names none, whether
    // the model returned it or only the message shows it.
    const named = rawCurrency && !currencyMarkerOf(rawCurrency)
      ? normalizeCurrencyCode(rawCurrency)
      : null;
    const marker = unresolvedCurrencyMarkerInText({
      text: fallback.currencyEvidenceText,
      currency: named,
      contextCurrency: null,
      quotedEvidence: [input.currency_evidence],
      transactionAmount: { amount: input.amount },
    });
    if (!rawCurrency && !marker) return {};
    return named && !marker
      ? { currency: named }
      : toolRefusal(
        "CURRENCY_UNRESOLVED",
        "The currency could not be determined, so nothing was saved. Ask the user which currency they mean.",
      );
  }

  // The model read the user's message and decided the currency. Code only
  // validates that structured answer; it never re-reads the user's words.
  const claim = {
    currency: rawCurrency,
    source: input.currency_source ?? input.currencySource,
    symbol:
      normalizeOptionalString(input.currency_symbol) ||
      normalizeOptionalString(input.currencySymbol),
    evidence:
      normalizeOptionalString(input.currency_evidence) ||
      normalizeOptionalString(input.currencyEvidence),
    sourceText: fallback.currencyEvidenceText ?? "",
    amount: input.amount,
  };
  const reading = readExtractedCurrency({
    ...claim,
    callerCurrency: fallbackCurrency,
  });
  // A currency the user named is never replaced by their default one.
  if (!reading.resolved) {
    return toolRefusal(
      "CURRENCY_UNRESOLVED",
      "The currency could not be determined, so nothing was saved. Ask the user which currency they mean; do not assume their default currency.",
    );
  }
  if (reading.contested) {
    return toolRefusal(
      "CURRENCY_CONTESTED",
      `The symbol in the message is used by both ${reading.currency} and ${rawCurrency.toUpperCase()}, and currency_evidence does not quote what names ${rawCurrency.toUpperCase()}. Nothing was saved. Quote the user's exact words in currency_evidence, or ask which currency they mean.`,
    );
  }
  // The model knows the default, so its word that the user stated it is not
  // enough: their message must name it. "$" does not, nor does a photo's note.
  const isGuess = fallback.currencyIsFallback &&
    reading.currency === fallbackCurrency &&
    !readStatedCurrency(claim).resolved;
  return {
    currency: reading.currency,
    ...(isGuess ? { currencyIsFallback: true } : {}),
  };
}

export function normalizeSignedTransactionAmount(
  value: unknown,
):
  | { ok: true; amount: number; cents: number; isNegative: boolean }
  | ({ ok: false } & BotToolError) {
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
  | ({ ok: false } & BotToolError) {
  const input = args && typeof args === "object" ? args : {};

  if (
    [input.from_wallet_name, input.to_wallet_name].some(
      (value) => value != null,
    )
  ) {
    return {
      ok: false,
      ...toolRefusal(
        "INVALID_ARGUMENT",
        "Wallet moves require create_wallet_transfer.",
      ),
    };
  }
  if (typeof input.type !== "string" || !input.type.trim()) {
    return {
      ok: false,
      ...toolRefusal(
        "INVALID_ARGUMENT",
        "Specify expense or income. Ask if the direction is unclear. Use create_wallet_transfer for movements between the user's own wallets.",
      ),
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
    // The model converts the user's date, in whatever language or regional
    // order it was written, to YYYY-MM-DD. A day/month order is never guessed
    // here.
    const normalizedDate = canonicalCalendarDate(
      typeof input.date === "string" && input.date.trim()
        ? input.date
        : fallback.date || "",
    );
    if (!normalizedDate) {
      return {
        ok: false,
        ...toolRefusal(
          "INVALID_ARGUMENT",
          "Invalid date. Pass the date as YYYY-MM-DD; ask the user only if the date they gave is ambiguous.",
        ),
      };
    }
    date = normalizedDate;
  }

  let description: string | undefined;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== "string") {
      return {
        ok: false,
        ...toolRefusal("INVALID_ARGUMENT", "description must be a string."),
      };
    }
    description = input.description.trim() || undefined;
  }

  let merchant: string | undefined;
  if (input.merchant !== undefined && input.merchant !== null) {
    if (typeof input.merchant !== "string") {
      return {
        ok: false,
        ...toolRefusal("INVALID_ARGUMENT", "merchant must be a string."),
      };
    }
    const trimmedMerchant = input.merchant.trim();
    if (trimmedMerchant.length > 255) {
      return {
        ok: false,
        ...toolRefusal(
          "INVALID_ARGUMENT",
          "merchant must be less than 256 characters.",
        ),
      };
    }
    merchant = trimmedMerchant || undefined;
  }

  const rawMerchantId = input.merchant_id ?? input.merchantId;
  let merchantId: string | undefined;
  if (rawMerchantId !== undefined && rawMerchantId !== null) {
    if (typeof rawMerchantId !== "string" || !UUID_REGEX.test(rawMerchantId)) {
      return {
        ok: false,
        ...toolRefusal("INVALID_ARGUMENT", "merchant_id must be a UUID."),
      };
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
        ...toolRefusal(
          "INVALID_ARGUMENT",
          "merchant_structured_name must be a string.",
        ),
      };
    }
    const value = rawMerchantStructuredName.trim();
    if (value.length > 255) {
      return {
        ok: false,
        ...toolRefusal(
          "INVALID_ARGUMENT",
          "merchant_structured_name must be less than 256 characters.",
        ),
      };
    }
    merchantStructuredName = value || undefined;
  }

  const rawCurrency = normalizeOptionalString(input.currency);
  const normalizedRawCurrency = normalizeCurrencyCode(rawCurrency);
  // A marker several currencies share ("$", "kr") is resolved against the
  // user's currency by resolveTransactionToolCurrency, not refused here.
  if (
    rawCurrency &&
    !currencyMarkerOf(rawCurrency) &&
    (!normalizedRawCurrency ||
      !Object.prototype.hasOwnProperty.call(
        CURRENCY_SYMBOLS,
        normalizedRawCurrency,
      ))
  ) {
    return {
      ok: false,
      ...toolRefusal(
        "CURRENCY_UNSUPPORTED",
        "Unsupported currency. Ask the user to confirm the currency.",
      ),
    };
  }

  const currencyResult = resolveTransactionToolCurrency(input, fallback);
  if ("error" in currencyResult) {
    return { ok: false, ...currencyResult };
  }
  const currency = currencyResult.currency;

  return {
    ok: true,
    transaction: {
      type: amountResult.isNegative ? "expense" : typeResult.type,
      amount: amountResult.amount,
      category: categoryResult.value,
      ...(date ? { date } : {}),
      ...(currency ? { currency } : {}),
      ...(currencyResult.currencyIsFallback ? { currencyIsFallback: true } : {}),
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

// A save refused before anything was sent. `error` stays the message, as
// in an invoke response; `refusal` keeps its classification.
export type TransactionSaveRefusal = { error: string } & Partial<BotToolError>;

function refusedBeforeSend(refusal: BotToolError): {
  data: null;
  error: string;
  refusal: TransactionSaveRefusal;
} {
  return { data: null, error: refusal.error, refusal: toolErrorOf(refusal) };
}

export async function invokeTransactionSave(
  supabase: FunctionInvoker,
  internalKey: string,
  userId: string,
  params: TransactionSaveParams,
  // Asked once the request is known to be valid.
  merchantIdentityOf: (
    check: BotMerchantCheck,
  ) => MerchantSaveFields | Promise<MerchantSaveFields> =
    resolveBotMerchantIdentityFields,
) {
  const amountResult = normalizeSignedTransactionAmount(params.amount);
  if (!amountResult.ok) return refusedBeforeSend(amountResult);

  const categoryResult = normalizeRequiredAiToolString(
    params.category,
    "category",
  );
  if (!categoryResult.ok) return refusedBeforeSend(categoryResult);

  const normalizedDate = normalizeCalendarDateString(params.date);
  if (!normalizedDate) {
    return refusedBeforeSend(
      toolRefusal(
        "INVALID_ARGUMENT",
        "Invalid date. Ask the user for a valid calendar date.",
      ),
    );
  }

  const normalizedHouseholdId =
    typeof params.householdId === "string" && params.householdId.trim()
      ? params.householdId.trim()
      : null;
  if (normalizedHouseholdId && !UUID_REGEX.test(normalizedHouseholdId)) {
    return refusedBeforeSend(
      toolRefusal(
        "SPACE_ACCESS_DENIED",
        "You do not have access to that space.",
      ),
    );
  }

  let description: string | undefined;
  if (params.description !== undefined && params.description !== null) {
    if (typeof params.description !== "string") {
      return refusedBeforeSend(
        toolRefusal("INVALID_ARGUMENT", "description must be a string."),
      );
    }
    description = params.description.trim() || undefined;
  }

  let merchant: string | undefined;
  if (params.merchant !== undefined && params.merchant !== null) {
    if (typeof params.merchant !== "string") {
      return refusedBeforeSend(
        toolRefusal("INVALID_ARGUMENT", "merchant must be a string."),
      );
    }
    const trimmedMerchant = params.merchant.trim();
    if (trimmedMerchant.length > 255) {
      return refusedBeforeSend(
        toolRefusal(
          "INVALID_ARGUMENT",
          "merchant must be less than 256 characters.",
        ),
      );
    }
    merchant = trimmedMerchant || undefined;
  }

  const requestedType =
    String(params.type || "expense").toLowerCase() === "income"
      ? "income"
      : "expense";
  const type = amountResult.isNegative ? "expense" : requestedType;
  const merchantIdentity = await merchantIdentityOf({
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
    ...(params.currencyIsFallback ? { currencyIsFallback: true } : {}),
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
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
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

// What one transaction save did, as the persistence function reported it.
// This is the only source of a save's outcome: the model's request to save
// is never evidence that anything was stored.
export type TransactionSaveToolResult =
  | { success: true; data: Record<string, unknown>; duplicate?: true }
  | ({ error: string; outcome_unknown?: true } & Partial<BotToolError>);

type SaveReading =
  | { state: "persisted"; result: TransactionSaveToolResult }
  | { state: "rejected"; result: TransactionSaveToolResult }
  | { state: "uncertain" };

const SAVE_FAILED = "Failed to save transaction";

function storedRow(data: any): Record<string, unknown> | null {
  const row = data?.data && typeof data.data === "object" ? data.data : data;
  return row && typeof row === "object" && typeof row.id === "string" &&
      row.id.trim()
    ? row
    : null;
}

/**
 * The result for a save an earlier attempt stored in a Space the user has
 * since left. Calling it unsaved would invite saving it a second time.
 */
function savedNotAccessibleResult(
  body: { code?: unknown } | null | undefined,
): (BotToolError & { outcome_unknown: true }) | null {
  return body?.code === "SAVED_NOT_ACCESSIBLE"
    ? {
      ...toolRefusal(
        "SAVED_NOT_ACCESSIBLE",
        "This was already saved earlier, in a Space the user can no longer access. Nothing new was saved. Do not send it again or save it elsewhere; tell the user it was already recorded in that Space.",
      ),
      outcome_unknown: true,
    }
    : null;
}

/** The same, read from a failed function call (recurring and batch saves). */
export async function savedNotAccessibleInvokeResult(error: unknown) {
  const details = await readInvokeErrorResponseDetails(error);
  try {
    return savedNotAccessibleResult(
      details?.body ? JSON.parse(details.body) : null,
    );
  } catch {
    return null;
  }
}

async function readTransactionSave(
  outcome: { data: any; error: any; refusal?: TransactionSaveToolResult },
): Promise<SaveReading> {
  const { data, error } = outcome;
  if (!error) {
    const row = data?.success === true ? storedRow(data) : null;
    if (row) {
      return {
        state: "persisted",
        result: {
          success: true,
          data: row,
          ...(data.duplicate === true ? { duplicate: true as const } : {}),
        },
      };
    }
    // A response that arrived but reports no stored row. An explicit
    // rejection is certain; anything else is not a confirmation.
    if (data?.success === false) {
      return {
        state: "rejected",
        result: {
          error: typeof data.error === "string" && data.error.trim()
            ? data.error
            : SAVE_FAILED,
          ...(typeof data.code === "string" ? { code: data.code } : {}),
        },
      };
    }
    return { state: "uncertain" };
  }
  // Refused before anything was sent.
  if (typeof error === "string") {
    return { state: "rejected", result: outcome.refusal ?? { error } };
  }
  const response = error?.context;
  const status = typeof response?.status === "number" ? response.status : 0;
  if (status >= 400 && status < 500) {
    let body: any = null;
    try {
      body = typeof response.clone === "function"
        ? await response.clone().json()
        : null;
    } catch {
      body = null;
    }
    // This operation already stored a transaction with other values (an
    // earlier attempt of the same message read the request differently).
    // Nothing new is stored, and what is stored is not what this call
    // asked for, so the outcome is reported as unconfirmed.
    if (body?.saveKeyConflict === true) {
      return {
        state: "rejected",
        result: {
          error:
            "A transaction was already recorded for this part of the user's message with different details. Nothing new was saved. Do not send it again; tell the user to check the Moneko app.",
          outcome_unknown: true,
        },
      };
    }
    const stored = savedNotAccessibleResult(body);
    if (stored) return { state: "rejected", result: stored };
    return {
      state: "rejected",
      result: {
        error: typeof body?.error === "string" && body.error.trim()
          ? body.error
          : SAVE_FAILED,
        ...(typeof body?.code === "string" ? { code: body.code } : {}),
      },
    };
  }
  // A server error, a timeout or a dropped connection: the transaction may
  // or may not have been stored.
  return { state: "uncertain" };
}

/**
 * Saves one transaction and reports what the persistence function confirmed.
 *
 * When the outcome is uncertain and the save carries an operation key, the
 * same request is sent once more under the same key. That is the
 * reconciliation: if the first attempt did store the transaction, the
 * persistence function returns that row instead of creating another. If the
 * outcome is still uncertain it is reported as unknown, never as saved and
 * never as failed.
 */
export async function executeTransactionSave(
  supabase: FunctionInvoker,
  internalKey: string,
  userId: string,
  params: TransactionSaveParams,
): Promise<{
  result: TransactionSaveToolResult;
  data: any;
  error: any;
  /** Refused by validation before anything was sent; reported from result. */
  refusedBeforeSend: boolean;
  /** The stored row's merchant check, which the reply does not wait for. */
  merchantCheck?: () => Promise<void>;
}> {
  let uncheckedMerchant: BotMerchantCheck | undefined;
  const send = () =>
    invokeTransactionSave(
      supabase,
      internalKey,
      userId,
      params,
      saveWaitsForMerchant(params.isRecurring === true)
        ? undefined
        : (check) => {
          const { fields, unchecked } = merchantIdentityBeforeCheck(check);
          if (unchecked) uncheckedMerchant = check;
          return fields;
        },
    );
  let outcome = await send();
  let reading = await readTransactionSave(outcome);
  if (reading.state === "uncertain" && params.idempotencyKey) {
    outcome = await send();
    reading = await readTransactionSave(outcome);
  }
  const check = uncheckedMerchant;
  const saved = reading.state === "persisted" && "success" in reading.result
    ? reading.result.data
    : null;
  return {
    result: reading.state === "uncertain"
      ? {
        error: "The save could not be confirmed. Do not send it again; " +
          "tell the user to check the Moneko app.",
        outcome_unknown: true,
      }
      : reading.result,
    data: outcome.data,
    error: outcome.error,
    refusedBeforeSend: "refusal" in outcome && !!outcome.refusal,
    ...(check && saved
      ? { merchantCheck: () => addBotMerchantIdentity(check, saved) }
      : {}),
  };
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
  /** The classified tool error when the delete was refused before sending. */
  toolError?: BotToolError;
}> {
  const normalizedExpenseId =
    typeof expenseId === "string" ? expenseId.trim() : "";
  if (!UUID_REGEX.test(normalizedExpenseId)) {
    return {
      data: null,
      error: "Invalid transaction id.",
      success: false,
      formatted: "Invalid transaction id.",
      toolError: toolRefusal("INVALID_ARGUMENT", "Invalid transaction id."),
    };
  }

  if (!internalKey) {
    return {
      data: null,
      error: "Internal key not configured",
      success: false,
      formatted: "Internal key not configured",
      toolError: toolFailure(
        "INTERNAL_KEY_MISSING",
        "Internal key not configured",
      ),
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
