import {
  currencyMarkerOf,
  findCurrencyMarkers,
  isCurrencyWrittenWith,
  normalizeCurrencyCode,
  resolveCurrencyMarker,
  UNIQUE_CURRENCY_SYMBOLS,
} from "./currency-normalize.ts";
import { CURRENCY_SYMBOLS } from "./currency-symbols.ts";
import type { TableCurrency } from "./import/table-currency.ts";
import { unresolvedCurrencyMarkerInText } from "./ocr-currency-resolver.ts";

/**
 * Currency of a transaction a model extracted.
 *
 * The model reads the source (in any language, script or notation), decides
 * the currency and reports how it knows (`CURRENCY_SOURCES`). Code here never
 * works out a currency from the user's words. It validates that structured
 * answer and keeps four situations apart:
 *
 * - the source gave no currency: the caller's currency applies;
 * - the source stated one, or supports inferring one: that currency applies
 *   when it is a supported ISO 4217 code;
 * - the source stated one that cannot be resolved (no code, an unsupported
 *   code, or the model says so): the result is unresolved and is never
 *   replaced by the caller's currency;
 * - the model's currency and the caller's are written with the same symbol
 *   (for example "$" for USD and CAD): that symbol cannot tell them apart, so
 *   the model's currency stands only if something else does.
 *
 * Symbols come from the runtime's CLDR data, not from a table kept here.
 */
const SUPPORTED_CURRENCY_CODES = new Set(Object.keys(CURRENCY_SYMBOLS));
const DEFAULT_CURRENCY = "USD";

/** How the model says it determined an item's currency. */
export const CURRENCY_SOURCES = [
  "stated",
  "inferred",
  "default",
  "unresolved",
] as const;
export type CurrencySource = (typeof CURRENCY_SOURCES)[number];

/** Wording for the model, shared by every schema that carries the field. */
export const CURRENCY_SOURCE_DESCRIPTION =
  "How the currency was determined. stated: the source names it, in any language, script or notation (code, name or a symbol only one currency uses). inferred: the source does not name it but supports it; quote that support as the currency evidence. default: the source gives no currency, or only a symbol the user's own currency also uses. unresolved: the source names a currency you cannot map to exactly one ISO 4217 code. Never use default when the source names a currency.";

export type ExtractedCurrency =
  | {
      resolved: true;
      currency: string;
      basis: "stated" | "inferred" | "default";
      /**
       * The model claimed a different stated currency that shares the caller's
       * symbol, without evidence that tells the two apart.
       */
      contested?: true;
    }
  | {
      resolved: false;
      reason: "unsupported" | "ambiguous" | "missing";
      /** The currency value the model returned, for the message to the user. */
      reported: string;
    };

/** Raised where an unresolved currency cannot be carried to the caller. */
export class UnresolvedCurrencyError extends Error {
  readonly code = "CURRENCY_UNRESOLVED";
  /** The currency value the model returned, when it returned one. */
  readonly reported: string;
  constructor(reported: string) {
    super("CURRENCY_UNRESOLVED");
    this.name = "UnresolvedCurrencyError";
    this.reported = reported;
  }
}

/** A supported ISO 4217 code exactly as returned, or null. No aliases. */
export function supportedCurrencyCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return code.length === 3 && SUPPORTED_CURRENCY_CODES.has(code) ? code : null;
}

export function currencySource(value: unknown): CurrencySource | null {
  if (typeof value !== "string") return null;
  const source = value.trim().toLowerCase();
  return (CURRENCY_SOURCES as readonly string[]).includes(source)
    ? (source as CurrencySource)
    : null;
}

const narrowSymbols = new Map<string, string | null>();

/** The currency's shortest standard symbol, lower-cased for comparison. */
function narrowSymbol(code: string): string | null {
  let symbol = narrowSymbols.get(code);
  if (symbol === undefined) {
    try {
      symbol =
        new Intl.NumberFormat("en", {
          style: "currency",
          currency: code,
          currencyDisplay: "narrowSymbol",
        })
          .formatToParts(1)
          .find((part) => part.type === "currency")
          ?.value.normalize("NFKC")
          .toLowerCase() ?? null;
    } catch {
      symbol = null;
    }
    narrowSymbols.set(code, symbol);
  }
  return symbol;
}

