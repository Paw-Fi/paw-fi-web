import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  assessBankStatementCompleteness,
  estimateBankStatementRowCount,
} from "../shared/pdf-analysis/completeness.ts";

const rows = (count: number, row: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => row(index)).join("\n");
const day = (index: number) => String((index % 28) + 1).padStart(2, "0");

// The row estimate reads notation, not words: it must count the same
// statement whatever language or numbering system it is printed in.
Deno.test(
  "statement rows are counted in every language and numbering system",
  () => {
    const statements: Array<
      [string, string | undefined, (index: number) => string]
    > = [
      ["ISO dates", undefined, (i) => `2026-01-${day(i)} Coffee shop 4.50`],
      [
        "numeric dates",
        undefined,
        (i) => `${day(i)}/01/2026 CARD PAYMENT £12.40`,
      ],
      ["English months", "en", (i) => `${day(i)} Jan Coffee shop 4.50`],
      ["German months", "de", (i) => `${day(i)}. Januar Kartenzahlung 12,40 €`],
      ["French months", "fr", (i) => `${day(i)} janv. Paiement carte 12,40 €`],
      [
        "Spanish months",
        "es",
        (i) => `${day(i)} de enero Pago con tarjeta 12,40 €`,
      ],
      [
        "Russian months",
        "ru",
        (i) => `${day(i)} января Оплата картой 1 240,00 ₽`,
      ],
      ["Japanese", "ja", (i) => `1月${(i % 28) + 1}日 カード払い 1,240`],
      ["Chinese", "zh", (i) => `1月${(i % 28) + 1}日 刷卡消费 ¥124.00`],
      ["Korean", "ko", (i) => `1월 ${(i % 28) + 1}일 카드 결제 12,400원`],
      [
        "Arabic digits",
        "ar",
        (i) =>
          `٢٠٢٦-٠١-${day(i).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)])} دفع بالبطاقة ١٢٫٤٠ ر.س ﷼`,
      ],
      [
        "Hindi digits",
        "hi",
        (i) =>
          `${day(i).replace(/\d/g, (d) => "०१२३४५६७८९"[Number(d)])}/०१/२०२६ कार्ड भुगतान ₹१,२४०.००`,
      ],
      ["Thai", "th", (i) => `${day(i)} ม.ค. ชำระด้วยบัตร ฿124.00`],
    ];
    for (const [name, language, row] of statements) {
      assertEquals(
        estimateBankStatementRowCount(rows(40, row), language),
        40,
        name,
      );
    }
  },
);

Deno.test("lines without both a date and an amount are not rows", () => {
  const text = [
    "Statement for January 2026",
    "Page 1 of 3",
    "Account number 1234 5678",
    "Customer service 0800 123 456",
    "Summary of your account",
    "04/01/2026 Coffee shop 4.50",
    "Thank you for banking with us",
  ].join("\n");
  assertEquals(estimateBankStatementRowCount(text, "en"), 1);
  // A month name inside another word is not a date.
  assertEquals(estimateBankStatementRowCount("Summary total 124.00", "en"), 0);
  assertEquals(estimateBankStatementRowCount("Marketing fee 124.00", "en"), 0);
  // A date and its amount on consecutive lines are one row.
  assertEquals(
    estimateBankStatementRowCount(
      "04 Jan\nCoffee shop\n4.50\n05 Jan Tea 3.00",
      "en",
    ),
    1,
  );
});

Deno.test("a severe shortfall is flagged the same way in any language", () => {
  const japanese = rows(60, (i) => `1月${(i % 28) + 1}日 カード払い 1,240`);
  const few = Array.from({ length: 10 }, () => ({}) as never);
  const most = Array.from({ length: 55 }, () => ({}) as never);
  assertEquals(
    assessBankStatementCompleteness({
      documentType: "bank_statement",
      rawText: japanese,
      items: few,
      pageCount: 3,
      language: "ja",
    }),
    {
      estimatedTransactionCount: 60,
      suspicious: true,
      reason: "incomplete_bank_statement_extraction",
    },
  );
  assertEquals(
    assessBankStatementCompleteness({
      documentType: "bank_statement",
      rawText: japanese,
      items: most,
      pageCount: 3,
      language: "ja",
    }).suspicious,
    false,
  );
  // A language tag the runtime does not know never throws.
  assertEquals(
    assessBankStatementCompleteness({
      documentType: "bank_statement",
      rawText: "2026-01-04 Coffee 4.50",
      items: [],
      pageCount: 1,
      language: "not a language",
    }).estimatedTransactionCount,
    1,
  );
});
