/// <reference lib="deno.ns" />

// Production 2026-12-20: a user asked the bot to remove three transactions
// it had just saved by mistake. delete_transaction could select only from a
// listing, so every delete was refused, and after listing the deletes ran out
// of tool rounds: the transactions stayed stored. The rows a turn stores are
// now kept in the chat session, and a later turn can undo or correct them by
// their receipt position in its first round.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type LastListedTransaction,
  readLastSavedTransactions,
  setActiveTransactionContext,
  setLastSavedTransactions,
} from "../shared/bot/session-state.ts";
import {
  resolveBotTransactionSelection,
  selectionRefusalResult,
} from "../shared/bot/transaction-selection.ts";
import { botMessage } from "../shared/bot/bot-messages.ts";
import {
  buildSavedTransactionReceipt,
  receiptTransactions,
  SAVE_RECEIPT_MARKER,
} from "../shared/bot/save-receipt.ts";
import {
  createBotTurnLedger,
  recordBotToolExecution,
} from "../shared/bot/turn-ledger.ts";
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

const IDS = [
  "eeeeeeee-0000-4000-8000-000000000001",
  "eeeeeeee-0000-4000-8000-000000000002",
  "eeeeeeee-0000-4000-8000-000000000003",
];
const SAVED: LastListedTransaction[] = IDS.map((id, index) => ({
  id,
  amountMajor: [5, 14, 2][index],
  currency: "EUR",
  date: "2026-12-11",
  category: "groceries",
  description: ["Bakery", "Takeaway", "Sausage"][index],
  type: "expense",
}));
const ROWS = SAVED.map((item) => ({
  id: item.id,
  amount_cents: item.amountMajor * 100,
  currency: item.currency,
  date: item.date,
  category: item.category,
  raw_text: item.description,
  type: "expense",
  household_id: null,
}));

// Reads of the expenses table by id; anything else is a test failure.
function expensesById(rows: Json[]) {
  const reads: string[] = [];
  return {
    reads,
    from(table: string) {
      if (table !== "expenses") throw new Error(`unexpected table ${table}`);
      let id = "";
      const query: Record<string, unknown> = {
        select: () => query,
        is: () => query,
        or: () => query,
        limit: () => query,
        eq: (column: string, value: string) => {
          if (column !== "id") throw new Error("only reads by id are allowed");
          id = value;
          return query;
        },
        maybeSingle: () => {
          reads.push(id);
          return Promise.resolve({
            data: rows.find((row) => row.id === id) ?? null,
            error: null,
          });
        },
      };
      return query;
    },
  };
}

Deno.test(
  "a transaction the bot just saved is selected by its receipt position or what it stored",
  async () => {
    const supabase = expensesById(ROWS);
    for (const [args, expected] of [
      [{ from_last_saved: true, selection_index: 2 }, IDS[1]],
      [{ from_last_saved: true, match: { amount: 2 } }, IDS[2]],
    ] as const) {
      const result = await resolveBotTransactionSelection({
        supabase,
        userId: USER_ID,
        args,
        items: [],
        lastSaved: SAVED,
      });
      assert("candidate" in result, JSON.stringify(result));
      assertEquals(result.candidate.id, expected);
    }
    // Several saved transactions fit: the user is asked which one.
    const several = await resolveBotTransactionSelection({
      supabase,
      userId: USER_ID,
      args: { from_last_saved: true },
      items: [],
      lastSaved: SAVED,
    });
    assert("needs_disambiguation" in several);
    assertEquals(several.choices.length, 3);
  },
);

Deno.test(
  "without saved transactions nothing else is selected in their place",
  async () => {
    const supabase = expensesById(ROWS);
    // A remembered transaction and a listing exist, but the call is about
    // what the bot saved.
    const sessionState = setActiveTransactionContext(null, {
      transaction_id: IDS[0],
    });
    for (const lastSaved of [null, []]) {
      const result = await resolveBotTransactionSelection({
        supabase,
        userId: USER_ID,
        args: { from_last_saved: true, selection_index: 1 },
        items: SAVED,
        sessionState,
        lastSaved,
      });
      assertEquals("error" in result && result.code, "NOT_FOUND");
    }
    // A position outside the receipt is refused.
    const outside = await resolveBotTransactionSelection({
      supabase,
      userId: USER_ID,
      args: { from_last_saved: true, selection_index: 4 },
      items: [],
      lastSaved: SAVED,
    });
    assertEquals("error" in outside && outside.code, "INVALID_ARGUMENT");
    // A saved transaction removed since then is not available.
    const removed = await resolveBotTransactionSelection({
      supabase: expensesById([]),
      userId: USER_ID,
      args: { from_last_saved: true, selection_index: 1 },
      items: [],
      lastSaved: SAVED,
    });
    assertEquals("error" in removed && removed.code, "NOT_FOUND");
    assertEquals(supabase.reads, []);
  },
);

