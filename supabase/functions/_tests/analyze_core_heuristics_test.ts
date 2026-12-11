/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  buildAmbiguousCategoryRefinementCandidates,
  buildCallerAnalysisContext,
  buildCategoryPreferenceGuidance,
  buildMerchantRegionalContext,
  buildRegionalMerchantGuidance,
  inferAttachmentFallbackCurrency,
  normalizeTransactionDateAndDescription,
  parseTransactionsJsonToItems,
  refineAmbiguousTextCategories,
  resolveSelectedMerchantCandidate,
  sanitizeTransactionSourceGrounding,
  shouldTryNextGeminiFallbackModel,
  validateTransactionSourceGrounding,
} from "../shared/analyze-core.ts";
import { reviewAmountEvidence } from "../shared/email-import-review.ts";
import { UnresolvedCurrencyError } from "../shared/extracted-currency.ts";

Deno.test(
  "analyze-core: unresolved categories retain multilingual semantic context for AI refinement",
  () => {
    const candidates = buildAmbiguousCategoryRefinementCandidates(
      [
        {
          type: "expense",
          amount: 35,
          category: "other",
          currency: "USD",
          currencySymbol: "$",
          date: "2026-09-18",
          description: "وجبة سريعة",
          merchant: "KFC",
        },
        {
          type: "expense",
          amount: 12,
          category: "restaurants",
          currency: "EUR",
          currencySymbol: "€",
          date: "2026-09-18",
          description: "déjeuner",
          merchant: "Café Local",
        },
      ],
      "٣٥ لمطعم KFC",
    );

    assertEquals(candidates, [
      {
        itemIndex: 0,
        type: "expense",
        amount: 35,
        currency: "USD",
        date: "2026-09-18",
        description: "وجبة سريعة",
        merchant: "KFC",
        sourceText: "٣٥ لمطعم KFC",
      },
    ]);
  },
);

Deno.test(
  "analyze-core: explicit user remaps are excluded from AI category refinement",
  () => {
    const candidates = buildAmbiguousCategoryRefinementCandidates(
      [
        {
          type: "expense",
          amount: 35,
          category: "other",
          currency: "USD",
          currencySymbol: "$",
          date: "2026-09-18",
          merchant: "McD",
        },
      ],
      "35 for mcd",
      new Set([0]),
    );

    assertEquals(candidates, []);
  },
);

Deno.test(
  "analyze-core: AI refinement replaces a generic category using merchant and original text",
  async () => {
    const requests: Array<Record<string, unknown>> = [];
    const items = await refineAmbiguousTextCategories({
      genAI: {
        getGenerativeModel: () => ({
          generateContent: (request: Record<string, unknown>) => {
            requests.push(request);
            return Promise.resolve({
              response: {
                functionCalls: () => [
                  {
                    name: (request as any).toolConfig.functionCallingConfig
                      .allowedFunctionNames[0],
                    args: { categories: ["restaurants"] },
                  },
                ],
              },
            });
          },
        }),
      } as any,
      items: [
        {
          type: "expense",
          amount: 35,
          category: "other",
          currency: "USD",
          currencySymbol: "$",
          date: "2026-09-18",
          description: "وجبة سريعة",
          merchant: "KFC",
        },
      ],
      sourceText: "٣٥ لمطعم KFC",
      expenseCategories: ["restaurants", "other", "uncategorized"],
      incomeCategories: ["salary", "other"],
      language: "ar",
    });

    assertEquals(items[0].category, "restaurants");
    assertEquals(items[0].categorySource, "ambiguous_text_ai_refinement");
    const requestText = String(
      (requests[0] as any).contents?.[0]?.parts?.[0]?.text ?? "",
    );
    const payload = JSON.parse(requestText);
    const evidence = payload.transactions[0];
    assertEquals(evidence.merchant, "KFC");
    // The original text is sent once; each transaction points at it.
    assertEquals(payload.sourceTexts[evidence.sourceTextIndex], "٣٥ لمطعم KFC");
    // The shared classifier is one categorize_transactions call. A separate
    // verify_categories call never existed in the committed classifier.
    assertEquals(requests.length, 1);
  },
);

