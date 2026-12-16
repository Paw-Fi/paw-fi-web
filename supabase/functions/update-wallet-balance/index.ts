import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { getAccountOrNull, sanitizeUuid } from "../shared/accounts.ts";
import { walletLedgerToday } from "../shared/wallet-ledger-today.ts";

interface RequestBody {
  accountId: string;
  targetBalanceCents: number;
  note?: string;
  userId?: string;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(withCors(async (req: Request) => {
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
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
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

    const targetBalanceCents = Math.round(Number(body.targetBalanceCents));
    if (!Number.isFinite(targetBalanceCents)) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid targetBalanceCents",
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
      global: { headers: { "X-Client-Info": "moneko-update-account-balance" } },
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

    const account = await getAccountOrNull(supabase, accountId);
    if (!account || account.is_archived) {
      return jsonResponse(
        { success: false, error: "Account not found", code: "NOT_FOUND" },
        404,
      );
    }
    if (account.linked_bank_account_id) {
      return jsonResponse(
        {
          success: false,
          error: "Linked bank balances are managed by the bank sync",
          code: "BANK_LINKED_BALANCE_MANAGED",
        },
        409,
      );
    }

    if (account.household_id == null) {
      if (account.user_id !== userId) {
        return jsonResponse(
          { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
          403,
        );
      }
    } else {
      const { data: membership } = await supabase
        .from("household_members")
        .select("id")
        .eq("household_id", account.household_id)
        .eq("user_id", userId)
        .maybeSingle();
      if (!membership) {
        return jsonResponse(
          { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
          403,
        );
      }
    }

    // The balance the caller sees in list-wallets, from the same aggregate:
    // every ledger row (not a 1,000-row page) and, in a Shared Space, the
    // caller's own rows plus other members' rows that are not private, up to
    // the caller's own today (the day their apps show the balance for).
    const { data: ledgerRows, error: ledgerError } = await supabase.rpc(
      "get_wallet_ledger_totals_v1",
      {
        p_user_id: userId,
        p_household_id: account.household_id ?? null,
        p_account_ids: [accountId],
        p_selected_currency: null,
        p_today: await walletLedgerToday(supabase, userId),
      },
    );
    if (ledgerError) throw ledgerError;
    const ledger = (Array.isArray(ledgerRows) ? ledgerRows : []).find(
      (row: Record<string, unknown>) => row.account_id === accountId,
    );
    if (!ledger) throw new Error("Wallet ledger totals missing");

    const currentBalanceCents =
      Number(account.opening_balance_cents || 0) +
      Number(ledger.income_in_cents || 0) -
      Number(ledger.expense_out_cents || 0) +
      Number(ledger.transfer_in_cents || 0) -
      Number(ledger.transfer_out_cents || 0);
    const delta = targetBalanceCents - currentBalanceCents;
    const newOpeningBalanceCents =
      Number(account.opening_balance_cents || 0) + delta;

    const { data, error } = await supabase
      .from("accounts")
      .update({
        opening_balance_cents: newOpeningBalanceCents,
        updated_at: new Date().toISOString(),
      })
      .eq("id", accountId)
      .select()
      .single();

    if (error || !data) {
      return jsonResponse(
        {
          success: false,
          error: "Failed to update account balance",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    return jsonResponse({
      success: true,
      data,
      meta: {
        previous_balance_cents: currentBalanceCents,
        target_balance_cents: targetBalanceCents,
        opening_balance_delta_cents: delta,
        note: body.note?.trim() || null,
      },
    });
  } catch (error) {
    console.error("[update-account-balance]", error);
    return jsonResponse(
      {
        success: false,
        error: "Failed to update account balance",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
}));
