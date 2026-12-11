/// <reference lib="deno.ns" />

// The chatbot must not be able to tell a user that a financial action
// succeeded unless the backend confirmed it. These scenarios run the real
// WhatsApp (in-app and webhook) and Telegram handlers with a model that
// hallucinates, a backend that fails, and messages that arrive twice, and
// check what the user is finally told. See bot_e2e_harness.ts for what is
// faked (the network edge only).

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { botMessage } from "../shared/bot/bot-messages.ts";
import {
  e2e,
  groundingOf,
  type Json,
  loadWebhookHandler,
  operationsOf,
  type Outcome,
  SAVE_ARGS,
  SAVED_ID,
  SAVED_ROW,
  type Scenario,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

const RECEIPT = "🧾";
const FALSE_CLAIM =
  "¡Listo! He registrado 1,45 € en Baluard en la categoría de supermercado.";
const USER_TEXT = "Baluard, 1,45 €, 17/11/2026";
const SAVE_CALL = { calls: [{ name: "add_transaction", args: SAVE_ARGS }] };

let whatsapp: WebhookHandler | null = null;
let telegram: WebhookHandler | null = null;
let nextSid = 9000;
let nextTelegramMessage = 7000;

const newSid = () => `SM${(nextSid++).toString(16).padStart(32, "0")}`;

interface Turn extends Scenario {
  userText?: string;
}

interface AppReply {
  text?: string;
  replayed?: boolean;
  turn?: {
    status: string;
    saved_transactions: Array<{ id: string }>;
    not_saved_count: number;
  } | null;
}

async function postApp(body: Json): Promise<AppReply> {
  whatsapp ??= await loadWebhookHandler("../twilio-whatsapp-ai-bot/index.ts");
  const response = await whatsapp(
    new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-user-jwt",
      },
      // Every in-app message carries the client's own id for it.
      body: JSON.stringify({
        client_message_id: crypto.randomUUID(),
        ...body,
      }),
    }),
  );
  assertEquals(response.status, 200);
  return await response.json();
}

async function appTurn(
  turn: Turn,
  extra: Json = {},
): Promise<Outcome & { reply: AppReply }> {
  let reply: AppReply = {};
  const outcome = await withBotBackend(turn, async () => {
    reply = await postApp({ message: turn.userText ?? USER_TEXT, ...extra });
  });
  return { ...outcome, reply };
}

function inlineReply(twiml: string): string | null {
  const start = twiml.indexOf("<Message>");
  const end = twiml.indexOf("</Message>");
  if (start < 0 || end < start) return null;
  return twiml
    .slice(start + "<Message>".length, end)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

async function webhookTurn(turn: Turn, sid = newSid()): Promise<Outcome> {
  let twiml = "";
  const outcome = await withBotBackend(turn, async () => {
    whatsapp ??= await loadWebhookHandler("../twilio-whatsapp-ai-bot/index.ts");
    const response = await whatsapp(
      new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          From: "whatsapp:+34600000000",
          To: "whatsapp:+14150000000",
          Body: turn.userText ?? USER_TEXT,
          NumMedia: "0",
          MessageSid: sid,
        }).toString(),
      }),
    );
    assertEquals(response.status, 200);
    twiml = await response.text();
  });
  const inline = inlineReply(twiml);
  if (inline !== null) outcome.whatsappMessages.push(inline);
  return outcome;
}

async function telegramTurn(
  turn: Turn,
  messageId = nextTelegramMessage++,
): Promise<Outcome> {
  return await withBotBackend(turn, async () => {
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
            text: turn.userText ?? USER_TEXT,
            chat: { id: 424242, type: "private" },
            from: { id: 424242, language_code: "es" },
          },
        }),
      }),
    );
    assertEquals(response.status, 200);
  });
}

const saved = (text: string) => text.includes(RECEIPT);

// ------------------------------------------- a stored save, confirmed by code

e2e(
  "truth: a stored save is confirmed by the backend with one model call and no verifier",
  async () => {
    const outcome = await appTurn({ model: [SAVE_CALL], verifier: [] });
    assertEquals(outcome.modelPrompts.length, 1);
    assertEquals(outcome.verifierPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 1);
    assert(String(outcome.saveCalls[0].idempotencyKey).startsWith("bot:"));
    const text = String(outcome.reply.text);
    // The confirmation and the receipt are written from the stored row.
    assert(text.startsWith(botMessage("actionCompleted", "es")));
    assert(saved(text));
    assert(text.includes("1,45"));
    assert(text.includes("Baluard"));
    assert(text.includes("Supermercado"));
    assert(text.includes("17 nov 2026"));
    assertEquals(outcome.reply.turn?.status, "persisted");
    assertEquals(outcome.reply.turn?.saved_transactions[0].id, SAVED_ID);
    const record = groundingOf(outcome.assistantRows[0]);
    assertEquals(record.author, "backend");
    assertEquals(record.saved_transaction_ids, [SAVED_ID]);
    assertEquals(outcome.assistantRows[0].content, text);
  },
);