Deno.test(
  "analyze-core: preferred timezone is trusted regional context",
  () => {
    const context = buildCallerAnalysisContext({
      callerCurrency: "GBP",
      callerDate: "2026-09-17",
      preferredTimezone: "Europe/London",
    });
    assertStringIncludes(context, "Caller Currency: GBP");
    assertStringIncludes(context, "Caller Date: 2026-09-17");
    assertStringIncludes(context, "Caller Timezone: Europe/London");

    const guidance = buildRegionalMerchantGuidance("Europe/London").join("\n");
    assertStringIncludes(guidance, "explicit merchant location or domain");
    assertStringIncludes(guidance, "timezone");
    assertStringIncludes(guidance, "Never invent a merchant domain");
  },
);

Deno.test("analyze-core: invalid timezone is omitted from AI context", () => {
  const context = buildCallerAnalysisContext({
    callerCurrency: "USD",
    callerDate: "2026-09-17",
    preferredTimezone: "not/a-timezone",
  });
  assertEquals(context.includes("Caller Timezone:"), false);
  assertEquals(buildRegionalMerchantGuidance("not/a-timezone"), []);
});

Deno.test(
  "analyze-core: explicit merchant country removes timezone fallback",
  () => {
    assertEquals(
      buildMerchantRegionalContext({
        merchantCountry: "GB",
        preferredTimezone: "America/New_York",
      }),
      { explicitMerchantCountry: "GB", callerTimezone: null },
    );
    assertEquals(
      buildMerchantRegionalContext({
        preferredTimezone: "Europe/London",
      }),
      { explicitMerchantCountry: null, callerTimezone: "Europe/London" },
    );
  },
);

Deno.test(
  "analyze-core: regional AI choice must match an exact candidate",
  () => {
    const candidates = [
      { name: "ABC US", domain: "abc.com" },
      { name: "ABC UK", domain: "abc.co.uk" },
    ];
    assertEquals(
      resolveSelectedMerchantCandidate(candidates, {
        hasConfidentMatch: true,
        selectedDomain: "https://www.abc.co.uk/path",
      }),
      null,
    );
    assertEquals(
      resolveSelectedMerchantCandidate(candidates, {
        hasConfidentMatch: true,
        selectedDomain: "abc.co.uk",
      }),
      candidates[1],
    );
    assertEquals(
      resolveSelectedMerchantCandidate(candidates, {
        hasConfidentMatch: false,
        selectedDomain: "abc.co.uk",
      }),
      null,
    );
    assertEquals(
      resolveSelectedMerchantCandidate(candidates, {
        hasConfidentMatch: true,
        selectedDomain: "invented.co.uk",
      }),
      null,
    );
  },
);

Deno.test(
  "analyze-core: Gemini INVALID_ARGUMENT tries the next fallback model",
  () => {
    const invalidArgument = Object.assign(
      new Error("Request contains an invalid argument"),
      { status: 400 },
    );
    const unauthorized = Object.assign(new Error("Unauthorized"), {
      status: 401,
    });
    const wrappedInvalidArgument = new Error(
      "Request contains an invalid argument (400)",
    );

    assertEquals(shouldTryNextGeminiFallbackModel(invalidArgument), true);
    assertEquals(
      shouldTryNextGeminiFallbackModel(wrappedInvalidArgument),
      true,
    );
    assertEquals(shouldTryNextGeminiFallbackModel(unauthorized), false);
  },
);

Deno.test(
  "analyze-core: category guidance passes allowed user preferences without schema enums",
  () => {
    const guidance = buildCategoryPreferenceGuidance({
      expenseCategories: ["restaurants", "takeout & delivery", "other"],
      incomeCategories: ["salary", "refund"],
      preferences: [
        {
          transaction_type: "expense",
          match_key: "uber eats",
          category_name: "takeout & delivery",
          use_count: 8,
          last_used_at: "2026-04-01T00:00:00Z",
          is_user_confirmed: true,
        },
        {
          transaction_type: "expense",
          match_key: "ignored",
          category_name: "not allowed",
          use_count: 99,
          last_used_at: "2026-04-02T00:00:00Z",
        },
      ],
      remaps: [
        {
          transaction_type: "expense",
          from_category_name: "dining",
          to_category_name: "restaurants",
          use_count: 3,
          last_used_at: "2026-04-01T00:00:00Z",
        },
      ],
    });

    const text = guidance.join("\n");
    assertStringIncludes(text, '"uber eats" -> "takeout & delivery"');
    assertEquals(text.includes("dining -> restaurants"), false);
    assertEquals(text.includes("not allowed"), false);
  },
);

