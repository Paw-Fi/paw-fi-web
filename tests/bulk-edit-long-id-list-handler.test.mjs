// S-B1: a bulk edit in a Space put the id of every row into the address of
// one database request. The database API refuses a request whose address and
// headers are longer than 16 KB together (Supabase knowledge base, "Fixing 520
// Errors in the Database REST API": lengthy `in` lists). The handler accepts
// 500 rows and Desktop sends that many, so a large bulk edit in a Space could
// never be saved. The real handler runs here with the real client library
// behind a stand-in for that gateway, which answers a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient as realCreateClient } from "@supabase/supabase-js";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const LIMIT = 16 * 1024;
// The keys of a real project are longer than the test's: both travel in every request.
const REAL_KEYS = 2 * 300;
const ACTOR = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const SPACE = "44444444-4444-4444-8444-444444444444";
const TARGET = "66666666-6666-4666-8666-666666666666";
const uuid = (group, n) => `${group}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const IDS = Array.from({ length: 500 }, (_, n) => uuid("aaaaaaaa", n));
const listed = (query, column) => query.get(column)?.match(/^in\.\((.*)\)$/)?.[1].split(",");

/**
 * `others`: { [row id]: its creator } for rows of other members.
 * `members`: { [Space]: { [user]: role } }. Each row has a merchant of its own.
 */
function backend({ others = {}, members = { [SPACE]: { [ACTOR]: "member" } } } = {}) {
  const requests = [];
  const answer = ({ path, query, body }) => {
    if (path === "/auth/v1/user") return { id: ACTOR, aud: "authenticated", role: "authenticated" };
    if (path === "/rest/v1/household_members") {
      const space = members[query.get("household_id").slice(3)] ?? {};
      const asked = listed(query, "user_id") ?? [query.get("user_id").slice(3)];
      return asked.filter((user) => space[user]).map((user) => ({ user_id: user, role: space[user] }));
    }
    if (path === "/rest/v1/expenses") {
      const rows = listed(query, "id").filter((id) => others[id]).map((id) => ({ id, user_id: others[id] }));
      return query.has("limit") ? rows.slice(0, Number(query.get("limit"))) : rows;
    }
    if (path === "/rest/v1/rpc/bulk_update_transactions") {
      return body.p_transaction_ids.map((id) => ({ id, merchant_id: id.replace("aaaaaaaa", "bbbbbbbb") }));
    }
    if (path === "/rest/v1/merchants") {
      return listed(query, "id").map((id) => ({ id, domain: `${id}.example`, logo_identifier: null }));
    }
    throw new Error(`unexpected request ${path}`);
  };
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = [...new Headers(init.headers)];
    const size = url.href.length + REAL_KEYS + headers.reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0);
    const request = { path: url.pathname, query: url.searchParams, size, body: init.body ? JSON.parse(init.body) : null };
    requests.push(request);
    // What the gateway does with a request that is too long.
    if (size > LIMIT) return new Response("error code: 520", { status: 520 });
    return Response.json(answer(request));
  };
  return { fetch, requests };
}

async function bulkEdit(body, options) {
  const db = backend(options);
  const fn = await loadModule("update-transactions-batch/index.ts", {
    env: { SUPABASE_URL: "https://project.example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" },
    stubs: {
      [SUPABASE_JS]: {
        createClient: (url, key, settings) => realCreateClient(url, key, { ...settings, global: { fetch: db.fetch } }),
      },
      "shared/edge-error-alert.ts": { reportEdgeFunctionErrorInBackground: () => {} },
    },
  });
  const reply = await fn.send({ transactionIds: IDS, ...body }, { Authorization: "Bearer user-token" });
  return {
    ...reply,
    saved: db.requests.filter(({ path }) => path.endsWith("/bulk_update_transactions")).length,
    longest: Math.max(...db.requests.map(({ size }) => size)),
  };
}

const merchantChange = { householdId: SPACE, updates: { merchant: "Corner shop" } };

test("a merchant change of 500 rows in a Space is saved: no request is too long for the database API", async () => {
  const reply = await bulkEdit(merchantChange);
  assert.ok(reply.longest < LIMIT / 2, `the longest request has ${reply.longest} bytes; more than ${LIMIT} are refused`);
  assert.deepEqual([reply.status, reply.saved, reply.body.data?.length], [200, 1, 500], JSON.stringify(reply.body).slice(0, 300));
});

test("another member's row anywhere in a long list still needs the owner or an admin", async () => {
  for (const position of [0, 250, 499]) {
    const others = { [IDS[position]]: OTHER };
    const refused = await bulkEdit(merchantChange, { others });
    assert.deepEqual([refused.status, refused.body.code, refused.saved], [403, "SPACE_ROLE_REQUIRED", 0], `row ${position}`);
    const allowed = await bulkEdit(merchantChange, { others, members: { [SPACE]: { [ACTOR]: "admin" } } });
    assert.deepEqual([allowed.status, allowed.saved], [200, 1], `row ${position}`);
  }
});

test("a long list moved to another Space still asks for every creator to be a member there", async () => {
  const move = { householdId: SPACE, updates: { household_id: TARGET } };
  const others = { [IDS[3]]: ACTOR.replace(/1/g, "2"), [IDS[499]]: OTHER };
  const spaces = (inTarget) => ({
    [SPACE]: { [ACTOR]: "owner" },
    [TARGET]: Object.fromEntries(inTarget.map((user) => [user, "member"])),
  });
  const refused = await bulkEdit(move, { others, members: spaces([others[IDS[3]]]) });
  assert.deepEqual([refused.status, refused.body.code, refused.body.reason, refused.saved],
    [400, "REJECTED", "CREATOR_NOT_IN_TARGET_SPACE", 0]);
  const moved = await bulkEdit(move, { others, members: spaces(Object.values(others)) });
  assert.deepEqual([moved.status, moved.saved], [200, 1], JSON.stringify(moved.body).slice(0, 300));
});

test("the answer names the merchant of each of 500 rows", async () => {
  const reply = await bulkEdit({ updates: { category: "groceries" } });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.data.filter((row) => row.merchant_domain !== `${row.merchant_id}.example`).length, 0,
    `the longest request has ${reply.longest} bytes`);
});
