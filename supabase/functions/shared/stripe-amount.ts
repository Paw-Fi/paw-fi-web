/**
 * Stripe sends every amount in the smallest unit of its currency: 1099 is
 * 10.99 USD, but 890 is 890 JPY, because the yen has no smaller unit.
 * The website reads amounts by the same rule (src/lib/stripe-amount.ts).
 */

// docs.stripe.com/currencies, "Zero-decimal currencies". ISK and UGX are sent
// with two decimals (same page, "Special cases").
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

/** Digits after the decimal point in a Stripe amount of this currency. */
export function stripeCurrencyDigits(currencyCode: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currencyCode.trim().toUpperCase()) ? 0 : 2;
}

/** A Stripe amount as a number of the currency's main unit. */
export function stripeAmountToNumber(
  amount: number,
  currencyCode: string,
): number {
  return amount / 10 ** stripeCurrencyDigits(currencyCode);
}

/** The same amount written with the currency's own decimals: "10.99", "890". */
export function stripeAmountToFixed(
  amount: number,
  currencyCode: string,
): string {
  const digits = stripeCurrencyDigits(currencyCode);
  return (amount / 10 ** digits).toFixed(digits);
}