// Since 7a32335c the model supplies the canonical date (the caller date when
// the source has none). Code no longer reads a date out of prose or guesses a
// regional numeric order, in any language.
Deno.test(
  "analyze-core: the model's canonical date is kept and the description is not reinterpreted",
  () => {
    const normalized = normalizeTransactionDateAndDescription(
      "2026-03-12",
      "burger on 12/3/26",
      "2026-03-18",
    );

    assertEquals(normalized.date, "2026-03-12");
    assertEquals(normalized.description, "burger on 12/3/26");
  },
);

Deno.test("analyze-core: a regional numeric raw date is rejected, not guessed", () => {
  assertThrows(
    () =>
      normalizeTransactionDateAndDescription("12/3/26", "burger", "2026-03-18"),
    Error,
    "INVALID_TRANSACTION_DATE",
  );
});

Deno.test("analyze-core: unmarked numeric text does not override date", () => {
  const normalized = normalizeTransactionDateAndDescription(
    "2026-03-18",
    "burger ref 12/3/26",
    "2026-03-18",
  );

  assertEquals(normalized.date, "2026-03-18");
  assertEquals(normalized.description, "burger ref 12/3/26");
});

Deno.test(
  "analyze-core: a missing or invalid raw date is rejected instead of defaulting",
  () => {
    for (const rawDate of [undefined, "tomorrow-ish", "2026-02-30", "٢٠٢٦-٠٣-١٨"]) {
      assertThrows(
        () =>
          normalizeTransactionDateAndDescription(rawDate, "burger", "2026-03-18"),
        Error,
        "INVALID_TRANSACTION_DATE",
      );
    }
  },
);

Deno.test("analyze-core: transaction JSON fallback preserves merchant", () => {
  const [item] = parseTransactionsJsonToItems(
    JSON.stringify({
      transactions: [
        {
          date: "2026-04-22",
          description: "Latte",
          merchant: "Blue Bottle Coffee",
          amount: 4.8,
          currency: "USD",
          type: "expense",
        },
      ],
    }),
    "USD",
    "2026-04-22",
  );

  assertEquals(item.merchant, "Blue Bottle Coffee");
});

Deno.test(
  "analyze-core: rejects hallucinated values and recovers a grounded labeled transaction",
  () => {
    const sourceText =
      "Dear Customer,\n\nDate & Time: 26 Jul 16:35 (SGT)\nAmount: SGD2.20\nFrom: My Account A/C ending 1204\nTo: SUNRIC SHOPPING PTE. LTD. (UEN ending WSUN)";

    assertEquals(
      validateTransactionSourceGrounding({
        sourceText,
        item: {
          type: "expense",
          amount: 12.5,
          currency: "EUR",
          date: "2026-07-27",
          description: "Lunch at Tesco",
        },
      }),
      {
        grounded: false,
        reasons: [
          "AMOUNT_NOT_FOUND_IN_SOURCE",
          "DESCRIPTION_NOT_GROUNDED_IN_SOURCE",
        ],
      },
    );
    assertEquals(
      validateTransactionSourceGrounding({
        sourceText,
        item: {
          type: "expense",
          amount: 2.2,
          currency: "SGD",
          date: "2025-07-26",
          transactionTime: "16:35:00",
          description: "SUNRIC SHOPPING PTE. LTD.",
        },
      }),
      { grounded: true, reasons: [] },
    );
    // Which amount belongs to which currency is the model's reading; code
    // only confirms the values were written in the source.
    assertEquals(
      validateTransactionSourceGrounding({
        sourceText: "USD 10.00 fee and EUR 20.00 purchase",
        item: {
          type: "expense",
          amount: 30,
          currency: "EUR",
          description: "purchase",
        },
      }),
      {
        grounded: false,
        reasons: ["AMOUNT_NOT_FOUND_IN_SOURCE"],
      },
    );
    assertEquals(
      validateTransactionSourceGrounding({
        sourceText: "Please review all 10 purchased items. Total: $25.00",
        item: {
          type: "expense",
          amount: 25,
          currency: "USD",
          description: "purchased items",
        },
      }),
      { grounded: true, reasons: [] },
    );
  },
);

