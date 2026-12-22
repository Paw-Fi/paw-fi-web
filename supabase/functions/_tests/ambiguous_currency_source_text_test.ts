/// <reference lib="deno.ns" />

// Owner rule (2026-12-22), enforced on the source itself: when a currency
// rests on context (the wallet's, the user's default, the caller's), a
// marker several currencies share in the source ("$", "¥", "kr") must be one
// that context currency is written with. A model that does not quote the
// marker cannot make a EUR user's "$5" EUR, and with no context currency at
// all a marker is never read as USD.

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { readExtractedCurrency } from "../shared/extracted-currency.ts";
import { findCurrencyMarkers } from "../shared/currency-normalize.ts";
import { normalizeTransactionToolArgs } from "../shared/bot/transaction-tool.ts";
import { detectCurrencyFromText } from "../shared/import/types.ts";
import { assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveCurrencyFromOCR } from "../shared/ocr-currency-resolver.ts";
import {
  resolveWalletCaptureCurrency,
  trustedCurrencyEvidenceType,
} from "../shared/wallet-capture.ts";
import { parseTransactionsJsonToItems } from "../shared/analyze-core.ts";
import {
  type AndroidNotificationClassification,
  notificationEvidenceRejection,
} from "../shared/android-notification-classifier.ts";

const read = (
  currency: unknown,
  callerCurrency: string | null,
  sourceText: string | undefined,
  extra: {
    source?: string;
    evidence?: string;
    amount?: number;
    amountEvidence?: string;
  } = {},
) => {
  const result = readExtractedCurrency({
    currency,
    callerCurrency,
    sourceText,
    ...extra,
  });
  return result.resolved ? result.currency : `unresolved:${result.reason}`;
};

Deno.test(
  "a context currency is not given to an unquoted marker it is not written with",
  () => {
    const cases: Array<
      [
        unknown,
        string | null,
        string,
        { source?: string; evidence?: string },
        string,
      ]
    > = [
      // The model answers with the context currency and quotes nothing.
      [
        "EUR",
        "EUR",
        "spent $5 on coffee",
        { source: "default" },
        "unresolved:ambiguous",
      ],
      ["EUR", "EUR", "gasté $5 en café", {}, "unresolved:ambiguous"],
      ["", "EUR", "Кофе $5", { source: "default" }, "unresolved:ambiguous"],
      [
        "EUR",
        "EUR",
        "コーヒー ¥500",
        { source: "default" },
        "unresolved:ambiguous",
      ],
      ["EUR", "EUR", "قهوة ٥ $", { source: "default" }, "unresolved:ambiguous"],
      [
        "VND",
        "VND",
        "cà phê $2",
        { source: "default" },
        "unresolved:ambiguous",
      ],
      [
        "EUR",
        "EUR",
        "lunsj 120 kr",
        { source: "default", amount: 120 },
        "unresolved:ambiguous",
      ],
      // A quoted marker the context is not written with.
      [
        "EUR",
        "EUR",
        "spent $5 on coffee",
        { source: "stated", evidence: "$5" },
        "unresolved:ambiguous",
      ],
      // The context currency is written with the marker.
      ["CAD", "CAD", "coffee $5", { source: "default" }, "CAD"],
      ["MXN", "MXN", "gasté $50 en tacos", {}, "MXN"],
      ["JPY", "JPY", "コーヒー ¥500", { source: "default" }, "JPY"],
      // The source names the context currency, or the model quotes what does.
      [
        "EUR",
        "EUR",
        "café 5 € ($5.40)",
        { source: "stated", evidence: "5 €" },
        "EUR",
      ],
      ["EUR", "EUR", "Paid 5 EUR, balance $120", { source: "default" }, "EUR"],
      [
        "EUR",
        "EUR",
        "café 5 euros ($5.40)",
        { source: "stated", evidence: "5 euros" },
        "EUR",
      ],
      // No marker at all: the context currency applies as before.
      ["EUR", "EUR", "spent 5 on coffee", { source: "default" }, "EUR"],
      ["VND", "VND", "phở 50k", { source: "default" }, "VND"],
      // No context currency: a marker is never USD.
      ["$", null, "coffee $5", {}, "unresolved:ambiguous"],
      ["", null, "coffee $5", { source: "default" }, "unresolved:ambiguous"],
      ["USD", null, "coffee $5", { source: "default" }, "unresolved:ambiguous"],
    ];
    for (const [currency, caller, text, extra, expected] of cases) {
      assertEquals(
        read(currency, caller, text, extra),
        expected,
        `${String(currency)} ${caller} ${text} ${JSON.stringify(extra)}`,
      );
    }
  },
);

