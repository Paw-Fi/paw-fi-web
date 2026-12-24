import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createScriptedClient,
  internalHeaders,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// save-expense saves for the signed-in user, whatever user id the body names;
// only the internal service may name the user. These run the real handler.
// (The retired assistant's header: security-retired-assistant-login.test.mjs.)

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const VICTIM_SPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN = "user-token";

async function saveExpense() {
  const inserts = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts" && q.terminal === "maybeSingle") {
        const owner = { [USER]: "contact-user", [VICTIM]: "contact-victim" };
        const id = owner[q.filters.user_id];
        return {
          data: id ? { id, preferred_currency: "USD" } : null,
          error: null,
        };
      }
      if (q.table === "expenses" && q.operation === "insert") {
        const row = JSON.parse(JSON.stringify(q.value));
        inserts.push(row);
        return { data: row, error: null };
      }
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
      return { data: null, error: null };
    },
  });
  const { send } = await loadHandler("save-expense/index.ts", {
    client,
    stubs: {
      "shared/household-expense-notifications.ts": {},
      "shared/accounts.ts": { resolveDefaultAccountId: async () => null },
    },
  });
  return {
    inserts,
    save: (extra, headers) =>
      send(
        {
          amount: 12.5,
          category: "food",
          currency: "USD",
          date: "2026-12-09",
          clientCreatedAt: "2026-12-09T12:00:00+00:00",
          description: "lunch",
          ...extra,
        },
        headers,
      ),
  };
}

test("save-expense: a user cannot write into a space they do not belong to", async () => {
  // Not a member: an ordinary request and a private-space request are both
  // refused; nothing is filed as the user's personal expense instead.
  const personal = await saveExpense();
  const saved = await personal.save({ householdId: VICTIM_SPACE }, sessionHeaders(TOKEN));
  assert.equal(saved.status, 403, JSON.stringify(saved.body));
  assert.deepEqual(personal.inserts, []);

  const portfolio = await saveExpense();
  const refused = await portfolio.save(
    { householdId: VICTIM_SPACE, isPortfolio: true },
    sessionHeaders(TOKEN),
  );
  assert.equal(refused.status, 403);
  assert.deepEqual(portfolio.inserts, []);
});

test("save-expense: a signed-in request is unchanged and ignores a body user id", async () => {
  const f = await saveExpense();
  const result = await f.save({ userId: VICTIM }, sessionHeaders(TOKEN));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.inserts[0].user_id, USER);

  const unauthenticated = await saveExpense();
  const refused = await unauthenticated.save({ userId: VICTIM }, {});
  assert.equal(refused.status, 401);
  assert.deepEqual(unauthenticated.inserts, []);
});

test("save-expense: the internal service still saves for the user it names", async () => {
  const f = await saveExpense();
  const result = await f.save({ userId: VICTIM }, internalHeaders);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.inserts[0].user_id, VICTIM);
  assert.equal(f.inserts[0].contact_id, "contact-victim");
});
