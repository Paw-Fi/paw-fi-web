import {
  canonicalCurrencyMarker,
  type TransactionAmountContext,
  findCurrencyMarkers,
  isCurrencyWrittenWith,
  normalizeCurrencyCode,
  resolveCurrencyMarker,
  UNIQUE_CURRENCY_SYMBOLS,
} from "./currency-normalize.ts";
import { CURRENCY_SYMBOLS } from "./currency-symbols.ts";
import { sourceHasNumber } from "./source-number-provenance.ts";

/**
 * Currency resolution for notification captures from app versions that send
 * no AI currency evidence. No model reads those captures, so this fixed
 * notation table is their only source of a currency. It has no other caller:
 * wherever a model extracted the transaction, the model's own structured
 * answer is validated by `extracted-currency.ts` and this file is not used.
 */
export interface OcrCurrencyResolutionInput {
  detectedCurrencySymbol?: string | null;
  detectedCurrencyCode?: string | null;
  rawOcrText?: string | null;
  userPreferredCurrency?: string | null;
  merchantCountry?: string | null;
}

export interface OcrCurrencyResolutionResult {
  // Null when the capture shows only a marker several currencies share and
  // the context currency is not written with it: no currency is assumed.
  finalCurrencyCode: string | null;
  confidence: "high" | "medium" | "low";
  reason:
    | "explicit_currency_code_found"
    | "explicit_localized_symbol_found"
    | "ambiguous_symbol_used_user_preference"
    | "ambiguous_symbol_unresolved"
    | "merchant_country_override"
    | "fallback_user_preference";
}

const DEFAULT_CURRENCY = "USD";

const SUPPORTED_CURRENCY_CODES = new Set(Object.keys(CURRENCY_SYMBOLS));

const LOCALIZED_SYMBOL_TO_CURRENCY: Record<string, string> = {
  US$: "USD",
  U$: "USD",
  USD$: "USD",
  C$: "CAD",
  CA$: "CAD",
  CAD$: "CAD",
  A$: "AUD",
  AU$: "AUD",
  AUD$: "AUD",
  N$: "NAD",
  NA$: "NAD",
  NAD$: "NAD",
  S$: "SGD",
  SG$: "SGD",
  SGD$: "SGD",
  HK$: "HKD",
  HKD$: "HKD",
  MOP$: "MOP",
  MO$: "MOP",
  NZ$: "NZD",
  NZD$: "NZD",
  MX$: "MXN",
  MEX$: "MXN",
  NT$: "TWD",
  R$: "BRL",
  BZ$: "BZD",
  BZD$: "BZD",
  BDS$: "BBD",
  BBD$: "BBD",
  CI$: "KYD",
  KY$: "KYD",
  KYD$: "KYD",
  EC$: "XCD",
  XCD$: "XCD",
  G$: "GYD",
  GY$: "GYD",
  GYD$: "GYD",
  L$: "LRD",
  LR$: "LRD",
  LRD$: "LRD",
  TT$: "TTD",
  TTD$: "TTD",
  FJ$: "FJD",
  FJD$: "FJD",
  J$: "JMD",
  RD$: "DOP",
  DH: "MAD",
  // "Dhs" is written for the UAE and Moroccan dirhams: an ambiguous marker.
  "E£": "EGP",
  "£S": "SYP",
  "S£": "SYP",
};

const AMBIGUOUS_SYMBOLS = new Set([
  "$",
  "＄",
  "£",
  "￡",
  "¥",
  "￥",
  "₩",
  "￦",
  "KR",
  "KR.",
  "₨",
  "RS",
  "RS.",
  "FR",
  "FR.",
  "₣",
  "₤",
  "₱",
]);

const AMBIGUOUS_TEXT_TOKEN_REGEX =
  /[$＄£￡¥￥₩￦₨₣₤₱]|(^|[^A-Za-z])(?:kr|fr|rs)\.?(?=[^A-Za-z]|$)/i;

const UNIQUE_SYMBOL_TO_CURRENCY = UNIQUE_CURRENCY_SYMBOLS;

