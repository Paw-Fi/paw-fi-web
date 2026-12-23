/// <reference lib="deno.ns" />

// Edits of Space transactions through the bots: the real Telegram handler runs
// through bot_e2e_harness.ts, and the test reads what update-expense is asked.

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  e2e,
  type Json,
  loadWebhookHandler,
  type Scenario,
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

const SPACE = "11111111-1111-4111-8111-111111111111";
const BOB = "bbbbbbbb-1111-4111-8111-111111111111";
const DINNER = "eeeeeeee-0000-4000-8000-000000000006";
const SPLIT_GROUP = "55555555-5555-4555-8555-555555555555";

let telegram: WebhookHandler | null = null;
let nextMessage = 62000;

const dinner: Json = {
  id: DINNER,
  user_id: USER_ID,
  household_id: SPACE,
  split_group_id: SPLIT_GROUP,
  account_id: null,
  amount_cents: 6000,
  currency: "EUR",
  date: "2026-12-20",
  category: "restaurants",
  raw_text: "Dinner",
  merchant: null,
  type: "expense",
};

async function turn(
  calls: Array<{ name: string; args: Json }>,
  scenario: Partial<Scenario> = {},
) {
  const messageId = nextMessage++;
  return await withBotBackend(
    {
      model: [
        { calls },
        { reply: { kind: "conversation", text: "Hecho." } },
      ],
      verifier: [{}],
      spaces: [{ household_id: SPACE, name: "Casa", is_portfolio: false }],
      transactionsById: [dinner],
      tables: {
        household_members: [
          { user_id: USER_ID, role: "member" },
          { user_id: BOB, role: "owner" },
        ],
        users: [
          { id: USER_ID, full_name: "Ana", email: "ana@example.com" },
          { id: BOB, full_name: "Bob", email: "bob@example.com" },
        ],
      },
      functions: {
        "update-expense": {
          status: 200,
          body: { success: true, data: { id: DINNER } },
        },
      },
      ...scenario,
    },
    async () => {
      telegram ??= await loadWebhookHandler("../telegram-ai-bot/index.ts");
      const response = await telegram(
        new Request("https://bot.test.invalid/telegram-ai-bot", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            update_id: messageId,
            message: {
              message_id: messageId,
              text: "cambia la cena",
              chat: { id: 424242, type: "private" },
              from: { id: 424242, language_code: "es" },
            },
          }),
        }),
      );
      assertEquals(response.status, 200);
    },
  );
}

async function edit(updates: Json, scenario: Partial<Scenario> = {}) {
  const outcome = await turn([{
    name: "update_transaction",
    args: { transaction_id: DINNER, updates, request_item: 1 },
  }], scenario);
  return outcome.functionCalls
    .filter((call) => call.name === "update-expense")
    .map((call) => call.body);
}

const sixtyForty = [
  { member_name: "Ana", percentage: 60 },
  { member_name: "Bob", percentage: 40 },
];

e2e("a split changed through the bot leaves the payer as it is", async () => {
  for (const type of ["expense", "income"]) {
    const [request] = await edit({ member_splits: sixtyForty }, {
      transactionsById: [{ ...dinner, type }],
    });
    assertEquals(request.payerUserId, undefined, type);
    assertEquals((request.updates as Json).payer_user_id, undefined, type);
    assertEquals((request.splitUpdate as Json).splitType, "percentage", type);
  }
});

e2e("a payer the user names is sent, one that matches nobody changes nothing", async () => {
  const [request] = await edit({ payer_name: "Bob" });
  assertEquals(request.payerUserId, BOB);
  assertEquals((request.updates as Json).payer_user_id, BOB);

  assertEquals(
    await edit({ payer_name: "Carla", member_splits: sixtyForty }),
    [],
  );
});

// B-13: the numbers of a searched list are the numbers the user answers with,
// also after another list was shown before.
e2e("a number answers the list of found transactions", async () => {
  const uber = (id: string, date: string): Json => ({
    ...dinner,
    id,
    date,
    raw_text: "Uber",
    household_id: null,
    split_group_id: null,
  });
  const rides = [
    uber("eeeeeeee-0000-4000-8000-000000000011", "2026-12-18"),
    uber("eeeeeeee-0000-4000-8000-000000000012", "2026-12-02"),
  ];
  const listed = {
    moneko_state: {
      last_listed_transactions: {
        saved_at: new Date().toISOString(),
        items: [{
          id: DINNER,
          amountMajor: 60,
          currency: "EUR",
          date: "2026-12-20",
          category: "restaurants",
          description: "Dinner",
        }],
      },
    },
  };
  const change = (selection: Json): Array<{ name: string; args: Json }> => [{
    name: "update_transaction",
    args: { ...selection, updates: { amount: 12 }, request_item: 1 },
  }];
  const scenario = {
    transactionsById: [dinner, ...rides],
    searchedTransactions: rides,
  };
  const asked = await turn(change({ match: { description_contains: "uber" } }), {
    ...scenario,
    sessionState: listed,
  });
  assertEquals(asked.functionCalls, []);

  const saved = asked.sessionWrites.at(-1)?.system_prompt;
  const answered = await turn(change({ selection_index: 2 }), {
    ...scenario,
    sessionState: (typeof saved === "string" ? JSON.parse(saved) : saved) as Json,
  });
  assertEquals(
    answered.functionCalls.map((call) => call.body.expenseId),
    [rides[1].id],
  );
});
