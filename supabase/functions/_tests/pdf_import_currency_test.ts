/// <reference lib="deno.ns" />

// A PDF import where neither the document nor the user names a currency.
// Owner rule: currency comes only from explicit evidence, never USD by
// default. Such rows are returned without a currency, or with the sign the
// document writes ("$"), and the apps send both to review. A currency the
// user chose, or saved, keeps working as before.

import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import * as XLSX from "https://esm.sh/xlsx@0.18.5?no-dts";
import { encodeBase64 } from "https://deno.land/std@0.224.0/encoding/base64.ts";
import {
  parseTransactionsJsonToItems,
  runAnalyzeExpense,
} from "../shared/analyze-core.ts";
import { readStatedCurrency } from "../shared/extracted-currency.ts";
import { buildXlsxPreview, parseXlsxFromBytes } from "../shared/import/xlsx.ts";
import { normalizePdfAnalysisResult } from "../shared/pdf-analysis/ai/parser.ts";
import {
  buildPdfSystemPrompt,
  buildPdfUserPrompt,
} from "../shared/pdf-analysis/ai/prompts.ts";
import {
  findImportCurrency,
  loadUserCurrency,
} from "../shared/user-preferred-currency.ts";

Deno.test("only a currency the document names is a row's currency, in any language", () => {
  const read = (
    currency: string,
    source: string | undefined,
    evidence?: string,
    sourceText?: string,
    symbol?: string,
  ) => {
    const result = readStatedCurrency({ currency, source, evidence, symbol, sourceText, amount: 5 });
    return result.resolved ? result.currency : `review:${result.written}`;
  };
  // Named: quoted from the text, or from a scan that has no text.
  for (
    const [code, quote, text] of [
      ["EUR", "Währung: EUR", "Kontoauszug Währung: EUR 12.12. Miete 5,00"],
      ["USD", "Currency: USD", "Statement Currency: USD Coffee $5.00"],
      ["RUB", "российских рублей", "Кофе 5,00 российских рублей"],
      ["USD", "5,00 US-Dollar", "Kaffee 5,00 US-Dollar"],
      ["CZK", "Káva 120 Kč", "Káva 120 Kč"],
      ["MAD", "٥ د.م.", "قهوة ٥ د.م."],
      ["JPY", "円", "ご利用明細 コーヒー 500円"],
      ["AED", "درهم إماراتي", "كشف حساب درهم إماراتي قهوة ٥"],
      ["EUR", "€", "Café 5,00 €"],
      ["CAD", "CA$", "Coffee CA$5.00"],
      ["CNY", "人民币", undefined],
      ["USD", "US dollars", undefined],
    ] as const
  ) assertEquals(read(code, "stated", quote, text), code, quote);
  // A quote that is in the document but does not name the currency proves
  // nothing, however sure the model is.
  for (
    const [code, quote] of [
      ["USD", "Chase Bank"], ["USD", "Coffee"], ["USD", "amounts in dollars"], ["MXN", "pesos"],
      ["RUB", "рублей"], ["CNY", "元"], ["USD", "Canadian dollars"], ["EUR", "Europa"], ["DZD", "da Mario"],
    ] as const
  ) {
    for (const text of [`${quote} 5.00`, undefined]) {
      assertEquals(read(code, "stated", quote, text), quote === "元" ? "review:元" : "review:", quote);
      assertEquals(read(code, "stated", quote, text, "$").slice(0, 7), "review:", quote);
    }
  }
  // Nor does a code elsewhere, when the row itself shows only a shared sign.
  assertEquals(read("USD", "stated", "$5.00", "Coffee $5.00. Reference rate 1 USD = 1.36"), "review:$");

  // Nor an exchange rate, quoted or not, or a code beside a shared sign.
  const rate = "Bakery 7.00. Reference rate 1 USD = 1.36 CAD";
  for (const quote of [undefined, "1 USD = 1.36 CAD"]) assertEquals(read("USD", "stated", quote, rate), "review:");
  assertEquals(read("USD", "stated", undefined, "Bakery 7.00. Fee 1 USD. Coffee $5.00"), "review:");
  assertEquals(read("TRY", "stated", "try our cafe", "try our cafe 5.00"), "review:");
  // The sign the document shows is kept for the user, when it does show it.
  assertEquals(read("KRW", "stated", undefined, "커피 ₩5,000", "₩"), "review:₩");
  assertEquals(read("KRW", "stated", undefined, "커피 5,000", "₩"), "review:");
  assertEquals(read("USD", "unresolved", undefined, undefined, "USD"), "review:");

  // No quote: the code itself stands in the text.
  assertEquals(read("GBP", "stated", undefined, "All amounts in GBP"), "GBP");
  assertEquals(read("GBP", undefined, undefined, "All amounts in GBP"), "GBP");
  // A model that puts the notation where the code belongs.
  assertEquals(read("US$", "stated", undefined, "Coffee US$5.00"), "USD");

  // Not named: a sign several currencies share, whatever the model made of it.
  for (
    const [code, sign, text] of [
      ["USD", "$", "Coffee $5.00"],
      ["CAD", "$", "Coffee $5.00"],
      ["JPY", "¥", "咖啡 ¥5.00"],
      ["USD", "$", undefined],
    ] as const
  ) {
    assertEquals(read(code, "stated", sign, text), `review:${sign}`);
    assertEquals(read(code, "stated", `${sign}5.00`, text), `review:${sign}`);
    assertEquals(read(code, "unresolved", undefined, text, sign), `review:${sign}`);
    assertEquals(read(sign, "stated", undefined, text), `review:${sign}`);
  }
  assertEquals(read("USD", "stated", "Total $5.00", "Total $5.00"), "review:$");
  // Nothing, a guess, a default, or a quote the document does not have.
  assertEquals(read("", "unresolved", undefined, "Coffee 5.00"), "review:");
  assertEquals(read("USD", undefined, undefined, "Coffee 5.00"), "review:");
  assertEquals(read("USD", "default", undefined, "1 USD fee. Coffee 5.00"), "review:");
  assertEquals(read("GBP", "inferred", "London", "London Coffee 5.00 GBP"), "review:");
  assertEquals(read("EUR", "stated", "Euro", "Kaffee 5,00"), "review:");
  assertEquals(read("USD", "stated", undefined, "AUSDEHNUNG 5.00"), "review:");
  // A currency Moneko cannot record is shown as the document has it.
  assertEquals(read("XYZ", "stated", "XYZ", "Coffee XYZ 5.00"), "review:XYZ");
});

