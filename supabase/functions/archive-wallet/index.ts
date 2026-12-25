import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { getAccountOrNull, sanitizeUuid } from "../shared/accounts.ts";
import {
  canManageSpaceWallet,
  SPACE_ROLE_REQUIRED_CODE,
  SPACE_WALLET_ARCHIVE_FORBIDDEN_MESSAGE,
} from "../shared/space-expense-permissions.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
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

Deno.serve(withEdgeErrorReporting("archive-wallet", withCors(async (req: Request) => {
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
      global: { headers: { "X-Client-Info": "moneko-archive-account" } },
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
        .select("id, role")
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
      // Only the wallet's creator, the Space owner or a Space admin archives
      // a Shared-Space wallet (the accounts trigger applies the same rule).
      if (
        !canManageSpaceWallet({
          actorUserId: userId,
          walletUserId: account.user_id,
          actorRole: membership.role,
        })
      ) {
        return jsonResponse(
          {
            success: false,
            error: SPACE_WALLET_ARCHIVE_FORBIDDEN_MESSAGE,
            code: SPACE_ROLE_REQUIRED_CODE,
          },
          403,
        );
      }
    }
    // A default wallet archives like any other (wallets are optional): it
    // stops being the default and no other wallet is promoted.
    const { error: archiveError } = await supabase
      .from("accounts")
      .update({
        is_archived: true,
        is_default: false,
        updated_at: new Date().toISOString(),
      })
      .eq("id", accountId);
    if (archiveError) {
      await reportEdgeFunctionError({
        functionName: "archive-wallet",
        error: archiveError,
        code: "WALLET_ARCHIVE_FAILED",
        phase: "archive_wallet",
        retryable: true,
        persistence: "not_persisted",
        userId,
        context: { wallet_id: accountId, dbCode: archiveError.code ?? null },
      });
      return jsonResponse(
        {
          success: false,
          error: "Failed to archive account",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    return jsonResponse({
      success: true,
      data: { id: accountId, archived: true },
    });
  } catch (error) {
    console.error("[archive-account]", error);
    await reportEdgeFunctionError({
      functionName: "archive-wallet",
      error,
      code: "WALLET_ARCHIVE_UNHANDLED",
      phase: "unhandled",
      persistence: "not_persisted",
      userId,
    });
    return jsonResponse(
      {
        success: false,
        error: "Failed to archive account",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
})));
