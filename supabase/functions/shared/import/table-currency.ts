import {
  AMOUNT_SEPARATORS,
  currencyMarkerOf,
  findCurrencyMarkers,
  isCurrencyWrittenWith,
  normalizeCurrencyCode,
  withoutAmounts,
} from "../currency-normalize.ts";
import { CURRENCY_SYMBOLS } from "../currency-symbols.ts";
import {
  codesNamedIn,
  currencySource,
  type ExtractedCurrencyInput,
  namesCurrency,
  supportedCurrencyCode,
} from "../extracted-currency.ts";
import { resolveStrongCurrencyEvidenceCodesFromOCRText } from "../ocr-currency-resolver.ts";
import { withAsciiDigits } from "../source-number-provenance.ts";

/** What the model says of a row. */
type Claim = Omit<ExtractedCurrencyInput, "callerCurrency">;

/**
 * What the cells of a table say about its rows' currency, whatever language
 * its headers and titles are in. In a table a title is not where a currency is
 * written: "Boutique R17" beside a cell with the amount says nothing about it.
 */
export interface TableCurrency {
  /** The lines above the first table's rows: its column headers. */
  header: string;
  /**
   * The currency the table's currency column gives the row with this amount.
   * Null when that does not decide: the row has no code, writes its amount in
   * another currency, shares its amount with a row in another one, or the
   * model read a currency that the row, a header or a note names or may state,
   * such as that of a converted amount beside its "original currency". When
   * nobody chose a currency, it only confirms what the model read.
   */
  currencyOf(claim: Claim): string | null;
  /**
   * Whether the user has to confirm this currency of the claim's row: it is
   * not the column's, or the column's is neither theirs nor what was read.
   */
  needsReview(claim: Claim, currency: string): boolean;
  /**
   * Whether the table's currency column gives the claim's row another one. Not
   * beside a second amount, which the column may be about ("Original amount",
   * "Original currency"): such a row only needs review.
   */
  contradicts(claim: Claim, currency: string): boolean;
  /**
   * The text in which a shared marker ("kr", "$") speaks against this currency
   * for this amount: not the words of rows that hold an amount in a cell of
   * its own. Undefined when no such cell holds it, and the whole text counts.
   */
  markerText(amount: unknown, currency: string): string | undefined;
}

const codeOf = (cell: string | undefined): string | null => {
  const code = (cell ?? "").trim().toUpperCase();
  return code.length === 3 && Object.hasOwn(CURRENCY_SYMBOLS, code)
    ? code
    : null;
};

/** The digit groups of a text that holds one number, not a date or a time. */
function numberGroups(text: string): string[] | null {
  const groups: string[] = [];
  let between: string | null = null;
  for (const char of withAsciiDigits(text)) {
    if (char < "0" || char > "9") {
      if (between !== null) between += char.trim();
      continue;
    }
    if (between === null || between !== "") {
      // "2026-12-29", "29/12", "17:41": a sign stands only outside a number.
      if (between !== null && [...between].some((c) => "-+−/:".includes(c))) {
        return null;
      }
      groups.push(char);
    } else {
      groups[groups.length - 1] += char;
    }
    between = "";
  }
  // "29.12.2026" is a date: a number with several separators has a group of
  // three digits.
  return groups.length > 0 && (groups.length <= 2 ||
      groups.slice(1).some((group) => group.length === 3))
    ? groups
    : null;
}

const amountKey = (amount: unknown) =>
  Math.round(Math.abs(Number(amount)) * 1000);

/** What a number may be: its last separator groups digits or is decimal. */
function readings(text: string): number[] {
  const groups = numberGroups(text);
  if (groups === null) return [];
  const whole = groups.join("");
  return (groups.length === 1
    ? [whole]
    : [whole, `${groups.slice(0, -1).join("")}.${groups.at(-1)}`])
    .map(amountKey);
}

