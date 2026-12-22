/// <reference lib="deno.ns" />

// Owner rule (2026-12-22): a marker several currencies are written with
// ("$", "¥", "kr", "Rs", "Dhs", "元", "R", "L") stands for the chosen
// currency (the wallet's or import's, otherwise the user's default) only if
// that currency is written with it; otherwise the user is asked, the item is
// reviewed, or a notification is not captured. A EUR user's bare "$" never
// becomes USD. The marker set mirrors Mobile and Desktop import.

import {
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  currencyMarkerOf,
  findCurrencyMarkers,
  isCurrencyWrittenWith,
  normalizeCurrencyCode,
  resolveCurrencyMarker,
} from "../shared/currency-normalize.ts";
import { readExtractedCurrency } from "../shared/extracted-currency.ts";
import {
  normalizeTransactionToolArgs,
  resolveTransactionUpdateCurrency,
} from "../shared/bot/transaction-tool.ts";
import { chosenCurrency } from "../shared/bot/wallet-scope.ts";
import { detectCurrencyFromText } from "../shared/import/types.ts";
import { resolveCurrencyFromOCR } from "../shared/ocr-currency-resolver.ts";
import {
  aiCurrencyEvidenceMarker,
  hasAmbiguousWalletCaptureCurrencyEvidence,
  isAiCurrencyMarkerContextValid,
  resolveStrongWalletCaptureCurrencyEvidence,
  resolveWalletCaptureCurrency,
} from "../shared/wallet-capture.ts";
import {
  type AndroidNotificationClassification,
  notificationEvidenceRejection,
} from "../shared/android-notification-classifier.ts";

Deno.test("a shared marker alone names no currency", () => {
  for (const marker of ["$", "R", "Dhs", "DHS", "¥", "kr", "Rs", "元", "L"]) {
    assertEquals(normalizeCurrencyCode(marker), null, marker);
  }
  for (const [notation, code] of [
    ["US$", "USD"],
    ["C$", "CAD"],
    ["A$", "AUD"],
    ["R$", "BRL"],
    ["RM", "MYR"],
    ["DH", "MAD"],
    ["€", "EUR"],
    ["₫", "VND"],
    ["đ", "VND"],
    ["VNĐ", "VND"],
    ["usd", "USD"],
  ]) {
    assertEquals(normalizeCurrencyCode(notation), code, notation);
  }
});

Deno.test(
  "a marker stands for the chosen currency only if it is written with it",
  () => {
    const cases: Array<[string, string, string | null]> = [
      ["$", "USD", "USD"],
      ["$", "CAD", "CAD"],
      ["$", "MXN", "MXN"],
      ["$", "DOP", "DOP"],
      ["$", "AUD", "AUD"],
      ["$", "EUR", null],
      ["$", "ETB", null],
      ["$", "ILS", null],
      ["$", "JPY", null],
      ["kr", "SEK", "SEK"],
      ["kr", "NOK", "NOK"],
      ["kr", "DKK", "DKK"],
      ["kr", "ISK", "ISK"],
      ["kr", "EUR", null],
      ["¥", "JPY", "JPY"],
      ["¥", "CNY", "CNY"],
      ["¥", "KRW", null],
      ["Dhs", "AED", "AED"],
      ["DHS", "MAD", "MAD"],
      ["Dhs", "EUR", null],
      ["Rs", "INR", "INR"],
      ["Rs", "PKR", "PKR"],
      ["Rs", "LKR", "LKR"],
      ["Rs", "EUR", null],
      ["元", "CNY", "CNY"],
      ["元", "TWD", "TWD"],
      ["元", "EUR", null],
      ["R", "ZAR", "ZAR"],
      ["R", "BRL", null],
    ];
    for (const [marker, context, expected] of cases) {
      assertEquals(
        resolveCurrencyMarker({ marker, contextCurrency: context }),
        expected,
        `${marker} ${context}`,
      );
    }
    assertEquals(
      resolveCurrencyMarker({ marker: "$", contextCurrency: null }),
      null,
    );
    assertEquals(isCurrencyWrittenWith("ZZZ", "$"), false);
  },
);

