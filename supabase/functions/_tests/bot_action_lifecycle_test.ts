/// <reference lib="deno.ns" />

// The backend, never the model, decides whether a financial action happened.
// These tests feed the bot's shared layers hallucinated, invalid and failing
// inputs and check that an action which did not run, or did not persist, can
// never be reported as done.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { botMessage } from "../shared/bot/bot-messages.ts";
import { runBotOperationOnce } from "../shared/bot/operation-guard.ts";
import { createBotOperationKeys } from "../shared/bot/operation-key.ts";
import {
  appendTurnStatus,
  buildBackendTurnReply,
  buildInterruptedTurnText,
  buildSaveStatusLine,
  SAVE_RECEIPT_MARKER,
  wantsModelFollowUp,
} from "../shared/bot/save-receipt.ts";
import { executeTransactionSave } from "../shared/bot/transaction-tool.ts";
import {
  BOT_ACTION_STATES,
  buildTurnResult,
  createBotTurnLedger,
  recordBotToolExecution,
  recordUnexecutedToolCalls,
  summarizeBotTurn,
} from "../shared/bot/turn-ledger.ts";

const ROW = {
  id: "11111111-0000-4000-8000-000000000001",
  amount_cents: 500,
  currency: "EUR",
  date: "2026-12-10",
  merchant: "Café Nero",
  category: "coffee & tea",
};
const SAVE_ARGS = { type: "expense", amount: 5, category: "coffee & tea" };
const LANGUAGES = [
  "en",
  "de",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "ru",
  "th",
  "uk",
  "ur",
  "vi",
  "zh",
  "zh_TW",
];

const states = (ledger: ReturnType<typeof createBotTurnLedger>) =>
  ledger.executions.map((item) => `${item.tool}:${item.state}`);

// ------------------------------------------------------------ the ledger

Deno.test(
  "a save is persisted only when the persistence layer returned the stored row",
  () => {
    const ledger = createBotTurnLedger();
    assertEquals(
      recordBotToolExecution(
        ledger,
        "add_transaction",
        { success: true, data: ROW },
        SAVE_ARGS,
      ),
      true,
    );
    // "Success" without a stored row, a bare error and an empty result are not saves.
    for (const result of [
      { success: true },
      { success: true, data: { amount_cents: 500 } },
      { success: true, data: { success: false, error: "rejected" } },
      { error: "Unsupported currency" },
      { error: {} },
      {},
      null,
    ]) {
      assertEquals(
        recordBotToolExecution(ledger, "add_transaction", result, SAVE_ARGS),
        false,
        JSON.stringify(result),
      );
    }
    assertEquals(
      ledger.savedTransactions.map((fact) => fact.id),
      [ROW.id],
    );
    assertEquals(ledger.savedTransactions[0].category, "coffee & tea");
    assertEquals(ledger.batchRowsNotSaved, 7);
    assertEquals(states(ledger)[0], "add_transaction:persisted");
    assert(
      states(ledger)
        .slice(1)
        .every((state) => state === "add_transaction:failed"),
    );
  },
);

Deno.test(
  "an outcome the backend could not establish is unknown, never saved and never failed",
  () => {
    const ledger = createBotTurnLedger();
    recordBotToolExecution(
      ledger,
      "add_transaction",
      { error: "The save could not be confirmed.", outcome_unknown: true },
      SAVE_ARGS,
    );
    assertEquals(states(ledger), ["add_transaction:unknown"]);
    const facts = summarizeBotTurn(ledger);
    assertEquals(facts.writeSucceeded, false);
    assertEquals(facts.writeOutcomeUnknown, true);
    assertEquals(buildTurnResult(ledger).status, "unknown");
    for (const language of LANGUAGES) {
      assertEquals(
        buildSaveStatusLine(ledger, language),
        botMessage("outcomeUnconfirmed", language),
      );
    }
  },
);