Deno.test(
  "analyze-core: strips an ungrounded optional time without dropping a grounded receipt",
  () => {
    const sourceText =
      "Grab receipt\nTotal PaidS$8.10\nYour Trip2.14 km • 7 mins\nMall Entrance, The Riverwalk10:59AM\nMadisson House Padel11:06AM";
    const item = {
      type: "expense",
      amount: 8.1,
      category: "taxi & ride apps",
      currency: "SGD",
      merchant: "Grab",
      date: "2026-08-01",
      transactionTime: "09:15:00",
    };

    assertEquals(validateTransactionSourceGrounding({ sourceText, item }), {
      grounded: false,
      reasons: ["TIME_NOT_FOUND_IN_SOURCE"],
    });
    assertEquals(sanitizeTransactionSourceGrounding({ sourceText, item }), {
      grounded: true,
      reasons: [],
      item: {
        type: "expense",
        amount: 8.1,
        category: "taxi & ride apps",
        currency: "SGD",
        merchant: "Grab",
        date: "2026-08-01",
      },
      removedFields: [
        {
          field: "transactionTime",
          reason: "TIME_NOT_FOUND_IN_SOURCE",
        },
      ],
    });
    // A time the source does write is the model's to choose and is kept.
    assertEquals(
      validateTransactionSourceGrounding({
        sourceText,
        item: { ...item, transactionTime: "10:59:00" },
      }),
      { grounded: true, reasons: [] },
    );
  },
);

Deno.test(
  "analyze-core: optional field sanitization does not admit a fabricated amount",
  () => {
    assertEquals(
      sanitizeTransactionSourceGrounding({
        sourceText: "Grab receipt\nTotal PaidS$8.10\nRiverwalk10:59AM",
        item: {
          type: "expense",
          amount: 81,
          currency: "SGD",
          merchant: "Grab",
          transactionTime: "07:30:00",
        },
      }),
      {
        grounded: false,
        reasons: ["AMOUNT_NOT_FOUND_IN_SOURCE"],
        item: {
          type: "expense",
          amount: 81,
          currency: "SGD",
          merchant: "Grab",
        },
        removedFields: [
          {
            field: "transactionTime",
            reason: "TIME_NOT_FOUND_IN_SOURCE",
          },
        ],
      },
    );
  },
);

Deno.test(
  "analyze-core: grounding finds amounts and times in any script and number format",
  () => {
    const grounded = (
      sourceText: string,
      amount: number,
      transactionTime?: string,
    ) =>
      validateTransactionSourceGrounding({
        sourceText,
        item: { type: "expense", amount, ...(transactionTime ? { transactionTime } : {}) },
      }).reasons;

    // Whole amounts written without separators used to be cut to three digits.
    assertEquals(grounded("お支払い金額 1500円 14時30分", 1500, "14:30:00"), []);
    assertEquals(grounded("合計 ￥１２，８００", 12800), []);
    assertEquals(grounded("Сумма: 1 500,00 ₽ в 09:05", 1500, "09:05:00"), []);
    assertEquals(grounded("Betrag: 1.234,56 EUR", 1234.56), []);
    assertEquals(grounded("Montant : 1 234,56 € à 14h30", 1234.56, "14:30:00"), []);
    assertEquals(grounded("CHF 1'250.00", 1250), []);
    assertEquals(grounded("المبلغ ١٬٥٠٠٫٥٠ ر.س", 1500.5), []);
    assertEquals(grounded("राशि ₹२,५००", 2500), []);
    assertEquals(grounded("ยอดชำระ ๑,๒๐๐ บาท", 1200), []);
    assertEquals(grounded("결제 금액 35,000원 오후 2시 30분", 35000, "14:30:00"), []);
    assertEquals(grounded("Paid Rs 1,00,000 at 2 PM", 100000, "14:00:00"), []);
    // Words that spell a currency code are not read as a currency.
    assertEquals(grounded("TRY OUR NEW MENU. Total: 12.50", 12.5), []);

    assertEquals(grounded("お支払い金額 1500円", 15000), [
      "AMOUNT_NOT_FOUND_IN_SOURCE",
    ]);
    assertEquals(grounded("Betrag: 1.234,56 EUR", 1235), [
      "AMOUNT_NOT_FOUND_IN_SOURCE",
    ]);
    assertEquals(grounded("결제 금액 35,000원 오후 2시 30분", 35000, "16:45:00"), [
      "TIME_NOT_FOUND_IN_SOURCE",
    ]);
  },
);

