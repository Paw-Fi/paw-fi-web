/// <reference lib="deno.ns" />

// A failed read of who the sender is, or of their chosen Space, is not an
// answer. Support tickets: verified WhatsApp users were told to verify again
// and their message was dropped whenever the context read failed.

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { botMessage } from "../shared/bot/bot-messages.ts";
import { loadBotPreferredSpaceId } from "../shared/bot/preference-tools.ts";
import { TWILIO_TEMPLATES } from "../shared/twilio-templates.ts";
import {
  e2e,
  type Json,
  loadWebhookHandler,
  type Outcome,
  SAVE_ARGS,
  type Scenario,
  USER_ID,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

let whatsappHandler: WebhookHandler | null = null;
let telegramHandler: WebhookHandler | null = null;
let nextMessageSid = 0x7000;
let nextTelegramMessageId = 7000;

const EXPENSE_TEXT = "Baluard, 1,45 €, 17/11/2026";

interface WebhookOutcome extends Outcome {
  twiml: string;
}

async function runWhatsAppWebhook(
  scenario: Scenario,
  messageSid: string,
): Promise<WebhookOutcome> {
  let twiml = "";
  const outcome = await withBotBackend(scenario, async () => {
    whatsappHandler ??= await loadWebhookHandler(
      "../twilio-whatsapp-ai-bot/index.ts",
    );
    const response = await whatsappHandler(
      new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          From: "whatsapp:+34600000000",
          To: "whatsapp:+14150000000",
          Body: EXPENSE_TEXT,
          NumMedia: "0",
          MessageSid: messageSid,
        }).toString(),
      }),
    );
    assertEquals(response.status, 200);
    twiml = await response.text();
  });
  return { ...outcome, twiml };
}

function newMessageSid(): string {
  return `SM${(nextMessageSid++).toString(16).padStart(32, "0")}`;
}

function claimStatus(store: Map<string, Json>, key: string): unknown {
  return (store.get(key)?.result as Json | undefined)?.status;
}

