import { CURRENCY_SYMBOLS } from "./currency-symbols.ts";
import { sourceStatesAmount } from "./source-number-provenance.ts";

/**
 * Currency signs that exactly one current ISO 4217 currency uses, keyed by
 * their upper-case form. A sign several currencies share ("$", "¥", "£",
 * "kr", "₩", "₨", "Rs", "Fr", "₱") is never listed: it alone does not say
 * which currency is meant. The OCR currency resolver searches documents for
 * these same signs.
 */
export const UNIQUE_CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  "€": "EUR",
  "₹": "INR",
  "₪": "ILS",
  "₽": "RUB",
  "₺": "TRY",
  "₴": "UAH",
  "₫": "VND",
  "₦": "NGN",
  "₵": "GHS",
  "₡": "CRC",
  "₲": "PYG",
  "฿": "THB",
  "৳": "BDT",
  "KČ": "CZK",
  "ZŁ": "PLN",
  "S/": "PEN",
  "د.إ": "AED",
  "ر.س": "SAR",
  "د.ج": "DZD",
  "د.أ": "JOD",
  "د.م.": "MAD",
  "֏": "AMD",
};

/**
 * Normalize free-form currency inputs (codes/symbols/aliases) to ISO 4217 codes.
 * Returns a 3‑letter uppercase code if recognized, otherwise null.
 */
export function normalizeCurrencyCode(input?: string | null): string | null {
  if (!input) return null;
  const raw = input.trim();
  if (!raw) return null;

  const upper = raw.toUpperCase();
  // A marker several currencies are written with names none of them.
  if (AMBIGUOUS_CURRENCY_MARKERS.has(upper)) return null;

  // Symbol/alias map (common OCR results and regional notations)
  const map: Record<string, string> = {
    // Exact symbols for currencies supported by all clients.
    "BS.": "BOB",
    "₸": "KZT",
    RF: "MVR",
    "ر.ع.": "OMR",
    "د.ع": "IQD",
    UYU$: "UYU",

    // Dollar variants. A bare "$" is an ambiguous marker.
    US$: "USD",
    U$: "USD",

    // Rand (South Africa). A bare "R" is an ambiguous marker.
    RJ: "ZAR", // observed misread

    // Ringgit (Malaysia)
    RM: "MYR",

    // Riyal (Saudi Arabia)
    "ر.س": "SAR",

    // Dirham (UAE)
    "د.إ": "AED",

    // Armenian dram
    "֏": "AMD",
    ԴՐ: "AMD",
    "ԴՐ.": "AMD",
    ԴՐԱՄ: "AMD",
    "ARMENIAN DRAM": "AMD",

    // Dinar (Algeria)
    "د.ج": "DZD",
    DA: "DZD",

    // Dirham (Morocco). "Dhs" is also written for the UAE dirham and is an
    // ambiguous marker.
    "د.م.": "MAD",
    DH: "MAD",

    // Honduran lempira
    "HONDURAN LEMPIRA": "HNL",

    // Vietnamese dong: the đồng abbreviation "đ" (upper case "Đ") and "VNĐ"
    // are written only for it. Matched as a whole value, never inside text.
    "Đ": "VND",
    "VNĐ": "VND",

    // Pound, Euro, Yen signs
    "£": "GBP",
    "€": "EUR",
    "₽": "RUB",
    "₪": "ILS",
    // Ambiguous: '¥' = JPY or CNY → treat as null, caller should fallback to preferred
    "¥": "",

    // Ruble aliases
    RUR: "RUB",
    РУБ: "RUB",
    "РУБ.": "RUB",

    // Dollar with country letters
    A$: "AUD",
    AU$: "AUD",
    C$: "CAD",
    CA$: "CAD",
    S$: "SGD",
    HK$: "HKD",
    MOP$: "MOP",
    MO$: "MOP",
    NZ$: "NZD",
    MX$: "MXN",
    R$: "BRL",

    // Macanese Pataca
    PATACA: "MOP",
    PATACAS: "MOP",

    // Jamaica Dollar
    J$: "JMD",

    // Malawi Kwacha
    MK: "MWK",

    // Moldovan Leu
    "MOLDOVAN LEU": "MDL",

    // Syrian Pound
    "£S": "SYP",

    // Zambian Kwacha
    ZK: "ZMW",

    // Kenya Shilling
    KSH: "KES",
    KSHS: "KES",

    // Mauritian Rupee
    "MAURITIAN RUPEE": "MUR",
  };

  if (Object.prototype.hasOwnProperty.call(map, upper)) {
    const code = map[upper];
    return code && code.length === 3 ? code : null;
  }
  if (Object.prototype.hasOwnProperty.call(UNIQUE_CURRENCY_SYMBOLS, upper)) {
    return UNIQUE_CURRENCY_SYMBOLS[upper];
  }

  // Already a plausible 3-letter code
  if (/^[A-Z]{3}$/.test(upper)) {
    return upper;
  }

  return null;
}