Deno.test(
  "tool calls that never ran are recorded, so a requested change cannot vanish",
  () => {
    const ledger = createBotTurnLedger();
    recordUnexecutedToolCalls(ledger, [
      { name: "add_transaction", args: SAVE_ARGS },
      { name: "add_transactions_batch", args: { transactions: [{}, {}, {}] } },
      { name: "create_wallet_transfer", args: {} },
      { name: "list_expenses", args: {} },
      null,
      { name: 42 },
    ]);
    assertEquals(states(ledger), [
      "add_transaction:not_executed",
      "add_transactions_batch:not_executed",
      "create_wallet_transfer:not_executed",
      "list_expenses:not_executed",
    ]);
    const facts = summarizeBotTurn(ledger);
    assertEquals(facts.writeSucceeded, false);
    assertEquals(facts.writeFailed, true);
    assertEquals(facts.saveAttempted, true);
    assertEquals(facts.otherChangeNotConfirmed, true);
    assertEquals(facts.lookupSucceeded, false);
    assertEquals(ledger.batchRowsNotSaved, 4);
    assertEquals(buildTurnResult(ledger).status, "failed");
    assertEquals(
      buildSaveStatusLine(ledger, "es"),
      [
        botMessage("saveNotConfirmed", "es"),
        botMessage("changeNotConfirmed", "es"),
      ].join("\n"),
    );
  },
);

Deno.test("a draft is never a stored change", () => {
  const ledger = createBotTurnLedger();
  recordBotToolExecution(ledger, "draft_budget", {
    success: true,
    pending_budget: { amount: 1000 },
  });
  recordBotToolExecution(ledger, "analyze_expense", {
    success: true,
    items: [],
  });
  const facts = summarizeBotTurn(ledger);
  assertEquals(facts.writeSucceeded, false);
  assertEquals(facts.hasUnsavedDraft, true);
  assertEquals(buildTurnResult(ledger).status, "pending_confirmation");
  assertEquals(
    buildSaveStatusLine(ledger, "fr"),
    botMessage("notSavedYet", "fr"),
  );
  assertEquals(buildBackendTurnReply(ledger, "fr"), null);
});

Deno.test(
  "part of a change that was not stored is counted, whatever the tool",
  () => {
    // A budget stored with two of its pockets rejected by the database.
    const budget = createBotTurnLedger();
    recordBotToolExecution(budget, "set_budget", {
      success: true,
      pockets: [{ name: "Food" }],
      not_saved: ["Travel", "Fun"],
    });
    assertEquals(buildTurnResult(budget).status, "partially_persisted");
    assertEquals(
      buildSaveStatusLine(budget, "de"),
      botMessage("someNotSaved", "de", 2),
    );

    // A batch where one row was rejected, and one that was refused whole.
    const batch = createBotTurnLedger();
    recordBotToolExecution(
      batch,
      "add_transactions_batch",
      {
        error: "1 failed",
        results: [
          { id: ROW.id, success: true, type: "expense", data: ROW },
          { id: "", success: false, type: "expense", error: "invalid" },
        ],
      },
      { transactions: [{}, {}] },
    );
    recordBotToolExecution(
      batch,
      "add_transactions_batch",
      { error: "Transaction 2: Unsupported currency" },
      { transactions: [{}, {}, {}] },
    );
    assertEquals(batch.savedTransactions.length, 1);
    assertEquals(batch.batchRowsNotSaved, 4);
    assertEquals(
      buildSaveStatusLine(batch, "ja"),
      botMessage("someNotSaved", "ja", 4),
    );
    assertEquals(buildBackendTurnReply(batch, "ja"), null);
  },
);

Deno.test("a row returned twice is one stored transaction", () => {
  const ledger = createBotTurnLedger();
  recordBotToolExecution(
    ledger,
    "add_transaction",
    { success: true, data: ROW },
    SAVE_ARGS,
  );
  recordBotToolExecution(
    ledger,
    "add_transaction",
    { success: true, data: ROW, duplicate: true },
    SAVE_ARGS,
  );
  recordBotToolExecution(ledger, "add_transactions_batch", {
    success: true,
    results: [
      // A batch row replayed under its own operation key is already stored.
      {
        id: ROW.id,
        success: false,
        duplicate: true,
        duplicateKind: "request",
        type: "expense",
      },
    ],
  });
  assertEquals(ledger.savedTransactions.length, 1);
  assertEquals(ledger.batchRowsNotSaved, 0);
});