Deno.test(
  "the bot asks when only context supports a currency the message's marker contradicts",
  () => {
    const run = (
      args: Record<string, unknown>,
      currency: string,
      text: string,
    ) =>
      normalizeTransactionToolArgs(
        { type: "expense", amount: 5, category: "food", ...args },
        { date: "2026-12-22", currency, currencyEvidenceText: text },
      );
    const code = (result: ReturnType<typeof run>) =>
      result.ok
        ? result.transaction.currency
        : "code" in result
          ? result.code
          : "?";
    for (const [args, currency, text, expected] of [
      [
        { currency: "EUR", currency_source: "default" },
        "EUR",
        "spent $5 on coffee",
        "CURRENCY_UNRESOLVED",
      ],
      [{ currency_source: "default" }, "EUR", "Кофе $5", "CURRENCY_UNRESOLVED"],
      [{}, "EUR", "gasté $5 en café", "CURRENCY_UNRESOLVED"],
      [
        { currency: "CAD", currency_source: "default" },
        "CAD",
        "coffee $5",
        "CAD",
      ],
      [{ currency_source: "default" }, "EUR", "Кофе 5", "EUR"],
      // Without a currency of the user's, a marker is never saved.
      [{}, "", "coffee $5", "CURRENCY_UNRESOLVED"],
      [
        { currency: "USD", currency_evidence: "$5" },
        "",
        "coffee $5",
        "CURRENCY_UNRESOLVED",
      ],
      [
        { currency: "usd", currency_evidence: "usd" },
        "",
        "coffee 5 usd",
        "USD",
      ],
    ] as const) {
      assertEquals(
        code(run(args, currency, text)),
        expected,
        `${JSON.stringify(args)} ${currency} ${text}`,
      );
    }
  },
);

function contextClassification(
  overrides: Partial<AndroidNotificationClassification>,
): AndroidNotificationClassification {
  return {
    action: "save_transaction",
    eventStatus: "posted",
    transactionType: "expense",
    subtype: "purchase",
    moneyDirection: "out",
    movementScope: "external",
    directionEvidenceRaw: "",
    amount: 4.86,
    amountEvidenceRaw: "",
    currency: "EUR",
    currencyEvidenceRaw: null,
    currencySource: "account_context",
    currencyAmbiguous: false,
    merchant: "Starbucks",
    merchantEntityType: "organization",
    merchantEvidenceRaw: "Starbucks",
    completionEvidenceRaw: "",
    transactionEvidenceRaw: "",
    date: "2026-12-22",
    isRecurring: false,
    confidence: 0.99,
    reasonCode: "completed_payment",
    ...overrides,
  };
}

