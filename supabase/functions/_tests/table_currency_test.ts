import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type ExtractedCurrencyInput,
  readExtractedCurrency,
  readStatedCurrency,
} from "../shared/extracted-currency.ts";
import { readTableCurrency } from "../shared/import/table-currency.ts";

type Claim = Omit<ExtractedCurrencyInput, "callerCurrency">;

/**
 * What a row is saved in, by what the model says of it: a currency, one the
 * user has to confirm ("CAD?"), or null when it is refused or left open.
 * `part` is the part of a long file the model read the row in.
 */
const read = (rows: string[][], callerCurrency: string | null, claim: Claim, part = rows) => {
  const table = readTableCurrency([rows], callerCurrency);
  const sourceText = part.map((row) => row.join(",")).join("\n");
  const reading = callerCurrency === null
    ? readStatedCurrency({ sourceText, table, ...claim })
    : readExtractedCurrency({ callerCurrency, sourceText, table, ...claim });
  if (!reading.resolved) return null;
  return reading.currency + (table.needsReview(claim, reading.currency) ? "?" : "");
};
const stated = (amount: number, currency: string, evidence?: string): Claim => ({ amount, currency, source: "stated", evidence });
const byDefault = (amount: number, currency: string): Claim => ({ amount, currency, source: "default" });
const unresolved = (amount: number): Claim => ({ amount, currency: "", source: "unresolved" });

Deno.test("a currency column decides in any language and position, whatever the model says", () => {
  for (const [rows, amount, currency] of [
    [[["Datum", "Betrag", "Währung"], ["29.12.2026", "1.234,56", "EUR"], ["28.12.2026", "9,90", "EUR"]], 1234.56, "EUR"],
    [[["通貨", "日付", "金額"], ["JPY", "2026/12/29", "1200"], ["JPY", "2026/12/28", "500"]], 1200, "JPY"],
    [[["مبلغ", "العملة"], ["١٢٫٥٠", "SAR"], ["٣٫٠٠", "SAR"]], 12.5, "SAR"],
    [[["तारीख", "राशि", "मुद्रा"], ["29/12/2026", "1,25,000.00", "INR"], ["28/12/2026", "90", "INR"]], 125000, "INR"],
  ] as const) {
    const table = rows.map((row) => [...row]);
    assertEquals(read(table, "CAD", stated(amount, currency)), currency);
    // Neither the user's currency nor what the model read: the user confirms it.
    for (const claim of [byDefault(amount, "CAD"), { amount, currency: "CAD", source: "inferred" }, { amount, currency: "$", source: "default" }, unresolved(amount)]) {
      assertEquals(read(table, "CAD", claim), `${currency}?`, JSON.stringify(claim));
    }
    // When nobody chose a currency, it only confirms the model's reading.
    assertEquals(read(table, null, stated(amount, currency)), currency);
    assertEquals(read(table, null, unresolved(amount)), null);
  }
});

Deno.test("the user's own currency in the column leaves no room for one the file does not name", () => {
  const rows = [["Date", "Title", "Amount", "Type", "Currency"], ["2026-12-29", "Boutique R17", "17.00", "Expense", "CAD"], ["2026-12-28", "FR 17", "9.00", "Expense", "CAD"]];
  const claims = [
    stated(17, "CAD"), byDefault(17, "CAD"), unresolved(17), stated(17, "CAD$"), stated(17, "USD"), byDefault(17, "USD"),
    stated(17, "ZAR", "R17"), { amount: 17, currency: "ZAR", source: "inferred", symbol: "R", evidence: "R17" }, stated(9, "CHF", "FR 17"),
  ];
  // Nor do a total, a note or a suffix beside the amounts change that.
  for (const more of [[], [["Total", "2 rows"]], [["Total", "", "26.00"]], [["Exported 270 rows on 29 Dec 2026"]]]) {
    for (const claim of claims) assertEquals(read([...rows, ...more], "CAD", claim), "CAD", JSON.stringify([more, claim]));
  }
  const suffixed = rows.map((row, at) => at === 0 ? row : [row[0], row[1], `${row[2]} DR`, row[3], row[4]]);
  for (const claim of claims) assertEquals(read(suffixed, "CAD", claim), "CAD", JSON.stringify(claim));
});