// ------------------------------------------------- backend-authored replies

Deno.test(
  "a stored save is confirmed by the backend, in every supported language",
  () => {
    for (const language of LANGUAGES) {
      const ledger = createBotTurnLedger();
      recordBotToolExecution(ledger, "analyze_expense", {
        success: true,
        items: [{}],
      });
      recordBotToolExecution(
        ledger,
        "add_transaction",
        { success: true, data: ROW },
        SAVE_ARGS,
      );
      const reply = buildBackendTurnReply(ledger, language);
      assertEquals(reply, {
        text: botMessage("actionCompleted", language),
        replacesStatus: false,
      });
      const text = appendTurnStatus({
        text: reply!.text,
        ledger,
        language,
        replyWasReplaced: false,
      });
      const lines = text.split("\n").filter(Boolean);
      assertEquals(lines.length, 2, language);
      assert(lines[1].startsWith(SAVE_RECEIPT_MARKER), language);
      // The receipt is the stored row: its merchant and its category.
      assert(lines[1].includes("Café Nero"), language);
      assert(lines[1].includes("coffee & tea"), language);
    }
    // Amount, currency and date follow the user's own conventions.
    const ledger = createBotTurnLedger();
    recordBotToolExecution(ledger, "add_transaction", {
      success: true,
      data: {
        ...ROW,
        amount_cents: 123456,
        currency: "JPY",
        date: "2026-03-05",
      },
    });
    const japanese = appendTurnStatus({
      text: "",
      ledger,
      language: "ja",
      replyWasReplaced: false,
    });
    assert(
      japanese.includes("2026/03/05") || japanese.includes("2026年3月5日"),
      japanese,
    );
  },
);

Deno.test(
  "the backend writes the reply only when it can state the whole outcome",
  () => {
    const withResults = (...results: Array<[string, unknown]>) => {
      const ledger = createBotTurnLedger();
      for (const [tool, result] of results) {
        recordBotToolExecution(ledger, tool, result, SAVE_ARGS);
      }
      return buildBackendTurnReply(ledger, "en");
    };
    const saved: [string, unknown] = [
      "add_transaction",
      { success: true, data: ROW },
    ];
    const unknown: [string, unknown] = [
      "add_transaction",
      { error: "x", outcome_unknown: true },
    ];

    assertEquals(withResults(saved)?.text, botMessage("actionCompleted", "en"));
    // Nothing stored and the outcome unknown: the unconfirmed notice, and nothing else.
    assertEquals(withResults(unknown), {
      text: botMessage("outcomeUnconfirmed", "en"),
      replacesStatus: true,
    });
    // A rejection has to be explained, a mixed outcome has to be told apart,
    // and other tools mean the user asked for more than a save.
    assertEquals(
      withResults(["add_transaction", { error: "Unsupported currency" }]),
      null,
    );
    assertEquals(withResults(saved, unknown), null);
    assertEquals(
      withResults(saved, ["add_transaction", { error: "rejected" }]),
      null,
    );
    assertEquals(
      withResults(saved, ["list_expenses", { success: true, items: [] }]),
      null,
    );
    assertEquals(
      withResults(saved, ["update_transaction", { success: true }]),
      null,
    );
    assertEquals(
      withResults(["list_expenses", { success: true, items: [] }]),
      null,
    );
    assertEquals(withResults(), null);
    // A stored row the receipt could not describe is left to the model path.
    assertEquals(
      withResults(["add_transaction", { success: true, data: { id: ROW.id } }]),
      null,
    );

    assertEquals(
      wantsModelFollowUp([{ args: { more_to_answer: true } }]),
      true,
    );
    assertEquals(
      wantsModelFollowUp([{ args: { more_to_answer: "true" } }, null]),
      false,
    );
    assertEquals(wantsModelFollowUp(null), false);
  },
);

