import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { getAccountOrNull, sanitizeUuid } from "../shared/accounts.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import {
  countActiveWallets,
  FREE_WALLET_LIMIT,
  walletLimitReachedBody,
} from "../shared/free-wallet-limit.ts";
import {
  hasPlusEntitlement,
  loadLatestSubscriptionForUser,
} from "../shared/plus-entitlement.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  accountId: string;
  userId?: string;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(withEdgeErrorReporting("restore-wallet", withCors(async (req: Request) => {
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

  let userId: string | null | undefined = null;
  try {
    const body = (await req.json()) as RequestBody;
    const accountId = sanitizeUuid(body.accountId ?? null);
    if (!accountId) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid accountId",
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
      global: { headers: { "X-Client-Info": "moneko-restore-account" } },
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

    userId = auth.isInternalService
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

    const account = await getAccountOrNull(supabase, accountId);
    if (!account) {
      return jsonResponse(
        { success: false, error: "Account not found", code: "NOT_FOUND" },
        404,
      );
    }
    const householdId = account.household_id as string | null;
    if (!householdId && account.user_id !== userId) {
      return jsonResponse(
        { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
        403,
      );
    }
    if (householdId) {
      const { data: membership, error: membershipError } = await supabase
        .from("household_members")
        .select("id")
        .eq("household_id", householdId)
        .eq("user_id", userId)
        .maybeSingle();
      // A failed read is not a refusal: 403 would drop a queued change.
      if (membershipError) throw membershipError;
      if (!membership) {
        return jsonResponse(
          { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
          403,
        );
      }
    }
    // A replay is idempotent, but only for a caller who may manage the wallet.
    if (!account.is_archived) {
      return jsonResponse({
        success: true,
        data: { id: accountId, restored: true, alreadyActive: true },
      });
    }

    // Restoring makes the wallet active again, so the free plan's wallet
    // limit applies exactly as it does to save-wallet.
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
        if (countError) throw countError;
        if ((count ?? 0) >= FREE_WALLET_LIMIT) {
          reportEdgeFunctionErrorInBackground({
            functionName: "restore-wallet",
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
      console.error("[restore-account] wallet limit check failed", error);
      await reportEdgeFunctionError({
        functionName: "restore-wallet",
        error,
        code: "WALLET_LIMIT_CHECK_FAILED",
        phase: "wallet_limit",
        retryable: true,
        persistence: "not_persisted",
        userId,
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

    const { error: restoreError } = await supabase
      .from("accounts")
      .update({
        is_archived: false,
        updated_at: new Date().toISOString(),
      })
      .eq("id", accountId);

    if (restoreError) {
      await reportEdgeFunctionError({
        functionName: "restore-wallet",
        error: restoreError,
        code: "WALLET_RESTORE_FAILED",
        phase: "restore_wallet",
        retryable: true,
        persistence: "not_persisted",
        userId,
        context: { wallet_id: accountId, dbCode: restoreError.code ?? null },
      });
      return jsonResponse(
        {
          success: false,
          error: "Failed to restore account",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    return jsonResponse({
      success: true,
      data: { id: accountId, restored: true },
    });
  } catch (error) {
    console.error("[restore-account]", error);
    await reportEdgeFunctionError({
      functionName: "restore-wallet",
      error,
      code: "WALLET_RESTORE_UNHANDLED",
      phase: "unhandled",
      persistence: "not_persisted",
      userId,
    });
    return jsonResponse(
      {
        success: false,
        error: "Failed to restore account",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
})));