Deno.test("markers are found where they stand alone, in any script", () => {
  assertEquals(currencyMarkerOf("$4.86"), "$");
  assertEquals(currencyMarkerOf("4,86 $"), "$");
  assertEquals(currencyMarkerOf("٤٫٨٦ $"), "$");
  assertEquals(currencyMarkerOf("Rs. 500"), "RS");
  assertEquals(currencyMarkerOf("120 kr"), "KR");
  assertEquals(currencyMarkerOf("US$4"), null);
  assertEquals(currencyMarkerOf("USD 4"), null);
  assertEquals(currencyMarkerOf("4 dólares"), null);
  assertEquals(findCurrencyMarkers("Total $12.50"), ["$"]);
  assertEquals(findCurrencyMarkers("قهوة ٥ $"), ["$"]);
  assertEquals(findCurrencyMarkers("午饭 500元"), ["元"]);
  assertEquals(findCurrencyMarkers("Paid Dhs 20"), ["DHS"]);
  for (const text of ["US$12", "R$ 50", "午饭 50美元", "Rsvp 5", "CA$5"]) {
    assertEquals(findCurrencyMarkers(text), [], text);
  }
});

type Quoted = { symbol?: string; evidence?: string; source?: string };
const resolve = (
  currency: unknown,
  callerCurrency: string,
  sourceText?: string,
  quoted: Quoted = {},
) => {
  const result = readExtractedCurrency({
    currency,
    callerCurrency,
    sourceText,
    ...quoted,
  });
  return result.resolved
    ? `${result.currency}${result.contested ? ":contested" : ""}`
    : `unresolved:${result.reason}`;
};

Deno.test(
  "an extracted currency resting only on a shared marker is the chosen one or asked",
  () => {
    const cases: Array<[unknown, string, string | undefined, Quoted, string]> =
      [
        // The marker as the currency.
        ["$", "EUR", "café $5", {}, "unresolved:ambiguous"],
        ["$", "ETB", "ቡና $5", {}, "unresolved:ambiguous"],
        ["$", "CAD", "coffee $5", {}, "CAD"],
        ["$", "MXN", "pagué $200 de taxi", {}, "MXN"],
        ["$", "DOP", "pagué $200 de taxi", {}, "DOP"],
        ["kr", "EUR", "lunsj 120 kr", {}, "unresolved:ambiguous"],
        ["kr", "NOK", "lunsj 120 kr", {}, "NOK"],
        // An ISO claim whose only evidence is the marker.
        [
          "USD",
          "EUR",
          "café $5",
          { source: "stated", evidence: "$5" },
          "unresolved:ambiguous",
        ],
        ["USD", "EUR", "café $5", { source: "stated" }, "unresolved:ambiguous"],
        [
          "USD",
          "EUR",
          "قهوة ٥ $",
          { source: "stated", evidence: "٥ $" },
          "unresolved:ambiguous",
        ],
        [
          "USD",
          "EUR",
          undefined,
          { source: "stated", evidence: "$" },
          "unresolved:ambiguous",
        ],
        [
          "JPY",
          "EUR",
          "ラーメン ¥500",
          { evidence: "¥500" },
          "unresolved:ambiguous",
        ],
        [
          "SEK",
          "EUR",
          "lunch 120 kr",
          { evidence: "120 kr" },
          "unresolved:ambiguous",
        ],
        [
          "AED",
          "EUR",
          "قهوة Dhs 20",
          { evidence: "Dhs 20" },
          "unresolved:ambiguous",
        ],
        [
          "CNY",
          "EUR",
          "午饭 50元",
          { evidence: "50元" },
          "unresolved:ambiguous",
        ],
        // The chosen currency is written with the marker.
        ["USD", "CAD", "coffee $5", { evidence: "$" }, "CAD"],
        ["USD", "DOP", "café $5", { evidence: "$5" }, "DOP"],
        ["JPY", "CNY", "ラーメン ¥500", { evidence: "¥500" }, "CNY"],
        ["MAD", "AED", "قهوة Dhs 20", { evidence: "Dhs 20" }, "AED"],
        ["USD", "DOP", "café $5", { source: "stated" }, "DOP:contested"],
        // Something that names the currency.
        [
          "USD",
          "EUR",
          "café 5 USD",
          { source: "stated", evidence: "USD" },
          "USD",
        ],
        [
          "USD",
          "EUR",
          "café US$5",
          { source: "stated", evidence: "US$5" },
          "USD",
        ],
        [
          "USD",
          "EUR",
          "200 dólares estadounidenses",
          {
            source: "stated",
            evidence: "dólares estadounidenses",
          },
          "USD",
        ],
        ["USD", "EUR", "午饭 50美元", { source: "stated" }, "USD"],
        ["BRL", "EUR", "almoço R$ 50", { evidence: "R$ 50" }, "BRL"],
        ["JPY", "EUR", "ラーメン 500円", { evidence: "500円" }, "JPY"],
        ["VND", "EUR", "phở 50k đ", { evidence: "đ" }, "VND"],
      ];
    for (const [currency, caller, source, quoted, expected] of cases) {
      assertEquals(
        resolve(currency, caller, source, quoted),
        expected,
        `${String(currency)} ${caller} ${source} ${JSON.stringify(quoted)}`,
      );
    }
  },
);