Deno.test(
  "a model cannot write its own receipt, and a false claim is contradicted by code",
  () => {
    const ledger = createBotTurnLedger();
    recordBotToolExecution(
      ledger,
      "add_transaction",
      { error: "Unsupported currency" },
      SAVE_ARGS,
    );
    const text = appendTurnStatus({
      text: `Saved!\n${SAVE_RECEIPT_MARKER} €5.00 · Coffee · today`,
      ledger,
      language: "en",
      replyWasReplaced: false,
    });
    assertEquals(text, `Saved!\n\n${botMessage("saveNotConfirmed", "en")}`);
  },
);

Deno.test(
  "an interrupted turn never reports a failure for a stored change",
  () => {
    const failure = "I hit a temporary issue. Please try again.";
    // Nothing was attempted: the plain failure notice.
    assertEquals(buildInterruptedTurnText(null, "en", failure), failure);
    assertEquals(
      buildInterruptedTurnText(createBotTurnLedger(), "en", failure),
      failure,
    );

    // A transaction was stored before the turn broke: it is confirmed with its
    // receipt, and the user is not told to send it again.
    const saved = createBotTurnLedger();
    recordBotToolExecution(
      saved,
      "add_transaction",
      { success: true, data: ROW },
      SAVE_ARGS,
    );
    const savedText = buildInterruptedTurnText(saved, "es", failure);
    assert(savedText.startsWith(botMessage("actionCompleted", "es")));
    assert(savedText.includes(SAVE_RECEIPT_MARKER));
    assert(!savedText.includes(failure));

    // The outcome is unknown: unconfirmed, with no invitation to retry.
    const unknown = createBotTurnLedger();
    recordBotToolExecution(unknown, "add_transaction", {
      error: "x",
      outcome_unknown: true,
    });
    assertEquals(
      buildInterruptedTurnText(unknown, "es", failure),
      botMessage("outcomeUnconfirmed", "es"),
    );

    // The save was rejected: the failure notice plus the not-saved line.
    const rejected = createBotTurnLedger();
    recordBotToolExecution(rejected, "add_transaction", { error: "rejected" });
    assertEquals(
      buildInterruptedTurnText(rejected, "es", failure),
      `${failure}\n\n${botMessage("saveNotConfirmed", "es")}`,
    );
  },
);

// ---------------------------------------------- operation identity and saves

Deno.test(
  "one message can never produce two keys for the same transaction",
  async () => {
    const intent = {
      type: "expense" as const,
      amount: 5,
      currency: "eur",
      date: "2026-12-10",
      householdId: null,
      accountId: null,
    };
    const first = createBotOperationKeys("twilio_whatsapp:SM1");
    first.beginModelResponse();
    const key = await first.saveKey(intent);
    // Two identical purchases in one response are two transactions.
    const twin = await first.saveKey(intent);
    assert(key !== twin);
    // The same call repeated by a later response of the turn is the same save.
    first.beginModelResponse();
    assertEquals(await first.saveKey(intent), key);
    // A redelivered webhook or a retried turn reproduces the same keys.
    const replay = createBotOperationKeys("twilio_whatsapp:SM1");
    replay.beginModelResponse();
    assertEquals(await replay.saveKey({ ...intent, currency: "EUR" }), key);
    assertEquals(await replay.saveKey(intent), twin);
    // Another message, another amount or another wallet is another transaction.
    const other = createBotOperationKeys("twilio_whatsapp:SM2");
    other.beginModelResponse();
    assert((await other.saveKey(intent)) !== key);
    replay.beginModelResponse();
    assert((await replay.saveKey({ ...intent, amount: 6 })) !== key);
    assert((await replay.saveKey({ ...intent, accountId: "w1" })) !== key);
    // Without a message id the keys still hold inside the single request.
    const anonymous = createBotOperationKeys(null);
    anonymous.beginModelResponse();
    const once = await anonymous.saveKey(intent);
    anonymous.beginModelResponse();
    assertEquals(await anonymous.saveKey(intent), once);
    assert(once !== key);
  },
);

