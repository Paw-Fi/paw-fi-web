import {
  notifyHouseholdTransactionMembers,
  notifyHouseholdExpenseBatch,
} from "../shared/household-expense-notifications.ts";
import {
  type ActorNotificationTransaction,
  actorNotificationTransactionFromRow,
  parseActorNotificationRequest,
  scheduleActorNotification,
  sendActorTransactionSummaryBestEffort,
} from "../shared/actor-transaction-notification.ts";
// Supabase Edge Function: save-transactions-batch
// Saves multiple transactions (expenses/income) in a single database transaction
// Designed for AI-extracted bulk imports (PDFs, bank statements, etc.)
// Significantly reduces latency by using batch insert instead of N individual calls

import { corsHeaders, withCors } from "../shared/cors.ts";
import {
  merchantAutoResolutionPatch,
  merchantAutoResolutionValidationError,
} from "../shared/merchant-auto-resolution-policy.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { parseSupportedCurrency } from "../shared/currency-validator.ts";
import { positiveTransactionCents } from "../shared/positive-transaction-cents.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import {
  markEdgeErrorReported,
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recurringSeriesGuardFailure } from "../shared/recurring-occurrence-errors.ts";
import { isTransientDatabaseError } from "../shared/recurring-failure-reporting.ts";
import { isRestrictedTransaction } from "../shared/transaction-privacy.ts";
import {
  ensureUserCategory,
  learnUserCategoryPreference,
  mergeAllowedCategories,
} from "../shared/user-categories.ts";
import {
  type CategoryContext,
  type CategoryResolverSession,
  loadCategoryContext,
  openCategoryResolverSession,
} from "../shared/category-resolution.ts";
import {
  hasTaughtCategory,
  normalizeBatchCategory,
  normalizeBatchDateInput,
  normalizeBatchTransactionInput,
  resolveBatchCategoryForStorage,
  resolveBatchCategoryWithResolver,
} from "./request-normalization.ts";
import {
  assertAccountInScope,
  resolveDefaultAccountId,
} from "../shared/accounts.ts";
import { matchSavedEntries } from "../shared/bank-expense-projection.ts";
import { buildImportRequestKey } from "../shared/import-dedupe.ts";
import { SAVED_NOT_ACCESSIBLE } from "../shared/saved-not-accessible.ts";
import {
  CATEGORIES_GUESSED_BY_6_0_3,
  readStoredSemanticKeys,
  selectRowsByImportKeys,
  type StoredSemanticKey,
} from "./import-key-lookup.ts";
import {
  buildHouseholdSplitRecords,
  createHouseholdTransactionWithSplit,
  type CustomSplits,
  fetchHouseholdAutoSplitSettings,
  type HouseholdAutoSplitSettings,
  resolveEffectiveSplit,
} from "../shared/household-auto-split.ts";
import {
  detectRecurringSeries,
  type DetectionRow,
  type DetectionTemplate,
} from "./recurring-series-detection.ts";
import {
  parseRecurringSeriesSpecs,
  RECURRING_PLAN_MAX_ROWS,
  type RecurringRowResult,
  type RecurringSeriesSpec,
  type RecurringSeriesSummary,
  rowSeriesId,
  seriesKey,
} from "./recurring-series-import.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function summarizeCustomSplits(customSplits?: CustomSplits | null) {
  if (!customSplits) return null;
  return {
    splitType: customSplits.splitType,
    memberSplits: customSplits.memberSplits?.map((split) => ({
      userId: split.userId,
      amount: split.amount,
      percentage: split.percentage,
      shares: split.shares,
    })),
  };
}

interface TransactionItem {
  type: "expense" | "income";
  amount: number;
  category: string;
  categoryAlreadyResolved?: boolean;
  // "user" when the user picked this row's category themselves. Optional;
  // read only with the category resolver on, and only from a signed-in user.
  categorySource?: string;
  currency: string;
  date: string;
  clientCreatedAt?: string;
  description?: string;
  merchant?: string;
  merchantId?: string;
  merchantAutoResolutionBlocked?: boolean;
  merchantStructuredName?: string;
  breakdown?: string[];
  receiptImageUrl?: string;
  customSplits?: CustomSplits;
  payerUserId?: string;
  accountId?: string;
  clientRecordId?: string;
  clientMutationId?: string;
  idempotencyKey?: string;
  // Income-specific fields
  ownerType?: "me" | "partner" | "household";
  privacyScope?: "private" | "balances_only" | "full";
  // Recurring support
  isRecurring?: boolean;
  recurrence_rule?: {
    frequency: string;
    anchor_date: string;
    end_date?: string;
    interval?: number;
    reminder?: {
      enabled: boolean;
      value: number;
      unit: "days" | "hours";
    };
  };
  // A payment of a recurring series of a file import (recurringSeries).
  recurringImport?: { seriesId?: string };
}

interface RequestBody {
  fileImportLease?: string;
  userId?: string;
  debugTraceId?: string;
  manualImportMode?: boolean;
  householdId?: string;
  isPortfolio?: boolean;
  progressOffset?: number;
  progressTotal?: number;
  skipSemanticDuplicates?: boolean;
  transactions: TransactionItem[];
  // One push confirmation for the saving user ({ version: 1 }).
  actorNotification?: unknown;
  // Planning read: detect the recurring series of these rows, save nothing.
  planRecurringSeries?: boolean;
  // The planning read's rows. Not `transactions`: a deployment that does not
  // know the planning read then refuses the request instead of saving them.
  rows?: RequestBody["transactions"];
  // The recurring series the rows of a file import belong to.
  recurringSeries?: unknown;
}

interface SavedTransaction {
  id: string;
  index: number;
  type: "expense" | "income";
  success: boolean;
  duplicate?: boolean;
  duplicateKind?: "request" | "semantic" | "recurring_occurrence";
  error?: string;
  code?: string;
  /** The row was not refused: the same request can still save it. */
  retryable?: true;
  data?: any;
  recurring?: RecurringRowResult;
}

interface PreparedTransactionRecord {
  index: number;
  type: "expense" | "income";
  record: any;
  customSplits?: CustomSplits | null;
  payerUserId?: string | null;
  importRequestKey: string | null;
  seriesId?: string | null;
  /** Other categories an earlier import can have stored this row with. */
  earlierCategories: string[];
  /** The user taught a category for this shop, whichever it is. */
  isTaught: boolean;
}

export interface SaveTransactionsBatchSuccess {
  success: boolean;
  data: any[];
  results: SavedTransaction[];
  summary: {
    total: number;
    succeeded: number;
    failed: number;
  };
  shared: boolean;
  resolvedUserId: string;
  recurringSeries?: RecurringSeriesSummary[];
}

export interface RecurringSeriesPlanEntry {
  seriesId: string;
  rowIndexes: number[];
  frequency: string;
  interval: number;
  firstDate: string;
  lastDate: string;
  existingRecurringId: string | null;
  paymentCount: number;
  ended: boolean;
  endDate: string | null;
  nextOccurrenceDate: string | null;
}

export interface RecurringSeriesPlan {
  success: true;
  plan: { today: string | null; series: RecurringSeriesPlanEntry[] };
}

interface SaveBatchProgressEvent {
  stage: string;
  message: string;
  currentItem?: number;
  totalItems?: number;
}

type SaveBatchProgressCallback = (event: SaveBatchProgressEvent) => void;

const STREAM_KEEPALIVE_INTERVAL_MS = 15000;
const IMPORT_REQUEST_REPLAY_MESSAGE =
  "This import chunk was already saved. Skipping duplicate replay.";

class SaveTransactionsBatchError extends Error {
  status: number;
  code: string;
  // Set when the cause was already reported, so no layer reports it again.
  reported = false;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = "SaveTransactionsBatchError";
    this.status = status;
    this.code = code ?? resolveErrorCode(status);
  }
}

/** The key a row was sent with, which it is stored and recognized by. */
function explicitRowKey(tx: {
  idempotencyKey?: unknown;
  clientMutationId?: unknown;
}): string | null {
  const key = typeof tx.idempotencyKey === "string"
    ? tx.idempotencyKey
    : tx.clientMutationId;
  return typeof key === "string" ? key.trim() || null : null;
}

function createFallbackCategoryContext(): CategoryContext {
  const merged = mergeAllowedCategories({
    customCategories: [],
    includeLegacyCategories: true,
  });
  return {
    allowedExpenseSet: merged.allowedExpenseSet,
    allowedIncomeSet: merged.allowedIncomeSet,
    preferences: [],
    remaps: [],
  };
}

function resolveErrorCode(status: number): string {
  if (status === 401 || status === 403) return "UNAUTHORIZED";
  if (status === 404) return "NOT_FOUND";
  if (status >= 500) return "SERVER_ERROR";
  return "VALIDATION_ERROR";
}

function errorResponse(message: string, status = 400, code?: string): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: message,
      code: code ?? resolveErrorCode(status),
    }),
    {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}

function formatSSEEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function normalizeProgressCount(value: unknown): number | null {
  if (!isFiniteNumber(value)) return null;
  return Math.max(0, Math.trunc(value));
}

function resolveProgressTotal(body: RequestBody): number {
  const requested = normalizeProgressCount(body.progressTotal);
  const actual = body.transactions.length;
  if (requested == null || requested < actual) {
    return actual;
  }
  return requested;
}

function resolveProgressOffset(body: RequestBody, total: number): number {
  const requested = normalizeProgressCount(body.progressOffset) ?? 0;
  return Math.min(requested, total);
}

function shouldEmitValidationProgress(index: number, total: number): boolean {
  const current = index + 1;
  return current === 1 || current === total || current % 10 === 0;
}

function createProgressEmitter(
  body: RequestBody,
  onProgress?: SaveBatchProgressCallback,
) {
  const totalItems = resolveProgressTotal(body);
  const progressOffset = resolveProgressOffset(body, totalItems);
  let lastCurrentItem = progressOffset;

  return (stage: string, message: string, currentLocalItem?: number) => {
    if (!onProgress) return;

    const normalizedCurrent =
      currentLocalItem == null
        ? undefined
        : Math.max(
            lastCurrentItem,
            Math.min(
              totalItems,
              progressOffset + Math.max(0, Math.trunc(currentLocalItem)),
            ),
          );

    if (normalizedCurrent != null) {
      lastCurrentItem = normalizedCurrent;
    }

    onProgress({
      stage,
      message,
      currentItem: normalizedCurrent,
      totalItems,
    });
  };
}

async function runWithConcurrencyLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<unknown>,
): Promise<void> {
  if (items.length === 0) return;
  const safeLimit = Math.max(1, Math.trunc(limit));

  for (let start = 0; start < items.length; start += safeLimit) {
    const batch = items.slice(start, start + safeLimit);
    await Promise.allSettled(
      batch.map((item, index) => worker(item, start + index)),
    );
  }
}

