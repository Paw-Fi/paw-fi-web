/// <reference lib="deno.ns" />

// Regression coverage for the chatbot reliability hardening:
// backend-written confirmations for every kind of change, the structured
// reply contract, per-item operation identity, guarded changes, mixed
// requests and localized receipts.

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { botMessage } from "../shared/bot/bot-messages.ts";
import { isWriteMutationToolName } from "../shared/bot/mutation-claim-guard.ts";
import { createBotOperationKeys } from "../shared/bot/operation-key.ts";
import { groundBotReply } from "../shared/bot/reply-grounding.ts";
import {
  REPLY_KINDS,
  REPLY_TOOL_NAME,
  withStructuredReplies,
} from "../shared/bot/reply-intent.ts";
import {
  appendTurnStatus,
  buildBackendTurnReply,
  SAVE_RECEIPT_MARKER,
} from "../shared/bot/save-receipt.ts";
import {
  buildAddTransactionsBatchTool,
  buildAddTransactionTool,
  buildCreateWalletTransferTool,
  buildListWalletsTool,
  buildManageRecurringTool,
  buildSetBudgetTool,
  buildUpdateTransactionTool,
  cloneBotToolDeclarations,
} from "../shared/bot/tool-definitions.ts";
import {
  buildTurnResult,
  createBotTurnLedger,
  recordBotToolExecution,
} from "../shared/bot/turn-ledger.ts";
import { claimBotToolCall } from "../shared/bot/operation-guard.ts";
import {
  e2e,
  type Json,
  loadWebhookHandler,
  type Outcome,
  SAVE_ARGS,
  SAVED_ROW,
  type Scenario,
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

// ------------------------------------------------------- operation identity

const COFFEE = {
  type: "expense" as const,
  amount: 5,
  currency: "EUR",
  date: "2026-12-11",
};

Deno.test(
  "identity: an operation is the message and the requested item, not what the model wrote for it",
  async () => {
    const first = createBotOperationKeys("msg-1");
    first.beginModelResponse();
    const one = await first.saveKey({ ...COFFEE, item: 1 });
    const two = await first.saveKey({ ...COFFEE, item: 2 });
    // Two separate identical purchases are two operations.
    assertNotEquals(one, two);

    // The same message handled again by another process, with the calls in
    // the opposite order, spread over two model responses, and with the
    // model reading the amount, date and wallet differently.
    const retry = createBotOperationKeys("msg-1");
    retry.beginModelResponse();
    const retryTwo = await retry.saveKey({ ...COFFEE, item: 2, amount: 5.5 });
    retry.beginModelResponse();
    const retryOne = await retry.saveKey({
      ...COFFEE,
      item: 1,
      date: "2026-12-10",
      accountId: "w1",
    });
    assertEquals([retryOne, retryTwo], [one, two]);

    // The model repeating one item in a single response is still one item.
    const repeated = createBotOperationKeys("msg-1");
    repeated.beginModelResponse();
    assertEquals(
      await repeated.saveKey({ ...COFFEE, item: 1 }),
      await repeated.saveKey({ ...COFFEE, item: 1 }),
    );

    // Another message with the same values is another purchase.
    const other = createBotOperationKeys("msg-2");
    other.beginModelResponse();
    assertNotEquals(await other.saveKey({ ...COFFEE, item: 1 }), one);

    // Without item numbers, identical calls in one response still count as
    // two purchases, and their order cannot change the keys.
    const unnumbered = createBotOperationKeys("msg-1");
    unnumbered.beginModelResponse();
    assertNotEquals(
      await unnumbered.saveKey(COFFEE),
      await unnumbered.saveKey(COFFEE),
    );

    // Any other change: the identity is the item, the fingerprint is the
    // content. A retry with other wording keeps the identity and shows up
    // as different content, never as a new operation.
    const transfer = { from_wallet_name: "Giro", amount: 200, request_item: 1 };
    const a = await first.changeIdentity("create_wallet_transfer", transfer);
    const b = await retry.changeIdentity("create_wallet_transfer", {
      ...transfer,
      amount: 250,
      request_coverage: "complete",
    });
    assertEquals(a.key, b.key);
    assertNotEquals(a.fingerprint, b.fingerprint);
    // Coverage and numbering are not content; key order is irrelevant.
    assertEquals(
      (await retry.changeIdentity("create_wallet_transfer", {
        request_coverage: "more_requested",
        request_item: 1,
        amount: 200,
        from_wallet_name: "Giro",
      })).fingerprint,
      a.fingerprint,
    );
    assertNotEquals(
      (await first.changeIdentity("create_wallet_transfer", {
        ...transfer,
        request_item: 2,
      })).key,
      a.key,
    );
    // Not the same identity as a transaction with the same number.
    assertNotEquals(a.key, one);
  },
);

// ----------------------------------------------- confirmations for any change

const confirm = (tool: string, result: Json, language = "en") => {
  const ledger = createBotTurnLedger();
  recordBotToolExecution(ledger, tool, result, {});
  const reply = buildBackendTurnReply(ledger, language);
  return {
    reply,
    ledger,
    text: reply
      ? appendTurnStatus({
          text: reply.text,
          ledger,
          language,
          replyWasReplaced: reply.replacesStatus,
        })
      : "",
  };
};

Deno.test(
  "confirmations: every kind of stored change is confirmed by the backend from what was stored",
  () => {
    const cases: Array<[string, Json, string[]]> = [
      [
        "update_transaction",
        {
          success: true,
          updated: {
            amount_cents: 1250,
            currency: "EUR",
            date: "2026-12-10",
            merchant: "Café Nero",
            category: "coffee & tea",
          },
        },
        ["✏️", "12.50", "Café Nero", "coffee & tea"],
      ],
      [
        "delete_transaction",
        {
          success: true,
          deleted: {
            id: "x",
            amountMajor: 7.2,
            currency: "USD",
            date: "2026-12-09",
            category: "groceries",
            description: "Trader Joe's",
          },
        },
        ["🗑️", "7.20", "Trader Joe's"],
      ],
      [
        "create_wallet",
        { success: true, data: { name: "Tagesgeld", currency: "EUR" } },
        ["👛", "Tagesgeld", "EUR"],
      ],
      [
        "update_wallet",
        { success: true, data: { name: "Tagesgeld", currency: "EUR" } },
        ["👛", "Tagesgeld"],
      ],
      [
        "create_wallet_transfer",
        {
          success: true,
          data: { id: "t1" },
          transfer: {
            amount_cents: 20000,
            currency: "EUR",
            date: "2026-12-11",
            from_name: "Giro",
            to_name: "Tagesgeld",
          },
        },
        ["↔️", "200.00", "Giro → Tagesgeld"],
      ],
      [
        "set_budget",
        {
          success: true,
          budget: { total_budget_cents: 150000, currency: "EUR" },
          updated_pockets: [
            { name: "Rent", percentage: 50 },
            { name: "Fun money", percentage: 12.5 },
          ],
        },
        ["📊", "1,500.00", "Rent 50%", "Fun money 12.5%"],
      ],
      [
        "set_pocket",
        {
          success: true,
          pocket: { name: "Fun money", percentage: 10 },
          updated_pockets: [{ name: "Fun money", percentage: 10 }],
        },
        ["📊", "Fun money 10%"],
      ],
      [
        "create_custom_category",
        { success: true, data: { name: "Sunday brunch club" } },
        ["🏷️", "Sunday brunch club"],
      ],
      ["set_currency", { success: true, currency: "JPY" }, ["⚙️", "JPY"]],
    ];
    for (const [tool, result, expected] of cases) {
      const { reply, text, ledger } = confirm(tool, result);
      assertEquals(reply?.text, botMessage("actionCompleted", "en"), tool);
      const lines = text.split("\n").filter(Boolean);
      assertEquals(lines.length, 2, `${tool}: ${text}`);
      assert(lines[1].startsWith(SAVE_RECEIPT_MARKER), tool);
      for (const part of expected) {
        assert(lines[1].includes(part), `${tool}: ${lines[1]} lacks ${part}`);
      }
      // The same facts reach a client as structure, not as text to parse.
      const turn = buildTurnResult(ledger);
      assertEquals(turn.status, "persisted", tool);
      assertEquals(turn.confirmed_changes.length, 1, tool);
      assertEquals(turn.confirmed_changes[0].tool, tool);
    }

    // A change whose result has nothing to itemize is confirmed, with no
    // invented detail.
    const recurring = confirm("manage_recurring", {
      success: true,
      action: "skip_occurrence",
    });
    assertEquals(recurring.text, botMessage("actionCompleted", "en"));

    // A refused change is never confirmed, and neither is one whose result
    // the user has to be told about in words.
    assertEquals(
      confirm("create_wallet_transfer", { error: "Insufficient" }).reply,
      null,
    );
    // An invitation whose email went out is confirmed with the person,
    // the Space and the link. One whose email failed needs explaining.
    const invite = {
      success: true,
      invite_url: "https://moneko.app/i/abc",
      invited_email: "ana@example.com",
      email_sent: true,
      space: { name: "Casa" },
    };
    const invited = confirm("create_space_invite", invite);
    assertEquals(invited.reply?.text, botMessage("actionCompleted", "en"));
    for (const part of ["ana@example.com", "Casa", "https://moneko.app/i/abc"]) {
      assert(invited.text.includes(part), invited.text);
    }
    assertEquals(
      confirm("create_space_invite", { ...invite, email_sent: false }).reply,
      null,
    );
    // A language change is confirmed in the new language.
    assertEquals(
      confirm("set_language", { success: true, language: "de" }).text,
      botMessage("actionCompleted", "de"),
    );
    // A recurring lookup is not a change at all.
    assertEquals(
      confirm("manage_recurring", { success: true, action: "list_series" })
        .reply,
      null,
    );
  },
);

Deno.test(
  "confirmations: built-in categories are localized, the user's own names are not",
  () => {
    const edited = (category: string, language: string) =>
      confirm(
        "update_transaction",
        {
          success: true,
          updated: {
            amount_cents: 1250,
            currency: "EUR",
            date: "2026-12-10",
            merchant: "Café Nero",
            category,
          },
        },
        language,
      ).text;
    const german = edited("coffee & tea", "de");
    assert(german.startsWith(botMessage("actionCompleted", "de")), german);
    assert(german.includes("Kaffee & Tee"), german);
    assert(german.includes("Café Nero"), german);
    assert(german.includes("12,50"), german);
    assert(german.includes("10.12.2026"), german);
    assert(edited("groceries", "ja").includes("食料品"));
    assert(edited("Sunday brunch club", "ja").includes("Sunday brunch club"));
  },
);

Deno.test(
  "mixed requests: an unanswered remainder is stated, never dropped silently",
  () => {
    const ledger = createBotTurnLedger();
    recordBotToolExecution(ledger, "add_transaction", {
      success: true,
      data: {
        id: "r1",
        amount_cents: 500,
        currency: "EUR",
        date: "2026-12-11",
        merchant: "Café Nero",
        category: "coffee & tea",
      },
    });
    for (const language of ["en", "de", "ja", "ur"]) {
      const text = appendTurnStatus({
        text: botMessage("actionCompleted", language),
        ledger,
        language,
        replyWasReplaced: true,
        remainderUnanswered: true,
      });
      assert(text.includes(SAVE_RECEIPT_MARKER), text);
      assert(text.endsWith(botMessage("partNotAnswered", language)), text);
    }
  },
);

// ------------------------------------------------------------ tool contract

Deno.test(
  "contract: every tool that changes data must state request coverage, and saves must number their items",
  () => {
    const declarations = cloneBotToolDeclarations([
      buildAddTransactionTool(),
      buildAddTransactionsBatchTool(),
      buildUpdateTransactionTool(),
      buildCreateWalletTransferTool(),
      buildSetBudgetTool(),
      buildManageRecurringTool(),
      buildListWalletsTool(),
    ]) as unknown as Array<{
      name: string;
      parameters: {
        required?: string[];
        properties: Record<string, { items?: { required?: string[] } }>;
      };
    }>;
    for (const declaration of declarations) {
      assertEquals(
        (declaration.parameters.required ?? []).includes("request_coverage"),
        isWriteMutationToolName(declaration.name),
        declaration.name,
      );
    }
    // Every change is numbered: by the tool, or per row for a batch.
    for (const declaration of declarations) {
      assertEquals(
        (declaration.parameters.required ?? []).includes("request_item"),
        isWriteMutationToolName(declaration.name) &&
          declaration.name !== "add_transactions_batch",
        declaration.name,
      );
    }
    const single = declarations.find((item) => item.name === "add_transaction");
    assert(single?.parameters.required?.includes("request_item"));
    const batch = declarations.find(
      (item) => item.name === "add_transactions_batch",
    );
    assert(
      batch?.parameters.properties.transactions.items?.required?.includes(
        "request_item",
      ),
    );
  },
);

// -------------------------------------------------------- structured replies

// deno-lint-ignore no-explicit-any
const sentMode = (options: any): string =>
  options?.toolConfig?.functionCallingConfig?.mode ?? "";

function scriptedSession(
  responses: Array<Array<Record<string, unknown>>>,
  // The HTTP status the provider answers a function-calling mode with.
  refusals: Record<string, number> = {},
) {
  const history: Array<{ role: string; parts: unknown[] }> = [];
  const sent: Array<{ content: unknown; options: unknown }> = [];
  return {
    sent,
    session: {
      sendMessage(content: unknown, options?: unknown) {
        sent.push({ content, options });
        const status = refusals[sentMode(options)];
        if (status) {
          return Promise.reject(
            Object.assign(new Error("refused"), { status }),
          );
        }
        const parts = responses.shift() ?? [];
        history.push({ role: "user", parts: [] }, { role: "model", parts });
        // deno-lint-ignore no-explicit-any
        const calls = parts.flatMap((part: any) =>
          part.functionCall ? [part.functionCall] : [],
        );
        return Promise.resolve({
          response: Promise.resolve({
            // deno-lint-ignore no-explicit-any
            text: () => parts.map((part: any) => part.text ?? "").join(""),
            functionCalls: () => calls,
            raw: null,
          }),
        });
      },
      // deno-lint-ignore no-explicit-any
      getHistory: () => history as any,
    },
  };
}

const replyCall = (kind: string, text: string) => ({
  functionCall: { name: REPLY_TOOL_NAME, args: { kind, text } },
});

Deno.test(
  "structured replies: the declared kind is read apart from the text, and a reply written before its tools ran is never delivered",
  async () => {
    const script = scriptedSession([
      [
        { functionCall: { name: "add_transaction", args: {} } },
        replyCall("action", "Saved!"),
        { functionCall: { name: "list_wallets", args: {} } },
      ],
      [replyCall("information", "You have two wallets.")],
      [replyCall("action", "Saved!")],
      [{ text: "plain" }],
    ]);
    // The wrapper adds the declared kind to each response it returns.
    const chat = withStructuredReplies(script.session) as unknown as {
      sendMessage: (content: unknown) => Promise<{
        response: Promise<{
          text: () => string;
          functionCalls: () => Array<{ name: string }>;
          replyKind?: string | null;
        }>;
      }>;
    };

    // Tools and a reply together: only the tools are returned.
    const first = await (await chat.sendMessage("hi")).response;
    assertEquals(
      first.functionCalls().map((call) => call.name),
      ["add_transaction", "list_wallets"],
    );
    assertEquals(first.text(), "");
    assertEquals(first.replyKind ?? null, null);
    // Every request forces a function call.
    assertEquals(
      // deno-lint-ignore no-explicit-any
      (script.sent[0].options as any).toolConfig.functionCallingConfig.mode,
      "ANY",
    );

    // The tool results go back with the discarded reply answered in place.
    const second = await (
      await chat.sendMessage([
        { functionResponse: { name: "add_transaction", response: { a: 1 } } },
        { functionResponse: { name: "list_wallets", response: { b: 2 } } },
      ])
    ).response;
    // deno-lint-ignore no-explicit-any
    const answered = script.sent[1].content as any[];
    assertEquals(
      answered.map((part) => part.functionResponse.name),
      ["add_transaction", REPLY_TOOL_NAME, "list_wallets"],
    );
    assertEquals(answered[1].functionResponse.response.delivered, false);
    assertEquals(second.functionCalls(), []);
    assertEquals(second.text(), "You have two wallets.");
    assertEquals(second.replyKind, REPLY_KINDS.information);

    // A correction of a lone reply is sent as that reply's answer.
    const third = await (await chat.sendMessage("SYSTEM CHECK")).response;
    // deno-lint-ignore no-explicit-any
    const correction = script.sent[2].content as any[];
    assertEquals(correction.length, 1);
    assertEquals(
      correction[0].functionResponse.response.system_message,
      "SYSTEM CHECK",
    );
    assertEquals(third.replyKind, REPLY_KINDS.action);

    // Plain text stays an undeclared reply.
    const fourth = await (await chat.sendMessage("again")).response;
    assertEquals(fourth.text(), "plain");
    assertEquals(fourth.replyKind ?? null, null);
  },
);

Deno.test(
  "structured replies: a tool set the provider refuses to force is sent again unforced, and the session stops forcing",
  async () => {
    const script = scriptedSession(
      [[{ text: "plain" }], [replyCall("information", "Two wallets.")]],
      { ANY: 400 },
    );
    const chat = withStructuredReplies(script.session) as unknown as {
      sendMessage: (content: unknown) => Promise<{
        response: Promise<{ text: () => string; replyKind?: string | null }>;
      }>;
    };

    // The refused request is repeated unchanged, without the forced call.
    // The text answer it allows is an undeclared reply.
    const first = await (await chat.sendMessage("hi")).response;
    assertEquals(first.text(), "plain");
    assertEquals(first.replyKind ?? null, null);
    assertEquals(
      script.sent.map((request) => request.content),
      ["hi", "hi"],
    );

    // The model can still declare its reply, and nothing is forced again.
    const second = await (await chat.sendMessage("again")).response;
    assertEquals(second.text(), "Two wallets.");
    assertEquals(second.replyKind, REPLY_KINDS.information);
    assertEquals(
      script.sent.map((request) => sentMode(request.options)),
      ["ANY", "AUTO", "AUTO"],
    );
  },
);

Deno.test(
  "structured replies: once unforced succeeds, later sessions of the same tool set skip the refused request",
  async () => {
    const forcingKey = `test|${crypto.randomUUID()}`;
    const first = scriptedSession([[{ text: "one" }]], { ANY: 400 });
    await (await withStructuredReplies(first.session, { forcingKey })
      .sendMessage("hi")).response;
    assertEquals(first.sent.map((r) => sentMode(r.options)), ["ANY", "AUTO"]);

    const later = scriptedSession([[{ text: "two" }]], { ANY: 400 });
    await (await withStructuredReplies(later.session, { forcingKey })
      .sendMessage("hi")).response;
    assertEquals(later.sent.map((r) => sentMode(r.options)), ["AUTO"]);

    // Another tool set is still forced first.
    const other = scriptedSession([[{ text: "three" }]]);
    await (await withStructuredReplies(other.session, {
      forcingKey: `${forcingKey}|other`,
    }).sendMessage("hi")).response;
    assertEquals(other.sent.map((r) => sentMode(r.options)), ["ANY"]);

    // A request refused in both modes is invalid in itself: nothing is kept.
    const invalidKey = `test|${crypto.randomUUID()}`;
    const invalid = scriptedSession([], { ANY: 400, AUTO: 400 });
    await assertRejects(() =>
      withStructuredReplies(invalid.session, { forcingKey: invalidKey })
        .sendMessage("hi")
    );
    const after = scriptedSession([[{ text: "four" }]]);
    await (await withStructuredReplies(after.session, {
      forcingKey: invalidKey,
    }).sendMessage("hi")).response;
    assertEquals(after.sent.map((r) => sentMode(r.options)), ["ANY"]);
  },
);

Deno.test(
  "structured replies: only a refused forced request is repeated unforced",
  async () => {
    // An overloaded provider is the caller's to retry, in the same mode.
    const overloaded = scriptedSession([], { ANY: 503 });
    const unavailable = await assertRejects(() =>
      withStructuredReplies(overloaded.session).sendMessage("hi")
    );
    assertEquals((unavailable as { status?: number }).status, 503);
    assertEquals(overloaded.sent.length, 1);

    // Refused in both modes: the request is invalid, and the error is kept.
    const invalid = scriptedSession([], { ANY: 400, AUTO: 400 });
    const refused = await assertRejects(() =>
      withStructuredReplies(invalid.session).sendMessage("hi")
    );
    assertEquals((refused as { status?: number }).status, 400);
    assertEquals(
      invalid.sent.map((request) => sentMode(request.options)),
      ["ANY", "AUTO"],
    );
  },
);

const emptyLedger = () => createBotTurnLedger();
const grounded = {
  assertsCompletedAction: false,
  assertsStoredRecordState: false,
  consistentWithEvidence: true,
  exposesInternalDetails: false,
};

function ground(params: {
  declaredKind?: string;
  ledger?: ReturnType<typeof createBotTurnLedger>;
  // What the model does when its reply is refused.
  correction?: { calls?: unknown[]; text?: string; replyKind?: string };
  assessment?: typeof grounded;
}) {
  let verifierCalls = 0;
  let corrections = 0;
  const result = groundBotReply({
    replyText: "Saved! €5 coffee.",
    userMessage: "coffee 5",
    ledger: params.ledger ?? emptyLedger(),
    assess: () => {
      verifierCalls += 1;
      return Promise.resolve(params.assessment ?? grounded);
    },
    chat: {
      sendMessage: () => {
        corrections += 1;
        return Promise.resolve({
          response: Promise.resolve({
            functionCalls: () => params.correction?.calls ?? [],
            text: () => params.correction?.text ?? "",
            replyKind: params.correction?.replyKind,
          }),
        });
      },
    },
    language: "en",
    languageLabel: "English",
    canCorrect: true,
    declaredKind: params.declaredKind,
  });
  return result.then((value) => ({
    value,
    verifierCalls: () => verifierCalls,
    corrections: () => corrections,
  }));
}

Deno.test(
  "structured replies: a reply declared as a change, with no stored change, is never delivered",
  async () => {
    // Refused by comparison alone, and the model gets one chance to act.
    const acted = await ground({
      declaredKind: "action",
      correction: { calls: [{ name: "add_transaction", args: {} }] },
    });
    assertEquals(acted.value.status, "tool_calls");
    assertEquals(acted.verifierCalls(), 0);
    assertEquals(acted.corrections(), 1);

    // A model that insists gets the backend's notice instead.
    for (const kind of ["action", "mixed"]) {
      const insisted = await ground({
        declaredKind: kind,
        correction: { text: "Saved, really.", replyKind: "action" },
      });
      assertEquals(insisted.value.status, "replaced");
      assertEquals(
        insisted.value.status === "replaced" && insisted.value.text,
        botMessage("actionNotCompleted", "en"),
      );
      assertEquals(insisted.value.audit.assessor, "declared");
      assertEquals(insisted.verifierCalls(), 0);
    }

    // A corrected reply that no longer claims a change is still verified.
    const corrected = await ground({
      declaredKind: "action",
      correction: {
        text: "I have not saved that yet. Which wallet?",
        replyKind: "clarification",
      },
    });
    assertEquals(corrected.value.status, "accepted");
    assertEquals(corrected.verifierCalls(), 1);
  },
);

Deno.test(
  "structured replies: a declaration never replaces the verifier",
  async () => {
    // Declared as conversation but claiming a save: the verifier decides.
    const mislabelled = await ground({
      declaredKind: "conversation",
      assessment: { ...grounded, assertsCompletedAction: true },
      correction: { text: "" },
    });
    assertEquals(mislabelled.verifierCalls(), 1);
    assertEquals(mislabelled.value.status, "replaced");

    // Declared as a change in a turn that stored one: the text is still read.
    const ledger = createBotTurnLedger();
    recordBotToolExecution(ledger, "add_transaction", {
      success: true,
      data: {
        id: "r1",
        amount_cents: 500,
        currency: "EUR",
        date: "2026-12-11",
      },
    });
    const stored = await ground({ declaredKind: "mixed", ledger });
    assertEquals(stored.verifierCalls(), 1);
    assertEquals(stored.value.status, "accepted");

    // A reply that is nothing but a report of confirmed changes is not
    // used at all: the backend's confirmation is sent, unread by a verifier.
    const reported = await ground({ declaredKind: "action", ledger });
    assertEquals(reported.verifierCalls(), 0);
    assertEquals(
      reported.value.status === "accepted" && reported.value.text,
      botMessage("actionCompleted", "en"),
    );
    assertEquals(reported.value.audit.author, "backend");

    // An invented balance, declared as information with no lookup.
    const invented = await ground({
      declaredKind: "information",
      assessment: { ...grounded, assertsStoredRecordState: true },
      correction: { text: "" },
    });
    assertEquals(invented.value.status, "replaced");
    assertEquals(
      invented.value.status === "replaced" && invented.value.text,
      botMessage("recordsNotChecked", "en"),
    );
  },
);

// ------------------------------------------------------------ guarded changes

Deno.test(
  "guards: reads and saves need no claim; every other change is claimed by its identity",
  async () => {
    const inserted: Json[] = [];
    const supabase = {
      from: () => ({
        insert: (row: Json) => {
          inserted.push(row);
          return Promise.resolve({ error: null });
        },
      }),
    };
    const claim = (name: string, args: Json) =>
      claimBotToolCall({
        supabase,
        operationKeys: createBotOperationKeys("msg-5"),
        call: { name, args },
      });
    for (
      const [name, args] of [
        ["list_wallets", {}],
        ["add_transaction", { request_item: 1 }],
        ["add_transactions_batch", {}],
        ["manage_recurring", { action: "add" }],
        ["manage_recurring", { action: "list_series" }],
      ] as Array<[string, Json]>
    ) {
      const unguarded = await claim(name, args);
      assertEquals([unguarded.run, unguarded.key], [true, undefined], name);
    }
    assertEquals(inserted.length, 0);

    for (
      const name of [
        "update_transaction",
        "delete_transaction",
        "create_wallet",
        "update_wallet",
        "create_wallet_transfer",
        "set_budget",
        "set_pocket",
        "delete_pocket",
        "create_space",
        "create_space_invite",
        "set_currency",
      ]
    ) {
      const guardedCall = await claim(name, { request_item: 1 });
      assertEquals(guardedCall.run, true, name);
      assert(guardedCall.key?.startsWith("bot:"), name);
    }
    assertEquals(inserted.length, 11);
    assertEquals(
      (await claim("manage_recurring", { action: "skip_occurrence" })).key
        ?.startsWith("bot:"),
      true,
    );
  },
);

Deno.test(
  "outcomes: failed, partial and unknown results are reported as what they are",
  () => {
    const row = (id: string) => ({
      success: true,
      data: {
        id,
        amount_cents: 500,
        currency: "EUR",
        date: "2026-12-11",
        merchant: "Café",
      },
    });
    const turn = (...results: Array<[string, Json]>) => {
      const ledger = createBotTurnLedger();
      for (const [tool, result] of results) {
        recordBotToolExecution(ledger, tool, result, {});
      }
      return {
        status: buildTurnResult(ledger).status,
        backend: buildBackendTurnReply(ledger, "en")?.text ?? null,
        text: appendTurnStatus({
          text: "",
          ledger,
          language: "en",
          replyWasReplaced: false,
        }),
      };
    };
    // The draft was extracted, the save was refused: nothing is confirmed.
    const refused = turn(
      ["analyze_expense", { success: true, items: [{}] }],
      ["add_transaction", { error: "Unsupported currency" }],
    );
    assertEquals([refused.status, refused.backend], ["failed", null]);
    assert(!refused.text.includes(SAVE_RECEIPT_MARKER), refused.text);
    assert(refused.text.includes(botMessage("saveNotConfirmed", "en")));

    // One of two stored.
    const partial = turn(
      ["add_transaction", row("a")],
      ["add_transaction", { error: "rejected" }],
    );
    assertEquals([partial.status, partial.backend], [
      "partially_persisted",
      null,
    ]);
    assertEquals(
      partial.text.split(SAVE_RECEIPT_MARKER).length - 1,
      1,
    );

    // A transfer with no definite answer, and a save whose operation already
    // stored something else: unknown, with no invitation to send it again.
    for (
      const result of [
        { error: "timeout", outcome_unknown: true },
        { error: "conflict", outcome_unknown: true, operation_conflict: true },
      ]
    ) {
      const unknown = turn(["create_wallet_transfer", result]);
      assertEquals(unknown.status, "unknown");
      assertEquals(unknown.backend, botMessage("outcomeUnconfirmed", "en"));
    }
    // A stored save beside an unknown transfer.
    const mixed = turn(
      ["add_transaction", row("a")],
      ["create_wallet_transfer", { error: "x", outcome_unknown: true }],
    );
    assertEquals(mixed.backend, null);
    assert(mixed.text.includes(botMessage("outcomeUnconfirmed", "en")));
    assertEquals(mixed.text.split(SAVE_RECEIPT_MARKER).length - 1, 1);

    // A change that could not be claimed never ran.
    assertEquals(
      turn(["create_wallet_transfer", { error: "x", not_executed: true }])
        .status,
      "failed",
    );
  },
);

// ------------------------------------------------- the real handler, end to end

let whatsapp: WebhookHandler | null = null;

interface AppReply {
  httpStatus?: number;
  code?: string;
  text?: string;
  replayed?: boolean;
  turn?: {
    status: string;
    saved_transactions: Array<{ id: string }>;
    confirmed_changes: Json[];
  };
}

async function appTurn(
  scenario: Scenario,
  message: Json,
): Promise<Outcome & { reply: AppReply }> {
  let reply: AppReply = {};
  const outcome = await withBotBackend(scenario, async () => {
    whatsapp ??= await loadWebhookHandler("../twilio-whatsapp-ai-bot/index.ts");
    const response = await whatsapp(
      new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer test-user-jwt",
        },
        body: JSON.stringify({
          client_message_id: crypto.randomUUID(),
          ...message,
        }),
      }),
    );
    reply = { ...(await response.json()), httpStatus: response.status };
  });
  return { ...outcome, reply };
}

