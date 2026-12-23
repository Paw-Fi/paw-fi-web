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
import { localizeNotificationCategory } from "../shared/notification-localization.ts";
import { claimBotOperation } from "../shared/bot/operation-guard.ts";
import { createBotOperationKeys } from "../shared/bot/operation-key.ts";
import {
  appendTurnStatus,
  buildBackendTurnReply,
  buildInterruptedTurnText,
  buildSaveStatusLine,
  coversWholeRequest,
  SAVE_RECEIPT_MARKER,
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
      // A built-in category is named in the user's language.
      assert(
        lines[1].includes(
          localizeNotificationCategory("coffee & tea", language) ??
            "coffee & tea",
        ),
        language,
      );
    }
    const receiptFor = (category: string, language: string) => {
      const ledger = createBotTurnLedger();
      recordBotToolExecution(ledger, "add_transaction", {
        success: true,
        data: { ...ROW, category },
      });
      return appendTurnStatus({
        text: "",
        ledger,
        language,
        replyWasReplaced: false,
      });
    };
    assert(receiptFor("coffee & tea", "de").includes("Kaffee & Tee"));
    assert(receiptFor("coffee & tea", "es").includes("Café y té"));
    assert(receiptFor("coffee & tea", "ja").includes("コーヒーとお茶"));
    assert(receiptFor("coffee & tea", "en").includes("coffee & tea"));
    // A category the user created, and the merchant, are never translated.
    const custom = receiptFor("Sunday brunch club", "de");
    assert(custom.includes("Sunday brunch club"), custom);
    assert(custom.includes("Café Nero"), custom);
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
    // Every kind of stored change is confirmed by the backend.
    assertEquals(
      withResults(saved, ["update_transaction", { success: true }])?.text,
      botMessage("actionCompleted", "en"),
    );
    assertEquals(
      withResults(["create_wallet_transfer", { error: "rejected" }]),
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

    // Only an explicit "complete" on every change lets the backend reply.
    const save = (coverage?: unknown) => ({
      name: "add_transaction",
      args: { request_coverage: coverage },
    });
    assertEquals(coversWholeRequest([save("complete")]), true);
    assertEquals(coversWholeRequest([save("complete"), save()]), false);
    assertEquals(coversWholeRequest([save("more_requested")]), false);
    assertEquals(coversWholeRequest([save(true)]), false);
    assertEquals(
      coversWholeRequest([save("complete"), { name: "analyze_expense" }]),
      true,
    );
    assertEquals(coversWholeRequest(null), false);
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
  "a save already stored in a Space the user has left is never reported as unsaved, nor sent again",
  async () => {
    const left = fakeSaveBackend([
      () =>
        httpError(403, {
          success: false,
          code: "SAVED_NOT_ACCESSIBLE",
          error: "This was already saved in a Space you can no longer access.",
        }),
    ]);
    const { result } = await save(left);
    assertEquals(isStored(result), false);
    assertEquals(isUnknown(result), true);
    assertEquals((result as { code?: string }).code, "SAVED_NOT_ACCESSIBLE");
    assertEquals(left.bodies.length, 1);
    // Never stored: an ordinary refusal.
    const refused = fakeSaveBackend([
      () =>
        httpError(403, {
          success: false,
          code: "UNAUTHORIZED",
          error: "Forbidden household scope",
        }),
    ]);
    assertEquals((await save(refused)).result, {
      error: "Forbidden household scope",
      code: "UNAUTHORIZED",
    });
  },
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

// Runs one guarded change the way the tool loops do: claim, run, settle.
async function guarded(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  key: string,
  fingerprint: string,
  execute: () => Record<string, unknown>,
  uncertain = false,
): Promise<Record<string, unknown>> {
  const claim = await claimBotOperation({ supabase, key, fingerprint });
  if (!claim.run) return claim.result ?? {};
  return await claim.settle(execute(), uncertain);
}

Deno.test(
  "a change without its own key runs once per operation, even when requested twice or at once",
  async () => {
    const store = fakeOperationStore();
    let transfers = 0;
    const transfer = (fingerprint = "200-eur") =>
      guarded(store.supabase, "bot:transfer:0", fingerprint, () => {
        transfers += 1;
        return { success: true, data: { id: "t1" } };
      });

    // Two concurrent requests for the same operation: one runs it.
    const outcomes = await Promise.all([transfer(), transfer()]);
    assertEquals(transfers, 1);
    assert(outcomes.some((result) => result.success === true));
    // The other is told the outcome is unknown; it does not move money again.
    assert(outcomes.every((result) => isStored(result) || isUnknown(result)));
    // Once the first has finished, a repeat gets its stored result.
    assertEquals(await transfer(), { success: true, data: { id: "t1" } });
    // The same operation asked for with different content is a conflict:
    // it is refused, and reported as unconfirmed, not as done.
    const conflict = await transfer("250-eur");
    assertEquals(isUnknown(conflict), true);
    assertEquals(conflict.operation_conflict, true);
    assertEquals(transfers, 1);
  },
);

Deno.test(
  "a rejected change can be corrected, an uncertain one is never sent again",
  async () => {
    const store = fakeOperationStore();
    let attempts = 0;
    const run = (result: Record<string, unknown>, uncertain = false) =>
      guarded(store.supabase, "bot:transfer:1", "f", () => {
        attempts += 1;
        return result;
      }, uncertain);

    assertEquals(await run({ error: "x" }), { error: "x" });
    // No definite answer from the backend: unknown, and the claim is kept.
    assertEquals(isUnknown(await run({ error: "timeout" }, true)), true);
    assertEquals(attempts, 2);
    // Nothing is sent a third time, in this process or any other.
    assertEquals(isUnknown(await run({ success: true })), true);
    assertEquals(attempts, 2);
  },
);

Deno.test(
  "a change that cannot be claimed does not run",
  async () => {
    let attempts = 0;
    const run = (supabase: unknown) =>
      guarded(supabase, "bot:transfer:2", "f", () => {
        attempts += 1;
        return { success: true };
      });
    const failing = (error: unknown) => ({
      from: () => ({ insert: () => Promise.resolve({ error }) }),
    });
    // The database refused or timed out, or the request never arrived.
    for (
      const supabase of [
        failing({ code: "57014", message: "statement timeout" }),
        failing({ message: "fetch failed" }),
        {
          from: () => ({
            insert: () => Promise.reject(new Error("network down")),
          }),
        },
      ]
    ) {
      const result = await run(supabase);
      assertEquals(result.not_executed, true);
      assertEquals("success" in result, false);
      // Nothing ran, so this is a certain "not done", not an unknown.
      assertEquals(isUnknown(result), false);
    }
    assertEquals(attempts, 0);

    // A claim that exists but cannot be read may belong to a stored change.
    const unreadable = {
      from: () => {
        const query = {
          insert: () => Promise.resolve({ error: { code: "23505" } }),
          select: () => query,
          eq: () => query,
          maybeSingle: () =>
            Promise.resolve({ data: null, error: { message: "timeout" } }),
        };
        return query;
      },
    };
    assertEquals(isUnknown(await run(unreadable)), true);
    assertEquals(attempts, 0);

    const ledger = createBotTurnLedger();
    recordBotToolExecution(
      ledger,
      "create_wallet_transfer",
      await run(failing({ code: "57014" })),
      {},
    );
    assertEquals(buildTurnResult(ledger).status, "failed");
  },
);

// ------------------------------------------- retries within one turn

// Production 2026-12-17..22: a save refused for its currency (unsupported or
// unresolved) and stored by the model's corrected retry was still reported as
// "Not saved: N" under the receipt of the stored transaction. A numbered
// transaction (request_item) is one operation however many calls attempt it.
const refusedSave = {
  error: "The currency for this transaction could not be determined.",
  error_kind: "refusal",
  code: "CURRENCY_UNRESOLVED",
};

Deno.test(
  "a refused save the model corrected in the same turn is not reported as not saved",
  () => {
    for (const language of LANGUAGES) {
      const ledger = createBotTurnLedger();
      recordBotToolExecution(ledger, "add_transaction", refusedSave, {
        ...SAVE_ARGS,
        request_item: 1,
      });
      recordBotToolExecution(
        ledger,
        "add_transaction",
        { success: true, data: ROW },
        { ...SAVE_ARGS, request_item: 1 },
      );
      assertEquals(ledger.batchRowsNotSaved, 0);
      const facts = summarizeBotTurn(ledger);
      assertEquals(facts.writeSucceeded, true);
      assertEquals(facts.writeFailed, false);
      assertEquals(buildTurnResult(ledger).status, "persisted");
      assertEquals(buildSaveStatusLine(ledger, language), "");
      // The refused attempt stays visible in the audit.
      assertEquals(states(ledger), [
        "add_transaction:failed",
        "add_transaction:persisted",
      ]);
    }
  },
);

Deno.test(
  "a batch refused whole and stored by a retry counts only what is still unsaved",
  () => {
    const rows = [1, 2, 3].map((item) => ({ ...SAVE_ARGS, request_item: item }));
    const ledger = createBotTurnLedger();
    recordBotToolExecution(ledger, "add_transactions_batch", {
      ...refusedSave,
      error: "Transaction 1: currency could not be determined",
    }, { transactions: rows });
    // The same refusal again does not count the same items twice.
    recordBotToolExecution(ledger, "add_transactions_batch", refusedSave, {
      transactions: rows,
    });
    recordBotToolExecution(
      ledger,
      "add_transaction",
      { success: true, data: ROW },
      rows[0],
    );
    recordUnexecutedToolCalls(ledger, [
      { name: "add_transaction", args: rows[1] },
    ]);
    assertEquals(ledger.batchRowsNotSaved, 2);
    assertEquals(buildTurnResult(ledger).status, "partially_persisted");
    assertEquals(
      buildSaveStatusLine(ledger, "vi"),
      botMessage("someNotSaved", "vi", 2),
    );

    // A later batch stores the rest; its result rows name their request row.
    recordBotToolExecution(ledger, "add_transactions_batch", {
      success: true,
      results: [
        {
          id: "11111111-0000-4000-8000-000000000003",
          index: 1,
          success: true,
          type: "expense",
          data: ROW,
        },
        {
          id: "11111111-0000-4000-8000-000000000002",
          index: 0,
          success: true,
          type: "expense",
          data: ROW,
        },
      ],
    }, { transactions: [rows[1], rows[2]] });
    assertEquals(ledger.batchRowsNotSaved, 0);
    assertEquals(summarizeBotTurn(ledger).writeFailed, false);
    assertEquals(buildTurnResult(ledger).status, "persisted");
    assertEquals(buildSaveStatusLine(ledger, "vi"), "");
  },
);

Deno.test(
  "a stored item never settles a different or unnumbered transaction",
  () => {
    const ledger = createBotTurnLedger();
    // Item 2 failed; item 1 was stored.
    recordBotToolExecution(ledger, "add_transaction", refusedSave, {
      ...SAVE_ARGS,
      request_item: 2,
    });
    recordBotToolExecution(
      ledger,
      "add_transaction",
      { success: true, data: ROW },
      { ...SAVE_ARGS, request_item: 1 },
    );
    // Unnumbered failures, and one number given to two rows of a call,
    // cannot be matched to a later save and are each counted.
    recordBotToolExecution(ledger, "add_transaction", refusedSave, SAVE_ARGS);
    recordBotToolExecution(ledger, "add_transactions_batch", refusedSave, {
      transactions: [
        { ...SAVE_ARGS, request_item: 3 },
        { ...SAVE_ARGS, request_item: 3 },
      ],
    });
    assertEquals(ledger.batchRowsNotSaved, 4);
    assertEquals(summarizeBotTurn(ledger).writeFailed, true);
    assertEquals(
      buildSaveStatusLine(ledger, "en"),
      botMessage("someNotSaved", "en", 4),
    );
  },
);

Deno.test(
  "a save whose outcome is unknown is never settled by its retry",
  () => {
    const ledger = createBotTurnLedger();
    recordBotToolExecution(
      ledger,
      "add_transaction",
      { error: "The save could not be confirmed.", outcome_unknown: true },
      { ...SAVE_ARGS, request_item: 1 },
    );
    recordBotToolExecution(
      ledger,
      "add_transaction",
      { success: true, data: ROW },
      { ...SAVE_ARGS, request_item: 1 },
    );
    assertEquals(ledger.batchRowsNotSaved, 0);
    assertEquals(summarizeBotTurn(ledger).writeOutcomeUnknown, true);
    assertEquals(buildTurnResult(ledger).status, "unknown");
  },
);

Deno.test(
  "a refused edit is settled only by an edit of the same transaction",
  () => {
    const notFound = {
      error: "No matching transaction found.",
      error_kind: "refusal",
      code: "NOT_FOUND",
    };
    const updated = {
      success: true,
      updated: { ...ROW, raw_text: "Scooter service" },
    };
    // The refused call named the transaction its retry changed.
    const retried = createBotTurnLedger();
    recordBotToolExecution(retried, "update_transaction", notFound, {
      request_item: 1,
      transaction_id: ROW.id,
    });
    recordBotToolExecution(retried, "list_expenses", {
      expenses: [],
      returned_count: 0,
    });
    recordBotToolExecution(retried, "update_transaction", updated, {
      request_item: 1,
      selection_index: 1,
    });
    assertEquals(summarizeBotTurn(retried).otherChangeNotConfirmed, false);
    assertEquals(buildTurnResult(retried).status, "persisted");
    assertEquals(buildSaveStatusLine(retried, "it"), "");

    // A refused call that never resolved a transaction, or that named a
    // different one, may have been about another transaction: it stays
    // reported.
    for (const refusedArgs of [
      { request_item: 1, selection_index: 3 },
      { request_item: 1, transaction_id: "11111111-0000-4000-8000-000000000009" },
    ]) {
      const unsure = createBotTurnLedger();
      recordBotToolExecution(
        unsure,
        "update_transaction",
        notFound,
        refusedArgs,
      );
      recordBotToolExecution(unsure, "update_transaction", updated, {
        request_item: 1,
        selection_index: 1,
      });
      assertEquals(summarizeBotTurn(unsure).otherChangeNotConfirmed, true);
      assertEquals(
        buildSaveStatusLine(unsure, "it"),
        botMessage("changeNotConfirmed", "it"),
      );
    }

    const other = createBotTurnLedger();
    recordBotToolExecution(other, "update_transaction", notFound, {
      request_item: 1,
    });
    recordBotToolExecution(other, "update_transaction", updated, {
      request_item: 2,
    });
    recordBotToolExecution(other, "update_wallet", notFound, {
      request_item: 1,
    });
    recordBotToolExecution(other, "update_transaction", notFound, {});
    recordBotToolExecution(other, "update_transaction", updated, {});
    const facts = summarizeBotTurn(other);
    assertEquals(facts.otherChangeNotConfirmed, true);
    assertEquals(buildTurnResult(other).status, "partially_persisted");
    assertEquals(
      buildSaveStatusLine(other, "it"),
      botMessage("changeNotConfirmed", "it"),
    );
  },
);

// Review 2026-12-22: a stored row settled any earlier failure with the same
// request_item, so a different transaction the model gave the same number
// hid a real failure. A failure is settled only by the same transaction:
// same type, amount, currency and date, except what its refusal named.
Deno.test(
  "a different transaction given the same number keeps the failure reported",
  () => {
    const cases: Array<[string, Record<string, unknown>, unknown]> = [
      // Another amount, refused for its currency.
      ["amount", { ...SAVE_ARGS, amount: 12, request_item: 1 }, refusedSave],
      // Another date.
      [
        "date",
        { ...SAVE_ARGS, date: "2026-12-09", request_item: 1 },
        refusedSave,
      ],
      // Another type.
      ["type", { ...SAVE_ARGS, type: "income", request_item: 1 }, refusedSave],
      // Another currency, refused for a reason that is not the currency.
      [
        "currency",
        { ...SAVE_ARGS, currency: "USD", request_item: 1 },
        { error: "Wallet not found.", error_kind: "refusal", code: "NOT_FOUND" },
      ],
      // A failure whose amount cannot be read is never assumed to match.
      ["unreadable", { request_item: 1, description: "lunch" }, {
        error: "invalid",
        success: false,
      }],
    ];
    for (const [label, failedArgs, failure] of cases) {
      const ledger = createBotTurnLedger();
      recordBotToolExecution(ledger, "add_transaction", failure, failedArgs);
      recordBotToolExecution(
        ledger,
        "add_transaction",
        { success: true, data: ROW },
        { ...SAVE_ARGS, request_item: 1 },
      );
      assertEquals(ledger.batchRowsNotSaved, 1, label);
      assertEquals(buildTurnResult(ledger).status, "partially_persisted", label);
      assertEquals(
        buildSaveStatusLine(ledger, "en"),
        botMessage("someNotSaved", "en", 1),
        label,
      );
    }

    // The same holds when the different transaction was stored first, and
    // for one row of a batch.
    const storedFirst = createBotTurnLedger();
    recordBotToolExecution(
      storedFirst,
      "add_transaction",
      { success: true, data: ROW },
      { ...SAVE_ARGS, request_item: 1 },
    );
    recordBotToolExecution(storedFirst, "add_transactions_batch", {
      success: true,
      results: [{
        index: 0,
        success: false,
        type: "expense",
        error: "Wallet not found.",
        code: "NOT_FOUND",
      }],
    }, { transactions: [{ ...SAVE_ARGS, amount: 12, request_item: 1 }] });
    assertEquals(storedFirst.batchRowsNotSaved, 1);
    assertEquals(summarizeBotTurn(storedFirst).writeFailed, true);
  },
);

Deno.test(
  "a retry that stores the same transaction settles its failure",
  () => {
    const cases: Array<[string, Record<string, unknown>, unknown]> = [
      // The refusal named the currency, which the retry corrected.
      [
        "currency",
        { ...SAVE_ARGS, currency: "đ", date: "2026-12-10", request_item: 1 },
        { ...refusedSave, code: "CURRENCY_UNSUPPORTED" },
      ],
      // The wallet was not found; the stored transaction is the same.
      [
        "wallet",
        {
          ...SAVE_ARGS,
          currency: "eur",
          date: "2026-12-10",
          wallet_name: "Card",
          request_item: 1,
        },
        { error: "Wallet not found.", error_kind: "refusal", code: "NOT_FOUND" },
      ],
      // A negative amount is stored as an expense of that amount.
      ["sign", { amount: -5, category: "coffee & tea", request_item: 1 }, {
        error: "Temporary failure.",
        error_kind: "transient",
        code: "SAVE_FAILED",
      }],
    ];
    for (const [label, failedArgs, failure] of cases) {
      const ledger = createBotTurnLedger();
      recordBotToolExecution(ledger, "add_transaction", failure, failedArgs);
      recordBotToolExecution(
        ledger,
        "add_transaction",
        { success: true, data: ROW },
        { ...SAVE_ARGS, request_item: 1 },
      );
      assertEquals(ledger.batchRowsNotSaved, 0, label);
      assertEquals(buildTurnResult(ledger).status, "persisted", label);
      assertEquals(buildSaveStatusLine(ledger, "en"), "", label);
    }
  },
);

// Review 2026-12-22 (round 2): an edit chosen by position names no id, so a
// failed one could never be settled by a successful retry of the same
// change. A failed change now names the transaction its selection resolved.
Deno.test(
  "a failed change to a selected transaction is settled by a retry on that transaction",
  () => {
    const OTHER_ID = "11111111-0000-4000-8000-000000000009";
    const cases: Array<[string, string, unknown, unknown, boolean]> = [
      [
        "update, same transaction",
        "update_transaction",
        { error: "Failed to update transaction", transaction_id: ROW.id },
        { success: true, updated: ROW },
        true,
      ],
      [
        "delete, same transaction",
        "delete_transaction",
        {
          error: "Not allowed.",
          error_kind: "refusal",
          code: "PERMISSION_DENIED",
          transaction_id: ROW.id,
        },
        { success: true, deleted: { id: ROW.id } },
        true,
      ],
      [
        "update, different transaction",
        "update_transaction",
        { error: "Failed to update transaction", transaction_id: ROW.id },
        { success: true, updated: { ...ROW, id: OTHER_ID } },
        false,
      ],
    ];
    for (const [label, tool, failure, success, settled] of cases) {
      const ledger = createBotTurnLedger();
      recordBotToolExecution(ledger, tool, failure, {
        request_item: 1,
        selection_index: 2,
      });
      recordBotToolExecution(ledger, tool, success, {
        request_item: 1,
        transaction_id: settled ? ROW.id : OTHER_ID,
      });
      assertEquals(
        summarizeBotTurn(ledger).otherChangeNotConfirmed,
        !settled,
        label,
      );
      assertEquals(
        buildSaveStatusLine(ledger, "en"),
        settled ? "" : botMessage("changeNotConfirmed", "en"),
        label,
      );
    }
  },
);