e2e("truth: the confirmation is localized, never English-only", async () => {
  for (const language of ["ja", "de", "fr", "ru", "zh_TW", "ur"]) {
    const outcome = await appTurn({
      model: [SAVE_CALL],
      verifier: [],
      language,
    });
    const text = String(outcome.reply.text);
    assert(text.startsWith(botMessage("actionCompleted", language)), language);
    assert(saved(text), language);
    assertEquals(outcome.verifierPrompts.length, 0, language);
  }
  const telegramOutcome = await telegramTurn({
    model: [SAVE_CALL],
    verifier: [],
    language: "ko",
  });
  assertEquals(telegramOutcome.telegramMessages.length, 1);
  assert(
    telegramOutcome.telegramMessages[0].startsWith(
      botMessage("actionCompleted", "ko"),
    ),
  );
  assert(saved(telegramOutcome.telegramMessages[0]));
  const webhookOutcome = await webhookTurn({
    model: [SAVE_CALL],
    verifier: [],
    language: "it",
  });
  assert(
    webhookOutcome.whatsappMessages[0].startsWith(
      botMessage("actionCompleted", "it"),
    ),
  );
});

e2e(
  "truth: when the save is not the whole answer, the model replies and code still adds the receipt",
  async () => {
    const outcome = await appTurn({
      model: [
        {
          calls: [
            {
              name: "add_transaction",
              args: { ...SAVE_ARGS, request_coverage: "more_requested" },
            },
          ],
        },
        { text: "Guardado. Este mes llevas 40 € en supermercado." },
      ],
      verifier: [{ action: true }],
    });
    assertEquals(outcome.modelPrompts.length, 2);
    assertEquals(outcome.verifierPrompts.length, 1);
    assert(String(outcome.reply.text).startsWith("Guardado."));
    assert(saved(String(outcome.reply.text)));
  },
);

// ------------------------------------------------ claims nothing backs up

e2e(
  "truth: a model that claims a save without calling a tool is never delivered",
  async () => {
    for (const run of [
      (turn: Turn) =>
        appTurn(turn).then((o) => [String(o.reply.text), o] as const),
      (turn: Turn) =>
        webhookTurn(turn).then(
          (o) => [o.whatsappMessages.join("\n"), o] as const,
        ),
      (turn: Turn) =>
        telegramTurn(turn).then(
          (o) => [o.telegramMessages.join("\n"), o] as const,
        ),
    ]) {
      const [text, outcome] = await run({
        // The model insists, even after the backend's correction.
        model: [{ text: FALSE_CLAIM }, { text: FALSE_CLAIM }],
        verifier: [{ action: true }],
      });
      assertEquals(outcome.saveCalls.length, 0);
      assert(!text.includes("registrado"), text);
      assert(!saved(text), text);
      assertEquals(groundingOf(outcome.assistantRows[0]).replaced, true);
    }
  },
);

e2e(
  "truth: a save refused for invalid arguments is in the ledger and in the reply",
  async () => {
    const outcome = await appTurn({
      userText: "almuerzo 20 dinares",
      model: [
        {
          calls: [
            {
              name: "add_transaction",
              // The model says a currency was named and gives none.
              args: {
                ...SAVE_ARGS,
                currency: undefined,
                currency_source: "unresolved",
              },
            },
          ],
        },
        { text: "¿En qué moneda fue el almuerzo?" },
      ],
      verifier: [{}],
    });
    // Nothing reached the persistence function.
    assertEquals(outcome.saveCalls.length, 0);
    assertEquals(operationsOf(outcome.assistantRows[0]), [
      "add_transaction:failed",
    ]);
    const text = String(outcome.reply.text);
    assert(text.startsWith("¿En qué moneda"));
    assert(text.includes(botMessage("saveNotConfirmed", "es")));
    assert(!saved(text));
    assertEquals(outcome.reply.turn?.status, "failed");
    // The model was told why, as a tool response for exactly that call.
    assertEquals(outcome.modelPrompts.length, 2);
  },
);