Deno.test(
  "a notification's own marker decides, whether or not the model quoted it",
  () => {
    const cases: Array<
      [string, string, string, string, string | null, string, string | null]
    > = [
      // [text, amount, currency, source, account, preferred, expected]
      [
        "You paid $4.86 at Starbucks",
        "4.86",
        "EUR",
        "account_context",
        "EUR",
        "EUR",
        "ambiguous_notification_currency",
      ],
      [
        "Pagaste $4,86 en Starbucks",
        "4,86",
        "EUR",
        "user_preference",
        null,
        "EUR",
        "ambiguous_notification_currency",
      ],
      [
        "Starbucksで¥500をお支払いしました",
        "500",
        "KRW",
        "account_context",
        "KRW",
        "KRW",
        "ambiguous_notification_currency",
      ],
      [
        "دفعت ٤٫٨٦ $ في Starbucks",
        "٤٫٨٦",
        "EUR",
        "account_context",
        "EUR",
        "EUR",
        "ambiguous_notification_currency",
      ],
      [
        "Bạn đã thanh toán $4.86 tại Starbucks",
        "4.86",
        "VND",
        "account_context",
        "VND",
        "VND",
        "ambiguous_notification_currency",
      ],
      [
        "Вы оплатили $4.86 в Starbucks",
        "4.86",
        "RUB",
        "user_preference",
        null,
        "RUB",
        "ambiguous_notification_currency",
      ],
      // The context currency is written with the marker, or there is none.
      [
        "You paid $4.86 at Starbucks",
        "4.86",
        "CAD",
        "account_context",
        "CAD",
        "EUR",
        null,
      ],
      [
        "Starbucksで¥500をお支払いしました",
        "500",
        "JPY",
        "account_context",
        "JPY",
        "JPY",
        null,
      ],
      [
        "Pagaste 4,86 en Starbucks",
        "4,86",
        "EUR",
        "account_context",
        "EUR",
        "EUR",
        null,
      ],
    ];
    for (const [
      text,
      amount,
      currency,
      source,
      account,
      preferred,
      expected,
    ] of cases) {
      const classification = contextClassification({
        amount: 4.86,
        amountEvidenceRaw: amount,
        currency,
        currencySource:
          source as AndroidNotificationClassification["currencySource"],
        transactionEvidenceRaw: text,
        directionEvidenceRaw: text,
        completionEvidenceRaw: text,
      });
      assertEquals(
        notificationEvidenceRejection(
          { packageName: "com.bank.app", text },
          classification,
          account,
          preferred,
        ),
        expected,
        `${text} ${currency} ${source}`,
      );
    }
  },
);

Deno.test(
  "with no context currency a capture's marker is never read as USD",
  () => {
    assertEquals(
      resolveCurrencyFromOCR({
        rawOcrText: "Total $12.50",
        userPreferredCurrency: null,
      }).finalCurrencyCode,
      null,
    );
    assertEquals(
      resolveCurrencyFromOCR({ rawOcrText: "合計 ¥500" }).finalCurrencyCode,
      null,
    );
    // Without a marker the documented fallback is unchanged.
    assertEquals(
      resolveCurrencyFromOCR({
        rawOcrText: "Total 12.50",
        userPreferredCurrency: null,
      }).finalCurrencyCode,
      "USD",
    );
    assertEquals(
      resolveWalletCaptureCurrency({
        tx: { currencyEvidenceRaw: "$4.86" },
        captureSource: "ios_notification_shortcut",
      }),
      null,
    );
  },
);

Deno.test(
  "a sign only one currency uses counts even right after a letter",
  () => {
    assertEquals(detectCurrencyFromText("Total€12.00", "USD"), "EUR");
    assertEquals(detectCurrencyFromText("Итого€12.00", "USD"), "EUR");
    assertEquals(detectCurrencyFromText("US$12.50", "EUR"), "USD");
  },
);

Deno.test("a sign is a marker beside any script, but not in a prefixed form", () => {
  assertEquals(findCurrencyMarkers("Starbucksで¥500をお支払い"), ["¥"]);
  assertEquals(findCurrencyMarkers("Amazonで$5のお支払い"), ["$"]);
  assertEquals(findCurrencyMarkers("دفعت$5"), ["$"]);
  for (const text of ["JP¥500", "CN¥500", "US$5", "NT$100", "午饭 50美元"]) {
    assertEquals(findCurrencyMarkers(text), [], text);
  }
});

