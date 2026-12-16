import { jsonSubscriptionRequired } from "./plus-entitlement.ts";

// The free plan allows two active (non-archived) wallets per personal scope or
// Space. Every path that makes a wallet active checks it: save-wallet and
// restore-wallet.
export const FREE_WALLET_LIMIT = 2;

/** Counts the active wallets of the caller's personal scope or of the Space. */
export function countActiveWallets(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  householdId: string | null,
) {
  const query = supabase
    .from("accounts")
    .select("id", { count: "exact", head: true })
    .eq("is_archived", false);
  return householdId
    ? query.eq("household_id", householdId)
    : query.eq("user_id", userId).is("household_id", null);
}

/** The 403 body Mobile and Desktop map to the Plus wallet-creation sheet. */
export function walletLimitReachedBody() {
  const subscriptionRequired = jsonSubscriptionRequired("more than 2 wallets");
  return {
    success: false,
    error: subscriptionRequired.error,
    code: "WALLET_LIMIT_REACHED",
    pricingUrl: subscriptionRequired.pricingUrl,
  };
}
