/**
 * Deterministic XLSX/XLS parser for financial transaction files.
 *
 * This module extracts the spreadsheet parsing logic from analyze-core.ts
 * into a focused, testable module. It handles:
 * - Multi-sheet workbooks (scans all sheets, uses best match)
 * - Header row detection via synonym matching
 * - Deterministic column mapping (date, description, amount, debit/credit, currency)
 * - Row-level extraction with typed diagnostics
 * - Explicit XLS rejection with guidance (if unsupported)
 * - Configurable row/column limits with warnings instead of silent truncation
 */

import * as XLSX from "https://esm.sh/xlsx@0.18.5?no-dts";

import {
  DEFAULT_XLSX_CONFIG,
  detectCurrencyFromText,
  extractAmountTokens,
  inferTypeFromText,
  isStatementColumnLabel,
  normalizeAmountString,
  parseDateFromText,
  type ParseDiagnostics,
  type ParsedTransaction,
  type ParseResult,
  parseStructuredCurrency,
  type StatementColumnField,
  stripAmountsAndDates,
  type XlsxParseConfig,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Cell extraction helpers
// ---------------------------------------------------------------------------

/**
 * Extract text content from an XLSX cell value.
 * Handles null, undefined, string, number, boolean, and Date values.
 */
export function extractCellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return value.toISOString();
  return String(value).trim();
}

/**
 * Parse a signed amount from a cell value.
 * Handles numeric cells directly and text cells via normalizeAmountString.
 * Returns both the absolute amount and whether the original was negative.
 */
export function parseSignedAmountFromCell(
  value: unknown,
): { amount: number; isNegative: boolean } | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return { amount: Math.abs(value), isNegative: value < 0 };
  }

  const text = extractCellText(value);
  if (!text) return null;
  const hasNegative = /^\s*[\-−–—]/.test(text) || /\(.*\)/.test(text);
  const normalized = normalizeAmountString(text);
  if (normalized === null) return null;
  return { amount: normalized, isNegative: hasNegative };
}

/**
 * The text each section of a number format writes beside the number:
 * [$€-407], "kr", \\$ or a bare £. A locale tag ([$-409]), a colour or a
 * condition writes none. Read from the format itself: SheetJS shows [$-409]
 * as "$" and refuses to format with a bare "£".
 */
function formatTexts(format: string): string[] {
  const texts = [""];
  const add = (text: string) => texts[texts.length - 1] += text;
  for (let at = 0; at < format.length; at++) {
    const char = format[at];
    if (char === '"' || char === "[") {
      const end = format.indexOf(char === '"' ? '"' : "]", at + 1);
      const text = format.slice(at + 1, end < 0 ? undefined : end);
      if (char === '"') add(text);
      else if (text.startsWith("$")) add(` ${text.slice(1).split("-")[0]} `);
      if (end < 0) break;
      at = end;
    } else if (char === "\\") {
      add(format[++at] ?? "");
    } else if (char === "_" || char === "*") {
      at++; // Padding as wide as, or filled with, the next character.
    } else if (char === ";") {
      texts.push("");
    } else if (format.slice(at, at + 7).toLowerCase() === "general") {
      at += 6;
    } else if (/[Ee]/.test(char) && "+-".includes(format[at + 1] || " ")) {
      at++;
    } else {
      add("0123456789#?.,%@+-".includes(char) ? " " : char);
    }
  }
  return texts.map((text) =>
    text.split(/[\s()]+/).filter((word) => /[\p{L}\p{Sc}]/u.test(word)).join(" ")
  );
}

/**
 * A number whose cell format writes a sign, code or word beside it
 * ("$"#,##0.00, [$€-407], [$USD]), as text that states it: "$ 5". That is how
 * Excel stores most currencies; the value alone has lost it. Null for every
 * other cell. What the text means is decided as if it were typed in the cell.
 */
// deno-lint-ignore no-explicit-any
function amountWithFormatText(cell: any): string | null {
  if (cell?.t !== "n" || typeof cell.z !== "string") return null;
  if (XLSX.SSF.is_date(cell.z)) return null;
  const texts = formatTexts(cell.z);
  const section = cell.v < 0 ? 1 : cell.v === 0 ? 2 : 0;
  // A section without text, such as "(0.00)" for negatives, is still in the
  // currency the format shows for other values.
  const text = texts[section] || texts.find(Boolean);
  return text ? `${text} ${cell.v}` : null;
}

// ---------------------------------------------------------------------------
// Header detection
// ---------------------------------------------------------------------------

interface XlsxColumnMap {
  date: number;
  description: number;
  amount: number;
  moneyOut: number;
  moneyIn: number;
  currency: number;
}

/**
 * Detect column header mapping from a row of cell values.
 * Returns null if neither date nor amount columns can be identified.
 */
