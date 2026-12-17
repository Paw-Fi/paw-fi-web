import {
  invokeTransactionSave,
  normalizeTransactionToolArgs,
} from "./transaction-tool.ts";
import {
  resolveWalletForTransactionToolCall,
  resolveWalletTransactionCurrency,
} from "./wallet-scope.ts";
import { buildRecurrenceRule } from "./date-utils.ts";

function assertEquals(actual: unknown, expected: unknown, message?: string) {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `${message ?? "assertEquals failed"}\nactual: ${actualJson}\nexpected: ${expectedJson}`,
    );
  }
}

function createMockInvoker() {
  const calls: Array<{ functionName: string; options: any }> = [];
  return {
    calls,
    invoker: {
      functions: {
        invoke: async (functionName: string, options?: any) => {
          calls.push({ functionName, options });
          return { data: { success: true }, error: null };
        },
      },
    },
  };
}

Deno.test(
  "invokeTransactionSave preserves shared income split payload",
  async () => {
    const mock = createMockInvoker();
    const customSplits = {
      splitType: "amount",
      memberSplits: [
        { userId: "11111111-1111-4111-8111-111111111111", amount: 30 },
        { userId: "22222222-2222-4222-8222-222222222222", amount: 70 },
      ],
    };

    await invokeTransactionSave(
      mock.invoker,
      "internal-key",
      "00000000-0000-4000-8000-000000000000",
      {
        type: "income",
        amount: 100,
        category: "salary",
        currency: "USD",
        date: "2026-05-20",
        householdId: "33333333-3333-4333-8333-333333333333",
        payerUserId: "11111111-1111-4111-8111-111111111111",
        customSplits,
      },
    );

    assertEquals(mock.calls.length, 1);
    assertEquals(mock.calls[0].functionName, "save-income");
    assertEquals(
      mock.calls[0].options.body.payerUserId,
      customSplits.memberSplits[0].userId,
    );
    assertEquals(mock.calls[0].options.body.customSplits, customSplits);
  },
);

Deno.test(
  "invokeTransactionSave treats negative signed amount as expense",
  async () => {
    const mock = createMockInvoker();

    await invokeTransactionSave(
      mock.invoker,
      "internal-key",
      "00000000-0000-4000-8000-000000000000",
      {
        type: "income",
        amount: -42.5,
        category: "food",
        currency: "USD",
        date: "2026-05-20",
      },
    );

    assertEquals(mock.calls.length, 1);
    assertEquals(mock.calls[0].functionName, "save-expense");
    assertEquals(mock.calls[0].options.body.amount, 42.5);
  },
);

Deno.test(
  "transaction tools preserve canonical merchant identity from analysis",
  async () => {
    const merchantId = "44444444-4444-4444-8444-444444444444";
    const normalized = normalizeTransactionToolArgs({
      type: "expense",
      amount: 18.5,
      category: "food",
      currency: "GBP",
      merchant: "Tesco",
      merchant_id: merchantId,
      merchant_structured_name: "Tesco",
    });

    assertEquals(normalized, {
      ok: true,
      transaction: {
        type: "expense",
        amount: 18.5,
        category: "food",
        currency: "GBP",
        merchant: "Tesco",
        merchantId,
        merchantStructuredName: "Tesco",
      },
    });
    if (!normalized.ok) throw new Error(normalized.error);

    const mock = createMockInvoker();
    await invokeTransactionSave(
      mock.invoker,
      "internal-key",
      "00000000-0000-4000-8000-000000000000",
      {
        ...normalized.transaction,
        date: "2026-09-17",
        currency: normalized.transaction.currency!,
      },
    );

    assertEquals(mock.calls[0].options.body.merchantId, merchantId);
    assertEquals(mock.calls[0].options.body.merchantStructuredName, "Tesco");
  },
);

Deno.test(
  "normalizeTransactionToolArgs preserves an explicit transaction currency",
  () => {
    const result = normalizeTransactionToolArgs(
      {
        type: "expense",
        amount: 25,
        category: "food",
        currency: "MYR",
      },
      {
        currency: "EUR",
        currencyEvidenceText: "Log lunch for 25 ringgit",
      },
    );

    assertEquals(result, {
      ok: true,
      transaction: {
        type: "expense",
        amount: 25,
        category: "food",
        currency: "MYR",
      },
    });
  },
);

Deno.test(
  "normalizeTransactionToolArgs keeps ambiguous symbols on the preferred currency",
  () => {
    const result = normalizeTransactionToolArgs(
      {
        type: "expense",
        amount: 12.5,
        category: "food",
        currency: "USD",
      },
      {
        currency: "CAD",
        currencyEvidenceText: "Log coffee for $12.50",
      },
    );

    assertEquals(result, {
      ok: true,
      transaction: {
        type: "expense",
        amount: 12.5,
        category: "food",
        currency: "CAD",
      },
    });
  },
);

Deno.test(
  "normalizeTransactionToolArgs never derives a currency from the user's words",
  () => {
    const currencyFor = (currency: string | undefined, text: string) => {
      const result = normalizeTransactionToolArgs(
        { type: "expense", amount: 5, category: "food", currency },
        { currency: "USD", currencyEvidenceText: text },
      );
      if (!result.ok) throw new Error(result.error);
      return result.transaction.currency;
    };

    // Words that happen to spell an ISO code are not currency evidence.
    assertEquals(currencyFor(undefined, "bought a pen 5"), "USD");
    assertEquals(currencyFor(undefined, "try the new cafe 5"), "USD");
    assertEquals(currencyFor("USD", "MAD BURGER 5"), "USD");
    // The model's reading stands in any language, with no word list.
    assertEquals(currencyFor("JPY", "ランチ 1200円"), "JPY");
    assertEquals(currencyFor("TRY", "kahve 80 lira"), "TRY");
    assertEquals(currencyFor("MYR", "Log lunch for MYR 25"), "MYR");
  },
);

