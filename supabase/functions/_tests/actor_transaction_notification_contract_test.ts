/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { invokeTransactionSave } from "../shared/bot/transaction-tool.ts";

const read = (path: string) =>
  Deno.readTextFile(new URL(path, import.meta.url));

const saveExpense = await read("../save-expense/index.ts");
const saveIncome = await read("../save-income/index.ts");
const saveBatch = await read("../save-transactions-batch/index.ts");
const telegram = await read("../telegram-ai-bot/index.ts");
const whatsapp = await read("../twilio-whatsapp-ai-bot/index.ts");
const botTurn = await read("../shared/bot/bot-turn.ts");

const count = (source: string, needle: string) =>
  source.split(needle).length - 1;
// Formatting-independent view of the source for multi-line expressions.
const compact = (source: string) => source.replace(/\s+/g, " ");

Deno.test("save-expense confirms only new saves, after the replay exit", () => {
  assertStringIncludes(
    compact(saveExpense),
    "parseActorNotificationRequest( body.actorNotification, normalizedIdempotencyKey, )",
  );
  // Assistant guest saves never request a push.
  assertStringIncludes(
    compact(saveExpense),
    "const actorNotification = detection.isGpt ? null : parseActorNotificationRequest(",
  );
  assertStringIncludes(saveExpense, "isRecurring: body.isRecurring === true");

  const replayExit = saveExpense.indexOf(
    "if (prior.response) return prior.response;",
  );
  const insert = saveExpense.indexOf(
    'console.log("[save-expense] Expense saved:"',
  );
  const firstSchedule = saveExpense.indexOf("scheduleActorNotification(");
  assert(replayExit >= 0 && insert > replayExit);
  assert(firstSchedule > insert);

  // Every successful response after the insert confirms the save, except the
  // assistant guest path, which has no device of its own.
  const afterInsert = saveExpense.slice(insert);
  assertEquals(count(afterInsert, "return await respondSaved("), 5);
  assertEquals(count(afterInsert, "success: true,"), 6);
});

Deno.test("save-income confirms only new saves, after the replay exit", () => {
  assertStringIncludes(
    compact(saveIncome),
    "parseActorNotificationRequest( body.actorNotification, normalizedIdempotencyKey, )",
  );
  assertStringIncludes(saveIncome, "isRecurring: body.isRecurring === true");
  const replayExit = saveIncome.indexOf(
    "if (prior.response) return prior.response;",
  );
  const insert = saveIncome.indexOf(
    'console.log("[save-income] Income saved successfully:"',
  );
  const schedule = saveIncome.indexOf("scheduleActorNotification(");
  assert(replayExit >= 0 && insert > replayExit);
  assert(schedule > insert);
  assertEquals(count(saveIncome.slice(insert), "success: true,"), 1);
});

Deno.test(
  "save-transactions-batch sends one summary of new ordinary rows",
  () => {
    assertStringIncludes(
      compact(saveBatch),
      "parseActorNotificationRequest( body.actorNotification, null, )",
    );
    assertStringIncludes(saveBatch, "result.success === true");
    assertStringIncludes(saveBatch, "result.data?.is_recurring !== true");
    assertStringIncludes(saveBatch, "sendActorTransactionSummaryBestEffort({");
    assertEquals(count(saveBatch, "scheduleActorNotification("), 1);
    // The summary is built after every row has been attempted.
    assert(
      saveBatch.indexOf("scheduleActorNotification(") >
        saveBatch.indexOf('await persistPreparedRows("expense"'),
    );
  },
);

Deno.test(
  "chat saves request the actor push for single and batch saves",
  () => {
    // Every chat path (Telegram, WhatsApp webhook, in-app chat) saves through
    // the shared turn.
    assertEquals(count(telegram, "runBotTurn({"), 1);
    assertEquals(count(whatsapp, "runBotTurn({"), 2);
    assertEquals(count(botTurn, "notifyActor: true,"), 1);
    assertEquals(count(botTurn, "actorNotification: { version: 1 },"), 1);
  },
);

function mockInvoker() {
  const calls: Array<{ functionName: string; body: Record<string, unknown> }> =
    [];
  return {
    calls,
    invoker: {
      functions: {
        invoke: (functionName: string, options?: { body?: unknown }) => {
          calls.push({
            functionName,
            body: options?.body as Record<string, unknown>,
          });
          return Promise.resolve({ data: { success: true }, error: null });
        },
      },
    },
  };
}

const USER_ID = "00000000-0000-4000-8000-000000000000";
const BASE = {
  amount: 12,
  category: "food",
  currency: "USD",
  date: "2026-12-10",
};

Deno.test(
  "chat save helper adds the actor push only when requested and not recurring",
  async () => {
    const mock = mockInvoker();
    await invokeTransactionSave(mock.invoker, "internal-key", USER_ID, {
      ...BASE,
      notifyActor: true,
    });
    await invokeTransactionSave(mock.invoker, "internal-key", USER_ID, {
      ...BASE,
      type: "income",
      notifyActor: true,
    });
    await invokeTransactionSave(mock.invoker, "internal-key", USER_ID, {
      ...BASE,
      notifyActor: true,
      isRecurring: true,
      recurrence_rule: { frequency: "monthly", anchor_date: "2026-12-10" },
    });
    await invokeTransactionSave(mock.invoker, "internal-key", USER_ID, BASE);

    assertEquals(
      mock.calls.map((call) => call.functionName),
      ["save-expense", "save-income", "save-expense", "save-expense"],
    );
    assertEquals(mock.calls[0].body.actorNotification, { version: 1 });
    assertEquals(mock.calls[1].body.actorNotification, { version: 1 });
    assertEquals("actorNotification" in mock.calls[2].body, false);
    assertEquals("actorNotification" in mock.calls[3].body, false);
  },
);