Deno.test("saved transactions are remembered for the listing lifetime", () => {
  const state = setLastSavedTransactions(null, SAVED);
  assertEquals(
    readLastSavedTransactions(state)?.map((item) => item.id),
    IDS,
  );
  const expired = {
    moneko_state: {
      last_saved_transactions: {
        items: SAVED,
        saved_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      },
    },
  };
  assertEquals(readLastSavedTransactions(expired), null);
  assertEquals(readLastSavedTransactions(null), null);
});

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
            chat: { id: 424242, type: "private" },
            from: { id: 424242, language_code: "ru" },
          },
        }),
      }),
    );
    assertEquals(response.status, 200);
    await response.body?.cancel();
  });
}

const deleteCalls = [1, 2, 3].map((item) => ({
  name: "delete_transaction",
  args: { from_last_saved: true, selection_index: item, request_item: item },
}));

e2e(
  "the transactions a turn saved are undone by the next turn in one round",
  async () => {
    // Turn 1 stores three transactions.
    const saved = await telegramTurn(
      {
        model: [
          {
            calls: IDS.map((_, index) => ({
              name: "add_transaction",
              args: { ...SAVE_ARGS, request_item: index + 1 },
            })),
          },
        ],
        verifier: [{}],
        saveExpense: IDS.map((id) => ({
          status: 200,
          body: { success: true, data: { ...SAVED_ROW, id } },
        })),
      },
      "Добавь эти траты",
      41001,
    );
    assertEquals(saved.saveCalls.length, 3);
    const state = saved.sessionWrites.at(-1)?.system_prompt as Json;
    const remembered = readLastSavedTransactions(state);
    assertEquals(
      remembered?.map((item) => item.id),
      IDS,
    );

    // Turn 2: "I did not ask for that" removes all three at once.
    const undone = await telegramTurn(
      {
        model: [{ calls: deleteCalls }],
        verifier: [{}],
        sessionState: state,
        transactionsById: ROWS,
        functions: {
          "delete-expense": { status: 200, body: { success: true } },
        },
      },
      "Это я тебе делать не говорил",
      41002,
    );
    assertEquals(undone.modelPrompts.length, 1);
    assertEquals(
      undone.functionCalls
        .filter((call) => call.name === "delete-expense")
        .map((call) => call.body.expenseIds),
      IDS,
    );
    const reply = undone.telegramMessages.join("\n");
    assertEquals(
      reply.split("\n").filter((line) => line.startsWith(SAVE_RECEIPT_MARKER))
        .length,
      3,
      reply,
    );
  },
);

e2e("an undo with nothing saved in the chat deletes nothing", async () => {
  const outcome = await telegramTurn(
    {
      model: [
        { calls: deleteCalls.slice(0, 1) },
        { reply: { kind: "conversation", text: "¿Cuál quieres borrar?" } },
      ],
      verifier: [{}],
      transactionsById: ROWS,
      functions: {
        "delete-expense": { status: 200, body: { success: true } },
      },
    },
    "Borra lo que acabas de guardar",
    41003,
  );
  assertEquals(
    outcome.functionCalls.filter((call) => call.name === "delete-expense"),
    [],
  );
});

// Review 2026-12-22: a row the batch function reported only as already
// stored (a redelivered message replaying its operation key) is not on the
// receipt, but it was remembered, so "undo the first one" removed a row the
// receipt did not show as first. Receipt positions and the remembered list
// now come from one function.
const REPLAYED_ID = "eeeeeeee-0000-4000-8000-00000000000a";
const replayedBatch = {
  success: true,
  results: [
    {
      id: REPLAYED_ID,
      index: 0,
      type: "expense",
      success: false,
      duplicate: true,
      duplicateKind: "request",
    },
    ...ROWS.slice(0, 2).map((row, index) => ({
      id: row.id,
      index: index + 1,
      type: "expense",
      success: true,
      data: index === 1 ? { ...row, is_recurring: true } : row,
    })),
  ],
};
const batchArgs = {
  transactions: [0, 1, 2].map((index) => ({
    ...SAVE_ARGS,
    request_item: index + 1,
  })),
};

Deno.test("receipt positions are the positions an undo selects", () => {
  const ledger = createBotTurnLedger();
  recordBotToolExecution(
    ledger,
    "add_transactions_batch",
    replayedBatch,
    batchArgs,
  );
  assertEquals(ledger.savedTransactions.length, 3);
  const receipted = receiptTransactions(ledger.savedTransactions);
  assertEquals(receipted.map((fact) => fact.id), [IDS[0], IDS[1]]);
  const receipt = buildSavedTransactionReceipt(ledger.savedTransactions, "en")
    .split("\n");
  assertEquals(receipt.length, 2);
  assert(receipt[0].includes(SAVED[0].description), receipt[0]);
  assert(receipt[1].includes(SAVED[1].description), receipt[1]);
});

