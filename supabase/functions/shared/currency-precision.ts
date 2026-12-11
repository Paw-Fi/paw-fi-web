/**
 * Monetary precision shared by every analysis entry point.
 *
 * The ledger stores hundredths for every currency (`amount_cents`), so two
 * decimals is the most any transaction can carry today. A currency can use
 * fewer (JPY, KRW, VND: none) or more (OMR, JOD: three). An amount with
 * decimals its currency does not have is almost always a misread separator,
 * and a third decimal cannot be stored; neither may be silently rounded.
 */
export const LEDGER_MINOR_UNITS = 2;

const minorUnits = new Map<string, number>();

/** ISO 4217 minor units from the runtime's CLDR data; 2 when unknown. */
export function currencyMinorUnits(currency: string): number {
  const code = currency.trim().toUpperCase();
  let digits = minorUnits.get(code);
  if (digits === undefined) {
    try {
      digits =
        new Intl.NumberFormat("en", {
          style: "currency",
          currency: code,
        }).resolvedOptions().maximumFractionDigits ?? LEDGER_MINOR_UNITS;
    } catch {
      digits = LEDGER_MINOR_UNITS;
    }
    minorUnits.set(code, digits);
  }
  return digits;
}

function exceedsDecimals(amount: number, digits: number): boolean {
  const scaled = amount * 10 ** digits;
  return Math.abs(scaled - Math.round(scaled)) > 0.000001;
}

export type AmountPrecisionIssue =
  /** More decimals than the currency itself has (for example JPY 12.5). */
  | "not_in_currency"
  /** Valid in the currency but finer than the ledger can record (OMR 1.234). */
  | "not_recordable";

/** Null when the amount can be recorded exactly in its currency. */
export function amountPrecisionIssue(
  amount: number,
  currency: string,
): AmountPrecisionIssue | null {
  const digits = currencyMinorUnits(currency);
  if (exceedsDecimals(amount, digits)) return "not_in_currency";
  if (exceedsDecimals(amount, LEDGER_MINOR_UNITS)) return "not_recordable";
  return null;
}
