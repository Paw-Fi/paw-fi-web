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

// B-41: a change does what was asked, or asks.
e2e("a new amount and a new split are applied together", async () => {
  const [both] = await edit({ amount: 80, member_splits: sixtyForty });
  assertEquals((both.updates as Json).amount_cents, 8000);
  assertEquals((both.splitUpdate as Json).memberSplits, [
    { userId: USER_ID, percentage: 60 },
    { userId: BOB, percentage: 40 },
  ]);
  // update-expense ignores a split sent with an amount unless it says so.
  assertEquals(both.reSplitRequested, true);

  // An expense without a split gets one.
  const [first] = await edit({ amount: 80, member_splits: sixtyForty }, {
    transactionsById: [{ ...dinner, split_group_id: null }],
  });
  assertEquals(first.splitUpdate, undefined);
  assertEquals((first.customSplits as Json).splitType, "percentage");
  assertEquals(first.householdId, SPACE);

  const [amountOnly] = await edit({ amount: 80 });
  assertEquals(amountOnly.reSplitRequested, undefined);
});

e2e("an unknown Space is asked about, for a new entry and for an edit", async () => {
  const entry = {
    type: "expense",
    amount: 12,
    currency: "EUR",
    category: "groceries",
    date: "2026-12-20",
    description: "Pan",
    request_item: 1,
  };
  for (
    const space of [
      { space_name: "Cassa" },
      { space_id: "99999999-9999-4999-8999-999999999999" },
      // Only a kind of Space does not say which one.
      { space_scope: "shared_space" },
    ]
  ) {
    const label = JSON.stringify(space);
    const added = await turn([{
      name: "add_transaction",
      args: { ...entry, ...space },
    }]);
    assertEquals(added.saveCalls, [], label);
    const batch = await turn([{
      name: "add_transactions_batch",
      args: { ...space, transactions: [entry, { ...entry, request_item: 2 }] },
    }]);
    assertEquals(batch.batchCalls, [], label);
    assertEquals(await edit(space), [], label);
    const recurring = await turn([{
      name: "manage_recurring",
      args: { action: "add", frequency: "monthly", ...entry, ...space },
    }]);
    assertEquals(recurring.saveCalls, [], label);
  }

  // A known Space and the personal account still work.
  const knownBatch = await turn([{
    name: "add_transactions_batch",
    args: { space_name: "Casa", transactions: [entry] },
  }]);
  assertEquals(knownBatch.batchCalls.length, 1);
  const knownSeries = await turn([{
    name: "manage_recurring",
    args: { action: "add", frequency: "monthly", ...entry, space_name: "Casa" },
  }]);
  assertEquals(knownSeries.saveCalls.map((call) => call.householdId), [SPACE]);
  const known = await turn([{
    name: "add_transaction",
    args: { ...entry, space_name: "casa" },
  }]);
  assertEquals(known.saveCalls.map((call) => call.householdId), [SPACE]);
  const [personal] = await edit({ space_scope: "personal" });
  assertEquals((personal.updates as Json).household_id, null);
});