Deno.test(
  "a saved recurring transaction points to manage_recurring and is not deleted",
  async () => {
    const supabase = expensesById(ROWS);
    const lastSaved = SAVED.map((item, index) =>
      index === 1 ? { ...item, recurring: true } : item
    );
    const result = await resolveBotTransactionSelection({
      supabase,
      userId: USER_ID,
      args: { from_last_saved: true, selection_index: 2 },
      items: [],
      lastSaved,
    });
    assert("error" in result);
    assertEquals(result.code, "RECURRING_TRANSACTION");
    const toolResult = selectionRefusalResult(result);
    assertEquals(toolResult.recurring_id, IDS[1]);
    assert(String(toolResult.error).includes("manage_recurring"));
    assertEquals(supabase.reads, []);
    // The other positions are unchanged.
    const first = await resolveBotTransactionSelection({
      supabase,
      userId: USER_ID,
      args: { from_last_saved: true, selection_index: 3 },
      items: [],
      lastSaved,
    });
    assert("candidate" in first);
    assertEquals(first.candidate.id, IDS[2]);
  },
);

e2e(
  "after a redelivered save, undoing the first receipt line removes that line's row",
  async () => {
    const saved = await telegramTurn(
      {
        model: [
          { calls: [{ name: "add_transactions_batch", args: batchArgs }] },
          { reply: { kind: "conversation", text: "Готово." } },
        ],
        verifier: [{}],
        saveBatch: { status: 200, body: replayedBatch },
      },
      "Добавь эти траты",
      41004,
    );
    const reply = saved.telegramMessages.join("\n");
    assertEquals(
      reply.split("\n").filter((line) => line.startsWith(SAVE_RECEIPT_MARKER))
        .length,
      2,
      reply,
    );
    const state = saved.sessionWrites.at(-1)?.system_prompt as Json;
    const remembered = readLastSavedTransactions(state);
    assertEquals(remembered?.map((item) => item.id), [IDS[0], IDS[1]]);
    assertEquals(remembered?.map((item) => item.recurring === true), [
      false,
      true,
    ]);

    // "Undo the first and the second one."
    const undone = await telegramTurn(
      {
        model: [
          { calls: deleteCalls.slice(0, 2) },
          { reply: { kind: "conversation", text: "Удалил первую." } },
        ],
        verifier: [{}],
        sessionState: state,
        transactionsById: ROWS,
        functions: {
          "delete-expense": { status: 200, body: { success: true } },
        },
      },
      "Отмени первую и вторую",
      41005,
    );
    assertEquals(
      undone.functionCalls
        .filter((call) => call.name === "delete-expense")
        .map((call) => call.body.expenseIds),
      [IDS[0]],
    );

    // A delivery whose rows were all stored before itemizes none and keeps
    // the list of the delivery that itemized them.
    const redelivered = await telegramTurn(
      {
        model: [
          { calls: [{ name: "add_transactions_batch", args: batchArgs }] },
          { reply: { kind: "conversation", text: "Уже сохранено." } },
        ],
        verifier: [{}],
        sessionState: state,
        saveBatch: {
          status: 200,
          body: {
            success: true,
            results: replayedBatch.results.map((row) => ({
              id: row.id,
              index: row.index,
              type: row.type,
              success: false,
              duplicate: true,
              duplicateKind: "request",
            })),
          },
        },
      },
      "Добавь эти траты",
      41006,
    );
    for (const write of redelivered.sessionWrites) {
      assertEquals(
        readLastSavedTransactions(write.system_prompt as Json)?.map((item) =>
          item.id
        ),
        [IDS[0], IDS[1]],
      );
    }
  },
);

e2e(
  "a delete chosen by position that failed is settled by its retry on that transaction",
  async () => {
    const outcome = await telegramTurn(
      {
        model: [
          { calls: deleteCalls.slice(0, 1) },
          {
            calls: [{
              name: "delete_transaction",
              args: { transaction_id: IDS[0], request_item: 1 },
            }],
          },
          { reply: { kind: "conversation", text: "Удалил." } },
        ],
        verifier: [{}],
        sessionState: setLastSavedTransactions(null, SAVED),
        transactionsById: ROWS,
        functions: {
          "delete-expense": [
            { status: 200, body: { success: false, error: "Try again." } },
            { status: 200, body: { success: true } },
          ],
        },
      },
      "Удали первую",
      41007,
    );
    assertEquals(
      outcome.functionCalls
        .filter((call) => call.name === "delete-expense")
        .map((call) => call.body.expenseIds),
      [IDS[0], IDS[0]],
    );
    const reply = outcome.telegramMessages.join("\n");
    for (const language of ["es", "ru", "en"]) {
      assert(
        !reply.includes(botMessage("changeNotConfirmed", language)),
        reply,
      );
    }
  },
);