export async function saveTransactionsBatchInternal(
  req: Request,
  body: RequestBody,
  onProgress?: SaveBatchProgressCallback,
): Promise<SaveTransactionsBatchSuccess> {
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new SaveTransactionsBatchError("Server configuration error", 500);
  }

  const emitProgress = createProgressEmitter(body, onProgress);
  emitProgress("started", "Preparing import...", 0);

  const fileImportLease = sanitizeUuid(body.fileImportLease);
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        "X-Client-Info": "moneko-save-transactions-batch",
        ...(fileImportLease
          ? { "X-Moneko-File-Import-Lease": fileImportLease }
          : {}),
      },
    },
  });

  // Authenticate
  const authResult = await authenticateUserOrInternalSecret(req, supabase);
  if (!authResult.success) {
    throw new SaveTransactionsBatchError(
      authResult.error || "Unauthorized",
      authResult.statusCode ?? 401,
    );
  }

  if (
    body.fileImportLease !== undefined &&
    (!authResult.isInternalService || !fileImportLease)
  ) {
    throw new SaveTransactionsBatchError("Invalid import worker lease", 403);
  }

  const userId = authResult.isInternalService
    ? sanitizeUuid(body.userId)
    : authResult.userId;

  if (!userId) {
    throw new SaveTransactionsBatchError("userId is required", 400);
  }
  const resolvedUserId = userId;

  let actorName = "Someone";
  try {
    const { data: appUser } = await supabase
      .from("users")
      .select("full_name")
      .eq("id", resolvedUserId)
      .maybeSingle();
    if (appUser?.full_name && String(appUser.full_name).trim().length > 0) {
      actorName = appUser.full_name as string;
    }
  } catch (_) {}

  // Resolve user contact
  let contactId: string | null = null;
  const { data: contact } = await supabase
    .from("user_contacts")
    .select("id, preferred_currency")
    .eq("user_id", resolvedUserId)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (contact) {
    contactId = contact.id;
  }

  const isPortfolio = body.isPortfolio === true;
  const requestedHouseholdId = sanitizeUuid(body.householdId ?? null);

  // Verify household membership if household mode
  let resolvedHouseholdId: string | null = null;
  let householdMembers: { user_id: string }[] = [];

  let householdAutoSplitSettings: HouseholdAutoSplitSettings = {
    autoSplitEnabled: true,
    defaultConfig: null,
  };

  if (requestedHouseholdId) {
    const { data: membership, error: membershipError } = await supabase
      .from("household_members")
      .select("id")
      .eq("household_id", requestedHouseholdId)
      .eq("user_id", resolvedUserId)
      .maybeSingle();

    if (membershipError) {
      console.error(
        "[save-transactions-batch] Failed to verify household membership:",
        membershipError,
      );
      await reportEdgeFunctionError({
        functionName: "save-transactions-batch",
        error: membershipError,
        code: "HOUSEHOLD_MEMBERSHIP_READ_FAILED",
        phase: "verify_household_membership",
        persistence: "not_persisted",
        userId: resolvedUserId,
        context: { householdId: requestedHouseholdId },
      });
      const failure = new SaveTransactionsBatchError(
        "Failed to verify household membership",
        500,
      );
      failure.reported = true;
      throw failure;
    }

    if (!membership) {
      // UNAUTHORIZED says nothing was stored, so a request whose every row an
      // earlier attempt stored before the user left the Space answers
      // differently. With only some rows stored the request is not saved; the
      // stored ones are recognized by their keys wherever it is sent next.
      const keys = body.transactions.map((tx, index) =>
        explicitRowKey(tx) ?? buildImportRequestKey(body.debugTraceId, index),
      );
      const distinctKeys = [
        ...new Set(keys.filter((key): key is string => !!key)),
      ];
      if (keys.length > 0 && keys.every((key) => key !== null)) {
        const stored = await selectRowsByImportKeys<{
          id: string;
          import_request_key: string;
        }>(distinctKeys, (chunk, withCount) =>
          supabase
            .from("expenses")
            .select(
              "id, import_request_key",
              withCount ? { count: "exact" } : undefined,
            )
            .eq("user_id", resolvedUserId)
            // Deleted rows too: they were stored, and keep their key.
            .in("import_request_key", chunk),
        );
        if (stored.error) {
          await reportEdgeFunctionError({
            functionName: "save-transactions-batch",
            error: stored.error,
            severity: "warning",
            code: "IMPORT_REPLAY_LOOKUP_FAILED",
            phase: "verify_household_membership",
            retryable: true,
            persistence: "unknown",
            userId: resolvedUserId,
            context: { householdId: requestedHouseholdId },
          });
          const failure = new SaveTransactionsBatchError(
            "Could not check import duplicates",
            503,
          );
          failure.reported = true;
          throw failure;
        }
        const storedKeys = new Set(
          stored.data.map((row) => row.import_request_key),
        );
        if (distinctKeys.every((key) => storedKeys.has(key))) {
          throw new SaveTransactionsBatchError(
            SAVED_NOT_ACCESSIBLE.error,
            403,
            SAVED_NOT_ACCESSIBLE.code,
          );
        }
      }
      throw new SaveTransactionsBatchError(
        "Forbidden household scope",
        403,
        "UNAUTHORIZED",
      );
    }

    if (!isPortfolio) {
      resolvedHouseholdId = requestedHouseholdId;

      const { data: members, error: membersError } = await supabase
        .from("household_members")
        .select("user_id")
        .eq("household_id", requestedHouseholdId);

      if (membersError || !members || members.length === 0) {
        const error = membersError ?? new Error("NO_ACTIVE_HOUSEHOLD_MEMBERS");
        console.error(
          "[save-transactions-batch] Failed to load household members for split:",
          error,
        );
        // Nothing is saved and the caller retries the 503.
        await reportEdgeFunctionError({
          functionName: "save-transactions-batch",
          error,
          severity: "warning",
          code: "HOUSEHOLD_MEMBERS_READ_FAILED",
          phase: "load_household_members_for_split",
          retryable: true,
          persistence: "not_persisted",
          userId: resolvedUserId,
          context: { householdId: requestedHouseholdId },
        });
        const failure = new SaveTransactionsBatchError(
          "Unable to load household members for split",
          503,
          "SERVER_ERROR",
        );
        failure.reported = true;
        throw failure;
      }

      householdMembers = members;
      householdAutoSplitSettings = await fetchHouseholdAutoSplitSettings(
        supabase,
        requestedHouseholdId,
      );
      console.log("[HouseholdAutoSplitTrace]", {
        debugTraceId: body.debugTraceId ?? null,
        householdId: requestedHouseholdId,
        memberCount: householdMembers.length,
        autoSplitEnabled: householdAutoSplitSettings.autoSplitEnabled,
        defaultSplitType:
          householdAutoSplitSettings.defaultConfig?.splitType ?? "equal",
        transactionCount: body.transactions.length,
      });
    }
  }

  const scopeHouseholdId: string | null =
    resolvedHouseholdId ??
    (isPortfolio ? (requestedHouseholdId ?? null) : null);
  const invalidAccountSentinel = "__invalid__";
  const accountResolutionCache = new Map<string, string | null>();
  const uniqueRequestedAccountIds = new Set<string>();

  async function resolveAccountForImportRow(
    requestedAccountId: string | null,
    hasRequestedAccountId: boolean,
    currency: string,
    index: number,
  ): Promise<string | null | typeof invalidAccountSentinel> {
    const householdScopeId = scopeHouseholdId ?? null;

    if (requestedAccountId) {
      uniqueRequestedAccountIds.add(requestedAccountId);
    }

    const cacheKey = `${scopeHouseholdId ?? "personal"}:${currency}:${
      hasRequestedAccountId
        ? (requestedAccountId ?? "__unassigned__")
        : "__default__"
    }`;
    if (accountResolutionCache.has(cacheKey)) {
      return accountResolutionCache.get(cacheKey) ?? null;
    }

    let resolvedAccountId: string | null | typeof invalidAccountSentinel;
    if (requestedAccountId) {
      const accountInScope = await assertAccountInScope(
        supabase,
        requestedAccountId,
        {
          userId: resolvedUserId,
          householdId: householdScopeId,
          currency,
        },
      );
      if (!accountInScope) {
        resolvedAccountId = invalidAccountSentinel;
      } else {
        resolvedAccountId = requestedAccountId;
      }
    } else if (hasRequestedAccountId) {
      resolvedAccountId = null;
    } else {
      resolvedAccountId = await resolveDefaultAccountId(supabase, {
        userId: resolvedUserId,
        householdId: householdScopeId,
        currency,
      });
    }

    if (resolvedAccountId !== invalidAccountSentinel) {
      accountResolutionCache.set(cacheKey, resolvedAccountId);
    }

    return resolvedAccountId;
  }

  // The recurring series a file import's rows belong to (planning read).
  const parsedSeries = parseRecurringSeriesSpecs(
    body.recurringSeries,
    body.manualImportMode === true,
  );
  if (!parsedSeries.ok) {
    throw new SaveTransactionsBatchError(
      parsedSeries.error,
      400,
      "RECURRING_SERIES_INVALID",
    );
  }
  const seriesSpecs = parsedSeries.specs;
  // Type, currency and wallet of a series' first row; its other rows match it.
  const seriesShapes = new Map<string, string>();

  // Prepare batch inserts
  const preparedRecords: PreparedTransactionRecord[] = [];
  const validationErrors: { index: number; error: string; code?: string }[] =
    [];

  let categoryContext = createFallbackCategoryContext();
  // Null unless the category resolver is switched on for this user.
  let categoryResolver: CategoryResolverSession | null = null;
  const categoryOrigins: Record<string, number> = {};
  // Names the user chose themselves, the only ones saved as new categories
  // when the resolver is on.
  const userChosenCategories = {
    expense: new Set<string>(),
    income: new Set<string>(),
  };
  // A file import is the user's own data: from the signed-in user, or from the
  // import worker holding that user's job lease. Every other internal caller
  // (bots, email import) sends categories a model chose.
  const isUserFileImport =
    body.manualImportMode === true &&
    (!authResult.isInternalService || fileImportLease !== null);
  try {
    categoryContext = await loadCategoryContext({
      supabase,
      userId,
      includeLegacyCategories:
        !authResult.isInternalService || isUserFileImport,
    });
    categoryResolver = await openCategoryResolverSession({ supabase, userId });
  } catch (error) {
    console.error(
      "[save-transactions-batch] Failed to load category context:",
      error,
    );
    throw error;
  }

  const untaughtCategoryContext = {
    ...categoryContext,
    preferences: [],
    confirmedPreferences: [],
    remaps: [],
  };

  emitProgress("validating", "Checking transactions...", 0);
  const shouldRecoverManualImportDates = body.manualImportMode === true;

  for (let i = 0; i < body.transactions.length; i++) {
    const tx = body.transactions[i];

    const merchantPolicyError = merchantAutoResolutionValidationError(
      tx.merchantAutoResolutionBlocked,
    );
    if (merchantPolicyError) {
      validationErrors.push({ index: i, error: merchantPolicyError });
      continue;
    }

    // Basic validation
    const normalizedInput = normalizeBatchTransactionInput({
      type: tx.type,
      amount: tx.amount,
    });
    if (!normalizedInput.ok) {
      validationErrors.push({ index: i, error: normalizedInput.error });
      continue;
    }
    tx.type = normalizedInput.type;
    tx.amount = normalizedInput.amount;

    if (tx.merchant !== undefined && tx.merchant !== null) {
      if (typeof tx.merchant !== "string") {
        validationErrors.push({ index: i, error: "merchant must be a string" });
        continue;
      }
      if (tx.merchant.trim().length > 255) {
        validationErrors.push({
          index: i,
          error: "merchant must be less than 256 characters",
        });
        continue;
      }
    }

    if (!tx.date) {
      validationErrors.push({ index: i, error: "Missing date" });
      continue;
    }

    const normalizedDate = normalizeBatchDateInput({
      value: tx.date,
      manualImportMode: shouldRecoverManualImportDates,
    });
    if (!normalizedDate) {
      validationErrors.push({
        index: i,
        error: "date must be a valid calendar date",
      });
      continue;
    }
    tx.date = normalizedDate;

    if (tx.recurrence_rule) {
      const normalizedAnchorDate = normalizeBatchDateInput({
        value: tx.recurrence_rule.anchor_date,
        manualImportMode: shouldRecoverManualImportDates,
      });
      if (!normalizedAnchorDate) {
        validationErrors.push({
          index: i,
          error: "recurrence_rule.anchor_date must be a valid calendar date",
        });
        continue;
      }

      const normalizedEndDate =
        tx.recurrence_rule.end_date == null
          ? undefined
          : normalizeBatchDateInput({
              value: tx.recurrence_rule.end_date,
              manualImportMode: shouldRecoverManualImportDates,
            });

      if (tx.recurrence_rule.end_date != null && !normalizedEndDate) {
        validationErrors.push({
          index: i,
          error: "recurrence_rule.end_date must be a valid calendar date",
        });
        continue;
      }

      tx.recurrence_rule = {
        ...tx.recurrence_rule,
        anchor_date: normalizedAnchorDate,
        ...(normalizedEndDate ? { end_date: normalizedEndDate } : {}),
      };
    }

    // A row keeps the currency it names; a missing or unsupported one is
    // refused rather than saved as a guessed default.
    const currency = parseSupportedCurrency(tx.currency);
    if (!currency) {
      validationErrors.push({
        index: i,
        error: "A supported currency is required",
      });
      continue;
    }
    // Same rule as save-expense/save-income: an amount that rounds to zero
    // cents (or overflows) is not a transaction.
    const amountCents = positiveTransactionCents(tx.amount);
    if (amountCents === null) {
      validationErrors.push({ index: i, error: "Invalid amount" });
      continue;
    }
    const rawCategory = String(tx.category ?? "");
    const categoryInput = {
      rawCategory: tx.category,
      description: tx.description,
      merchant: tx.merchant,
      transactionType: tx.type === "income" ? "income" : "expense",
      ctx: categoryContext,
      categoryAlreadyResolved: tx.categoryAlreadyResolved === true,
      modelChoseCategory: authResult.isInternalService && !isUserFileImport,
    } as const;
    let resolvedCategory: {
      category: string;
      usedFallback: boolean;
      origin?: string;
    };
    if (categoryResolver) {
      const resolution = await resolveBatchCategoryWithResolver({
        ...categoryInput,
        merchantId: sanitizeUuid(tx.merchantId),
        // Only the user's own app can say the user picked the category.
        userChoseCategory:
          !authResult.isInternalService && tx.categorySource === "user",
        keepUnlistedCategory: isUserFileImport,
        session: categoryResolver,
        // Membership of this space was verified above.
        householdId: scopeHouseholdId,
      });
      categoryOrigins[resolution.origin] =
        (categoryOrigins[resolution.origin] ?? 0) + 1;
      if (resolution.origin === "explicit") {
        userChosenCategories[categoryInput.transactionType].add(
          resolution.category,
        );
      }
      resolvedCategory = resolution;
    } else {
      resolvedCategory = resolveBatchCategoryForStorage(categoryInput);
    }
    const effectiveCategory = resolvedCategory.category;
    // The category is part of the key stored duplicates are found by, and the
    // row can be from before the user taught this one, or from 6.0.3.
    const untaughtCategory = resolveBatchCategoryForStorage({
      ...categoryInput,
      ctx: untaughtCategoryContext,
    }).category;
    // Also when the category taught now is the one the file leads to: only the
    // stored rows still tell the one taught in between.
    const isTaught =
      untaughtCategory !== effectiveCategory ||
      resolvedCategory.origin === "preference" ||
      hasTaughtCategory(categoryInput);
    const earlierCategories = [
      untaughtCategory,
      ...(tx.type !== "income" &&
      normalizeBatchCategory(tx.category).category === "uncategorized"
        ? CATEGORIES_GUESSED_BY_6_0_3
        : []),
    ].filter((category) => category !== effectiveCategory);
    if (resolvedCategory.usedFallback && rawCategory.trim().length > 0) {
      // The saved category is a fallback; the user's text never leaves here.
      reportEdgeFunctionErrorInBackground({
        functionName: "save-transactions-batch",
        error: new Error("CATEGORY_SANITIZE_FALLBACK"),
        severity: "warning",
        code: "CATEGORY_SANITIZE_FALLBACK",
        phase: "sanitize_category",
        recovery: "degraded",
        context: {
          index: i,
          transactionType: tx.type || "expense",
          rawCategoryLength: rawCategory.length,
        },
      });
    }

    const txRecord = tx as unknown as Record<string, unknown>;
    const hasCamelAccountId = Object.prototype.hasOwnProperty.call(
      txRecord,
      "accountId",
    );
    const hasSnakeAccountId = Object.prototype.hasOwnProperty.call(
      txRecord,
      "account_id",
    );
    const hasRequestedAccountId = hasCamelAccountId || hasSnakeAccountId;
    const requestedAccountIdRaw = hasCamelAccountId
      ? txRecord.accountId
      : hasSnakeAccountId
        ? txRecord.account_id
        : undefined;
    const requestedAccountId =
      requestedAccountIdRaw == null ||
      String(requestedAccountIdRaw).trim().length === 0
        ? null
        : sanitizeUuid(String(requestedAccountIdRaw));
    if (
      hasRequestedAccountId &&
      requestedAccountIdRaw != null &&
      String(requestedAccountIdRaw).trim().length > 0 &&
      !requestedAccountId
    ) {
      validationErrors.push({ index: i, error: "Invalid accountId format" });
      continue;
    }
    const resolvedAccountId = await resolveAccountForImportRow(
      requestedAccountId,
      hasRequestedAccountId,
      currency,
      i,
    );
    if (resolvedAccountId === invalidAccountSentinel) {
      validationErrors.push({
        index: i,
        error: "Provided accountId does not belong to this scope",
      });
      continue;
    }

    const accountIdForRecord = resolvedAccountId || null;
    const householdIdForRecord = scopeHouseholdId;
    const idempotencyKey = explicitRowKey(tx);
    const importRequestKey =
      idempotencyKey ?? buildImportRequestKey(body.debugTraceId, i);
    if (
      importRequestKey?.startsWith("file-import-v1:") &&
      (!authResult.isInternalService || !fileImportLease)
    ) {
      validationErrors.push({ index: i, error: "Invalid import request key" });
      continue;
    }

    const seriesId = rowSeriesId(tx.recurringImport);
    if (seriesId !== null) {
      const spec = seriesId ? seriesSpecs.get(seriesId) : undefined;
      if (!spec) {
        validationErrors.push({
          index: i,
          error: "recurringImport.seriesId names no series of recurringSeries",
          code: "RECURRING_SERIES_UNKNOWN",
        });
        continue;
      }
      const shape = [
        tx.type === "income" ? "income" : "expense",
        currency,
        accountIdForRecord ?? "",
      ].join("|");
      const firstShape = seriesShapes.get(seriesId);
      if (tx.date < spec.firstDate || tx.date > spec.lastDate) {
        validationErrors.push({
          index: i,
          error:
            "A recurring series row must be dated from its series' firstDate to its lastDate",
          code: "RECURRING_SERIES_DATE_OUTSIDE_SPAN",
        });
        continue;
      }
      if (
        tx.isRecurring === true ||
        (firstShape !== undefined && firstShape !== shape)
      ) {
        validationErrors.push({
          index: i,
          error:
            "A recurring series row must be an ordinary row with the series' type, currency and wallet",
          code: "RECURRING_SERIES_ROW_MISMATCH",
        });
        continue;
      }
      if (firstShape === undefined) seriesShapes.set(seriesId, shape);
    }

    // import_semantic_key is not sent: the expenses trigger computes it.
    const baseRecord = {
      id: crypto.randomUUID(),
      contact_id: contactId,
      user_id: userId,
      account_id: accountIdForRecord,
      amount_cents: amountCents,
      category: effectiveCategory,
      date: tx.date,
      raw_text: tx.description || "",
      merchant:
        typeof tx.merchant === "string" && tx.merchant.trim().length > 0
          ? tx.merchant.trim()
          : null,
      merchant_structured_name:
        typeof tx.merchantStructuredName === "string" &&
        tx.merchantStructuredName.trim().length > 0
          ? tx.merchantStructuredName.trim().slice(0, 255)
          : typeof tx.merchant === "string" && tx.merchant.trim().length > 0
            ? tx.merchant.trim()
            : null,
      merchant_id: sanitizeUuid(tx.merchantId),
      ...merchantAutoResolutionPatch(tx.merchantAutoResolutionBlocked),
      currency: currency,
      breakdown: tx.breakdown ?? null,
      receipt_image_url: tx.receiptImageUrl || null,
      created_at: tx.clientCreatedAt || new Date().toISOString(),
      household_id: householdIdForRecord,
      is_recurring: tx.isRecurring === true,
      recurrence_rule:
        tx.isRecurring === true ? tx.recurrence_rule || null : null,
      idempotency_key: idempotencyKey,
      import_request_key: importRequestKey,
    };

    if (tx.type === "income") {
      preparedRecords.push({
        index: i,
        type: "income",
        record: {
          ...baseRecord,
          type: "income",
          owner_type: tx.ownerType || "me",
          privacy_scope: tx.privacyScope || "full",
          household_id:
            resolvedHouseholdId || (isPortfolio ? requestedHouseholdId : null),
        },
        customSplits: tx.customSplits,
        payerUserId: tx.payerUserId,
        importRequestKey,
        seriesId,
        earlierCategories,
        isTaught,
      });
    } else {
      preparedRecords.push({
        index: i,
        type: "expense",
        record: {
          ...baseRecord,
          type: "expense",
        },
        customSplits: tx.customSplits,
        payerUserId: tx.payerUserId,
        importRequestKey,
        seriesId,
        earlierCategories,
        isTaught,
      });
    }

    if (shouldEmitValidationProgress(i, body.transactions.length)) {
      emitProgress("validating", "Checking transactions...", i + 1);
    }
  }
  if (categoryResolver) {
    // Counts and codes only; never transaction content.
    console.info("[save-transactions-batch] category resolver", {
      rowCount: body.transactions.length,
      origins: categoryOrigins,
      lookups: categoryResolver.lookups,
    });
  }

  console.log("[save-transactions-batch] Scope summary:", {
    debugTraceId: body.debugTraceId,
    transactionCount: body.transactions.length,
    requestedHouseholdId,
    resolvedHouseholdId,
    scopeHouseholdId,
    uniqueRequestedAccountIds: [...uniqueRequestedAccountIds],
    cachedAccountResolutions: accountResolutionCache.size,
    validationErrorCount: validationErrors.length,
    validationErrorSummary: validationErrors.reduce<Record<string, number>>(
      (summary, err) => {
        summary[err.error] = (summary[err.error] ?? 0) + 1;
        return summary;
      },
      {},
    ),
  });

  const results: SavedTransaction[] = [];
  let processedCount = validationErrors.length;

  // Add validation errors to results
  for (const err of validationErrors) {
    results.push({
      id: "",
      index: err.index,
      type: body.transactions[err.index]?.type || "expense",
      success: false,
      error: err.error,
      ...(err.code ? { code: err.code } : {}),
    });
  }

  const duplicateRequestKeys = new Map<string, Record<string, unknown>>();
  const deletedRequestKeys = new Map<string, string>();
  const duplicateSemanticKeyCounts = new Map<string, number>();
  // The semantic key of each row, as the database will store it.
  const semanticKeyOf = new Map<PreparedTransactionRecord, string>();
  // The other keys a row may be stored under (its earlierCategories).
  const earlierKeysOf = new Map<PreparedTransactionRecord, string[]>();
  const storedCountKey = (prepared: PreparedTransactionRecord, key: string) =>
    `${prepared.record.is_recurring === true ? "template" : "ordinary"}:${key}`;
  const requestKeys = preparedRecords
    .map((record) => record.importRequestKey)
    .filter((key): key is string => !!key);

  // Nothing is saved yet; the client retries the whole request.
  const failDuplicateCheck = async (
    error: unknown,
    phase: string,
  ): Promise<never> => {
    await reportEdgeFunctionError({
      functionName: "save-transactions-batch",
      error,
      severity: "warning",
      code: "IMPORT_DUPLICATE_CHECK_FAILED",
      phase,
      retryable: true,
      persistence: "not_persisted",
      userId: resolvedUserId,
    });
    const failure = new SaveTransactionsBatchError(
      "Could not check import duplicates",
      503,
    );
    failure.reported = true;
    throw failure;
  };

  // A shop can be taught more than once, and only the stored rows still tell
  // the category it had in between. Those of the same day and amount name the
  // categories to look under; the database compares everything else.
  if (body.skipSemanticDuplicates === true) {
    const taught = preparedRecords.filter(({ isTaught }) => isTaught);
    const stored = await selectRowsByImportKeys<any>(
      taught.map(({ record }) => record.date),
      (days, withCount) =>
        supabase
          .from("expenses")
          .select(
            "id, date, amount_cents, category",
            withCount ? { count: "exact" } : undefined,
          )
          .eq("user_id", resolvedUserId)
          .is("deleted_at", null)
          .in("date", days),
    );
    if (stored.error) {
      await failDuplicateCheck(stored.error, "load_earlier_categories");
    }
    for (const { record, earlierCategories } of taught) {
      for (const row of stored.data) {
        if (
          row.date === record.date &&
          Number(row.amount_cents) === record.amount_cents &&
          row.category &&
          ![record.category, ...earlierCategories].includes(row.category)
        ) {
          earlierCategories.push(row.category);
        }
      }
    }
  }

  // The database computes the stored key (its trigger overwrites any sent
  // value), so it is asked for each row's key, from the values the row is
  // inserted with, and for the rows already stored with it. Rows this
  // request stored (a resend after a lost reply, or an earlier attempt still
  // running) are left out of that count in the same statement: they are
  // answered as replays below, never as stored duplicates. Never rejects.
  const readStoredKeys = (
    rows: ReadonlyArray<{
      prepared: PreparedTransactionRecord;
      category: string;
    }>,
  ) =>
    readStoredSemanticKeys(
      supabase,
      rows.map(({ prepared: { record }, category }) => ({
        user_id: record.user_id,
        household_id: record.household_id,
        account_id: record.account_id,
        type: record.type,
        date: record.date,
        amount_cents: record.amount_cents,
        currency: record.currency,
        category,
        raw_text: record.raw_text,
        is_recurring: record.is_recurring === true,
      })),
      { userId: resolvedUserId, requestKeys },
    );
  const earlierKeyRows =
    body.skipSemanticDuplicates === true
      ? preparedRecords.flatMap((prepared) =>
          prepared.earlierCategories.map((category) => ({
            prepared,
            category,
          })),
        )
      : [];
  const storedSemanticKeysRead =
    body.skipSemanticDuplicates === true
      ? Promise.all([
          readStoredKeys(
            preparedRecords.map((prepared) => ({
              prepared,
              category: prepared.record.category,
            })),
          ),
          readStoredKeys(earlierKeyRows),
        ])
      : null;

  if (fileImportLease && requestKeys.length > 0) {
    // Semantic keys are read with the other rows below; this asks only for
    // the rows of the job stored before.
    const { data, error } = await supabase.rpc("file_import_existing_keys", {
      p_job: requestKeys[0].split(":")[1],
      p_request_keys: requestKeys,
      p_semantic_keys: [],
    });
    if (error || !Array.isArray(data)) {
      throw new SaveTransactionsBatchError(
        "Could not check import duplicates",
        503,
      );
    }
    for (const row of data) {
      if (row.request_key)
        duplicateRequestKeys.set(row.request_key, { id: row.existing_id });
    }
  } else if (requestKeys.length > 0) {
    // Keys travel in the read's URL; each read carries as many as fit and
    // is paged by id until every matching row is read.
    const existingRequestRows = await selectRowsByImportKeys<any>(
      requestKeys,
      (chunk, withCount) =>
        supabase
          .from("expenses")
          .select(
            "id, import_request_key, import_semantic_key, split_group_id, household_id, amount_cents, currency, raw_text, is_recurring, category, deleted_at",
            withCount ? { count: "exact" } : undefined,
          )
          .eq("user_id", resolvedUserId)
          .in("import_request_key", chunk),
    );

    if (existingRequestRows.error) {
      console.error(
        "[save-transactions-batch] Failed to load import request keys:",
        existingRequestRows.error,
      );
      // The unique (user_id, import_request_key) index refuses a second copy
      // of a row this request stored before, and that insert answers as the
      // replay. With duplicates skipped, those rows are also needed to count
      // stored duplicates: without them a resend counts its own rows as
      // stored duplicates of the identical rows sent with them, and skips
      // rows that were never saved.
      if (body.skipSemanticDuplicates === true) {
        await failDuplicateCheck(
          existingRequestRows.error,
          "load_import_request_keys",
        );
      }
    } else if (Array.isArray(existingRequestRows.data)) {
      for (const existingRow of existingRequestRows.data) {
        const existingId =
          typeof existingRow.id === "string" ? existingRow.id : "";
        const requestKey =
          typeof existingRow.import_request_key === "string"
            ? existingRow.import_request_key
            : null;
        if (requestKey && existingRow.deleted_at) {
          deletedRequestKeys.set(requestKey, existingId);
        } else if (requestKey) {
          duplicateRequestKeys.set(requestKey, {
            ...existingRow,
            id: existingId,
          });
        }
      }
    }
  }

  if (storedSemanticKeysRead) {
    const [storedSemanticKeys, storedEarlierKeys] =
      await storedSemanticKeysRead;
    const readError = storedSemanticKeys.error ?? storedEarlierKeys.error;
    if (readError) {
      console.error(
        "[save-transactions-batch] Failed to load import semantic keys:",
        readError,
      );
      // Without the stored keys the requested duplicate skip cannot work and
      // every matching row would be imported again.
      await failDuplicateCheck(readError, "load_import_semantic_keys");
    }
    // Rows asked in different calls may share a key: one count is used. A
    // template row also counts stored templates, an ordinary row does not.
    const countStored = (
      prepared: PreparedTransactionRecord,
      { key, stored }: StoredSemanticKey,
    ) => {
      const countKey = storedCountKey(prepared, key);
      if (!duplicateSemanticKeyCounts.has(countKey)) {
        duplicateSemanticKeyCounts.set(countKey, stored);
      }
    };
    storedSemanticKeys.data.forEach((answer, position) => {
      semanticKeyOf.set(preparedRecords[position], answer.key);
      countStored(preparedRecords[position], answer);
    });
    storedEarlierKeys.data.forEach((answer, position) => {
      const { prepared } = earlierKeyRows[position];
      earlierKeysOf.set(prepared, [
        ...(earlierKeysOf.get(prepared) ?? []),
        answer.key,
      ]);
      countStored(prepared, answer);
    });
  }

  const expenseRecords: any[] = [];
  const expenseMeta: Array<{
    index: number;
    customSplits?: CustomSplits | null;
    payerUserId?: string | null;
  }> = [];
  const incomeRecords: any[] = [];
  const incomeMeta: Array<{
    index: number;
    customSplits?: CustomSplits | null;
    payerUserId?: string | null;
  }> = [];
  // Stored copies already matched by a row of this request, per key.
  const matchedSemanticKeyCounts = new Map<string, number>();
  // The rows of each recurring series, written together by the database.
  const seriesWork = new Map<
    string,
    {
      newRows: PreparedTransactionRecord[];
      storedRows: Array<{
        prepared: PreparedTransactionRecord;
        semanticKey: string;
        result: SavedTransaction;
      }>;
      replayed: SavedTransaction[];
    }
  >();
  const workOf = (seriesId: string) => {
    let work = seriesWork.get(seriesId);
    if (!work) {
      work = { newRows: [], storedRows: [], replayed: [] };
      seriesWork.set(seriesId, work);
    }
    return work;
  };

  // Ordinary rows take the stored copies first: the database then decides
  // whether a series row is a payment its series already records.
  const classificationOrder = [
    ...preparedRecords.filter((prepared) => !prepared.seriesId),
    ...preparedRecords.filter((prepared) => prepared.seriesId),
  ];
  for (const prepared of classificationOrder) {
    const requestKey = prepared.importRequestKey;
    if (requestKey && duplicateRequestKeys.has(requestKey)) {
      const existingRow = duplicateRequestKeys.get(requestKey)!;
      const replay: SavedTransaction = {
        id: typeof existingRow["id"] === "string" ? existingRow["id"] : "",
        index: prepared.index,
        type: prepared.type,
        success: false,
        duplicate: true,
        duplicateKind: "request",
        error: IMPORT_REQUEST_REPLAY_MESSAGE,
      };
      results.push(replay);
      if (prepared.seriesId) workOf(prepared.seriesId).replayed.push(replay);
      processedCount += 1;
      continue;
    }

    // Saved by an earlier attempt, then undone or deleted by the user. The
    // key stays taken, so the row cannot be saved again and must not fail, nor
    // fail the series it was sent with. A series' payment names no row.
    if (requestKey && deletedRequestKeys.has(requestKey)) {
      const replay: SavedTransaction = {
        id: prepared.seriesId ? "" : deletedRequestKeys.get(requestKey)!,
        index: prepared.index,
        type: prepared.type,
        success: false,
        duplicate: true,
        duplicateKind: "request",
        error: IMPORT_REQUEST_REPLAY_MESSAGE,
      };
      results.push(replay);
      if (prepared.seriesId) workOf(prepared.seriesId).replayed.push(replay);
      processedCount += 1;
      continue;
    }

    // Set for every row when duplicates are skipped (the read above fails
    // the request otherwise), and never read when they are kept. The first key
    // that still has a stored copy no other row of this request took.
    const ownKey = semanticKeyOf.get(prepared);
    const semanticKey = ownKey
      ? [ownKey, ...(earlierKeysOf.get(prepared) ?? [])].find(
          (key) =>
            (matchedSemanticKeyCounts.get(key) ?? 0) <
            (duplicateSemanticKeyCounts.get(storedCountKey(prepared, key)) ??
              0),
        )
      : undefined;

    if (body.skipSemanticDuplicates === true && semanticKey) {
      matchedSemanticKeyCounts.set(
        semanticKey,
        (matchedSemanticKeyCounts.get(semanticKey) ?? 0) + 1,
      );
      const skipped: SavedTransaction = {
        id: "",
        index: prepared.index,
        type: prepared.type,
        success: false,
        duplicate: true,
        duplicateKind: "semantic",
        error:
          "Matching transaction already exists. Skipping duplicate import.",
      };
      results.push(skipped);
      // A series links the stored row as its payment where it may.
      if (prepared.seriesId) {
        workOf(prepared.seriesId).storedRows.push({
          prepared,
          semanticKey,
          result: skipped,
        });
      }
      processedCount += 1;
      continue;
    }

    if (prepared.seriesId) {
      workOf(prepared.seriesId).newRows.push(prepared);
      continue;
    }

    if (prepared.type === "income") {
      incomeRecords.push(prepared.record);
      incomeMeta.push({
        index: prepared.index,
        customSplits: prepared.customSplits,
        payerUserId: prepared.payerUserId,
      });
      continue;
    }

    expenseRecords.push(prepared.record);
    expenseMeta.push({
      index: prepared.index,
      customSplits: prepared.customSplits,
      payerUserId: prepared.payerUserId,
    });
  }

  const successfulHouseholdRows: Array<{
    type: "expense" | "income";
    row: any;
  }> = [];
  // Database failures of individual rows (not series-guard refusals). The
  // reply lists them per row with HTTP 200, so they are reported once below.
  const rowWriteFailureCodes: string[] = [];

  /** A row deleted since counts: its key stays taken. */
  async function storedImportRequestRowId(
    requestKey: string,
  ): Promise<string | null> {
    const { data, error } = await supabase
      .from("expenses")
      .select("id")
      .eq("user_id", resolvedUserId)
      .eq("import_request_key", requestKey)
      .maybeSingle();
    if (error) {
      console.error(
        "[save-transactions-batch] Failed to load the stored import row:",
        error,
      );
      return null;
    }
    return typeof data?.id === "string" ? data.id : null;
  }

  async function persistPreparedRows(
    type: "expense" | "income",
    records: any[],
    metadata: Array<{
      index: number;
      customSplits?: CustomSplits | null;
      payerUserId?: string | null;
    }>,
  ): Promise<void> {
    if (records.length === 0) return;
    emitProgress(
      type === "income" ? "saving_income" : "saving_expense",
      "Saving transactions...",
      processedCount,
    );

    await runWithConcurrencyLimit(records, 8, async (record, index) => {
      const meta = metadata[index];
      try {
        let writeResult: { data: any; error: any };
        if (
          resolvedHouseholdId &&
          !isPortfolio &&
          householdMembers.length > 0
        ) {
          const effective = resolveEffectiveSplit(
            meta.customSplits,
            householdAutoSplitSettings,
          );
          if (effective.kind === "customSplits") {
            const buildResult = buildHouseholdSplitRecords({
              householdId: resolvedHouseholdId,
              transactionId: record.id,
              payerUserId:
                sanitizeUuid(meta.payerUserId ?? null) || resolvedUserId,
              amountCents: record.amount_cents,
              currency: record.currency,
              description: record.raw_text || null,
              members: householdMembers,
              customSplits: effective.customSplits,
              reconcileMemberChanges: effective.source === "default",
            });
            if (!fileImportLease)
              console.log("[HouseholdDefaultSplitDecisionTrace]", {
                stage: "server-decision",
                trace: body.debugTraceId ?? null,
                household: resolvedHouseholdId.slice(0, 8),
                index: meta.index,
                amountCents: record.amount_cents,
                requestCustomSplits: summarizeCustomSplits(meta.customSplits),
                settings: {
                  enabled: householdAutoSplitSettings.autoSplitEnabled,
                  defaultCustomSplits: summarizeCustomSplits(
                    householdAutoSplitSettings.defaultConfig,
                  ),
                },
                effective: {
                  source: effective.source,
                  customSplits: summarizeCustomSplits(effective.customSplits),
                },
                result: buildResult.ok
                  ? {
                      splitType: buildResult.group.split_type,
                      payer: buildResult.group.payer_user_id.slice(-8),
                      lines: buildResult.lines.map((line) => ({
                        member: line.user_id.slice(-8),
                        cents: line.amount_cents,
                      })),
                    }
                  : { error: buildResult.error },
              });
            if (!buildResult.ok) {
              results.push({
                id: "",
                index: meta.index,
                type,
                success: false,
                error: buildResult.error,
              });
              return;
            }
            writeResult = await createHouseholdTransactionWithSplit({
              supabase,
              actorUserId: resolvedUserId,
              transaction: record,
              group: buildResult.group,
              lines: buildResult.lines,
              targetAccountId: record.account_id ?? null,
              isRecurringTemplate: record.is_recurring === true,
            });
          } else {
            writeResult = await supabase
              .from("expenses")
              .insert(record)
              .select()
              .single();
          }
        } else {
          writeResult = await supabase
            .from("expenses")
            .insert(record)
            .select()
            .single();
        }

        if (writeResult.error) {
          // A concurrent send of the same request passed the request-key
          // read above too and stored this row first: answer as its replay.
          const replayedId =
            writeResult.error.code === "23505" && record.import_request_key
              ? await storedImportRequestRowId(record.import_request_key)
              : null;
          if (replayedId) {
            results.push({
              id: replayedId,
              index: meta.index,
              type,
              success: false,
              duplicate: true,
              duplicateKind: "request",
              error: IMPORT_REQUEST_REPLAY_MESSAGE,
            });
            return;
          }
          if (!recurringSeriesGuardFailure(writeResult.error)) {
            rowWriteFailureCodes.push(
              String(writeResult.error.code ?? "unknown"),
            );
          }
          results.push({
            id: "",
            index: meta.index,
            type,
            success: false,
            error:
              writeResult.error.message ?? `Failed to save ${type} transaction`,
            ...(isTransientDatabaseError(writeResult.error)
              ? { retryable: true as const }
              : {}),
          });
          return;
        }
        const saved = writeResult.data?.expense ?? writeResult.data;
        results.push({
          id: saved.id,
          index: meta.index,
          type,
          success: true,
          data: saved,
        });
        if (resolvedHouseholdId && !isPortfolio) {
          successfulHouseholdRows.push({ type, row: saved });
        }
      } catch (error) {
        rowWriteFailureCodes.push("exception");
        results.push({
          id: "",
          index: meta.index,
          type,
          success: false,
          error:
            error instanceof Error
              ? error.message
              : `Failed to save ${type} transaction`,
          retryable: true,
        });
      } finally {
        processedCount += 1;
      }
    });
  }

  // The Space split a row of a series is saved with, as an ordinary row of
  // this request would be (persistPreparedRows above).
  function seriesSplitFor(
    prepared: PreparedTransactionRecord,
    transactionId: string,
    amountCents: number,
  ):
    | { ok: true; split: { group: unknown; lines: unknown[] } | null }
    | { ok: false; error: string } {
    if (!(resolvedHouseholdId && !isPortfolio && householdMembers.length > 0)) {
      return { ok: true, split: null };
    }
    const effective = resolveEffectiveSplit(
      prepared.customSplits,
      householdAutoSplitSettings,
    );
    if (effective.kind !== "customSplits") return { ok: true, split: null };
    const built = buildHouseholdSplitRecords({
      householdId: resolvedHouseholdId,
      transactionId,
      payerUserId: sanitizeUuid(prepared.payerUserId ?? null) || resolvedUserId,
      amountCents,
      currency: prepared.record.currency,
      description: prepared.record.raw_text || null,
      members: householdMembers,
      customSplits: effective.customSplits,
      reconcileMemberChanges: effective.source === "default",
    });
    return built.ok
      ? { ok: true, split: { group: built.group, lines: built.lines } }
      : { ok: false, error: built.error };
  }

  // Each recurring series of a file import, in one database transaction:
  // the series (new, or the user's existing one), its payments as confirmed
  // occurrences, stored copies linked where they may be, and the rows that
  // cannot be a payment of the series as ordinary transactions.
  async function persistRecurringSeries(): Promise<RecurringSeriesSummary[]> {
    const summaries: RecurringSeriesSummary[] = [];
    for (const [seriesId, work] of seriesWork) {
      const spec = seriesSpecs.get(seriesId) as RecurringSeriesSpec;
      const markReplays = (recurringId: string | null) => {
        for (const replay of work.replayed) {
          replay.recurring = {
            seriesId,
            recurringId,
            link: "replayed",
            scheduledOccurrenceDate: null,
            transactionId: null,
          };
        }
      };

      if (work.newRows.length === 0 && work.storedRows.length === 0) {
        // Every row was saved by an earlier attempt of this request.
        let recurringId = spec.existingRecurringId;
        let endDate: string | null = null;
        if (!recurringId) {
          let lookup = supabase
            .from("expenses")
            .select("id, recurrence_rule, deleted_at")
            .eq("user_id", resolvedUserId)
            .eq("idempotency_key", seriesKey(seriesId));
          lookup = scopeHouseholdId
            ? lookup.eq("household_id", scopeHouseholdId)
            : lookup.is("household_id", null);
          const { data: template } = await lookup.maybeSingle();
          recurringId =
            template && !template.deleted_at && typeof template.id === "string"
              ? template.id
              : null;
          endDate =
            typeof template?.recurrence_rule?.end_date === "string"
              ? template.recurrence_rule.end_date
              : null;
        }
        markReplays(recurringId);
        summaries.push({
          seriesId,
          status: "replayed",
          reason: null,
          recurringId,
          endDate,
          nextOccurrenceDate: null,
          counts: { replayed: work.replayed.length },
        });
        continue;
      }

      const failRows = (
        rows: PreparedTransactionRecord[],
        error: string,
        code: string,
      ) => {
        for (const prepared of rows) {
          results.push({
            id: "",
            index: prepared.index,
            type: prepared.type,
            success: false,
            error,
            code,
          });
          processedCount += 1;
        }
      };

      // The stored copies this request matched its rows with; the database
      // refuses the call when another import has stored one since.
      const storedSeen = (
        prepared: PreparedTransactionRecord,
        key: string | undefined,
      ) =>
        key
          ? (duplicateSemanticKeyCounts.get(storedCountKey(prepared, key)) ?? 0)
          : null;
      const rows: unknown[] = [];
      const sentNew: PreparedTransactionRecord[] = [];
      for (const prepared of work.newRows) {
        const split = seriesSplitFor(
          prepared,
          prepared.record.id,
          prepared.record.amount_cents,
        );
        if (!split.ok) {
          results.push({
            id: "",
            index: prepared.index,
            type: prepared.type,
            success: false,
            error: split.error,
          });
          processedCount += 1;
          continue;
        }
        sentNew.push(prepared);
        rows.push({
          index: prepared.index,
          kind: "new",
          date: prepared.record.date,
          record: prepared.record,
          split: split.split,
          semantic_key: semanticKeyOf.get(prepared) ?? null,
          stored_seen: storedSeen(prepared, semanticKeyOf.get(prepared)),
        });
      }
      for (const stored of work.storedRows) {
        rows.push({
          index: stored.prepared.index,
          kind: "stored",
          date: stored.prepared.record.date,
          record: stored.prepared.record,
          semantic_key: stored.semanticKey,
          stored_seen: storedSeen(stored.prepared, stored.semanticKey),
        });
      }

      // A new series takes the terms of its latest payment in this request.
      let template: Record<string, unknown> | null = null;
      let templateSplit: { group: unknown; lines: unknown[] } | null = null;
      if (!spec.existingRecurringId) {
        const latest = [
          ...work.newRows,
          ...work.storedRows.map((stored) => stored.prepared),
        ].sort(
          (a, b) =>
            String(b.record.date).localeCompare(String(a.record.date)) ||
            b.index - a.index,
        )[0];
        const templateId = crypto.randomUUID();
        template = {
          ...latest.record,
          id: templateId,
          created_at: new Date().toISOString(),
          import_request_key: null,
        };
        const split = seriesSplitFor(
          latest,
          templateId,
          latest.record.amount_cents,
        );
        if (!split.ok) {
          failRows(sentNew, split.error, "RECURRING_SERIES_SPLIT_INVALID");
          summaries.push({
            seriesId,
            status: "failed",
            reason: "RECURRING_SERIES_SPLIT_INVALID",
            recurringId: null,
            endDate: null,
            nextOccurrenceDate: null,
            counts: {},
          });
          continue;
        }
        templateSplit = split.split;
      }

      const { data, error } = await supabase.rpc("import_recurring_series_v1", {
        p_actor_user_id: resolvedUserId,
        p_household_id: scopeHouseholdId,
        p_series: {
          series_id: seriesId,
          frequency: spec.frequency,
          interval: spec.interval,
          first_date: spec.firstDate,
          last_date: spec.lastDate,
          matched_semantic_keys: [...matchedSemanticKeyCounts.keys()],
          existing_recurring_id: spec.existingRecurringId,
        },
        p_template: template,
        p_template_split: templateSplit,
        p_rows: rows,
        p_request_keys: requestKeys,
      });

      if (error || !data || typeof data !== "object") {
        // A concurrent send of this request wrote the series first: its rows
        // answer as that send's replays.
        if (error?.code === "23505") {
          for (const prepared of sentNew) {
            const replayedId = prepared.importRequestKey
              ? await storedImportRequestRowId(prepared.importRequestKey)
              : null;
            results.push(
              replayedId
                ? {
                    id: replayedId,
                    index: prepared.index,
                    type: prepared.type,
                    success: false,
                    duplicate: true,
                    duplicateKind: "request",
                    error: IMPORT_REQUEST_REPLAY_MESSAGE,
                  }
                : {
                    id: "",
                    index: prepared.index,
                    type: prepared.type,
                    success: false,
                    error:
                      "The recurring series could not be saved. Try again.",
                    code: "RECURRING_SERIES_SAVE_FAILED",
                  },
            );
            processedCount += 1;
          }
        } else {
          const message =
            typeof error?.message === "string" ? error.message : "";
          const refused =
            message === "IMPORT_RECURRING_INVALID_INPUT" ||
            message === "IMPORT_RECURRING_UNAUTHORIZED";
          if (!refused && message !== "IMPORT_RECURRING_CONCURRENT_SAVE")
            rowWriteFailureCodes.push(String(error?.code ?? "series"));
          failRows(
            sentNew,
            refused
              ? "The recurring series of these rows was refused."
              : "The recurring series could not be saved. Try again.",
            refused ? message : "RECURRING_SERIES_SAVE_FAILED",
          );
        }
        summaries.push({
          seriesId,
          status: "failed",
          reason:
            error?.code === "23505" ||
            error?.message === "IMPORT_RECURRING_CONCURRENT_SAVE"
              ? "RECURRING_SERIES_CONCURRENT_SAVE"
              : typeof error?.message === "string" &&
                  error.message.startsWith("IMPORT_RECURRING_")
                ? error.message
                : "RECURRING_SERIES_SAVE_FAILED",
          recurringId: null,
          endDate: null,
          nextOccurrenceDate: null,
          counts: {},
        });
        continue;
      }

      const outcome = data as Record<string, any>;
      const recurringId =
        typeof outcome.recurring_id === "string" ? outcome.recurring_id : null;
      markReplays(recurringId);
      const newByIndex = new Map(
        sentNew.map((prepared) => [prepared.index, prepared]),
      );
      const storedByIndex = new Map(
        work.storedRows.map((stored) => [stored.prepared.index, stored]),
      );
      const answered = new Set<number>();
      for (const row of Array.isArray(outcome.rows) ? outcome.rows : []) {
        const index = Number(row?.index);
        const transaction =
          row?.transaction && typeof row.transaction === "object"
            ? row.transaction
            : null;
        const recurring: RecurringRowResult = {
          seriesId,
          recurringId,
          link: row?.link,
          scheduledOccurrenceDate:
            typeof row?.scheduled_occurrence_date === "string"
              ? row.scheduled_occurrence_date
              : null,
          transactionId: null,
        };
        if (row?.kind === "stored") {
          const stored = storedByIndex.get(index);
          if (stored) {
            stored.result.recurring = {
              ...recurring,
              transactionId:
                row.link === "linked_stored" && transaction
                  ? transaction.id
                  : null,
            };
          }
          continue;
        }
        const prepared = newByIndex.get(index);
        if (!prepared || answered.has(index)) continue;
        answered.add(index);
        processedCount += 1;
        if (row.link === "duplicate_occurrence") {
          results.push({
            id: transaction?.id ?? "",
            index,
            type: prepared.type,
            success: false,
            duplicate: true,
            duplicateKind: "recurring_occurrence",
            error: "This payment of the recurring series is already recorded.",
            recurring: { ...recurring, transactionId: transaction?.id ?? null },
          });
          continue;
        }
        if (!transaction) {
          rowWriteFailureCodes.push("series_row_missing");
          results.push({
            id: "",
            index,
            type: prepared.type,
            success: false,
            error: "The recurring series could not be saved. Try again.",
            code: "RECURRING_SERIES_SAVE_FAILED",
          });
          continue;
        }
        results.push({
          id: transaction.id,
          index,
          type: prepared.type,
          success: true,
          data: transaction,
          recurring,
        });
        if (resolvedHouseholdId && !isPortfolio) {
          successfulHouseholdRows.push({
            type: prepared.type,
            row: transaction,
          });
        }
      }
      // Never leave a sent row unanswered.
      for (const prepared of sentNew) {
        if (answered.has(prepared.index)) continue;
        rowWriteFailureCodes.push("series_row_unanswered");
        results.push({
          id: "",
          index: prepared.index,
          type: prepared.type,
          success: false,
          error: "The recurring series could not be saved. Try again.",
          code: "RECURRING_SERIES_SAVE_FAILED",
        });
        processedCount += 1;
      }
      summaries.push({
        seriesId,
        status: outcome.status,
        reason: typeof outcome.reason === "string" ? outcome.reason : null,
        recurringId,
        endDate: typeof outcome.end_date === "string" ? outcome.end_date : null,
        nextOccurrenceDate:
          typeof outcome.next_occurrence_date === "string"
            ? outcome.next_occurrence_date
            : null,
        counts:
          outcome.counts && typeof outcome.counts === "object"
            ? outcome.counts
            : {},
      });
    }
    return summaries;
  }

  await persistPreparedRows("income", incomeRecords, incomeMeta);
  await persistPreparedRows("expense", expenseRecords, expenseMeta);
  const recurringSeriesSummaries = await persistRecurringSeries();
  if (rowWriteFailureCodes.length > 0) {
    await reportEdgeFunctionError({
      functionName: "save-transactions-batch",
      error: new Error("Batch rows failed to save"),
      code: "BATCH_ROW_WRITE_FAILED",
      phase: "persist_rows",
      persistence: "not_persisted",
      userId: resolvedUserId,
      context: {
        failedRows: rowWriteFailureCodes.length,
        attemptedRows:
          incomeRecords.length +
          expenseRecords.length +
          [...seriesWork.values()].reduce(
            (total, work) => total + work.newRows.length,
            0,
          ),
        errorCodes: [...new Set(rowWriteFailureCodes)].slice(0, 10),
        isFileImport: fileImportLease !== null,
      },
    });
  }
  const savedIds = results
    .filter((result) => result.success)
    .map((result) => result.id);
  if (savedIds.length > 1) {
    await matchSavedEntries({
      supabase,
      expenseIds: savedIds,
      functionName: "save-transactions-batch",
      userId: resolvedUserId,
    });
  }

  // Notifications are derived only from rows whose parent/split transaction
  // completed successfully. A rejected row never produces a user-visible
  // "added" event. A restricted transaction (privacy_scope not 'full') is its
  // owner's alone: no member notification describes or counts it.
  if (resolvedHouseholdId && successfulHouseholdRows.length > 0) {
    for (const type of ["income", "expense"] as const) {
      const savedRows = successfulHouseholdRows
        .filter((saved) => saved.type === type)
        .map((saved) => saved.row)
        .filter((row) => !isRestrictedTransaction(row.privacy_scope));
      if (savedRows.length === 1) {
        const row = savedRows[0];
        const { error: notifyError } = await notifyHouseholdTransactionMembers(
          supabase,
          {
            p_household_id: resolvedHouseholdId,
            p_expense_id: row.id,
            p_actor_user_id: resolvedUserId,
            p_event_type: type === "income" ? "income_added" : "expense_added",
            p_expense_data: {
              actor_name: actorName,
              amount_cents: row.amount_cents,
              currency: row.currency,
              category: row.category,
              source: row.merchant || "",
              note: row.raw_text || "",
              privacy_scope: row.privacy_scope,
              owner_type: row.owner_type,
              is_recurring: row.is_recurring === true,
              is_import: isUserFileImport,
            },
          },
        );
        if (notifyError) {
          console.error(
            `[save-transactions-batch] Error creating ${type} notification:`,
            notifyError,
          );
        }
      } else if (savedRows.length > 1) {
        if (type === "expense") {
          const { error: notifyError } = await notifyHouseholdExpenseBatch({
            supabase,
            householdId: resolvedHouseholdId,
            actorUserId: resolvedUserId,
            eventType: "expense_added",
            expenses: savedRows.map((row) => ({
              id: row.id,
              data: {
                actor_name: actorName,
                amount_cents: row.amount_cents,
                currency: row.currency,
                category: row.category,
                note: row.raw_text || "",
                is_recurring: row.is_recurring === true,
                is_import: isUserFileImport,
              },
            })),
          });
          if (notifyError) {
            console.error(
              "[save-transactions-batch] Error creating expense notifications:",
              notifyError,
            );
          }
          continue;
        }
        const recipients = householdMembers
          .map((member) => member.user_id)
          .filter((memberId) => memberId !== resolvedUserId);
        if (recipients.length > 0) {
          const now = new Date().toISOString();
          const payload = {
            actor_name: actorName,
            actor_user_id: resolvedUserId,
            batch_count: savedRows.length,
            // The push names the first ones, but not those of an import: they
            // hold the text of a statement.
            ...(isUserFileImport
              ? {}
              : { expense_ids: savedRows.slice(0, 3).map((row) => row.id) }),
            recurring_count: savedRows.filter(
              (row) => row.is_recurring === true,
            ).length,
            household_id: resolvedHouseholdId,
          };
          const { error: notifyError } = await supabase
            .from("notification_events")
            .insert(
              recipients.map((recipientId) => ({
                household_id: resolvedHouseholdId,
                user_id: recipientId,
                event_type:
                  type === "income" ? "income_added" : "expense_added",
                payload,
                created_at: now,
              })),
            );
          if (notifyError) {
            console.error(
              `[save-transactions-batch] Error creating bulk ${type} notification:`,
              notifyError,
            );
          }
        }
      }
    }
  }

  emitProgress("finalizing", "Finishing import...", processedCount);

  // Manual imports can be large. Skip non-critical category post-processing so
  // completion is reported right after the database work is done.
  if (body.manualImportMode !== true) {
    try {
      emitProgress(
        "finalizing_categories",
        "Syncing categories...",
        processedCount,
      );

      // With the resolver on, every stored category is already in the user's
      // list unless the user chose it themselves, so only those names can be
      // new. A model's label is never what creates a category.
      const mayEnsure = (type: "expense" | "income", category: string) =>
        !categoryResolver || userChosenCategories[type].has(category);
      const uniqueExpense = [
        ...new Set<string>(
          expenseRecords.map((r: any) => r.category).filter(Boolean),
        ),
      ].filter((category) => mayEnsure("expense", category));
      const uniqueIncome = [
        ...new Set<string>(
          incomeRecords.map((r: any) => r.category).filter(Boolean),
        ),
      ].filter((category) => mayEnsure("income", category));

      await Promise.all([
        runWithConcurrencyLimit(uniqueExpense, 12, async (categoryName) => {
          await ensureUserCategory({
            supabase,
            userId: resolvedUserId,
            categoryName,
            transactionType: "expense",
          });
        }),
        runWithConcurrencyLimit(uniqueIncome, 12, async (categoryName) => {
          await ensureUserCategory({
            supabase,
            userId: resolvedUserId,
            categoryName,
            transactionType: "income",
          });
        }),
      ]);

      const MAX_PREF_LEARN = 120;
      const learningItems: Array<{
        transactionType: "income" | "expense";
        categoryName: string;
        sourceText?: string | null;
        descriptionText?: string | null;
      }> = [];
      let learned = 0;

      for (const r of incomeRecords) {
        if (learned >= MAX_PREF_LEARN) break;
        const categoryName = typeof r.category === "string" ? r.category : "";
        const sourceText = typeof r.merchant === "string" ? r.merchant : null;
        const descriptionText =
          typeof r.raw_text === "string" ? r.raw_text : null;
        learningItems.push({
          transactionType: "income",
          categoryName,
          sourceText,
          descriptionText,
        });
        learned += 1;
      }

      for (const r of expenseRecords) {
        if (learned >= MAX_PREF_LEARN) break;
        const categoryName = typeof r.category === "string" ? r.category : "";
        const descriptionText =
          typeof r.raw_text === "string" ? r.raw_text : null;
        learningItems.push({
          transactionType: "expense",
          categoryName,
          descriptionText,
        });
        learned += 1;
      }

      await runWithConcurrencyLimit(learningItems, 20, async (item) => {
        await learnUserCategoryPreference({
          supabase,
          userId: resolvedUserId,
          transactionType: item.transactionType,
          categoryName: item.categoryName,
          sourceText: item.sourceText ?? null,
          descriptionText: item.descriptionText ?? null,
        });
      });
    } catch (e) {
      console.error(
        "[save-transactions-batch] Failed to ensure/learn categories (non-blocking):",
        e,
      );
    }
  }

  // Sort results by original index
  results.sort((a, b) => a.index - b.index);

  // One push to the saving user summarizing the new ordinary rows of this
  // request. Space members keep their existing notifications.
  const actorNotificationRequest = parseActorNotificationRequest(
    body.actorNotification,
    null,
  );
  if (actorNotificationRequest) {
    const transactions = results
      .filter(
        (result) =>
          result.success === true && result.data?.is_recurring !== true,
      )
      .map((result) =>
        actorNotificationTransactionFromRow(result.data, isPortfolio),
      )
      .filter(
        (transaction): transaction is ActorNotificationTransaction =>
          transaction !== null,
      );
    const pendingActorNotification = scheduleActorNotification(
      sendActorTransactionSummaryBestEffort({
        supabase,
        userId: resolvedUserId,
        transactions,
      }),
    );
    if (pendingActorNotification) await pendingActorNotification;
  }

  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.filter(
    (r) => !r.success && r.duplicate !== true,
  ).length;
  const duplicateCount = results.filter((r) => r.duplicate === true).length;

  console.log(
    `[save-transactions-batch] Complete: ${successCount} succeeded, ${failureCount} failed, ${duplicateCount} duplicates`,
  );

  return {
    success: failureCount === 0,
    data: results.map((r) => r.data).filter(Boolean),
    results,
    summary: {
      total: body.transactions.length,
      succeeded: successCount,
      failed: failureCount,
    },
    shared: !!resolvedHouseholdId,
    resolvedUserId: userId,
    ...(seriesSpecs.size > 0
      ? { recurringSeries: recurringSeriesSummaries }
      : {}),
  };
}