Deno.test(
  "normalizeTransactionToolArgs keeps a stated currency and never defaults an unresolved one",
  () => {
    const save = (args: Record<string, unknown>, text: string, preferred = "CAD") =>
      normalizeTransactionToolArgs(
        { type: "expense", amount: 20, category: "food", ...args },
        { currency: preferred, currencyEvidenceText: text },
      );
    const currencyOf = (result: ReturnType<typeof save>) =>
      result.ok ? result.transaction.currency : `error: ${result.error}`;

    assertEquals(
      currencyOf(save({ currency: "EUR", currency_source: "stated", currency_evidence: "EUR" }, "lunch 20 EUR")),
      "EUR",
    );
    assertEquals(
      currencyOf(save({ currency: "JPY", currency_source: "stated", currency_evidence: "円" }, "ランチ 500円")),
      "JPY",
    );
    // The symbol the user's own currency shares, plus words that name another.
    assertEquals(
      currencyOf(
        save(
          { currency: "USD", currency_source: "stated", currency_evidence: "US dollars" },
          "lunch $20 US dollars",
        ),
      ),
      "USD",
    );
    assertEquals(
      currencyOf(save({ currency: "USD", currency_source: "stated", currency_evidence: "美元" }, "午餐 $20 美元")),
      "USD",
    );
    // No currency given: the preferred currency, by the model's own account.
    assertEquals(currencyOf(save({ currency_source: "default" }, "lunch 20")), "CAD");
    assertEquals(currencyOf(save({ currency: "USD", currency_evidence: "$" }, "lunch $20")), "CAD");

    // Named but unresolved: the save is refused so the bot asks.
    for (
      const [args, text] of [
        [{ currency_source: "unresolved" }, "lunch 20 dinars"],
        [{ currency_source: "stated" }, "almuerzo 20 pesos"],
        [{ currency: "USD", currency_source: "stated" }, "lunch $20"],
      ] as const
    ) {
      const result = save(args, text);
      assertEquals(result.ok, false, text);
      if (!result.ok) assertEquals(result.error.includes("Nothing was saved") || result.error.includes("nothing was saved"), true, text);
    }
  },
);

Deno.test(
  "normalizeTransactionToolArgs never guesses the day/month order of a model's date",
  () => {
    const dateFor = (date: unknown) => {
      const result = normalizeTransactionToolArgs(
        { type: "expense", amount: 5, category: "food", date },
        { currency: "USD", date: "2026-05-20" },
      );
      return result.ok ? result.transaction.date : "rejected";
    };
    assertEquals(dateFor("2026-04-03"), "2026-04-03");
    assertEquals(dateFor("2026-04-03T10:15:00Z"), "2026-04-03");
    assertEquals(dateFor(undefined), "2026-05-20");
    assertEquals(dateFor(""), "2026-05-20");
    // 03/04 is March in one country and April in another.
    assertEquals(dateFor("03/04/2026"), "rejected");
    assertEquals(dateFor("3.4.2026"), "rejected");
    assertEquals(dateFor("April 3, 2026"), "rejected");
    assertEquals(dateFor("2026-02-30"), "rejected");
  },
);

Deno.test(
  "normalizeTransactionToolArgs rejects an unsupported explicit currency",
  () => {
    const result = normalizeTransactionToolArgs(
      {
        type: "expense",
        amount: 10,
        category: "food",
        currency: "KWD",
      },
      {
        currency: "EUR",
        currencyEvidenceText: "Log lunch for 10 Kuwaiti dinars",
      },
    );

    assertEquals(result, {
      ok: false,
      error: "Unsupported currency. Ask the user to confirm the currency.",
      code: "CURRENCY_UNSUPPORTED",
      error_kind: "refusal",
    });
  },
);

Deno.test(
  "an explicit transaction currency cannot be replaced by a selected wallet",
  () => {
    const normalized = normalizeTransactionToolArgs(
      {
        type: "expense",
        amount: 25,
        category: "food",
        currency: "MYR",
      },
      {
        currency: "EUR",
        currencyEvidenceText: "Log lunch for 25 ringgit",
      },
    );

    if (!normalized.ok) throw new Error(normalized.error);

    assertEquals(
      resolveWalletTransactionCurrency({
        wallet: {
          accountId: "00000000-0000-4000-8000-000000000000",
          currency: "EUR",
        },
        walletName: "Euro wallet",
        transactionCurrency: normalized.transaction.currency,
        fallbackCurrency: "EUR",
        hasExplicitCurrency: true,
      }),
      {
        error:
          "Transaction currency must match the selected wallet currency (EUR).",
        code: "CURRENCY_MISMATCH",
        error_kind: "refusal",
      },
    );
  },
);

Deno.test(
  "an empty wallet hint is rejected instead of clearing account_id",
  async () => {
    const result = await resolveWalletForTransactionToolCall(
      {
        from: () => {
          throw new Error("A malformed wallet hint must not query accounts.");
        },
      },
      "00000000-0000-4000-8000-000000000000",
      null,
      { wallet_id: null },
    );

    assertEquals(result, {
      error: "Wallet id must be a non-empty UUID.",
      code: "INVALID_ARGUMENT",
      error_kind: "refusal",
    });
  },
);

Deno.test(
  "object-form recurring rules default an omitted frequency to monthly",
  () => {
    assertEquals(
      buildRecurrenceRule(
        { recurrence_rule: { anchor_date: "2026-08-04" } },
        "2026-08-04",
      ),
      { anchor_date: "2026-08-04", frequency: "monthly" },
    );
  },
);
