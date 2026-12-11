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

Deno.test("import: words in a description are never read as a row's currency", () => {
  const rows = [
    ["Date", "Memo", "Debit", "Credit"],
    ["2026-01-04", "TOP UP mobile", "20.00", ""],
    ["2026-01-05", "Bob and Ron - pen shop", "5.00", ""],
    ["2026-01-06", "Try all the mad cup cakes", "", "12.00"],
  ];
  const expected = ["CAD", "CAD", "CAD"];

  const csv = parseCsvFromText(
    rows.map((row) => row.join(",")).join("\n"),
    "2026-04-17",
    "CAD",
  );
  assertEquals(csv.items.map((item) => item.currency), expected);

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet(rows),
    "Statement",
  );
  const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
  const xlsx = parseXlsxFromBytes(new Uint8Array(bytes), "2026-04-17", "CAD");
  assertEquals(xlsx.items.map((item) => item.currency), expected);
});

Deno.test("import: spreadsheet headers match whole labels, never part of a longer one", async () => {
  const { detectHeaderMap } = await import("../shared/import/xlsx.ts");
  // "cr" used to match inside "Description" and "dr" inside "Address".
  assertEquals(detectHeaderMap(["Date", "Description", "Address", "Debit", "Credit"]), {
    date: 0,
    description: 1,
    amount: -1,
    moneyOut: 3,
    moneyIn: 4,
    currency: -1,
  });
  assertEquals(detectHeaderMap(["  DATE ", "Memo", "Dr", "Cr", "Ccy"]), {
    date: 0,
    description: 1,
    amount: -1,
    moneyOut: 2,
    moneyIn: 3,
    currency: 4,
  });
  // Labels that only contain a known word are left for the model to read.
  assertEquals(detectHeaderMap(["Updated", "Paid by", "Currency exchange notes"]), null);
  assertEquals(detectHeaderMap(["日付", "摘要", "出金", "入金"]), null);

  const rows = [
    ["Date", "Description", "Debit", "Credit"],
    ["2026-01-04", "Crédit Agricole card payment", 20, null],
    ["2026-01-05", "Salary", null, 1500],
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Statement");
  const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
  const parsed = parseXlsxFromBytes(new Uint8Array(bytes), "2026-04-17", "EUR");
  assertEquals(
    parsed.items.map((item) => [item.type, item.amount, item.description, item.currency]),
    [
      ["expense", 20, "Crédit Agricole card payment", "EUR"],
      ["income", 1500, "Salary", "EUR"],
    ],
  );

  const csv = parseCsvFromText(
    "Date,Description,Debit,Credit\n2026-01-04,Crédit Agricole card payment,20.00,\n",
    "2026-04-17",
    "EUR",
  );
  assertEquals(csv.items.map((item) => [item.type, item.amount]), [["expense", 20]]);
});