/**
 * Markers several currencies are written with, so that none of them names a
 * single currency: the same set Mobile and Desktop import use
 * (moneko-mobile/lib/features/utils/currency_codes.dart). They are the
 * display symbols several of those currencies share ("¥", "kr", "L", "Rs"),
 * the bare "$", "R" (the rand, and how "R$", "Rs" and "Rp" begin), "Dhs"
 * (the UAE and Moroccan dirhams) and "元". Keyed in upper case. Beyond
 * Mobile: "Fr" (also "₣"), written for the Swiss franc and the CFA, CFP and
 * other francs, which Mobile does not read at all.
 */
export const AMBIGUOUS_CURRENCY_MARKERS: ReadonlySet<string> = new Set([
  "$",
  "¥",
  "KR",
  "L",
  "RS",
  "R",
  "DHS",
  "元",
  "FR",
]);

// Currencies written with a marker that is not their display symbol.
const MARKER_WRITTEN_FORMS: Readonly<Record<string, readonly string[]>> = {
  "元": ["CNY", "TWD", "HKD"],
  RS: ["INR", "PKR", "LKR", "NPR", "MUR"],
  DHS: ["AED", "MAD"],
  FR: ["CHF", "XOF", "XAF"],
};

// Other ways the same marker is written: the franc sign for "Fr" and the
// lira sign for the pound sign.
const MARKER_VARIANTS: Readonly<Record<string, string>> = {
  "₣": "FR",
  "₤": "£",
};

/**
 * A marker in the one form it is compared in: compatibility-normalized
 * ("￥" is "¥", "₨" is "Rs"), upper case, without dots or spaces, and with
 * its variants folded together ("Fr.", "fr" and "₣" are all "FR").
 */
export function canonicalCurrencyMarker(value: string): string {
  const key = [...value.normalize("NFKC").toUpperCase()]
    .filter((char) => char !== "." && char.trim() !== "")
    .join("");
  return Object.hasOwn(MARKER_VARIANTS, key) ? MARKER_VARIANTS[key] : key;
}

/**
 * Whether the currency is written with the marker: its display symbol is the
 * marker, it is commonly written with it, or the marker is "$" or "£" and
 * its symbol contains one (US$, C$, MX$, R$, B$; E£, £S).
 */
export function isCurrencyWrittenWith(
  code: string | null | undefined,
  marker: string,
): boolean {
  const currency = (code ?? "").trim().toUpperCase();
  if (!Object.hasOwn(CURRENCY_SYMBOLS, currency)) return false;
  const symbol = canonicalCurrencyMarker(CURRENCY_SYMBOLS[currency]);
  const key = canonicalCurrencyMarker(marker);
  if (!key) return false;
  if (key === "$" || key === "£") return symbol.includes(key);
  return symbol === key ||
    (Object.hasOwn(MARKER_WRITTEN_FORMS, key) &&
      MARKER_WRITTEN_FORMS[key].includes(currency));
}

/**
 * The currency a marker stands for in its context: the currency the user
 * chose (the wallet's, the import's, otherwise their default currency), only
 * when that currency is written with the marker. Null otherwise: the user is
 * asked, or the item is reviewed. Never a currency of its own.
 */
export function resolveCurrencyMarker(params: {
  marker: string;
  contextCurrency: string | null | undefined;
}): string | null {
  const context = (params.contextCurrency ?? "").trim().toUpperCase();
  return isCurrencyWrittenWith(context, params.marker) ? context : null;
}

// Digit characters of every decimal numbering system the runtime knows.
function readDigits(): ReadonlySet<string> {
  const digits = new Set<string>();
  for (const system of Intl.supportedValuesOf("numberingSystem")) {
    try {
      const formatted = [
        ...new Intl.NumberFormat(`en-u-nu-${system}`, { useGrouping: false })
          .format(1234567890),
      ];
      if (formatted.length === 10) for (const char of formatted) digits.add(char);
    } catch {
      // A numbering system the runtime cannot format has no digits here.
    }
  }
  return digits;
}

