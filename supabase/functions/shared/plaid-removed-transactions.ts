// The bank accounts that hold the transactions a sync page removes.
//
// The removed ids are part of the request's address. The database API refuses
// a request whose address and headers are longer than 16 KB together (a 520),
// which about 380 Plaid ids reach, and one sync page can name 500: the list
// is read in parts.
const REMOVED_ID_LIST_PART = 100;

export async function readRemovedBankAccountIds(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  userId: string;
  provider: string;
  bankAccountIds: string[];
  removedIds: string[];
}): Promise<string[]> {
  const found = new Set<string>();
  for (
    let start = 0;
    start < params.removedIds.length;
    start += REMOVED_ID_LIST_PART
  ) {
    const { data, error } = await params.supabase
      .from("expenses")
      .select("bank_account_id")
      .eq("user_id", params.userId)
      .eq("provider", params.provider)
      .in("bank_account_id", params.bankAccountIds)
      .in(
        "provider_transaction_id",
        params.removedIds.slice(start, start + REMOVED_ID_LIST_PART),
      );
    if (error) throw error;
    for (const row of (data ?? []) as Array<{ bank_account_id?: string | null }>) {
      if (row.bank_account_id) found.add(row.bank_account_id);
    }
  }
  return [...found];
}
