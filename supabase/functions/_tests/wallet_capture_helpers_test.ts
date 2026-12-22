/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  buildLegacyWalletCaptureIdempotencyKey,
  buildWalletCaptureIdempotencyKey,
  findCaptureSavedUnderLegacyKey,
  getLocalYyyyMmDdInTimeZone,
  isAiUserPreferredCurrencyContextValid,
  isNotificationCaptureSource,
  isWalletCaptureIdempotencyClaimStale,
  normalizeWalletCaptureRecurrenceRule,
  normalizeWalletCaptureSource,
  resolveNotificationCaptureSource,
  resolveWalletCaptureAccountForCurrency,
  resolveWalletCaptureCurrency,
  resolveWalletCaptureDefaultAccount,
  resolveWalletCaptureScope,
  resolveWalletTransactionCurrency,
  resolveWalletTransactionDate,
  resolveWalletTransactionMerchant,
  resolveWalletTransactionPackageName,
  sameWalletCaptureMerchant,
  usesAiAccountCurrencyContext,
  usesAiUserPreferredCurrency,
} from "../shared/wallet-capture.ts";

Deno.test(
  "wallet capture replaces a mismatched configured wallet with a same-currency default",
  async () => {
    const rpcCalls: Array<Record<string, unknown>> = [];
    const accountId = await resolveWalletCaptureAccountForCurrency(
      {
        rpc: (_name, args) => {
          rpcCalls.push(args);
          return Promise.resolve({
            data: "0fd283b7-3e4f-42eb-ac75-bceb9992c917",
            error: null,
          });
        },
      },
      {
        userId: "5a19c60a-b328-4ad5-9897-9f010780fc69",
        householdId: null,
        accountId: "92f31125-6785-4c93-91d7-d0f1b0da7e8a",
        accountCurrency: "USD",
        transactionCurrency: "EUR",
      },
    );

    assertEquals(accountId, "0fd283b7-3e4f-42eb-ac75-bceb9992c917");
    assertEquals(rpcCalls, [
      {
        p_user_id: "5a19c60a-b328-4ad5-9897-9f010780fc69",
        p_household_id: null,
        p_currency: "EUR",
      },
    ]);
  },
);

Deno.test(
  "wallet capture keeps a configured wallet when its currency matches",
  async () => {
    let didResolveDefault = false;
    const accountId = await resolveWalletCaptureAccountForCurrency(
      {
        rpc: () => {
          didResolveDefault = true;
          return Promise.resolve({ data: null, error: null });
        },
      },
      {
        userId: "5a19c60a-b328-4ad5-9897-9f010780fc69",
        householdId: null,
        accountId: "92f31125-6785-4c93-91d7-d0f1b0da7e8a",
        accountCurrency: "eur",
        transactionCurrency: "EUR",
      },
    );

    assertEquals(accountId, "92f31125-6785-4c93-91d7-d0f1b0da7e8a");
    assertEquals(didResolveDefault, false);
  },
);

Deno.test(
  "AI preferred currency accepts only matching preference and wallet contexts",
  () => {
    assertEquals(
      isAiUserPreferredCurrencyContextValid({
        payloadCurrency: "SGD",
        preferredCurrency: "sgd",
        accountCurrency: "SGD",
      }),
      true,
    );
    assertEquals(
      isAiUserPreferredCurrencyContextValid({
        payloadCurrency: "SGD",
        preferredCurrency: "SGD",
        accountCurrency: "USD",
      }),
      false,
    );
  },
);

