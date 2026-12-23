import {
  isSaveStored,
  SAVED_NOT_ACCESSIBLE,
} from "../shared/saved-not-accessible.ts";
import {
  buildSaveReceiptRequest,
  transactionSaveReceipt,
} from "../shared/transaction-save-receipt.ts";
import { notifyHouseholdTransactionMembers } from "../shared/household-expense-notifications.ts";
import {
  actorNotificationTransactionFromRow,
  notifyActorAfterSave,
  parseActorNotificationRequest,
  scheduleActorNotification,
} from "../shared/actor-transaction-notification.ts";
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
import { detectGptRequest, ensureGuestIdentity } from "../shared/gpt-guests.ts";
import { separateAssistantActorClaim } from "../shared/assistant-actor.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { normalizeRecurrenceDueTime } from "../shared/recurrence-due-time.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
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
  learnUserCategoryPreference,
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
  assertAccountInScope,
  resolveDefaultAccountId,
} from "../shared/accounts.ts";
import {
  buildHouseholdSplitRecords,
  commitHouseholdSplitRecords,
  commitRecurringTemplateSplitRecords,
  createHouseholdTransactionWithSplit,
  type CustomSplits,
  expectedSplitParentFromTransaction,
  fetchHouseholdAutoSplitSettings,
  resolveEffectiveSplit,
  type SplitGroupRecord,
  type SplitLineRecord,
} from "../shared/household-auto-split.ts";
import {
  normalizeClientCreatedAt,
  normalizeReceiptImageUrl,
} from "../shared/transaction-request-validation.ts";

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
  userId?: string; // User ID (optional when request originates from GPT)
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