/** The numbers between the words of a cell: 45 in "45,00 евро", no dates. */
function numbersIn(cell: string): number[] {
  const pieces = [""];
  for (const char of withAsciiDigits(cell)) {
    if (
      (char >= "0" && char <= "9") || char.trim() === "" ||
      AMOUNT_SEPARATORS.has(char) || "-+−/:()".includes(char)
    ) {
      pieces[pieces.length - 1] += char;
    } else {
      pieces.push("");
    }
  }
  return pieces.flatMap(readings);
}

/** The currency notation beside a cell's number, or null for another cell. */
function amountNotation(cell: string): string | null {
  if (numberGroups(cell) === null) return null;
  const notation = [...withoutAmounts(cell)]
    .filter((char) => char !== "(" && char !== ")" && char !== "−").join("");
  return notation === "" || currencyMarkerOf(notation) !== null ||
      Object.hasOwn(CURRENCY_SYMBOLS, normalizeCurrencyCode(notation) ?? "")
    ? notation
    : null;
}

const isOneLetter = (marker: string) =>
  marker.length === 1 && marker.toLowerCase() !== marker.toUpperCase();

/**
 * An amount in a title, with the sign or letters of a currency beside it:
 * "$45.00" in "Uber $45.00". One letter is as easily a size or a number.
 */
function amountsInWords(cell: string, amounts: number[]): string[] {
  const words = cell.normalize("NFKC").split(" ").filter(Boolean);
  return words.flatMap((word, at) => [word, `${word} ${words[at + 1] ?? ""}`])
    .filter((text) => {
      const marker = currencyMarkerOf(amountNotation(text) ?? "");
      return marker !== null && !isOneLetter(marker) &&
        readings(text).some((value) => amounts.includes(value));
    });
}

interface TableRow {
  cells: string[];
  /** Per cell: what stands beside its amount, null for another cell. */
  notations: Array<string | null>;
  /** The numbers of the cells that are an amount, and of those with words. */
  amounts: number[];
  inWords: number[];
  /** More than one of its cells is an amount: a balance, a converted one. */
  hasSeveral: boolean;
}

function readRow(cells: string[]): TableRow {
  const notations = cells.map(amountNotation);
  const values = cells.map((cell, at) =>
    notations[at] === null ? [] : readings(cell)
  );
  return {
    cells,
    notations,
    amounts: values.flat(),
    inWords: cells.flatMap((cell, at) =>
      notations[at] === null ? numbersIn(cell) : []
    ),
    hasSeveral: values.filter(([value]) => value > 0).length > 1,
  };
}

/** The code each row has in the currency column; null without such a column. */
function currencyColumn(
  rows: TableRow[],
  callerCurrency: string | null,
): Array<string | null> | null {
  const width = Math.max(0, ...rows.map(({ cells }) => cells.length));
  let found: Array<string | null> | null = null;
  for (let column = 0; column < width; column++) {
    const codes = rows.map(({ cells }) => codeOf(cells[column]));
    if (
      rows.some(({ cells }, at) => codes[at] === null && cells[column]?.trim())
    ) {
      continue;
    }
    const stated = codes.filter((code) => code !== null);
    // A blank cell is the caller's currency when the others are.
    const isCallers = stated.length > 0 &&
      stated.every((code) => code === callerCurrency);
    // One row's title may happen to be a code ("TOP"); most of them are not.
    if (!isCallers && (stated.length < 2 || stated.length * 2 <= rows.length)) {
      continue;
    }
    const filled = isCallers ? codes.map(() => callerCurrency) : codes;
    // Two columns that disagree do not say which one the amount is in.
    if (found?.some((code, at) => code !== filled[at])) return null;
    found = filled;
  }
  return found;
}

/** Whether the row writes an amount in another currency than its code. */
function writesAnother(
  row: TableRow,
  code: string,
  titleColumns: Set<number>,
): boolean {
  return row.notations.some((notation, column) => {
    if (!notation) return false;
    const marker = currencyMarkerOf(notation);
    return marker === null
      ? normalizeCurrencyCode(notation) !== code
      // "FR 17" among other titles is one of them; "£17.00" is an amount.
      : !titleColumns.has(column) && !isCurrencyWrittenWith(code, marker);
  });
}