/** Text with its numbers and spacing removed, for symbol comparison. */
function withoutNumbers(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.normalize("NFKC").toLowerCase()]
    .filter(
      (char) =>
        char.trim() !== "" &&
        char !== "." &&
        char !== "," &&
        !(char >= "0" && char <= "9"),
    )
    .join("");
}

const isCasedLetter = (char: string | undefined): boolean =>
  char !== undefined && char.toLowerCase() !== char.toUpperCase();

/** Whether the symbol appears joined to letters, as in a localized form. */
function symbolJoinedToLetters(text: string, symbol: string): boolean {
  if (isCasedLetter(symbol[0])) return false;
  for (
    let at = text.indexOf(symbol);
    at !== -1;
    at = text.indexOf(symbol, at + symbol.length)
  ) {
    if (
      isCasedLetter(text[at - 1]) ||
      isCasedLetter(text[at + symbol.length])
    ) {
      return true;
    }
  }
  return false;
}

export interface ExtractedCurrencyInput {
  /**
   * The model's currency for the transaction: an ISO code, or the symbol or
   * alias it returned in that field instead.
   */
  currency: unknown;
  /** The model's `CURRENCY_SOURCES` value, when its schema carries one. */
  source?: unknown;
  /** The currency symbol the model reports seeing, when it reports one. */
  symbol?: unknown;
  /** The source fragment the model quotes as its currency evidence. */
  evidence?: unknown;
  callerCurrency: string | null | undefined;
  /**
   * The complete text the model read, when the source is text. Leave it out
   * for images and documents, where there is no text to check against.
   */
  sourceText?: string | null;
  /**
   * The transaction's amount and the fragment the model quotes for it. A
   * marker written with letters ("kr", "R") counts only beside it.
   */
  amount?: unknown;
  amountEvidence?: unknown;
  /** What the source's own cells say, when it is a table. */
  table?: TableCurrency;
}

export function readExtractedCurrency(
  params: ExtractedCurrencyInput,
): ExtractedCurrency {
  const stated = params.table?.currencyOf(params);
  if (stated) return { resolved: true, currency: stated, basis: "stated" };
  const reading = readExtractedClaim(params);
  const callerCurrency = supportedCurrencyCode(params.callerCurrency);
  if (
    !reading.resolved ||
    reading.currency !== (callerCurrency ?? DEFAULT_CURRENCY)
  ) {
    return reading;
  }
  // The result rests on the caller's currency. A marker several currencies
  // share in the source text, quoted by the model or not, must be one that
  // currency is written with, unless something names the currency.
  const marker = unresolvedCurrencyMarkerInText({
    text: params.sourceText,
    currency: reading.currency,
    contextCurrency: callerCurrency,
    quotedEvidence: [
      params.symbol,
      params.evidence,
      supportedCurrencyCode(params.currency) ? null : params.currency,
    ],
    transactionAmount: {
      amount: params.amount,
      evidence: params.amountEvidence,
    },
    markerText: params.table?.markerText(params.amount, reading.currency),
  });
  return marker
    ? {
      resolved: false,
      reason: "ambiguous",
      reported: typeof params.currency === "string"
        ? params.currency.trim()
        : "",
    }
    : reading;
}