Deno.test(
  "the bot asks instead of saving a bare marker as another currency",
  () => {
    const base = {
      type: "expense",
      amount: 5,
      category: "food",
      currency_source: "stated",
    };
    const run = (
      args: Record<string, unknown>,
      currency: string,
      text: string,
    ) =>
      normalizeTransactionToolArgs(
        { ...base, ...args },
        {
          date: "2026-12-22",
          currency,
          currencyEvidenceText: text,
        },
      );
    for (const args of [
      { currency: "$", currency_evidence: "$5" },
      { currency: "USD", currency_evidence: "$5" },
    ]) {
      const refused = run(args, "EUR", "Кофе $5");
      assertEquals(refused.ok, false, JSON.stringify(args));
      assertEquals(
        !refused.ok && "code" in refused ? refused.code : null,
        "CURRENCY_UNRESOLVED",
      );
      // A CAD user's "$" is CAD.
      const saved = run(args, "CAD", "Coffee $5");
      assertEquals(saved.ok && saved.transaction.currency, "CAD");
    }
    // The chosen wallet's currency is the context when a wallet is chosen.
    const walletCurrency = chosenCurrency(
      { accountId: "a0000000-0000-4000-8000-000000000001", currency: "CAD" },
      "EUR",
    );
    assertEquals(walletCurrency, "CAD");
    const inWallet = run(
      { currency: "$", currency_evidence: "$12" },
      walletCurrency,
      "Visa $12",
    );
    assertEquals(inWallet.ok && inWallet.transaction.currency, "CAD");
    assertEquals(chosenCurrency({}, "EUR"), "EUR");
    assertEquals(chosenCurrency({ accountId: "a" }, "EUR"), "EUR");
    // Without a currency of the user's, a marker is never saved as given.
    const noContext = run({ currency: "$" }, "", "coffee $5");
    assertEquals(
      !noContext.ok && "code" in noContext ? noContext.code : null,
      "CURRENCY_UNRESOLVED",
    );
    const named = run({ currency: "usd" }, "", "coffee 5 usd");
    assertEquals(named.ok && named.transaction.currency, "USD");
  },
);

Deno.test(
  "an import money cell with a shared marker is the import currency or read semantically",
  () => {
    const cases: Array<[string, string, string]> = [
      ["$12.50", "CAD", "CAD"],
      ["US$12.50", "EUR", "USD"],
      ["R$ 50", "EUR", "BRL"],
      ["12,50 kr", "SEK", "SEK"],
      ["Dhs 20", "AED", "AED"],
      ["DH 20", "EUR", "MAD"],
      ["€12", "USD", "EUR"],
      ["12.50", "EUR", "EUR"],
    ];
    for (const [cell, importCurrency, expected] of cases) {
      assertEquals(
        detectCurrencyFromText(cell, importCurrency),
        expected,
        cell,
      );
    }
    for (const [cell, importCurrency] of [
      ["$12.50", "EUR"],
      ["12,50 kr", "EUR"],
      ["Rs 500", "EUR"],
    ]) {
      assertThrows(
        () => detectCurrencyFromText(cell, importCurrency),
        Error,
        "SEMANTIC_FINANCIAL_EXTRACTION_REQUIRED",
      );
    }
  },
);

