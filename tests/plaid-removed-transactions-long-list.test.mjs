// S-B1, bank side: a sync page can remove up to 500 transactions, and the
// lookup of their accounts put every removed id into the address of one
// database request. The database API refuses a request whose address and
// headers are longer than 16 KB together (Supabase knowledge base, "Fixing 520
// Errors in the Database REST API": lengthy `in` lists). The sync then failed
// at the same page on every run. The real lookup runs here with the real
// client library behind a stand-in for that gateway.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { readRemovedBankAccountIds } from "../supabase/functions/shared/plaid-removed-transactions.ts";

const LIMIT = 16 * 1024;
// The keys of a real project are longer than the test's: both travel in every request.
const REAL_KEYS = 2 * 300;
const USER = "11111111-1111-4111-8111-111111111111";
const ACCOUNTS = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002"];
// As long as the ids Plaid gives its transactions (37 characters).
const plaidId = (n) => `Tx${String(n).padStart(4, "0")}`.padEnd(37, "kQ9zLm3VbXw7");
const REMOVED = Array.from({ length: 500 }, (_, n) => plaidId(n));

/** `stored`: { [removed id]: its bank account }. `failAt`: the request that gets a database error. */
function database(stored, { failAt = null } = {}) {
  const requests = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = [...new Headers(init.headers)];
    const size = url.href.length + REAL_KEYS + headers.reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0);
    const list = url.searchParams.get("provider_transaction_id");
    const asked = list.slice("in.(".length, -1).split(",").map((id) => id.split('"').join(""));
    requests.push({ size, asked, query: url.searchParams });
    // What the gateway does with a request that is too long.
    if (size > LIMIT) return new Response("error code: 520", { status: 520 });
    if (requests.length === failAt) return Response.json({ message: "canceling statement due to statement timeout", code: "57014" }, { status: 500 });
    return Response.json(asked.filter((id) => stored[id]).map((id) => ({ bank_account_id: stored[id] })));
  };
  const supabase = createClient("https://project.supabase.co", "test-key", { global: { fetch }, auth: { persistSession: false } });
  const read = () => readRemovedBankAccountIds({ supabase, userId: USER, provider: "plaid", bankAccountIds: ACCOUNTS, removedIds: REMOVED });
  return { read, requests };
}

test("the accounts of 500 removed bank transactions are found without a request the database API refuses", async () => {
  // Rows of both accounts, at the start, in the middle and at the very end of the list.
  const { read, requests } = database({ [REMOVED[0]]: ACCOUNTS[0], [REMOVED[250]]: ACCOUNTS[0], [REMOVED[499]]: ACCOUNTS[1] });
  assert.deepEqual((await read()).sort(), ACCOUNTS);
  const longest = Math.max(...requests.map(({ size }) => size));
  assert(longest <= LIMIT, `the longest request has ${longest} bytes; more than ${LIMIT} are refused`);
  // Every removed id is asked for, once, and only for this user's rows of this connection's accounts.
  assert.deepEqual(requests.flatMap(({ asked }) => asked), REMOVED);
  for (const { query } of requests) {
    assert.equal(query.get("user_id"), `eq.${USER}`);
    assert.equal(query.get("provider"), "eq.plaid");
    assert.equal(query.get("bank_account_id"), `in.(${ACCOUNTS.join(",")})`);
  }
});

test("a removed transaction that is stored only in the last part still names its account", async () => {
  const { read } = database({ [REMOVED[499]]: ACCOUNTS[1] });
  assert.deepEqual(await read(), [ACCOUNTS[1]]);
});

test("a database error in any part stops the sync instead of reading as 'nothing stored'", async () => {
  const { read, requests } = database({ [REMOVED[0]]: ACCOUNTS[0] }, { failAt: 3 });
  await assert.rejects(read(), (error) => error.code === "57014");
  assert.equal(requests.length, 3, "nothing is read after the failed part");
});

test("no removed transaction, no request", async () => {
  const { requests } = database({});
  const supabase = createClient("https://project.supabase.co", "test-key", { auth: { persistSession: false } });
  assert.deepEqual(await readRemovedBankAccountIds({ supabase, userId: USER, provider: "plaid", bankAccountIds: ACCOUNTS, removedIds: [] }), []);
  assert.equal(requests.length, 0);
});
