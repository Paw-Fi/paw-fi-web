import { reportEdgeFunctionError } from "./edge-error-alert.ts";
import { withRetry } from "./stripe-retry.ts";

/**
 * Ends the Stripe subscription a verified store purchase has replaced, so it
 * can never charge the user again. A paused trial counts too: it resumes once
 * a card is added.
 *
 * Call it after the purchase is saved. Stripe announces the cancellation, and
 * while the account still named that subscription the announcement would take
 * Plus away again.
 *
 * Never throws, because the purchase stands either way. A failed cancellation
 * is tried again, then reported with the subscription's ID. If that
 * subscription ever comes back to life while the purchase is active,
 * stripe-webhook cancels and refunds it.
 */
export async function cancelReplacedStripeSubscription(params: {
  stripe: {
    subscriptions: {
      cancel(id: string, options: { prorate: boolean }): Promise<unknown>;
    };
  } | null;
  /** The account's subscription row from before the purchase was saved. */
  previous:
    | { provider?: string | null; stripe_subscription_id?: string | null }
    | null
    | undefined;
  functionName: string;
  userId: string;
}): Promise<void> {
  const { stripe, previous, functionName, userId } = params;
  const subscriptionId = previous?.stripe_subscription_id;
  if ((previous?.provider ?? "stripe") !== "stripe") return;
  if (!subscriptionId?.startsWith("sub_")) return;

  try {
    if (!stripe) throw new Error("Stripe is not configured");
    await withRetry(
      () => stripe.subscriptions.cancel(subscriptionId, { prorate: false }),
      { maxRetries: 2, initialDelayMs: 500 },
    );
  } catch (error) {
    // Stripe no longer has it: it ended before, or an earlier attempt worked.
    if ((error as { code?: string } | null)?.code === "resource_missing") {
      return;
    }
    await reportEdgeFunctionError({
      functionName,
      error,
      code: "REPLACED_STRIPE_SUBSCRIPTION_NOT_CANCELED",
      phase: "cancel_replaced_stripe_subscription",
      recovery: "failed",
      userId,
      context: { stripeSubscriptionId: subscriptionId },
    });
  }
}
