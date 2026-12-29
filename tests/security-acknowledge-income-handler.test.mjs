import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createScriptedClient,
  internalHeaders,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// acknowledge-income used to acknowledge as whichever user the body named,
// with the service role and no authentication (the gateway accepts the public
// anon key), and it acknowledged and announced another member's private
// income. These run the real handler against a scripted database whose
// acknowledge_transaction answers like the SQL function: it refuses a user
// who is not a member of the transaction's Space.

const OWNER = "11111111-1111-4111-8111-111111111111";
const MEMBER = "22222222-2222-4222-8222-222222222222";
const OUTSIDER = "33333333-3333-4333-8333-333333333333";
const SPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INCOME = {
  full: "00000000-0000-4000-8000-000000000201",
  private: "00000000-0000-4000-8000-000000000202",
  balancesOnly: "00000000-0000-4000-8000-000000000203",
  unscoped: "00000000-0000-4000-8000-000000000204",
  personal: "00000000-0000-4000-8000-000000000205",
};
const TOKEN = { owner: "owner-token", member: "member-token", outsider: "outsider-token" };
// Values built inside the handler's realm compare by content only.
const plain = (value) => JSON.parse(JSON.stringify(value));

function scriptedDatabase({ ownerHasLeft = false } = {}) {
  const income = (privacyScope, householdId = SPACE) => ({
    user_id: OWNER,
    household_id: householdId,
    privacy_scope: privacyScope,
    category: "salary",
    amount_cents: 250000,
    currency: "EUR",
    acknowledged_by: [],
  });
  const rows = {
    [INCOME.full]: income("full"),
    [INCOME.private]: income("private"),
    [INCOME.balancesOnly]: income("balances_only"),
    [INCOME.unscoped]: income(null),
    [INCOME.personal]: income("full", null),
  };
  const members = new Set(ownerHasLeft ? [MEMBER] : [OWNER, MEMBER]);
  const client = createScriptedClient({
    sessions: { [TOKEN.owner]: OWNER, [TOKEN.member]: MEMBER, [TOKEN.outsider]: OUTSIDER },
    respond(q) {
      if (q.table === "expenses") {
        const row = rows[q.filters.id];
        if (row) return { data: { id: q.filters.id, ...row }, error: null };
        return q.terminal === "single"
          ? { data: null, error: { code: "PGRST116", message: "no rows" } }
          : { data: null, error: null };
      }
      if (q.table === "users") return { data: { full_name: "Mina" }, error: null };
      if (q.table === "household_members") {
        const { user_id } = q.filters;
        return { data: members.has(user_id) ? { user_id } : null, error: null };
      }
      return undefined;
    },
    rpc(name, args) {
      if (name !== "acknowledge_transaction") return { data: null, error: null };
      const row = rows[args.p_transaction_id];
      if (!row) return { data: null, error: { message: "Transaction not found" } };
      if (row.household_id && !members.has(args.p_user_id))
        return { data: null, error: { message: "User is not a member of the household" } };
      if (!row.acknowledged_by.includes(args.p_user_id)) row.acknowledged_by.push(args.p_user_id);
      return { data: true, error: null };
    },
  });
  return { client, rows };
}

async function acknowledgeIncome(options) {
  const { client, rows } = scriptedDatabase(options);
  const { send } = await loadHandler("acknowledge-income/index.ts", { client });
  return {
    send,
    rows,
    get acknowledgements() {
      return plain(client.rpcCalls.filter((call) => call.name === "acknowledge_transaction"));
    },
    get notifications() {
      return plain(
        client.queries
          .filter((q) => q.table === "notification_events" && q.operation === "insert")
          .map((q) => q.value),
      );
    },
  };
}

test("a request without a session cannot acknowledge as the user it names", async () => {
  for (const headers of [{}, sessionHeaders("forged-token")]) {
    const f = await acknowledgeIncome();
    const result = await f.send({ userId: MEMBER, incomeId: INCOME.full }, headers);
    assert.equal(result.status, 401, JSON.stringify(result.body));
    assert.deepEqual(f.acknowledgements, []);
    assert.deepEqual(f.notifications, []);
    assert.deepEqual(f.rows[INCOME.full].acknowledged_by, []);
  }
});

test("a signed-in user cannot acknowledge as another member", async () => {
  for (const [token, named] of [[TOKEN.outsider, MEMBER], [TOKEN.member, OWNER]]) {
    const f = await acknowledgeIncome();
    const result = await f.send({ userId: named, incomeId: INCOME.full }, sessionHeaders(token));
    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.deepEqual(result.body, { error: "userId does not match the signed-in user" });
    assert.deepEqual(f.acknowledgements, []);
    assert.deepEqual(f.notifications, []);
  }
});

