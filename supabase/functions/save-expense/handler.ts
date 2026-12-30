import {
  isSaveStored,
  SAVED_NOT_ACCESSIBLE,
} from "../shared/saved-not-accessible.ts";
import {
  buildSaveReceiptRequest,
  transactionSaveReceipt,
} from "../shared/transaction-save-receipt.ts";
import { notifyHouseholdTransactionMembers } from "../shared/household-expense-notifications.ts";
import { afterAnswer, startRead } from "../shared/round-trips.ts";
import {
  actorNotificationTransactionFromRow,
  notifyActorAfterSave,
  parseActorNotificationRequest,
  scheduleActorNotification,
} from "../shared/actor-notification-request.ts";
// Supabase Edge Function: save-expense
// Saves confirmed expense to database
// Optionally creates household split if householdId provided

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
import { sanitizeCategoryName } from "../shared/category-colors.ts";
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
  type HouseholdMemberRow,
  includesMember,
  resolveEffectiveSplit,
  type SplitGroupRecord,
  type SplitLineRecord,
} from "../shared/household-auto-split.ts";
import {
  normalizeClientCreatedAt,
  normalizeReceiptImageUrl,
} from "../shared/transaction-request-validation.ts";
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
  userId?: string; // User ID (trusted only from the internal service)
  amount: number; // Amount in major units
  category: string; // Category name
  categoryIconKey?: string | null;
  categoryAlreadyResolved?: boolean; // Category finalized by analysis
  categorySource?: string; // Who chose the category: "user", "suggested" or "default"
  currency: string; // ISO currency code
  /**
   * Nobody chose `currency`: it was the default for an entry that named none.
   * It is then not stored as the user's preferred currency.
   */
  currencyIsFallback?: unknown;
  date: string; // ISO date (YYYY-MM-DD) or ISO datetime (YYYY-MM-DDTHH:mm:ss)
  clientCreatedAt?: string; // Optional client-side timestamp with timezone (ISO)
  description?: string; // Optional description/note
  merchant?: string; // Optional merchant/payee
  merchantId?: string;
  merchantAutoResolutionBlocked?: boolean;
  merchantStructuredName?: string | null;
  merchantEvidenceDescriptor?: string;
  merchantEvidenceAllowStructured?: boolean;
  breakdown?: string[]; // Optional receipt line items
  receiptImageUrl?: string; // Optional receipt image URL
  householdId?: string; // If provided, share with this household
  isPortfolio?: boolean; // If true, treat as personal even with householdId
  customSplits?: CustomSplits; // Custom split configuration (optional)
  isRecurring?: boolean; // Whether this is a recurring expense (v1.5)
  clientRecordId?: string; // Optional client-generated optimistic record id
  clientMutationId?: string; // Optional client-generated mutation id
  idempotencyKey?: string; // Optional mutation dedupe key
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
  payerUserId?: string; // Optional explicit payer for household split
  accountId?: string; // Optional financial account
  // Pockets V2: stable id of a Pocket the user explicitly selected. The
  // expense is added to it in the same transaction, or nothing is saved.
  pocketId?: string | null;
  // Push confirmation for the saving user ({ version: 1 }, optionally with the
  // save keys of every ordinary item from the same receipt).
  actorNotification?: unknown;
}

