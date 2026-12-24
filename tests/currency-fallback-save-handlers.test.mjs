import assert from "node:assert/strict";
import { test } from "node:test";
import {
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
        return { data: { id: "contact", preferred_currency: saved }, error: null };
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