// Review round 2: a letter several currencies are written with ("L", "R")
// is also a unit, a size or a reference. Letter markers count only beside
// an amount; a single letter only before a money-shaped amount it does not
// follow a quantity for.
Deno.test("units, sizes and references are not currency markers", () => {
  for (
    const text of [
      "2 L Milch 1,99",
      "Benzin 40 L 72,50",
      "T-Shirt Größe L 15",
      "Milch 1 L 1,19 / Summe 1,19",
      "bought 2 L of milk for 3",
      "Ref R 1234 / Coffee 3.50",
      "2 L de leche 1,99",
      "Gasolina 40 L 72,50",
      "Camiseta talla L 15",
      "Ref R 1234 / Café 3,50",
      "Молоко 2 L 1,99",
      "Бензин 40 L 72,50",
      "Футболка размер L 15",
      "Реф R 1234 / Кофе 3,50",
    ]
  ) {
    assertEquals(read("EUR", "EUR", text, { source: "default" }), "EUR", text);
    assertEquals(
      findCurrencyMarkers(text, { besideAmount: {} }),
      [],
      text,
    );
  }
  const bot = normalizeTransactionToolArgs(
    { type: "expense", amount: 72.5, category: "fuel", currency: "EUR", currency_source: "default" },
    { date: "2026-12-22", currency: "EUR", currencyEvidenceText: "Benzin 40 L 72,50" },
  );
  assertEquals(bot.ok && bot.transaction.currency, "EUR");
  const notification = "Kartenzahlung Tankstelle 40 L 72,50";
  assertEquals(
    notificationEvidenceRejection(
      { packageName: "com.bank.app", text: notification },
      contextClassification({
        amount: 72.5,
        amountEvidenceRaw: "72,50",
        merchant: "Tankstelle",
        merchantEvidenceRaw: "Tankstelle",
        transactionEvidenceRaw: notification,
        directionEvidenceRaw: notification,
        completionEvidenceRaw: notification,
      }),
      "EUR",
      "EUR",
    ),
    null,
  );
  // The whole-document fallback keeps the row.
  const rows = parseTransactionsJsonToItems(
    JSON.stringify({
      transactions: [{
        type: "expense",
        amount: 1.19,
        description: "Milch",
        currency: "EUR",
        currencySource: "default",
        date: "2026-12-20",
        category: "groceries",
      }],
    }),
    "EUR",
    "2026-12-22",
    "Milch 1 L 1,19\nSumme 1,19",
  );
  assertEquals(rows.map((row) => row.currency), ["EUR"]);
});

Deno.test("letter markers beside the transaction's amount still count", () => {
  const cases: Array<[string, string, number, string]> = [
    ["Lunch R250,00", "EUR", 250, "unresolved:ambiguous"],
    ["Обед R250,00", "EUR", 250, "unresolved:ambiguous"],
    ["Lunch R 250,00", "ZAR", 250, "ZAR"],
    ["lunsj 250 kr", "EUR", 250, "unresolved:ambiguous"],
    ["lunsj 250 kr", "NOK", 250, "NOK"],
    ["Chai Rs.120", "EUR", 120, "unresolved:ambiguous"],
    ["चाय Rs.१२०", "EUR", 120, "unresolved:ambiguous"],
    ["Kaffee Fr. 12", "EUR", 12, "unresolved:ambiguous"],
    ["Kaffee 12 Fr.", "EUR", 12, "unresolved:ambiguous"],
    ["Kaffee Fr. 12", "CHF", 12, "CHF"],
    ["قهوة Dhs ٢٠", "EUR", 20, "unresolved:ambiguous"],
  ];
  for (const [text, caller, amount, expected] of cases) {
    assertEquals(
      read(caller, caller, text, { source: "default", amount }),
      expected,
      `${text} ${caller}`,
    );
  }
  assertEquals(
    findCurrencyMarkers("R250,00", { besideAmount: { amount: 250 } }),
    ["R"],
  );
  assertEquals(findCurrencyMarkers("40 L", { besideAmount: { amount: 40 } }), []);
});