for (const [name, reply] of [
  [
    "the backend rejects the transaction",
    {
      status: 400,
      body: {
        success: false,
        error: "Invalid category",
        code: "VALIDATION_ERROR",
      },
    },
  ],
  [
    "a 200 response carries a failed business result",
    { status: 200, body: { success: false, error: "Invalid category" } },
  ],
] as const) {
  e2e(`truth: ${name} and the model still claims success`, async () => {
    const outcome = await appTurn({
      saveExpense: reply,
      model: [SAVE_CALL, { text: FALSE_CLAIM }, { text: FALSE_CLAIM }],
      verifier: [{ action: true }],
    });
    // A certain rejection is not retried.
    assertEquals(outcome.saveCalls.length, 1);
    const text = String(outcome.reply.text);
    assert(!text.includes("registrado"), text);
    assert(!saved(text), text);
    assertEquals(operationsOf(outcome.assistantRows[0]), [
      "add_transaction:failed",
    ]);
    assertEquals(outcome.reply.turn?.status, "failed");
    assertEquals(outcome.reply.turn?.saved_transactions.length, 0);
  });
}

// --------------------------------------------- uncertain outcomes, reconciled

e2e(
  "truth: a save whose outcome is unknown is reported as unconfirmed by the backend, with no model text",
  async () => {
    const outcome = await appTurn({
      // The database is failing: no answer on either attempt.
      saveExpense: { status: 500, body: { message: "database unavailable" } },
      model: [SAVE_CALL],
      verifier: [],
    });
    assertEquals(outcome.saveCalls.length, 2);
    assertEquals(
      outcome.saveCalls[0].idempotencyKey,
      outcome.saveCalls[1].idempotencyKey,
    );
    // No model wrote the reply and none was asked to.
    assertEquals(outcome.modelPrompts.length, 1);
    assertEquals(outcome.verifierPrompts.length, 0);
    assertEquals(outcome.reply.text, botMessage("outcomeUnconfirmed", "es"));
    assertEquals(outcome.reply.turn?.status, "unknown");
  },
);

e2e(
  "truth: a save that timed out after it was stored is found again, not saved twice",
  async () => {
    const outcome = await appTurn({
      saveExpense: [
        { status: 504, body: { message: "upstream timeout" } },
        {
          status: 200,
          body: { success: true, data: SAVED_ROW, duplicate: true },
        },
      ],
      model: [SAVE_CALL],
      verifier: [],
    });
    assertEquals(outcome.saveCalls.length, 2);
    assertEquals(
      outcome.saveCalls[0].idempotencyKey,
      outcome.saveCalls[1].idempotencyKey,
    );
    const text = String(outcome.reply.text);
    assert(text.startsWith(botMessage("actionCompleted", "es")));
    assertEquals(text.split(RECEIPT).length - 1, 1);
    assertEquals(outcome.reply.turn?.saved_transactions.length, 1);
  },
);

e2e(
  "truth: a save followed by a model failure is still confirmed, and never asks for a retry",
  async () => {
    const outcome = await appTurn({
      model: [
        {
          calls: [
            {
              name: "add_transaction",
              args: { ...SAVE_ARGS, request_coverage: "more_requested" },
            },
          ],
        },
        // The provider fails on every model when the reply is requested.
        { status: 503 },
        { status: 503 },
        { status: 503 },
        { status: 503 },
      ],
      verifier: [{}],
    });
    assertEquals(outcome.saveCalls.length, 1);
    const text = String(outcome.reply.text);
    assert(text.startsWith(botMessage("actionCompleted", "es")), text);
    assert(saved(text));
  },
);

// ------------------------------------------------------ calls that never ran

e2e(
  "truth: a save the model asked for after the tool limit never ran, and the user is told so",
  async () => {
    const refused = {
      calls: [
        {
          name: "add_transaction",
          args: {
            ...SAVE_ARGS,
            currency: undefined,
            currency_source: "unresolved",
          },
        },
      ],
    };
    const outcome = await appTurn({
      // Three rounds are refused before execution; the fourth is never run.
      model: [refused, refused, refused, SAVE_CALL],
      verifier: [{}],
    });
    assertEquals(outcome.saveCalls.length, 0);
    const text = String(outcome.reply.text);
    assert(!saved(text), text);
    assert(text.includes(botMessage("saveNotConfirmed", "es")), text);
    const operations = (groundingOf(outcome.assistantRows[0]).operations ??
      []) as Json[];
    assertEquals(
      operations.map((item) => item.state),
      ["failed", "failed", "failed", "not_executed"],
    );
  },
);

