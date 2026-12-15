/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { validateCurrency } from "../shared/currency-validator.ts";
import { normalizeCurrencyCode } from "../shared/currency-normalize.ts";
import { resolveCurrencyFromOCR } from "../shared/ocr-currency-resolver.ts";

Deno.test("currency support: accepts Iraqi dinar code and symbol", () => {
  assertEquals(validateCurrency("iqd"), "IQD");
  assertEquals(normalizeCurrencyCode("د.ع"), "IQD");
  assertEquals(
    resolveCurrencyFromOCR({
      rawOcrText: "١٠٠ IQD",
      detectedCurrencyCode: "IQD",
      userPreferredCurrency: "USD",
    }).finalCurrencyCode,
    "IQD",
  );
});

Deno.test(
  "an uncorroborated OCR currency prediction preserves the user's fallback",
  () => {
    const result = resolveCurrencyFromOCR({
      detectedCurrencyCode: "IQD",
      userPreferredCurrency: "USD",
    });
    assertEquals(result.finalCurrencyCode, "USD");
    assertEquals(result.confidence, "low");
  },
);

Deno.test("currency support: accepts MDL and MUR", () => {
  assertEquals(validateCurrency("mdl"), "MDL");
  assertEquals(validateCurrency("mur"), "MUR");
  assertEquals(validateCurrency("amd"), "AMD");
});

Deno.test(
  "currency support: resolves explicit Moldovan and Mauritian names",
  () => {
    assertEquals(
      resolveCurrencyFromOCR({
        rawOcrText: "Total 100 Moldovan Leu",
        userPreferredCurrency: "USD",
      }).finalCurrencyCode,
      "MDL",
    );
    assertEquals(
      resolveCurrencyFromOCR({
        rawOcrText: "Total 100 Mauritian Rupee",
        userPreferredCurrency: "USD",
      }).finalCurrencyCode,
      "MUR",
    );
  },
);

Deno.test("currency support: resolves Armenian dram name and symbol", () => {
  assertEquals(
    resolveCurrencyFromOCR({
      rawOcrText: "Total 100 Armenian Dram",
      userPreferredCurrency: "USD",
    }).finalCurrencyCode,
    "AMD",
  );
  assertEquals(
    resolveCurrencyFromOCR({
      rawOcrText: "֏ 100",
      userPreferredCurrency: "USD",
    }).finalCurrencyCode,
    "AMD",
  );
});

Deno.test("currency support: does not treat Armenian prose as AMD", () => {
  assertEquals(
    resolveCurrencyFromOCR({
      rawOcrText: "Դրա արժեքը 500",
      userPreferredCurrency: "USD",
    }).finalCurrencyCode,
    "USD",
  );
});

Deno.test("currency support: validates five new ISO currencies", () => {
  for (const code of ["BOB", "KZT", "MVR", "OMR", "UYU"]) {
    assertEquals(validateCurrency(code.toLowerCase()), code);
    assertEquals(
      resolveCurrencyFromOCR({
        rawOcrText: code,
        userPreferredCurrency: "EUR",
      }).finalCurrencyCode,
      code,
    );
  }
});

Deno.test("currency support: normalizes explicit currency symbols", () => {
  const symbols: Record<string, string> = {
    "Bs.": "BOB",
    "₸": "KZT",
    Rf: "MVR",
    "ر.ع.": "OMR",
    UYU$: "UYU",
  };
  for (const [symbol, code] of Object.entries(symbols)) {
    assertEquals(normalizeCurrencyCode(symbol), code);
  }
});