export const handler = withEdgeErrorReporting<void>(
  "save-expense",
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

      let userId = sanitizeUuid(body.userId ?? null);

      if (body.userId && !userId) {
        console.warn(
          "[save-expense] Ignoring invalid userId provided in payload",
          {
            provided: body.userId,
          },
        );
      }

      // Derive user from JWT OR allow internal callers.
      // NEVER trust userId from body unless the request is authenticated as internal.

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
        body.category = "uncategorized";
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

      const merchantPolicyError = merchantAutoResolutionValidationError(
        body.merchantAutoResolutionBlocked,
      );
      if (merchantPolicyError) return errorResponse(merchantPolicyError, 400);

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
      const normalizedMerchantStructuredName =
        body.merchantStructuredName === null
          ? null
          : typeof body.merchantStructuredName === "string" &&
              body.merchantStructuredName.trim().length > 0
            ? body.merchantStructuredName.trim().slice(0, 255)
            : normalizedMerchant;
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

      // Get environment variables
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
      const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();

      if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
        return errorResponse("Server configuration error", 500);
      }

      const receiptImageUrlResult = normalizeReceiptImageUrl(
        body.receiptImageUrl,
        SUPABASE_URL,
        "receiptImageUrl",
      );
      if (!receiptImageUrlResult.ok) {
        return errorResponse(
          receiptImageUrlResult.error ?? "Invalid receiptImageUrl",
          400,
          "VALIDATION_ERROR",
        );
      }
      const normalizedReceiptImageUrl = receiptImageUrlResult.value;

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
      const resolvedUserMetadata: Record<string, unknown> = {};

      const isPortfolio = body.isPortfolio === true;
      const requestedHouseholdId = sanitizeUuid(body.householdId ?? null);
      if (body.householdId && !requestedHouseholdId) {
        return errorResponse("Valid householdId is required", 400);
      }
      const rawCategory = String(body.category ?? "");
      if (
        body.categoryIconKey !== undefined &&
        !isTransactionCategoryIcon(body.categoryIconKey)
      ) {
        return errorResponse("Invalid category icon", 400, "VALIDATION_ERROR");
      }
      const sanitizedCategory = sanitizeCategoryName(rawCategory);
      if (!sanitizedCategory) {
        return errorResponse("Invalid category", 400, "VALIDATION_ERROR");
      }
      const resolvedCategory = sanitizedCategory;
      let effectiveCategory = resolvedCategory;

      console.log("[save-expense] Saving expense:", {
        userId,
        amount: normalizedAmount,
        category: resolvedCategory,
        currency,
        householdId: requestedHouseholdId,
        isPortfolio,
      });

      const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false,
        },
        global: { headers: { "X-Client-Info": "moneko-save-expense" } },
      });

      let contactId: string | null = null;
      let isAuthenticatedUserRequest = false;

      const authResult = await authenticateUserOrInternalSecret(
        req,
        supabase,
      );
      if (!authResult.success) {
        const internalHeaderPresent = !!req.headers.get(
          "X-Moneko-Internal-Key",
        );
        const authHeaderPresent = !!req.headers.get("Authorization");
        console.error("[save-expense] Authentication rejected", {
          reason: authResult.error || "Unauthorized",
          statusCode: authResult.statusCode ?? 401,
          internalHeaderPresent,
          authHeaderPresent,
          hasUserIdInBody: !!userId,
        });
        return errorResponse(
          authResult.error || "Unauthorized",
          authResult.statusCode ?? 401,
        );
      }

      isAuthenticatedUserRequest = !authResult.isInternalService;
      if (authResult.isInternalService) {
        if (!userId) {
          return errorResponse("userId is required", 400);
        }
      } else {
        userId = authResult.userId ?? null;
      }

      if (!userId) {
        return errorResponse("Unable to resolve user identity", 400);
      }
      const savingUserId: string = userId;

      // Pockets V2: an explicitly selected Pocket is part of the save's
      // intent, so a retry replays it and reusing the key with another Pocket
      // is a key conflict. The database validates the Pocket, its lifecycle
      // and feature admission.
      const requestedPocketIdRaw = body.pocketId;
      const hasRequestedPocket =
        requestedPocketIdRaw != null &&
        String(requestedPocketIdRaw).trim().length > 0;
      const requestedPocketId = hasRequestedPocket
        ? sanitizeUuid(String(requestedPocketIdRaw))
        : null;

      const receiptRequest = buildSaveReceiptRequest(
        savingUserId,
        normalizedIdempotencyKey,
        {
          kind: "expense",
          amount_cents: amountCents,
          currency,
          date: normalizedDate,
          household_id: requestedHouseholdId,
        },
        body,
        requestedPocketId,
      );

      // A bot sends a category its model chose. With the
      // category resolver on it is resolved once the space is verified below.
      // A signed-in user's own request never takes this path.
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

      async function resolveScopedAccountId(
        scopeHouseholdId: string | null,
      ): Promise<string | null> {
        if (hasRequestedAccountId) {
          if (
            requestedAccountIdRaw == null ||
            String(requestedAccountIdRaw).trim().length === 0
          ) {
            return null;
          }
          if (!requestedAccountId) {
            throw new Error("ACCOUNT_SCOPE_MISMATCH");
          }
          const account = await readAccountScope(supabase, requestedAccountId);
          if (
            !isAccountInScope(account, {
              userId: savingUserId,
              householdId: scopeHouseholdId,
              currency,
            })
          ) {
            throw new Error("ACCOUNT_SCOPE_MISMATCH");
          }
          return requestedAccountId;
        }

        return await resolveDefaultAccountId(supabase, {
          userId: savingUserId,
          householdId: scopeHouseholdId,
          currency,
        });
      }

      // None of these reads needs the answer of another, so they are waited
      // for once. Each answer is checked further below, in the order the
      // checks always had.
      const contactRead = startRead(() =>
        supabase
          .from("user_contacts")
          .select("id, preferred_currency")
          .eq("user_id", savingUserId)
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle(),
      );
      const priorSaveRead = receiptRequest
        ? startRead(() => transactionSaveReceipt(supabase, receiptRequest))
        : null;
      const resolverRead = modelChoseCategory
        ? startRead(() =>
            isCategoryResolverEnabledFor({ supabase, userId: savingUserId }),
          )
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
                fetchUserCategoryRemaps({
                  supabase,
                  userId: savingUserId,
                  limit: 120,
                }),
                fetchConfirmedCategoryPreferences({
                  supabase,
                  userId: savingUserId,
                }),
              ]);
            })
          : null;
      const membersRead = requestedHouseholdId
        ? startRead(() =>
            supabase
              .from("household_members")
              .select("user_id")
              .eq("household_id", requestedHouseholdId),
          )
        : null;
      const accountRead = startRead(() =>
        resolveScopedAccountId(requestedHouseholdId),
      );
      const autoSplitSettingsRead =
        requestedHouseholdId && !isPortfolio && !isReminder
          ? startRead(() =>
              fetchHouseholdAutoSplitSettings(supabase, requestedHouseholdId),
            )
          : null;

      const { data: contact, error: contactError } = await contactRead;
      if (contactError) {
        console.error(
          "[save-expense] Failed to look up user contact:",
          contactError,
        );
        return errorResponse("Failed to resolve user contact", 500);
      }

      if (contact) {
        contactId = contact.id;
        if (!contact.preferred_currency && !currencyIsFallback) {
          const { error: updateCurrencyError } = await supabase
            .from("user_contacts")
            .update({ preferred_currency: currency })
            .eq("id", contact.id);
          if (updateCurrencyError) {
            console.error(
              "[save-expense] Failed to update contact currency:",
              updateCurrencyError,
            );
          }
        }
      } else {
        console.log(
          "[save-expense] No user_contact row found for user; proceeding with null contact_id (non-WhatsApp user).",
          {
            userId,
          },
        );
      }

      if (hasRequestedPocket && !requestedPocketId) {
        return errorResponse("Invalid pocketId", 400, "VALIDATION_ERROR");
      }

      if (priorSaveRead) {
        const prior = await priorSaveRead;
        if (prior.response) return prior.response;
      }

      // A completed save replayed above keeps its original outcome. A new
      // save with an explicit Pocket must be a keyed, ordinary expense.
      if (requestedPocketId && !receiptRequest) {
        return errorResponse(
          "A Pocket selection requires a keyed save",
          400,
          "VALIDATION_ERROR",
        );
      }
      if (requestedPocketId && (body.isRecurring === true || isReminder)) {
        return errorResponse(
          "Recurring transactions cannot be added to a Pocket",
          409,
          "POCKET_INELIGIBLE",
        );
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
            description: body.description ?? null,
            transactionType: "expense",
            preferences: confirmedPreferences,
          });
          const remapped = applyCategoryRemap({
            categoryName: resolvedCategory,
            transactionType: "expense",
            remaps,
          });
          effectiveCategory =
            confirmed ??
            (modelChoseCategory &&
            remapped === resolvedCategory &&
            !(await isAvailableModelCategory(
              supabase,
              userId,
              "expense",
              remapped,
            ))
              ? "other"
              : remapped);
        }
      } catch (error) {
        console.error("[save-expense] Failed to apply category remaps:", error);
        throw error;
      }

      console.log("[save-expense] Effective category after remaps:", {
        initial: resolvedCategory,
        final: effectiveCategory,
      });

      let resolvedSharedHouseholdId: string | null = null;
      let members: HouseholdMemberRow[] = [];
      if (membersRead) {
        const { data, error: membersError } = await membersRead;
        if (membersError || !data) {
          console.error(
            "[save-expense] Failed to verify household membership:",
            membersError,
          );
          return errorResponse("Failed to verify household membership", 500);
        }
        members = data;

        if (includesMember(members, savingUserId)) {
          if (!isPortfolio) {
            resolvedSharedHouseholdId = requestedHouseholdId;
          }
        } else {
          // Keyed or not, a Space the caller does not belong to is refused;
          // the expense is never filed as Personal instead.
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

      const insertScopeHouseholdId = isPortfolio
        ? requestedHouseholdId
        : resolvedSharedHouseholdId;

      if (resolveModelCategory) {
        const resolution = await resolveModelChosenCategory({
          supabase,
          userId,
          // Membership of this space was verified above; null is personal.
          householdId: insertScopeHouseholdId,
          transactionType: "expense",
          category: sanitizedCategory,
          categoryAlreadyResolved: body.categoryAlreadyResolved === true,
          transaction: {
            merchant: normalizedMerchant,
            merchantId: sanitizeUuid(body.merchantId),
            description: body.description ?? null,
          },
        });
        effectiveCategory = resolution.category;
        // A code only; never the transaction or its category.
        console.log("[save-expense] Category resolver:", {
          origin: resolution.origin,
        });
      }

      let preliminaryAccountId: string | null = null;
      try {
        preliminaryAccountId = await accountRead;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "ACCOUNT_SCOPE_MISMATCH"
        ) {
          return errorResponse(
            "Provided accountId does not belong to this scope or currency",
            400,
            "VALIDATION_ERROR",
          );
        } else {
          throw error;
        }
      }

      console.log("[save-expense] Insert scope resolved:", {
        requestedHouseholdId,
        resolvedSharedHouseholdId,
        insertScopeHouseholdId,
        preliminaryAccountId,
      });

      const expenseId = crypto.randomUUID();
      const merchantPatch = merchantAutoResolutionPatch(
        body.merchantAutoResolutionBlocked,
      );
      const expenseRecord = {
        id: expenseId,
        contact_id: contactId,
        user_id: userId,
        amount_cents: amountCents,
        category: effectiveCategory,
        date: body.date,
        raw_text: body.description || "",
        merchant: normalizedMerchant,
        merchant_structured_name: normalizedMerchantStructuredName,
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
        breakdown: body.breakdown ?? null,
        receipt_image_url: normalizedReceiptImageUrl,
        created_at: normalizedClientCreatedAt,
        is_recurring: body.isRecurring || false,
        recurrence_rule: body.recurrence_rule || null,
        household_id: insertScopeHouseholdId,
        account_id: preliminaryAccountId,
        idempotency_key: normalizedIdempotencyKey,
      };

      let preparedHouseholdSplit: {
        group: SplitGroupRecord;
        lines: SplitLineRecord[];
      } | null = null;
      if (resolvedSharedHouseholdId != null && autoSplitSettingsRead) {
        const autoSplitSettings = await autoSplitSettingsRead;
        const effectiveSplit = resolveEffectiveSplit(
          body.customSplits,
          autoSplitSettings,
        );
        if (effectiveSplit.kind === "customSplits") {
          const buildResult = buildHouseholdSplitRecords({
            householdId: resolvedSharedHouseholdId,
            transactionId: expenseId,
            payerUserId: sanitizeUuid(body.payerUserId ?? null) || userId,
            amountCents,
            currency,
            description: body.description || null,
            members,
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
      let expense: any;
      // The committed explicit Pocket inclusion, reported with the saved row.
      let confirmedPocketAssignment: unknown = null;
      if (receiptRequest) {
        const result = await transactionSaveReceipt(supabase, receiptRequest, {
          expense: expenseRecord,
          split: preparedHouseholdSplit,
          pocketId: requestedPocketId,
        });
        if (result.response) return result.response;
        expense = result.expense;
        confirmedPocketAssignment = result.pocketAssignment ?? null;
      } else {
        const atomicResult =
          preparedHouseholdSplit == null
            ? null
            : await createHouseholdTransactionWithSplit({
                supabase,
                actorUserId: userId,
                transaction: expenseRecord,
                group: preparedHouseholdSplit.group,
                lines: preparedHouseholdSplit.lines,
                targetAccountId: preliminaryAccountId,
                isRecurringTemplate: body.isRecurring === true,
              });
        const { data: insertedExpense, error: expenseError } =
          atomicResult ??
          (await supabase
            .from("expenses")
            .insert(expenseRecord)
            .select()
            .single());

        if (expenseError) {
          const guardFailure = recurringSeriesGuardFailure(expenseError);
          if (guardFailure) {
            reportEdgeFunctionErrorInBackground({
              functionName: "save-expense",
              error: new Error(guardFailure.reason),
              severity: "expected",
              code: guardFailure.reason,
              phase: "insert_expense",
              retryable: false,
              persistence: "not_persisted",
              userId,
            });
            return errorResponse(guardFailure.message, 400, "VALIDATION_ERROR");
          }
          console.error("[save-expense] Error saving expense:", expenseError);
          await reportEdgeFunctionError({
            functionName: "save-expense",
            error: expenseError,
            code: "EXPENSE_INSERT_FAILED",
            phase: atomicResult ? "insert_expense_with_split" : "insert_expense",
            retryable: true,
            persistence: "not_persisted",
            userId,
          });
          return errorResponse("Failed to save expense", 500, "SERVER_ERROR");
        }
        expense =
          atomicResult == null
            ? insertedExpense
            : (insertedExpense as Record<string, unknown>).expense;
        console.log("[save-expense] Expense saved:", expense.id);
      }

      // Only the person who saved receives this push. Space members keep their
      // existing notifications. A replayed save returned above, so it never
      // confirms twice.
      const actorNotification = parseActorNotificationRequest(
        body.actorNotification,
        normalizedIdempotencyKey,
      );
      const respondSaved = async (
        payload: Record<string, unknown>,
      ): Promise<Response> => {
        const pending = scheduleActorNotification(
          notifyActorAfterSave({
            supabase,
            userId: savingUserId,
            request: actorNotification,
            isRecurring: body.isRecurring === true,
            transaction: actorNotificationTransactionFromRow(
              expense,
              isPortfolio,
            ),
          }),
        );
        if (pending) await pending;
        if (confirmedPocketAssignment) {
          payload = { ...payload, pocketAssignment: confirmedPocketAssignment };
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      };

      const merchantDescriptor =
        typeof body.merchantEvidenceDescriptor === "string"
          ? body.merchantEvidenceDescriptor.trim()
          : "";
      if (merchantDescriptor.length > 0 && expense.merchant_id) {
        // The selected merchant is already on the committed ledger row.
        await afterAnswer("save-expense", async () => {
          const { error } = await supabase.rpc(
            "record_confirmed_merchant_descriptor",
            {
              p_user_id: savingUserId,
              p_merchant_id: expense.merchant_id,
              p_descriptor: merchantDescriptor,
              p_allow_structured_learning:
                body.merchantEvidenceAllowStructured === true,
            },
          );
          if (error) {
            console.error(
              "[save-expense] Failed to learn merchant descriptor after save",
            );
          }
        });
      }

      // Ensure the custom category for future AI categorization
      try {
        // A resolved model label is already in the user's list; a model's
        // label is never what creates a category.
        if (!resolveModelCategory)
          await ensureUserCategory({
            supabase,
            userId,
            categoryName: expense.category ?? body.category,
            transactionType: "expense",
          });
      } catch (e) {
        console.error(
          "[save-expense] Failed to ensure the category (non-blocking):",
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
        transactionType: "expense",
        savedTransaction: expense as Record<string, unknown> | null,
      });
      // Without a background runtime the write would be cut off, so wait.
      if (
        categoryChoiceRecording &&
        !(globalThis as { EdgeRuntime?: { waitUntil?: unknown } }).EdgeRuntime
          ?.waitUntil
      )
        await categoryChoiceRecording;

      if (body.householdId && isPortfolio) {
        return await respondSaved({
          success: true,
          data: expense,
          shared: false,
          resolvedUserId: userId,
          meta: resolvedUserMetadata,
        });
      }

      // The other members are told whether or not the expense was split. The
      // answer doesn't wait for it.
      if (resolvedSharedHouseholdId != null && !isReminder) {
        const notifiedHouseholdId = resolvedSharedHouseholdId;
        await afterAnswer("save-expense", async () => {
          const { error: notifyError } =
            await notifyHouseholdTransactionMembers(
              supabase,
              {
                p_household_id: notifiedHouseholdId,
                p_expense_id: expense.id,
                p_actor_user_id: savingUserId,
                p_event_type: "expense_added",
                p_expense_data: {
                  amount_cents: amountCents,
                  currency,
                  category: expense.category ?? effectiveCategory,
                  note: body.description || "",
                  is_recurring: body.isRecurring === true,
                },
              },
              null,
              preparedHouseholdSplit,
            );
          if (notifyError) {
            console.error(
              "[save-expense] Error creating notifications:",
              notifyError,
            );
          }
        });

        // The pre-insert decision is authoritative for this request: never
        // re-evaluate the split settings after the parent exists.
        if (preparedHouseholdSplit == null) {
          return await respondSaved({
            success: true,
            data: expense,
            shared: true,
            splitSkipped: true,
            resolvedUserId: userId,
            meta: resolvedUserMetadata,
          });
        }
      }

      // Return saved expense
      return await respondSaved({
        success: true,
        data: expense,
        shared: !!body.householdId,
        resolvedUserId: userId,
        meta: resolvedUserMetadata,
      });
    } catch (error) {
      console.error("[save-expense] Error:", error);
      await reportEdgeFunctionError({
        functionName: "save-expense",
        error,
        context: {
          step: "unhandled",
        },
      });
      return errorResponse("Failed to save expense", 500, "SERVER_ERROR");
    }
  }),
);
