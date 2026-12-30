import {
  isSaveStored,
  SAVED_NOT_ACCESSIBLE,
} from "../shared/saved-not-accessible.ts";
import {
  buildSaveReceiptRequest,
  transactionSaveReceipt,
} from "../shared/transaction-save-receipt.ts";
import {
  actorNotificationTransactionFromRow,
  notifyActorAfterSave,
  parseActorNotificationRequest,
  scheduleActorNotification,
} from "../shared/actor-notification-request.ts";
// Supabase Edge Function: save-income
// Saves income transaction to database with privacy controls and household sharing
// Extends unified transaction system (expenses table with type='income')

import { corsHeaders, withCors } from "../shared/cors.ts";
import { positiveTransactionCents } from "../shared/positive-transaction-cents.ts";
import { recurringSeriesGuardFailure } from "../shared/recurring-occurrence-errors.ts";
import { isTransactionCategoryIcon } from "../shared/transaction-category-icon.ts";
import {
  merchantAutoResolutionPatch,
  merchantAutoResolutionValidationError,
} from "../shared/merchant-auto-resolution-policy.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { parseSupportedCurrency } from "../shared/currency-validator.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { normalizeRecurrenceDueTime } from "../shared/recurrence-due-time.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { notifyHouseholdTransactionMembers } from "../shared/household-expense-notifications.ts";
import { afterAnswer, startRead } from "../shared/round-trips.ts";
import { isRestrictedTransaction } from "../shared/transaction-privacy.ts";
import {
  normalizeCategoryForStorage,
  sanitizeCategoryName,
} from "../shared/category-colors.ts";
import {
  applyCategoryRemap,
  ensureUserCategory,
  fetchUserCategoryRemaps,
  fetchConfirmedCategoryPreferences,
  matchConfirmedCategoryPreference,
} from "../shared/user-categories.ts";
import {
  isUserCategorySource,
  scheduleManualCategoryChoiceRecording,
} from "../shared/manual-category-choice.ts";
import { isCategoryResolverEnabledFor } from "../shared/category-resolver.ts";
import {
  isAvailableModelCategory,
  resolveModelChosenCategory,
} from "../shared/category-resolution.ts";
import {
  isAccountInScope,
  readAccountScope,
  resolveDefaultAccountId,
} from "../shared/accounts.ts";
import {
  buildHouseholdSplitRecords,
  createHouseholdTransactionWithSplit,
  type CustomSplits,
  fetchHouseholdAutoSplitSettings,
  type HouseholdAutoSplitSettings,
  type HouseholdMemberRow,
  includesMember,
  resolveEffectiveSplit,
  type SplitGroupRecord,
  type SplitLineRecord,
} from "../shared/household-auto-split.ts";
import { normalizeClientCreatedAt } from "../shared/transaction-request-validation.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

function resolveErrorCode(status: number): string {
  if (status === 401 || status === 403) return "UNAUTHORIZED";
  if (status === 404) return "NOT_FOUND";
  if (status >= 500) return "SERVER_ERROR";
  return "VALIDATION_ERROR";
}