Deno.test(
  "analyze-core: a quoted amount excerpt grounds amounts written in words and is never saved",
  () => {
    const sourceText = "付款成功\n金额：一千五百元整\n商户：全家便利商店";
    const item = { type: "expense", amount: 1500, currency: "CNY" };

    // Without an excerpt only digits can ground the amount.
    assertEquals(validateTransactionSourceGrounding({ sourceText, item }).reasons, [
      "AMOUNT_NOT_FOUND_IN_SOURCE",
    ]);
    // A review candidate keeps the excerpt its amount was read from.
    const stored = { candidate: { ...item, amountEvidence: "一千五百元整" }, issues: [] };
    const checked = sanitizeTransactionSourceGrounding({
      sourceText,
      item: { ...item, amountEvidence: reviewAmountEvidence(stored, []) },
    });
    assertEquals(checked, { grounded: true, reasons: [], item, removedFields: [] });
    // An excerpt that is not in the source, or whose digits say something
    // else, grounds nothing.
    assertEquals(
      validateTransactionSourceGrounding({
        sourceText,
        item: { ...item, amountEvidence: "fifteen hundred" },
      }).grounded,
      false,
    );
    assertEquals(
      validateTransactionSourceGrounding({
        sourceText: "Total: 12.50 for 3 items",
        item: { type: "expense", amount: 3, amountEvidence: "Total: 12.50" },
      }).grounded,
      false,
    );
    // When the amount was a review question, the chosen option's excerpt is used.
    assertEquals(
      reviewAmountEvidence(
        {
          candidate: item,
          issues: [
            {
              field: "amount",
              choices: [
                { id: "a", value: 1500, evidence: "一千五百元整" },
                { id: "b", value: 15, evidence: "十五" },
              ],
            },
          ],
        },
        ["b"],
      ),
      "十五",
    );
  },
);

Deno.test(
  "analyze-core: a named currency that cannot be resolved stops the import instead of defaulting",
  () => {
    const parse = (row: Record<string, unknown>, callerCurrency = "CAD", text?: string) =>
      parseTransactionsJsonToItems(
        JSON.stringify({
          transactions: [
            { date: "2026-04-22", description: "Lunch", amount: 20, type: "expense", ...row },
          ],
        }),
        callerCurrency,
        "2026-04-22",
        text,
      ).map((item) => item.currency);

    assertEquals(parse({ currency: "EUR", currencySource: "stated" }, "CAD", "Lunch 20 EUR"), ["EUR"]);
    assertEquals(parse({ currency: "JPY", currencySource: "stated" }, "CAD", "ランチ 500円"), ["JPY"]);
    assertEquals(
      parse(
        { currency: "USD", currencySource: "stated", currencyEvidence: "US dollars" },
        "CAD",
        "Lunch $20 US dollars",
      ),
      ["USD"],
    );
    assertEquals(parse({ currencySource: "default" }, "CAD", "Lunch 20"), ["CAD"]);
    assertEquals(parse({ currency: "USD" }, "CAD", "Lunch $20"), ["CAD"]);

    for (
      const row of [
        { currency: "XXQ", currencySource: "stated" },
        { currency: "dinars" },
        { currencySource: "stated" },
        { currencySource: "unresolved" },
      ]
    ) {
      assertThrows(() => parse(row), UnresolvedCurrencyError, "CURRENCY_UNRESOLVED");
    }
  },
);