const EXPLICIT_CURRENCY_NAME_TO_CODE: Record<string, string> = {
  "UAE DIRHAM": "AED",
  "ARGENTINE PESO": "ARS",
  "AUSTRALIAN DOLLAR": "AUD",
  "BAHAMIAN DOLLAR": "BSD",
  "BANGLADESHI TAKA": "BDT",
  "BARBADIAN DOLLAR": "BBD",
  "BELIZE DOLLAR": "BZD",
  "BRUNEI DOLLAR": "BND",
  "BRAZILIAN REAL": "BRL",
  "BURUNDIAN FRANC": "BIF",
  "CANADIAN DOLLAR": "CAD",
  "CAYMAN ISLANDS DOLLAR": "KYD",
  "CFP FRANC": "XPF",
  "SWISS FRANC": "CHF",
  "CHILEAN PESO": "CLP",
  "CHINESE YUAN": "CNY",
  "CHINESE RENMINBI": "CNY",
  "COLOMBIAN PESO": "COP",
  "CONGOLESE FRANC": "CDF",
  "CZECH KORUNA": "CZK",
  "DANISH KRONE": "DKK",
  "DJIBOUTIAN FRANC": "DJF",
  "DOMINICAN PESO": "DOP",
  "EAST CARIBBEAN DOLLAR": "XCD",
  "EGYPTIAN POUND": "EGP",
  "ETHIOPIAN BIRR": "ETB",
  "EURO": "EUR",
  "FALKLAND ISLANDS POUND": "FKP",
  "FIJIAN DOLLAR": "FJD",
  "BRITISH POUND": "GBP",
  "POUND STERLING": "GBP",
  "GIBRALTAR POUND": "GIP",
  "GHANAIAN CEDI": "GHS",
  "GUATEMALAN QUETZAL": "GTQ",
  "GUINEAN FRANC": "GNF",
  "GUYANESE DOLLAR": "GYD",
  "HONDURAN LEMPIRA": "HNL",
  "HONG KONG DOLLAR": "HKD",
  "ICELANDIC KRONA": "ISK",
  "JAMAICAN DOLLAR": "JMD",
  "INDONESIAN RUPIAH": "IDR",
  "ISRAELI SHEKEL": "ILS",
  "INDIAN RUPEE": "INR",
  "JAPANESE YEN": "JPY",
  "KENYAN SHILLING": "KES",
  "SOUTH KOREAN WON": "KRW",
  "KOREAN WON": "KRW",
  "NORTH KOREAN WON": "KPW",
  "LEBANESE POUND": "LBP",
  "LIBERIAN DOLLAR": "LRD",
  "SRI LANKAN RUPEE": "LKR",
  "MOLDOVAN LEU": "MDL",
  "MACANESE PATACA": "MOP",
  "MACAU PATACA": "MOP",
  "MEXICAN PESO": "MXN",
  "MALAYSIAN RINGGIT": "MYR",
  "MALAWIAN KWACHA": "MWK",
  "MAURITIAN RUPEE": "MUR",
  "MOROCCAN DIRHAM": "MAD",
  "ARMENIAN DRAM": "AMD",
  "NAMIBIAN DOLLAR": "NAD",
  "NIGERIAN NAIRA": "NGN",
  "NORWEGIAN KRONE": "NOK",
  "NEPALESE RUPEE": "NPR",
  "NEW ZEALAND DOLLAR": "NZD",
  "PHILIPPINE PESO": "PHP",
  "PERUVIAN SOL": "PEN",
  "POLISH ZLOTY": "PLN",
  "PAKISTANI RUPEE": "PKR",
  "PARAGUAYAN GUARANI": "PYG",
  "SERBIAN DINAR": "RSD",
  "ROMANIAN LEU": "RON",
  "RUSSIAN RUBLE": "RUB",
  "RWANDAN FRANC": "RWF",
  "SAUDI RIYAL": "SAR",
  "SEYCHELLOIS RUPEE": "SCR",
  "SAINT HELENA POUND": "SHP",
  "SUDANESE POUND": "SDG",
  "SWEDISH KRONA": "SEK",
  "SINGAPORE DOLLAR": "SGD",
  "SOUTH SUDANESE POUND": "SSP",
  "SURINAMESE DOLLAR": "SRD",
  "SYRIAN POUND": "SYP",
  "THAI BAHT": "THB",
  "TRINIDAD AND TOBAGO DOLLAR": "TTD",
  "NEW TAIWAN DOLLAR": "TWD",
  "TAIWAN DOLLAR": "TWD",
  "TURKISH LIRA": "TRY",
  "UKRAINIAN HRYVNIA": "UAH",
  "US DOLLAR": "USD",
  "U.S. DOLLAR": "USD",
  "UNITED STATES DOLLAR": "USD",
  "AMERICAN DOLLAR": "USD",
  "VIETNAMESE DONG": "VND",
  "SOUTH AFRICAN RAND": "ZAR",
  "HUNGARIAN FORINT": "HUF",
  "ZAMBIAN KWACHA": "ZMW",
  "WEST AFRICAN CFA FRANC": "XOF",
  "COSTA RICAN COLON": "CRC",
  "CENTRAL AFRICAN CFA FRANC": "XAF",
};