Deno.test("of several currencies a row has its own", () => {
  const rows = [["Date", "Title", "Amount", "Currency"], ["2026-12-29", "A", "5.00", "CAD"], ["2026-12-28", "B", "6.00", "USD"], ["2026-12-27", "C", "7.00", "CAD"], ["2026-12-26", "D", "7.00", "USD"]];
  assertEquals(read(rows, "CAD", stated(5, "CAD")), "CAD");
  assertEquals(read(rows, "CAD", stated(6, "USD")), "USD");
  assertEquals(read(rows, "CAD", byDefault(6, "CAD")), "USD?");
  assertEquals(read(rows, "CAD", unresolved(6)), "USD?");
  assertEquals(read(rows, "CAD", stated(6, "CAD")), "CAD?");
  assertEquals(read(rows, null, { amount: 6, currency: "CAD", source: "unresolved" }), null);
  assertEquals(read(rows, null, stated(6, "CAD")), null);
  // Two rows with the same amount: the model tells them apart.
  for (const currency of ["CAD", "USD"]) assertEquals(read(rows, null, stated(7, currency)), currency);
  // Also when one of them has a suffix.
  const refund = [["Date", "Title", "Amount", "Currency"], ["2026-12-01", "Shop", "17.00", "CAD"], ["2026-12-01", "Refund", "17.00 CR", "USD"], ["2026-12-01", "Tim", "6.00", "CAD"], ["2026-12-01", "B", "8.00", "USD"]];
  for (const currency of ["CAD", "USD"]) assertEquals(read(refund, "CAD", stated(17, currency)), currency);
  assertEquals(read(refund, "CAD", byDefault(17, "CAD")), "CAD");
});

Deno.test("a row without a code is not given that of the others", () => {
  const coded = [["2026-12-02", "Tim", "5.00", "CAD"], ["2026-12-03", "Tim", "6.00", "CAD"]];
  for (const written of ["45,00 евро", "45.00 euros", "٤٥ يورو", "45 欧元", "45,00 ευρώ"]) {
    for (const rows of [
      [["2026-12-01", "Kaffe", written, ""], ...coded],
      [...coded, ["2026-12-01", "Kaffe", written, ""]],
      // In a column of its own, before any plain amount.
      [["2026-12-01", "Kaffe", written, "", ""], ...coded.map(([date, title, amount, code]) => [date, title, "", amount, code])],
    ]) {
      for (const caller of ["CAD", null]) assertEquals(read(rows, caller, stated(45, "EUR", written)), "EUR", written);
    }
    // Its own code says otherwise: the user decides.
    assertEquals(read([["2026-12-01", "Kaffe", written, "CAD"], ...coded], "CAD", stated(45, "EUR", written)), "EUR?", written);
    assertEquals(read([["2026-12-01", "Kaffe", written, "CAD"], ...coded], "CAD", stated(45, "EUR")), "EUR?", written);
  }
  // A blank cell is the user's currency only when the others are.
  const rows = [["2026-12-01", "Boutique R17", "17.00", ""], ...coded];
  assertEquals(read(rows, "CAD", stated(17, "ZAR", "R17")), "CAD");
  assertEquals(read(rows, "USD", byDefault(17, "USD")), "USD");
  assertEquals(read(rows, "USD", byDefault(5, "USD")), "CAD?");
});

