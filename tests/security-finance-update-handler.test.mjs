import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  createScriptedClient,
  INTERNAL_KEY,
  internalHeaders,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// finance-update writes expenses into whichever account the body names by
// user id or phone. It, process-expenses (which calls it) and the WhatsApp
// fallback webhook (which calls it with the sender's phone) used to accept
// anyone. These run the real handlers; the AI model is scripted.

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const TOKEN = "user-token";
const VICTIM_PHONE = "+15550000999";

const CONTACTS = [
  { id: "contact-user", user_id: USER, phone_e164: "+15550000111", preferred_currency: "USD" },
  { id: "contact-victim", user_id: VICTIM, phone_e164: VICTIM_PHONE, preferred_currency: "USD" },
];

function scriptedModel(calls, answer) {
  return {
    GoogleGenerativeAI: class {
      getGenerativeModel() {
        return {
          async generateContent(request) {
            calls.push(request);
            return { response: answer };
          },
        };
      }
    },
  };
}

// ── finance-update ───────────────────────────────────────────────────────────

async function financeUpdate() {
  const modelCalls = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts" && q.operation === "select") {
        const match = CONTACTS.filter((c) =>
          Object.entries(q.filters).every(([key, value]) => c[key] === value)
        );
        return { data: match, error: null };
      }
      if (q.table === "expenses" && q.operation === "insert")
        return { data: structuredClone(q.value), error: null };
      return undefined;
    },
  });
  const { send } = await loadHandler("finance-update/index.ts", {
    client,
    env: { GEMINI_API_KEY: "test-gemini-key" },
    externals: {
      "@google/generative-ai": scriptedModel(modelCalls, {
        text: () =>
          JSON.stringify({
            actions: { add_expenses: [{ amount: 12.5, category: "food" }] },
            reply: "Saved.",
          }),
      }),
      "https://esm.sh/partial-json@0.1.7": { parse: (text) => JSON.parse(text) },
    },
  });
  return {
    send: (claim, headers) =>
      send({ text: "lunch 12.50", date: "2026-12-09", ...claim }, headers),
    modelCalls,
    get inserted() {
      return client.queries
        .filter((q) => q.table === "expenses" && q.operation === "insert")
        .flatMap((q) => q.value);
    },
  };
}

test("finance-update: a request without a session cannot write into a named account", async () => {
  for (const claim of [{ phone: VICTIM_PHONE }, { userId: VICTIM }]) {
    for (const headers of [{}, sessionHeaders("forged-token")]) {
      const f = await financeUpdate();
      const result = await f.send(claim, headers);
      assert.equal(result.status, 401, JSON.stringify(result.body));
      assert.deepEqual(f.inserted, []);
      assert.equal(f.modelCalls.length, 0);
    }
  }
});

test("finance-update: a signed-in user cannot name another user", async () => {
  const f = await financeUpdate();
  const result = await f.send({ userId: VICTIM }, sessionHeaders(TOKEN));
  assert.equal(result.status, 403);
  assert.deepEqual(f.inserted, []);
});

test("finance-update: a signed-in user who sends another phone writes only into their own account", async () => {
  const f = await financeUpdate();
  const result = await f.send({ phone: VICTIM_PHONE }, sessionHeaders(TOKEN));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.inserted.length, 1);
  assert.equal(f.inserted[0].user_id, USER);
  assert.equal(f.inserted[0].contact_id, "contact-user");
});

test("finance-update: the internal service still writes for the phone it names", async () => {
  const f = await financeUpdate();
  const result = await f.send({ phone: VICTIM_PHONE }, internalHeaders);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.inserted.length, 1);
  assert.equal(f.inserted[0].user_id, VICTIM);
  assert.equal(f.inserted[0].contact_id, "contact-victim");
});

// ── process-expenses ─────────────────────────────────────────────────────────

async function processExpenses() {
  const modelCalls = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    invoke: () => ({ data: { reply: "Saved." }, error: null }),
  });
  const { send } = await loadHandler("process-expenses/index.ts", {
    client,
    env: { GEMINI_API_KEY: "test-gemini-key" },
    externals: {
      // No tool call: the processor hands the text to finance-update.
      "@google/generative-ai": scriptedModel(modelCalls, {
        functionCalls: () => undefined,
        text: () => "",
      }),
    },
  });
  return {
    send: (claim, headers) =>
      send({ text: "lunch 12.50", date: "2026-12-09", currency: "USD", ...claim }, headers),
    modelCalls,
    invokes: client.invokes,
  };
}