// Review round 2: a quote counts as currency evidence only if it names the
// resulting currency itself.
Deno.test("quoting another fragment does not make a marker the context currency", () => {
  const text = "Card payment: paid $4.86 at Starbucks";
  for (const evidence of ["Starbucks", "Card payment", "paid $4.86"]) {
    assertEquals(
      read("EUR", "EUR", text, { source: "stated", evidence }),
      "unresolved:ambiguous",
      evidence,
    );
    for (const [currency, source] of [["EUR", "account_context"], ["USD", "notification_explicit"]] as const) {
      assertEquals(
        notificationEvidenceRejection(
          { packageName: "com.bank.app", text },
          contextClassification({
            amountEvidenceRaw: "4.86",
            currency,
            currencySource: source,
            currencyEvidenceRaw: evidence,
            transactionEvidenceRaw: text,
            directionEvidenceRaw: text,
            completionEvidenceRaw: text,
          }),
          "EUR",
          "EUR",
        ),
        "ambiguous_notification_currency",
        `${evidence} ${currency}`,
      );
    }
  }
  for (
    const [named, evidence] of [
      ["Card payment: paid 4,86 EUR ($5.10) at Starbucks", "Paid 4,86 EUR"],
      ["Card payment: €4.86 ($5.10) at Starbucks", "€4.86"],
    ]
  ) {
    assertEquals(read("EUR", "EUR", named, { source: "stated", evidence }), "EUR", named);
  }
  const named = "Card payment: paid 4,86 EUR ($5.10) at Starbucks";
  assertEquals(
    notificationEvidenceRejection(
      { packageName: "com.bank.app", text: named },
      contextClassification({
        amountEvidenceRaw: "4,86",
        currencySource: "notification_explicit",
        currencyEvidenceRaw: "4,86 EUR",
        transactionEvidenceRaw: named,
        directionEvidenceRaw: named,
        completionEvidenceRaw: named,
      }),
      "EUR",
      "EUR",
    ),
    null,
  );
});

// Review round 2: only the server's classifier vouches for AI currency
// evidence; a client's claim of it is treated as a legacy capture.
Deno.test("AI currency evidence is trusted only from the internal classifier", () => {
  for (const type of ["ai_notification_explicit", "ai_account_context", "ai_user_preference"]) {
    assertEquals(trustedCurrencyEvidenceType(type, true), type);
    assertEquals(trustedCurrencyEvidenceType(type, false), null);
  }
  for (const type of ["explicit_code", "localized_symbol", "ambiguous_symbol"]) {
    assertEquals(trustedCurrencyEvidenceType(type, false), type);
  }
  assertEquals(trustedCurrencyEvidenceType(null, false), null);
});

// Review round 3: a letter marker counts in free text only beside the
// transaction's own amount (its quoted evidence, else its value in any
// locale format); a single letter only attached to it ("R250.00"). Signs
// keep their rule.
const passing: Array<[string, number]> = [
  ["Shirt L 15,99", 15.99],
  ["Hemd Gr. L 19,99", 19.99],
  ["Pizza L 12.90 und Cola 3", 15.9],
  ["Pizza L 12.90 und Cola 3", 12.9],
  ["2x L 4,50", 9],
  ["2x L 4,50", 4.5],
  ["Platz R 12.00 Kino", 12],
  ["T-Shirt Größe L 15.00", 15],
  ["Ref R 12.50", 12.5],
  ["Audi RS 3 Inspektion 250", 250],
  ["Audi RS3 Inspektion 250", 250],
  ["Termin Fr 3.1. Friseur 25", 25],
  ["Camisa talla L 15,99", 15.99],
  ["Asiento R 12.00 cine", 12],
  ["Рубашка L 15,99", 15.99],
  ["Ауди RS 3 ТО 250", 250],
];
const refused: Array<[string, number]> = [
  ["kr 250,00", 250],
  ["Rs 500", 500],
  ["R250.00", 250],
  ["Fr. 12.50", 12.5],
  ["Обед kr 250,00", 250],
];

