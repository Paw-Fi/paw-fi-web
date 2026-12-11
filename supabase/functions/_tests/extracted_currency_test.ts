import {
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  readExtractedCurrency,
  resolveExtractedCurrency,
  supportedCurrencyCode,
  UnresolvedCurrencyError,
} from "../shared/extracted-currency.ts";

type Quoted = { symbol?: string; evidence?: string; source?: string };
const read = (
  currency: unknown,
  callerCurrency: string,
  sourceText?: string,
  quoted: Quoted = {},
) => readExtractedCurrency({ currency, callerCurrency, sourceText, ...quoted });
const resolve = (
  currency: unknown,
  callerCurrency: string,
  sourceText?: string,
  quoted: Quoted = {},
) => {
  const result = read(currency, callerCurrency, sourceText, quoted);
  return result.resolved ? result.currency : `unresolved:${result.reason}`;
};

Deno.test(
  "the model's currency stands in any language without a word list",
  () => {
    assertEquals(resolve("EUR", "USD", "lunch 20 EUR"), "EUR");
    assertEquals(resolve("JPY", "USD", "ランチ 500円"), "JPY");
    assertEquals(resolve("TRY", "EUR", "kahve 80 lira"), "TRY");
    assertEquals(resolve("MXN", "EUR", "tacos 150 pesos mexicanos"), "MXN");
    assertEquals(resolve("SAR", "USD", "قهوة ٢٠ ريال"), "SAR");
    assertEquals(resolve("INR", "USD", "चाय 40 रुपये"), "INR");
    assertEquals(resolve("THB", "USD", "กาแฟ 60 บาท"), "THB");
    assertEquals(resolve("KRW", "USD", "점심 9000원"), "KRW");
  },
);

Deno.test("the four currency situations stay distinct", () => {
  // Not specified: the caller's currency, on the default basis.
  assertEquals(read(undefined, "EUR", "lunch 20", { source: "default" }), {
    resolved: true,
    currency: "EUR",
    basis: "default",
  });
  assertEquals(read("", "EUR", "lunch 20"), {
    resolved: true,
    currency: "EUR",
    basis: "default",
  });
  // Stated.
  assertEquals(read("JPY", "EUR", "ランチ 500円", { source: "stated" }), {
    resolved: true,
    currency: "JPY",
    basis: "stated",
  });
  // Inferred from the source.
  assertEquals(
    read("JPY", "EUR", undefined, {
      source: "inferred",
      evidence: "東京都渋谷区",
    }),
    { resolved: true, currency: "JPY", basis: "inferred" },
  );
  // Unresolved: the model says so.
  assertEquals(read("", "EUR", "10 dinars", { source: "unresolved" }), {
    resolved: false,
    reason: "ambiguous",
    reported: "",
  });
});

Deno.test(
  "a named currency that cannot be resolved never becomes the default",
  () => {
    // Named, but not a currency Moneko records.
    assertEquals(read("XXQ", "EUR", "lunch 10 XXQ"), {
      resolved: false,
      reason: "unsupported",
      reported: "XXQ",
    });
    assertEquals(
      resolve("dinars", "EUR", "lunch 10 dinars"),
      "unresolved:unsupported",
    );
    // The model says a currency is stated but returns no code.
    assertEquals(
      resolve(undefined, "EUR", "20 dólares", { source: "stated" }),
      "unresolved:missing",
    );
    assertEquals(
      resolve("USD", "EUR", "20 dollars", { source: "unresolved" }),
      "unresolved:ambiguous",
    );
    assertThrows(
      () =>
        resolveExtractedCurrency({ currency: "XXQ", callerCurrency: "EUR" }),
      UnresolvedCurrencyError,
    );
  },
);

Deno.test(
  "ordinary words that spell a currency code never set the currency",
  () => {
    // The model returned the caller's currency; nothing in the text is re-read.
    assertEquals(resolve("USD", "USD", "bought a pen 5"), "USD");
    assertEquals(resolve("USD", "USD", "try the new cafe 12"), "USD");
    assertEquals(resolve("EUR", "EUR", "mad burger 9"), "EUR");
    assertEquals(resolve("USD", "USD", "cop a coffee 4"), "USD");
    assertEquals(resolve("EUR", "EUR", "ron's taxi 8"), "EUR");
    assertEquals(resolve(undefined, "USD", "PEN AND PAPER 5"), "USD");
  },
);

