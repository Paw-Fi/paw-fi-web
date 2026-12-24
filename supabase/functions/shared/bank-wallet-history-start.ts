/**
 * Date of the first imported entry per bank-linked wallet (YYYY-MM-DD). Before
 * it, the wallet's past balance is unknown. Wallets without one are left out.
 */
export async function bankWalletHistoryStarts(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  accountIds: string[],
): Promise<Map<string, string>> {
  if (accountIds.length === 0) return new Map();
  const { data, error } = await supabase.rpc(
    "get_bank_wallet_history_starts_v1",
    { p_account_ids: accountIds },
  );
  if (error) throw error;
  return new Map(
    ((data ?? []) as Array<{ account_id: string; first_date: string | null }>)
      .flatMap((row) =>
        row.first_date ? [[row.account_id, row.first_date] as const] : []
      ),
  );
}