function fakeSaveBackend(
  replies: Array<() => { data: unknown; error: unknown }>,
) {
  const bodies: Array<Record<string, unknown>> = [];
  return {
    bodies,
    supabase: {
      functions: {
        // deno-lint-ignore no-explicit-any
        invoke: (_name: string, options: any) => {
          bodies.push(options.body);
          const reply = replies.length > 1 ? replies.shift()! : replies[0];
          return Promise.resolve(reply());
        },
      },
    },
  };
}
const httpError = (status: number, body: unknown) => ({
  data: null,
  error: {
    name: "FunctionsHttpError",
    context: new Response(JSON.stringify(body), { status }),
  },
});
const SAVE_PARAMS = {
  type: "expense",
  amount: 5,
  category: "coffee & tea",
  currency: "EUR",
  date: "2026-12-10",
  idempotencyKey: "bot:abc:0",
};
const isUnknown = (result: object) =>
  (result as Record<string, unknown>).outcome_unknown === true;
const isStored = (result: object) =>
  (result as Record<string, unknown>).success === true;
const save = (
  backend: ReturnType<typeof fakeSaveBackend>,
  params = SAVE_PARAMS,
) =>
  executeTransactionSave(
    // deno-lint-ignore no-explicit-any
    backend.supabase as any,
    "internal-key",
    "00000000-0000-4000-8000-000000000000",
    params,
  );

Deno.test(
  "a save reports what the persistence function confirmed, not how the request went",
  async () => {
    // Stored.
    const stored = fakeSaveBackend([
      () => ({ data: { success: true, data: ROW }, error: null }),
    ]);
    assertEquals((await save(stored)).result, { success: true, data: ROW });
    assertEquals(stored.bodies[0].idempotencyKey, "bot:abc:0");

    // HTTP 200 carrying a failed business result is a rejection, with its reason.
    const refused = fakeSaveBackend([
      () => ({
        data: {
          success: false,
          error: "Wallet currency mismatch",
          code: "VALIDATION_ERROR",
        },
        error: null,
      }),
    ]);
    assertEquals((await save(refused)).result, {
      error: "Wallet currency mismatch",
      code: "VALIDATION_ERROR",
    });
    assertEquals(refused.bodies.length, 1);

    // A 4xx is a rejection: the model is given the backend's reason, never the
    // transport error, and nothing is sent twice.
    const rejected = fakeSaveBackend([
      () =>
        httpError(409, {
          success: false,
          error: "This save key was already used for a different transaction.",
          code: "VALIDATION_ERROR",
        }),
    ]);
    assertEquals((await save(rejected)).result, {
      error: "This save key was already used for a different transaction.",
      code: "VALIDATION_ERROR",
    });
    assertEquals(rejected.bodies.length, 1);

    // HTTP 200 that claims success without a stored row is not a confirmation.
    const hollow = fakeSaveBackend([
      () => ({ data: { success: true }, error: null }),
    ]);
    assertEquals(isUnknown((await save(hollow)).result), true);
  },
);