const UNAMBIGUOUS_SYMBOL_TO_CURRENCY = (() => {
  const map = new Map<string, string>();
  for (const [rawSymbol, rawCode] of Object.entries(UNIQUE_SYMBOL_TO_CURRENCY)) {
    const symbol = normalizeSymbol(rawSymbol);
    const normalizedCode = normalizeCurrencyCode(rawCode);
    if (!symbol || !normalizedCode || !SUPPORTED_CURRENCY_CODES.has(normalizedCode)) {
      continue;
    }
    map.set(symbol, normalizedCode);
  }
  return map;
})();

function normalizePreferredCurrency(value?: string | null): string {
  const normalized = normalizeCurrencyCode(value);
  return normalized && SUPPORTED_CURRENCY_CODES.has(normalized)
    ? normalized
    : DEFAULT_CURRENCY;
}

function normalizeEvidenceText(value?: string | null): string {
  return (value || "").trim();
}

function normalizeSymbol(value?: string | null): string {
  return (value || "").trim().toUpperCase().replace(/\s+/g, "");
}

const isCasedLetter = (char: string | undefined): boolean =>
  char !== undefined && char.toLowerCase() !== char.toUpperCase();

/**
 * Whether the stretch [start, end) stands beside a number, with at most two
 * spacing, punctuation or symbol characters between them ("USD 20", "20.00
 * USD", "USD: $20").
 */
function besideNumber(text: string, start: number, end: number): boolean {
  const numberWithin = (from: number, step: 1 | -1): boolean => {
    for (let skipped = 0, at = from; skipped <= 2; skipped++, at += step) {
      const char = text[at];
      // A line break separates fields; a number on another line is not
      // this token's amount.
      if (
        char === undefined ||
        char === "\n" ||
        char === "\r" ||
        isCasedLetter(char)
      ) {
        return false;
      }
      if (sourceHasNumber(char)) return true;
    }
    return false;
  };
  return numberWithin(start - 1, -1) || numberWithin(end, 1);
}

/**
 * Letter-only currency notation counts only where it is unmistakably
 * notation and not an ordinary word: when the evidence is nothing but that
 * token, or when it is written beside an amount. "PEN 5.00" is Peruvian sol;
 * "bought a pen" and "Pen Island" are not.
 */
function hasCurrencyToken(
  text: string,
  token: string,
  options: { capitalsOnly: boolean },
): boolean {
  if (!text || !token) return false;
  if (text.trim().toUpperCase() === token) return true;
  const haystack = options.capitalsOnly ? text : text.toUpperCase();
  for (
    let at = haystack.indexOf(token);
    at !== -1;
    at = haystack.indexOf(token, at + 1)
  ) {
    const end = at + token.length;
    if (isCasedLetter(text[at - 1]) || isCasedLetter(text[end])) continue;
    if (besideNumber(text, at, end)) return true;
  }
  return false;
}

function hasExplicitCurrencyCode(text: string, code: string): boolean {
  return hasCurrencyToken(text, code, { capitalsOnly: true });
}

function findExplicitCurrencyCodes(text: string): Set<string> {
  const matches = new Set<string>();
  for (const code of SUPPORTED_CURRENCY_CODES) {
    if (hasExplicitCurrencyCode(text, code)) matches.add(code);
  }
  return matches;
}

function hasExplicitCurrencyName(text: string, name: string): boolean {
  // A one-word name is as easily an ordinary word or part of a merchant's
  // name as a currency, so it is held to the same rule as a code.
  if (!name.includes(" ")) {
    return (
      hasCurrencyToken(text, name, { capitalsOnly: false }) ||
      hasCurrencyToken(text, `${name}S`, { capitalsOnly: false })
    );
  }
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  return new RegExp(`(^|[^A-Z])${escapedName}S?([^A-Z]|$)`, "i").test(text);
}

function findExplicitCurrencyNameCodes(text: string): Set<string> {
  const matches = new Set<string>();
  const upperText = text.toUpperCase();
  for (
    const [name, code] of Object.entries(EXPLICIT_CURRENCY_NAME_TO_CODE)
  ) {
    if (!SUPPORTED_CURRENCY_CODES.has(code)) continue;
    if (hasExplicitCurrencyName(upperText, name)) matches.add(code);
  }
  return matches;
}

function isAsciiLetter(value: string | undefined): boolean {
  return !!value && /[A-Z]/.test(value);
}