Deno.test(
  "wallet capture source normalizes notification capture platforms",
  () => {
    assertEquals(
      normalizeWalletCaptureSource("android_notification"),
      "android_notification_listener",
    );
    assertEquals(
      normalizeWalletCaptureSource("ios_notification_shortcut"),
      "ios_notification_shortcut",
    );
    assertEquals(
      normalizeWalletCaptureSource("ios_wallet_shortcut"),
      "ios_wallet_shortcut",
    );
    assertEquals(
      isNotificationCaptureSource("android_notification_listener"),
      true,
    );
    assertEquals(
      isNotificationCaptureSource("ios_notification_shortcut"),
      true,
    );
    assertEquals(isNotificationCaptureSource("ios_wallet_shortcut"), false);
    assertEquals(
      resolveNotificationCaptureSource("ios_notification_shortcut"),
      "ios_notification_shortcut",
    );
    assertEquals(
      resolveNotificationCaptureSource("android_notification"),
      "android_notification_listener",
    );
    assertEquals(
      resolveNotificationCaptureSource(null),
      "android_notification_listener",
    );
    assertEquals(
      resolveNotificationCaptureSource("ios_wallet_shortcut"),
      "android_notification_listener",
    );
  },
);

Deno.test(
  "wallet capture field resolvers support Android and iOS shapes",
  () => {
    assertEquals(
      resolveWalletTransactionCurrency({ currencyCode: "USD" }),
      "USD",
    );
    assertEquals(
      resolveWalletTransactionDate({ transactionDate: "2026-03-11" }),
      "2026-03-11",
    );
    assertEquals(
      resolveWalletTransactionPackageName({ sourcePackage: "com.wallet" }),
      "com.wallet",
    );
  },
);

Deno.test(
  "wallet capture merchant resolver keeps only genuine merchant fields",
  () => {
    assertEquals(
      resolveWalletTransactionMerchant({
        merchantName: "  District Factory  ",
        rawMerchant: "SQ *DISTRICT FACTORY",
        note: "A purchase of $36.95",
      }),
      "District Factory",
    );
    assertEquals(
      resolveWalletTransactionMerchant({
        rawMerchant: "  SQ *DISTRICT FACTORY  ",
        note: "A purchase of $36.95",
      }),
      "SQ *DISTRICT FACTORY",
    );
  },
);

Deno.test(
  "wallet capture merchant resolver never promotes fallback descriptors",
  () => {
    assertEquals(
      resolveWalletTransactionMerchant({
        note: "21:08:05utc - a purchase of $69.22",
        packageName: "com.bank.app",
      }),
      null,
    );
  },
);

Deno.test(
  "wallet capture currency uses preferred currency for bare dollar notifications",
  () => {
    for (
      const captureSource of [
        "android_notification_listener",
        "ios_notification_shortcut",
      ]
    ) {
      assertEquals(
        resolveWalletCaptureCurrency({
          captureSource,
          preferredCurrency: "CAD",
          tx: {
            currency: "USD",
            note: "RBC Visa purchase at Coffee Shop $12.50",
          },
        }),
        "CAD",
      );
    }
  },
);

Deno.test(
  "wallet capture currency keeps explicit USD evidence in Android notifications",
  () => {
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "android_notification_listener",
        preferredCurrency: "CAD",
        tx: {
          currency: "USD",
          note: "Card debited USD 14.50 for your ride payment",
        },
      }),
      "USD",
    );
  },
);

Deno.test(
  "wallet capture ignores model text when verified ambiguous evidence is supplied",
  () => {
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "android_notification_listener",
        accountCurrency: "CAD",
        tx: {
          currency: "CAD",
          note: "Model guessed USD for this purchase",
          currencyEvidenceRaw: "$",
          currencyEvidenceType: "ambiguous_symbol",
          currencyAmbiguous: true,
        },
      }),
      "CAD",
    );
  },
);

Deno.test(
  "wallet capture preserves AI-verified explicit currency without locale parsing",
  () => {
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "android_notification_listener",
        accountCurrency: "AED",
        tx: {
          currency: "AED",
          currencyEvidenceRaw: "د.إ",
          currencyEvidenceType: "ai_notification_explicit",
        },
      }),
      "AED",
    );
  },
);