Deno.test("an invalid caller currency falls back to a supported one", () => {
  assertEquals(resolve("JPY", "not-a-code"), "JPY");
  assertEquals(resolve(null, "not-a-code"), "USD");
  assertEquals(resolve(12, "EUR"), "EUR");
  assertEquals(supportedCurrencyCode(" eur "), "EUR");
  assertEquals(supportedCurrencyCode("€"), null);
});

Deno.test(
  "a bare symbol the caller's currency shares stays on the caller's currency",
  () => {
    assertEquals(resolve("USD", "CAD", "Log coffee for $12.50"), "CAD");
    assertEquals(resolve("USD", "AUD", "コーヒー $5"), "AUD");
    assertEquals(resolve("JPY", "CNY", "午餐 ¥50"), "CNY");
    assertEquals(resolve("CNY", "JPY", "ランチ ¥1200"), "JPY");
    // The model reports having seen only the shared symbol.
    assertEquals(resolve("USD", "CAD", undefined, { symbol: "$" }), "CAD");
    assertEquals(
      resolve("USD", "CAD", undefined, { evidence: "$12.50" }),
      "CAD",
    );
    assertEquals(
      resolve("USD", "CAD", "coffee $5", { source: "stated", evidence: "$" }),
      "CAD",
    );
    assertEquals(resolve("$", "CAD", "coffee $5"), "CAD");
    assertEquals(resolve("¥", "JPY", "ランチ ¥1200"), "JPY");
    // Nothing to check against and no evidence quoted.
    assertEquals(resolve("USD", "CAD"), "CAD");
  },
);

Deno.test(
  "a shared symbol does not override evidence for the other currency",
  () => {
    assertEquals(resolve("USD", "CAD", "lunch $20 USD"), "USD");
    assertEquals(resolve("USD", "CAD", "lunch 20 usd"), "USD");
    assertEquals(resolve("USD", "CAD", "lunch US$20"), "USD");
    // No shared symbol in the text: the model read a name, in any language.
    assertEquals(resolve("USD", "CAD", "lunch 20 US dollars"), "USD");
    assertEquals(resolve("USD", "CAD", "午餐 20 美元"), "USD");
    assertEquals(resolve("USD", "CAD", ""), "USD");
    // The symbol and a name together: the model quotes what names the currency.
    assertEquals(
      resolve("USD", "CAD", "lunch $20 US dollars", {
        source: "stated",
        evidence: "US dollars",
      }),
      "USD",
    );
    assertEquals(
      resolve("USD", "CAD", "$5 coffee, taxi 20 美元", { evidence: "美元" }),
      "USD",
    );
    assertEquals(resolve("USD", "CAD", undefined, { symbol: "US$" }), "USD");
    assertEquals(
      resolve("USD", "CAD", undefined, { evidence: "Total USD 20.00" }),
      "USD",
    );
  },
);

Deno.test(
  "a stated claim the shared symbol cannot support is contested, not silently accepted",
  () => {
    // The model says the user named USD but quotes nothing that names it.
    assertEquals(read("USD", "CAD", "lunch $20", { source: "stated" }), {
      resolved: true,
      currency: "CAD",
      basis: "default",
      contested: true,
    });
    // Evidence that is not in the text does not count.
    assertEquals(
      read("USD", "CAD", "coffee $5", { source: "stated", evidence: "USD" }),
      { resolved: true, currency: "CAD", basis: "default", contested: true },
    );
    // Without a claim, the bare-symbol rule applies quietly.
    assertEquals(read("USD", "CAD", "coffee $5"), {
      resolved: true,
      currency: "CAD",
      basis: "default",
    });
  },
);

Deno.test("currencies with different symbols are never second-guessed", () => {
  assertEquals(resolve("EUR", "USD", "coffee $5"), "EUR");
  assertEquals(resolve("GBP", "USD", undefined), "GBP");
  assertEquals(resolve("RM", "EUR", "lunch RM 25"), "MYR");
});