const receipts = (text: string) =>
  text.split("\n").filter((line) => line.startsWith(SAVE_RECEIPT_MARKER));
const saveCall = (args: Json = {}) => ({
  name: "add_transaction",
  args: { ...SAVE_ARGS, ...args },
});
const coffeeRow = (id: string) => ({
  status: 200,
  body: { success: true, data: { ...SAVED_ROW, id } },
});

e2e(
  "hardening: 'Saved!' with no tool call is refused without the verifier, and the model then really saves",
  async () => {
    const outcome = await appTurn(
      {
        model: [
          { reply: { kind: "action", text: "¡Guardado! 1,45 € en Baluard." } },
          { calls: [saveCall()] },
        ],
        verifier: [],
      },
      { message: "Baluard, 1,45 €" },
    );
    assertEquals(outcome.modelPrompts.length, 2);
    assertEquals(outcome.verifierPrompts.length, 0);
    assertEquals(outcome.toolModes, ["ANY", "ANY"]);
    assertEquals(outcome.saveCalls.length, 1);
    const text = String(outcome.reply.text);
    assert(text.startsWith(botMessage("actionCompleted", "es")), text);
    assertEquals(receipts(text).length, 1);
    assert(!text.includes("Guardado"), text);
    assertEquals(outcome.reply.turn?.status, "persisted");
  },
);

