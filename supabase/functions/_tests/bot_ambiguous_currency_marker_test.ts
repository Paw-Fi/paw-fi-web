/// <reference lib="deno.ns" />

// Owner rule (2026-12-22): a bare "$" from a user whose currency is not
// written with it is never saved as USD; the bot asks. With a wallet chosen,
// the wallet's currency is the one the marker is read against.

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  e2e,
  loadWebhookHandler,
  SAVED_ROW,
  type Scenario,
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

let telegram: WebhookHandler | null = null;

async function telegramTurn(
  scenario: Scenario,
  text: string,
  updateId: number,
) {
  return await withBotBackend(scenario, async () => {
    telegram ??= await loadWebhookHandler("../telegram-ai-bot/index.ts");
    const response = await telegram(
      new Request("https://bot.test.invalid/telegram-ai-bot", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: updateId,
          message: {
            message_id: updateId,
            text,
            chat: { id: 434343, type: "private" },
            from: { id: 434343, language_code: "ru" },
          },
        }),
      }),
    );
    assertEquals(response.status, 200);
    await response.body?.cancel();
  });
}

const COFFEE = {
  type: "expense",
  amount: 5,
  category: "coffee & tea",
  description: "Кофе",
  currency_source: "stated",
  request_item: 1,
};

e2e(
  "a EUR user's bare dollar sign is asked about, never saved as USD",
  async () => {
    for (const [index, currencyArgs] of [
      { currency: "USD", currency_evidence: "$5" },
      { currency: "$", currency_evidence: "$5" },
    ].entries()) {
      const outcome = await telegramTurn(
        {
          model: [
            {
              calls: [
                {
                  name: "add_transaction",
                  args: { ...COFFEE, ...currencyArgs },
                },
              ],
            },
            { reply: { kind: "conversation", text: "В какой валюте?" } },
          ],
          verifier: [{}],
        },
        "Кофе $5",
        42001 + index,
      );
      assertEquals(outcome.saveCalls, [], JSON.stringify(currencyArgs));
    }
  },
);

e2e("a EUR user's dollar sign the model did not quote is asked about", async () => {
  const outcome = await telegramTurn(
    {
      model: [
        {
          calls: [{
            name: "add_transaction",
            args: { ...COFFEE, currency: "EUR", currency_source: "default" },
          }],
        },
        { reply: { kind: "conversation", text: "В какой валюте?" } },
      ],
      verifier: [{}],
    },
    "Кофе $5",
    42005,
  );
  assertEquals(outcome.saveCalls, []);
});

e2e("a dollar sign on a chosen CAD wallet is saved as CAD", async () => {
  const walletId = "a0000000-0000-4000-8000-0000000000ca";
  const outcome = await telegramTurn(
    {
      model: [
        {
          calls: [
            {
              name: "add_transaction",
              args: {
                ...COFFEE,
                amount: 12,
                currency: "$",
                currency_evidence: "$12",
                wallet_name: "Visa",
              },
            },
          ],
        },
        { reply: { kind: "conversation", text: "Готово." } },
      ],
      verifier: [{}],
      tables: {
        accounts: [
          {
            id: walletId,
            name: "Visa",
            user_id: USER_ID,
            household_id: null,
            is_default: false,
            is_archived: false,
            currency: "CAD",
          },
        ],
      },
      saveExpense: {
        status: 200,
        body: {
          success: true,
          data: {
            ...SAVED_ROW,
            amount_cents: 1200,
            currency: "CAD",
            account_id: walletId,
          },
        },
      },
    },
    "Кофе $12 с карты Visa",
    42010,
  );
  assertEquals(outcome.saveCalls.length, 1);
  assertEquals(outcome.saveCalls[0].currency, "CAD");
});

// The same rule when the user changes a transaction's currency: "$" is read
// against the transaction's wallet, otherwise the user's default currency.
const TRANSACTION_ID = "dddddddd-0000-4000-8000-0000000000aa";
const CAD_WALLET_ID = "a0000000-0000-4000-8000-0000000000cb";

async function updateCurrencyTurn(
  currency: string,
  accountId: string | null,
  updateId: number,
  extraUpdates: Record<string, unknown> = {},
) {
  return await telegramTurn(
    {
      model: [
        {
          calls: [{
            name: "update_transaction",
            args: {
              transaction_id: TRANSACTION_ID,
              updates: { currency, ...extraUpdates },
              request_item: 1,
            },
          }],
        },
        { reply: { kind: "conversation", text: "Готово." } },
      ],
      verifier: [{}],
      transactionsById: [{
        id: TRANSACTION_ID,
        user_id: USER_ID,
        household_id: null,
        account_id: accountId,
        amount_cents: 1200,
        currency: accountId ? "CAD" : "EUR",
        date: "2026-12-20",
        category: "coffee & tea",
        raw_text: "Кофе",
        merchant: null,
        type: "expense",
      }],
      tables: {
        accounts: [{
          id: CAD_WALLET_ID,
          name: "Visa",
          user_id: USER_ID,
          household_id: null,
          is_default: false,
          is_archived: false,
          currency: "CAD",
        }],
      },
      functions: {
        "update-expense": {
          status: 200,
          body: { success: true, updated: { id: TRANSACTION_ID } },
        },
      },
    },
    `Это было ${currency}`,
    updateId,
  );
}

const updateCurrencies = (outcome: { functionCalls: Array<{ name: string; body: unknown }> }) =>
  outcome.functionCalls
    .filter((call) => call.name === "update-expense")
    .map((call) =>
      ((call.body as { updates?: { currency?: unknown } }).updates ?? {})
        .currency
    );

e2e("a EUR user's bare dollar sign never changes a transaction to USD", async () => {
  assertEquals(updateCurrencies(await updateCurrencyTurn("$", null, 42020)), []);
});

e2e("a dollar sign on a transaction in a CAD wallet is CAD", async () => {
  assertEquals(
    updateCurrencies(await updateCurrencyTurn("$", CAD_WALLET_ID, 42021)),
    ["CAD"],
  );
});

e2e("a dollar sign with a CAD wallet chosen in the same change is CAD", async () => {
  assertEquals(
    updateCurrencies(
      await updateCurrencyTurn("$", null, 42024, { wallet_name: "Visa" }),
    ),
    ["CAD"],
  );
});

e2e("a currency that names one is sent as its code", async () => {
  assertEquals(updateCurrencies(await updateCurrencyTurn("US$", null, 42022)), ["USD"]);
  assertEquals(updateCurrencies(await updateCurrencyTurn("€", null, 42023)), ["EUR"]);
});
