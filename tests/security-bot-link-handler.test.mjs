import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createScriptedClient,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// verify-whatsapp-binding and verify-telegram-binding link a bot chat to the
// signed-in user. A code is issued by the bot to whoever writes to it, so the
// app must be able to show which number or chat a code belongs to before the
// user agrees to link it. These run the real handlers.

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "user-token";
const CODE = "123456";
const PHONE = "+15550004321";
const CHAT_ID = 777000111;
const BOT_TOKEN = "test-bot-token";

const VERIFICATIONS = {
  whatsapp: {
    id: "verification-whatsapp",
    channel: "whatsapp",
    subject: PHONE,
    phone_e164: PHONE,
    verification_code: CODE,
    user_id: null,
    verified: false,
  },
  telegram: {
    id: "verification-telegram",
    channel: "telegram",
    subject: `telegram:${CHAT_ID}`,
    phone_e164: null,
    verification_code: CODE,
    user_id: null,
    verified: false,
  },
};

const ENDPOINTS = {
  whatsapp: "verify-whatsapp-binding",
  telegram: "verify-telegram-binding",
};

/** A bot-link endpoint with one open code for an unlinked number or chat. */
async function botLink(channel, options = {}) {
  const verification = VERIFICATIONS[channel];
  const requests = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table !== "whatsapp_verifications") return undefined;
      const matches = q.filters.channel === channel &&
        q.filters.verification_code === CODE &&
        // The WhatsApp lookup asks for the caller's own codes first.
        q.filters.user_id !== USER;
      if (q.operation === "update") {
        return { data: { ...verification, ...q.value }, error: null };
      }
      if (q.terminal === "list") {
        return { data: matches ? [verification] : [], error: null };
      }
      return matches
        ? { data: verification, error: null }
        : { data: null, error: { code: "PGRST116" } };
    },
  });
  const { send } = await loadHandler(`${ENDPOINTS[channel]}/index.ts`, {
    client,
    env: { TELEGRAM_BOT_TOKEN: BOT_TOKEN },
    fetch: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      if (options.telegramDown) return new Response("{}", { status: 500 });
      const chat = options.chat ??
        { id: CHAT_ID, type: "private", first_name: "Ada", last_name: "Lovelace", username: "ada_l" };
      return new Response(JSON.stringify({ ok: true, result: chat }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return {
    send,
    requests,
    /** Every change the endpoint made in the database. */
    get writes() {
      return client.queries
        .filter((q) => q.operation !== "select")
        .map((q) => `${q.operation} ${q.table}`);
    },
    get queries() {
      return client.queries;
    },
  };
}

for (const channel of ["whatsapp", "telegram"]) {
  const name = ENDPOINTS[channel];

  test(`${name}: a request without a signed-in user is refused`, async () => {
    for (const headers of [{}, sessionHeaders("not-a-session")]) {
      for (const body of [{ code: CODE }, { code: CODE, preview: true }]) {
        const f = await botLink(channel);
        const result = await f.send(body, headers);
        assert.equal(result.status, 401, JSON.stringify(result.body));
        assert.deepEqual(f.queries, []);
        assert.deepEqual(f.requests, []);
      }
    }
  });
}

test("verify-whatsapp-binding: a preview names the last digits and links nothing", async () => {
  const f = await botLink("whatsapp");
  const result = await f.send({ code: CODE, preview: true }, sessionHeaders(TOKEN));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { preview: true, phoneLastDigits: "4321" });
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.requests, []);
});

test("verify-telegram-binding: a preview names the chat and links nothing", async () => {
  const f = await botLink("telegram");
  const result = await f.send({ code: CODE, preview: true }, sessionHeaders(TOKEN));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { preview: true, chatName: "Ada Lovelace" });
  assert.deepEqual(f.writes, []);
  // The only request asks Telegram for the chat; no message is sent to it.
  assert.deepEqual(f.requests, [{
    url: `https://api.telegram.org/bot${BOT_TOKEN}/getChat`,
    body: { chat_id: CHAT_ID },
  }]);
});

test("verify-telegram-binding: a group chat is named by its title", async () => {
  const f = await botLink("telegram", {
    chat: { id: CHAT_ID, type: "group", title: "Flat 12" },
  });
  const result = await f.send({ code: CODE, preview: true }, sessionHeaders(TOKEN));
  assert.deepEqual(result.body, { preview: true, chatName: "Flat 12" });
});

test("verify-telegram-binding: a preview fails when Telegram cannot name the chat", async () => {
  const f = await botLink("telegram", { telegramDown: true });
  const result = await f.send({ code: CODE, preview: true }, sessionHeaders(TOKEN));
  assert.equal(result.status, 502, JSON.stringify(result.body));
  assert.equal(result.body.preview, undefined);
  assert.deepEqual(f.writes, []);
});

for (const channel of ["whatsapp", "telegram"]) {
  const name = ENDPOINTS[channel];

  test(`${name}: a preview of a wrong code is refused like a wrong code`, async () => {
    const f = await botLink(channel);
    const result = await f.send({ code: "654321", preview: true }, sessionHeaders(TOKEN));
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.preview, undefined);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.requests, []);
  });

  test(`${name}: without preview the code still links`, async () => {
    const f = await botLink(channel);
    const result = await f.send({ code: CODE }, sessionHeaders(TOKEN));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.success, true);
    assert.equal(f.writes[0], "update whatsapp_verifications");
    assert.ok(f.writes.includes("upsert user_contacts"), f.writes.join(", "));
  });
}