e2e(
  "whatsapp: a failed context read never tells a verified user to verify and keeps the message retryable",
  async () => {
    const idempotency = new Map<string, Json>();
    const messageSid = newMessageSid();
    const outcome = await runWhatsAppWebhook(
      {
        model: [],
        verifier: [],
        contextLookup: "fails",
        idempotency,
      },
      messageSid,
    );

    assertEquals(outcome.whatsappTemplates, []);
    assert(!outcome.twiml.includes("verif"), outcome.twiml);
    assert(
      outcome.twiml.includes(botMessage("temporaryIssue", "en")),
      outcome.twiml,
    );
    assertEquals(outcome.modelPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
    // Not finished: a redelivery of the same message may take it over.
    assertEquals(
      claimStatus(idempotency, `twilio_whatsapp:${messageSid}`),
      "failed",
    );

    // Once the read works again, the same message is processed and saved.
    const retried = await runWhatsAppWebhook(
      {
        model: [{ calls: [{ name: "add_transaction", args: SAVE_ARGS }] }],
        verifier: [],
        idempotency,
      },
      messageSid,
    );
    assertEquals(retried.saveCalls.length, 1);
    assertEquals(retried.whatsappTemplates, []);
  },
);

e2e(
  "whatsapp: without the choice about AI nothing is sent to it, the user is told and the message stays retryable",
  async () => {
    const idempotency = new Map<string, Json>();
    const messageSid = newMessageSid();
    const outcome = await runWhatsAppWebhook(
      {
        model: [],
        verifier: [],
        failingReads: ["ai_processing_choices"],
        idempotency,
      },
      messageSid,
    );
    assert(
      outcome.twiml.includes(botMessage("temporaryIssue", "es")),
      outcome.twiml,
    );
    assertEquals(outcome.modelPrompts, []);
    assertEquals(outcome.saveCalls, []);
    assertEquals(
      claimStatus(idempotency, `twilio_whatsapp:${messageSid}`),
      "failed",
    );

    const retried = await runWhatsAppWebhook(
      {
        model: [{ calls: [{ name: "add_transaction", args: SAVE_ARGS }] }],
        verifier: [],
        idempotency,
      },
      messageSid,
    );
    assertEquals(retried.saveCalls.length, 1);
  },
);

e2e(
  "whatsapp: a failed verified-link repair is not answered with the verification prompt",
  async () => {
    const idempotency = new Map<string, Json>();
    const messageSid = newMessageSid();
    const outcome = await runWhatsAppWebhook(
      {
        model: [],
        verifier: [],
        contextLookup: "missing",
        failingReads: ["whatsapp_verifications"],
        idempotency,
      },
      messageSid,
    );

    assertEquals(outcome.whatsappTemplates, []);
    assert(!outcome.twiml.includes("verif"), outcome.twiml);
    assertEquals(
      claimStatus(idempotency, `twilio_whatsapp:${messageSid}`),
      "failed",
    );
  },
);

e2e(
  "whatsapp: a number that is not linked still gets the verification prompt",
  async () => {
    const idempotency = new Map<string, Json>();
    const messageSid = newMessageSid();
    const outcome = await runWhatsAppWebhook(
      {
        model: [],
        verifier: [],
        contextLookup: "missing",
        idempotency,
      },
      messageSid,
    );

    assertEquals(outcome.whatsappTemplates, [
      TWILIO_TEMPLATES.VERIFICATION_PROMPT,
    ]);
    assertEquals(
      claimStatus(idempotency, `twilio_whatsapp:${messageSid}`),
      "done",
    );
  },
);

async function runTelegramUpdate(scenario: Scenario): Promise<{
  outcome: Outcome;
  key: string;
}> {
  const messageId = nextTelegramMessageId++;
  const outcome = await withBotBackend(scenario, async () => {
    telegramHandler ??= await loadWebhookHandler("../telegram-ai-bot/index.ts");
    const response = await telegramHandler(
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
            text: EXPENSE_TEXT,
            chat: { id: 434343, type: "private" },
            from: { id: 434343, language_code: "es" },
          },
        }),
      }),
    );
    assertEquals(response.status, 200);
  });
  return { outcome, key: `telegram:434343:${messageId}` };
}

e2e(
  "telegram: a failed context read never tells a linked user to verify",
  async () => {
    const idempotency = new Map<string, Json>();
    const { outcome, key } = await runTelegramUpdate({
      model: [],
      verifier: [],
      contextLookup: "fails",
      idempotency,
    });

    assertEquals(outcome.telegramMessages, [
      botMessage("temporaryIssue", "es"),
    ]);
    assertEquals(outcome.modelPrompts.length, 0);
    assertEquals(claimStatus(idempotency, key), "failed");
  },
);

e2e(
  "telegram: a chat that is not linked still gets the verification prompt",
  async () => {
    const idempotency = new Map<string, Json>();
    const { outcome, key } = await runTelegramUpdate({
      model: [],
      verifier: [],
      contextLookup: "missing",
      idempotency,
    });

    assertEquals(outcome.telegramMessages, [
      botMessage("accountNotVerified", "es"),
    ]);
    assertEquals(claimStatus(idempotency, key), "done");
  },
);

// ------------------------------------------------- preferred Space read

const SPACE_ID = "eeeeeeee-0000-4000-8000-000000000006";
const CONTACT_ID = "aaaaaaaa-0000-4000-8000-000000000002";

type TableReply = { data: unknown; error: unknown };

function preferenceClient(tables: Record<string, TableReply>) {
  const reads: string[] = [];
  const client = {
    from(table: string) {
      reads.push(table);
      const reply = tables[table] ?? { data: null, error: null };
      const query: Record<string, unknown> = {
        select: () => query,
        eq: () => query,
        maybeSingle: () => Promise.resolve(reply),
      };
      return query;
    },
    functions: { invoke: () => Promise.resolve({ data: null, error: null }) },
  };
  return { client, reads };
}

const READ_ERROR = { code: "57014", message: "statement timeout" };