Deno.test("a document-wide currency the model lists still needs to stand in the document", () => {
  const parse = (rawText: string) => {
    const [item] = normalizePdfAnalysisResult({
      confidence: 1,
      items: [{ type: "expense", amount: 5, date: "2026-12-01" }],
      metadata: { currencies_detected: ["USD"] },
    }, { extractionStrategy: "native", pageCount: 1, rawText }).items;
    return readStatedCurrency({
      currency: item.currency,
      source: item.currencySource,
      symbol: item.currencySymbol,
      evidence: item.currencyEvidence,
      sourceText: rawText,
    });
  };
  assertEquals(parse("Coffee 5.00"), { resolved: false, written: "" });
  assertEquals(parse("Account currency USD Coffee 5.00"), { resolved: true, currency: "USD" });
});

Deno.test("the model is told that nobody chose a currency; with one, the prompts are unchanged", () => {
  const context = {
    callerDate: "2026-12-01",
    expenseCategories: ["other"],
    incomeCategories: ["salary"],
  };
  const content = { pageCount: 1, extractionStrategy: "native", text: "x" };
  const none = { ...context, callerCurrency: null };
  assertEquals(buildPdfUserPrompt(content, none).includes("Caller currency: none chosen"), true);
  assertEquals(buildPdfSystemPrompt(none).includes("The user has chosen no currency"), true);
  assertEquals(buildPdfSystemPrompt(none).includes('"currencyEvidence":"string"'), true);
  const chosen = { ...context, callerCurrency: "EUR" };
  assertEquals(buildPdfUserPrompt(content, chosen).includes("Caller currency: EUR"), true);
  assertEquals(buildPdfSystemPrompt(chosen).includes("currencyEvidence"), false);
  assertEquals(buildPdfSystemPrompt(chosen).includes("chosen no currency"), false);
});