function normalizeClientMutationKey(body: RequestBody): string | null {
  const explicitKey = body.idempotencyKey?.trim();
  if (explicitKey) return explicitKey;

  const mutationId = body.clientMutationId?.trim();
  if (mutationId) return mutationId;

  return null;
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

interface RequestBody {
  userId: string; // User ID (required)
  amount: number; // Amount in major units (required, must be > 0)
  category: string; // Category name (required, e.g., 'income:salary')
  categoryIconKey?: string | null;
  categoryAlreadyResolved?: boolean; // Category finalized by analysis
  categorySource?: string; // Who chose the category: "user", "suggested" or "default"
  currency: string; // ISO currency code (required)
  /**
   * Nobody chose `currency`: it was the default for an entry that named none.
   * It is then not stored as the user's preferred currency.
   */
  currencyIsFallback?: unknown;
  date: string; // ISO date (YYYY-MM-DD) or ISO datetime (YYYY-MM-DDTHH:mm:ss)
  clientCreatedAt?: string; // Optional client-side timestamp with timezone (ISO)
  description?: string; // Optional description/note
  merchant?: string; // Optional merchant/payee (used for both expense and income)
  merchantId?: string;
  merchantAutoResolutionBlocked?: boolean;
  merchantStructuredName?: string;
  merchantEvidenceDescriptor?: string;
  merchantEvidenceAllowStructured?: boolean;
  ownerType?: "me" | "partner" | "household"; // Owner attribution (default: 'me')
  privacyScope?: "private" | "balances_only" | "full"; // Visibility scope (default: 'full')
  householdId?: string; // If provided, share with this household
  isPortfolio?: boolean; // If true, treat as personal even with householdId
  customSplits?: CustomSplits; // Optional household split configuration
  payerUserId?: string; // Optional explicit recipient/payer for household split
  accountId?: string; // Optional financial account id
  fxRate?: number; // Optional FX rate for currency normalization
  clientRecordId?: string; // Optional client-generated optimistic record id
  clientMutationId?: string; // Optional client-generated mutation id
  idempotencyKey?: string; // Optional idempotency key for deduplication
  attachments?: Array<{
    url: string;
    type: string;
    name: string;
    size: number;
  }>; // Optional attachments
  isRecurring?: boolean; // Whether this is a recurring income (v1.5)
  recurrence_rule?: {
    // Recurrence configuration (v1.5)
    frequency:
      | "daily"
      | "weekly"
      | "biweekly"
      | "monthly"
      | "yearly"
      | "custom";
    anchor_date: string;
    end_date?: string;
    interval?: number;
    due_time?: string;
    reminder?: {
      // Optional reminder configuration (v1.6)
      enabled: boolean;
      value: number; // How many days/hours before
      unit: "days" | "hours";
    };
  };
  recurrenceRule?: {
    // Legacy camelCase recurrence configuration
    frequency:
      | "daily"
      | "weekly"
      | "biweekly"
      | "monthly"
      | "yearly"
      | "custom";
    anchor_date: string;
    end_date?: string;
    interval?: number;
    due_time?: string;
    reminder?: {
      // Optional reminder configuration (v1.6)
      enabled: boolean;
      value: number; // How many days/hours before
      unit: "days" | "hours";
    };
  };
  // Push confirmation for the saving user ({ version: 1 }, optionally with the
  // save keys of every ordinary item from the same receipt).
  actorNotification?: unknown;
}

export const handler = withEdgeErrorReporting<void>(
  "save-income",
  withCors(async (req: Request) => {
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }

    try {
      // Validate request method
      if (req.method !== "POST") {
        return errorResponse("Method not allowed. Use POST.", 405);
      }

      // Parse request body
      const body: RequestBody = await req.json();
      const merchantPolicyError = merchantAutoResolutionValidationError(
        body.merchantAutoResolutionBlocked,
      );
      if (merchantPolicyError) return errorResponse(merchantPolicyError, 400);

      // Avoid logging full body as it may contain sensitive user data.
      console.log("[save-income] isRecurring:", body.isRecurring);
      const legacyRecurrenceRule =
        body.recurrence_rule ?? (body as any).recurrenceRule;
      if (legacyRecurrenceRule && !body.recurrence_rule) {
        body.recurrence_rule =
          legacyRecurrenceRule as RequestBody["recurrence_rule"];
      }

      console.log("[save-income] has recurrence_rule:", !!body.recurrence_rule);

      const rawCategory = String(body.category ?? "");
      if (
        body.categoryIconKey !== undefined &&
        !isTransactionCategoryIcon(body.categoryIconKey)
      ) {
        return errorResponse("Invalid category icon", 400, "VALIDATION_ERROR");
      }
      const sanitizedCategory = sanitizeCategoryName(rawCategory);
      const resolvedCategory =
        sanitizedCategory ?? normalizeCategoryForStorage(body.category);
      let effectiveCategory = resolvedCategory;
      if (!sanitizedCategory && rawCategory.trim().length > 0) {
        // The saved category is a fallback; the user's text never leaves here.
        reportEdgeFunctionErrorInBackground({
          functionName: "save-income",
          error: new Error("CATEGORY_SANITIZE_FALLBACK"),
          severity: "warning",
          code: "CATEGORY_SANITIZE_FALLBACK",
          phase: "sanitize_category",
          recovery: "degraded",
          context: { rawCategoryLength: rawCategory.length },
        });
      }

      console.log("[save-income] Incoming request:", {
        userId: "[redacted]",
        amount: body.amount,
        category: resolvedCategory,
        householdId: body.householdId,
        privacyScope: body.privacyScope,
        isRecurring: body.isRecurring,
        hasRecurrenceRule: !!body.recurrence_rule,
      });

      // Get environment variables
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
      const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();

      if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
        return errorResponse("Server configuration error", 500);
      }

      const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false,
        },
        global: { headers: { "X-Client-Info": "moneko-save-income" } },
      });

      // For non-GPT callers:
      // - allow internal service calls (WhatsApp bot) with a shared secret
      // - allow normal user JWT callers
      const authResult = await authenticateUserOrInternalSecret(req, supabase);
      if (!authResult.success) {
        return errorResponse(
          authResult.error ?? "Authentication required",
          authResult.statusCode ?? 401,
        );
      }

      const userId = authResult.isInternalService
        ? sanitizeUuid(body.userId)
        : authResult.userId;
      const isAuthenticatedUserRequest = !authResult.isInternalService;

      if (!userId) {
        return errorResponse("Valid userId is required", 400);
      }

      if (
        !authResult.isInternalService &&
        !sanitizedCategory &&
        (body.recurrence_rule as Record<string, unknown> | undefined)
          ?.is_reminder !== true
      ) {
        return errorResponse("Invalid category", 400, "VALIDATION_ERROR");
      }

      if (typeof body.amount !== "number" || !Number.isFinite(body.amount)) {
        return errorResponse("Valid amount is required", 400);
      }

      const normalizedAmount = Math.abs(body.amount);
      const rule = body.recurrence_rule as Record<string, unknown> | undefined;
      const isReminder = rule?.is_reminder === true;
      if (
        isReminder &&
        (body.isRecurring !== true ||
          normalizedAmount !== 0 ||
          body.customSplits != null)
      ) {
        return errorResponse("Invalid or unavailable recurring reminder", 400);
      }
      if (isReminder) {
        rule!.projection_enabled = false;
        Object.assign(body, { accountId: null, account_id: null });
      }
      const amountCents = isReminder
        ? 0
        : positiveTransactionCents(normalizedAmount);
      if (amountCents === null) {
        return errorResponse("Valid amount is required", 400);
      }

      if (!body.category) {
        return errorResponse("Category is required", 400);
      }

      if (!body.date) {
        return errorResponse("Date is required", 400);
      }

      if (body.merchant !== undefined && body.merchant !== null) {
        if (typeof body.merchant !== "string") {
          return errorResponse("merchant must be a string", 400);
        }
        if (body.merchant.trim().length > 255) {
          return errorResponse(
            "merchant must be less than 256 characters",
            400,
          );
        }
      }

      const normalizedMerchant =
        typeof body.merchant === "string" && body.merchant.trim().length > 0
          ? body.merchant.trim()
          : null;
      const normalizedIdempotencyKey = normalizeClientMutationKey(body);

      const normalizedDate = normalizeCalendarDateString(body.date);
      if (!normalizedDate) {
        return errorResponse("date must be a valid calendar date", 400);
      }
      body.date = normalizedDate;

      if (body.recurrence_rule) {
        if (
          Object.hasOwn(body.recurrence_rule, "occurrence_count") &&
          body.isRecurring !== true
        ) {
          return errorResponse(
            "An occurrence limit requires a recurring schedule",
            400,
          );
        }
        const normalizedAnchorDate = normalizeCalendarDateString(
          body.recurrence_rule.anchor_date,
        );
        if (!normalizedAnchorDate) {
          return errorResponse(
            "recurrence_rule.anchor_date must be a valid calendar date",
            400,
          );
        }

        const normalizedEndDate =
          body.recurrence_rule.end_date == null
            ? undefined
            : normalizeCalendarDateString(body.recurrence_rule.end_date);

        if (body.recurrence_rule.end_date != null && !normalizedEndDate) {
          return errorResponse(
            "recurrence_rule.end_date must be a valid calendar date",
            400,
          );
        }

        const normalizedDueTime =
          body.recurrence_rule.due_time === undefined
            ? undefined
            : normalizeRecurrenceDueTime(body.recurrence_rule.due_time);
        if (body.recurrence_rule.due_time !== undefined && !normalizedDueTime) {
          return errorResponse(
            "recurrence_rule.due_time must be a valid HH:mm:ss time",
            400,
          );
        }

        body.recurrence_rule = {
          ...body.recurrence_rule,
          anchor_date: normalizedAnchorDate,
          ...(normalizedEndDate ? { end_date: normalizedEndDate } : {}),
          ...(normalizedDueTime ? { due_time: normalizedDueTime } : {}),
        };
      }

      // Validate privacy scope
      const privacyScope = body.privacyScope || "full";
      if (!["private", "balances_only", "full"].includes(privacyScope)) {
        return errorResponse(
          "Invalid privacy scope. Must be: private, balances_only, or full",
          400,
        );
      }

      // Validate owner type
      const ownerType = body.ownerType || "me";
      if (!["me", "partner", "household"].includes(ownerType)) {
        return errorResponse(
          "Invalid owner type. Must be: me, partner, or household",
          400,
        );
      }

      // Validate and normalize currency
      // The transaction keeps the currency the caller named; a missing or
      // unsupported one is refused rather than saved as a guessed default.
      const currency = parseSupportedCurrency(body.currency);
      if (!currency) {
        return errorResponse(
          "A supported currency is required",
          400,
          "VALIDATION_ERROR",
        );
      }
      // The currency was only the default for this entry; nobody chose it.
      const currencyIsFallback = body.currencyIsFallback === true;

      const isPortfolio = body.isPortfolio === true;

      const requestedHouseholdId = sanitizeUuid(body.householdId ?? null);
      if (body.householdId && !requestedHouseholdId) {
        return errorResponse("Valid householdId is required", 400);
      }

      const receiptRequest = buildSaveReceiptRequest(
        userId,
        normalizedIdempotencyKey,
        {
          kind: "income",
          amount_cents: amountCents,
          currency,
          date: normalizedDate,
          household_id: requestedHouseholdId,
        },
        body,
      );
      // A bot sends a category its model chose. With the category resolver
      // on it is resolved once the space is verified below. A signed-in
      // user's own request never takes this path.
      const modelChoseCategory =
        !isAuthenticatedUserRequest &&
        !isUserCategorySource(body.categorySource);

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

      // None of these reads needs the answer of another, so they are waited
      // for once. Each answer is checked further below, in the order the
      // checks always had.
      const priorSaveRead = receiptRequest
        ? startRead(() => transactionSaveReceipt(supabase, receiptRequest))
        : null;
      const resolverRead = modelChoseCategory
        ? startRead(() => isCategoryResolverEnabledFor({ supabase, userId }))
        : null;
      // A category the user picked themselves is stored as chosen: no
      // remembered description or category rule replaces it.
      const categoryRulesRead =
        (body.categoryAlreadyResolved !== true || modelChoseCategory) &&
        !isUserCategorySource(body.categorySource)
          ? startRead(async () => {
              // With the resolver on, that one decides further below.
              if (await resolverRead) return null;
              return await Promise.all([
                fetchUserCategoryRemaps({ supabase, userId, limit: 120 }),
                fetchConfirmedCategoryPreferences({ supabase, userId }),
              ]);
            })
          : null;
      const contactRead = startRead(() =>
        supabase
          .from("user_contacts")
          .select("id, preferred_currency")
          .eq("user_id", userId)
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle(),
      );
      const membersRead = requestedHouseholdId
        ? startRead(() =>
            supabase
              .from("household_members")
              .select("user_id")
              .eq("household_id", requestedHouseholdId),
          )
        : null;
      const autoSplitSettingsRead =
        requestedHouseholdId && !isPortfolio && !isReminder
          ? startRead(() =>
              fetchHouseholdAutoSplitSettings(supabase, requestedHouseholdId),
            )
          : null;
      const accountRead = requestedAccountId
        ? startRead(() => readAccountScope(supabase, requestedAccountId))
        : null;
      const defaultAccountRead = hasRequestedAccountId
        ? null
        : startRead(() =>
            resolveDefaultAccountId(supabase, {
              userId,
              householdId: requestedHouseholdId,
              currency,
            }),
          );

      if (priorSaveRead) {
        const prior = await priorSaveRead;
        if (prior.response) return prior.response;
      }

      // A confirmed create can be acknowledged even when an older queue serialized a local clock.
      const normalizedClientCreatedAt = normalizeClientCreatedAt(
        body.clientCreatedAt,
      );
      if (!normalizedClientCreatedAt) {
        return errorResponse(
          "clientCreatedAt must be an ISO timestamp with timezone",
          400,
          "VALIDATION_ERROR",
        );
      }

      const resolveModelCategory = (await resolverRead) === true;

      try {
        const categoryRules = await categoryRulesRead;
        if (categoryRules) {
          const [remaps, confirmedPreferences] = categoryRules;
          const confirmed = matchConfirmedCategoryPreference({
            description: body.merchant ?? body.description ?? null,
            transactionType: "income",
            preferences: confirmedPreferences,
          });
          const remapped = applyCategoryRemap({
            categoryName: resolvedCategory,
            transactionType: "income",
            remaps,
          });
          effectiveCategory =
            confirmed ??
            (modelChoseCategory &&
            remapped === resolvedCategory &&
            !(await isAvailableModelCategory(
              supabase,
              userId,
              "income",
              remapped,
            ))
              ? "other"
              : remapped);
        }
      } catch (error) {
        console.error("[save-income] Failed to apply category remaps:", error);
        throw error;
      }

      console.log("[save-income] Effective category after remaps:", {
        initial: resolvedCategory,
        final: effectiveCategory,
      });

      // Resolve user contact
      let contactId: string | null = null;

      const { data: contact, error: contactError } = await contactRead;

      if (contactError) {
        console.error(
          "[save-income] Failed to look up user contact:",
          contactError,
        );
        return errorResponse("Failed to resolve user contact", 500);
      }

      if (contact) {
        contactId = contact.id;
        // Update preferred currency if not set
        if (!contact.preferred_currency && !currencyIsFallback) {
          await supabase
            .from("user_contacts")
            .update({ preferred_currency: currency })
            .eq("id", contact.id);
        }
      } else {
        console.log(
          "[save-income] No user_contact row found for user; proceeding with null contact_id (non-WhatsApp user).",
          {
            userId,
          },
        );
      }

      let resolvedHouseholdId: string | null = null;
      let householdMembers: HouseholdMemberRow[] = [];
      // Null where nothing is split: Personal, a portfolio, a reminder.
      let autoSplitSettings: HouseholdAutoSplitSettings | null = null;

      // Household mode requires membership.
      if (membersRead) {
        const { data: members, error: membersError } = await membersRead;
        if (membersError || !members) {
          console.error(
            "[save-income] Failed to verify household membership:",
            membersError,
          );
          return errorResponse("Failed to verify household membership", 500);
        }

        if (includesMember(members, userId)) {
          resolvedHouseholdId = requestedHouseholdId;
          householdMembers = members;
          autoSplitSettings = await autoSplitSettingsRead;
        } else {
          // Keyed or not, a Space the caller does not belong to is refused;
          // the income is never filed as Personal instead.
          if (
            normalizedIdempotencyKey &&
            (await isSaveStored(supabase, userId, normalizedIdempotencyKey))
          ) {
            return Response.json(SAVED_NOT_ACCESSIBLE, {
              status: 403,
              headers: corsHeaders,
            });
          }
          return errorResponse(
            "Forbidden household scope",
            403,
            "UNAUTHORIZED",
          );
        }
      }

      if (resolveModelCategory) {
        const resolution = await resolveModelChosenCategory({
          supabase,
          userId,
          // Membership of this space was verified above; null is personal.
          householdId: resolvedHouseholdId,
          transactionType: "income",
          category: sanitizedCategory,
          categoryAlreadyResolved: body.categoryAlreadyResolved === true,
          transaction: {
            merchant: normalizedMerchant,
            merchantId: sanitizeUuid(body.merchantId),
            // The text this path already uses to match a remembered description.
            description: body.merchant ?? body.description ?? null,
          },
        });
        effectiveCategory = resolution.category;
        // A code only; never the transaction or its category.
        console.log("[save-income] Category resolver:", {
          origin: resolution.origin,
        });
      }

      let accountId: string | null = null;
      if (
        hasRequestedAccountId &&
        requestedAccountIdRaw != null &&
        String(requestedAccountIdRaw).trim().length > 0
      ) {
        if (!requestedAccountId) {
          return errorResponse("Invalid accountId", 400, "VALIDATION_ERROR");
        }
        if (
          !isAccountInScope(await accountRead, {
            userId,
            householdId: resolvedHouseholdId,
            currency,
          })
        ) {
          return errorResponse(
            "Provided accountId does not belong to this scope or currency",
            400,
            "VALIDATION_ERROR",
          );
        } else {
          accountId = requestedAccountId;
        }
      } else {
        accountId = await defaultAccountRead;
      }

      // Build income record
      const merchantPatch = merchantAutoResolutionPatch(
        body.merchantAutoResolutionBlocked,
      );
      const incomeRecord: any = {
        id: crypto.randomUUID(),
        contact_id: contactId,
        user_id: userId,
        type: "income", // CRITICAL: Set transaction type to income
        amount_cents: amountCents,
        category: effectiveCategory,
        date: body.date,
        raw_text: body.description || "",
        merchant: normalizedMerchant,
        merchant_structured_name:
          typeof body.merchantStructuredName === "string" &&
          body.merchantStructuredName.trim().length > 0
            ? body.merchantStructuredName.trim().slice(0, 255)
            : normalizedMerchant,
        merchant_id: sanitizeUuid(body.merchantId),
        ...merchantPatch,
        ...(body.categoryIconKey !== undefined && {
          user_overrides: {
            ...(merchantPatch.user_overrides as
              | Record<string, unknown>
              | undefined),
            transaction_category_icon_key:
              effectiveCategory === resolvedCategory
                ? body.categoryIconKey
                : null,
          },
        }),
        currency: currency,
        owner_type: ownerType,
        privacy_scope: privacyScope,
        created_at: normalizedClientCreatedAt,
        attachments: Array.isArray(body.attachments) ? body.attachments : [],
        is_recurring: body.isRecurring || false,
        recurrence_rule: body.recurrence_rule || null, // Don't stringify - Supabase handles JSONB automatically
        account_id: accountId,
        idempotency_key: normalizedIdempotencyKey,
      };

      // Add household reference if resolved (portfolio uses household_id as a private space scope)
      if (resolvedHouseholdId) {
        incomeRecord.household_id = resolvedHouseholdId;

        // Add FX rate for normalization (if provided)
        if (body.fxRate) {
          incomeRecord.fx_rate = body.fxRate;
        }
      }

      let preparedHouseholdSplit: {
        group: SplitGroupRecord;
        lines: SplitLineRecord[];
      } | null = null;
      if (resolvedHouseholdId != null && autoSplitSettings) {
        const effectiveSplit = resolveEffectiveSplit(
          body.customSplits,
          autoSplitSettings,
        );
        if (effectiveSplit.kind === "customSplits") {
          const buildResult = buildHouseholdSplitRecords({
            householdId: resolvedHouseholdId,
            transactionId: incomeRecord.id,
            payerUserId: body.payerUserId ?? userId,
            amountCents,
            currency,
            description: body.description || null,
            members: householdMembers,
            customSplits: effectiveSplit.customSplits,
            reconcileMemberChanges: effectiveSplit.source === "default",
          });
          if (!buildResult.ok) {
            return errorResponse(buildResult.error, 400, "VALIDATION_ERROR");
          }
          preparedHouseholdSplit = buildResult;
        }
      }

      // deno-lint-ignore no-explicit-any
      let income: any;
      if (receiptRequest) {
        const result = await transactionSaveReceipt(supabase, receiptRequest, {
          expense: incomeRecord,
          split: preparedHouseholdSplit,
        });
        if (result.response) return result.response;
        income = result.expense;
      } else {
        const atomicResult =
          preparedHouseholdSplit == null
            ? null
            : await createHouseholdTransactionWithSplit({
                supabase,
                actorUserId: userId,
                transaction: incomeRecord,
                group: preparedHouseholdSplit.group,
                lines: preparedHouseholdSplit.lines,
                targetAccountId: accountId,
                isRecurringTemplate: body.isRecurring === true,
              });
        const { data: insertedIncome, error: incomeError } =
          atomicResult ??
          (await supabase
            .from("expenses")
            .insert(incomeRecord)
            .select()
            .single());

        if (incomeError) {
          const guardFailure = recurringSeriesGuardFailure(incomeError);
          if (guardFailure) {
            reportEdgeFunctionErrorInBackground({
              functionName: "save-income",
              error: new Error(guardFailure.reason),
              severity: "expected",
              code: guardFailure.reason,
              phase: "insert_income",
              retryable: false,
              persistence: "not_persisted",
              userId,
            });
            return errorResponse(guardFailure.message, 400, "VALIDATION_ERROR");
          }
          console.error("[save-income] Error saving income:", incomeError);
          await reportEdgeFunctionError({
            functionName: "save-income",
            error: incomeError,
            code: "INCOME_INSERT_FAILED",
            phase: atomicResult ? "insert_income_with_split" : "insert_income",
            retryable: true,
            persistence: "not_persisted",
            userId,
          });
          return errorResponse("Failed to save income", 500, "SERVER_ERROR");
        }
        income =
          atomicResult == null
            ? insertedIncome
            : (insertedIncome as Record<string, unknown>).expense;
      }

      console.log("[save-income] Income saved successfully:", income.id);

      const merchantDescriptor =
        typeof body.merchantEvidenceDescriptor === "string"
          ? body.merchantEvidenceDescriptor.trim()
          : "";
      if (merchantDescriptor.length > 0 && income.merchant_id) {
        // The selected merchant is already on the committed ledger row.
        await afterAnswer("save-income", async () => {
          const { error } = await supabase.rpc(
            "record_confirmed_merchant_descriptor",
            {
              p_user_id: userId,
              p_merchant_id: income.merchant_id,
              p_descriptor: merchantDescriptor,
              p_allow_structured_learning:
                body.merchantEvidenceAllowStructured === true,
            },
          );
          if (error) {
            console.error(
              "[save-income] Failed to learn merchant descriptor after save",
            );
          }
        });
      }

      // Settings and custom allocations were evaluated before insertion. An
      // unsplit save is intentional; never re-evaluate settings after the
      // parent is visible, because a later change could retroactively split an
      // idempotent transaction.
      const splitSkipped =
        resolvedHouseholdId != null &&
        !isPortfolio &&
        preparedHouseholdSplit == null;

      // Ensure the custom category for future AI categorization
      try {
        // A resolved model label is already in the user's list; a model's
        // label is never what creates a category.
        if (!resolveModelCategory)
          await ensureUserCategory({
            supabase,
            userId,
            categoryName: income.category ?? body.category,
            transactionType: "income",
          });
      } catch (e) {
        console.error(
          "[save-income] Failed to ensure the category (non-blocking):",
          e,
        );
      }

      // Record-only evidence of a category the user picked themselves. It
      // runs off the response path and can never fail or delay the save.
      const categoryChoiceRecording = scheduleManualCategoryChoiceRecording({
        supabase,
        categorySource: body.categorySource,
        isAuthenticatedUser: isAuthenticatedUserRequest,
        isAssistantRequest: false,
        userId,
        transactionType: "income",
        savedTransaction: income as Record<string, unknown> | null,
      });
      // Without a background runtime the write would be cut off, so wait.
      if (
        categoryChoiceRecording &&
        !(globalThis as { EdgeRuntime?: { waitUntil?: unknown } }).EdgeRuntime
          ?.waitUntil
      )
        await categoryChoiceRecording;

      // If household income, create notification for household members (portfolio skips sharing/notifications).
      // An income other members cannot see is not announced to them: its
      // notification rows would be readable by every member of the Space.
      if (
        resolvedHouseholdId &&
        !isPortfolio &&
        !isRestrictedTransaction(privacyScope)
      ) {
        // The answer doesn't wait for it.
        const notifiedHouseholdId = resolvedHouseholdId;
        await afterAnswer("save-income", async () => {
          // Create notifications for all household members EXCEPT the creator
          const { error: notifyError } =
            await notifyHouseholdTransactionMembers(supabase, {
              p_household_id: notifiedHouseholdId,
              p_expense_id: income.id,
              p_actor_user_id: userId,
              p_event_type: "income_added", // New event type for income
              p_expense_data: {
                amount_cents: amountCents,
                currency: currency,
                category: income.category ?? effectiveCategory,
                source: normalizedMerchant || "",
                note: body.description || "",
                privacy_scope: privacyScope,
                owner_type: ownerType,
                is_recurring: body.isRecurring === true,
              },
            });
          if (notifyError) {
            console.error(
              "[save-income] Error creating notifications:",
              notifyError,
            );
          }
        });
      }

      // Only the person who saved receives this push. Space members keep their
      // existing notifications. A replayed save returned above, so it never
      // confirms twice.
      const pendingActorNotification = scheduleActorNotification(
        notifyActorAfterSave({
          supabase,
          userId,
          request: parseActorNotificationRequest(
            body.actorNotification,
            normalizedIdempotencyKey,
          ),
          isRecurring: body.isRecurring === true,
          transaction: actorNotificationTransactionFromRow(
            income,
            isPortfolio,
          ),
        }),
      );
      if (pendingActorNotification) await pendingActorNotification;

      // Return saved income
      return new Response(
        JSON.stringify({
          success: true,
          data: income,
          shared: !!resolvedHouseholdId && !isPortfolio,
          splitSkipped,
          privacyScope: privacyScope,
          ownerType: ownerType,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    } catch (error) {
      console.error("[save-income] Error:", error);
      await reportEdgeFunctionError({
        functionName: "save-income",
        error,
        context: {
          step: "unhandled",
        },
      });
      return errorResponse("Failed to save income", 500, "SERVER_ERROR");
    }
  }),
);