Deno.test(
  "a capture with only a shared symbol is not given an unrelated preference",
  () => {
    const cases: Array<[string, string, string | null]> = [
      ["Total $12.50", "CAD", "CAD"],
      ["Total $12.50", "EUR", null],
      ["Betalt 50 kr", "SEK", "SEK"],
      ["Betalt 50 kr", "EUR", null],
      ["Paid Dhs 20", "AED", "AED"],
      ["Paid Dhs 20", "EUR", null],
      ["支払い ¥500", "JPY", "JPY"],
      ["Paid 5 EUR", "USD", "EUR"],
    ];
    for (const [text, context, expected] of cases) {
      assertEquals(
        resolveCurrencyFromOCR({
          rawOcrText: text,
          userPreferredCurrency: context,
        }).finalCurrencyCode,
        expected,
        `${text} ${context}`,
      );
    }
  },
);

Deno.test(
  "AI capture evidence that is only a shared marker is never strong evidence",
  () => {
    const explicitDollar = {
      currency: "USD",
      currencyEvidenceRaw: "$4.86",
      currencyEvidenceType: "ai_notification_explicit",
    };
    assertEquals(aiCurrencyEvidenceMarker(explicitDollar), "$");
    assertEquals(
      resolveStrongWalletCaptureCurrencyEvidence(explicitDollar),
      null,
    );
    assertEquals(
      hasAmbiguousWalletCaptureCurrencyEvidence(explicitDollar),
      true,
    );
    const explicitCode = { ...explicitDollar, currencyEvidenceRaw: "USD 4.86" };
    assertEquals(aiCurrencyEvidenceMarker(explicitCode), null);
    assertEquals(
      resolveStrongWalletCaptureCurrencyEvidence(explicitCode),
      "USD",
    );
    assertEquals(
      hasAmbiguousWalletCaptureCurrencyEvidence(explicitCode),
      false,
    );

    const valid = (
      payloadCurrency: string,
      accountCurrency: string | null,
      preferredCurrency: string | null,
    ) =>
      isAiCurrencyMarkerContextValid({
        marker: "$",
        payloadCurrency,
        accountCurrency,
        preferredCurrency,
      });
    assertEquals(valid("USD", null, "EUR"), false);
    assertEquals(valid("EUR", null, "EUR"), false);
    assertEquals(valid("USD", null, "USD"), true);
    assertEquals(valid("CAD", "CAD", "EUR"), true);
    assertEquals(valid("EUR", "EUR", "USD"), false);
    assertEquals(valid("USD", "CAD", "USD"), false);
  },
);

function classified(
  overrides: Partial<AndroidNotificationClassification>,
): AndroidNotificationClassification {
  return {
    action: "save_transaction",
    eventStatus: "posted",
    transactionType: "expense",
    subtype: "purchase",
    moneyDirection: "out",
    movementScope: "external",
    directionEvidenceRaw: "Compra de 4,86 $ en Café Sol completada",
    amount: 4.86,
    amountEvidenceRaw: "4,86",
    currency: "USD",
    currencyEvidenceRaw: "$",
    currencySource: "notification_explicit",
    currencyAmbiguous: false,
    merchant: "Café Sol",
    merchantEntityType: "organization",
    merchantEvidenceRaw: "Café Sol",
    completionEvidenceRaw: "completada",
    transactionEvidenceRaw: "Compra de 4,86 $ en Café Sol completada",
    date: "2026-12-22",
    isRecurring: false,
    confidence: 0.99,
    reasonCode: "completed_payment",
    ...overrides,
  };
}

// Production 2026-12 (3 rows, 1 user): a notification showing only "$" was
// classified as explicitly USD for a user whose currency is not written
// with "$", and saved as USD.
Deno.test(
  "a notification showing only a shared marker is not captured in another currency",
  () => {
    const notification = {
      packageName: "com.bank.app",
      text: "Compra de 4,86 $ en Café Sol completada",
    };
    const cases: Array<
      [
        string,
        Partial<AndroidNotificationClassification>,
        string | null,
        string | null,
        string | null,
      ]
    > = [
      [
        "explicit USD, EUR user",
        {},
        null,
        "EUR",
        "ambiguous_notification_currency",
      ],
      [
        "explicit USD, EUR wallet",
        {},
        "EUR",
        "USD",
        "ambiguous_notification_currency",
      ],
      ["explicit USD, USD user", {}, null, "USD", null],
      ["explicit CAD, CAD wallet", { currency: "CAD" }, "CAD", "EUR", null],
      [
        "account context EUR",
        { currency: "EUR", currencySource: "account_context" },
        "EUR",
        "EUR",
        "ambiguous_notification_currency",
      ],
      [
        "account context CAD",
        { currency: "CAD", currencySource: "account_context" },
        "CAD",
        "EUR",
        null,
      ],
      // Not about the currency: still the general reason.
      [
        "preference while a wallet is chosen",
        { currency: "EUR", currencySource: "user_preference" },
        "CAD",
        "EUR",
        "unsupported_notification_evidence",
      ],
      [
        "merchant not in the notification",
        { merchantEvidenceRaw: "Elsewhere" },
        null,
        "EUR",
        "unsupported_notification_evidence",
      ],
    ];
    for (const [label, overrides, account, preferred, expected] of cases) {
      assertEquals(
        notificationEvidenceRejection(
          notification,
          classified(overrides),
          account,
          preferred,
        ),
        expected,
        label,
      );
    }
    // A notification that names the currency is captured in it.
    assertEquals(
      notificationEvidenceRejection(
        {
          packageName: "com.bank.app",
          text: "Compra de US$4,86 en Café Sol completada",
        },
        classified({
          currencyEvidenceRaw: "US$",
          transactionEvidenceRaw: "Compra de US$4,86 en Café Sol completada",
          directionEvidenceRaw: "Compra de US$4,86 en Café Sol completada",
        }),
        null,
        "EUR",
      ),
      null,
    );
  },
);

