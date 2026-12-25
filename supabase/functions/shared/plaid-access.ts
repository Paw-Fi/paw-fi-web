import { getPlaidConfig } from "./plaid-client.ts";
import {
  derivePlaidLinkProducts,
  isPlaidSubscriptionPastGrace,
} from "./plaid-lifecycle.ts";
import { hasPlusEntitlement } from "./plus-entitlement.ts";
import {
  isSystemGrantedTrial,
  type SystemGrantedTrialSubscription,
} from "./system-granted-trial.ts";

export interface PlaidUserAccessState {
  plan: string | null;
  subscriptionStatus: string | null;
  currentPeriodEnd: string | null;
  trialEnd: string | null;
  isTrialingUser: boolean;
  isConvertedPaidUser: boolean;
  /** No Plus right now, but the payment for it may still arrive. */
  isPaymentLate: boolean;
  isRecurringTransactionsEnabled: boolean;
}

/**
 * Did the paid period end less than seven days ago while its renewal may still
 * come? Stripe or the store can still be collecting it (the App Store's billing
 * retry is stored as "canceled" with the old period end), or its notice is on
 * the way. A refund leaves a period end in the future, "paused" is a trial that
 * ended without a card, and nobody pays for Moneko's own trial.
 */
function isPlusPaymentLate(
  subscription:
    | (SystemGrantedTrialSubscription & { current_period_end?: string | null })
    | null,
): boolean {
  const status = subscription?.status ?? "";
  const currentPeriodEnd = subscription?.current_period_end ?? "";
  return (
    ["trialing", "active", "past_due", "canceled"].includes(status) &&
    Date.parse(currentPeriodEnd) <= Date.now() &&
    !isPlaidSubscriptionPastGrace({
      subscriptionStatus: status,
      currentPeriodEnd,
    }) &&
    !isSystemGrantedTrial(subscription)
  );
}

export async function loadPlaidUserAccessState(
  supabase: {
    from: (table: string) => any;
  },
  userId: string,
): Promise<PlaidUserAccessState> {
  const { data, error } = await supabase
    .from("subscriptions")
    .select(
      "provider, plan, status, current_period_end, trial_end, stripe_subscription_id, stripe_customer_id, store_product_id, bound_to_user_id, bound_to_household_id",
    )
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw error;
  }

  const plan = data?.plan ?? null;
  const subscriptionStatus = data?.status ?? null;
  const currentPeriodEnd = data?.current_period_end ?? null;
  const trialEnd = data?.trial_end ?? null;
  const hasPlus = hasPlusEntitlement(data);
  const isTrialingUser = hasPlus && subscriptionStatus === "trialing";
  const isConvertedPaidUser = hasPlus && !isTrialingUser;

  const products = derivePlaidLinkProducts(getPlaidConfig().products, {
    isConvertedPaidUser,
    enableRecurringTransactionsProduct:
      Deno.env.get("PLAID_ENABLE_RECURRING_FOR_PAID")?.toLowerCase() === "true",
  });

  return {
    plan,
    subscriptionStatus,
    currentPeriodEnd,
    trialEnd,
    isTrialingUser,
    isConvertedPaidUser,
    isPaymentLate: !hasPlus && isPlusPaymentLate(data),
    isRecurringTransactionsEnabled: products.includes("recurring_transactions"),
  };
}

export function canUsePlaidBankSync(
  accessState: Pick<
    PlaidUserAccessState,
    "isTrialingUser" | "isConvertedPaidUser"
  >,
): boolean {
  return accessState.isTrialingUser || accessState.isConvertedPaidUser;
}