test("process-expenses: a request without a session cannot write for a named phone or user", async () => {
  for (const claim of [{ phone: VICTIM_PHONE }, { userId: VICTIM }]) {
    const f = await processExpenses();
    const result = await f.send(claim, {});
    assert.equal(result.status, 401, JSON.stringify(result.body));
    assert.deepEqual(f.invokes, []);
    assert.equal(f.modelCalls.length, 0);
  }
});

test("process-expenses: a signed-in user cannot name another user", async () => {
  const f = await processExpenses();
  const result = await f.send({ userId: VICTIM }, sessionHeaders(TOKEN));
  assert.equal(result.status, 403);
  assert.deepEqual(f.invokes, []);
});

test("process-expenses: the app's request (session plus a phone) writes only for the signed-in user", async () => {
  const f = await processExpenses();
  const result = await f.send({ phone: VICTIM_PHONE }, sessionHeaders(TOKEN));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.invokes.length, 1);
  const [call] = f.invokes;
  assert.equal(call.name, "finance-update");
  assert.equal(call.body.userId, USER);
  assert.equal(call.body.phone, undefined);
  assert.equal(call.headers["X-Moneko-Internal-Key"], INTERNAL_KEY);
});

test("process-expenses: the internal service still names the phone it acts for", async () => {
  const f = await processExpenses();
  const result = await f.send({ phone: VICTIM_PHONE }, internalHeaders);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.invokes[0].body.phone, VICTIM_PHONE);
  assert.equal(f.invokes[0].headers["X-Moneko-Internal-Key"], INTERNAL_KEY);
});

// ── twilio-whatsapp-fallback ─────────────────────────────────────────────────

const WEBHOOK_URL = "https://example.invalid/functions/v1/twilio-whatsapp-fallback";
const AUTH_TOKEN = "test-twilio-token";

function signLegacy(params) {
  const base = WEBHOOK_URL +
    [...params.keys()].sort().map((key) => key + params.get(key)).join("");
  return createHmac("sha1", AUTH_TOKEN).update(base).digest("base64");
}

async function fallback(env = {}) {
  const client = createScriptedClient({
    invoke: () => ({ data: { reply: "Saved." }, error: null }),
  });
  const { send } = await loadHandler("twilio-whatsapp-fallback/index.ts", {
    client,
    env: {
      TWILIO_AUTH_TOKEN: AUTH_TOKEN,
      TWILIO_FALLBACK_WEBHOOK_URL: WEBHOOK_URL,
      ...env,
    },
  });
  const params = new URLSearchParams({
    From: `whatsapp:${VICTIM_PHONE}`,
    Body: "lunch 12.50",
  });
  return {
    params,
    invokes: client.invokes,
    send: (headers) =>
      send(params.toString(), {
        "Content-Type": "application/x-www-form-urlencoded",
        ...headers,
      }),
  };
}

test("twilio-whatsapp-fallback: a forged or unsigned message writes nothing", async () => {
  for (const [env, headers] of [
    [{}, {}],
    [{}, { "X-Twilio-Signature": "forged" }],
    [{}, { "X-Twilio-Webhook-SHA256": "forged" }],
    // Without a configured token nothing can be verified, so nothing is written.
    [{ TWILIO_AUTH_TOKEN: "" }, { "X-Twilio-Signature": "forged" }],
  ]) {
    const f = await fallback(env);
    const result = await f.send(headers);
    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.deepEqual(f.invokes, []);
  }
});

test("twilio-whatsapp-fallback: a message signed by Twilio is still recorded through the internal service", async () => {
  const legacy = await fallback();
  const signed = await legacy.send({ "X-Twilio-Signature": signLegacy(legacy.params) });
  assert.equal(signed.status, 200);
  assert.equal(legacy.invokes.length, 1);
  assert.equal(legacy.invokes[0].body.phone, VICTIM_PHONE);
  assert.equal(legacy.invokes[0].headers["X-Moneko-Internal-Key"], INTERNAL_KEY);

  const modern = await fallback();
  const sha256 = createHmac("sha256", AUTH_TOKEN)
    .update(WEBHOOK_URL + modern.params.toString())
    .digest("base64");
  const result = await modern.send({ "X-Twilio-Webhook-SHA256": sha256 });
  assert.equal(result.status, 200);
  assert.equal(modern.invokes.length, 1);
});

test("twilio-whatsapp-fallback: the explicit skip switch keeps working", async () => {
  const f = await fallback({ TWILIO_SKIP_SIGNATURE: "true" });
  const result = await f.send({});
  assert.equal(result.status, 200);
  assert.equal(f.invokes.length, 1);
});
