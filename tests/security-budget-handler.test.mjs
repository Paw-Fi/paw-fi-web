import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assistantHeaders,
  CONVERSATION_ID,
  createScriptedClient,
  internalHeaders,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// get-budget returns spending totals computed from a user's transactions, and
// set-budget writes a budget. Both used to act for whichever user or phone the
// body named, without authentication. These run the real handlers.

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const GUEST = "77777777-7777-4777-8777-777777777777";
const TOKEN = "user-token";
const VICTIM_PHONE = "+15550000999";

const CONTACTS = [
  { id: "contact-user", user_id: USER, phone_e164: "+15550000111", preferred_currency: "USD" },
  { id: "contact-victim", user_id: VICTIM, phone_e164: VICTIM_PHONE, preferred_currency: "USD" },
  { id: "guest-contact", user_id: GUEST, phone_e164: `gpt:${CONVERSATION_ID}`, preferred_currency: "USD" },
];

async function budget(name) {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts") {
        const match = CONTACTS.filter((c) =>
          Object.entries(q.filters).every(([key, value]) => c[key] === value)
        );
        if (q.terminal === "list") return { data: match, error: null };
        return { data: match[0] ?? null, error: match[0] ? null : { code: "PGRST116" } };
      }
      if (q.table === "daily_budgets" && q.operation === "select")
        return {
          data: [{ date: "2026-12-01", amount_cents: 1000, currency: "USD" }],
          error: null,
        };
      return undefined;
    },
  });
  const { send } = await loadHandler(`${name}/index.ts`, { client });
  const body = name === "set-budget" ? { amount: 25 } : {};
  return {
    send: (extra, headers) =>
      send({ date: "2026-12-09", ...body, ...extra }, headers),
    /** Every contact whose budget or spending was read or written. */
    get touchedContacts() {
      return client.queries
        .filter((q) => q.table === "daily_budgets" || q.table === "expenses")
        .map((q) =>
          q.operation === "upsert" ? q.value[0].contact_id : q.filters.contact_id
        );
    },
    get phoneLookups() {
      return client.queries.filter(
        (q) => q.table === "user_contacts" && "phone_e164" in q.filters &&
          q.filters.phone_e164 !== `gpt:${CONVERSATION_ID}`,
      );
    },
  };
}

for (const name of ["get-budget", "set-budget"]) {
  test(`${name}: a request without a session cannot act for a named user or phone`, async () => {
    for (const claim of [{ userId: VICTIM }, { phone: VICTIM_PHONE }]) {
      const f = await budget(name);
      const result = await f.send(claim, {});
      assert.equal(result.status, 401, JSON.stringify(result.body));
      assert.deepEqual(f.touchedContacts, []);
    }
  });

  test(`${name}: a signed-in user cannot name another user`, async () => {
    const f = await budget(name);
    const result = await f.send({ userId: VICTIM }, sessionHeaders(TOKEN));
    assert.equal(result.status, 403);
    assert.deepEqual(f.touchedContacts, []);
  });

  test(`${name}: a signed-in user who sends a phone acts only as themselves`, async () => {
    const f = await budget(name);
    const result = await f.send({ phone: VICTIM_PHONE }, sessionHeaders(TOKEN));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(f.phoneLookups, []);
    assert.ok(f.touchedContacts.length > 0);
    assert.ok(f.touchedContacts.every((id) => id === "contact-user"));
  });

  test(`${name}: a signed-in user still acts on their own budget`, async () => {
    const f = await budget(name);
    const result = await f.send({ userId: USER }, sessionHeaders(TOKEN));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(f.touchedContacts.every((id) => id === "contact-user"));
  });

  test(`${name}: an assistant request naming another user or phone is refused`, async () => {
    for (const claim of [{ userId: VICTIM }, { phone: VICTIM_PHONE }]) {
      const f = await budget(name);
      const result = await f.send(claim, assistantHeaders);
      assert.equal(result.status, 403, JSON.stringify(result.body));
      assert.deepEqual(f.touchedContacts, []);
    }
  });

  test(`${name}: an assistant request acts only as its conversation's guest`, async () => {
    for (const claim of [{}, { userId: GUEST }, { phone: `gpt:${CONVERSATION_ID}` }]) {
      const f = await budget(name);
      const result = await f.send(claim, assistantHeaders);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(f.touchedContacts.length > 0);
      assert.ok(f.touchedContacts.every((id) => id === "guest-contact"));
    }
  });

  test(`${name}: the internal service still acts for the phone it names`, async () => {
    const f = await budget(name);
    const result = await f.send({ phone: VICTIM_PHONE }, internalHeaders);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(f.touchedContacts.every((id) => id === "contact-victim"));
  });
}