Deno.test("what is no currency column decides nothing", () => {
  const decides = (tables: string[][][], amount = 5) =>
    ["CAD", "USD"].map((caller) => readTableCurrency(tables, caller).currencyOf(byDefault(amount, caller)));
  const row = ["2026-12-29", "5.00"];
  assertEquals(decides([[["Date", "Amount"], row]]), [null, null]);
  assertEquals(decides([[[...row, "CAD"], [...row, "kr"]]]), [null, null]);
  // Two columns that disagree.
  assertEquals(decides([[[...row, "CAD", "USD"], [...row, "CAD", "USD"]]]), [null, null]);
  // One row's title may happen to be a code.
  assertEquals(decides([[["2026-12-29", "TOP", "5.00"]]]), [null, null]);
  assertEquals(decides([[["2026-12-29", "TOP", "5.00"], ["2026-12-28", "Shop", "6.00"]]]), [null, null]);
  // The amount is in another currency than the column's.
  assertEquals(decides([[["2026-12-29", "€5.00", "CAD"], ["2026-12-28", "€6.00", "CAD"]]]), [null, null]);
  // A second sheet without the column has the same amount.
  assertEquals(decides([[[...row, "CAD"], ["2026-12-28", "6.00", "CAD"]], [row]]), [null, null]);
  assertEquals(decides([[[...row, "CAD"], ["2026-12-28", "6.00", "CAD"]], [row]], 6), ["CAD", "CAD"]);
});

Deno.test("an original currency does not replace the one the model read", () => {
  const rows = (value: string, sign = "", code = "USD") => [["Date", "Details", value, "Original currency"], ["2026-12-01", "Hotel", `${sign}135.00`, code], ["2026-12-02", "Taxi", `${sign}27.00`, code]];
  for (const caller of ["CAD", null]) assertEquals(read(rows("CAD value"), caller, stated(135, "CAD", "CAD value")), "CAD");
  // Nothing but the model says it is CAD: the user decides.
  assertEquals(read(rows("Value"), "CAD", stated(135, "CAD")), "CAD?");
  assertEquals(read(rows("Value"), null, stated(135, "CAD")), null);
  assertEquals(read(rows("Value", "$"), null, { ...unresolved(135), symbol: "$" }), null);
  // Also when the column agrees with the user and the header names another, in any language.
  // The model is not asked to quote it: the file's own cells say so.
  for (const header of ["Valeur en euros", "Сумма в евро", "金額（ユーロ）", "Amount (EUR)", "Amount (€)"]) {
    assertEquals(read(rows(header, "", "CAD"), "CAD", stated(135, "EUR"))?.slice(0, 3), "EUR", header);
  }
  assertEquals(read([["2026-12-01", "Hotel", "45.00", "euros", ""], ["2026-12-02", "Tim", "5.00", "", "CAD"]], "CAD", stated(45, "EUR")), "EUR?");
  // A sign the column's currency is not written with.
  assertEquals(read(rows("Value", "£"), "GBP", { ...byDefault(135, "GBP"), symbol: "£" }), "GBP");
  assertEquals(read(rows("Amount ($)", "", "INR"), "CAD", byDefault(135, "CAD")), "CAD");
  assertEquals(read(rows("Amount ($)"), "CAD", byDefault(135, "CAD")), "USD?");
  // Both amounts in one row.
  const both = [["Original", "Currency", "Charged"], ["10.00", "USD", "13.70"], ["20.00", "USD", "27.40"]];
  assertEquals(read(both, "CAD", stated(10, "USD")), "USD");
  assertEquals(read(both, "CAD", byDefault(13.7, "CAD")), "CAD?");
  // A balance leaves the user's own currency certain, and money out and in are one amount.
  assertEquals(read([["Amount", "Balance", "Currency"], ["17.00", "500.00", "CAD"], ["20.00", "480.00", "CAD"]], "CAD", unresolved(17)), "CAD");
  assertEquals(read([["Out", "In", "Currency"], ["10.00", "", "CAD"], ["0.00", "20.00", "CAD"]], "USD", byDefault(20, "USD")), "CAD?");
});