Deno.test("wallet capture preserves AI account-context currency", () => {
  assertEquals(
    resolveWalletCaptureCurrency({
      captureSource: "android_notification_listener",
      accountCurrency: "CAD",
      tx: {
        currency: "CAD",
        currencyEvidenceRaw: "$",
        currencyEvidenceType: "ai_account_context",
        currencyAmbiguous: true,
      },
    }),
    "CAD",
  );
  assertEquals(
    usesAiAccountCurrencyContext({
      currency: "CAD",
      currencyEvidenceType: "ai_account_context",
    }),
    true,
  );
  assertEquals(
    usesAiAccountCurrencyContext({
      currency: "CAD",
      currencyEvidenceType: "ai_notification_explicit",
    }),
    false,
  );
});

Deno.test(
  "wallet capture preserves server-verified user preferred currency",
  () => {
    const tx = {
      currency: "SGD",
      currencyEvidenceRaw: "$",
      currencyEvidenceType: "ai_user_preference",
      currencyAmbiguous: true,
    };
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "android_notification_listener",
        preferredCurrency: "SGD",
        tx,
      }),
      "SGD",
    );
    assertEquals(usesAiUserPreferredCurrency(tx), true);
    assertEquals(usesAiAccountCurrencyContext(tx), false);
  },
);

Deno.test(
  "wallet capture currency keeps non-Android explicit payload behavior",
  () => {
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "ios_wallet_shortcut",
        preferredCurrency: "CAD",
        tx: { currency: "USD" },
      }),
      "USD",
    );
  },
);

Deno.test(
  "an Apple Pay capture without a currency uses its wallet's currency, not the preferred one",
  () => {
    // Support ticket: a CZK 862.40 payment into a CZK wallet, preferred EUR.
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "ios_wallet_shortcut",
        preferredCurrency: "EUR",
        accountCurrency: "CZK",
        tx: {},
      }),
      "CZK",
    );
    // An explicit currency is kept as written; the handler refuses it when
    // it contradicts the wallet.
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "ios_wallet_shortcut",
        preferredCurrency: "EUR",
        accountCurrency: "CZK",
        tx: { currency: "USD" },
      }),
      "USD",
    );
    // No wallet: the shortcut's documented preferred-currency default. A
    // currency the client claims for an unverified wallet is not used.
    assertEquals(
      resolveWalletCaptureCurrency({
        captureSource: "ios_wallet_shortcut",
        preferredCurrency: "EUR",
        tx: { accountCurrency: "CZK" },
      }),
      "EUR",
    );
  },
);

Deno.test("wallet capture idempotency key tells merchants apart in every script", () => {
  const keyFor = (merchantName: string) =>
    buildWalletCaptureIdempotencyKey({
      captureSource: "android_notification_listener",
      userId: "user-1",
      transactionType: "expense" as const,
      amountCents: 50000,
      currency: "JPY",
      date: "2026-03-11",
      explicitKey: null,
      householdId: null,
      isPortfolio: false,
      merchantName,
    });

  const pairs = [
    ["スターバックス", "ローソン"],
    ["星巴克", "全家便利商店"],
    ["ستاربكس", "كارفور"],
    ["Кофейня", "Пятёрочка"],
    ["स्टारबक्स", "बिग बाज़ार"],
    ["Café Nero", "Caffè Nero Express"],
  ];
  for (const [first, second] of pairs) {
    assertEquals(keyFor(first) === keyFor(second), false, `${first} / ${second}`);
  }
  // Spacing, case and punctuation still do not make a new key.
  assertEquals(keyFor("スターバックス  コーヒー"), keyFor("スターバックス・コーヒー"));
  assertEquals(keyFor("Trader Joe's"), keyFor("TRADER JOE S"));
  // An ASCII name keeps exactly the key it had before.
  assertEquals(
    keyFor("Trader Joe's #552").split("|")[5],
    "trader joe s 552",
  );
});