export function detectHeaderMap(row: string[]): XlsxColumnMap | null {
  // Whole-label matches only. A label inside a longer one is not a match:
  // "cr" names a credit column, "Description" does not.
  const indexOf = (field: StatementColumnField) =>
    row.findIndex((cell) => isStatementColumnLabel(field, cell));
  const map: XlsxColumnMap = {
    date: indexOf("date"),
    description: indexOf("description"),
    amount: indexOf("amount"),
    moneyOut: indexOf("moneyOut"),
    moneyIn: indexOf("moneyIn"),
    currency: indexOf("currency"),
  };
  const hasAmount = map.amount >= 0 || map.moneyOut >= 0 || map.moneyIn >= 0;
  return map.date >= 0 || hasAmount ? map : null;
}

// ---------------------------------------------------------------------------
// Preview builder (for LLM fallback)
// ---------------------------------------------------------------------------

export type XlsxSheets = Array<{ name: string; rows: unknown[][] }>;

/** The rows of every sheet, with an amount's cell format written beside it. */
export function readXlsxSheets(buf: Uint8Array, cellDates = true): XlsxSheets {
  // deno-lint-ignore no-explicit-any
  const wb = XLSX.read(buf, { type: "array", cellDates, cellNF: true }) as any;
  const sheetNames: string[] = Array.isArray(wb.SheetNames)
    ? wb.SheetNames
    : [];
  return sheetNames.flatMap((name) => {
    const sheet = wb.Sheets[name];
    if (!sheet) return [];
    for (const address of Object.keys(sheet)) {
      const text = amountWithFormatText(sheet[address]);
      if (text !== null) sheet[address] = { t: "s", v: text };
    }
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 }) as unknown[][];
    return Array.isArray(rows) && rows.length > 0 ? [{ name, rows }] : [];
  });
}

/** Every sheet as a table of its cells' text. */
export function xlsxTables(sheets: XlsxSheets): string[][][] {
  return sheets.map(({ rows }) =>
    rows.map((row) => Array.from(row ?? [], extractCellText))
  );
}

/**
 * Build a text preview of the spreadsheet for LLM-based fallback analysis.
 * This is used when deterministic extraction finds 0 items.
 * Returns a text representation or null if the workbook can't be read.
 */