/**
 * Planning read of a file import (`planRecurringSeries: true`): the recurring
 * series among the rows, detected here for every app, from the same row
 * fields a save sends. Saves nothing.
 */
export async function planRecurringSeriesInternal(
  req: Request,
  body: RequestBody,
): Promise<RecurringSeriesPlan> {
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new SaveTransactionsBatchError("Server configuration error", 500);
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: { headers: { "X-Client-Info": "moneko-save-transactions-batch" } },
  });
  const authResult = await authenticateUserOrInternalSecret(req, supabase);
  if (!authResult.success) {
    throw new SaveTransactionsBatchError(
      authResult.error || "Unauthorized",
      authResult.statusCode ?? 401,
    );
  }
  const userId = authResult.isInternalService
    ? sanitizeUuid(body.userId)
    : authResult.userId;
  if (!userId) throw new SaveTransactionsBatchError("userId is required", 400);
  if (!Array.isArray(body.rows) || body.rows.length > RECURRING_PLAN_MAX_ROWS) {
    throw new SaveTransactionsBatchError(
      `rows must be an array of at most ${RECURRING_PLAN_MAX_ROWS} rows`,
      400,
      "RECURRING_PLAN_INVALID",
    );
  }
  const householdId = sanitizeUuid(body.householdId ?? null);

  // The rows a series can hold: valid amount, date and currency.
  const candidates: Array<
    Omit<DetectionRow, "merchantKey"> & { text: string | null }
  > = [];
  body.rows.forEach((tx, index) => {
    if (!tx || typeof tx !== "object") return;
    const normalized = normalizeBatchTransactionInput({
      type: tx.type,
      amount: tx.amount,
    });
    const date = normalizeBatchDateInput({
      value: tx.date,
      manualImportMode: true,
    });
    const currency = parseSupportedCurrency(tx.currency);
    if (!normalized.ok || !date || !currency || tx.isRecurring === true) return;
    const amountCents = positiveTransactionCents(normalized.amount);
    if (amountCents === null) return;
    const merchant = typeof tx.merchant === "string" ? tx.merchant.trim() : "";
    const description =
      typeof tx.description === "string" ? tx.description.trim() : "";
    const record = tx as unknown as Record<string, unknown>;
    const account = record.accountId ?? record.account_id;
    candidates.push({
      index,
      date,
      amountCents,
      currency,
      type: normalized.type,
      accountId: typeof account === "string" ? sanitizeUuid(account) : null,
      text: merchant || description || null,
    });
  });
  if (candidates.length === 0) {
    return { success: true, plan: { today: null, series: [] } };
  }

  const unavailable = async (error: unknown, phase: string): Promise<never> => {
    await reportEdgeFunctionError({
      functionName: "save-transactions-batch",
      error,
      severity: "warning",
      code: "RECURRING_PLAN_UNAVAILABLE",
      phase,
      retryable: true,
      persistence: "not_persisted",
      userId,
    });
    const failure = new SaveTransactionsBatchError(
      "Could not check recurring payments",
      503,
      "RECURRING_PLAN_UNAVAILABLE",
    );
    failure.reported = true;
    throw failure;
  };

  const { data: planData, error: planError } = await supabase.rpc(
    "plan_import_recurring_series_v1",
    {
      p_actor_user_id: userId,
      p_household_id: householdId,
      p_texts: candidates.map((row) => row.text),
    },
  );
  if (planError?.message === "IMPORT_RECURRING_UNAUTHORIZED") {
    throw new SaveTransactionsBatchError(
      "Forbidden household scope",
      403,
      "UNAUTHORIZED",
    );
  }
  if (
    planError ||
    !planData ||
    !Array.isArray(planData.merchant_keys) ||
    planData.merchant_keys.length !== candidates.length ||
    !Array.isArray(planData.templates)
  ) {
    return await unavailable(
      planError ?? new Error("Malformed plan read"),
      "plan_read",
    );
  }

  const rows: DetectionRow[] = candidates.map(
    ({ text: _text, ...row }, position) => ({
      ...row,
      merchantKey:
        typeof planData.merchant_keys[position] === "string"
          ? planData.merchant_keys[position]
          : null,
    }),
  );
  const templates = new Map<string, Record<string, any>>();
  const detectionTemplates: DetectionTemplate[] = [];
  for (const template of planData.templates as Record<string, any>[]) {
    if (typeof template?.id !== "string") continue;
    templates.set(template.id, template);
    detectionTemplates.push({
      id: template.id,
      type: String(template.type ?? "expense"),
      currency: String(template.currency ?? ""),
      accountId:
        typeof template.account_id === "string" ? template.account_id : null,
      amountCents: Number(template.amount_cents),
      merchantKey:
        typeof template.merchant_key === "string"
          ? template.merchant_key
          : null,
      anchorDate: String(template.anchor_date),
      endDate: typeof template.end_date === "string" ? template.end_date : null,
      frequency: String(template.frequency ?? "monthly"),
      interval: Number(template.interval) || 1,
      importEnded: template.import_ended === true,
      canContinue: template.can_continue === true,
    });
  }

  const rowByIndex = new Map(rows.map((row) => [row.index, row]));
  const series: RecurringSeriesPlanEntry[] = [];
  for (const detected of detectRecurringSeries(rows, detectionTemplates)) {
    const existing = detected.existingRecurringId
      ? templates.get(detected.existingRecurringId)
      : undefined;
    const frequency = existing
      ? String(existing.frequency)
      : (detected.frequency ?? "monthly");
    const interval = existing
      ? Number(existing.interval) || 1
      : (detected.interval ?? 1);
    let ended = false;
    let endDate: string | null =
      existing && typeof existing.end_date === "string"
        ? existing.end_date
        : null;
    let nextOccurrenceDate: string | null = null;
    let payments = detected.rowIndexes;
    if (existing) {
      // At most one row per slot of the series; the others are ordinary.
      const { data: kept, error: keptError } = await supabase.rpc(
        "import_recurring_series_rows_v1",
        {
          p_actor_user_id: userId,
          p_recurring_id: detected.existingRecurringId,
          p_rows: detected.rowIndexes.map((index) => ({
            index,
            date: rowByIndex.get(index)?.date,
            amount_cents: rowByIndex.get(index)?.amountCents,
            description: body.rows?.[index]?.description ?? "",
          })),
        },
      );
      if (keptError || !Array.isArray(kept)) {
        return await unavailable(
          keptError ?? new Error("Malformed series rows"),
          "plan_series_rows",
        );
      }
      const keptIndexes = new Set(kept.map(Number));
      payments = detected.rowIndexes.filter((index) => keptIndexes.has(index));
      if (payments.length === 0) continue;
    }
    const lastDate =
      rowByIndex.get(payments[payments.length - 1])?.date ?? detected.lastDate;
    // The end and the next date of a new series, or of a series an import
    // ended that these rows continue. Any other series keeps its own.
    const continues =
      existing?.can_continue === true && endDate !== null && lastDate > endDate;
    if (!existing || continues) {
      const { data: outlook, error: outlookError } = await supabase.rpc(
        "import_recurring_series_outlook_v1",
        {
          p_actor_user_id: userId,
          p_rule: {
            frequency,
            anchor_date: existing?.anchor_date ?? detected.firstDate,
            ...(interval > 1 ? { interval } : {}),
          },
          p_last_payment_date: lastDate,
        },
      );
      if (outlookError || !outlook || typeof outlook !== "object") {
        return await unavailable(
          outlookError ?? new Error("Malformed outlook"),
          "plan_outlook",
        );
      }
      ended = outlook.ended === true;
      endDate =
        ended && typeof outlook.last_slot === "string"
          ? outlook.last_slot
          : null;
      nextOccurrenceDate =
        !ended && typeof outlook.next_occurrence_date === "string"
          ? outlook.next_occurrence_date
          : null;
    }
    series.push({
      seriesId: crypto.randomUUID(),
      rowIndexes: payments,
      frequency,
      interval,
      firstDate: rowByIndex.get(payments[0])?.date ?? detected.firstDate,
      lastDate,
      existingRecurringId: detected.existingRecurringId,
      paymentCount: payments.length,
      ended,
      endDate,
      nextOccurrenceDate,
    });
  }
  return {
    success: true,
    plan: {
      today: typeof planData.today === "string" ? planData.today : null,
      series,
    },
  };
}