Deno.test("an import is read in the chosen currency, else the saved one, else none", async () => {
  const client = (preferred: string | null, error: unknown = null) => {
    // deno-lint-ignore no-explicit-any
    const query: any = {
      select: () => query,
      eq: () => query,
      not: () => query,
      order: () => query,
      limit: () => query,
      maybeSingle: () =>
        Promise.resolve({ data: preferred && { preferred_currency: preferred }, error }),
    };
    return { from: () => query };
  };
  const find = (chosenCurrency: unknown, preferred: string | null, error?: unknown) =>
    findImportCurrency({ supabase: client(preferred, error), userId: "u", chosenCurrency });
  assertEquals(await find("eur", "USD"), "EUR");
  assertEquals(await find(undefined, "PHP"), "PHP");
  assertEquals(await find(undefined, null), null);
  assertEquals(await find("", null), null);
  assertEquals(await find("ZZZ", null), null);
  assertEquals(await find(undefined, "PHP", { message: "down" }), null);
  // Everything that is not a PDF import keeps its default.
  const load = (fallbackCurrency: string | undefined, preferred: string | null) =>
    loadUserCurrency({ supabase: client(preferred), userId: "u", fallbackCurrency });
  assertEquals(await load(undefined, null), { currency: "USD", isFallback: true });
  assertEquals(await load("EUR", null), { currency: "EUR", isFallback: true });
  assertEquals(await load("EUR", "PHP"), { currency: "PHP", isFallback: false });
});

Deno.test("the text fallback of a PDF follows the same rule", () => {
  const read = (rows: Array<Record<string, unknown>>, text: string) =>
    parseTransactionsJsonToItems(
      JSON.stringify({ transactions: rows.map((row) => ({ type: "expense", date: "2026-12-01", description: "x", ...row })) }),
      null,
      "2026-12-16",
      text,
    ).map((item) => [item.currency, item.needsReview === true]);
  assertEquals(
    read([
      { amount: 5, currency: "USD", currencySource: "default" },
      { amount: 7, currency: "CAD", currencySource: "stated", currencyEvidence: "$7.00" },
      { amount: 9, currency: "EUR", currencySource: "stated", currencyEvidence: "9.00 EUR" },
    ], "Coffee 5.00 Bakery $7.00 Hotel 9.00 EUR"),
    [["", true], ["$", true], ["EUR", false]],
  );
});

/** A one-page PDF with [lines]. This runtime extracts no text from it (no PDF
 * worker), so its analysis is that of a scan; text is covered above and below. */