Deno.test("a capture saved under the legacy key is recognized only with matching merchant evidence", () => {
  const partsFor = (merchantName: string, explicitKey: string | null = null) => ({
    captureSource: "android_notification_listener",
    userId: "user-1",
    transactionType: "expense" as const,
    amountCents: 50000,
    currency: "JPY",
    date: "2026-03-11",
    explicitKey,
    householdId: null,
    isPortfolio: false,
    merchantName,
  });

  // Before the change, every non-Latin merchant produced this same key.
  const starbucks = buildLegacyWalletCaptureIdempotencyKey(partsFor("スターバックス"));
  const lawson = buildLegacyWalletCaptureIdempotencyKey(partsFor("ローソン"));
  assertEquals(typeof starbucks, "string");
  assertEquals(starbucks, lawson);
  assertEquals(starbucks!.split("|")[5], "");
  // ...which is why the key alone is not evidence of the same purchase.
  assertEquals(sameWalletCaptureMerchant("スターバックス", "ローソン"), false);
  assertEquals(sameWalletCaptureMerchant("スターバックス", "スターバックス "), true);
  assertEquals(sameWalletCaptureMerchant("Café Nero", "CAFÉ  NERO"), true);
  assertEquals(sameWalletCaptureMerchant("ستاربكس", "كارفور"), false);
  assertEquals(sameWalletCaptureMerchant("", ""), false);
  assertEquals(sameWalletCaptureMerchant(null, "ローソン"), false);

  // An accented Latin merchant also had a different, lossy legacy key.
  assertEquals(
    buildLegacyWalletCaptureIdempotencyKey(partsFor("Café Nero"))!.split("|")[5],
    "caf nero",
  );
  // No transition is needed where the key never changed.
  assertEquals(buildLegacyWalletCaptureIdempotencyKey(partsFor("Starbucks")), null);
  assertEquals(
    buildLegacyWalletCaptureIdempotencyKey(partsFor("スターバックス", "client-key-1")),
    null,
  );
});

Deno.test("a retry across the key change is not saved twice, and a different purchase is not merged", async () => {
  const fakeDatabase = (rows: {
    expense?: Record<string, unknown> | null;
    claim?: Record<string, unknown> | null;
  }) => ({
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          filters[column] = value;
          return query;
        },
        maybeSingle: () => {
          const row = table === "expenses" ? rows.expense : rows.claim;
          const keyColumn = table === "expenses"
            ? "wallet_capture_idempotency_key"
            : "key";
          const matches = row && filters[keyColumn] === "legacy-key" &&
            filters.user_id === "user-1";
          return Promise.resolve({ data: matches ? row : null, error: null });
        },
      };
      return query;
    },
  });
  const capture = {
    legacyKey: "legacy-key",
    userId: "user-1",
    merchant: "スターバックス",
    merchantDisplay: "スターバックス",
    description: "スターバックス ¥500",
    captureSource: "android_notification_listener",
  };
  const savedRow = {
    id: "expense-1",
    category: "coffee & tea",
    amount_cents: 50000,
    currency: "JPY",
    merchant: "スターバックス",
    raw_text: "スターバックス ¥500",
  };

  // The same capture, saved before the key change: returned as a duplicate.
  const retry = await findCaptureSavedUnderLegacyKey(
    fakeDatabase({ expense: savedRow }),
    capture,
  );
  assertEquals(retry?.status, "saved");
  if (retry?.status === "saved") {
    assertEquals(retry.response.duplicate, true);
    assertEquals((retry.response.data as { id: string }).id, "expense-1");
  }

  // A different merchant that only shared the lossy legacy key: not merged.
  assertEquals(
    await findCaptureSavedUnderLegacyKey(
      fakeDatabase({ expense: { ...savedRow, merchant: "ローソン", raw_text: "ローソン ¥500" } }),
      capture,
    ),
    null,
  );
  // The user renamed the merchant afterwards: the description still matches.
  assertEquals(
    (await findCaptureSavedUnderLegacyKey(
      fakeDatabase({ expense: { ...savedRow, merchant: "Starbucks" } }),
      capture,
    ))?.status,
    "saved",
  );
  // Still being processed by the earlier deployment: retry later, no second save.
  assertEquals(
    await findCaptureSavedUnderLegacyKey(
      fakeDatabase({ claim: { id: "c1", result: null, created_at: new Date().toISOString() } }),
      capture,
    ),
    { status: "processing" },
  );
  // An abandoned claim, another user's row, or no legacy key: proceed.
  assertEquals(
    await findCaptureSavedUnderLegacyKey(
      fakeDatabase({ claim: { id: "c1", result: null, created_at: "2026-01-01T00:00:00Z" } }),
      capture,
    ),
    null,
  );
  assertEquals(
    await findCaptureSavedUnderLegacyKey(
      fakeDatabase({ expense: savedRow }),
      { ...capture, userId: "user-2" },
    ),
    null,
  );
  assertEquals(
    await findCaptureSavedUnderLegacyKey(
      fakeDatabase({ expense: savedRow }),
      { ...capture, legacyKey: null },
    ),
    null,
  );
});