function createSSEStream(
  req: Request,
  body: RequestBody,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let streamClosed = false;
      let heartbeatTimer: number | undefined;

      const enqueue = (payload: string) => {
        if (streamClosed) return;
        try {
          controller.enqueue(encoder.encode(payload));
        } catch (_error) {
          streamClosed = true;
        }
      };

      try {
        heartbeatTimer = setInterval(() => {
          enqueue(": keep-alive\n\n");
        }, STREAM_KEEPALIVE_INTERVAL_MS);

        const result = await saveTransactionsBatchInternal(
          req,
          body,
          (event) => {
            enqueue(formatSSEEvent("progress", event));
          },
        );

        enqueue(formatSSEEvent("complete", result));
        streamClosed = true;
        controller.close();
      } catch (error) {
        const status =
          error instanceof SaveTransactionsBatchError ? error.status : 500;
        const code =
          error instanceof SaveTransactionsBatchError
            ? error.code
            : "SERVER_ERROR";
        const message =
          error instanceof Error
            ? error.message
            : "Failed to save transactions batch";

        // The stream answers HTTP 200, so the request wrapper never sees a
        // server failure sent as an error event: report it here.
        if (!(error instanceof SaveTransactionsBatchError)) {
          await reportEdgeFunctionError({
            functionName: "save-transactions-batch",
            error,
            code: "UNHANDLED_EXCEPTION",
            phase: "stream_unhandled",
            persistence: "unknown",
          });
        } else if (status >= 500 && !error.reported) {
          await reportEdgeFunctionError({
            functionName: "save-transactions-batch",
            error,
            severity: status === 503 || status === 504 ? "warning" : "error",
            code: code ?? `HTTP_${status}`,
            phase: "stream_server_error",
            retryable: status === 503 || status === 504,
            persistence: "not_persisted",
          });
        }

        enqueue(
          formatSSEEvent("error", {
            success: false,
            error: message,
            code,
            status,
          }),
        );
        streamClosed = true;
        controller.close();
      } finally {
        if (heartbeatTimer != null) {
          clearInterval(heartbeatTimer);
        }
      }
    },
  });
}

