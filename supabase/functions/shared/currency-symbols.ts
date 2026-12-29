import { currencyMinorUnits } from "./currency-precision.ts";

/**
 * Currency code to symbol mapping
 * Maps ISO 4217 currency codes to their common symbols
 */
export const CURRENCY_SYMBOLS: Record<string, string> = {
  AED: "د.إ",
  AMD: "֏",
  ARS: "ARS$",
  AUD: "A$",
  BBD: "Bds$",
  BDT: "৳",
  BIF: "Fr",
  BND: "B$",
  BSD: "B$",
  BZD: "BZ$",
  BRL: "R$",
  CAD: "C$",
  CHF: "CHF",
  CLP: "CLP$",
  CNY: "¥",
  COP: "COP$",
  CZK: "Kč",
  DKK: "kr",
  CDF: "Fr",
  DJF: "Fr",
  DOP: "RD$",
  DZD: "د.ج",
  EGP: "E£",
  ETB: "Br",
  EUR: "€",
  FJD: "FJ$",
  FKP: "£",
  GBP: "£",
  GIP: "£",
  GHS: "₵",
  GNF: "Fr",
  GTQ: "Q",
  GYD: "G$",
  HKD: "HK$",
  HNL: "L",
  HUF: "Ft",
  JMD: "J$",
  IDR: "Rp",
  ILS: "₪",
  INR: "₹",
  IQD: "د.ع",
  ISK: "kr",
  JOD: "د.أ",
  JPY: "¥",
  KES: "KSh",
  KPW: "₩",
  KRW: "₩",
  KYD: "CI$",
  LBP: "ل.ل",
  LRD: "L$",
  LKR: "Rs",
  MAD: "د.م.",
  BOB: "Bs.",
  KZT: "₸",
  MVR: "Rf",
  OMR: "ر.ع.",
  UYU: "UYU$",
  MDL: "L",
  MOP: "MOP$",
  MMK: "Ks",
  MUR: "Rs",
  MXN: "MX$",
  MYR: "RM",
  MWK: "MK",
  NAD: "N$",
  NGN: "₦",
  NOK: "kr",
  NPR: "रू",
  NZD: "NZ$",
  PHP: "₱",
  PEN: "S/",
  PLN: "zł",
  PKR: "₨",
  PYG: "₲",
  RSD: "Дин.",
  RON: "RON",
  RUB: "₽",
  RWF: "Fr",
  SAR: "ر.س",
  SCR: "₨",
  SDG: "SDG",
  SEK: "kr",
  SGD: "S$",
  SHP: "£",
  SRD: "SRD",
  SSP: "SSP",
  SYP: "£S",
  THB: "฿",
  TTD: "TT$",
  TWD: "NT$",
  TRY: "₺",
  UAH: "₴",
  USD: "$",
  VND: "₫",
  ZAR: "R",
  ZMW: "ZK",
  XOF: "CFA",
  CRC: "₡",
  XAF: "FCFA",
  XCD: "EC$",
  XPF: "₣",
};

/**
 * Get currency symbol for a currency code
 * Falls back to $ if currency not found
 */
export function getCurrencySymbol(code?: string | null): string {
  if (!code) return "$";
  const upper = code.toUpperCase().trim();
  return CURRENCY_SYMBOLS[upper] || "$";
}

/**
 * An amount without its symbol, in the currency's own decimals: yen has none
 * ("1500"). A stored fraction of a yen, such as half of a split, stays
 * visible, as in the apps.
 */
export function formatMoneyNumber(
  cents: number,
  currencyCode?: string | null,
): string {
  const isWhole = cents % 100 === 0 &&
    currencyMinorUnits(currencyCode ?? "") === 0;
  return (cents / 100).toFixed(isWhole ? 0 : 2);
}

/**
 * Format amount with currency symbol
 * @param cents - Amount in cents
 * @param currencyCode - ISO currency code (e.g., 'USD', 'MYR')
 * @returns Formatted string like "RM75.00", "$100.00" or "¥1500"
 */
export function formatMoney(
  cents: number,
  currencyCode?: string | null,
): string {
  const symbol = getCurrencySymbol(currencyCode);
  return `${symbol}${formatMoneyNumber(cents, currencyCode)}`;
}

/**
 * An amount as the apps show it in a list: their symbol, written the way the
 * reader's language does ("$12.99", "12,99 €"), and a whole one without
 * decimals. A currency nobody knows, as in old rows, follows as it is stored.
 */
export function formatLocalizedMoney(
  cents: number,
  currencyCode: string | null | undefined,
  locale: string,
): string {
  const code = currencyCode?.trim().toUpperCase() ?? "";
  if (!Intl.supportedValuesOf("currency").includes(code)) {
    return `${(cents / 100).toLocaleString(locale)} ${code}`.trim();
  }
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: code,
    trailingZeroDisplay: "stripIfInteger",
    // A stored fraction of a yen, such as half of a split, stays visible.
    ...(currencyMinorUnits(code) === 0 && { minimumFractionDigits: 2 }),
  })
    .formatToParts(cents / 100)
    .map(({ type, value }) =>
      type === "currency" ? CURRENCY_SYMBOLS[code] ?? value : value
    )
    .join("");
}
