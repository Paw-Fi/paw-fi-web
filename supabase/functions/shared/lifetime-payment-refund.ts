/**
 * Whether the payment of a Lifetime purchase was given back.
 *
 * The rule is the one stripe-webhook applies when it removes Lifetime
 * (handleChargeRefunded): only a full refund counts, a partial refund keeps
 * Lifetime. Code that grants Lifetime asks this first, so a refunded payment
 * cannot grant it again.
 */

export interface StripeChargeRefundState {
  paid?: boolean | null;
  amount?: number | null;
  amount_refunded?: number | null;
  refunded?: boolean | null;
}

export interface StripeChargeLister {
  charges: {
    list(params: { payment_intent: string; limit: number }): PromiseLike<{
      data: StripeChargeRefundState[];
    }>;
  };
}

export function isChargeFullyRefunded(
  charge: StripeChargeRefundState,
): boolean {
  return (
    charge.refunded === true ||
    (typeof charge.amount_refunded === "number" &&
      typeof charge.amount === "number" &&
      charge.amount_refunded >= charge.amount)
  );
}

/**
 * Reads the charges of the payment from Stripe. A lookup that fails throws:
 * the caller must answer "try again", never "not paid".
 */
export async function isLifetimePaymentRefunded(
  stripe: StripeChargeLister,
  paymentIntentId: string,
): Promise<boolean> {
  const charges = await stripe.charges.list({
    payment_intent: paymentIntentId,
    limit: 100,
  });
  // Declined attempts are listed too; only the charge that took the money
  // can be refunded.
  const paidCharges = charges.data.filter((charge) => charge.paid === true);
  return paidCharges.length > 0 && paidCharges.every(isChargeFullyRefunded);
}
