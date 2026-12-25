/// <reference lib="deno.ns" />

// The functions behind the bots' tools run in the bot's own process
// (shared/bot/bot-functions.ts). The real webhook handlers run here, with a
// stand-in for save-expense in that process; the network edge would record a
// request to another function.

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { BOT_FUNCTIONS } from "../shared/bot/bot-functions.ts";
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
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

const SAVE: Scenario = {
  model: [
    { calls: [{ name: "add_transaction", args: SAVE_ARGS }] },
    { reply: { kind: "action_result", text: "Listo." } },
  ],
  verifier: [{ action: true }],
};

const loaded = new Map<string, WebhookHandler>();
async function post(name: string, init: RequestInit): Promise<void> {
  const handler = loaded.get(name) ??
    await loadWebhookHandler(`../${name}/index.ts`);
  loaded.set(name, handler);
  const response = await handler(
    new Request(`https://bot.test.invalid/${name}`, { method: "POST", ...init }),
  );
  assertEquals(response.status, 200);
  await response.text();
}

const channels: Record<string, () => Promise<void>> = {
  telegram: () =>
    post("telegram-ai-bot", {
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: 77001,
        message: {
          message_id: 77001,
          chat: { id: 4242 },
          from: { language_code: "es" },
          text: "Baluard 1,45 €",
        },
      }),
    }),
  whatsapp: () =>
    post("twilio-whatsapp-ai-bot", {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "whatsapp:+34600000000",
        To: "whatsapp:+14150000000",
        Body: "Baluard 1,45 €",
        NumMedia: "0",
        MessageSid: `SM${"77001".padStart(32, "0")}`,
      }).toString(),
    }),
  app: () =>
    post("twilio-whatsapp-ai-bot", {
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-user-jwt",
      },
      body: JSON.stringify({
        client_message_id: crypto.randomUUID(),
        message: "Baluard 1,45 €",
      }),
    }),
};

/** One turn whose save is answered in the process by `answer`. */
async function turn(
  send: () => Promise<void>,
  answer: () => Response,
): Promise<{ outcome: Outcome; saves: Array<{ key: string | null; body: Json }> }> {
  const saves: Array<{ key: string | null; body: Json }> = [];
  const original = BOT_FUNCTIONS["save-expense"];
  BOT_FUNCTIONS["save-expense"] = () =>
    Promise.resolve({
      handler: async (request) => {
        saves.push({
          key: request.headers.get("X-Moneko-Internal-Key"),
          body: await request.json(),
        });
        return answer();
      },
    });
  try {
    return { outcome: await withBotBackend(SAVE, send), saves };
  } finally {
    BOT_FUNCTIONS["save-expense"] = original;
  }
}

for (const [channel, send] of Object.entries(channels)) {
  e2e(`${channel}: a payment is saved in the bot's process, not by a request to another function`, async () => {
    const { outcome, saves } = await turn(send, () =>
      Response.json({ success: true, data: SAVED_ROW }));
    assertEquals(outcome.saveCalls, [], "nothing went over the network");
    assertEquals(saves.length, 1);
    assertEquals(saves[0].key, "test-only-internal-key");
    assertEquals(saves[0].body.userId, USER_ID);
    const assistant = outcome.assistantRows.at(-1);
    assertEquals(operationsOf(assistant), ["add_transaction:succeeded"]);
    assertEquals(groundingOf(assistant).saved_transaction_ids, [SAVED_ID]);
  });
}

e2e("a save in the bot's process that ends with a server error stays an unknown outcome", async () => {
  const { outcome, saves } = await turn(channels.telegram, () =>
    Response.json({ success: false, code: "SERVER_ERROR" }, { status: 500 }));
  assertEquals(outcome.saveCalls, []);
  // As over the network: the save is tried once more under the same key.
  assertEquals(saves.length, 2);
  assertEquals(saves[1].body.idempotencyKey, saves[0].body.idempotencyKey);
  assertEquals(
    (groundingOf(outcome.assistantRows.at(-1)).operations as Json[])[0].state,
    "unknown",
  );
});