Deno.test("a legacy capture's merchant or note is never read as a currency", () => {
  const currencyFor = (tx: Record<string, unknown>) =>
    resolveWalletCaptureCurrency({
      captureSource: "android_notification_listener",
      preferredCurrency: "USD",
      accountCurrency: "USD",
      tx,
    });
  assertEquals(currencyFor({ currency: "USD", merchantName: "Pen Island", note: "Pen Island 5.00" }), "USD");
  assertEquals(currencyFor({ currency: "USD", rawMerchant: "TRY AGAIN CAFE", note: "Paid 12.00" }), "USD");
  assertEquals(currencyFor({ currency: "USD", merchantName: "Bob's Top Cup" }), "USD");
  // Notation beside the amount is still honoured for these clients.
  assertEquals(currencyFor({ currency: "USD", note: "You paid PEN 5.00 at Tottus" }), "PEN");
});

Deno.test("wallet capture idempotency key varies by merchant and scope", () => {
  const base = {
    captureSource: "ios_wallet_shortcut",
    userId: "user-1",
    transactionType: "expense" as const,
    amountCents: 1299,
    currency: "USD",
    date: "2026-03-11",
  };

  const coffee = buildWalletCaptureIdempotencyKey({
    ...base,
    explicitKey: null,
    householdId: null,
    isPortfolio: false,
    merchantName: "Starbucks",
  });
  const groceries = buildWalletCaptureIdempotencyKey({
    ...base,
    explicitKey: null,
    householdId: null,
    isPortfolio: false,
    merchantName: "Trader Joe's",
  });
  const portfolio = buildWalletCaptureIdempotencyKey({
    ...base,
    explicitKey: null,
    householdId: "household-1",
    isPortfolio: true,
    merchantName: "Starbucks",
  });

  assertEquals(coffee === groceries, false);
  assertEquals(coffee === portfolio, false);
});

Deno.test("wallet capture idempotency key varies by transaction type", () => {
  const base = {
    explicitKey: null,
    captureSource: "android_notification_listener",
    userId: "user-1",
    householdId: null,
    isPortfolio: false,
    merchantName: "Acme",
    amountCents: 5000,
    currency: "USD",
    date: "2026-03-11",
  };

  const expense = buildWalletCaptureIdempotencyKey({
    ...base,
    transactionType: "expense",
  });
  const income = buildWalletCaptureIdempotencyKey({
    ...base,
    transactionType: "income",
  });

  assertEquals(expense === income, false);
});

Deno.test("wallet capture idempotency key scopes explicit key by user", () => {
  assertEquals(
    buildWalletCaptureIdempotencyKey({
      explicitKey: "provided-key",
      captureSource: "android_notification_listener",
      userId: "user-1",
      householdId: null,
      isPortfolio: false,
      merchantName: "Coffee",
      amountCents: 500,
      currency: "USD",
      date: "2026-03-11",
    }),
    "wallet_capture:user-1:provided-key",
  );
});

