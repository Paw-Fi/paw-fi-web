/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  resolveCurrencyFromOCR,
  resolveSingleStrongCurrencyEvidenceFromOCRText,
  resolveStrongCurrencyEvidenceCodesFromOCRText,
} from "../shared/ocr-currency-resolver.ts";

function resolve(params: {
  detectedCurrencySymbol?: string;
  detectedCurrencyCode?: string;
  rawOcrText?: string;
  userPreferredCurrency: string;
}) {
  return resolveCurrencyFromOCR(params).finalCurrencyCode;
}

Deno.test(
  "ocr currency resolver: ambiguous dollar symbol uses CAD preference",
  () => {
    assertEquals(
      resolve({
        detectedCurrencySymbol: "$",
        rawOcrText: "$12.50",
        userPreferredCurrency: "CAD",
      }),
      "CAD",
    );
  },
);

Deno.test(
  "ocr currency resolver: ambiguous dollar symbol uses SGD preference",
  () => {
    assertEquals(
      resolve({
        detectedCurrencySymbol: "$",
        rawOcrText: "$12.50",
        userPreferredCurrency: "SGD",
      }),
      "SGD",
    );
  },
);

Deno.test(
  "ocr currency resolver: ambiguous dollar symbol uses AUD preference",
  () => {
    assertEquals(
      resolve({
        detectedCurrencySymbol: "$",
        rawOcrText: "$12.50",
        userPreferredCurrency: "AUD",
      }),
      "AUD",
    );
  },
);

Deno.test(
  "ocr currency resolver: USD code with dollar overrides CAD preference",
  () => {
    const result = resolveCurrencyFromOCR({
      detectedCurrencySymbol: "$",
      detectedCurrencyCode: "USD",
      rawOcrText: "USD $12.50",
      userPreferredCurrency: "CAD",
    });

    assertEquals(result.finalCurrencyCode, "USD");
    assertEquals(result.reason, "explicit_currency_code_found");
  },
);

Deno.test(
  "ocr currency resolver: localized C$ overrides USD preference",
  () => {
    assertEquals(
      resolve({
        detectedCurrencySymbol: "C$",
        rawOcrText: "C$12.50",
        userPreferredCurrency: "USD",
      }),
      "CAD",
    );
  },
);

Deno.test(
  "ocr currency resolver: localized A$ overrides CAD preference",
  () => {
    assertEquals(
      resolve({
        detectedCurrencySymbol: "A$",
        rawOcrText: "A$12.50",
        userPreferredCurrency: "CAD",
      }),
      "AUD",
    );
  },
);

Deno.test("ocr currency resolver: yen symbol uses JPY preference", () => {
  assertEquals(
    resolve({
      detectedCurrencySymbol: "¥",
      rawOcrText: "¥1200",
      userPreferredCurrency: "JPY",
    }),
    "JPY",
  );
});

Deno.test("ocr currency resolver: yen symbol uses CNY preference", () => {
  assertEquals(
    resolve({
      detectedCurrencySymbol: "¥",
      rawOcrText: "¥1200",
      userPreferredCurrency: "CNY",
    }),
    "CNY",
  );
});

Deno.test(
  "ocr currency resolver: unknown or missing currency falls back to user preference",
  () => {
    const result = resolveCurrencyFromOCR({
      rawOcrText: "total 12.50",
      userPreferredCurrency: "CAD",
    });

    assertEquals(result.finalCurrencyCode, "CAD");
    assertEquals(result.reason, "fallback_user_preference");
  },
);

Deno.test(
  "ocr currency resolver: unambiguous EUR and GBP still resolve",
  () => {
    assertEquals(
      resolve({
        detectedCurrencySymbol: "€",
        rawOcrText: "€20.00",
        userPreferredCurrency: "CAD",
      }),
      "EUR",
    );
    assertEquals(
      resolve({
        detectedCurrencySymbol: "£",
        rawOcrText: "£20.00",
        userPreferredCurrency: "GBP",
      }),
      "GBP",
    );
  },
);

Deno.test(
  "ocr currency resolver: unambiguous symbol in raw text still resolves",
  () => {
    assertEquals(
      resolve({ rawOcrText: "Total €20.00", userPreferredCurrency: "CAD" }),
      "EUR",
    );
  },
);

