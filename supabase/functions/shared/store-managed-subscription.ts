import { corsHeaders } from "./cors.ts";

/** Statuses in which a store purchase is still running, as checkout reads them. */
const RUNNING_STATUSES = ["active", "trialing", "past_due", "paused"];

/**
 * A recurring purchase made in the App Store or Play Store. Stripe has no
 * subscription for it, so it can only be cancelled or changed in the store.
 * A store Lifetime is not recurring and keeps its own answers.
 */
export function isStoreManagedSubscription(
  subscription:
    | { provider?: string | null; plan?: string | null; status?: string | null }
    | null
    | undefined,
): boolean {
  return Boolean(
    subscription?.provider &&
      subscription.provider !== "stripe" &&
      subscription.plan !== "lifetime" &&
      RUNNING_STATUSES.includes(String(subscription.status ?? "")),
  );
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