Deno.test(
  "wallet capture idempotency claim staleness handles fresh and stale claims",
  () => {
    const nowMs = new Date("2026-03-16T12:00:00.000Z").getTime();

    assertEquals(
      isWalletCaptureIdempotencyClaimStale(
        "2026-03-16T11:59:30.000Z",
        nowMs,
        120_000,
      ),
      false,
    );

    assertEquals(
      isWalletCaptureIdempotencyClaimStale(
        "2026-03-16T11:57:30.000Z",
        nowMs,
        120_000,
      ),
      true,
    );
  },
);

Deno.test("wallet capture scope rejects unauthorized household access", () => {
  let errorMessage = "";
  try {
    resolveWalletCaptureScope({
      requestedHouseholdId: "household-1",
      isPortfolio: true,
      hasMembership: false,
      householdMemberCount: 0,
    });
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  }

  assertEquals(errorMessage, "UNAUTHORIZED_HOUSEHOLD_SCOPE");
});

Deno.test(
  "wallet capture scope preserves portfolio without split and household with split",
  () => {
    assertEquals(
      resolveWalletCaptureScope({
        requestedHouseholdId: "household-1",
        isPortfolio: true,
        hasMembership: true,
        householdMemberCount: 0,
      }),
      { householdId: "household-1", requiresHouseholdSplit: false },
    );

    assertEquals(
      resolveWalletCaptureScope({
        requestedHouseholdId: "household-1",
        isPortfolio: false,
        hasMembership: true,
        householdMemberCount: 2,
      }),
      { householdId: "household-1", requiresHouseholdSplit: true },
    );
  },
);

Deno.test("wallet capture local date supports UTC offset strings", () => {
  const baseDate = new Date("2026-04-15T18:30:00.000Z");

  assertEquals(getLocalYyyyMmDdInTimeZone("UTC+08:00", baseDate), "2026-04-16");
  assertEquals(getLocalYyyyMmDdInTimeZone("UTC-05:30", baseDate), "2026-04-15");
});

Deno.test("wallet capture normalizes explicit recurring schedules", () => {
  assertEquals(
    normalizeWalletCaptureRecurrenceRule(
      {
        isRecurring: true,
        recurrenceRule: {
          frequency: "MONTHLY",
          anchor_date: "2026-07-15",
          interval: 2,
        },
      },
      "2026-07-15",
    ),
    {
      frequency: "monthly",
      anchor_date: "2026-07-15",
      interval: 2,
    },
  );
});

Deno.test("wallet capture rejects incomplete recurring schedules", () => {
  assertEquals(
    normalizeWalletCaptureRecurrenceRule(
      {
        isRecurring: true,
        recurrenceRule: { frequency: "sometimes" },
      },
      "2026-07-15",
    ),
    null,
  );
});

Deno.test(
  "wallet capture resolves an existing same-currency default account",
  async () => {
    let receivedArgs: Record<string, unknown> | null = null;
    const supabase = {
      rpc: (name: string, args: Record<string, unknown>) => {
        assertEquals(name, "resolve_default_account");
        receivedArgs = args;
        return Promise.resolve({ data: "wallet-eur", error: null });
      },
    };

    const accountId = await resolveWalletCaptureDefaultAccount(supabase, {
      userId: "user-1",
      householdId: null,
      currency: "EUR",
    });

    assertEquals(accountId, "wallet-eur");
    assertEquals(receivedArgs, {
      p_user_id: "user-1",
      p_household_id: null,
      p_currency: "EUR",
    });
  },
);

Deno.test(
  "wallet capture remains unbound when no default account exists",
  async () => {
    const supabase = {
      rpc: () => Promise.resolve({ data: null, error: null }),
    };

    const accountId = await resolveWalletCaptureDefaultAccount(supabase, {
      userId: "user-1",
      householdId: null,
      currency: "EUR",
    });

    assertEquals(accountId, null);
  },
);