function includesStandaloneToken(text: string, token: string): boolean {
  if (!text || !token) return false;
  const normalizedText = text.toUpperCase();
  const normalizedToken = token.toUpperCase();
  let index = normalizedText.indexOf(normalizedToken);
  while (index >= 0) {
    const before = normalizedText[index - 1];
    const after = normalizedText[index + normalizedToken.length];
    const startsWithLetter = isAsciiLetter(normalizedToken[0]);
    const endsWithLetter = isAsciiLetter(
      normalizedToken[normalizedToken.length - 1],
    );
    if (
      (!startsWithLetter || !isAsciiLetter(before)) &&
      (!endsWithLetter || !isAsciiLetter(after))
    ) {
      return true;
    }
    index = normalizedText.indexOf(normalizedToken, index + 1);
  }
  return false;
}

/** A symbol made only of letters (DH, KČ) is held to the letter-token rule. */
function includesNotationToken(text: string, token: string): boolean {
  return [...token].every(isCasedLetter)
    ? hasCurrencyToken(text, token, { capitalsOnly: false })
    : includesStandaloneToken(text, token);
}

function findLocalizedSymbolCurrenciesInText(
  text: string,
): Set<string> {
  const matches = new Set<string>();
  const sortedSymbols = Object.keys(LOCALIZED_SYMBOL_TO_CURRENCY).sort(
    (left, right) => right.length - left.length,
  );
  for (const localizedSymbol of sortedSymbols) {
    if (includesNotationToken(text, localizedSymbol)) {
      const currency = LOCALIZED_SYMBOL_TO_CURRENCY[localizedSymbol];
      if (SUPPORTED_CURRENCY_CODES.has(currency)) {
        matches.add(currency);
      }
    }
  }
  return matches;
}

function findUnambiguousSymbolCurrenciesInText(text: string): Set<string> {
  const matches = new Set<string>();
  const symbols = Array.from(UNAMBIGUOUS_SYMBOL_TO_CURRENCY.keys()).sort(
    (left, right) => right.length - left.length,
  );
  for (const symbol of symbols) {
    if (includesNotationToken(text, symbol)) {
      const currency = UNAMBIGUOUS_SYMBOL_TO_CURRENCY.get(symbol);
      if (currency) matches.add(currency);
    }
  }
  return matches;
}

function collectStrongTextCurrencyEvidence(text: string): {
  codes: Set<string>;
  explicitCodes: Set<string>;
  explicitNames: Set<string>;
  localizedSymbols: Set<string>;
  unambiguousSymbols: Set<string>;
} {
  const explicitCodes = findExplicitCurrencyCodes(text);
  const explicitNames = findExplicitCurrencyNameCodes(text);
  const localizedSymbols = findLocalizedSymbolCurrenciesInText(text);
  const unambiguousSymbols = findUnambiguousSymbolCurrenciesInText(text);
  const codes = new Set<string>();
  for (
    const source of [
      explicitCodes,
      explicitNames,
      localizedSymbols,
      unambiguousSymbols,
    ]
  ) {
    for (const code of source) codes.add(code);
  }
  return {
    codes,
    explicitCodes,
    explicitNames,
    localizedSymbols,
    unambiguousSymbols,
  };
}

export function resolveSingleStrongCurrencyEvidenceFromOCRText(
  text?: string | null,
): string | null {
  const codes = resolveStrongCurrencyEvidenceCodesFromOCRText(text);
  return codes.length === 1 ? codes[0] : null;
}

export function resolveStrongCurrencyEvidenceCodesFromOCRText(
  text?: string | null,
): string[] {
  const rawText = normalizeEvidenceText(text);
  if (!rawText) return [];

  const { codes } = collectStrongTextCurrencyEvidence(rawText);
  return Array.from(codes).sort();
}

/**
 * The marker several currencies share ("$", "¥", "kr") that a source text
 * shows and the context currency is not written with, unless something
 * names the currency the result rests on: the text itself (an ISO code
 * beside an amount, a currency name, a sign or prefixed form only one
 * currency uses), or a fragment of the text the model quotes that names it
 * the same way. Letter markers count only beside the transaction's amount,
 * so units, sizes and references ("40 L", "Größe L 15") do not. Null when
 * the result may stand. Without a context currency every marker counts: a
 * marker is never read as USD.
 */
