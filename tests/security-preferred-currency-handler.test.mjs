import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createScriptedClient,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// update-preferred-currency writes a user's contact row with the service
// role. Without a login token it used to act for whichever user or phone the
// body named: it could change a stranger's currency and even rewrite the
// phone number the WhatsApp bot knows them by. This runs the real handler.

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const TOKEN = "user-token";
const VICTIM_PHONE = "+15550000999";
const OTHER_PHONE = "+15550000123";
const API_KEY = { apikey: "test-anon-key" };

async function preferredCurrency() {
  const contacts = [
    { id: "contact-user", user_id: USER, phone_e164: null, preferred_currency: "USD" },
    { id: "contact-victim", user_id: VICTIM, phone_e164: VICTIM_PHONE, preferred_currency: "USD" },
  ];
  const matching = (q) =>
    contacts.filter((c) =>
      Object.entries(q.filters).every(([key, value]) => c[key] === value)
    );
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table !== "user_contacts") return undefined;
      if (q.operation === "update") {
        for (const contact of matching(q)) Object.assign(contact, q.value);
        return { data: null, error: null };
      }
      if (q.operation === "upsert") {
        // On conflict (user_id): the user's row takes the new values.
        const row = contacts.find((c) => c.user_id === q.value.user_id) ??
          contacts[contacts.push({ id: `contact-${contacts.length}` }) - 1];
        Object.assign(row, q.value);
        return { data: { id: row.id }, error: null };
      }
      return { data: matching(q), error: null };
    },
  });
  const { send } = await loadHandler("update-preferred-currency/index.ts", { client });
  return {
    send,
    contact: (userId) => {
      const { updated_at: _, ...rest } = contacts.find((c) => c.user_id === userId);
      return rest;
    },
    get queries() {
      return client.queries;
    },
  };
}

const victimBefore = {
  id: "contact-victim",
  user_id: VICTIM,
  phone_e164: VICTIM_PHONE,
  preferred_currency: "USD",
};

test("update-preferred-currency: a request without a login token changes nothing", async () => {
  const claims = [
    { userId: VICTIM, currency: "EUR" },
    { phone: VICTIM_PHONE, currency: "EUR" },
    // No contact has this number, so the user's row would take it.
    { userId: VICTIM, phone: OTHER_PHONE, currency: "EUR" },
  ];
  for (const headers of [{}, API_KEY, { ...API_KEY, Authorization: "Basic abc" }]) {
    for (const claim of claims) {
      const f = await preferredCurrency();
      const result = await f.send(claim, headers);
      assert.equal(result.status, 401, `${JSON.stringify(claim)} ${JSON.stringify(result.body)}`);
      assert.deepEqual(f.contact(VICTIM), victimBefore);
      assert.deepEqual(f.queries, []);
    }
  }
});

test("update-preferred-currency: an invalid login token is refused", async () => {
  const f = await preferredCurrency();
  const result = await f.send({ userId: VICTIM, currency: "EUR" }, sessionHeaders("not-a-session"));
  assert.equal(result.status, 401, JSON.stringify(result.body));
  assert.deepEqual(f.contact(VICTIM), victimBefore);
  assert.deepEqual(f.queries, []);
});

test("update-preferred-currency: a signed-in user cannot name another user", async () => {
  const f = await preferredCurrency();
  const result = await f.send({ userId: VICTIM, currency: "EUR" }, sessionHeaders(TOKEN));
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.deepEqual(f.contact(VICTIM), victimBefore);
});

test("update-preferred-currency: a signed-in user changes their own currency, as the apps send it", async () => {
  for (const body of [{ userId: USER, currency: "EUR" }, { currency: "EUR" }]) {
    const f = await preferredCurrency();
    const result = await f.send(body, sessionHeaders(TOKEN));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body, {
      ok: true,
      results: { contactId: "contact-user", preferredCurrency: "EUR" },
    });
    assert.equal(f.contact(USER).preferred_currency, "EUR");
    assert.deepEqual(f.contact(VICTIM), victimBefore);
  }
});

test("update-preferred-currency: a phone in a signed-in user's request reaches no contact", async () => {
  for (const phone of [VICTIM_PHONE, OTHER_PHONE]) {
    const f = await preferredCurrency();
    const result = await f.send({ phone, currency: "EUR" }, sessionHeaders(TOKEN));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(f.contact(USER), {
      id: "contact-user",
      user_id: USER,
      phone_e164: null,
      preferred_currency: "EUR",
    });
    assert.deepEqual(f.contact(VICTIM), victimBefore);
    assert.ok(f.queries.every((q) => !("phone_e164" in q.filters)));
  }
});