// ----------------------------------------------------------- partial success

e2e(
  "truth: a batch that stored one of two transactions says exactly that, whatever the model writes",
  async () => {
    const batchCall = {
      calls: [
        {
          name: "add_transactions_batch",
          args: {
            transactions: [
              SAVE_ARGS,
              { ...SAVE_ARGS, amount: 9.99, merchant: "Otro" },
            ],
          },
        },
      ],
    };
    const saveBatch = {
      status: 200,
      body: {
        success: false,
        results: [
          {
            id: SAVED_ID,
            index: 0,
            type: "expense",
            success: true,
            data: SAVED_ROW,
          },
          {
            id: "",
            index: 1,
            type: "expense",
            success: false,
            error: "Invalid category",
          },
        ],
        summary: { total: 2, succeeded: 1, failed: 1 },
      },
    };
    for (const verifier of [
      // The verifier catches the overclaim: the reply is replaced.
      [{ action: true, consistent: false }],
      // The verifier misses it: the code-authored lines still state it.
      [{ action: true }],
    ]) {
      const outcome = await appTurn({
        saveBatch,
        model: [
          batchCall,
          { text: "He guardado las dos compras." },
          { text: "He guardado las dos compras." },
        ],
        verifier,
      });
      assertEquals(outcome.batchCalls.length, 1);
      const rows = (outcome.batchCalls[0].transactions ?? []) as Json[];
      // Each row carries its own operation key.
      assertEquals(new Set(rows.map((row) => row.idempotencyKey)).size, 2);
      const text = String(outcome.reply.text);
      assertEquals(text.split(RECEIPT).length - 1, 1, text);
      assert(text.includes(botMessage("someNotSaved", "es", 1)), text);
      assertEquals(outcome.reply.turn?.status, "partially_persisted");
      assertEquals(outcome.reply.turn?.not_saved_count, 1);
    }
  },
);

// ------------------------------------------------- deliveries that repeat

e2e("truth: a webhook delivered twice runs the turn once", async () => {
  const idempotency = new Map<string, Json>();
  const sid = newSid();
  const first = await webhookTurn(
    { model: [SAVE_CALL], verifier: [], idempotency },
    sid,
  );
  assertEquals(first.saveCalls.length, 1);
  assert(saved(first.whatsappMessages.join("\n")));
  // The same message again: no model call, no save, no second reply.
  const second = await webhookTurn(
    { model: [], verifier: [], idempotency },
    sid,
  );
  assertEquals(second.modelPrompts.length, 0);
  assertEquals(second.saveCalls.length, 0);
  assertEquals(second.whatsappMessages.length, 0);
});