function readExtractedClaim(
  params: ExtractedCurrencyInput,
): ExtractedCurrency {
  const callerCurrency = supportedCurrencyCode(params.callerCurrency);
  const caller = callerCurrency ?? DEFAULT_CURRENCY;
  const reported =
    typeof params.currency === "string" ? params.currency.trim() : "";
  const claim = currencySource(params.source);
  const byDefault = (): ExtractedCurrency => ({
    resolved: true,
    currency: caller,
    basis: "default",
  });

  if (claim === "unresolved") {
    return { resolved: false, reason: "ambiguous", reported };
  }
  if (!reported) {
    return claim === "stated" || claim === "inferred"
      ? { resolved: false, reason: "missing", reported }
      : byDefault();
  }

  const shared = narrowSymbol(caller);
  const isoCode = supportedCurrencyCode(reported);
  // The model put the caller's own symbol where a code belongs.
  if (!isoCode && shared && withoutNumbers(reported) === shared) {
    return byDefault();
  }
  // The model put a marker several currencies share where a code belongs.
  // It stands for the caller's currency only if that currency is written
  // with it; it never names a currency of its own.
  const reportedMarker = isoCode ? null : currencyMarkerOf(reported);
  if (reportedMarker) {
    return resolveCurrencyMarker({
        marker: reportedMarker,
        contextCurrency: callerCurrency,
      })
      ? byDefault()
      : { resolved: false, reason: "ambiguous", reported };
  }
  const extracted =
    isoCode ?? supportedCurrencyCode(normalizeCurrencyCode(reported));
  // A currency was named but is not one Moneko can record. It is never
  // replaced by the caller's currency.
  if (!extracted) return { resolved: false, reason: "unsupported", reported };

  const basis = claim === "inferred" ? "inferred" : "stated";
  if (extracted === caller) {
    return {
      resolved: true,
      currency: caller,
      basis: claim === "stated" || claim === "inferred" ? claim : "default",
    };
  }
  const asExtracted = (): ExtractedCurrency => ({
    resolved: true,
    currency: extracted,
    basis,
  });
  const sourceText =
    typeof params.sourceText === "string"
      ? params.sourceText.normalize("NFKC").toLowerCase()
      : null;
  const source = sourceText === null ? null : withoutNumbers(sourceText);
  const quoted = [
    params.symbol,
    params.evidence,
    isoCode ? "" : params.currency,
  ]
    .map(withoutNumbers)
    .filter(
      (value) =>
        value.length > 0 && (source === null || source.includes(value)),
    );
  if (!shared || shared !== narrowSymbol(extracted)) {
    // A currency the caller's is not written like. If nothing but a marker
    // several currencies share supports it, the marker decides.
    const marker = quoted.length > 0
      ? quoted.every((value) => currencyMarkerOf(value) !== null)
        ? currencyMarkerOf(quoted[0])
        : null
      : sourceText === null || source === null ||
          source.includes(extracted.toLowerCase())
      ? null
      : findCurrencyMarkers(sourceText, {
        besideAmount: { amount: params.amount, evidence: params.amountEvidence },
      }).find((found) =>
        isCurrencyWrittenWith(extracted, found)
      ) ?? null;
    if (!marker) return asExtracted();
    if (!resolveCurrencyMarker({ marker, contextCurrency: callerCurrency })) {
      return { resolved: false, reason: "ambiguous", reported };
    }
    return quoted.length === 0 && claim === "stated"
      ? { resolved: true, currency: caller, basis: "default", contested: true }
      : byDefault();
  }

  // Both currencies are written with the same symbol.
  if (quoted.some((value) => value !== shared)) return asExtracted();
  // The model itself saw nothing but the shared symbol.
  if (quoted.length > 0) return byDefault();
  if (
    source !== null &&
    sourceText !== null &&
    (!source.includes(shared) ||
      source.includes(extracted.toLowerCase()) ||
      symbolJoinedToLetters(sourceText, shared))
  ) {
    return asExtracted();
  }
  // Only the shared symbol is in evidence. A bare shared symbol means the
  // caller's currency; a model that still claims another stated currency
  // without quoting what states it leaves the result contested.
  return claim === "stated"
    ? { resolved: true, currency: caller, basis: "default", contested: true }
    : byDefault();
}

/** Told to the model when neither the request nor the profile has a currency. */
export const NO_CURRENCY_CHOSEN_GUIDANCE =
  'The user has chosen no currency, and none may be assumed: not from the language, country, bank, timezone, or a symbol several currencies use ($, ¥, kr, Rs). Return a currency code only when the document itself names it, in any language or script (its code, its name, or a symbol only one currency uses); then set currencySource to "stated" and quote those exact words in currencyEvidence on every row they apply to. Otherwise return an empty currency with currencySource "unresolved", and the symbol exactly as written, if any, in currencySymbol.';

