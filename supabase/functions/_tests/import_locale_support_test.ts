import {
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import * as XLSX from "https://esm.sh/xlsx@0.18.5?no-dts";

import { parseCsvFromText } from "../shared/import/csv.ts";
import {
  detectCurrencyFromText,
  parseDateFromText,
} from "../shared/import/types.ts";
import { parseXlsxFromBytes } from "../shared/import/xlsx.ts";

// Regional date orders and localized statement formats are no longer guessed
// deterministically; they are handed to semantic extraction instead.
const RUSSIAN_STATEMENT = [
  ["Дата проводки", "Описание", "Сумма в валюте счета"],
  ["04.01.2026", "Операция по карте", "−1 110,00 RUR"],
  ["07.01.2026", "Поступление перевода", "500,00 RUR"],
];

Deno.test("import locale: a dotted numeric date is not guessed as day-first or month-first", () => {
  assertThrows(
    () => parseDateFromText("04.01.2026", "2026-04-17"),
    Error,
    "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED",
  );
  assertEquals(parseDateFromText("2026-01-04", "2026-04-17"), "2026-01-04");
});

Deno.test("import locale: a localized CSV statement is handed to semantic extraction", () => {
  const csv = RUSSIAN_STATEMENT.map((row) => row.join(";")).join("\n");
  assertThrows(
    () => parseCsvFromText(csv, "2026-04-17", "USD"),
    Error,
    "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED",
  );
});

Deno.test("import locale: a localized XLSX statement is handed to semantic extraction", () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet(RUSSIAN_STATEMENT),
    "Statement",
  );
  const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
  assertThrows(
    () => parseXlsxFromBytes(new Uint8Array(bytes), "2026-04-17", "USD"),
    Error,
    "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED",
  );
});

Deno.test("import locale: Russian currency aliases normalize to RUB", () => {
  assertEquals(detectCurrencyFromText("1 110,00 RUR", "USD"), "RUB");
  assertEquals(detectCurrencyFromText("1 110,00 ₽", "USD"), "RUB");
});

Deno.test("import locale: currency detection handles lowercase ISO codes", () => {
  assertEquals(detectCurrencyFromText("coffee 4.20 eur", "USD"), "EUR");
  assertEquals(detectCurrencyFromText("salary 2000 gbp", "USD"), "GBP");
  assertEquals(detectCurrencyFromText("refund 10.00 usd", "EUR"), "USD");
});

Deno.test(
  "import locale: currency detection supports broader symbols from shared mapping",
  () => {
    assertEquals(detectCurrencyFromText("transfer 80.00 ₱", "USD"), "PHP");
    assertEquals(detectCurrencyFromText("paid 900.00 RON", "USD"), "RON");
    assertEquals(detectCurrencyFromText("purchase 21.00 BZ$", "USD"), "BZD");
  },
);