if (import.meta.main) {
  Deno.serve(
    withEdgeErrorReporting(
      "save-transactions-batch",
      withCors(async (req: Request) => {
        if (req.method === "OPTIONS") {
          return new Response("ok", { headers: corsHeaders });
        }

        if (req.method !== "POST") {
          return errorResponse("Method not allowed. Use POST.", 405);
        }

        const url = new URL(req.url);
        const isStreamMode = url.searchParams.get("stream") === "true";

        let body: RequestBody;
        try {
          body = await req.json();
        } catch (_error) {
          return errorResponse("Invalid JSON body", 400);
        }

        if (body?.planRecurringSeries === true) {
          try {
            const plan = await planRecurringSeriesInternal(req, body);
            return new Response(JSON.stringify(plan), {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          } catch (error) {
            if (error instanceof SaveTransactionsBatchError) {
              const response = errorResponse(
                error.message,
                error.status,
                error.code,
              );
              return error.reported
                ? markEdgeErrorReported(response)
                : response;
            }
            throw error;
          }
        }

        console.log("[save-transactions-batch] Incoming request:", {
          debugTraceId: body.debugTraceId,
          transactionCount: body.transactions?.length || 0,
          householdId: body.householdId,
          isPortfolio: body.isPortfolio,
          progressOffset: body.progressOffset,
          progressTotal: body.progressTotal,
          stream: isStreamMode,
          splitFields: body.fileImportLease
            ? undefined
            : body.transactions?.map((transaction, index) => ({
                index,
                type: transaction.type,
                amount: transaction.amount,
                category: transaction.category,
                payerUserId: transaction.payerUserId,
                customSplits: summarizeCustomSplits(transaction.customSplits),
              })),
        });

        if (
          !Array.isArray(body.transactions) ||
          body.transactions.length === 0
        ) {
          return errorResponse(
            "transactions array is required and must not be empty",
            400,
          );
        }

        const MAX_BATCH_SIZE = 500;
        if (body.transactions.length > MAX_BATCH_SIZE) {
          return errorResponse(
            `Batch size exceeds maximum of ${MAX_BATCH_SIZE} transactions`,
            400,
          );
        }

        if (isStreamMode) {
          const stream = createSSEStream(req, body);
          return new Response(stream, {
            status: 200,
            headers: {
              ...corsHeaders,
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            },
          });
        }

        try {
          const result = await saveTransactionsBatchInternal(req, body);
          return new Response(JSON.stringify(result), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        } catch (error) {
          if (error instanceof SaveTransactionsBatchError) {
            const response = errorResponse(
              error.message,
              error.status,
              error.code,
            );
            return error.reported ? markEdgeErrorReported(response) : response;
          }

          console.error("[save-transactions-batch] Error:", error);
          await reportEdgeFunctionError({
            functionName: "save-transactions-batch",
            error,
            context: {
              step: "unhandled",
            },
          });
          return errorResponse(
            "Failed to save transactions batch",
            500,
            "SERVER_ERROR",
          );
        }
      }),
    ),
  );
}