// Signs the capture path already treated as shared keep resolving to a
// currency written with them: a Swiss user's "Fr." stays CHF.
Deno.test("every shared sign resolves to the chosen currency written with it", () => {
  const cases: Array<[string, string, string | null]> = [
    ["Bezahlt Fr. 12.50 bei Migros", "CHF", "CHF"],
    ["Paiement 12,50 Fr. chez Migros", "CHF", "CHF"],
    ["Bezahlt Fr. 12.50 bei Migros", "EUR", null],
    ["Paiement 1 500 ₣ effectué", "XPF", "XPF"],
    ["Paiement 1 500 ₣ effectué", "CHF", "CHF"],
    ["Paiement 2 000 Fr effectué", "XOF", "XOF"],
    ["Paiement 2 000 Fr effectué", "RWF", "RWF"],
    ["ادائیگی ₨ 500", "PKR", "PKR"],
    ["Paid ₨ 500", "SCR", "SCR"],
    ["Paid Rs. 500", "LKR", "LKR"],
    ["ادائیگی ₨ 500", "EUR", null],
    ["결제 ₩12,000", "KRW", "KRW"],
    ["결제 ￦12,000", "KRW", "KRW"],
    ["결제 ₩12,000", "EUR", null],
    ["Paid B$ 20", "BND", "BND"],
    ["Paid B$ 20", "BSD", "BSD"],
    ["Paid B$ 20", "EUR", null],
    ["Paid ￡5", "GBP", "GBP"],
    ["Paid ₤5", "GBP", "GBP"],
    ["Paid £5", "GIP", "GIP"],
    ["دفع £5", "EGP", "EGP"],
    ["Paid £5", "EUR", null],
    ["Bayad ₱250", "PHP", "PHP"],
    ["Betalt 50 kr.", "DKK", "DKK"],
    ["お支払い ￥500", "CNY", "CNY"],
  ];
  for (const [text, context, expected] of cases) {
    assertEquals(
      resolveCurrencyFromOCR({ rawOcrText: text, userPreferredCurrency: context })
        .finalCurrencyCode,
      expected,
      `${text} ${context}`,
    );
  }
  for (
    const [marker, written] of [
      ["Fr.", ["CHF", "XOF", "XAF", "XPF", "BIF", "CDF", "DJF", "GNF", "RWF"]],
      ["₣", ["CHF", "XPF", "XOF"]],
      ["₨", ["PKR", "SCR", "INR", "LKR", "NPR", "MUR"]],
      ["₩", ["KRW", "KPW"]],
      ["￡", ["GBP", "FKP", "GIP", "SHP", "EGP", "SYP"]],
      ["₤", ["GBP"]],
      ["B$", ["BND", "BSD"]],
      ["kr.", ["DKK", "SEK", "NOK", "ISK"]],
    ] as const
  ) {
    for (const code of written) {
      assertEquals(isCurrencyWrittenWith(code, marker), true, `${code} ${marker}`);
    }
    assertEquals(isCurrencyWrittenWith("EUR", marker), false, `EUR ${marker}`);
  }
});