Deno.test("a letter that is not beside the transaction's amount is not a marker", () => {
  for (const [text, amount] of passing) {
    assertEquals(
      read("EUR", "EUR", text, { source: "default", amount }),
      "EUR",
      `${text} ${amount}`,
    );
    assertEquals(
      read("EUR", "EUR", text, {
        source: "default",
        amount,
        amountEvidence: String(amount),
      }),
      "EUR",
      `${text} ${amount} with evidence`,
    );
  }
  for (const [text, amount] of refused) {
    assertEquals(
      read("EUR", "EUR", text, { source: "default", amount }),
      "unresolved:ambiguous",
      `${text} ${amount}`,
    );
  }
  assertEquals(
    read("EUR", "EUR", "Kaffee Fr. 12.50", {
      source: "default",
      amount: 12.5,
      amountEvidence: "12.50",
    }),
    "unresolved:ambiguous",
  );
  // Where the transaction's amount is not in the text, letters do not count.
  assertEquals(read("EUR", "EUR", "lunsj 120 kr", { source: "default" }), "EUR");
  assertEquals(
    read("EUR", "EUR", "lunsj 120 kr", { source: "default", amount: 99 }),
    "EUR",
  );
  // Signs keep their rule.
  assertEquals(
    read("EUR", "EUR", "Chai ₨500", { source: "default" }),
    "unresolved:ambiguous",
  );
  assertEquals(
    read("EUR", "EUR", "Kaffee ₣ 12", { source: "default" }),
    "unresolved:ambiguous",
  );
  // Currencies written with the marker.
  for (
    const [text, caller, amount] of [
      ["Kort *1234 kr 250,00", "NOK", 250],
      ["R 250,00", "ZAR", 250],
      ["Fr. 12.50", "CHF", 12.5],
    ] as const
  ) {
    assertEquals(
      read(caller, caller, text, { source: "default", amount }),
      caller,
      text,
    );
  }
});

Deno.test("the bot and notification capture read letters beside the amount only", () => {
  const bot = (text: string, amount: number) => {
    const result = normalizeTransactionToolArgs(
      {
        type: "expense",
        amount,
        category: "shopping",
        currency: "EUR",
        currency_source: "default",
      },
      { date: "2026-12-22", currency: "EUR", currencyEvidenceText: text },
    );
    return result.ok
      ? result.transaction.currency
      : "code" in result
      ? result.code
      : "?";
  };
  assertEquals(bot("Shirt L 15,99", 15.99), "EUR");
  assertEquals(bot("Audi RS 3 Inspektion 250", 250), "EUR");
  assertEquals(bot("kr 250,00", 250), "CURRENCY_UNRESOLVED");

  const capture = (text: string, amountEvidence: string, amount: number) =>
    notificationEvidenceRejection(
      { packageName: "com.bank.app", text },
      contextClassification({
        amount,
        amountEvidenceRaw: amountEvidence,
        merchant: "Shop",
        merchantEvidenceRaw: "Shop",
        transactionEvidenceRaw: text,
        directionEvidenceRaw: text,
        completionEvidenceRaw: text,
      }),
      "EUR",
      "EUR",
    );
  assertEquals(capture("Kartenzahlung Shop Shirt L 15,99", "15,99", 15.99), null);
  assertEquals(
    capture("Kartenzahlung Shop Kort *1234 kr 250,00", "250,00", 250),
    "ambiguous_notification_currency",
  );
});

