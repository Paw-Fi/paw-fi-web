import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { assertScopeAccessStrict, sanitizeUuid } from "../shared/accounts.ts";
import { rebindBankAccountExpensesToWallet } from "../shared/bank-wallet-binding.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import {
  hasPlusEntitlement,
  loadLatestSubscriptionForUser,
} from "../shared/plus-entitlement.ts";
import {
  countActiveWallets,
  FREE_WALLET_LIMIT,
  walletLimitReachedBody,
} from "../shared/free-wallet-limit.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  householdId?: string;
  userId?: string;
  name: string;
  icon?: string;
  color?: string;
  logoUrl?: string | null;
  currency?: string;
  goalAmountCents?: number | null;
  openingBalanceCents?: number;
  isDefault?: boolean;
  excludeFromAnalytics?: boolean;
  linkedBankAccountId?: string | null;
  // The client's id for this create. A repeat of it returns the wallet it
  // already created instead of a second one.
  clientMutationId?: string;
}

const CLIENT_MUTATION_ID_MAX_LENGTH = 255;

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function reportSaveWalletServerError(
  error: unknown,
  context: Record<string, unknown>,
) {
  await reportEdgeFunctionError({
    functionName: "save-wallet",
    error,
    context,
  });
}

function normalizeCurrency(value?: string | null): string | null {
  const normalized = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

interface OptionalLogoUrlResult {
  ok: boolean;
  value: string | null;
  error?: string;
}

function parseOptionalLogoUrl(
  value: unknown,
  supabaseUrl: string,
  userId: string,
): OptionalLogoUrlResult {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== "string") {
    return { ok: false, value: null, error: "Invalid logo URL" };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  try {
    const url = new URL(trimmed);
    const projectUrl = new URL(supabaseUrl);
    const isLocalProject = ["localhost", "127.0.0.1"].includes(
      projectUrl.hostname,
    );
    const hasAllowedProtocol =
      url.protocol === "https:" || (isLocalProject && url.protocol === "http:");
    const expectedPrefix = `/storage/v1/object/public/public/${userId}/wallet-logos/`;
    if (
      !hasAllowedProtocol ||
      url.host !== projectUrl.host ||
      !decodeURIComponent(url.pathname).startsWith(expectedPrefix)
    ) {
      return { ok: false, value: null, error: "Invalid logo URL" };
    }
    return { ok: true, value: trimmed };
  } catch (_) {
    return { ok: false, value: null, error: "Invalid logo URL" };
  }
}

// The wallet this user already created with this mutation id, if any.
async function findWalletCreatedByMutation(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  clientMutationId: string,
) {
  return await supabase
    .from("accounts")
    .select()
    .eq("user_id", userId)
    .eq("client_mutation_id", clientMutationId)
    .maybeSingle();
}

// A repeated create answers with the wallet it created. The same id naming
// another scope or currency is not a repeat but a misuse of the id.
function walletReplayResponse(
  wallet: Record<string, unknown>,
  householdId: string | null,
  requestedCurrency: string | null,
) {
  if (
    (wallet.household_id ?? null) !== householdId ||
    (requestedCurrency != null && wallet.currency !== requestedCurrency)
  ) {
    return jsonResponse(
      {
        success: false,
        error: "clientMutationId was already used for another wallet",
        code: "VALIDATION_ERROR",
      },
      409,
    );
  }
  return jsonResponse({ success: true, data: wallet });
}

export const handler = withEdgeErrorReporting<void>("save-wallet", withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, error: "Method not allowed", code: "VALIDATION_ERROR" },
      405,
    );
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse(
      {
        success: false,
        error: "Server configuration error",
        code: "SERVER_ERROR",
      },
      500,
    );
  }

  let requestBodyForAlert: Partial<RequestBody> = {};

  try {
    const body = (await req.json()) as RequestBody;
    requestBodyForAlert = body;
    const householdId = sanitizeUuid(body.householdId ?? null);
    if (body.householdId && !householdId) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid householdId",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }

    const name = String(body.name ?? "").trim();
    if (!name) {
      return jsonResponse(
        { success: false, error: "name is required", code: "VALIDATION_ERROR" },
        400,
      );
    }

    const requestedCurrency = normalizeCurrency(body.currency);
    if (body.currency != null && !requestedCurrency) {
      return jsonResponse(
        {
          success: false,
          error: "Valid currency is required",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    if (
      body.excludeFromAnalytics != null &&
      typeof body.excludeFromAnalytics !== "boolean"
    ) {
      return jsonResponse(
        {
          success: false,
          error: "excludeFromAnalytics must be a boolean",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    const clientMutationId =
      typeof body.clientMutationId === "string"
        ? body.clientMutationId.trim()
        : "";
    if (
      (body.clientMutationId != null &&
        typeof body.clientMutationId !== "string") ||
      clientMutationId.length > CLIENT_MUTATION_ID_MAX_LENGTH
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid clientMutationId",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: { headers: { "X-Client-Info": "moneko-save-account" } },
    });

    const auth = await authenticateUserOrInternalSecret(req, supabase);
    if (!auth.success) {
      return jsonResponse(
        {
          success: false,
          error: auth.error ?? "Unauthorized",
          code: "UNAUTHORIZED",
        },
        auth.statusCode ?? 401,
      );
    }

    const userId = auth.isInternalService
      ? sanitizeUuid(body.userId ?? null)
      : auth.userId;
    if (!userId) {
      return jsonResponse(
        {
          success: false,
          error: "Valid userId is required",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }

    const canAccess = await assertScopeAccessStrict(
      supabase,
      userId,
      householdId,
    );
    if (!canAccess) {
      return jsonResponse(
        { success: false, error: "Forbidden scope", code: "UNAUTHORIZED" },
        403,
      );
    }

    // A repeat of a create that already succeeded (a lost reply, a queued
    // replay) returns that wallet, before the free-plan limit counts it.
    if (clientMutationId) {
      const { data: created, error: createdError } =
        await findWalletCreatedByMutation(supabase, userId, clientMutationId);
      if (createdError) {
        await reportSaveWalletServerError(createdError, {
          stage: "load_wallet_by_client_mutation_id",
          household_id: householdId,
          linked_bank_account_id: body.linkedBankAccountId ?? null,
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to create account",
            code: "SERVER_ERROR",
          },
          500,
        );
      }
      if (created) {
        return walletReplayResponse(created, householdId, requestedCurrency);
      }
    }

    try {
      const subscription = await loadLatestSubscriptionForUser(
        supabase,
        userId,
      );
      if (!hasPlusEntitlement(subscription)) {
        const { count, error: countError } = await countActiveWallets(
          supabase,
          userId,
          householdId,
        );
        if (countError) {
          await reportSaveWalletServerError(countError, {
            stage: "wallet_limit_count",
            household_id: householdId,
            linked_bank_account_id: body.linkedBankAccountId ?? null,
          });
          return jsonResponse(
            {
              success: false,
              error: "Failed to verify wallet limit",
              code: "SERVER_ERROR",
            },
            500,
          );
        }

        if ((count ?? 0) >= FREE_WALLET_LIMIT) {
          reportEdgeFunctionErrorInBackground({
            functionName: "save-wallet",
            error: "WALLET_LIMIT_REACHED",
            severity: "expected",
            code: "WALLET_LIMIT_REACHED",
            phase: "wallet_limit",
            retryable: false,
            persistence: "not_persisted",
            userId,
          });
          return jsonResponse(walletLimitReachedBody(), 403);
        }
      }
    } catch (error) {
      console.error("[save-account] subscription verification failed", error);
      await reportSaveWalletServerError(error, {
        stage: "subscription_verification",
        household_id: householdId,
        linked_bank_account_id: body.linkedBankAccountId ?? null,
      });
      return jsonResponse(
        {
          success: false,
          error: "Failed to verify subscription",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    let currency = requestedCurrency;
    if (!currency) {
      const { data: resolvedCurrency, error: currencyError } =
        await supabase.rpc("resolve_account_currency", {
          p_user_id: userId,
          p_household_id: householdId,
        });
      if (currencyError) {
        await reportSaveWalletServerError(currencyError, {
          stage: "resolve_account_currency",
          household_id: householdId,
          linked_bank_account_id: body.linkedBankAccountId ?? null,
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to resolve wallet currency",
            code: "SERVER_ERROR",
          },
          500,
        );
      }
      currency = normalizeCurrency(String(resolvedCurrency ?? "")) ?? "USD";
    }

    const linkedBankAccountId = sanitizeUuid(body.linkedBankAccountId ?? null);
    let linkedBankProvider: string | null = null;
    let linkedBankInstitutionLogoUrl: string | null = null;
    if (linkedBankAccountId != null) {
      const { data: bankAccount, error: bankAccountError } = await supabase
        .from("bank_accounts")
        .select("id, user_id, bank_connection_id, currency")
        .eq("id", linkedBankAccountId)
        .maybeSingle();

      if (bankAccountError) {
        await reportSaveWalletServerError(bankAccountError, {
          stage: "load_linked_bank_account",
          household_id: householdId,
          linked_bank_account_id: linkedBankAccountId,
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to load linked bank account",
            code: "SERVER_ERROR",
          },
          500,
        );
      }

      if (!bankAccount || bankAccount.user_id !== userId) {
        return jsonResponse(
          {
            success: false,
            error: "Linked bank account not found",
            code: "VALIDATION_ERROR",
          },
          404,
        );
      }

      const bankCurrency = normalizeCurrency(
        String(bankAccount.currency ?? ""),
      );
      if (!bankCurrency || bankCurrency !== currency) {
        return jsonResponse(
          {
            success: false,
            error: "Linked bank account currency must match wallet currency",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      const { data: bankConnection, error: bankConnectionError } =
        await supabase
          .from("bank_connections")
          .select(
            "id, user_id, household_id, provider, removed_at, status, metadata",
          )
          .eq("id", bankAccount.bank_connection_id)
          .maybeSingle();

      if (bankConnectionError) {
        await reportSaveWalletServerError(bankConnectionError, {
          stage: "load_bank_connection",
          household_id: householdId,
          linked_bank_account_id: linkedBankAccountId,
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to load bank connection",
            code: "SERVER_ERROR",
          },
          500,
        );
      }

      const connectionHouseholdId = bankConnection?.household_id ?? null;
      if (
        !bankConnection ||
        bankConnection.user_id !== userId ||
        bankConnection.removed_at != null ||
        bankConnection.status === "disabled" ||
        connectionHouseholdId !== householdId
      ) {
        return jsonResponse(
          {
            success: false,
            error: "Linked bank account belongs to a different wallet space",
            code: "VALIDATION_ERROR",
          },
          409,
        );
      }
      linkedBankProvider = String(bankConnection.provider || "plaid");
      const metadata = bankConnection.metadata as Record<
        string,
        unknown
      > | null;
      const metadataLogoResult = parseOptionalLogoUrl(
        metadata?.institution_logo_url,
        SUPABASE_URL,
        userId,
      );
      if (metadataLogoResult.ok) {
        linkedBankInstitutionLogoUrl = metadataLogoResult.value;
      }
    }
    const openingBalanceCents = Number.isFinite(body.openingBalanceCents)
      ? Math.round(Number(body.openingBalanceCents))
      : 0;
    const logoUrlResult =
      "logoUrl" in body
        ? parseOptionalLogoUrl(body.logoUrl, SUPABASE_URL, userId)
        : { ok: true, value: linkedBankInstitutionLogoUrl };
    if (!logoUrlResult.ok) {
      return jsonResponse(
        {
          success: false,
          error: logoUrlResult.error ?? "Invalid logo URL",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    const logoUrl = logoUrlResult.value;
    const goalAmountCents =
      body.goalAmountCents == null
        ? null
        : Math.round(Number(body.goalAmountCents));

    const shouldSetDefault = body.isDefault === true;

    if (linkedBankAccountId != null) {
      let existingLinkedQuery = supabase
        .from("accounts")
        .select()
        .eq("linked_bank_account_id", linkedBankAccountId)
        .eq("is_archived", false)
        .limit(1);

      if (householdId) {
        existingLinkedQuery = existingLinkedQuery.eq(
          "household_id",
          householdId,
        );
      } else {
        existingLinkedQuery = existingLinkedQuery
          .eq("user_id", userId)
          .is("household_id", null);
      }

      const { data: existingLinkedWallet, error: existingLinkedError } =
        await existingLinkedQuery.maybeSingle();

      if (existingLinkedError) {
        await reportSaveWalletServerError(existingLinkedError, {
          stage: "load_existing_linked_wallet",
          household_id: householdId,
          linked_bank_account_id: linkedBankAccountId,
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to load linked wallet",
            code: "SERVER_ERROR",
          },
          500,
        );
      }

      if (existingLinkedWallet != null) {
        const existingLinkedCurrency = normalizeCurrency(
          String(existingLinkedWallet.currency ?? ""),
        );
        if (!existingLinkedCurrency || existingLinkedCurrency !== currency) {
          return jsonResponse(
            {
              success: false,
              error:
                "Existing linked wallet currency does not match bank account currency",
              code: "VALIDATION_ERROR",
            },
            409,
          );
        }

        const rebindResult = await rebindBankAccountExpensesToWallet({
          supabase,
          userId,
          bankAccountId: linkedBankAccountId,
          walletId: existingLinkedWallet.id,
          householdId: existingLinkedWallet.household_id ?? null,
          provider: linkedBankProvider ?? "plaid",
          walletCurrency: String(existingLinkedWallet.currency ?? currency),
        });
        if (rebindResult.updated > 0) {
          console.log(
            "[save-account] rebound bank expenses to existing linked wallet",
            JSON.stringify({
              provider: linkedBankProvider ?? "plaid",
              bankAccountId: linkedBankAccountId,
              walletId: existingLinkedWallet.id,
              updated: rebindResult.updated,
            }),
          );
        }
        const linkedWalletUpdates = {
          ...(!existingLinkedWallet.logo_url && logoUrl
            ? { logo_url: logoUrl }
            : {}),
          ...(typeof body.excludeFromAnalytics === "boolean"
            ? { exclude_from_analytics: body.excludeFromAnalytics }
            : {}),
        };
        if (Object.keys(linkedWalletUpdates).length > 0) {
          const { data: updatedLinkedWallet, error: linkedLogoError } =
            await supabase
              .from("accounts")
              .update({
                ...linkedWalletUpdates,
                updated_at: new Date().toISOString(),
              })
              .eq("id", existingLinkedWallet.id)
              .select()
              .single();

          if (linkedLogoError) {
            await reportSaveWalletServerError(linkedLogoError, {
              stage: "update_existing_linked_wallet_logo",
              household_id: householdId,
              linked_bank_account_id: linkedBankAccountId,
              wallet_id: existingLinkedWallet.id,
            });
            return jsonResponse(
              {
                success: false,
                error: "Failed to update linked wallet logo",
                code: "SERVER_ERROR",
              },
              500,
            );
          }

          return jsonResponse({ success: true, data: updatedLinkedWallet });
        }

        return jsonResponse({ success: true, data: existingLinkedWallet });
      }
    }

    let demotedDefaultIds: string[] = [];
    if (shouldSetDefault) {
      let resetQuery = supabase
        .from("accounts")
        .update({ is_default: false })
        .eq("is_default", true)
        .eq("is_archived", false)
        .eq("currency", currency);

      if (householdId) {
        resetQuery = resetQuery.eq("household_id", householdId);
      } else {
        resetQuery = resetQuery.eq("user_id", userId).is("household_id", null);
      }

      const { data: demoted, error: resetError } = await resetQuery.select(
        "id",
      );
      demotedDefaultIds = (demoted ?? []).map(({ id }) => String(id));
      if (resetError) {
        await reportSaveWalletServerError(resetError, {
          stage: "reset_default_wallet",
          household_id: householdId,
          linked_bank_account_id: linkedBankAccountId,
          currency,
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to set default account",
            code: "SERVER_ERROR",
          },
          500,
        );
      }
    }

    const { data, error } = await supabase
      .from("accounts")
      .insert({
        user_id: userId,
        household_id: householdId,
        name,
        icon: String(body.icon ?? "wallet"),
        color: String(body.color ?? "#6B7280"),
        logo_url: logoUrl,
        currency,
        opening_balance_cents: openingBalanceCents,
        goal_amount_cents: goalAmountCents,
        is_default: shouldSetDefault,
        exclude_from_analytics: body.excludeFromAnalytics === true,
        linked_bank_account_id: linkedBankAccountId,
        client_mutation_id: clientMutationId || null,
      })
      .select()
      .single();

    if (error || !data) {
      console.error("[save-account]", error);
      // An overlapping repeat of this create stored the wallet first.
      const replayed =
        clientMutationId && error?.code === "23505"
          ? (await findWalletCreatedByMutation(
            supabase,
            userId,
            clientMutationId,
          )).data
          : null;
      // The handover was the first of two writes: a refused wallet must not
      // leave the currency without its default.
      if (demotedDefaultIds.length > 0) {
        const { error: restoreError } = await supabase
          .from("accounts")
          .update({ is_default: true })
          .in("id", demotedDefaultIds)
          .eq("is_archived", false);
        // The repeat that stored the wallet made the same handover; a
        // restore that collides with its default (23505) leaves it in place.
        if (restoreError && !(replayed && restoreError.code === "23505")) {
          console.error("[save-account] default restore", restoreError);
          // The currency's previous default stays demoted: no default.
          await reportEdgeFunctionError({
            functionName: "save-wallet",
            error: restoreError,
            severity: "critical",
            code: "WALLET_DEFAULT_RESTORE_FAILED",
            phase: "restore_default_wallet",
            persistence: "partial",
            userId,
            context: { demoted_wallet_ids: demotedDefaultIds, currency },
          });
        }
      }
      if (replayed) {
        return walletReplayResponse(replayed, householdId, requestedCurrency);
      }
      await reportSaveWalletServerError(
        error ?? "Account insert returned no data",
        {
          stage: "create_wallet",
          household_id: householdId,
          linked_bank_account_id: linkedBankAccountId,
          currency,
        },
      );
      return jsonResponse(
        {
          success: false,
          error: "Failed to create account",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    let fallbackDefaultQuery = supabase
      .from("accounts")
      .select("id")
      .eq("is_archived", false)
      .eq("is_default", true)
      .eq("currency", currency)
      .limit(1);

    fallbackDefaultQuery = householdId
      ? fallbackDefaultQuery.eq("household_id", householdId)
      : fallbackDefaultQuery.eq("user_id", userId).is("household_id", null);

    const { data: fallbackDefault, error: fallbackDefaultError } =
      await fallbackDefaultQuery.maybeSingle();

    // Unread or absent default: promote the new wallet. The unique default
    // index refuses the promotion (23505) when another default exists.
    if (!fallbackDefault) {
      const { error: promoteError } = await supabase
        .from("accounts")
        .update({ is_default: true })
        .eq("id", data.id);
      if (!promoteError) {
        data.is_default = true;
      } else if (promoteError.code !== "23505") {
        await reportEdgeFunctionError({
          functionName: "save-wallet",
          error: promoteError,
          severity: "critical",
          code: "WALLET_DEFAULT_PROMOTION_FAILED",
          phase: "promote_default_wallet",
          persistence: "partial",
          userId,
          context: {
            wallet_id: data.id,
            currency,
            default_read_failed: Boolean(fallbackDefaultError),
          },
        });
      }
    }

    if (linkedBankAccountId != null) {
      const rebindResult = await rebindBankAccountExpensesToWallet({
        supabase,
        userId,
        bankAccountId: linkedBankAccountId,
        walletId: data.id,
        householdId: data.household_id ?? null,
        provider: linkedBankProvider ?? "plaid",
        walletCurrency: String(data.currency ?? currency),
      });
      if (rebindResult.updated > 0) {
        console.log(
          "[save-account] rebound bank expenses to linked wallet",
          JSON.stringify({
            provider: linkedBankProvider ?? "plaid",
            bankAccountId: linkedBankAccountId,
            walletId: data.id,
            updated: rebindResult.updated,
          }),
        );
      }
    }

    return jsonResponse({ success: true, data });
  } catch (error) {
    console.error("[save-account]", error);
    await reportSaveWalletServerError(error, {
      stage: "unexpected_create_wallet_failure",
      household_id: requestBodyForAlert.householdId ?? null,
      linked_bank_account_id: requestBodyForAlert.linkedBankAccountId ?? null,
      currency: requestBodyForAlert.currency ?? null,
    });
    return jsonResponse(
      {
        success: false,
        error: "Failed to create account",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
}));