Deno.test(
  "preferred Space: a failed contact read is an error, never Personal",
  async () => {
    const { client } = preferenceClient({
      user_contacts: { data: null, error: READ_ERROR },
    });
    await assertRejects(() =>
      loadBotPreferredSpaceId({
        supabase: client,
        userId: USER_ID,
        contactId: CONTACT_ID,
        spaceMap: new Map(),
      }),
    );
  },
);

Deno.test(
  "preferred Space: a failed Space or membership read is an error, never Personal",
  async () => {
    for (const failing of [
      { households: { data: null, error: READ_ERROR } },
      {
        households: {
          data: { id: SPACE_ID, name: "Casa", owner_id: "someone-else" },
          error: null,
        },
        household_members: { data: null, error: READ_ERROR },
      },
    ]) {
      const { client } = preferenceClient({
        user_contacts: {
          data: { preferred_space_id: SPACE_ID },
          error: null,
        },
        ...failing,
      });
      await assertRejects(() =>
        loadBotPreferredSpaceId({
          supabase: client,
          userId: USER_ID,
          contactId: CONTACT_ID,
          spaceMap: new Map(),
        }),
      );
    }
  },
);

Deno.test("preferred Space: successful reads keep their answers", async () => {
  const load = (tables: Record<string, TableReply>) =>
    loadBotPreferredSpaceId({
      supabase: preferenceClient(tables).client,
      userId: USER_ID,
      contactId: CONTACT_ID,
      spaceMap: new Map(),
    });
  const preferred = {
    user_contacts: { data: { preferred_space_id: SPACE_ID }, error: null },
  };
  // No preference stored.
  assertEquals(await load({}), null);
  // The Space no longer exists, or the user left it.
  assertEquals(
    await load({ ...preferred, households: { data: null, error: null } }),
    null,
  );
  assertEquals(
    await load({
      ...preferred,
      households: {
        data: { id: SPACE_ID, name: "Casa", owner_id: "someone-else" },
        error: null,
      },
      household_members: { data: null, error: null },
    }),
    null,
  );
  // A member's chosen Space.
  assertEquals(
    await load({
      ...preferred,
      households: {
        data: { id: SPACE_ID, name: "Casa", owner_id: "someone-else" },
        error: null,
      },
      household_members: { data: { id: "membership" }, error: null },
    }),
    SPACE_ID,
  );
});

e2e(
  "whatsapp: a failed preferred-Space read never saves into Personal",
  async () => {
    const idempotency = new Map<string, Json>();
    const messageSid = newMessageSid();
    const outcome = await runWhatsAppWebhook(
      {
        model: [{ calls: [{ name: "add_transaction", args: SAVE_ARGS }] }],
        verifier: [],
        failingReads: ["user_contacts"],
        idempotency,
      },
      messageSid,
    );

    assertEquals(outcome.saveCalls.length, 0);
    assertEquals(
      claimStatus(idempotency, `twilio_whatsapp:${messageSid}`),
      "failed",
    );
  },
);

e2e(
  "in-app chat: a failed contact read is retryable and runs nothing",
  async () => {
    let status = 0;
    let reply: Json = {};
    const outcome = await withBotBackend(
      {
        model: [{ calls: [{ name: "add_transaction", args: SAVE_ARGS }] }],
        verifier: [],
        failingReads: ["user_contacts"],
      },
      async () => {
        whatsappHandler ??= await loadWebhookHandler(
          "../twilio-whatsapp-ai-bot/index.ts",
        );
        const response = await whatsappHandler(
          new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer test-user-jwt",
            },
            body: JSON.stringify({
              message: EXPENSE_TEXT,
              client_message_id: crypto.randomUUID(),
            }),
          }),
        );
        status = response.status;
        reply = await response.json();
      },
    );

    assertEquals(status, 503);
    assertEquals(reply.code, "TEMPORARILY_UNAVAILABLE");
    assertEquals(reply.retryable, true);
    assertEquals(outcome.modelPrompts.length, 0);
    assertEquals(outcome.saveCalls.length, 0);
  },
);
