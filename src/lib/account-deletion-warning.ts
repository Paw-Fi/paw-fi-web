/**
 * What the delete-account confirmation has to say about the account's
 * subscription. The same rule as Mobile and Desktop.
 *
 * - `endsWithoutRefund`: billed by Moneko; the server ends it with the
 *   account, at once and without a refund.
 * - `cancelInStore`: billed by a store, which keeps charging after the
 *   deletion until the user cancels there. Also when the subscription is not
 *   known.
 * - `none`: nothing is billed: free, Lifetime, a trial without payment
 *   details, an ended subscription, or Plus shared by a Space owner.
 */
export type AccountDeletionSubscriptionNotice =
  | "none"
  | "endsWithoutRefund"
  | "cancelInStore";

/** The fields of the `get-subscription` answer the rule reads. */
type SubscriptionRow = {
  provider?: string | null;
  plan?: string | null;
  status?: string | null;
  stripe_subscription_id?: string | null;
  bound_to_user_id?: string | null;
  app_store_in_app_ownership_type?: string | null;
};

/**
 * `known` is what `get-subscription` answered; undefined while that is not
 * known (still loading, or it failed).
 */
export function accountDeletionSubscriptionNotice(
  known: { subscription: SubscriptionRow | null } | undefined,
): AccountDeletionSubscriptionNotice {
  // Not known is not free: nobody would cancel a store subscription.
  if (!known) return "cancelInStore";
  const subscription = known.subscription;
  if (!subscription) return "none";

  const plan = subscription.plan?.trim().toLowerCase() ?? "";
  const status = subscription.status?.trim().toLowerCase() ?? "";
  // Plus shared by a Space owner copies the owner's provider and plan; the
  // owner pays for it.
  if (
    subscription.bound_to_user_id?.trim() ||
    !plan ||
    plan === "free" ||
    plan === "lifetime"
  ) {
    return "none";
  }
  const provider = subscription.provider?.trim().toLowerCase();
  if (
    provider === "app_store" ||
    provider === "play_store" ||
    subscription.app_store_in_app_ownership_type
  ) {
    return status === "canceled" ? "none" : "cancelInStore";
  }
  // A trial without payment details has no Stripe subscription.
  return subscription.stripe_subscription_id?.trim() &&
    ["active", "trialing", "past_due"].includes(status)
    ? "endsWithoutRefund"
    : "none";
}