Deno.test("a franc sign is a shared marker everywhere, never a currency of its own", () => {
  assertEquals(normalizeCurrencyCode("Fr."), null);
  assertEquals(normalizeCurrencyCode("₣"), null);
  assertEquals(currencyMarkerOf("Fr. 12.50"), "FR");
  assertEquals(currencyMarkerOf("1 500 ₣"), "FR");
  assertEquals(findCurrencyMarkers("Kaffee 5 Fr."), ["FR"]);
  assertEquals(findCurrencyMarkers("Café 1 500 ₣"), ["FR"]);
  for (const text of ["Frühstück 5", "SFr. 5", "5 CHF"]) {
    assertEquals(findCurrencyMarkers(text), [], text);
  }
  // Signs Mobile reads as one currency stay so (Mobile parity).
  assertEquals(normalizeCurrencyCode("£"), "GBP");
  assertEquals(currencyMarkerOf("£5"), null);

  assertEquals(
    resolve("CHF", "EUR", "Kaffee 5 Fr.", { evidence: "5 Fr." }),
    "unresolved:ambiguous",
  );
  assertEquals(
    resolve("XOF", "CHF", "Kaffee 5 Fr.", { evidence: "5 Fr." }),
    "CHF",
  );
  assertEquals(
    resolve("CHF", "EUR", "Kaffee 5 CHF", { evidence: "CHF" }),
    "CHF",
  );
});

Deno.test("a legacy Swiss capture showing Fr. keeps saving CHF", () => {
  const capture = (preferredCurrency: string) =>
    resolveWalletCaptureCurrency({
      tx: { currency: "Fr.", currencyEvidenceRaw: "Fr. 12.50" },
      preferredCurrency,
      captureSource: "ios_notification_shortcut",
    });
  assertEquals(capture("CHF"), "CHF");
  assertEquals(capture("EUR"), null);

  const explicitFranc = {
    currency: "CHF",
    currencyEvidenceRaw: "Fr.",
    currencyEvidenceType: "ai_notification_explicit",
  };
  const marker = aiCurrencyEvidenceMarker(explicitFranc);
  assertEquals(marker, "FR");
  for (
    const [preferred, expected] of [["CHF", true], ["EUR", false]] as const
  ) {
    assertEquals(
      isAiCurrencyMarkerContextValid({
        marker: marker ?? "",
        payloadCurrency: "CHF",
        accountCurrency: null,
        preferredCurrency: preferred,
      }),
      expected,
      preferred,
    );
  }

  const notification = {
    packageName: "com.bank.app",
    text: "Paiement de Fr. 12.50 chez Migros effectué",
  };
  const franc = classified({
    amount: 12.5,
    amountEvidenceRaw: "12.50",
    currency: "CHF",
    currencyEvidenceRaw: "Fr.",
    merchant: "Migros",
    merchantEvidenceRaw: "Migros",
    completionEvidenceRaw: "effectué",
    transactionEvidenceRaw: "Paiement de Fr. 12.50 chez Migros effectué",
    directionEvidenceRaw: "Paiement de Fr. 12.50 chez Migros effectué",
  });
  assertEquals(notificationEvidenceRejection(notification, franc, null, "CHF"), null);
  assertEquals(
    notificationEvidenceRejection(notification, franc, null, "EUR"),
    "ambiguous_notification_currency",
  );
});

Deno.test("a changed currency is read like a saved one", () => {
  const read = (currency: unknown, context: string | null) => {
    const result = resolveTransactionUpdateCurrency({
      currency,
      contextCurrency: context,
    });
    return "currency" in result ? result.currency : result.code;
  };
  const cases: Array<[unknown, string | null, string]> = [
    ["$", "CAD", "CAD"],
    ["$", "EUR", "CURRENCY_UNRESOLVED"],
    ["$", null, "CURRENCY_UNRESOLVED"],
    ["Fr.", "CHF", "CHF"],
    ["kr", "EUR", "CURRENCY_UNRESOLVED"],
    ["元", "TWD", "TWD"],
    ["usd", "EUR", "USD"],
    ["US$", "EUR", "USD"],
    ["€", "USD", "EUR"],
    ["ZZZ", "EUR", "CURRENCY_UNSUPPORTED"],
    [12, "EUR", "CURRENCY_UNSUPPORTED"],
  ];
  for (const [currency, context, expected] of cases) {
    assertEquals(read(currency, context), expected, `${currency} ${context}`);
  }
});