// Review round 3: a money cell holds only the amount, its sign and currency
// notation the detector recognises; anything else is an unrecognised
// currency and is read semantically, never taken as the import currency.
Deno.test("an unrecognised currency beside an amount is not the import currency", () => {
  for (const cell of ["20,00 лв", "лв 20,00", "20,00 ៛", "12,50 CR"]) {
    assertThrows(
      () => detectCurrencyFromText(cell, "EUR"),
      Error,
      "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED",
      cell,
    );
  }
  const ordinary: Array<[string, string]> = [
    ["12,50", "EUR"],
    ["12.50", "EUR"],
    ["-3,00", "EUR"],
    ["(3.00)", "EUR"],
    ["1 234,56", "EUR"],
    ["٢٠٫٠٠", "EUR"],
    ["१२०.५०", "EUR"],
    ["", "EUR"],
    ["12.50 EUR", "EUR"],
    ["12,50 €", "EUR"],
    ["20,00 zł", "PLN"],
    ["12,50 Kč", "CZK"],
  ];
  for (const [cell, expected] of ordinary) {
    assertEquals(detectCurrencyFromText(cell, "EUR"), expected, cell);
  }
});

// Review round 4: the bot records an expense as a negative amount; the
// amount's size locates it. An amount that cannot be known fails safe: a
// letter marker beside any money-shaped amount counts. A quoted amount is
// its location only if it states the amount.
Deno.test("a signed or unknown amount does not hide a letter marker", () => {
  for (const amount of [-250, "-250", "250", 250]) {
    assertEquals(
      read("EUR", "EUR", "Refusjon kr 250,00", {
        source: "default",
        amount: amount as number,
      }),
      "unresolved:ambiguous",
      String(amount),
    );
  }
  const bot = normalizeTransactionToolArgs(
    {
      type: "expense",
      amount: -250,
      category: "groceries",
      currency: "EUR",
      currency_source: "default",
    },
    {
      date: "2026-12-22",
      currency: "EUR",
      currencyEvidenceText: "betalte kr 250,00 på Rema",
    },
  );
  assertEquals(
    bot.ok ? bot.transaction.currency : "code" in bot ? bot.code : "?",
    "CURRENCY_UNRESOLVED",
  );
  // Unknown amount: a letter marker beside a money-shaped amount counts.
  for (const amount of [undefined, 0, Number.NaN, "", null]) {
    assertEquals(
      read("EUR", "EUR", "Refusjon kr 250,00", {
        source: "default",
        amount: amount as number,
      }),
      "unresolved:ambiguous",
      String(amount),
    );
    assertEquals(
      read("EUR", "EUR", "Lunch R250,00", { source: "default", amount: amount as number }),
      "unresolved:ambiguous",
      `R ${String(amount)}`,
    );
  }
  // ... and not beside a count, a size or a model number.
  for (const text of ["lunsj 120 kr", "Shirt L 15,99", "Audi RS 3 Inspektion"]) {
    assertEquals(read("EUR", "EUR", text, { source: "default" }), "EUR", text);
  }
  assertEquals(
    read("NOK", "NOK", "Refusjon kr 250,00", { source: "default" }),
    "NOK",
  );
});

Deno.test("an amount quote that does not state the amount is not its location", () => {
  const text = "Betalt kr 250,00 saldo 1000,00";
  for (const amountEvidence of ["1000,00", "250,00", "saldo"]) {
    assertEquals(
      read("EUR", "EUR", text, { source: "default", amount: 250, amountEvidence }),
      "unresolved:ambiguous",
      amountEvidence,
    );
  }
  assertEquals(
    read("NOK", "NOK", text, { source: "default", amount: 250, amountEvidence: "1000,00" }),
    "NOK",
  );
  // A wrong quote no longer puts a model number beside the amount.
  assertEquals(
    read("EUR", "EUR", "Audi RS 3 Inspektion 250", {
      source: "default",
      amount: 250,
      amountEvidence: "3",
    }),
    "EUR",
  );
  assertEquals(
    notificationEvidenceRejection(
      { packageName: "com.bank.app", text },
      contextClassification({
        amount: 250,
        amountEvidenceRaw: "1000,00",
        merchant: "Betalt",
        merchantEvidenceRaw: "Betalt",
        transactionEvidenceRaw: text,
        directionEvidenceRaw: text,
        completionEvidenceRaw: text,
      }),
      "EUR",
      "EUR",
    ),
    "ambiguous_notification_currency",
  );
});
