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

// save-expense used to skip authentication for an assistant request (one with
// an openai-conversation-id header) and, without an idempotency key, save as
// the user id in the body. The actor of an assistant request now always comes
// from its conversation. These run the real handler.

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const GUEST = "77777777-7777-4777-8777-777777777777";
const VICTIM_SPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN = "user-token";

async function saveExpense() {
  const inserts = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts" && q.terminal === "maybeSingle") {
        if (q.filters.phone_e164 === `gpt:${CONVERSATION_ID}`)
          return {
            data: { id: "guest-contact", user_id: GUEST, preferred_currency: "USD" },
            error: null,
          };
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
    rpcNames: () => client.rpcCalls.map((call) => call.name),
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

for (const keyed of [false, true]) {
  const key = keyed ? { idempotencyKey: "assistant-save-1" } : {};
  const label = keyed ? "with" : "without";

  test(`save-expense: an assistant request naming another user ${label} an idempotency key never writes as that user`, async () => {
    const f = await saveExpense();
    const result = await f.save({ userId: VICTIM, ...key }, assistantHeaders);
    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.deepEqual(f.inserts, []);
    assert.equal(f.rpcNames().includes("create_transaction_save_v1"), false);
  });

  test(`save-expense: a legitimate assistant request ${label} an idempotency key saves as its guest`, async () => {
    for (const claim of [{}, { userId: GUEST }]) {
      const f = await saveExpense();
      const result = await f.save({ ...claim, ...key }, assistantHeaders);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(f.inserts.length, 1);
      assert.equal(f.inserts[0].user_id, GUEST);
      assert.equal(f.inserts[0].contact_id, "guest-contact");
      assert.equal(result.body.resolvedUserId, GUEST);
    }
  });
}

test("save-expense: an assistant request cannot write into a space it does not belong to", async () => {
  // Not a member: an ordinary request is saved as the guest's own personal
  // expense (unchanged behaviour); a private-space request is refused.
  const personal = await saveExpense();
  const saved = await personal.save({ householdId: VICTIM_SPACE }, assistantHeaders);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(personal.inserts[0].user_id, GUEST);
  assert.equal(personal.inserts[0].household_id, null);

  const portfolio = await saveExpense();
  const refused = await portfolio.save(
    { householdId: VICTIM_SPACE, isPortfolio: true },
    assistantHeaders,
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
