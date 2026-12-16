import { canonicalCalendarDate } from "./date-normalization.ts";

// The last day the wallet ledger counts rows for: the user's own today, in
// their preferred time zone (UTC when they have none). Mobile and Desktop
// rebuild wallet balances up to that same day. The server's UTC date is a
// day ahead of or behind it for part of every day in most zones, and a
// balance set against it ("set my balance to X") is off by every row dated
// in between.
export async function walletLedgerToday(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
): Promise<string> {
  const { data, error } = await supabase.rpc("recurring_user_wall_now_v1", {
    p_actor_user_id: userId,
  });
  if (error) throw error;
  const today = canonicalCalendarDate(data);
  if (!today) throw new Error("The user's today is unavailable");
  return today;
}
