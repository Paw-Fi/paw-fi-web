import { type SupabaseClient as SupabaseJsClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

export type SupabaseClient = SupabaseJsClient;

interface ExpenseWalletBindingRow {
  id: string;
  account_id?: string | null;
  household_id?: string | null;
  split_group_id?: string | null;
  user_overrides?: Record<string, unknown> | null;
}

export interface RebindBankAccountExpensesParams {
  supabase: SupabaseClient;
  userId: string;
  bankAccountId: string;
  walletId: string;
  householdId?: string | null;
  provider: string;
  walletCurrency: string;
}

export interface RebindBankAccountExpensesResult {
  updated: number;
}

function hasUserAccountOverride(
  userOverrides?: Record<string, unknown> | null,
): boolean {
  if (!userOverrides || typeof userOverrides !== "object") {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(userOverrides, "account_id");
}

export async function rebindBankAccountExpensesToWallet(
  params: RebindBankAccountExpensesParams,
): Promise<RebindBankAccountExpensesResult> {
  const targetHouseholdId = params.householdId ?? null;
  const { data: rpcUpdated, error: rpcError } = await params.supabase.rpc(
    "rebind_bank_account_expenses_to_wallet",
    {
      p_user_id: params.userId,
      p_provider: params.provider,
      p_bank_account_id: params.bankAccountId,
      p_wallet_id: params.walletId,
      p_household_id: targetHouseholdId,
    },
  );

  if (rpcError) throw rpcError;

  const templateUpdated = await rebindBankRecurringTemplatesToWallet(params);
  return { updated: Number(rpcUpdated || 0) + templateUpdated };
}

async function rebindBankRecurringTemplatesToWallet(
  params: RebindBankAccountExpensesParams,
): Promise<number> {
  const targetHouseholdId = params.householdId ?? null;
  let query = params.supabase
    .from("expenses")
    .select("id, account_id, household_id, user_overrides")
    .eq("user_id", params.userId)
    .is("provider", null)
    .is("bank_account_id", null)
    .eq("currency", params.walletCurrency)
    .like(
      "idempotency_key",
      `bank-recurring:v1:${params.provider}:${params.bankAccountId}:%`,
    )
    .is("deleted_at", null);

  query = targetHouseholdId == null
    ? query.is("household_id", null)
    : query.eq("household_id", targetHouseholdId);

  const { data, error } = await query;
  if (error) throw error;

  const idsToRebind = ((data || []) as ExpenseWalletBindingRow[])
    .filter((row) => !hasUserAccountOverride(row.user_overrides))
    .filter((row) => row.account_id !== params.walletId)
    .map((row) => row.id);

  if (!idsToRebind.length) return 0;

  const { error: updateError } = await params.supabase
    .from("expenses")
    .update({
      account_id: params.walletId,
      updated_at: new Date().toISOString(),
    })
    .in("id", idsToRebind);

  if (updateError) throw updateError;
  return idsToRebind.length;
}