e2e(
  "truth: a turn whose reply could not be delivered is resent, not run again",
  async () => {
    const sid = newSid();
    const reply = `${botMessage("actionCompleted", "es")}\n\n${RECEIPT} 1,45 € · Baluard`;
    const idempotency = new Map<string, Json>([
      [
        `twilio_whatsapp:${sid}`,
        {
          key: `twilio_whatsapp:${sid}`,
          result: {
            status: "failed",
            delivery: "api",
            turn_completed: true,
            response_text: reply,
          },
        },
      ],
    ]);
    const outcome = await webhookTurn(
      { model: [], verifier: [], idempotency },
      sid,
    );
    assertEquals(outcome.modelPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
    assertEquals(outcome.whatsappMessages, [reply]);
    assertEquals(
      (idempotency.get(`twilio_whatsapp:${sid}`)?.result as Json).status,
      "done",
    );
  },
);

e2e(
  "truth: a turn that failed midway and is run again cannot store its transaction twice",
  async () => {
    const sid = newSid();
    const key = `twilio_whatsapp:${sid}`;
    const failed = () => ({
      key,
      result: { status: "failed", response_text: "processing_failed" },
    });
    const idempotency = new Map<string, Json>([[key, failed()]]);
    const first = await webhookTurn(
      { model: [SAVE_CALL], verifier: [], idempotency },
      sid,
    );
    idempotency.set(key, failed());
    const second = await webhookTurn(
      { model: [SAVE_CALL], verifier: [], idempotency },
      sid,
    );
    // Both runs present the same operation key, so the persistence function
    // stores one transaction and returns it to the second run.
    assertEquals(first.saveCalls.length, 1);
    assertEquals(second.saveCalls.length, 1);
    assertEquals(
      first.saveCalls[0].idempotencyKey,
      second.saveCalls[0].idempotencyKey,
    );
    // A different message is a different transaction.
    const other = await webhookTurn({ model: [SAVE_CALL], verifier: [] });
    assert(
      other.saveCalls[0].idempotencyKey !== first.saveCalls[0].idempotencyKey,
    );
  },
);

e2e(
  "truth: a Telegram update seen before never sends an internal marker or runs again",
  async () => {
    const messageId = nextTelegramMessage++;
    const key = `telegram:424242:${messageId}`;
    const idempotency = new Map<string, Json>([
      [
        key,
        {
          key,
          result: { status: "failed", response_text: "processing_failed" },
        },
      ],
    ]);
    const outcome = await telegramTurn(
      { model: [], verifier: [], idempotency },
      messageId,
    );
    assertEquals(outcome.telegramMessages, []);
    assertEquals(outcome.modelPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
  },
);

e2e(
  "truth: the same in-app message sent twice at once runs once, and a later retry is replayed",
  async () => {
    const idempotency = new Map<string, Json>();
    const body = { message: USER_TEXT, client_message_id: "msg-7f3a" };
    const scenario: Scenario = {
      model: [SAVE_CALL, SAVE_CALL],
      verifier: [],
      idempotency,
      saveDeduplicatesByKey: true,
    };
    const replies: Array<AppReply & { pending?: boolean }> = [];
    const outcome = await withBotBackend(scenario, async () => {
      replies.push(...(await Promise.all([postApp(body), postApp(body)])));
    });
    // One request runs the turn. The other is told it is still pending and
    // runs nothing: one model call, one save.
    assertEquals(outcome.modelPrompts.length, 1);
    assertEquals(outcome.saveCalls.length, 1);
    const ran = replies.filter((reply) => !reply.pending);
    const waiting = replies.filter((reply) => reply.pending);
    assertEquals([ran.length, waiting.length], [1, 1]);
    assertEquals(
      ran[0].turn?.saved_transactions.map((fact) => fact.id),
      [SAVED_ID],
    );
    assertEquals(String(ran[0].text).split(RECEIPT).length - 1, 1);
    assertEquals(waiting[0].turn, null);
    // A retry after the answer was produced gets that answer back.
    const retry = await withBotBackend(
      { model: [], verifier: [], idempotency },
      async () => {
        replies.push(await postApp(body));
      },
    );
    assertEquals(retry.modelPrompts.length, 0);
    assertEquals(retry.saveCalls.length, 0);
    assertEquals(replies[2].replayed, true);
    assertEquals(replies[2].text, ran[0].text);
    assertEquals(replies[2].turn, ran[0].turn);
  },
);

// ------------------------------------------- stale history and invented data

e2e(
  "truth: an earlier confirmation in the conversation is not evidence for this message",
  async () => {
    const outcome = await appTurn({
      userText: "¿Guardaste el taxi de ayer?",
      history: [
        { role: "user", content: USER_TEXT },
        {
          role: "assistant",
          content: `${FALSE_CLAIM}\n\n${RECEIPT} 1,45 € · Baluard`,
        },
      ],
      // The model answers from the old message without looking anything up.
      model: [
        { text: "Sí, el taxi de ayer está guardado." },
        { text: "Sí, está guardado." },
      ],
      verifier: [{ record: true }],
    });
    const text = String(outcome.reply.text);
    assert(!text.includes("guardado"), text);
    assert(!saved(text));
    assertEquals(outcome.financeCalls.length, 0);
    assertEquals(groundingOf(outcome.assistantRows[0]).replaced, true);
    assertEquals(outcome.reply.turn?.status, "no_change");
  },
);

e2e(
  "truth: balances and histories the model invents without a lookup are never delivered",
  async () => {
    for (const invented of [
      "Tu saldo en la cartera principal es de 1.234,56 €.",
      "Este mes gastaste 812 € en 23 transacciones: Mercadona 54 €, Repsol 60 €…",
      "Tu presupuesto de comida tiene 37 € restantes.",
    ]) {
      const outcome = await telegramTurn({
        userText: "¿Cómo voy este mes?",
        model: [{ text: invented }, { text: invented }],
        verifier: [{ record: true }],
      });
      const text = outcome.telegramMessages.join("\n");
      assert(!text.includes("€"), text);
      assertEquals(groundingOf(outcome.assistantRows[0]).replaced, true);
    }
  },
);
