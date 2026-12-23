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

// save-expense and save-income store the first saved currency as the user's
// preferred one. A currency nobody chose (`currencyIsFallback`) is never
// stored as a choice; nothing else about the save changes. The real handlers
// run; only the database is scripted.

const USER = "11111111-1111-4111-8111-111111111111";
const GUEST = "77777777-7777-4777-8777-777777777777";
const TOKEN = "user-token";
const plain = (value) => JSON.parse(JSON.stringify(value));

async function save(name, body, { headers = sessionHeaders(TOKEN), saved = null } = {}) {
  const inserts = [];
  const preferences = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts") {
        if (q.operation !== "select") {
          const value = plain(q.value);
          if ("preferred_currency" in value) preferences.push(value.preferred_currency);
          return { data: { id: "contact" }, error: null };
        }
        return q.filters.phone_e164 === `gpt:${CONVERSATION_ID}`
          ? { data: { id: "guest-contact", user_id: GUEST, preferred_currency: saved }, error: null }
          : { data: { id: "contact", preferred_currency: saved }, error: null };
      }
      if (q.table === "expenses" && q.operation === "insert") {
        inserts.push(plain(q.value));
        return { data: plain(q.value), error: null };
      }
      return undefined;
    },
  });
  const { send } = await loadHandler(`${name}/index.ts`, {
    client,
    stubs: { "shared/household-expense-notifications.ts": {} },
  });
  const response = await send(
    {
      userId: USER,
      amount: 5,
      currency: "USD",
      category: name === "save-income" ? "salary" : "groceries",
      date: "2026-12-23",
      clientCreatedAt: "2026-12-23T08:00:00+00:00",
      description: "コーヒー",
      ...body,
    },
    headers,
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(inserts.length, 1);
  return { row: inserts[0], preferences, body: response.body };
}

for (const name of ["save-expense", "save-income"]) {
  test(`${name}: a currency nobody chose is saved with the entry, not as the user's preference`, async () => {
    for (const headers of [sessionHeaders(TOKEN), internalHeaders]) {
      const guess = await save(name, { currencyIsFallback: true }, { headers });
      assert.deepEqual(guess.preferences, []);
      assert.equal(guess.row.currency, "USD");
      // The entry itself is the same as without the field.
      const chosen = await save(name, {}, { headers });
      assert.deepEqual(chosen.preferences, ["USD"]);
      assert.deepEqual(Object.keys(guess.row).sort(), Object.keys(chosen.row).sort());
      assert.equal("currencyIsFallback" in guess.row, false);
    }
  });

  test(`${name}: only a real true counts, and a malformed value never refuses the save`, async () => {
    for (const currencyIsFallback of [false, null, "true", 1, {}, ["true"]]) {
      const { preferences } = await save(name, { currencyIsFallback, currency: "MXN" });
      assert.deepEqual(preferences, ["MXN"], JSON.stringify(currencyIsFallback));
    }
  });

  test(`${name}: a saved preference is left alone either way`, async () => {
    for (const body of [{}, { currencyIsFallback: true }]) {
      assert.deepEqual((await save(name, body, { saved: "EUR" })).preferences, []);
    }
  });
}

test("save-expense: an assistant guest's saved currency is not replaced by a guess", async () => {
  const options = { headers: assistantHeaders, saved: "EUR" };
  assert.deepEqual((await save("save-expense", { userId: undefined, currencyIsFallback: true }, options)).preferences, []);
  assert.deepEqual((await save("save-expense", { userId: undefined }, options)).preferences, ["USD"]);
});

for (const name of ["get-budget", "set-budget", "expenses-summary"]) {
  test(`${name}: an assistant guest's saved currency is replaced only by one the request names`, async () => {
    for (const [currency, expected] of [
      [undefined, []], [null, []], ["", []], ["ZZZ", []], ["mxn", ["MXN"]],
    ]) {
      const preferences = [];
      const contact = { id: "guest-contact", user_id: GUEST, preferred_currency: "EUR" };
      const client = createScriptedClient({
        sessions: {},
        respond(q) {
          if (q.table === "expenses") return { data: [], error: null };
          if (q.table !== "user_contacts") return undefined;
          if (q.operation === "select") return { data: contact, error: null };
          const value = plain(q.value);
          if ("preferred_currency" in value) preferences.push(value.preferred_currency);
          return { data: contact, error: null };
        },
      });
      const { send } = await loadHandler(`${name}/index.ts`, {
        client,
        env: { DISABLE_QUICKCHART: "true" },
      });
      const response = await send({ date: "2026-12-23", endDate: "2026-12-23", amount: 25, currency }, assistantHeaders);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.deepEqual(preferences, expected, String(currency));
    }
  });
}
