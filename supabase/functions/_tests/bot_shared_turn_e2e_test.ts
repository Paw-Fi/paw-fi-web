/// <reference lib="deno.ns" />

// Telegram, the WhatsApp webhook and the in-app chat run one shared turn
// (shared/bot/bot-turn.ts). These scenarios run the real handlers through
// bot_e2e_harness.ts and check what the channels have in common.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  e2e,
  type Json,
  loadWebhookHandler,
  type Outcome,
  type Scenario,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

let whatsapp: WebhookHandler | null = null;
let telegram: WebhookHandler | null = null;
let nextSid = 12000;
let nextTelegramMessage = 12000;

const USER_TEXT = "hola";
const GREETING: Scenario = {
  model: [{ reply: { kind: "conversation", text: "¡Hola!" } }],
  verifier: [{}],
};

async function appTurn(scenario: Scenario): Promise<{
  outcome: Outcome;
  reply: Json;
}> {
  let reply: Json = {};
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
          message: USER_TEXT,
        }),
      }),
    );
    assertEquals(response.status, 200);
    reply = await response.json();
  });
  return { outcome, reply };
}

async function webhookTurn(scenario: Scenario): Promise<Outcome> {
  return await withBotBackend(scenario, async () => {
    whatsapp ??= await loadWebhookHandler("../twilio-whatsapp-ai-bot/index.ts");
    const response = await whatsapp(
      new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          From: "whatsapp:+34600000000",
          To: "whatsapp:+14150000000",
          Body: USER_TEXT,
          NumMedia: "0",
          MessageSid: `SM${(nextSid++).toString(16).padStart(32, "0")}`,
        }).toString(),
      }),
    );
    assertEquals(response.status, 200);
    await response.text();
  });
}

async function telegramTurn(scenario: Scenario): Promise<Outcome> {
  const messageId = nextTelegramMessage++;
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
          update_id: messageId,
          message: {
            message_id: messageId,
            text: USER_TEXT,
            chat: { id: 424242, type: "private" },
            from: { id: 424242, language_code: "es" },
          },
        }),
      }),
    );
    assertEquals(response.status, 200);
  });
}

const APP_ONLY_EXCLUDED = [
  "get_budget",
  "draft_budget",
  "confirm_budget",
  "set_budget",
  "set_pocket",
  "delete_pocket",
  "set_currency",
  "set_language",
  "manage_recurring",
];

e2e(
  "shared turn: Telegram and WhatsApp offer the same tools; the in-app chat a subset",
  async () => {
    const telegramTools = [
      ...(await telegramTurn(GREETING)).advertisedTools[0],
    ].sort();
    const whatsappTools = [
      ...(await webhookTurn(GREETING)).advertisedTools[0],
    ].sort();
    const appTools = (await appTurn(GREETING)).outcome.advertisedTools[0];

    assertEquals(telegramTools, whatsappTools);
    for (const name of appTools) assert(whatsappTools.includes(name), name);
    for (const name of APP_ONLY_EXCLUDED) {
      assert(whatsappTools.includes(name), name);
      assertEquals(appTools.includes(name), false, name);
    }
  },
);

e2e(
  "shared turn: a tool the channel does not offer is refused and never runs",
  async () => {
    const { outcome } = await appTurn({
      model: [
        { calls: [{ name: "set_language", args: { language: "fr" } }] },
        { reply: { kind: "conversation", text: "No puedo cambiarlo aquí." } },
      ],
      verifier: [{}],
      functions: {
        "update-preferred-language": { status: 200, body: { success: true } },
      },
    });
    // The refusal went back to the model, which answered; no backend
    // function was called on behalf of the undeclared tool.
    assertEquals(outcome.modelPrompts.length, 2);
    assertEquals(outcome.functionCalls.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
  },
);

// Production 2026-12-17: Telegram's tool description asked the model to pass
// the caption with the file, and every captioned receipt was refused with
// "Cannot process multiple input types simultaneously" (analyze-core reads
// one input). The attachment is analyzed; the caption stays in the turn.
e2e(
  "shared turn: a captioned Telegram photo is analyzed as the photo",
  async () => {
    const caption = "almuerzo con Ana";
    const fileId = "AgADphoto-captioned";
    const messageId = nextTelegramMessage++;
    const outcome = await withBotBackend(
      {
        model: [
          {
            calls: [
              {
                name: "analyze_expense",
                args: { text: caption, media: { kind: "image", file_id: fileId } },
              },
            ],
          },
          { reply: { kind: "conversation", text: "Todavía no he guardado nada." } },
        ],
        verifier: [{}],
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
                caption,
                photo: [{ file_id: fileId, width: 1, height: 1 }],
                chat: { id: 424242, type: "private" },
                from: { id: 424242, language_code: "es" },
              },
            }),
          }),
        );
        assertEquals(response.status, 200);
      },
    );
    const withImage = outcome.analysisRequests.filter((request) =>
      request.inlineMimeTypes.includes("image/jpeg")
    );
    assert(withImage.length > 0, "the photo reached the analysis model");
    for (const request of outcome.analysisRequests) {
      for (const text of request.texts) {
        assertEquals(text.includes(caption), false, "caption sent as input");
      }
    }
    for (const prompt of outcome.modelPrompts) {
      assertEquals(prompt.includes("multiple input types"), false);
    }
  },
);