Deno.test(
  "a timed-out save is reconciled under the same key before anything is reported",
  async () => {
    // The first attempt stored the row but its response was lost. Sending the
    // same request under the same key returns that row: one transaction.
    const lost = fakeSaveBackend([
      () => ({ data: null, error: new Error("network timeout") }),
      () => ({
        data: { success: true, data: ROW, duplicate: true },
        error: null,
      }),
    ]);
    const reconciled = await save(lost);
    assertEquals(reconciled.result, {
      success: true,
      data: ROW,
      duplicate: true,
    });
    assertEquals(lost.bodies.length, 2);
    assertEquals(lost.bodies[0].idempotencyKey, lost.bodies[1].idempotencyKey);

    // Still no answer: the outcome is unknown. It is not a failure to retry.
    const dark = fakeSaveBackend([
      () => httpError(503, { message: "unavailable" }),
    ]);
    const unknown = await save(dark);
    assertEquals(isUnknown(unknown.result), true);
    assertEquals("success" in unknown.result, false);
    assertEquals(dark.bodies.length, 2);

    // Without an operation key there is nothing to reconcile against, so the
    // request is not repeated.
    const keyless = fakeSaveBackend([() => httpError(500, {})]);
    const { idempotencyKey: _dropped, ...withoutKey } = SAVE_PARAMS;
    // deno-lint-ignore no-explicit-any
    assertEquals(
      isUnknown((await save(keyless, withoutKey as any)).result),
      true,
    );
    assertEquals(keyless.bodies.length, 1);
  },
);

// ------------------------------------------------ changes without their own key

function fakeOperationStore() {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    rows,
    supabase: {
      from: () => {
        let key = "";
        const query = {
          insert: (row: Record<string, unknown>) => {
            if (rows.has(String(row.key))) {
              return Promise.resolve({ error: { code: "23505" } });
            }
            rows.set(String(row.key), row);
            return Promise.resolve({ error: null });
          },
          select: () => query,
          update: (patch: Record<string, unknown>) => ({
            eq: (_column: string, value: string) => {
              rows.set(value, { ...rows.get(value), ...patch });
              return Promise.resolve({ error: null });
            },
          }),
          delete: () => ({
            eq: (_column: string, value: string) => {
              rows.delete(value);
              return Promise.resolve({ error: null });
            },
          }),
          eq: (_column: string, value: string) => {
            key = value;
            return query;
          },
          maybeSingle: () => Promise.resolve({ data: rows.get(key) ?? null }),
        };
        return query;
      },
    },
  };
}

Deno.test(
  "a change without its own key runs once per operation, even when requested twice or at once",
  async () => {
    const store = fakeOperationStore();
    let transfers = 0;
    const transfer = () =>
      runBotOperationOnce({
        supabase: store.supabase,
        key: "bot:transfer:0",
        execute: () => {
          transfers += 1;
          return Promise.resolve({
            result: { success: true, data: { id: "t1" } },
          });
        },
        outcomeOf: (value) =>
          value.result.success === true ? "persisted" : "uncertain",
      });

    // Two concurrent requests for the same operation: one runs it.
    const [first, second] = await Promise.all([transfer(), transfer()]);
    assertEquals(transfers, 1);
    const outcomes = [first, second].map((value) => value.result);
    assert(outcomes.some((result) => result.success === true));
    // The other is told the outcome is unknown; it does not move money again.
    assert(
      outcomes.every(
        (result) => isStored(result) || isUnknown(result),
      ),
    );
    // Once the first has finished, a repeat gets its stored result.
    assertEquals((await transfer()).result, {
      success: true,
      data: { id: "t1" },
    });
    assertEquals(transfers, 1);
  },
);

Deno.test(
  "a rejected change can be corrected, an uncertain one is never sent again",
  async () => {
    const store = fakeOperationStore();
    let attempts = 0;
    const run = (outcome: "rejected" | "uncertain" | "persisted") =>
      runBotOperationOnce({
        supabase: store.supabase,
        key: "bot:transfer:1",
        execute: () => {
          attempts += 1;
          return Promise.resolve({
            result:
              outcome === "persisted" ? { success: true } : { error: "x" },
          });
        },
        outcomeOf: () => outcome,
      });

    assertEquals((await run("rejected")).result, { error: "x" });
    assertEquals(isUnknown((await run("uncertain")).result), true);
    assertEquals(attempts, 2);
    // The uncertain attempt holds the key: nothing is sent a third time.
    assertEquals(isUnknown((await run("persisted")).result), true);
    assertEquals(attempts, 2);
  },
);