/** Adds to the set kept for an amount. */
function add<T>(map: Map<number, Set<T>>, amount: number, value: T): void {
  const values = map.get(amount) ?? new Set<T>();
  map.set(amount, values.add(value));
}

const strongCodes = (text: string) =>
  new Set(resolveStrongCurrencyEvidenceCodesFromOCRText(text));

const lineOf = (cells: string[]) => cells.join(",");

export function readTableCurrency(
  tables: string[][][],
  callerCurrency: string | null,
): TableCurrency {
  // By amount: the codes and the cells of the rows that hold it.
  const codes = new Map<number, Set<string>>();
  const cellsOf = new Map<number, Set<string>>();
  // The amounts with a cell of their own, not only beside words ("17.00 DR").
  const plain = new Set<number>();
  const undecided = new Set<number>();
  const besideOthers = new Set<number>();
  // By amount: the lines of its rows with a marker. Those of a note, and the
  // first to show a sign like "$", count for every amount.
  const lines = new Map<number, Set<string>>();
  const noteLines = new Map<number, Set<string>>();
  const markedNotes: string[] = [];
  const firstSigns: string[] = [];
  const inNotes = new Set<string>();
  const inAmounts = new Set<string>();
  const notes: string[][] = [];
  let header: string | null = null;

  for (const table of tables) {
    const rows = table.map(readRow);
    const withAmount = rows.filter(({ amounts }) => amounts.length > 0);
    // "17.00 DR", "45,00 евро". A line of one cell is a note ("270 rows").
    const inWords = new Set(
      rows.filter((row) =>
        row.amounts.length === 0 && row.inWords.length > 0 &&
        row.cells.filter((cell) => cell.trim() !== "").length > 1
      ),
    );
    const withCode = [...inWords].filter(({ cells }) =>
      cells.some((cell) => codeOf(cell) !== null)
    );
    const candidates = [[...withAmount, ...withCode], withAmount];
    const coded = candidates.find((rows) =>
      currencyColumn(rows, callerCurrency) !== null
    ) ?? withAmount;
    const column = currencyColumn(coded, callerCurrency);
    const codeByRow = new Map(
      coded.map((row, at) => [row, column?.[at] ?? null]),
    );
    const start = rows.findIndex((row) =>
      column ? codeByRow.get(row) : codeByRow.has(row)
    );
    const above = rows.slice(0, Math.max(0, start))
      .filter((row) =>
        !codeByRow.has(row)
      ).map(({ cells }) => lineOf(cells));
    if (start !== -1) header ??= above.slice(-5).join("\n");
    // "CAD value" beside "Original currency": the header names the amount's.
    const named = new Set([
      ...codesNamedIn(above.join("\n")),
      ...strongCodes(above.join("\n")),
    ]);
    const signs = findCurrencyMarkers(above.join("\n"))
      .filter((marker) => !isOneLetter(marker));
    const titleColumns = new Set(
      [...withAmount, ...inWords].flatMap(({ cells, notations }) =>
        cells.flatMap((cell, at) =>
          cell.trim() !== "" && notations[at] === null ? [at] : []
        )
      ),
    );

    for (const row of rows) {
      const { cells, notations, amounts } = row;
      const isAmountRow = amounts.length > 0;
      const code = codeByRow.get(row) ?? null;
      if (
        code !== null && (named.size === 0 || named.has(code)) &&
        signs.every((sign) => isCurrencyWrittenWith(code, sign)) &&
        !writesAnother(row, code, titleColumns)
      ) {
        for (const amount of amounts) {
          plain.add(amount);
          if (row.hasSeveral) besideOthers.add(amount);
        }
        for (const amount of [...amounts, ...row.inWords]) {
          add(codes, amount, code);
        }
      } else if (isAmountRow) {
        amounts.forEach((amount) => undecided.add(amount));
      } else if (inWords.has(row)) {
        row.inWords.forEach((amount) => undecided.add(amount));
      }
      for (const amount of [...amounts, ...row.inWords]) {
        cells.forEach((cell) => add(cellsOf, amount, cell));
      }

      // A marker in the next cell counts beside the amount, and the space keeps
      // the numbers of two cells ("FR 17" and "7.50") apart.
      const line = isAmountRow
        ? cells.flatMap((cell, at) =>
          notations[at] !== null || currencyMarkerOf(cell) !== null
            ? [cell]
            : amountsInWords(cell, amounts)
        ).join(", ")
        : lineOf(cells);
      const markers = findCurrencyMarkers(line);
      const seen = isAmountRow ? inAmounts : inNotes;
      const isFirst = markers.some((marker) => !seen.has(marker));
      markers.forEach((marker) => seen.add(marker));
      for (const amount of amounts) {
        if (!lines.has(amount)) lines.set(amount, new Set());
        if (markers.length > 0) add(lines, amount, line);
      }
      if (isAmountRow) {
        if (isFirst) firstSigns.push(line);
      } else {
        if (!inWords.has(row)) notes.push(cells);
        if (isFirst) markedNotes.push(line);
        else if (markers.length > 0) {
          row.inWords.forEach((amount) => add(noteLines, amount, line));
        }
      }
    }
  }

  let namedInText: Set<string> | null = null;
  const inNotesByCurrency = new Map<
    string,
    { named: boolean; only: boolean }
  >();
  /**
   * Whether a header or a note names the currency, and whether one names no
   * other beside it, as an exchange rate does ("1 USD = 0.92 EUR").
   */
  const notesOn = (currency: string) => {
    let found = inNotesByCurrency.get(currency);
    if (!found) {
      found = {
        named: notes.some((cells) =>
          cells.some((cell) => namesCurrency(cell, currency))
        ),
        only: notes.some((cells) => {
          const codes = strongCodes(lineOf(cells));
          return codes.size === 1 && codes.has(currency);
        }),
      };
      inNotesByCurrency.set(currency, found);
    }
    return found;
  };

  /** Whether a header, a note or a cell of the amount's rows names it. */
  const isNamedFor = (amount: number, currency: string) =>
    notesOn(currency).named ||
    [...cellsOf.get(amount) ?? []].some((cell) =>
      namesCurrency(cell, currency)
    );

  /** The codes of the rows with this amount, when they all have one. */
  const codesOf = (amount: number) =>
    undecided.has(amount) ? undefined : codes.get(amount);

  return {
    header: header ?? "",
    currencyOf: (claim) => {
      const amount = amountKey(claim.amount);
      const stated = codesOf(amount);
      if (!stated) return null;
      const reported = supportedCurrencyCode(claim.currency);
      const source = currencySource(claim.source);
      if (reported && stated.has(reported) && source !== "unresolved") {
        return reported;
      }
      if (stated.size > 1) return null;
      const [code] = stated;
      if (callerCurrency === null) return null;
      const readsAnother = reported !== null && reported !== code;
      if (readsAnother && isNamedFor(amount, reported)) return null;
      // The file and the user agree.
      if (code === callerCurrency) return code;
      const isSure = source === "stated" || source === null;
      // Of several amounts the column may be about another than the row's.
      return (readsAnother && isSure) || besideOthers.has(amount) ||
          !plain.has(amount)
        ? null
        : code;
    },
    needsReview: (claim, currency) => {
      const stated = codesOf(amountKey(claim.amount));
      const isRead = supportedCurrencyCode(claim.currency) === currency &&
        currencySource(claim.source) !== "unresolved";
      return stated !== undefined && (!stated.has(currency) ||
        (currency !== callerCurrency && !isRead));
    },
    contradicts: (claim, currency) => {
      const amount = amountKey(claim.amount);
      return !besideOthers.has(amount) &&
        codesOf(amount)?.has(currency) === false;
    },
    markerText: (amount, currency) => {
      const key = amountKey(amount);
      const own = lines.get(key);
      if (!own) return undefined;
      // What a header or a note says holds for every row; an amount in this
      // currency only explains the sign of another one.
      if (notesOn(currency).only) return "";
      namedInText ??= strongCodes(tables.flat().map(lineOf).join("\n"));
      return [
        ...markedNotes,
        ...(namedInText.has(currency) ? [] : firstSigns),
        ...noteLines.get(key) ?? [],
        ...own,
      ].join("\n");
    },
  };
}