/** The supported ISO codes that stand in the text on their own ("in EUR"). */
export function codesNamedIn(text: string): Set<string> {
  const codes = new Set<string>();
  let word = "";
  for (const char of `${text.normalize("NFKC")} `) {
    if (isCasedLetter(char)) {
      word += char;
      continue;
    }
    // Capitals only: "try" and "all" are words, TRY and ALL are codes.
    if (SUPPORTED_CURRENCY_CODES.has(word)) codes.add(word);
    word = "";
  }
  return codes;
}

/** Whether the text names this currency by its code, and no other. */
function namesOnlyCode(text: string, code: string): boolean {
  const codes = codesNamedIn(text);
  return codes.size === 1 && codes.has(code);
}

/** Lower case, with single spaces, for comparing words. */
const spaced = (value: string): string =>
  [...value.normalize("NFKC").toLowerCase()]
    .map((char) => (char.trim() === "" ? " " : char))
    .join("")
    .split(" ")
    .filter((word) => word !== "")
    .join(" ");

/** Whether the words stand in the text, not as part of a longer word. */
function hasWords(text: string, words: string): boolean {
  for (
    let at = words ? text.indexOf(words) : -1;
    at !== -1;
    at = text.indexOf(words, at + words.length)
  ) {
    if (
      !(isCasedLetter(words[0]) && isCasedLetter(text[at - 1])) &&
      !(
        isCasedLetter(words[words.length - 1]) &&
        isCasedLetter(text[at + words.length])
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Every currency's CLDR name, by language, in every language the runtime has. */
let namesByLanguage: Map<string, Map<string, string>> | null = null;
function currencyNamesByLanguage(): Map<string, Map<string, string>> {
  if (namesByLanguage) return namesByLanguage;
  namesByLanguage = new Map();
  const letters = [..."abcdefghijklmnopqrstuvwxyz"];
  const languages = Intl.DisplayNames.supportedLocalesOf(
    letters.flatMap((first) => letters.map((second) => first + second)),
  );
  const codes = Intl.supportedValuesOf("currency");
  for (const language of languages) {
    const display = new Intl.DisplayNames([language], {
      type: "currency",
      fallback: "none",
    });
    const names = new Map<string, string>();
    for (const code of codes) {
      const name = display.of(code);
      if (name) names.set(code, spaced(name));
    }
    namesByLanguage.set(language, names);
  }
  return namesByLanguage;
}

const formsOfCurrency = new Map<string, Array<[string, string]>>();
/** The currency's names in every language, each with its forms after a number. */
function nameForms(currency: string): Array<[string, string]> {
  let forms = formsOfCurrency.get(currency);
  if (forms) return forms;
  forms = [];
  for (const [language, names] of currencyNamesByLanguage()) {
    const name = names.get(currency);
    if (!name) continue;
    forms.push([name, name]);
    const format = new Intl.NumberFormat(language, {
      style: "currency",
      currency,
      currencyDisplay: "name",
      minimumFractionDigits: 0,
    });
    for (const count of [1, 2, 5, 1.5]) {
      const form = format.formatToParts(count)
        .find((part) => part.type === "currency")?.value;
      if (form) forms.push([name, spaced(form)]);
    }
  }
  formsOfCurrency.set(currency, forms);
  return forms;
}

const ownNames = new Map<string, boolean>();
/**
 * Whether the words hold a name of this currency and of no other, in any
 * language. A name that another currency's name contains does not count
 * ("ruble", which is also in "Belarusian ruble").
 */
function holdsOwnName(words: string, currency: string): boolean {
  const isOwn = (name: string) => {
    const key = `${currency} ${name}`;
    let own = ownNames.get(key);
    if (own === undefined) {
      own = ![...currencyNamesByLanguage().values()].some((names) =>
        [...names].some(([code, other]) =>
          code !== currency && hasWords(other, name)
        )
      );
      ownNames.set(key, own);
    }
    return own;
  };
  return nameForms(currency).some(([name, form]) =>
    hasWords(words, form) && isOwn(name) && isOwn(form)
  );
}

/**
 * Whether the quoted words name the currency: by its code, by a sign only it
 * uses ("€", "CA$"), or by its name in any language. The model chose the
 * quote, so that it stands in the document does not prove that it does.
 */
export function namesCurrency(quote: string, currency: string): boolean {
  // Every row of a statement may quote the same words.
  const key = `${currency} ${quote}`;
  let names = quoteVerdicts.get(key);
  if (names === undefined) {
    names = readsAsCurrency(quote, currency);
    if (quoteVerdicts.size >= 1000) quoteVerdicts.clear();
    quoteVerdicts.set(key, names);
  }
  return names;
}
const quoteVerdicts = new Map<string, boolean>();

function readsAsCurrency(quote: string, currency: string): boolean {
  // An exchange rate ("1 USD = 1.36 CAD") names two: neither is the row's.
  if (codesNamedIn(quote).size > 0) return namesOnlyCode(quote, currency);
  const isItsSign = (value: string) =>
    currencyMarkerOf(value) === null &&
    normalizeCurrencyCode(value) === currency;
  if (isItsSign(withoutNumbers(quote))) return true;
  const signs = spaced(quote).split(" ").flatMap((word) => [
    word,
    withoutNumbers(word),
  ]).filter((word) =>
    [...word].some((char) => !isCasedLetter(char)) ||
    Object.hasOwn(UNIQUE_CURRENCY_SYMBOLS, word.toUpperCase())
  );
  if (signs.some(isItsSign)) return true;
  return holdsOwnName(spaced(quote), currency);
}

/**
 * Currency of an imported row when nobody chose one: only a currency the
 * document names counts. The model says it is stated and quotes where; the
 * quote must be in the text (when there is text) and must itself name the
 * currency. Without a quote, its code must stand in the text as the only one,
 * in a text without shared markers. Otherwise the row has no currency;
 * `written` is what the document shows instead ("$", "XYZ"), or "", for the
 * user to decide on.
 */
export function readStatedCurrency(
  params: Omit<ExtractedCurrencyInput, "callerCurrency">,
): { resolved: true; currency: string } | { resolved: false; written: string } {
  const inColumn = params.table?.currencyOf(params);
  if (inColumn) return { resolved: true, currency: inColumn };
  const reported =
    typeof params.currency === "string" ? params.currency.trim() : "";
  const isoCode = supportedCurrencyCode(reported);
  const currency =
    isoCode ?? supportedCurrencyCode(normalizeCurrencyCode(reported));
  const claim = currencySource(params.source);
  const text = typeof params.sourceText === "string" ? params.sourceText : "";
  const source = withoutNumbers(text);
  const shown = [params.symbol, params.evidence, isoCode ? "" : reported]
    .filter((value): value is string => withoutNumbers(value) !== "");
  const marker = shown
    .map((value) => currencyMarkerOf(value) ?? findCurrencyMarkers(value)[0])
    .find((value) => value != null);

  if (currency && claim !== "unresolved" && claim !== "default") {
    const named = claim === "stated" && shown.some(
      (value) =>
        (!source || source.includes(withoutNumbers(value))) &&
        namesCurrency(value, currency),
    );
    const unquoted =
      withoutNumbers(params.evidence) === "" && marker === undefined;
    if (
      named ||
      (claim !== "inferred" && unquoted && namesOnlyCode(text, currency) &&
        findCurrencyMarkers(text).length === 0)
    ) {
      return { resolved: true, currency };
    }
  }
  // Another sign the document shows ("₩", "Rp"), never a code the model gives.
  const symbol = typeof params.symbol === "string" ? params.symbol.trim() : "";
  const seen = codesNamedIn(symbol).size === 0 &&
      (!source || source.includes(withoutNumbers(symbol)))
    ? symbol
    : "";
  return { resolved: false, written: marker ?? (currency ? seen : reported) };
}

/**
 * The validated currency code. Throws `UnresolvedCurrencyError` instead of
 * substituting the caller's currency for one the source named.
 */
export function resolveExtractedCurrency(
  params: ExtractedCurrencyInput,
): string {
  const result = readExtractedCurrency(params);
  if (!result.resolved) throw new UnresolvedCurrencyError(result.reported);
  return result.currency;
}