// A document's fallback currency is what the model's own rows agree on. The
// document text is never scanned for currency words, codes or symbols.
Deno.test(
  "analyze-core: attachment fallback currency is the one the model's rows agree on",
  () => {
    assertEquals(
      inferAttachmentFallbackCurrency({
        callerCurrency: "USD",
        parsedItems: [{ currency: "EUR" }, { currency: "" }, { currency: "eur" }],
      }),
      "EUR",
    );
    assertEquals(
      inferAttachmentFallbackCurrency({
        callerCurrency: "USD",
        parsedItems: [{ currency: "JPY" }, { currency: undefined }],
      }),
      "JPY",
    );
  },
);

Deno.test(
  "analyze-core: attachment fallback currency is the caller's when rows disagree or name none",
  () => {
    assertEquals(
      inferAttachmentFallbackCurrency({
        callerCurrency: "USD",
        parsedItems: [{ currency: "EUR" }, { currency: "GBP" }],
      }),
      "USD",
    );
    assertEquals(
      inferAttachmentFallbackCurrency({
        callerCurrency: "CAD",
        parsedItems: [{ currency: "" }, { currency: "not a code" }],
      }),
      "CAD",
    );
    assertEquals(
      inferAttachmentFallbackCurrency({ callerCurrency: "CAD" }),
      "CAD",
    );
  },
);

Deno.test(
  "analyze-core: specific legacy guesses are independently reclassified without changing native fields",
  async () => {
    // One categorize_transactions call: the legacy guess is not sent as an
    // answer to confirm, so the classifier decides from the evidence alone.
    const responses: unknown[][] = [["groceries"]];
    const original = {
      type: "expense" as const,
      amount: 1234.5,
      category: "restaurants",
      currency: "EUR",
      currencySymbol: "€",
      date: "2026-10-13",
      description: "牛乳と卵",
      merchant: "小商店",
      breakdown: ["牛乳", "卵"],
    };
    const result = await refineAmbiguousTextCategories({
      genAI: {
        getGenerativeModel: () => ({
          generateContent: (request: any) => {
            const name =
              request.toolConfig.functionCallingConfig.allowedFunctionNames[0];
            return Promise.resolve({
              response: {
                functionCalls: () => [
                  {
                    name,
                    args: { categories: responses.shift() },
                  },
                ],
              },
            });
          },
        }),
      } as any,
      items: [original],
      sourceText: "牛乳と卵を購入 １，２３４．５０ユーロ",
      language: "ja",
      expenseCategories: ["groceries", "restaurants", "other"],
      incomeCategories: ["salary", "other"],
      verifySpecificCategories: true,
    });
    assertEquals(result[0].category, "groceries");
    assertEquals(result[0].amount, original.amount);
    assertEquals(result[0].currency, original.currency);
    assertEquals(result[0].date, original.date);
    assertEquals(result[0].merchant, original.merchant);
    assertEquals(result[0].breakdown, original.breakdown);
    assertEquals(responses.length, 0);
  },
);

Deno.test(
  "analyze-core: unavailable category verification retains financial rows and saved choices",
  async () => {
    const original = {
      type: "expense" as const,
      amount: 20,
      category: "restaurants",
      currency: "EUR",
      currencySymbol: "€",
      date: "2026-10-13",
      description: "مواد غذائية",
      merchant: "متجر",
    };
    const savedChoice = {
      ...original,
      category: "groceries",
      description: "تصنيف مؤكد",
    };
    const result = await refineAmbiguousTextCategories({
      genAI: {
        getGenerativeModel: () => ({
          generateContent: () =>
            Promise.reject(new Error("provider unavailable")),
        }),
      } as any,
      items: [original, savedChoice],
      sourceText: "شراء مواد غذائية",
      language: "ar",
      expenseCategories: ["groceries", "restaurants", "other"],
      incomeCategories: ["salary", "other"],
      verifySpecificCategories: true,
      excludedItemIndexes: new Set([1]),
    });
    assertEquals(result.length, 2);
    // A usable label is kept and flagged, not discarded, when no model can
    // review it (see the header of shared/ai-category-classifier.ts).
    assertEquals(result[0].category, original.category);
    assertEquals(result[0].needsReview, true);
    assertEquals(result[0].categoryReasonCodes, ["category_review_unavailable"]);
    assertEquals(result[0].amount, original.amount);
    assertEquals(result[0].currency, original.currency);
    assertEquals(result[0].merchant, original.merchant);
    assertEquals(result[1], savedChoice);
  },
);
