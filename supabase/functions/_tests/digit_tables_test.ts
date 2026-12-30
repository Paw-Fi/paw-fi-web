/// <reference lib="deno.ns" />

// The tables of every script's digits are read at their first use, not when a
// function starts (shared/source-number-provenance.ts, currency-normalize.ts).

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

type Provenance = typeof import("../shared/source-number-provenance.ts");
type Currency = typeof import("../shared/currency-normalize.ts");

/** Runs with a count of the reads of the runtime's numbering systems. */
async function countingReads(run: (reads: () => number) => Promise<void>) {
  const original = Intl.supportedValuesOf;
  let reads = 0;
  Intl.supportedValuesOf = (key) => {
    if (key === "numberingSystem") reads++;
    return original.call(Intl, key);
  };
  try {
    await run(() => reads);
  } finally {
    Intl.supportedValuesOf = original;
  }
}

// A module of its own for each test: nothing has used its table yet.
const fresh = (path: string) =>
  import(new URL(`${path}?fresh=${crypto.randomUUID()}`, import.meta.url).href);

Deno.test("a digit of any script has the value it had, and nothing else is a digit", async () => {
  const expected = new Map<string, string>();
  for (const numberingSystem of Intl.supportedValuesOf("numberingSystem")) {
    const format = new Intl.NumberFormat("en", { numberingSystem, useGrouping: false });
    const digits = Array.from({ length: 10 }, (_, value) => format.format(value));
    if (new Set(digits).size === 10 && digits.every((digit) => /^\p{Nd}$/u.test(digit))) {
      digits.forEach((digit, value) => expected.set(digit, String(value)));
    }
  }
  for (let value = 0; value < 10; value++) expected.set(String(value), String(value));

  const { sourceHasNumber, withAsciiDigits }: Provenance = await fresh(
    "../shared/source-number-provenance.ts",
  );
  const different: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const text = String.fromCodePoint(code);
    // Both functions read the normalized text, which may be several characters.
    const chars = [...text.normalize("NFKC")];
    const digits = chars.map((char) => expected.get(char) ?? char).join("");
    if (
      withAsciiDigits(text) !== digits ||
      sourceHasNumber(text) !== chars.some((char) => expected.has(char))
    ) different.push(code.toString(16));
  }
  assertEquals(different, []);
});

Deno.test("the digits of other scripts are read when a text has one, not before", async () => {
  await countingReads(async (reads) => {
    const { sourceStatesAmount, sourceHasNumber }: Provenance = await fresh(
      "../shared/source-number-provenance.ts",
    );
    assertEquals(sourceStatesAmount("Zahlung über 1.234,50 € bei Müller", 1234.5), true);
    assertEquals(sourceHasNumber("支払い完了"), false);
    assertEquals(reads(), 0);
    assertEquals(sourceStatesAmount("دفعت ١٢٫٥٠", 12.5), true);
    assertEquals(sourceStatesAmount("จ่าย ๑๒.๕๐ บาท", 12.5), true);
    assertEquals(reads(), 1);
  });
});

Deno.test("the currency helpers read digits only when they look for an amount", async () => {
  await countingReads(async (reads) => {
    const currency: Currency = await fresh("../shared/currency-normalize.ts");
    assertEquals(currency.normalizeCurrencyCode("€"), "EUR");
    assertEquals(
      currency.resolveCurrencyMarker({ marker: "$", contextCurrency: "CAD" }),
      "CAD",
    );
    assertEquals(reads(), 0);
    assertEquals(currency.currencyMarkerOf("٤٫٨٦ $"), "$");
    assertEquals(currency.currencyMarkerOf("$4.86"), "$");
    assertEquals(reads(), 1);
  });
});
