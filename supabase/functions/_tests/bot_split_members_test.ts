/// <reference lib="deno.ns" />

// Who paid and who takes part in a split is stored as the user said it, or
// asked about. Until 6.0.5 a payer the bot did not know became the sender,
// and a member it did not know was left out of the split (release audit M-31).

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  e2e,
  type Json,
  loadWebhookHandler,
  SAVE_ARGS,
  SAVED_ROW,
  type Scenario,
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

const SPACE = "dddddddd-0000-4000-8000-000000000031";
const JAMES = "eeeeeeee-0000-4000-8000-000000000032";
const EXPENSE = "ffffffff-0000-4000-8000-000000000033";

let telegram: WebhookHandler | null = null;
let nextId = 62000;

async function turn(scenario: Scenario, text: string) {
  return await withBotBackend(scenario, async () => {
    telegram ??= await loadWebhookHandler("../telegram-ai-bot/index.ts");
    const id = nextId++;
    const response = await telegram(
      new Request("https://bot.test.invalid/telegram-ai-bot", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: id,
          message: {
            message_id: id,
            text,
            chat: { id: 626262, type: "private" },
            from: { id: 626262, language_code: "ja" },
          },
        }),
      }),
    );
    assertEquals(response.status, 200);
    await response.body?.cancel();
  });
}

/** One tool call in a Space of the user (Ana) and James. */
const calling = (name: string, args: Json): Scenario => ({
  model: [
    { calls: [{ name, args: { request_item: 1, ...args } }] },
    { reply: { kind: "conversation", text: "…" } },
  ],
  verifier: [{}],
  spaces: [{ household_id: SPACE, name: "Casa", is_portfolio: false }],
  tables: {
    household_members: [{ user_id: USER_ID }, { user_id: JAMES }],
    users: [
      { id: USER_ID, full_name: "Ana", email: "ana@example.com" },
      { id: JAMES, full_name: "James", email: "james@example.com" },
    ],
  },
  saveExpense: { status: 200, body: { success: true, data: SAVED_ROW } },
  saveBatch: {
    status: 200,
    body: {
      success: true,
      summary: { total: 1, succeeded: 1, failed: 0 },
      results: [{ index: 0, success: true, data: SAVED_ROW }],
    },
  },
  transactionsById: [
    {
      ...SAVED_ROW,
      id: EXPENSE,
      household_id: SPACE,
      amount_cents: 6000,
      type: "expense",
    },
  ],
  functions: {
    "update-expense": {
      status: 200,
      body: { success: true, data: { id: EXPENSE } },
    },
  },
});

/** The same entry, saved or changed through each tool that can carry a split. */
const everyTool = (split: Json): Array<[string, Json]> => {
  const entry = { ...SAVE_ARGS, amount: 60, ...split };
  return [
    ["add_transaction", { space_id: SPACE, ...entry }],
    ["add_transactions_batch", { space_id: SPACE, transactions: [entry] }],
    [
      "manage_recurring",
      { action: "add", space_id: SPACE, frequency: "monthly", ...entry },
    ],
    ["update_transaction", { transaction_id: EXPENSE, updates: split }],
  ];
};

e2e(
  "a payer or a member the bot does not know is asked about, never replaced",
  async () => {
    for (
      const [text, split] of [
        ["夕食60ユーロ、カルラが払った", { payer_name: "カルラ" }],
        [
          "ужин 60, платил Кирилл, пополам",
          {
            payer_name: "Кирилл",
            split_type: "equal",
          },
        ],
        [
          "عشاء 60، كارلا تدفع 20",
          {
            split_type: "amount",
            member_splits: [{ member_name: "كارلا", amount: 20 }],
          },
        ],
        [
          "晚饭60，卡拉付百分之三十",
          {
            member_splits: [
              { member_name: "me", percentage: 70 },
              { member_name: "卡拉", percentage: 30 },
            ],
          },
        ],
      ] as Array<[string, Json]>
    ) {
      for (const [tool, args] of everyTool(split)) {
        const outcome = await turn(calling(tool, args), text);
        assertEquals(
          [outcome.saveCalls, outcome.batchCalls, outcome.functionCalls],
          [[], [], []],
          `${tool}: ${text}`,
        );
        assertEquals(outcome.unusedModelTurns, 0, "the model could ask");
      }
    }
  },
);

e2e(
  "the user themselves are 'me', not the member whose name contains it",
  async () => {
    const split = {
      payer_name: "me",
      member_splits: [
        { member_name: "me", amount: 45 },
        { member_name: "James", amount: 15 },
      ],
    };
    for (const [tool, args] of everyTool(split)) {
      const outcome = await turn(
        calling(tool, args),
        "夕食60ユーロ、私が払った。ジェームズは15",
      );
      const [sent] = [
        ...outcome.saveCalls,
        ...outcome.batchCalls.flatMap((call) => call.transactions as Json[]),
        ...outcome.functionCalls.map((call) => call.body),
      ];
      assertEquals(sent?.payerUserId, USER_ID, tool);
      assertEquals(
        sent.customSplits,
        {
          splitType: "amount",
          memberSplits: [
            { userId: USER_ID, amount: 45 },
            { userId: JAMES, amount: 15 },
          ],
        },
        tool,
      );
    }
  },
);

// The member can leave between the bot's look-up and the save.
e2e("a payer the save refuses is not reported as saved", async () => {
  const outcome = await turn(
    {
      ...calling("add_transaction", {
        space_id: SPACE,
        ...SAVE_ARGS,
        payer_name: "James",
      }),
      saveExpense: {
        status: 400,
        body: {
          success: false,
          code: "VALIDATION_ERROR",
          error: "Payer must be a current household member",
        },
      },
    },
    "ジェームズが払った",
  );
  assertEquals(
    outcome.saveCalls.map((call) => call.payerUserId),
    [JAMES],
  );
  assertEquals(
    outcome.telegramMessages.filter((message) => message.includes("🧾")),
    [],
  );
});