test("the signed-in member acknowledges as themselves and the owner, nobody else, hears it from them", async () => {
  for (const body of [{ userId: MEMBER, incomeId: INCOME.full }, { incomeId: INCOME.full }]) {
    const f = await acknowledgeIncome();
    const result = await f.send(body, sessionHeaders(TOKEN.member));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.success, true);
    assert.deepEqual(result.body.data.acknowledgedBy, [MEMBER]);
    assert.deepEqual(f.acknowledgements.map((call) => call.args), [
      { p_transaction_id: INCOME.full, p_user_id: MEMBER },
    ]);
    // "Mina has seen your income" is true for the owner only.
    assert.equal(f.notifications.length, 1);
    const [row] = f.notifications;
    assert.equal(row.user_id, OWNER);
    assert.equal(row.household_id, SPACE);
    assert.equal(row.payload.expense_id, INCOME.full);
    assert.equal(row.payload.actor_user_id, MEMBER);
    assert.equal(row.event_type, "income_acknowledged");
    assert.deepEqual(row.payload.expense_data, {
      acknowledger_name: "Mina",
      category: "salary",
      amount_cents: 250000,
      currency: "EUR",
    });
  }
});

test("an owner who has left the Space is not told about it any more", async () => {
  const f = await acknowledgeIncome({ ownerHasLeft: true });
  const result = await f.send({ incomeId: INCOME.full }, sessionHeaders(TOKEN.member));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.data.acknowledgedBy, [MEMBER]);
  assert.deepEqual(f.notifications, []);
});

test("Space membership is still enforced for the signed-in user, without revealing the income", async () => {
  const f = await acknowledgeIncome();
  const result = await f.send(
    { userId: OUTSIDER, incomeId: INCOME.full },
    sessionHeaders(TOKEN.outsider),
  );
  // The same answer as an unknown id: an outsider cannot tell that the
  // income exists.
  const unknown = await (await acknowledgeIncome()).send(
    { userId: OUTSIDER, incomeId: "00000000-0000-4000-8000-0000000009ff" },
    sessionHeaders(TOKEN.outsider),
  );
  assert.equal(result.status, 404, JSON.stringify(result.body));
  assert.deepEqual(result.body, unknown.body);
  assert.deepEqual(f.acknowledgements.map((call) => call.args.p_user_id), [OUTSIDER]);
  assert.deepEqual(f.notifications, []);
  assert.deepEqual(f.rows[INCOME.full].acknowledged_by, []);
});

test("another member's restricted income does not exist for the caller", async () => {
  for (const incomeId of [INCOME.private, INCOME.balancesOnly, INCOME.unscoped]) {
    const f = await acknowledgeIncome();
    const result = await f.send({ userId: MEMBER, incomeId }, sessionHeaders(TOKEN.member));
    assert.equal(result.status, 404, `${incomeId} ${JSON.stringify(result.body)}`);
    assert.deepEqual(result.body, { error: "Income transaction not found" });
    assert.deepEqual(f.acknowledgements, [], "nothing is acknowledged");
    assert.deepEqual(f.notifications, [], "nobody is told");
    assert.deepEqual(f.rows[incomeId].acknowledged_by, []);
  }
});

test("another user's Personal income does not exist for the caller", async () => {
  for (const [token, userId] of [[TOKEN.member, MEMBER], [TOKEN.outsider, OUTSIDER]]) {
    const f = await acknowledgeIncome();
    const result = await f.send({ userId, incomeId: INCOME.personal }, sessionHeaders(token));
    assert.equal(result.status, 404, JSON.stringify(result.body));
    assert.deepEqual(result.body, { error: "Income transaction not found" });
    assert.deepEqual(f.acknowledgements, []);
    assert.deepEqual(f.rows[INCOME.personal].acknowledged_by, []);
  }
});

test("the owner acknowledges their own private income and the Space is not told", async () => {
  const f = await acknowledgeIncome();
  const result = await f.send({ userId: OWNER, incomeId: INCOME.private }, sessionHeaders(TOKEN.owner));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.data.acknowledgedBy, [OWNER]);
  assert.deepEqual(f.acknowledgements.map((call) => call.args.p_user_id), [OWNER]);
  assert.deepEqual(f.notifications, []);
});

test("an unknown income is still 404 and a malformed id is still 400", async () => {
  const missing = await acknowledgeIncome();
  const notFound = await missing.send(
    { userId: MEMBER, incomeId: "00000000-0000-4000-8000-000000000999" },
    sessionHeaders(TOKEN.member),
  );
  assert.equal(notFound.status, 404, JSON.stringify(notFound.body));
  assert.deepEqual(notFound.body, { error: "Income transaction not found" });

  for (const body of [
    { userId: MEMBER, incomeId: "not-an-id" },
    { userId: "not-an-id", incomeId: INCOME.full },
  ]) {
    const f = await acknowledgeIncome();
    const result = await f.send(body, sessionHeaders(TOKEN.member));
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.deepEqual(f.acknowledgements, []);
  }
});

test("the internal service acts only for the user it names", async () => {
  const named = await acknowledgeIncome();
  const result = await named.send({ userId: MEMBER, incomeId: INCOME.full }, internalHeaders);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(named.acknowledgements.map((call) => call.args.p_user_id), [MEMBER]);

  const unnamed = await acknowledgeIncome();
  const refused = await unnamed.send({ incomeId: INCOME.full }, internalHeaders);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.deepEqual(unnamed.acknowledgements, []);
});