function pdf(lines: string[]) {
  const stream = `BT /F1 10 Tf 12 TL 40 780 Td ${
    lines.map((line) => `(${line}) Tj T*`).join(" ")
  } ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const at = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${
    offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")
  }trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return encodeBase64(new TextEncoder().encode(body));
}

const FILLER = Array.from({ length: 6 }, (_, index) =>
  `Synthetic statement line ${index + 1} without any amounts, only words to read.`);

/** The whole analysis of a document, with the model's answer scripted. */
async function analyze(params: {
  lines?: string[];
  /** Instead of a PDF with [lines]. */
  file?: { filename: string; contentType: string; data: string };
  items: Array<Record<string, unknown>>;
  importCurrency?: string | null;
  currency?: string;
  body?: Record<string, unknown>;
  /** Instead of [items]: how the model fails. */
  modelFailure?: () => Response | Promise<Response>;
  /** The time the request has. Its failure is returned with the text. */
  timeLimitMs?: number;
}) {
  const origin = "http://host.docker.internal:9";
  const env: Record<string, string> = {
    SUPABASE_URL: "http://kong:8000",
    MONEKO_LOCAL_AI_STUB_URL: origin,
    GOOGLE_CLOUD_SERVICE_ACCOUNT: JSON.stringify({ project_id: "synthetic" }),
  };
  const previous = Object.keys(env).map((key) => [key, Deno.env.get(key)] as const);
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (params.modelFailure && request.url.includes("generateContent")) return params.modelFailure();
    const prompt = await request.text();
    const items = params.items.map((item) => ({ type: "expense", category: "other", date: "2026-12-01",
      description: "Synthetic", merchant: "Synthetic", ...item }));
    // The document analysis, the text fallback, the tool a spreadsheet's
    // rows come back through, and nothing for the calls after them.
    const part = prompt.includes("universal PDF document analysis engine")
      ? { text: JSON.stringify({ document_type: "receipt", language: "en", confidence: 0.95, summary: "", data: {},
          anomalies: [], items, metadata: { currencies_detected: [] } }) }
      : prompt.includes("extraction engine for bank statements")
      ? { text: JSON.stringify({ transactions: items }) }
      : prompt.includes("functionCallingConfig") && prompt.includes("Caller Currency:")
      ? { functionCall: { name: "add_transactions", args: { items } } }
      : { text: "{}" };
    return new Response(
      JSON.stringify(!request.url.includes("generateContent") ? null : {
        candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  try {
    const result = await runAnalyzeExpense(
      {
        userId: "11111111-1111-4111-8111-111111111111",
        date: "2026-12-16",
        currency: params.currency,
        attachments: [params.file ?? { filename: "statement.pdf", contentType: "application/pdf", data: pdf([...FILLER, ...params.lines ?? []]) }],
        ...params.body,
      },
      "test-key",
      undefined,
      { deadlineAt: Date.now() + (params.timeLimitMs ?? 60_000),
        ...("importCurrency" in params ? { importCurrency: params.importCurrency } : {}) },
    );
    return result.success
      ? (result.items ?? []).map((item) => [item.amount, item.currency, item.currencySymbol, item.needsReview === true])
      : [result.code, result.status, ...(params.timeLimitMs ? [result.error] : [])];
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

Deno.test({
  name: "a PDF naming no currency, with none chosen, is returned without one; nothing becomes USD",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const lines = ["Coffee $5.00", "Bakery 7.00", "Hotel EUR 90.00"];
    const items = [
      { amount: 5, currency: "USD", currencySource: "stated", currencySymbol: "$" },
      { amount: 7, currency: "", currencySource: "unresolved" },
      { amount: 90, currency: "EUR", currencySource: "stated", currencyEvidence: "EUR 90.00" },
    ];
    const rows = await analyze({ lines, items, importCurrency: null }) as unknown[][];
    assertEquals(rows.map((row) => row.slice(0, 3)), [[5, "$", "$"], [7, "", ""], [90, "EUR", "€"]]);
    assertEquals(rows.slice(0, 2).map((row) => row[3]), [true, true]);

    // The background import saves by itself: it is refused as a whole.
    assertEquals(
      await analyze({ lines, items, importCurrency: null, body: { fileImportJobId: "job" } }),
      ["PDF_REVIEW_REQUIRED", 422],
    );
  },
});

Deno.test({
  name: "a chosen import currency still gives rows that state none their currency",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const lines = ["Bakery 7.00", "Coffee $5.00"];
    const items = [{ amount: 7, currency: "" }, { amount: 5, currency: "$" }];
    const currencies = async (params: { importCurrency?: string; currency?: string }) =>
      (await analyze({ lines, items, ...params }) as unknown[][]).map((row) => row[1]);
    // The import's currency, not the saved one in `currency`.
    assertEquals(await currencies({ importCurrency: "CAD", currency: "PHP" }), ["CAD", "CAD"]);
    // The bots and email import pass theirs as before.
    assertEquals(await currencies({ currency: "CAD" }), ["CAD", "CAD"]);
    // "$" is not how euros are written: the document is refused, as before.
    assertEquals(await analyze({ lines, items, importCurrency: "EUR" }), ["CURRENCY_UNRESOLVED", 422]);
    assertEquals(
      await analyze({ lines, items: [{ amount: 7, currency: "" }], importCurrency: "EUR", body: { fileImportJobId: "job" } })
        .then((rows) => (rows as unknown[][]).map((row) => row[1])),
      ["EUR"],
    );
  },
});

Deno.test({
  name: "a CSV or Excel file follows the same rule",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const csv = (rows: string[][]) => ({
      filename: "a.csv", contentType: "text/csv", data: encodeBase64(rows.map((row) => row.join(",")).join("\n")),
    });
    const xlsx = (rows: string[][]) => {
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Sheet");
      return { filename: "a.xlsx", contentType: "application/octet-stream",
        data: encodeBase64(new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }))) };
    };
    const column = [["Date", "Description", "Debit", "Currency"], ["2026-12-01", "Hotel", "90.00", "EUR"], ["2026-12-01", "Bakery", "7.00", ""]];
    const none = [["Date", "Description", "Debit"], ["2026-12-01", "Bakery", "7.00"]];
    const sign = [["Date", "Description", "Debit"], ["2026-12-01", "Coffee", "$5.00"]];
    // What a model that guesses makes of the "$".
    const items = [{ amount: 5, currency: "USD", currencySource: "stated", currencySymbol: "$" }];
    for (const file of [csv, xlsx]) {
      const read = (rows: string[][], currency: { importCurrency?: string | null; currency?: string }) =>
        analyze({ file: file(rows), items, ...currency });
      // (The first row's flag is about its category.)
      assertEquals(await read(column, { importCurrency: null }), [[90, "EUR", "€", true], [7, "", "", true]]);
      assertEquals(await read(none, { importCurrency: null }), [[7, "", "", true]]);
      assertEquals(await read(sign, { importCurrency: null }), [[5, "$", "$", true]]);
      // A chosen currency still gives such rows theirs, or refuses the file.
      const codes = async (rows: string[][], currency: Parameters<typeof read>[1]) =>
        (await read(rows, currency) as unknown[][]).map((row) => row[1]);
      assertEquals(await codes(column, { importCurrency: "CAD" }), ["EUR", "CAD"]);
      assertEquals(await codes(none, { importCurrency: "CAD", currency: "PHP" }), ["CAD"]);
      // Everything that does not ask for it is read as before.
      assertEquals(await codes(none, {}), ["USD"]);
      assertEquals(await codes(none, { currency: "PHP" }), ["PHP"]);
    }
  },
});

// Excel stores a currency as the cell's number format; the value is a number.
const formatted = (rows: Array<[number, string, string?]>, origin = "A1") => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Date", "Description", "Debit", "Currency"],
    ...rows.map(([amount, , column]) => ["2026-12-01", "Coffee", amount, column ?? null]),
  ], { origin });
  const { r: top, c: left } = XLSX.utils.decode_cell(origin);
  // The range Excel stores begins where the table does.
  sheet["!ref"] = `${origin}:${XLSX.utils.encode_cell({ r: top + rows.length, c: left + 3 })}`;
  rows.forEach(([, format], row) => sheet[XLSX.utils.encode_cell({ r: top + row + 1, c: left + 2 })].z = format);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Sheet");
  return new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }));
};

Deno.test("a currency that is only an Excel cell format is read as if written in the cell", () => {
  const read = (format: string, chosen: string, amount = 5, column?: string) =>
    parseXlsxFromBytes(formatted([[amount, format, column]]), "2026-12-16", chosen).items.map((item) => [item.amount, item.currency]);
  const accounting = '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)';
  // One currency's sign or code is that currency, whatever was chosen.
  for (const format of ["#,##0.00\\ [$€-407]", '#,##0.00\\ "€"']) assertEquals(read(format, "USD"), [[5, "EUR"]], format);
  for (const format of ["[$USD]\\ #,##0.00", "#,##0.00\\ [$USD-409]"]) assertEquals(read(format, "EUR"), [[5, "USD"]], format);
  // A shared sign is the chosen currency only when that is written with it.
  for (const format of ['"$"#,##0.00', "[$$-409]#,##0.00", accounting]) {
    assertEquals(read(format, "CAD", 5.25), [[5.25, "CAD"]], format);
    for (const chosen of ["EUR", ""]) assertThrows(() => read(format, chosen), Error, "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED");
  }
  assertEquals(read('#,##0.00\\ "kr"', "SEK"), [[5, "SEK"]]);
  assertThrows(() => read("#,##0.00\\ [$kr-41D]", "EUR"), Error, "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED");
  // Nor is a sign, code or currency not known here ever the chosen one.
  for (const format of ["£#,##0.00", "¥#,##0", "#,##0.00 [$лв.-402]", '#,##0.00\\ "лв."', "[$KWD] #,##0.000", '"QAR" 0.00', "[$B/.-180A] 0.00"]) {
    assertThrows(() => read(format, "EUR"), Error, "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED", format);
  }
  for (const [format, currency] of [["₹#,##0.00", "INR"], ["#,##0.00 zł", "PLN"], ["R$ #,##0.00", "BRL"], ['"Total USD:" 0.00', "USD"]]) {
    assertEquals(read(format, "EUR"), [[5, currency]], format);
  }
  // A locale tag names no currency, nor does a plain number format.
  for (const format of ["[$-409]#,##0.00", "#,##0.00", "0.00E+00", "General", "0%", "[Red]0.00", "#,##0.00_);[Red](#,##0.00)"]) {
    assertEquals(read(format, "EUR"), [[5, "EUR"]], format);
  }
  // Wherever the table starts, and only from the cell that gives the amount.
  assertEquals(parseXlsxFromBytes(formatted([[5, "0.00"], [6, "[$USD] 0.00"]], "C5"), "2026-12-16", "EUR").items.map((item) => item.currency), ["EUR", "USD"]);
  const two = XLSX.utils.aoa_to_sheet([["Date", "Description", "Debit", "Credit"], ["2026-12-01", "Refund", 0, 6]]);
  two.C2.z = "[$€-407] 0.00";
  two.D2.z = "[$USD] 0.00";
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, two, "Sheet");
  const credit = parseXlsxFromBytes(new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" })), "2026-12-16", "EUR");
  assertEquals(credit.items.map((item) => [item.type, item.amount, item.currency]), [["income", 6, "USD"]]);
  // The row's own currency column still decides.
  assertEquals(read('"$"#,##0.00', "PHP", 5, "EUR"), [[5, "EUR"]]);
  assertEquals(
    buildXlsxPreview(formatted([[5.25, '"$"#,##0.00'], [6, "[$-409]#,##0.00"], [7, "#,##0.00\\ [$€-407]"], [-8, '"£"0.00;(0.00)']]), true)!.split("\n").slice(2),
    ['["2026-12-01","Coffee","$ 5.25"]', '["2026-12-01","Coffee",6]', '["2026-12-01","Coffee","€ 7"]', '["2026-12-01","Coffee","£ -8"]'],
  );
});

Deno.test({
  name: "a Home Excel file with a \"$\" cell format never becomes EUR",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const file = { filename: "a.xlsx", contentType: "application/octet-stream", data: encodeBase64(formatted([[5, '"$"#,##0.00']])) };
    const items = [{ amount: 5, currency: "USD", currencySource: "stated", currencySymbol: "$" }];
    const read = (importCurrency: string | null) => analyze({ file, items, importCurrency });
    assertEquals(await read("EUR"), ["CURRENCY_UNRESOLVED", 422]);
    assertEquals((await read("CAD") as unknown[][]).map((row) => row.slice(0, 2)), [[5, "CAD"]]);
    assertEquals(await read(null), [[5, "$", "$", true]]);
  },
});

Deno.test({
  name: "a currency that contradicts the file's own currency column is never saved as read",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // The model reads the user's yen for the row the column gives in won.
    const items = [
      { amount: 1200, currency: "JPY", currencySource: "stated" },
      { amount: 5000, currency: "JPY", currencySource: "stated", currencyEvidence: "金額（円）" },
    ];
    const rows = [["日付", "内容", "金額（円）", "通貨"], ["2026-12-29", "コンビニ", "1200", "JPY"], ["2026-12-28", "지하철", "5000", "KRW"]];
    for (const file of [csvFile(rows), xlsxFile(rows)]) {
      for (const importCurrency of ["JPY", undefined]) {
        assertEquals(await analyze({ file, items, currency: "JPY", ...(importCurrency ? { importCurrency } : {}) }), ["CURRENCY_UNRESOLVED", 422]);
      }
      assertEquals(await analyze({ file, items, importCurrency: null, body: { fileImportJobId: "job" } }), ["PDF_REVIEW_REQUIRED", 422]);
      const asked = await analyze({ file, items, importCurrency: null }) as unknown[][];
      assertEquals(asked.map((row) => row.slice(0, 2)), [[1200, "JPY"], [5000, ""]]);
    }
    // Beside a second amount the column may be about that one.
    const abroad = csvFile([
      ["Datum", "Text", "Betrag", "Ursprünglicher Betrag", "Ursprüngliche Währung"],
      ["2026-12-29", "Hotel", "120.00", "135.00", "USD"], ["2026-12-28", "Taxi", "25.00", "27.00", "USD"],
    ]);
    const paid = [120, 25].map((amount) => ({ amount, currency: "EUR", currencySource: "stated" }));
    const read = await analyze({ file: abroad, items: paid, currency: "EUR" }) as unknown[][];
    assertEquals(read.map((row) => [row[0], row[1], row[3]]), [[120, "EUR", true], [25, "EUR", true]]);
  },
});

/** An export whose titles hold letters some currencies are written with. */
const EXPORT = [
  ["Date", "Title", "Amount", "Type", "Category", "Currency"],
  ["2026-12-29", "Tim Hortons #1234", "45.00", "Expense", "Coffee", "CAD"],
  ["2026-12-27", "Boutique FR 17", "141.22", "Expense", "Shopping", "CAD"],
  ["2026-12-17", "L'Occitane R17", "17.00", "Expense", "Beauty", "CAD"],
];
const csvFile = (rows: unknown[][]) => ({
  filename: "a.csv", contentType: "text/csv",
  data: encodeBase64(new TextEncoder().encode(rows.map((row) => row.join(",")).join("\n"))),
});
const xlsxFile = (rows: unknown[][]) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows.map((row, at) => row.map((cell, column) =>
    at > 0 && column === 2 ? Number(cell) : cell))), "Sheet");
  return { filename: "a.xlsx", contentType: "application/octet-stream",
    data: encodeBase64(new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }))) };
};

Deno.test({
  name: "a CSV or Excel file in the user's own currency is never refused for the words in its titles",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const amounts = [45, 141.22, 17];
    const inCad = amounts.map((amount) => [amount, "CAD"]);
    const read = async (params: Parameters<typeof analyze>[0]) =>
      (await analyze(params) as unknown[]).map((row) => Array.isArray(row) ? row.slice(0, 2) : row);
    const without = EXPORT.map((row) => row.slice(0, 5));
    for (const file of [csvFile, xlsxFile]) {
      // However the model reports the currency the column states.
      for (const claim of [
        { currency: "CAD", currencySource: "stated" }, { currency: "CAD", currencySource: "default" },
        { currency: "$", currencySource: "default" }, { currency: "", currencySource: "unresolved" },
        { currency: "CAD$", currencySource: "stated" }, { currency: "USD", currencySource: "inferred" },
      ]) {
        const items = amounts.map((amount) => ({ amount, ...claim }));
        for (const importCurrency of ["CAD", "USD"]) {
          assertEquals(await read({ file: file(EXPORT), items, importCurrency }), inCad, JSON.stringify([claim, importCurrency]));
        }
        // Saved without anyone looking: only what the model read as well.
        const unattended = await analyze({ file: file(EXPORT), items, importCurrency: null }) as unknown[][];
        assertEquals(unattended.map((row) => row[1] === "CAD"), amounts.map(() => claim.currency === "CAD"), JSON.stringify(claim));
        assertEquals(unattended.every((row) => row[1] === "CAD" || row[3] === true), true, JSON.stringify(claim));
      }
      // Without a currency column the titles still say nothing about it.
      const items = amounts.map((amount) => ({ amount, currency: "CAD", currencySource: "default" }));
      assertEquals(await read({ file: file(without), items, importCurrency: "CAD" }), inCad);
    }
    // A marker beside the amount, or in a column of its own, still counts.
    const items = [{ amount: 45, currency: "CAD", currencySource: "default" }];
    for (const row of [["2026-12-29", "Kaffe", "kr 45.00"], ["2026-12-29", "Kaffe", "45.00", "kr"], ["2026-12-29", "Kaffe kr 45.00", ""]]) {
      assertEquals(await read({ file: csvFile([["Dato", "Tekst", "Beløb", ""], row]), items, importCurrency: "CAD" }), ["CURRENCY_UNRESOLVED", 422], row.join());
    }
  },
});

const refused = (status: number, message: string) => () =>
  new Response(JSON.stringify({ error: { code: status, message } }), { status });
for (
  const [failure, modelFailure] of [
    ["is down", refused(503, "The service is currently unavailable.")],
    ["is overloaded", refused(429, "Resource exhausted. Please try again later.")],
    ["cannot be reached", () => {
      throw new TypeError("error sending request for url (https://aiplatform.googleapis.com/)");
    }],
  ] as const
) {
  Deno.test({
    name: `a PDF is neither "needs review" nor "unreadable" when the AI ${failure}: it is tried again later`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const outage = ["AI_TEMPORARILY_UNAVAILABLE", 503];
      assertEquals(await analyze({ items: [], modelFailure, body: { fileImportJobId: "job" } }), outage, "in the background import");
      assertEquals(await analyze({ items: [], modelFailure }), outage, "by email, in a chat or in the app");
    },
  });
}

Deno.test({
  name: "a scan that takes all the time of the request gets its answer; only the background import tries it again",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const slow = { items: [], modelFailure: () => new Promise<Response>(() => {}), timeLimitMs: 1_500 };
    // Email import tries failures again by their status and text: not this one.
    assertEquals(await analyze(slow), ["PDF_PARSE_FAILED", 400, "analysis_failed"]);
    const [code, status] = await analyze({ ...slow, body: { fileImportJobId: "job" } });
    assertEquals([code, status], ["AI_TEMPORARILY_UNAVAILABLE", 503]);
  },
});

Deno.test({
  name: "a PDF the model refuses is still the user's to review",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const modelFailure = refused(400, "The document has no pages.");
    assertEquals(await analyze({ items: [], modelFailure, body: { fileImportJobId: "job" } }), ["PDF_REVIEW_REQUIRED", 422]);
    assertEquals(await analyze({ items: [], modelFailure }), ["PDF_PARSE_FAILED", 400]);
  },
});