// Read at the first use: most requests of the functions that load this module
// never look for an amount in a text.
let digits: ReadonlySet<string> | null = null;
function isDigit(char: string | undefined): boolean {
  return char !== undefined && (digits ??= readDigits()).has(char);
}

// Separators written inside or around amounts.
export const AMOUNT_SEPARATORS: ReadonlySet<string> = new Set([
  ".",
  ",",
  "'",
  "’",
  "٫",
  "٬",
  "-",
  "+",
]);

let wordSegmenter: Intl.Segmenter | null = null;

// Decimal and grouping separators written inside an amount.
const NUMBER_SEPARATORS: ReadonlySet<string> = new Set([
  ".",
  ",",
  "٫",
  "٬",
  "'",
  "’",
]);

// The index of a digit at most two spacing or punctuation characters away
// in one direction, on the same line and with no letter between; else -1.
function nearbyDigit(chars: string[], from: number, step: 1 | -1): number {
  for (let skipped = 0, at = from; skipped <= 2; skipped++, at += step) {
    const char = chars[at];
    if (
      char === undefined || char === "\n" || char === "\r" || isLetter(char)
    ) {
      return -1;
    }
    if (isDigit(char)) return at;
  }
  return -1;
}

// Whether the digit at an index belongs to the transaction's amount: inside
// a quote of it that the text contains and that states the amount,
// otherwise in a number that reads as the amount. An amount that cannot be
// known fails safe: any money-shaped amount may be it.
function transactionAmountLocator(
  chars: string[],
  context: TransactionAmountContext,
): (digitAt: number) => boolean {
  const value = transactionAmountValue(context.amount);
  if (value === null) {
    return (digitAt) => isMoneyShaped(numberAt(chars, digitAt));
  }
  const quote = typeof context.evidence === "string" &&
      sourceStatesAmount(context.evidence, value)
    ? comparableChars(context.evidence.trim()).chars
    : [];
  const spans: Array<[number, number]> = [];
  if (quote.some((char) => isDigit(char))) {
    for (let at = 0; at + quote.length <= chars.length; at += 1) {
      if (quote.every((char, offset) => chars[at + offset] === char)) {
        spans.push([at, at + quote.length]);
      }
    }
  }
  if (spans.length > 0) {
    return (digitAt) =>
      spans.some(([start, end]) => digitAt >= start && digitAt < end);
  }
  return (digitAt) => sourceStatesAmount(numberAt(chars, digitAt), value);
}

// The size of a transaction's amount, whatever its sign (the bot records an
// expense as negative). Null when it is missing, zero or not a number.
function transactionAmountValue(amount: unknown): number | null {
  const parsed = typeof amount === "number"
    ? amount
    : typeof amount === "string" && amount.trim() !== ""
    ? Number(amount.trim())
    : Number.NaN;
  const value = Math.abs(parsed);
  return Number.isFinite(value) && value > 0 ? value : null;
}

// Whether a number ends in a two-digit fraction, as amounts of money are
// written ("250,00", "1.234,56"), unlike counts, sizes and model numbers.
function isMoneyShaped(number: string): boolean {
  const chars = [...number];
  for (let at = chars.length - 1; at > 0; at -= 1) {
    if (NUMBER_SEPARATORS.has(chars[at])) return chars.length - 1 - at === 2;
  }
  return false;
}

// The number written around a digit: its digits and the single separators
// between them ("250,00", "1.234,56", "१२०").
function numberAt(chars: string[], digitAt: number): string {
  const within = (at: number) =>
    isDigit(chars[at]) ||
    (NUMBER_SEPARATORS.has(chars[at]) &&
      isDigit(chars[at - 1]) && isDigit(chars[at + 1]));
  let start = digitAt;
  while (start > 0 && within(start - 1)) start -= 1;
  let end = digitAt + 1;
  while (end < chars.length && within(end)) end += 1;
  return chars.slice(start, end).join("");
}

// A letter with case (Latin, Greek, Cyrillic, ...), as prefixes are written.
function isCasedLetter(char: string | undefined): boolean {
  return char !== undefined && char.toLowerCase() !== char.toUpperCase();
}

// A letter of any script; digits are not letters.
function isLetter(char: string | undefined): boolean {
  if (!char || isDigit(char)) return false;
  if (char.toLowerCase() !== char.toUpperCase()) return true;
  wordSegmenter ??= new Intl.Segmenter("und", { granularity: "word" });
  const [segment] = wordSegmenter.segment(char);
  return segment?.isWordLike === true;
}