export function buildXlsxPreview(
  buf: Uint8Array,
  requireComplete = false,
  sheets?: XlsxSheets,
): string | null {
  try {
    const MAX_ROWS_PER_SHEET = 500;
    const MAX_COLS = 12;
    const MAX_TOTAL_ROWS = 1500;

    let totalRows = 0;
    const sheetBlocks: string[] = [];

    for (
      const { name, rows } of sheets ?? readXlsxSheets(buf, requireComplete)
    ) {
      if (!requireComplete && totalRows >= MAX_TOTAL_ROWS) break;

      const remaining = MAX_TOTAL_ROWS - totalRows;
      const rowLimit = Math.min(MAX_ROWS_PER_SHEET, remaining);
      const limited = rows
        .slice(0, requireComplete ? rows.length : rowLimit)
        .map((r) =>
          Array.isArray(r) && !requireComplete ? r.slice(0, MAX_COLS) : r
        );
      if (limited.length === 0) continue;

      totalRows += limited.length;
      const previewLines = limited.map((r) => JSON.stringify(r));
      sheetBlocks.push(
        `Sheet "${name}" data (${limited.length} of ${rows.length} rows):\n${
          previewLines.join("\n")
        }`,
      );
    }

    if (sheetBlocks.length === 0) return null;
    return sheetBlocks.join("\n\n");
  } catch (e) {
    console.error("XLSX preview build error", e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Parse an XLSX file from raw bytes into structured transactions.
 *
 * This is the deterministic XLSX parser extracted from analyze-core.ts.
 * It scans all sheets, detects headers, and extracts transactions with
 * full diagnostics.
 *
 * @param bytes Raw file bytes
 * @param callerDate Caller's current date for year inference (YYYY-MM-DD)
 * @param callerCurrency Caller's default currency (ISO 4217)
 * @param config Optional parsing limits
 */
export function parseXlsxFromBytes(
  bytes: Uint8Array,
  callerDate: string,
  callerCurrency: string,
  config: XlsxParseConfig = DEFAULT_XLSX_CONFIG,
): ParseResult {
  const warnings: string[] = [];

  if (bytes.length === 0) {
    return {
      success: false,
      items: [],
      diagnostics: {
        parserPath: "xlsx_deterministic",
        rowsExamined: 0,
        rowsParsed: 0,
        rowsSkipped: 0,
        warnings: [],
      },
      errorCode: "FILE_EMPTY",
      errorMessage: "File is empty",
    };
  }

  // --- Check for legacy XLS format ---
  // XLS files start with the OLE2 Compound Document header: D0 CF 11 E0
  const isLegacyXls = bytes.length >= 4 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0;

  // XLSX files are ZIP archives starting with PK (50 4B)
  const isXlsx = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;

  if (isLegacyXls && !isXlsx) {
    // Attempt to parse with the xlsx library anyway — it has some xls support
    warnings.push(
      "Legacy .xls format detected. Support is limited; consider converting to .xlsx for best results.",
    );
  }

  // --- Parse workbook ---
  // deno-lint-ignore no-explicit-any
  let wb: any;
  try {
    wb = XLSX.read(bytes, { type: "array", cellDates: true, cellNF: true });
  } catch (e) {
    return {
      success: false,
      items: [],
      diagnostics: {
        parserPath: "xlsx_deterministic",
        rowsExamined: 0,
        rowsParsed: 0,
        rowsSkipped: 0,
        warnings,
      },
      errorCode: "XLSX_PARSE_FAILED",
      errorMessage: `Failed to parse workbook: ${
        e instanceof Error ? e.message : String(e)
      }`,
    };
  }

  const sheetNames: string[] = Array.isArray(wb.SheetNames)
    ? wb.SheetNames
    : [];
  if (sheetNames.length === 0) {
    return {
      success: false,
      items: [],
      diagnostics: {
        parserPath: "xlsx_deterministic",
        rowsExamined: 0,
        rowsParsed: 0,
        rowsSkipped: 0,
        sheetNames: [],
        warnings,
      },
      errorCode: "XLSX_NO_SHEETS",
      errorMessage: "Workbook contains no sheets",
    };
  }

  // Preflight every sheet before financial parsing can fall back to AI.
  // A limit error never exposes an apparently successful subset.
  let dataRowCount = 0;
  for (const sheetName of sheetNames) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;
    const rows = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      raw: true,
    }) as unknown[][];
    let startRow = 0;
    for (let i = 0; i < Math.min(rows.length, config.maxHeaderScanRows); i++) {
      if (detectHeaderMap((rows[i] ?? []).map(extractCellText))) {
        startRow = i + 1;
        break;
      }
    }
    const sheetRows = rows.length - startRow;
    dataRowCount += sheetRows;
    if (
      sheetRows > config.maxRowsPerSheet || dataRowCount > config.maxTotalRows
    ) {
      return {
        success: false,
        items: [],
        errorCode: "XLSX_TOO_MANY_ROWS",
        errorMessage:
          `Workbook exceeds the ${config.maxRowsPerSheet} data rows per sheet or ${config.maxTotalRows} total data-row limit. Split it into smaller files; no transactions were imported.`,
        diagnostics: {
          parserPath: "xlsx_deterministic",
          rowsExamined: 0,
          rowsParsed: 0,
          rowsSkipped: 0,
          sheetNames,
          warnings,
          truncated: true,
        },
      };
    }
  }

  // --- Process sheets ---
  const allItems: ParsedTransaction[] = [];
  let totalRowsExamined = 0;
  let totalRowsSkipped = 0;
  let activeSheet: string | undefined;
  let headerRowIndex: number | undefined;
  let detectedHeaders: Record<string, number> | undefined;

  for (const sheetName of sheetNames) {
    if (allItems.length >= config.maxTotalRows) {
      warnings.push(
        `Stopped processing after ${allItems.length} items; remaining sheets skipped`,
      );
      break;
    }

    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;

    // deno-lint-ignore no-explicit-any
    const rows: any[] = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      raw: true,
    });
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const { s: origin } = XLSX.utils.decode_range(sheet["!ref"] ?? "A1");

    // --- Detect header ---
    let columnMap: XlsxColumnMap | null = null;
    let startRow = 0;

    for (let i = 0; i < Math.min(rows.length, config.maxHeaderScanRows); i++) {
      const row = Array.isArray(rows[i]) ? rows[i] : [];
      const rowText = row.map((cell: unknown) => extractCellText(cell));
      const detected = detectHeaderMap(rowText);
      if (detected) {
        columnMap = detected;
        startRow = i + 1;

        // Track first sheet's header info for diagnostics
        if (!activeSheet) {
          activeSheet = sheetName;
          headerRowIndex = i;
          const headers: Record<string, number> = {};
          for (const [field, idx] of Object.entries(detected)) {
            if (idx >= 0) headers[field] = idx;
          }
          if (Object.keys(headers).length > 0) detectedHeaders = headers;
        }
        break;
      }
    }

    if (
      columnMap &&
      Object.values(columnMap).some((index) => index >= config.maxColumns)
    ) {
      throw new Error("SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED");
    }

    // --- Extract transactions ---
    const limit = Math.min(rows.length, startRow + config.maxRowsPerSheet);
    if (rows.length > startRow + config.maxRowsPerSheet) {
      warnings.push(
        `Sheet "${sheetName}" has ${
          rows.length - startRow
        } data rows; only first ${config.maxRowsPerSheet} processed`,
      );
    }

    for (let i = startRow; i < limit; i++) {
      if (allItems.length >= config.maxTotalRows) break;

      totalRowsExamined++;
      const row = Array.isArray(rows[i]) ? rows[i] : [];
      if (row.length === 0) continue;

      const cells = row
        .slice(0, config.maxColumns)
        .map((cell: unknown) => extractCellText(cell));
      const joined = cells.filter(Boolean).join(" | ");
      if (!joined) continue;

      // --- Date ---
      const dateText = columnMap && columnMap.date >= 0
        ? cells[columnMap.date]
        : joined;
      const dateCell = columnMap && columnMap.date >= 0
        ? row[columnMap.date]
        : undefined;
      const rowDate =
        dateCell instanceof Date && Number.isFinite(dateCell.getTime())
          ? dateCell.toISOString().slice(0, 10)
          : parseDateFromText(dateText, callerDate);
      if (!columnMap && !rowDate) {
        totalRowsSkipped++;
        continue;
      }

      // --- Description ---
      const descriptionText = columnMap && columnMap.description >= 0
        ? cells[columnMap.description]
        : stripAmountsAndDates(joined) || joined;

      // --- Currency ---
      // A currency column decides. Without one, or where it is blank, only the
      // cell that gives the amount can state a currency, in its text or format.
      // Words in a description are never read as currency codes.
      const currencyText = columnMap && columnMap.currency >= 0
        ? cells[columnMap.currency]
        : "";
      // --- Amount & Type ---
      let amountValue: number | null = null;
      let type: "expense" | "income" = "expense";
      let amountColumn = -1;

      const debit = columnMap && columnMap.moneyOut >= 0
        ? parseSignedAmountFromCell(row[columnMap.moneyOut])
        : null;
      const credit = columnMap && columnMap.moneyIn >= 0
        ? parseSignedAmountFromCell(row[columnMap.moneyIn])
        : null;
      if (
        (debit?.amount && credit?.amount) ||
        (debit?.amount && debit.isNegative) ||
        (credit?.amount && credit.isNegative)
      ) {
        throw new Error("SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED");
      }
      if (debit && debit.amount > 0) {
        amountValue = debit.amount;
        amountColumn = columnMap!.moneyOut;
        type = "expense";
      } else if (credit && credit.amount > 0) {
        amountValue = credit.amount;
        amountColumn = columnMap!.moneyIn;
        type = "income";
      }

      // A generic amount column has no authoritative direction convention.
      if (amountValue === null && columnMap && columnMap.amount >= 0) {
        const parsed = parseSignedAmountFromCell(rows[i][columnMap.amount]);
        if (parsed) {
          amountValue = parsed.amount;
          amountColumn = columnMap.amount;
          type = inferTypeFromText(joined);
        }
      }

      // Fallback: scan for amount tokens
      if (amountValue === null) {
        const tokens = extractAmountTokens(joined);
        if (tokens.length > 0) {
          amountValue = tokens[0].value;
          type = inferTypeFromText(joined);
        } else {
          // Try raw cell values
          for (const cell of row.slice(0, config.maxColumns)) {
            const parsed = parseSignedAmountFromCell(cell);
            if (parsed) {
              amountValue = parsed.amount;
              type = inferTypeFromText(joined);
              break;
            }
          }
        }
      }

      if (!amountValue || amountValue <= 0) {
        totalRowsSkipped++;
        continue;
      }

      if (!rowDate) throw new Error("SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED");
      const moneyText = amountColumn < 0 ? "" : amountWithFormatText(
        sheet[XLSX.utils.encode_cell({
          r: origin.r + i,
          c: origin.c + amountColumn,
        })],
      ) ?? cells[amountColumn] ?? "";
      const currency = currencyText
        ? parseStructuredCurrency(currencyText, callerCurrency)
        : detectCurrencyFromText(moneyText, callerCurrency) || callerCurrency;

      allItems.push({
        type,
        amount: amountValue,
        currency,
        date: rowDate || callerDate,
        description: descriptionText.trim() || "",
        sourceRowIndex: i,
      });
    }
  }

  return {
    success: true,
    items: allItems,
    diagnostics: {
      parserPath: "xlsx_deterministic",
      rowsExamined: totalRowsExamined,
      rowsParsed: allItems.length,
      rowsSkipped: totalRowsSkipped,
      sheetNames,
      activeSheet,
      headerRowIndex,
      detectedHeaders,
      warnings,
    },
    errorCode: allItems.length === 0 ? "NO_TRANSACTIONS_FOUND" : undefined,
    errorMessage: allItems.length === 0
      ? "No transactions could be extracted from the spreadsheet"
      : undefined,
  };
}
