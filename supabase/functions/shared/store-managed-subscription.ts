import { corsHeaders } from "./cors.ts";

type SubscriptionRow =
  | { provider?: string | null; plan?: string | null; status?: string | null }
  | null
  | undefined;

/** Statuses in which a purchase is still running. */
const RUNNING_STATUSES = ["active", "trialing", "past_due", "paused"];

/**
 * A purchase made in the App Store or Play Store that is still running. It is
 * billed by the store, so a Stripe checkout next to it would bill twice.
 *
 * A row on the free plan holds no purchase, whichever store its last one came
 * from: that purchase has ended or moved to another account. The Stripe
 * webhook and verify-payment read such a row the same way.
 */
export function hasRunningStorePurchase(
  subscription: SubscriptionRow,
): boolean {
  return Boolean(
    subscription?.provider &&
      subscription.provider !== "stripe" &&
      subscription.plan !== "free" &&
      RUNNING_STATUSES.includes(String(subscription.status ?? "")),
  );
}

/**
 * A recurring purchase made in a store. Stripe has no subscription for it, so
 * it can only be cancelled or changed in the store. A store Lifetime is not
 * recurring and keeps its own answers.
 */
export function isStoreManagedSubscription(
  subscription: SubscriptionRow,
): boolean {
  return hasRunningStorePurchase(subscription) &&
    subscription?.plan !== "lifetime";
}

/** The answer checkout gives for a store purchase, with the same code. */
export function storeManagedSubscriptionResponse(): Response {
  return new Response(
    JSON.stringify({
      error:
        "Your subscription is managed through an in-app purchase. Please manage billing in the App Store / Play Store.",
      code: "SUBSCRIPTION_MANAGED_IN_APP",
    }),
    {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}