/**
 * The ambiguous marker a value consists of, apart from numbers, spacing and
 * amount separators ("$", "$4.86", "4,86 $", "Rs. 500"). Null when the value
 * holds anything else, such as a code or a prefixed form ("US$", "USD 5").
 */
export function currencyMarkerOf(value: unknown): string | null {
  const rest = canonicalCurrencyMarker(withoutAmounts(value));
  return AMBIGUOUS_CURRENCY_MARKERS.has(rest) ? rest : null;
}

/**
 * A value without its numbers, spacing and amount separators, upper case:
 * empty when the value is only an amount ("4.86", "٤٫٨٦").
 */
export function withoutAmounts(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.normalize("NFKC").toUpperCase()]
    .filter((char) =>
      char.trim() !== "" && !isDigit(char) && !AMOUNT_SEPARATORS.has(char)
    )
    .join("");
}

/** The transaction a free text is read for: its amount and where it is. */
export interface TransactionAmountContext {
  /** The amount the transaction records. */
  amount?: unknown;
  /** The fragment of the text the model quotes for that amount. */
  evidence?: unknown;
}

/**
 * The ambiguous markers standing alone in a text: a sign ("$", "¥", "₨",
 * "₣") not right after a cased letter (so not "US$", "C$" or "JP¥", but
 * "で¥500"), and a marker written with letters with no letter on either
 * side and no "$" after it (so not "Rs" in "Rsvp", "元" in "美元" or "R" in
 * "R$").
 *
 * With `besideAmount`, for free text where letters are also units, sizes,
 * models and references, a marker written with letters counts only beside
 * the transaction's own amount: the amount the model quotes, when the text
 * has that quote, otherwise a number in the text that reads as the amount
 * in any locale format ("kr 250,00", "Rs.120", "12 Fr."). A single Latin
 * letter counts only attached to it ("R250.00", not "Platz R 12.00"). When
 * the amount is known but not in the text, no letter marker counts; when it
 * is not known, any money-shaped amount stands in for it. Signs keep their
 * rule.
 */
export function findCurrencyMarkers(
  text: unknown,
  options: { besideAmount?: TransactionAmountContext } = {},
): string[] {
  if (typeof text !== "string" || !text) return [];
  const { chars, fromSign } = comparableChars(text);
  const isTransactionAmount = options.besideAmount
    ? transactionAmountLocator(chars, options.besideAmount)
    : null;
  const found: string[] = [];
  for (const marker of AMBIGUOUS_CURRENCY_MARKERS) {
    const markerChars = [...marker];
    for (let at = 0; at + markerChars.length <= chars.length; at += 1) {
      if (!markerChars.every((char, offset) => chars[at + offset] === char)) {
        continue;
      }
      const end = at + markerChars.length;
      // "₨" and "₣" are signs although they are read as "Rs" and "Fr".
      const isSign = !markerChars.some(isLetter) ||
        markerChars.every((_, offset) => fromSign[at + offset]);
      const standsAlone = isSign
        ? !isCasedLetter(chars[at - 1])
        : !isLetter(chars[at - 1]) &&
          !isLetter(chars[end]) &&
          chars[end] !== "$";
      if (!standsAlone) continue;
      const counts = isSign || !isTransactionAmount ||
        (markerChars.length === 1 && isCasedLetter(markerChars[0])
          ? isDigit(chars[end]) && isTransactionAmount(end)
          : [nearbyDigit(chars, at - 1, -1), nearbyDigit(chars, end, 1)]
            .some((digit) => digit !== -1 && isTransactionAmount(digit)));
      if (counts) {
        found.push(marker);
        break;
      }
    }
  }
  return found;
}

// The text as markers are compared in (compatibility-normalized, upper
// case, the franc sign as "FR"), and for each character whether it comes
// from a sign rather than a letter.
function comparableChars(
  text: string,
): { chars: string[]; fromSign: boolean[] } {
  const chars: string[] = [];
  const fromSign: boolean[] = [];
  for (const original of text.normalize("NFC")) {
    const pieces = MARKER_VARIANTS[original] === "FR"
      ? ["F", "R"]
      : [...original.normalize("NFKC").toUpperCase()];
    const sign = !isLetter(original) && !isDigit(original);
    for (const piece of pieces) {
      chars.push(piece);
      fromSign.push(sign);
    }
  }
  return { chars, fromSign };
}