e2e(
  "hardening: a model that keeps claiming a save it never made reaches the user only as a notice",
  async () => {
    const outcome = await appTurn(
      {
        model: [
          { reply: { kind: "action", text: "¡Guardado! 1,45 € en Baluard." } },
          { reply: { kind: "mixed", text: "Ya está guardado, de verdad." } },
        ],
        verifier: [],
      },
      { message: "Baluard, 1,45 €" },
    );
    assertEquals(outcome.verifierPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
    assertEquals(outcome.reply.text, botMessage("actionNotCompleted", "es"));
    assertEquals(outcome.reply.turn?.status, "no_change");
    assertEquals(outcome.reply.turn?.saved_transactions, []);
  },
);

e2e(
  "hardening: two separate identical coffees are both saved, and processing the message again saves neither",
  async () => {
    const savedKeys = new Set<string>();
    const twoCoffees = (order: number[]) => ({
      calls: order.map((item) =>
        saveCall({ amount: 5, merchant: "Café", request_item: item }),
      ),
    });
    const first = await appTurn(
      {
        model: [twoCoffees([1, 2])],
        verifier: [],
        saveExpense: [coffeeRow("row-1"), coffeeRow("row-2")],
        saveDeduplicatesByKey: true,
        savedKeys,
      },
      { message: "dos cafés, 5 € cada uno", client_message_id: "coffee-1" },
    );
    const firstKeys = first.saveCalls.map((call) => call.idempotencyKey);
    assertEquals(new Set(firstKeys).size, 2);
    assertEquals(savedKeys.size, 2);
    assertEquals(receipts(String(first.reply.text)).length, 2);
    assertEquals(first.reply.turn?.saved_transactions.length, 2);

    // The same message reaches a fresh process whose message-level record is
    // gone, and the model returns the calls in the opposite order.
    const again = await appTurn(
      {
        model: [twoCoffees([2, 1])],
        verifier: [],
        saveDeduplicatesByKey: true,
        savedKeys,
      },
      { message: "dos cafés, 5 € cada uno", client_message_id: "coffee-1" },
    );
    assertEquals(
      new Set(again.saveCalls.map((call) => call.idempotencyKey)),
      new Set(firstKeys),
    );
    // Nothing new was stored.
    assertEquals(savedKeys.size, 2);
  },
);

e2e(
  "hardening: a message sent again with the same client id is answered from the stored result, with no model call and no save",
  async () => {
    const idempotency = new Map<string, Json>();
    const message = { message: "Baluard, 1,45 €", client_message_id: "m-42" };
    const first = await appTurn(
      { model: [{ calls: [saveCall()] }], verifier: [], idempotency },
      message,
    );
    const again = await appTurn(
      { model: [], verifier: [], idempotency },
      message,
    );
    assertEquals(again.modelPrompts.length, 0);
    assertEquals(again.saveCalls.length, 0);
    assertEquals(again.reply.replayed, true);
    assertEquals(again.reply.text, first.reply.text);
    assertEquals(again.reply.turn?.status, "persisted");
    assertEquals(again.reply.turn, first.reply.turn);

    // The same message submitted while the first request is still running
    // is not processed a second time.
    const inFlight = new Map<string, Json>([
      [
        `app_chat:${USER_ID}:m-43`,
        {
          key: `app_chat:${USER_ID}:m-43`,
          result: {
            status: "processing",
            started_at: new Date().toISOString(),
          },
        },
      ],
    ]);
    const concurrent = await appTurn(
      { model: [], verifier: [], idempotency: inFlight },
      { message: "Baluard, 1,45 €", client_message_id: "m-43" },
    );
    assertEquals(concurrent.modelPrompts.length, 0);
    assertEquals(concurrent.saveCalls.length, 0);
    assertEquals((concurrent.reply as Json).pending, true);
  },
);

e2e(
  "hardening: a save plus a question is answered in full, and a lost answer is stated",
  async () => {
    const mixed = saveCall({ request_coverage: "more_requested" });
    const answered = await appTurn(
      {
        model: [
          { calls: [mixed] },
          {
            reply: {
              kind: "mixed",
              text: "Apuntado. Sobre tu pregunta: puedes cambiarlo en Ajustes.",
            },
          },
        ],
        verifier: [{ action: true }],
      },
      { message: "Baluard 1,45 € y ¿cómo cambio mi moneda?" },
    );
    assertEquals(answered.modelPrompts.length, 2);
    assertEquals(answered.verifierPrompts.length, 1);
    const text = String(answered.reply.text);
    assert(text.includes("Sobre tu pregunta"), text);
    assertEquals(receipts(text).length, 1);
    assert(!text.includes(botMessage("partNotAnswered", "es")), text);

    // The model could not be reached for the second part.
    const lost = await appTurn(
      {
        model: [
          { calls: [mixed] },
          { status: 503 },
          { status: 503 },
          { status: 503 },
          { status: 503 },
        ],
        verifier: [],
      },
      { message: "Baluard 1,45 € y ¿cómo cambio mi moneda?" },
    );
    const lostText = String(lost.reply.text);
    assert(lostText.startsWith(botMessage("actionCompleted", "es")), lostText);
    assertEquals(receipts(lostText).length, 1);
    assert(lostText.endsWith(botMessage("partNotAnswered", "es")), lostText);
    assertEquals(lost.reply.turn?.status, "persisted");
  },
);

e2e(
  "hardening: a change that does not state its coverage is never treated as the whole request",
  async () => {
    const outcome = await appTurn(
      {
        model: [
          { calls: [saveCall({ request_coverage: null })] },
          { reply: { kind: "action", text: "Apuntado: 1,54 € en Baluard." } },
        ],
        verifier: [],
      },
      { message: "Baluard, 1,45 €" },
    );
    assertEquals(outcome.modelPrompts.length, 2);
    // The model's follow-up only reported the change, so its wording (here
    // with a wrong amount) is not used: the backend confirms, unverified.
    assertEquals(outcome.verifierPrompts.length, 0);
    const text = String(outcome.reply.text);
    assert(text.startsWith(botMessage("actionCompleted", "es")), text);
    assert(!text.includes("1,54"), text);
    assertEquals(receipts(text).length, 1);
  },
);

e2e(
  "hardening: the receipt names a built-in category in the user's language",
  async () => {
    const outcome = await appTurn(
      { model: [{ calls: [saveCall()] }], verifier: [] },
      { message: "Baluard, 1,45 €" },
    );
    const receipt = receipts(String(outcome.reply.text))[0];
    assert(receipt.includes("Supermercado"), receipt);
    assert(!receipt.includes("groceries"), receipt);
    assert(receipt.includes("Baluard"), receipt);
    // The stored key is unchanged in the structured result.
    assertEquals(
      (outcome.reply.turn?.saved_transactions[0] as Json).category,
      "groceries",
    );
  },
);

// ------------------------------------- non-save changes through the handlers

const WALLETS = [
  {
    id: "aaaaaaaa-1111-4111-8111-000000000001",
    name: "Giro",
    household_id: null,
    is_default: true,
    currency: "EUR",
  },
  {
    id: "aaaaaaaa-1111-4111-8111-000000000002",
    name: "Tagesgeld",
    household_id: null,
    is_default: false,
    currency: "EUR",
  },
];
const transferCall = (args: Json = {}) => ({
  name: "create_wallet_transfer",
  args: {
    from_wallet_name: "Giro",
    to_wallet_name: "Tagesgeld",
    amount: 200,
    request_item: 1,
    ...args,
  },
});
const TRANSFER_OK = {
  status: 200,
  body: { success: true, data: { id: "transfer-1" } },
};
const transferCalls = (outcome: Outcome) =>
  outcome.functionCalls.filter((call) => call.name === "create-wallet-transfer");

e2e(
  "hardening: a transfer is confirmed by the backend, and the same message can never move the money twice",
  async () => {
    const idempotency = new Map<string, Json>();
    const scenario = {
      verifier: [],
      tables: { accounts: WALLETS },
      functions: { "create-wallet-transfer": TRANSFER_OK },
      idempotency,
    };
    const message = { message: "pasa 200 € a Tagesgeld", client_message_id: "t-1" };
    const first = await appTurn(
      { ...scenario, model: [{ calls: [transferCall()] }] },
      message,
    );
    assertEquals(first.modelPrompts.length, 1);
    assertEquals(first.verifierPrompts.length, 0);
    assertEquals(transferCalls(first).length, 1);
    // The transfer function receives the operation's identity as its own
    // client record id.
    const recordId = String(transferCalls(first)[0].body.clientRecordId);
    assert(recordId.startsWith("bot:"), recordId);
    const text = String(first.reply.text);
    assert(text.startsWith(botMessage("actionCompleted", "es")), text);
    const line = receipts(text)[0];
    for (const part of ["↔️", "200,00", "Giro → Tagesgeld"]) {
      assert(line.includes(part), line);
    }
    assertEquals(first.reply.turn?.status, "persisted");
    assertEquals(first.reply.turn?.confirmed_changes[0].tool, "create_wallet_transfer");

    // The message is processed again by a process that has lost the
    // message-level record, and the model words the note differently.
    for (const key of [...idempotency.keys()]) {
      if (key.startsWith("app_chat:")) idempotency.delete(key);
    }
    const again = await appTurn(
      { ...scenario, model: [{ calls: [transferCall()] }] },
      message,
    );
    assertEquals(transferCalls(again).length, 0);
    assertEquals(again.reply.text, first.reply.text);

    // ...and once more with a different amount: a conflict, not a transfer.
    for (const key of [...idempotency.keys()]) {
      if (key.startsWith("app_chat:")) idempotency.delete(key);
    }
    const changed = await appTurn(
      { ...scenario, model: [{ calls: [transferCall({ amount: 250 })] }] },
      message,
    );
    assertEquals(transferCalls(changed).length, 0);
    assertEquals(changed.reply.text, botMessage("outcomeUnconfirmed", "es"));
    assertEquals(changed.reply.turn?.status, "unknown");
  },
);

e2e(
  "hardening: a transfer with no definite answer is reconciled under its key, reported as unknown, and never sent again",
  async () => {
    const idempotency = new Map<string, Json>();
    const scenario = {
      model: [{ calls: [transferCall()] }],
      verifier: [],
      tables: { accounts: WALLETS },
      functions: {
        "create-wallet-transfer": {
          status: 503,
          body: { error: "upstream timeout" },
        },
      },
      idempotency,
    };
    const message = { message: "pasa 200 € a Tagesgeld", client_message_id: "t-2" };
    const first = await appTurn(scenario, message);
    // One reconciling request under the same client record id.
    assertEquals(transferCalls(first).length, 2);
    assertEquals(
      transferCalls(first)[0].body.clientRecordId,
      transferCalls(first)[1].body.clientRecordId,
    );
    assertEquals(first.reply.text, botMessage("outcomeUnconfirmed", "es"));
    assertEquals(first.reply.turn?.status, "unknown");
    assertEquals(receipts(String(first.reply.text)).length, 0);

    // A later run of the same message finds the claim and sends nothing.
    for (const key of [...idempotency.keys()]) {
      if (key.startsWith("app_chat:")) idempotency.delete(key);
    }
    const again = await appTurn(
      { ...scenario, functions: { "create-wallet-transfer": TRANSFER_OK } },
      message,
    );
    assertEquals(transferCalls(again).length, 0);
    assertEquals(again.reply.text, botMessage("outcomeUnconfirmed", "es"));
  },
);

e2e(
  "hardening: when the operation cannot be claimed the change does not run, and the user is told nothing changed",
  async () => {
    const outcome = await appTurn(
      {
        model: [
          { calls: [transferCall()] },
          {
            reply: {
              kind: "information",
              text: "No he podido hacerlo ahora; no se ha cambiado nada.",
            },
          },
        ],
        verifier: [{}],
        tables: { accounts: WALLETS },
        functions: { "create-wallet-transfer": TRANSFER_OK },
        idempotency: new Map(),
        idempotencyUnavailable: "operations",
      },
      { message: "pasa 200 € a Tagesgeld" },
    );
    assertEquals(transferCalls(outcome).length, 0);
    assertEquals(outcome.reply.turn?.status, "failed");
    assertEquals(outcome.reply.turn?.confirmed_changes, []);
    const text = String(outcome.reply.text);
    assertEquals(receipts(text).length, 0);
    assert(!text.includes(botMessage("actionCompleted", "es")), text);
  },
);

e2e(
  "hardening: a message that cannot be claimed, or carries no client id, is not processed",
  async () => {
    const unclaimed = await appTurn(
      { model: [], verifier: [], idempotencyUnavailable: true },
      { message: "Baluard, 1,45 €" },
    );
    assertEquals(unclaimed.reply.httpStatus, 503);
    assertEquals(unclaimed.reply.code, "TEMPORARILY_UNAVAILABLE");
    assertEquals(unclaimed.modelPrompts.length, 0);
    assertEquals(unclaimed.saveCalls.length, 0);

    const anonymous = await appTurn(
      { model: [], verifier: [] },
      { message: "Baluard, 1,45 €", client_message_id: " " },
    );
    assertEquals(anonymous.reply.httpStatus, 400);
    assertEquals(anonymous.reply.code, "CLIENT_MESSAGE_ID_REQUIRED");
    assertEquals(anonymous.modelPrompts.length, 0);
  },
);

e2e(
  "hardening: a retry that reads the same request differently keeps the operation's key, and a conflicting save is never stored or confirmed",
  async () => {
    const savedKeys = new Set<string>();
    const message = { message: "Baluard, 1,45 €", client_message_id: "c-1" };
    const first = await appTurn(
      {
        model: [{ calls: [saveCall({ request_item: 1 })] }],
        verifier: [],
        saveDeduplicatesByKey: true,
        savedKeys,
      },
      message,
    );
    // The same message again: another category, merchant, amount and date.
    const again = await appTurn(
      {
        model: [
          {
            calls: [
              saveCall({
                request_item: 1,
                amount: 1.54,
                category: "restaurants",
                merchant: "Baluard Barceloneta",
                date: "2026-11-18",
              }),
            ],
          },
        ],
        verifier: [],
        // The persistence function refuses different values under the key.
        saveExpense: {
          status: 409,
          body: {
            success: false,
            code: "VALIDATION_ERROR",
            saveKeyConflict: true,
            error: "This save key was already used for a different transaction.",
          },
        },
        savedKeys,
      },
      message,
    );
    assertEquals(
      again.saveCalls[0].idempotencyKey,
      first.saveCalls[0].idempotencyKey,
    );
    assertEquals(savedKeys.size, 1);
    // Not sent again, not confirmed, and no invitation to resend.
    assertEquals(again.saveCalls.length, 1);
    assertEquals(again.reply.text, botMessage("outcomeUnconfirmed", "es"));
    assertEquals(again.reply.turn?.status, "unknown");
    assertEquals(again.reply.turn?.saved_transactions, []);
  },
);

e2e(
  "hardening: two deliveries of one WhatsApp message at the same moment run the turn once",
  async () => {
    whatsapp ??= await loadWebhookHandler("../twilio-whatsapp-ai-bot/index.ts");
    const handler = whatsapp;
    const deliver = () =>
      handler(
        new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            From: "whatsapp:+34600000000",
            To: "whatsapp:+14150000000",
            Body: "Baluard, 1,45 €",
            NumMedia: "0",
            MessageSid: "SM" + "c".repeat(32),
          }).toString(),
        }),
      );
    const idempotency = new Map<string, Json>();
    const outcome = await withBotBackend(
      {
        model: [{ calls: [saveCall()] }, { calls: [saveCall()] }],
        verifier: [],
        idempotency,
        saveDeduplicatesByKey: true,
      },
      async () => {
        const responses = await Promise.all([deliver(), deliver()]);
        assertEquals(responses.map((response) => response.status), [200, 200]);
        await Promise.all(responses.map((response) => response.text()));
      },
    );
    assertEquals(outcome.modelPrompts.length, 1);
    assertEquals(outcome.saveCalls.length, 1);

    // A message that cannot be claimed is not processed at all.
    const unclaimed = await withBotBackend(
      { model: [], verifier: [], idempotencyUnavailable: true },
      async () => {
        const response = await deliver();
        assertEquals(response.status, 503);
        await response.text();
      },
    );
    assertEquals(unclaimed.modelPrompts.length, 0);
    assertEquals(unclaimed.saveCalls.length, 0);
  },
);

e2e(
  "hardening: a Telegram update that cannot be claimed is refused so that it is delivered again",
  async () => {
    const handler = await loadWebhookHandler("../telegram-ai-bot/index.ts");
    const outcome = await withBotBackend(
      { model: [], verifier: [], idempotencyUnavailable: true },
      async () => {
        const response = await handler(
          new Request("https://bot.test.invalid/telegram-ai-bot", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
            },
            body: JSON.stringify({
              update_id: 991,
              message: {
                message_id: 991,
                text: "Baluard, 1,45 €",
                chat: { id: 424242, type: "private" },
                from: { id: 424242, language_code: "es" },
              },
            }),
          }),
        );
        assertEquals(response.status, 503);
        await response.text();
      },
    );
    assertEquals(outcome.modelPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
  },
);