Deno.test(
  "ocr currency resolver: merchant country alone does not override preference",
  () => {
    const result = resolveCurrencyFromOCR({
      rawOcrText: "total 12.50",
      userPreferredCurrency: "CAD",
      merchantCountry: "US",
    });

    assertEquals(result.finalCurrencyCode, "CAD");
    assertEquals(result.reason, "fallback_user_preference");
  },
);

Deno.test(
  "ocr currency resolver: source country bundle alone does not override preference",
  () => {
    const result = resolveCurrencyFromOCR({
      detectedCurrencySymbol: "$",
      rawOcrText: "Coffee Shop\nSeattle WA 98101\nTotal $12.50",
      userPreferredCurrency: "CAD",
    });

    assertEquals(result.finalCurrencyCode, "CAD");
    assertEquals(result.reason, "ambiguous_symbol_used_user_preference");
  },
);

Deno.test(
  "ocr currency resolver: source evidence helper ignores mixed currencies",
  () => {
    assertEquals(
      resolveSingleStrongCurrencyEvidenceFromOCRText(
        "Fee EUR 1.00\nRefund USD 5.00",
      ),
      null,
    );
    assertEquals(
      resolveStrongCurrencyEvidenceCodesFromOCRText(
        "Fee EUR 1.00\nRefund USD 5.00",
      ),
      ["EUR", "USD"],
    );
    assertEquals(
      resolveSingleStrongCurrencyEvidenceFromOCRText(
        "Total EUR 16.00\nCoffee 4.00\nLunch 12.00",
      ),
      "EUR",
    );
  },
);

Deno.test(
  "ocr currency resolver: an ordinary word that spells a code or a currency is not a currency",
  () => {
    const resolve = (rawOcrText: string, userPreferredCurrency = "USD") =>
      resolveCurrencyFromOCR({ rawOcrText, userPreferredCurrency })
        .finalCurrencyCode;

    for (
      const text of [
        "bought a pen 5",
        "Pen Island 5.00",
        "PEN ISLAND STATIONERY",
        "try the new cafe 12",
        "TRY AGAIN CAFE",
        "Mad Burger 9.00",
        "cop a coffee 4",
        "Ron's Taxi 8.00",
        "ALL YOU CAN EAT BUFFET",
        "TOP UP mobile",
        "Bob's Diner",
        "Euro Garage 20.00",
        "EURO CAR PARTS",
        "DH Lawrence Books",
      ]
    ) {
      assertEquals(resolve(text), "USD", text);
      assertEquals(resolveStrongCurrencyEvidenceCodesFromOCRText(text), [], text);
    }

    // Written as currency notation beside an amount, the same letters count.
    assertEquals(resolve("You paid PEN 5.00 at Tottus"), "PEN");
    assertEquals(resolve("Compra 80.00 TRY"), "TRY");
    assertEquals(resolve("Card debited USD 14.50 for your ride", "CAD"), "USD");
    assertEquals(resolve("Montant: 20,00 EUR"), "EUR");
    assertEquals(resolve("Total 20 euros"), "EUR");
    assertEquals(resolve("Paiement 120 DH"), "MAD");
    // The client's own evidence token is notation by itself, in any case.
    assertEquals(resolve("pen"), "PEN");
    assertEquals(resolve("TRY"), "TRY");
    // Multi-word names and symbols are unchanged.
    assertEquals(resolve("Paid 20 Canadian dollars"), "CAD");
    assertEquals(resolve("Total €20.00"), "EUR");
    assertEquals(resolve("Total US$20.00", "CAD"), "USD");
  },
);

Deno.test(
  "ocr currency resolver: AI-guessed USD from bare dollar does not override CAD",
  () => {
    const result = resolveCurrencyFromOCR({
      detectedCurrencySymbol: "$",
      detectedCurrencyCode: "USD",
      rawOcrText: "$12.50 total",
      userPreferredCurrency: "CAD",
    });

    assertEquals(result.finalCurrencyCode, "CAD");
    assertEquals(result.reason, "ambiguous_symbol_used_user_preference");
  },
);