export function unresolvedCurrencyMarkerInText(params: {
  text: string | null | undefined;
  currency: string | null | undefined;
  contextCurrency: string | null | undefined;
  quotedEvidence?: readonly unknown[];
  /** The transaction's amount, beside which letter markers count. */
  transactionAmount?: TransactionAmountContext;
  /** The part of a table's text where a marker counts; else all of it. */
  markerText?: string;
}): string | null {
  const text = normalizeEvidenceText(params.text);
  if (!text) return null;
  const marker = findCurrencyMarkers(params.markerText ?? text, {
    besideAmount: params.transactionAmount ?? {},
  }).find((found) =>
    !resolveCurrencyMarker({
      marker: found,
      contextCurrency: params.contextCurrency,
    })
  );
  if (!marker) return null;
  const currency = normalizeCurrencyCode(params.currency);
  if (
    currency &&
    resolveStrongCurrencyEvidenceCodesFromOCRText(text).includes(currency)
  ) {
    return null;
  }
  // A quote counts only if it is in the text and itself names the currency
  // (its code, its name, or a sign or prefixed form only it uses); quoting
  // the merchant or the payment wording does not.
  const haystack = text.normalize("NFKC").toLowerCase();
  const quotesCurrency = currency !== null &&
    (params.quotedEvidence ?? []).some((value) =>
      typeof value === "string" &&
      value.trim() !== "" &&
      haystack.includes(value.normalize("NFKC").toLowerCase().trim()) &&
      resolveStrongCurrencyEvidenceCodesFromOCRText(value).includes(currency)
    );
  return quotesCurrency ? null : marker;
}

function hasAmbiguousCurrencySymbol(
  text: string,
  symbol?: string | null,
): boolean {
  return ambiguousMarkersShown(text, symbol).length > 0;
}

// The markers several currencies share that the capture shows, in their
// canonical form ("$", "£", "KR", "FR", "DHS").
function ambiguousMarkersShown(
  text: string,
  symbol?: string | null,
): string[] {
  const markers = new Set<string>();
  const add = (value: string) => {
    // A text match may include the character before it.
    const letters = [...value].filter(isCasedLetter).join("");
    const marker = canonicalCurrencyMarker(letters || value);
    if (marker) markers.add(marker);
  };
  const normalizedSymbol = normalizeSymbol(symbol);
  if (normalizedSymbol && AMBIGUOUS_SYMBOLS.has(normalizedSymbol)) {
    add(normalizedSymbol);
  }
  for (
    const match of text.matchAll(
      new RegExp(AMBIGUOUS_TEXT_TOKEN_REGEX.source, "gi"),
    )
  ) {
    add(match[0]);
  }
  if (findCurrencyMarkers(text).includes("DHS")) {
    markers.add("DHS");
  }
  return [...markers];
}

export function hasAmbiguousCurrencyEvidenceInOCRText(
  text?: string | null,
  symbol?: string | null,
): boolean {
  return hasAmbiguousCurrencySymbol(normalizeEvidenceText(text), symbol);
}

export function resolveCurrencyFromOCR(
  input: OcrCurrencyResolutionInput,
): OcrCurrencyResolutionResult {
  const preferredCurrency = normalizePreferredCurrency(
    input.userPreferredCurrency,
  );
  const rawText = normalizeEvidenceText(input.rawOcrText);
  const detectedCode = normalizeCurrencyCode(input.detectedCurrencyCode);
  const textEvidence = collectStrongTextCurrencyEvidence(rawText);
  if (textEvidence.codes.size === 1) {
    const resolved = textEvidence.codes.values().next().value ?? null;
    if (resolved) {
      const reason =
        textEvidence.explicitCodes.has(resolved) ||
          textEvidence.explicitNames.has(resolved)
          ? "explicit_currency_code_found"
          : "explicit_localized_symbol_found";
      return {
        finalCurrencyCode: resolved,
        confidence: "high",
        reason,
      };
    }
  }

  const markers = ambiguousMarkersShown(rawText, input.detectedCurrencySymbol);
  if (markers.length > 0) {
    // The context currency stands for the markers only if it is written
    // with every one of them. Without one, a marker is never read as USD.
    const contextCurrency = normalizeCurrencyCode(input.userPreferredCurrency);
    return contextCurrency && SUPPORTED_CURRENCY_CODES.has(contextCurrency) &&
        markers.every((marker) =>
          isCurrencyWrittenWith(contextCurrency, marker)
        )
      ? {
        finalCurrencyCode: contextCurrency,
        confidence: "medium",
        reason: "ambiguous_symbol_used_user_preference",
      }
      : {
        finalCurrencyCode: null,
        confidence: "low",
        reason: "ambiguous_symbol_unresolved",
      };
  }

  if (detectedCode && detectedCode === preferredCurrency) {
    return {
      finalCurrencyCode: detectedCode,
      confidence: "medium",
      reason: "fallback_user_preference",
    };
  }

  return {
    finalCurrencyCode: preferredCurrency,
    confidence: "low",
    reason: "fallback_user_preference",
  };
}