Deno.test("without a currency column a sign counts beside the amount, not in another title", () => {
  const one = (title: string, amount = "45.00") => [["Date", "Title", "Amount"], ["2026-12-01", title, amount], ["2026-12-02", "Shop", "8.00"]];
  for (const title of ["Boutique R45", "Kaffe kr 12", "L'Occitane FR 17"]) assertEquals(read(one(title), "CAD", byDefault(45, "CAD")), "CAD", title);
  // Nor do a title and a balance make a number of their own.
  assertEquals(read([["Date", "Title", "Amount", "Balance"], ["2026-12-01", "7", "7.00 DR", "5.50"], ["2026-12-01", "FR 17", "8.00 DR", "7.50"], ["2026-12-01", "7", "5.00 DR", "6.50"]], "CAD", stated(7, "CAD")), "CAD");
  assertEquals(read(one("Uber $45.00"), "EUR", byDefault(45, "EUR")), null);
  assertEquals(read(one("Kaffe kr 45.00"), "CAD", byDefault(45, "CAD")), null);
  for (const amount of ["kr 45.00", "R45.00", "R 45,00 "]) assertEquals(read(one("Shop", amount), "CAD", byDefault(45, "CAD")), amount === "R 45,00 " ? "CAD" : null, amount);
  assertEquals(read([["Date", "Title", "Amount ($)"], ["2026-12-01", "Shop", "45.00"]], "EUR", byDefault(45, "EUR")), null);
  assertEquals(read([["Date", "Title", "Amount ($)"], ["2026-12-01", "Shop", "45.00"]], "CAD", byDefault(45, "CAD")), "CAD");
});

Deno.test("in a long file a sign is explained by what holds for every row, not by another row", () => {
  const rows = [["Date", "Title", "Amount"], ["2026-12-01", "Bank fee", "EUR 3.00"], ["2026-12-02", "US shop", "$14.50"], ["2026-12-03", "Shop", "8.00"]];
  assertEquals(read(rows, "EUR", byDefault(14.5, "EUR"), rows.slice(2)), null);
  // The plain amount after it is not refused for that sign.
  assertEquals(read(rows, "EUR", byDefault(8, "EUR"), rows.slice(3)), "EUR");
  const noted = [["Balance: EUR 1,000.00"], ["2026-12-01", "Shop", "$14.50"], ["2026-12-02", "Shop", "8.00"]];
  for (const amount of [14.5, 8]) assertEquals(read(noted, "EUR", byDefault(amount, "EUR"), noted.slice(1)), "EUR");
  for (const amount of [14.5, 8]) assertEquals(read(noted.slice(1), "EUR", byDefault(amount, "EUR")), null);
  // An exchange rate says of no row which currency it is in.
  const rate = [["1 USD = 0.92 EUR"], ...noted.slice(1)];
  assertEquals(read(rate, "EUR", byDefault(14.5, "EUR"), rate.slice(1)), null);
});

Deno.test("a table of 10,000 rows is read once, not again for every row", () => {
  for (const [amount, code] of [["", ""], ["$", ""], ["", "CAD"], [" DR", "CAD"]]) {
    const rows = Array.from({ length: 10_000 }, (_, at) => ["2026-12-29", `Shop R${at}`, amount === " DR" ? `${at + 1}.25 DR` : `${amount}${at + 1}.25`, code]);
    const start = performance.now();
    const table = readTableCurrency([rows], "CAD");
    for (let at = 0; at < rows.length; at++) {
      const claim = stated(at + 1.25, "ZAR", `R${at}`);
      assertEquals(table.currencyOf(claim) ?? "", code);
      if (!code) assertEquals(table.markerText(claim.amount, "CAD")!.length < 100, true);
    }
    assertEquals(performance.now() - start < 5_000, true, `${amount} ${performance.now() - start}`);
  }
});