Deno.serve(
  withEdgeErrorReporting(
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

      const detection = detectGptRequest(req);

      let userId = sanitizeUuid(body.userId ?? null);

      if (body.userId && !userId) {
        console.warn(
          "[save-expense] Ignoring invalid userId provided in payload",
          {
            provided: body.userId,
            conversationId: detection.conversationId,
          },
        );
      }

      // For non-GPT requests, derive user from JWT OR allow internal callers.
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
      const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get(
        "SUPABASE_SERVICE_ROLE_KEY",
      );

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
      if (detection.conversationId) {
        resolvedUserMetadata.conversationId = detection.conversationId;
      }
      if (detection.ephemeralUserId) {
        resolvedUserMetadata.ephemeralUserId = detection.ephemeralUserId;
      }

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
      if (!detection.isGpt && !sanitizedCategory) {
        return errorResponse("Invalid category", 400, "VALIDATION_ERROR");
      }
      const resolvedCategory =
        sanitizedCategory ?? normalizeCategoryForStorage(body.category);
      let effectiveCategory = resolvedCategory;
      if (!sanitizedCategory && rawCategory.trim().length > 0) {
        // The saved category is a fallback; the user's text never leaves here.
        reportEdgeFunctionErrorInBackground({
          functionName: "save-expense",
          error: new Error("CATEGORY_SANITIZE_FALLBACK"),
          severity: "warning",
          code: "CATEGORY_SANITIZE_FALLBACK",
          phase: "sanitize_category",
          recovery: "degraded",
          context: { rawCategoryLength: rawCategory.length },
        });
      }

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

      // An assistant request is not authenticated, so it can never name its
      // own actor. The actor comes from the conversation below, with or
      // without an idempotency key; a body userId must match that account.
      const assistantActor = separateAssistantActorClaim(
        detection.isGpt,
        userId,
      );
      const claimedGuestId = assistantActor.claimedUserId;
      userId = assistantActor.actorUserId;
      let contactId: string | null = null;
      let isAuthenticatedUserRequest = false;

      if (!detection.isGpt) {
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
            detection: {
              isGpt: detection.isGpt,
              conversationId: detection.conversationId || null,
            },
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
      }

      if (userId) {
        const { data: contact, error: contactError } = await supabase
          .from("user_contacts")
          .select("id, preferred_currency")
          .eq("user_id", userId)
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle();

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
      }

      if (!contactId && detection.isGpt && detection.conversationId) {
        try {
          const guestIdentity = await ensureGuestIdentity({
            supabase,
            conversationId: detection.conversationId,
            currency: currencyIsFallback ? null : currency,
          });
          if (
            claimedGuestId &&
            claimedGuestId.toLowerCase() !== guestIdentity.userId.toLowerCase()
          ) {
            return errorResponse(
              "Guest account does not match this conversation",
              403,
              "UNAUTHORIZED",
            );
          }
          userId = guestIdentity.userId;
          contactId = guestIdentity.contactId;
          console.log("[save-expense] Resolved GPT guest identity", {
            conversationId: detection.conversationId,
            userId,
            contactId,
          });
          resolvedUserMetadata.guest = {
            createdUser: guestIdentity.createdUser,
            createdContact: guestIdentity.createdContact,
          };
        } catch (identityError) {
          console.error(
            "[save-expense] Failed to resolve GPT guest identity:",
            identityError,
          );
          return errorResponse("Failed to prepare GPT guest user", 500);
        }
      }

      if (!userId) {
        return errorResponse("Unable to resolve user identity", 400);
      }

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
      if (hasRequestedPocket && !requestedPocketId) {
        return errorResponse("Invalid pocketId", 400, "VALIDATION_ERROR");
      }

      const receiptRequest = buildSaveReceiptRequest(
        userId,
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
      if (receiptRequest) {
        const prior = await transactionSaveReceipt(supabase, receiptRequest);
        if (prior.response) return prior.response;
      }

      // A completed save replayed above keeps its original outcome. A new
      // save with an explicit Pocket must be a keyed, ordinary expense.
      if (requestedPocketId && (!receiptRequest || detection.isGpt)) {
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

      // A bot or an assistant sends a category its model chose. With the
      // category resolver on it is resolved once the space is verified below.
      // A signed-in user's own request never takes this path.
      const modelChoseCategory =
        !isAuthenticatedUserRequest &&
        !isUserCategorySource(body.categorySource);
      const resolveModelCategory =
        modelChoseCategory &&
        (await isCategoryResolverEnabledFor({ supabase, userId }));

      // A category the user picked themselves is stored as chosen: no
      // remembered description or category rule replaces it.
      if (
        !resolveModelCategory &&
        (body.categoryAlreadyResolved !== true || modelChoseCategory) &&
        !isUserCategorySource(body.categorySource)
      ) {
        try {
          const [remaps, confirmedPreferences] = await Promise.all([
            fetchUserCategoryRemaps({ supabase, userId, limit: 120 }),
            fetchConfirmedCategoryPreferences({ supabase, userId }),
          ]);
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
        } catch (error) {
          console.error(
            "[save-expense] Failed to apply category remaps:",
            error,
          );
          throw error;
        }
      }

      console.log("[save-expense] Effective category after remaps:", {
        initial: resolvedCategory,
        final: effectiveCategory,
      });

      // Convert amount to cents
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
          const isInScope = await assertAccountInScope(
            supabase,
            requestedAccountId,
            {
              userId: userId as string,
              householdId: scopeHouseholdId,
              currency,
            },
          );
          if (!isInScope) {
            throw new Error("ACCOUNT_SCOPE_MISMATCH");
          }
          return requestedAccountId;
        }

        return await resolveDefaultAccountId(supabase, {
          userId: userId as string,
          householdId: scopeHouseholdId,
          currency,
        });
      }

      let resolvedSharedHouseholdId: string | null = null;
      if (requestedHouseholdId) {
        const { data: membership, error: membershipError } = await supabase
          .from("household_members")
          .select("id")
          .eq("household_id", requestedHouseholdId)
          .eq("user_id", userId)
          .maybeSingle();

        if (membershipError) {
          console.error(
            "[save-expense] Failed to verify household membership:",
            membershipError,
          );
          return errorResponse("Failed to verify household membership", 500);
        }

        if (membership) {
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
        preliminaryAccountId = await resolveScopedAccountId(
          insertScopeHouseholdId,
        );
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
      if (resolvedSharedHouseholdId != null && !isReminder) {
        const { data: members, error: membersError } = await supabase
          .from("household_members")
          .select("user_id")
          .eq("household_id", resolvedSharedHouseholdId);
        if (membersError || !members || members.length === 0) {
          console.error("[save-expense] Unable to load household members", {
            membersError,
            householdId: resolvedSharedHouseholdId,
          });
          return errorResponse(
            "Unable to load household members for split",
            500,
            "SERVER_ERROR",
          );
        }
        const autoSplitSettings = await fetchHouseholdAutoSplitSettings(
          supabase,
          resolvedSharedHouseholdId,
        );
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
      const savingUserId: string = userId;
      const actorNotification = detection.isGpt
        ? null
        : parseActorNotificationRequest(
            body.actorNotification,
            normalizedIdempotencyKey,
          );
      const respondSaved = async (
        payload: Record<string, unknown>,
        savedExpense: unknown = expense,
      ): Promise<Response> => {
        const pending = scheduleActorNotification(
          notifyActorAfterSave({
            supabase,
            userId: savingUserId,
            request: actorNotification,
            isRecurring: body.isRecurring === true,
            transaction: actorNotificationTransactionFromRow(
              savedExpense,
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

      if (
        typeof body.merchantEvidenceDescriptor === "string" &&
        body.merchantEvidenceDescriptor.trim().length > 0 &&
        expense.merchant_id
      ) {
        // The selected merchant is already on the committed ledger row.
        try {
          const { error } = await supabase.rpc(
            "record_confirmed_merchant_descriptor",
            {
              p_user_id: userId,
              p_merchant_id: expense.merchant_id,
              p_descriptor: body.merchantEvidenceDescriptor.trim(),
              p_allow_structured_learning:
                body.merchantEvidenceAllowStructured === true,
            },
          );
          if (error) throw error;
        } catch {
          console.error(
            "[save-expense] Failed to learn merchant descriptor after save",
          );
        }
      }

      // Learn/ensure custom category + preference mapping for future AI categorization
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
        await learnUserCategoryPreference({
          supabase,
          userId,
          transactionType: "expense",
          categoryName: expense.category ?? body.category,
          descriptionText: body.description || expense.raw_text || null,
        });
      } catch (e) {
        console.error(
          "[save-expense] Failed to learn category preference (non-blocking):",
          e,
        );
      }

      // Record-only evidence of a category the user picked themselves. It
      // runs off the response path and can never fail or delay the save.
      const categoryChoiceRecording = scheduleManualCategoryChoiceRecording({
        supabase,
        categorySource: body.categorySource,
        isAuthenticatedUser: isAuthenticatedUserRequest,
        isAssistantRequest: detection.isGpt,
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

      // GPT requests do not support household functionality
      if (detection.isGpt) {
        console.log("[save-expense] GPT request - household features disabled");
        return new Response(
          JSON.stringify({
            success: true,
            data: expense,
            shared: false,
            resolvedUserId: userId,
            meta: resolvedUserMetadata,
          }),
          {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      // Resolve actor display name for notification title
      let actorName = "Someone";
      try {
        const { data: appUser } = await supabase
          .from("users")
          .select("full_name")
          .eq("id", userId)
          .maybeSingle();
        if (appUser?.full_name && String(appUser.full_name).trim().length > 0) {
          actorName = appUser.full_name as string;
        }
      } catch (_) {}

      // If householdId provided, create household split unless this is a portfolio.
      let responseExpense = expense;

      if (body.householdId && isPortfolio) {
        return await respondSaved({
          success: true,
          data: responseExpense,
          shared: false,
          resolvedUserId: userId,
          meta: resolvedUserMetadata,
        });
      }

      if (preparedHouseholdSplit != null) {
        responseExpense = expense;
        const { error: notifyError } = await notifyHouseholdTransactionMembers(
          supabase,
          {
            p_household_id: resolvedSharedHouseholdId,
            p_expense_id: expense.id,
            p_actor_user_id: userId,
            p_event_type: "expense_added",
            p_expense_data: {
              actor_name: actorName,
              amount_cents: amountCents,
              currency,
              category: responseExpense.category ?? effectiveCategory,
              note: body.description || "",
              is_recurring: body.isRecurring === true,
            },
          },
        );
        if (notifyError) {
          console.error(
            "[save-expense] Error creating notifications:",
            notifyError,
          );
        }
      }

      if (body.householdId && preparedHouseholdSplit == null && !isReminder) {
        console.log(
          "[save-expense] Creating household split for household:",
          body.householdId,
        );

        // The pre-insert decision is authoritative for this request. A shared
        // transaction reaches this branch only when that decision intentionally
        // skipped splitting; never re-evaluate settings after the parent exists.
        if (resolvedSharedHouseholdId != null) {
          const { error: notifyError } =
            await notifyHouseholdTransactionMembers(supabase, {
              p_household_id: resolvedSharedHouseholdId,
              p_expense_id: expense.id,
              p_actor_user_id: userId,
              p_event_type: "expense_added",
              p_expense_data: {
                actor_name: actorName,
                amount_cents: amountCents,
                currency,
                category: expense.category ?? effectiveCategory,
                note: body.description || "",
                is_recurring: body.isRecurring === true,
              },
            });
          if (notifyError) {
            console.error(
              "[save-expense] Error creating notifications (auto-split skipped):",
              notifyError,
            );
          }
          return await respondSaved({
            success: true,
            data: expense,
            shared: true,
            splitSkipped: true,
            resolvedUserId: userId,
            meta: resolvedUserMetadata,
          });
        }

        // Verify user is member of household
        const { data: membership } = await supabase
          .from("household_members")
          .select("id, role")
          .eq("household_id", body.householdId)
          .eq("user_id", userId)
          .maybeSingle();

        if (!membership) {
          console.error(
            "[save-expense] User is not a member of household:",
            body.householdId,
          );
          // Still return success for expense, just log warning
          return await respondSaved({
            success: true,
            data: expense,
            warning: "Expense saved but not shared (not a household member)",
            resolvedUserId: userId,
            meta: resolvedUserMetadata,
          });
        }

        // Get all household members
        const { data: members } = await supabase
          .from("household_members")
          .select("user_id")
          .eq("household_id", body.householdId);

        if (!members || members.length === 0) {
          console.error("[save-expense] No active members in household");
          return errorResponse(
            "Unable to load household members for split",
            500,
            "SERVER_ERROR",
          );
        }

        // Resolve effective split configuration from explicit payload + household defaults.
        const autoSplitSettings = await fetchHouseholdAutoSplitSettings(
          supabase,
          body.householdId,
        );
        const effectiveSplit = resolveEffectiveSplit(
          body.customSplits,
          autoSplitSettings,
        );
        console.log("[save-expense] Auto-split decision:", {
          householdId: body.householdId,
          autoSplitEnabled: autoSplitSettings.autoSplitEnabled,
          hasDefaultConfig: autoSplitSettings.defaultConfig != null,
          hasRequestCustomSplits: body.customSplits != null,
          decision: effectiveSplit.kind,
        });

        if (effectiveSplit.kind === "skip") {
          console.log(
            "[save-expense] Auto-split disabled for household; logging expense without split group",
          );

          // Still notify the household so members see the activity, even though
          // we're intentionally not creating split records.
          const { error: notifyError } =
            await notifyHouseholdTransactionMembers(supabase, {
              p_household_id: body.householdId,
              p_expense_id: expense.id,
              p_actor_user_id: userId,
              p_event_type: "expense_added",
              p_expense_data: {
                actor_name: actorName,
                amount_cents: amountCents,
                currency: currency,
                category: expense.category ?? effectiveCategory,
                note: body.description || "",
                is_recurring: body.isRecurring === true,
              },
            });
          if (notifyError) {
            console.error(
              "[save-expense] Error creating notifications (auto-split skipped):",
              notifyError,
            );
          }

          return await respondSaved({
            success: true,
            data: expense,
            shared: true,
            splitSkipped: true,
            resolvedUserId: userId,
            meta: resolvedUserMetadata,
          });
        }

        const buildResult = buildHouseholdSplitRecords({
          householdId: body.householdId,
          transactionId: expense.id,
          payerUserId: sanitizeUuid(body.payerUserId ?? null) || userId,
          amountCents,
          currency,
          description: body.description || null,
          members,
          customSplits: effectiveSplit.customSplits,
          reconcileMemberChanges: effectiveSplit.source === "default",
        });
        if (!buildResult.ok) {
          console.error("[save-expense] Invalid household split payload:", {
            code: buildResult.code,
            error: buildResult.error,
          });
          return errorResponse(buildResult.error, 400, "VALIDATION_ERROR");
        }
        const splitType = buildResult.group.split_type;

        let sharedScopeAccountId: string | null = hasRequestedAccountId
          ? null
          : await resolveDefaultAccountId(supabase, {
              userId,
              householdId: body.householdId,
              currency,
            });

        if (requestedAccountId) {
          const isInSharedScope = await assertAccountInScope(
            supabase,
            requestedAccountId,
            {
              userId,
              householdId: body.householdId,
              currency,
            },
          );
          if (isInSharedScope) {
            sharedScopeAccountId = requestedAccountId;
          } else {
            return errorResponse(
              "Provided accountId does not belong to this scope or currency",
              400,
              "VALIDATION_ERROR",
            );
          }
        }

        const commitSplit =
          body.isRecurring === true
            ? commitRecurringTemplateSplitRecords
            : commitHouseholdSplitRecords;
        const { error: commitSplitError } = await commitSplit({
          supabase,
          actorUserId: userId,
          group: buildResult.group,
          lines: buildResult.lines,
          expectedParent: expectedSplitParentFromTransaction(expense),
          targetAccountId: sharedScopeAccountId,
        });
        if (commitSplitError) {
          console.error(
            "[save-expense] Error committing household split:",
            commitSplitError,
          );
          return errorResponse(
            "Failed to finalize household split",
            500,
            "SERVER_ERROR",
          );
        }

        console.log(
          "[save-expense] Split committed atomically:",
          buildResult.group.id,
          "with type:",
          splitType,
          "for",
          members.length,
          "members",
        );

        const { data: refreshedExpense, error: refreshError } = await supabase
          .from("expenses")
          .select("*")
          .eq("id", expense.id)
          .is("deleted_at", null)
          .single();
        if (!refreshError && refreshedExpense) {
          responseExpense = refreshedExpense;
        }

        // Notify the other members financially involved in this expense
        const { error: notifyError } = await notifyHouseholdTransactionMembers(
          supabase,
          {
            p_household_id: body.householdId,
            p_expense_id: expense.id,
            p_actor_user_id: userId,
            p_event_type: "expense_added",
            p_expense_data: {
              actor_name: actorName,
              amount_cents: amountCents,
              currency: currency,
              category: responseExpense.category ?? effectiveCategory,
              note: body.description || "",
              is_recurring: body.isRecurring === true,
            },
          },
        );

        if (notifyError) {
          console.error(
            "[save-expense] Error creating notifications:",
            notifyError,
          );
          // Don't fail the request, just log the error
        } else {
          console.log(
            "[save-expense] Notifications created for household members",
          );
        }

        console.log(
          "[save-expense] Household expense split created successfully",
        );
      }

      // Return saved expense
      return await respondSaved(
        {
          success: true,
          data: responseExpense,
          shared: !!body.householdId,
          resolvedUserId: userId,
          meta: resolvedUserMetadata,
        },
        responseExpense,
      );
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
  ),
);
