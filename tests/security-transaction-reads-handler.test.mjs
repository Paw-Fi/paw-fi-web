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

// list-expenses and expenses-summary used to read whichever user the body
// named, with no authentication, and list-expenses read any space it was
// given. These run the real handlers against a scripted database.

const USER = "11111111-1111-4111-8111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const GUEST = "77777777-7777-4777-8777-777777777777";
const OWN_SPACE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VICTIM_SPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN = "user-token";

function scriptedDatabase() {
  return createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "user_contacts" && q.terminal === "maybeSingle") {
        // Only the assistant conversation's guest contact exists here.
        if (q.filters.phone_e164 === `gpt:${CONVERSATION_ID}`)
          return {
            data: { id: "guest-contact", user_id: GUEST, preferred_currency: "USD" },
            error: null,
          };
        return { data: null, error: null };
      }
      if (q.table === "household_members" && q.terminal === "list") {
        const memberships = { [USER]: [OWN_SPACE], [VICTIM]: [VICTIM_SPACE] };
        return {
          data: (memberships[q.filters.user_id] ?? []).map((id) => ({
            household_id: id,
          })),
          error: null,
        };
      }
      if (q.table === "households" && q.terminal === "list") {
        const spaces = [
          { id: OWN_SPACE, is_portfolio: false },
          { id: VICTIM_SPACE, is_portfolio: false },
        ];
        if (q.ins.id)
          return { data: spaces.filter((s) => q.ins.id.includes(s.id)), error: null };
        return { data: [], error: null };
      }
      return undefined;
    },
  });
}

async function listExpenses() {
  const client = scriptedDatabase();
  const { send } = await loadHandler("list-expenses/index.ts", { client });
  return {
    send,
    get expenseReads() {
      return client.queries.filter((q) => q.table === "expenses");
    },
  };
}

async function expensesSummary() {
  const client = scriptedDatabase();
  const { send } = await loadHandler("expenses-summary/index.ts", {
    client,
    env: { DISABLE_QUICKCHART: "true" },
  });
  return {
    send: (body, headers) =>
      send({ endDate: "2026-12-09", ...body }, headers),
    get expenseReads() {
      return client.queries.filter((q) => q.table === "expenses");
    },
  };
}

for (const [name, load] of [
  ["list-expenses", listExpenses],
  ["expenses-summary", expensesSummary],
]) {
  test(`${name}: a request without a session cannot read the user it names`, async () => {
    const f = await load();
    for (const headers of [{}, sessionHeaders("forged-token")]) {
      const result = await f.send({ userId: VICTIM }, headers);
      assert.equal(result.status, 401, JSON.stringify(result.body));
    }
    assert.deepEqual(f.expenseReads, []);
  });

  test(`${name}: a signed-in user cannot read another user by naming them`, async () => {
    const f = await load();
    const result = await f.send({ userId: VICTIM }, sessionHeaders(TOKEN));
    assert.equal(result.status, 403);
    assert.deepEqual(f.expenseReads, []);
  });

  test(`${name}: a signed-in user still reads their own transactions`, async () => {
    const f = await load();
    const result = await f.send({ userId: USER }, sessionHeaders(TOKEN));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(f.expenseReads.length, 1);
    assert.equal(f.expenseReads[0].filters.user_id, USER);
    assert.equal(result.body.resolvedUserId, USER);
  });

  test(`${name}: an assistant request naming another user is refused`, async () => {
    const f = await load();
    const result = await f.send({ userId: VICTIM }, assistantHeaders);
    assert.equal(result.status, 403);
    assert.deepEqual(f.expenseReads, []);
  });

  test(`${name}: an assistant request reads only its conversation's guest`, async () => {
    for (const body of [{}, { userId: GUEST }]) {
      const f = await load();
      const result = await f.send(body, assistantHeaders);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(f.expenseReads.length, 1);
      assert.equal(f.expenseReads[0].filters.user_id, GUEST);
    }
  });

  test(`${name}: the internal service still reads the user it names`, async () => {
    const f = await load();
    const result = await f.send({ userId: VICTIM }, internalHeaders);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(f.expenseReads[0].filters.user_id, VICTIM);
  });
}

test("list-expenses: a space the caller does not belong to is never read", async () => {
  for (const [headers, body] of [
    [sessionHeaders(TOKEN), { userId: USER, householdId: VICTIM_SPACE }],
    [sessionHeaders(TOKEN), { userId: USER, householdId: VICTIM_SPACE, isPortfolio: false }],
    [assistantHeaders, { householdId: VICTIM_SPACE }],
  ]) {
    const f = await listExpenses();
    const result = await f.send(body, headers);
    assert.equal(result.status, 404, JSON.stringify(result.body));
    assert.deepEqual(f.expenseReads, []);
  }
});

test("list-expenses: a member still reads their own space", async () => {
  const f = await listExpenses();
  const result = await f.send(
    { userId: USER, householdId: OWN_SPACE },
    sessionHeaders(TOKEN),
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.expenseReads.length, 1);
  assert.equal(f.expenseReads[0].filters.household_id, OWN_SPACE);
});
