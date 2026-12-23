/// <reference lib="deno.ns" />

// Owner rule (2026-12-23): an entry that names no currency gets the user's
// saved one, else USD. That USD is a guess, and the save says so, so it is
// never stored as the user's own choice.

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  e2e,
  loadWebhookHandler,
  type Outcome,
  type Scenario,
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

const handlers: Record<string, WebhookHandler> = {};
let nextId = 47000;

/** One message to the Telegram bot, or to the chat inside the app. */
async function turn(
  channel: "telegram" | "app",
  scenario: Scenario,
  text: string,
): Promise<Outcome> {
  const module = channel === "telegram"
    ? "telegram-ai-bot"
    : "twilio-whatsapp-ai-bot";
  return await withBotBackend(scenario, async () => {
    handlers[module] ??= await loadWebhookHandler(`../${module}/index.ts`);
    const id = nextId++;
    const response = await handlers[module](
      new Request(`https://bot.test.invalid/${module}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(channel === "telegram"
            ? { "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET }
            : { Authorization: "Bearer test-user-jwt" }),
        },
        body: JSON.stringify(
          channel === "telegram"
            ? {
              update_id: id,
              message: {
                message_id: id,
                text,
                chat: { id: 474747, type: "private" },
                from: { id: 474747, language_code: "ja" },
              },
            }
            : { message: text, client_message_id: crypto.randomUUID() },
        ),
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
  description: "コーヒー",
  request_item: 1,
};
const scenario = (
  args: Record<string, unknown>,
  preferredCurrency: string | null,
  more: Partial<Scenario> = {},
): Scenario => ({
  model: [
    { calls: [{ name: "add_transaction", args: { ...COFFEE, ...args } }] },
    { reply: { kind: "conversation", text: "記録しました。" } },
  ],
  verifier: [{}],
  preferredCurrency,
  ...more,
});
const saved = (outcome: Outcome) => {
  assertEquals(outcome.saveCalls.length, 1);
  const { currency, currencyIsFallback } = outcome.saveCalls[0];
  return [currency, currencyIsFallback];
};

for (const channel of ["telegram", "app"] as const) {
  e2e(`${channel}: an entry without a currency is saved in the saved currency, else as a USD guess`, async () => {
    for (
      const [text, args] of [
        ["コーヒー 5", {}],
        ["قهوة ٥", { currency_source: "default" }],
        // The model filled in the default it was told about.
        ["кофе 5", { currency: "USD", currency_source: "default" }],
        // A sign several currencies share names none.
        ["कॉफ़ी $5", { currency: "$", currency_evidence: "$5" }],
        // Whatever the model claims, "$" does not name USD.
        ["कॉफ़ी $5", {
          currency: "USD",
          currency_source: "stated",
          currency_evidence: "$5",
        }],
        ["कॉफ़ी $5", {
          currency: "USD",
          currency_source: "inferred",
          currency_evidence: "$",
        }],
        ["コーヒー 5", { currency: "USD", currency_source: "stated" }],
      ] as const
    ) {
      assertEquals(
        saved(await turn(channel, scenario(args, null), text)),
        ["USD", true],
        text,
      );
    }
    assertEquals(
      saved(await turn(channel, scenario({}, "MXN"), "コーヒー 5")),
      ["MXN", undefined],
    );
  });

  e2e(`${channel}: USD the user stated is their own currency`, async () => {
    assertEquals(
      saved(
        await turn(
          channel,
          scenario({
            currency: "USD",
            currency_source: "stated",
            currency_evidence: "5米ドル",
          }, null),
          "コーヒー 5米ドル",
        ),
      ),
      ["USD", undefined],
    );
  });
}

e2e("USD the model copies from a receipt's draft is still a guess", async () => {
  // The user's own words are only a note that a photo was sent.
  for (const currency_source of ["stated", "inferred", undefined]) {
    assertEquals(
      saved(
        await turn(
          "telegram",
          scenario({
            currency: "USD",
            currency_source,
            currency_evidence: "TOTAL 5.00 USD",
          }, null),
          "[写真を送信]",
        ),
      ),
      ["USD", true],
    );
  }
  // Another currency on the receipt is no default.
  assertEquals(
    saved(
      await turn(
        "telegram",
        scenario({
          currency: "JPY",
          currency_source: "stated",
          currency_evidence: "合計 500円",
        }, null),
        "[写真を送信]",
      ),
    ),
    ["JPY", undefined],
  );
});

e2e("a chosen wallet's currency is no guess", async () => {
  const wallet = {
    id: "a0000000-0000-4000-8000-0000000000ca",
    name: "Visa",
    user_id: USER_ID,
    household_id: null,
    is_default: false,
    is_archived: false,
    currency: "USD",
  };
  assertEquals(
    saved(
      await turn(
        "telegram",
        scenario({ wallet_name: "Visa" }, null, {
          tables: { accounts: [wallet] },
        }),
        "コーヒー 5 Visa",
      ),
    ),
    ["USD", undefined],
  );
});

e2e("a recurring payment follows the same rule", async () => {
  const add = (args: Record<string, unknown>, currency: string | null) =>
    turn("telegram", {
      model: [
        {
          calls: [{
            name: "manage_recurring",
            args: {
              action: "add",
              type: "expense",
              amount: 5,
              category: "subscriptions",
              description: "動画",
              frequency: "monthly",
              ...args,
            },
          }],
        },
        { reply: { kind: "conversation", text: "登録しました。" } },
      ],
      verifier: [{}],
      preferredCurrency: currency,
    }, "動画 毎月 5");
  assertEquals(saved(await add({}, null)), ["USD", true]);
  assertEquals(saved(await add({}, "MXN")), ["MXN", undefined]);
});

e2e("a currency the user sets in the same message is no guess", async () => {
  const outcome = await turn("telegram", {
    model: [
      {
        calls: [
          { name: "set_currency", args: { currency: "MXN" } },
          { name: "add_transaction", args: COFFEE },
        ],
      },
      { reply: { kind: "conversation", text: "記録しました。" } },
    ],
    verifier: [{}],
    preferredCurrency: null,
  }, "通貨はメキシコペソ。コーヒー 5");
  assertEquals(saved(outcome), ["MXN", undefined]);
});
