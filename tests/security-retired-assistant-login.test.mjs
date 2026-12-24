import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  createScriptedClient,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// The custom GPT is retired. Its requests carried no login: the header
// openai-conversation-id (or openai-ephemeral-user-id) alone made the
// transaction functions act as that conversation's guest account, and created
// an account for every new id. These run the real handlers: the headers now
// mean nothing, with or without a login.

const USER = "11111111-1111-4111-8111-111111111111";
const GUEST = "77777777-7777-4777-8777-777777777777";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const TOKEN = "user-token";
// A conversation that already has a guest account, and one that has none.
const KNOWN = "conversation-1";
const RETIRED_HEADERS = [
  { "openai-conversation-id": KNOWN },
  { "openai-ephemeral-user-id": KNOWN },
  { "OpenAI-Conversation-Id": "conversation-never-seen", apikey: "test-anon-key" },
];
const functions = new URL("../supabase/functions/", import.meta.url);

/** The scripted database: one stored expense, and the known guest's contact. */
function database(expenseOwner) {
  const createdAccounts = [];
  const inserts = [];
  const stored = {
    id: EXPENSE, user_id: expenseOwner, household_id: null, contact_id: null,
    split_group_id: null, amount_cents: 4000, currency: "EUR", raw_text: "Insurance",
    merchant: null, merchant_id: null, category: "insurance", date: "2026-12-01",
    created_at: "2026-12-01T10:00:00.000Z", updated_at: "2026-12-01T10:00:00.000Z",
    deleted_at: null, type: "expense", source: null, is_recurring: false,
    recurrence_rule: null, bank_account_id: null, account_id: null, provider: null,
    provider_transaction_id: null, provider_fields: null, user_overrides: null,
    analytics_class: null, classification_source: null, privacy_scope: "full",
  };
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts" && q.operation === "select") {
        const guest = q.filters.phone_e164 === `gpt:${KNOWN}`;
        const data = guest
          ? { id: "guest-contact", user_id: GUEST, preferred_currency: "USD" }
          : q.filters.user_id
          ? { id: `contact-of-${q.filters.user_id}`, preferred_currency: "USD" }
          : null;
        return { data, error: null };
      }
      if (q.table === "user_contacts" && q.operation === "upsert")
        return { data: { id: "new-guest-contact" }, error: null };
      if (q.table === "expenses" && q.operation === "insert") {
        const row = JSON.parse(JSON.stringify(q.value));
        inserts.push(row);
        return { data: row, error: null };
      }
      if (q.table === "expenses")
        return { data: q.terminal === "list" ? [stored] : stored, error: null };
      return undefined;
    },
    rpc(name, args) {
      if (name === "lookup_transaction_save_v1")
        return { data: { outcome: "missing" }, error: null };
      if (name === "create_transaction_save_v1") {
        const row = JSON.parse(JSON.stringify(args.p_expense));
        inserts.push(row);
        return { data: { outcome: "created", expense: row }, error: null };
      }
      return undefined;
    },
  });
  // The guest login created an account for a conversation it had not seen.
  client.auth.admin.createUser = async (account) => {
    createdAccounts.push(account);
    return { data: { user: { id: "88888888-8888-4888-8888-888888888888" } }, error: null };
  };
  return { client, createdAccounts, inserts };
}

const ENDPOINTS = {
  "list-expenses": {
    // The account a request reads is the one it names, when it may.
    body: (userId) => ({ userId }),
    acted(db) {
      const read = db.client.queries.find((q) => q.table === "expenses");
      return read ? { as: read.filters.user_id } : null;
    },
  },
  "save-expense": {
    body: () => ({
      amount: 12.5,
      category: "food",
      currency: "USD",
      date: "2026-12-09",
      clientCreatedAt: "2026-12-09T12:00:00+00:00",
      description: "lunch",
    }),
    stubs: {
      "shared/household-expense-notifications.ts": {},
      "shared/accounts.ts": { resolveDefaultAccountId: async () => null },
    },
    acted: (db) => (db.inserts.length ? { as: db.inserts[0].user_id } : null),
  },
  "update-expense": {
    body: () => ({ expenseId: EXPENSE, updates: { amount_cents: 4400 } }),
    acted(db) {
      const write = db.client.queries.find((q) =>
        q.table === "expenses" && q.operation === "update"
      );
      return write ? { as: "the owner of the expense" } : null;
    },
  },
  "delete-expense": {
    body: () => ({ expenseId: EXPENSE }),
    acted(db) {
      const call = db.client.rpcCalls.find((c) => c.name === "soft_delete_expenses_v1");
      return call ? { as: "the owner of the expense" } : null;
    },
  },
};

for (const [name, endpoint] of Object.entries(ENDPOINTS)) {
  const run = async (expenseOwner, body, headers) => {
    const db = database(expenseOwner);
    const { send } = await loadHandler(`${name}/index.ts`, {
      client: db.client,
      stubs: endpoint.stubs,
    });
    const result = await send(body, headers);
    return { db, result, acted: endpoint.acted(db) };
  };

  test(`${name}: a request with only the retired assistant's header is refused, and no account is made`, async () => {
    for (const headers of RETIRED_HEADERS) {
      // The stored expense is the guest's: nothing of it is read or changed.
      const { db, result, acted } = await run(GUEST, endpoint.body(GUEST), headers);
      const what = `${JSON.stringify(headers)} ${JSON.stringify(result.body)}`;
      assert.equal(result.status, 401, what);
      assert.equal(acted, null, what);
      assert.deepEqual(db.createdAccounts, [], what);
      assert.deepEqual(
        db.client.queries.filter((q) => q.operation !== "select").map((q) => `${q.operation} ${q.table}`),
        [],
        what,
      );
      assert.deepEqual(db.client.queries.filter((q) => q.table === "user_contacts"), [], what);
    }
  });

  test(`${name}: the header does not change who a signed-in user is`, async () => {
    for (const retired of RETIRED_HEADERS) {
      const headers = { ...sessionHeaders(TOKEN), ...retired };
      const { db, result, acted } = await run(USER, endpoint.body(USER), headers);
      const what = `${JSON.stringify(retired)} ${JSON.stringify(result.body)}`;
      assert.equal(result.status, 200, what);
      assert.ok(acted, what);
      if (acted.as !== "the owner of the expense") assert.equal(acted.as, USER, what);
      assert.equal(result.body.resolvedUserId, USER, what);
      assert.deepEqual(db.createdAccounts, [], what);
      assert.ok(
        db.client.queries.every((q) => !String(q.filters.phone_e164 ?? "").startsWith("gpt:")),
        what,
      );
    }
  });
}

test("the retired assistant's functions and its guest login are not in the server code", async () => {
  for (const name of ["get-budget", "set-budget", "expenses-summary"])
    assert.equal(existsSync(new URL(`${name}/`, functions)), false, `${name} is still there`);
  assert.equal(existsSync(new URL("shared/gpt-guests.ts", functions)), false);

  const stillThere = [];
  for (const entry of await readdir(functions, { recursive: true })) {
    if (!entry.endsWith(".ts") || entry.includes("_tests/") || entry.endsWith("_test.ts")) continue;
    const source = (await readFile(new URL(entry, functions), "utf8")).toLowerCase();
    if (
      source.includes("openai-conversation-id") ||
      source.includes("openai-ephemeral-user-id") ||
      source.includes("gpt-guests")
    ) stillThere.push(entry);
  }
  assert.deepEqual(stillThere.sort(), []);
});
