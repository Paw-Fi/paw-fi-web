// "Edit amount" (update-wallet-balance) sets the opening balance so that the
// wallet's balance becomes the typed target. It computed the current balance
// from its own reads: unpaged (cut at 1,000 rows), without the Shared Space
// privacy rule, and ignoring read errors. The adjusted balance then differed
// from the target that list-wallets shows. It now uses the same aggregate as
// list-wallets (get_wallet_ledger_totals_v1). These run the real handler
// against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const WALLET = "44444444-4444-4444-8444-444444444444";
const SPACE = "55555555-5555-4555-8555-555555555555";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};
const plain = (value) => JSON.parse(JSON.stringify(value));

function wallet(overrides = {}) {
  return {
    id: WALLET, user_id: USER, household_id: null, name: "Cash", currency: "EUR",
    opening_balance_cents: 10_000, is_archived: false, linked_bank_account_id: null,
    ...overrides,
  };
}

// What list-wallets would show: 10,000 + 5,000 - 2,500 + 1,000 - 500 = 13,000.
const totals = {
  account_id: WALLET, expense_out_cents: 2_500, income_in_cents: 5_000,
  transfer_out_cents: 500, transfer_in_cents: 1_000,
};

// The user's own wall clock (their preferred time zone), a day after UTC's:
// the ledger counts their rows through that day, as their apps do.
const userWallNow = { data: "2031-01-01T07:30:00.123456", error: null };

async function adjust({ account = wallet(), ledger = { data: [totals], error: null }, wallNow = userWallNow } = {}) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc" && request.name === "recurring_user_wall_now_v1") {
      assert.deepEqual(plain(request.args), { p_actor_user_id: USER });
      return wallNow;
    }
    if (request.kind === "rpc" && request.name === "get_wallet_ledger_totals_v1") return ledger;
    if (request.kind === "table" && request.name === "accounts" && request.operation === "select")
      return { data: account, error: null };
    if (request.kind === "table" && request.name === "accounts" && request.operation === "update")
      return { data: { ...account, ...request.value }, error: null };
    if (request.kind === "table" && request.name === "household_members")
      return { data: { id: "membership" }, error: null };
    // The old row-by-row reads: a 1,000-row page of a longer history.
    if (request.kind === "table" && request.name === "expenses")
      return { data: Array.from({ length: 1000 }, () => ({ amount_cents: 1, type: "expense", currency: "EUR" })), error: null };
    if (request.kind === "table" && request.name === "account_transfers") return { data: [], error: null };
    throw new Error(`Unexpected request ${request.kind} ${request.operation} ${request.name}`);
  });
  const fn = await loadModule("update-wallet-balance/index.ts", {
    env,
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient } },
  });
  const result = await fn.send(
    { accountId: WALLET, targetBalanceCents: 100_000 },
    { Authorization: "Bearer user-token" },
  );
  const ledgerCalls = db.requests
    .filter((request) => request.kind === "rpc" && request.name === "get_wallet_ledger_totals_v1")
    .map((request) => plain(request.args));
  const writes = db.requests
    .filter((request) => request.kind === "table" && request.operation === "update")
    .map((request) => request.value.opening_balance_cents);
  const rowReads = db.requests
    .filter((request) => request.kind === "table" && ["expenses", "account_transfers"].includes(request.name));
  return { ...result, ledgerCalls, writes, rowReads };
}

test("the adjustment targets the balance list-wallets shows", async () => {
  const result = await adjust();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.ledgerCalls, [{
    p_user_id: USER,
    p_household_id: null,
    p_account_ids: [WALLET],
    p_selected_currency: null,
    p_today: "2031-01-01",
  }]);
  assert.equal(result.body.meta.previous_balance_cents, 13_000);
  // 10,000 + (100,000 - 13,000).
  assert.deepEqual(result.writes, [97_000]);
  assert.equal(result.rowReads.length, 0);
});

test("a Shared Space wallet is totalled with the caller's privacy view of that Space", async () => {
  const result = await adjust({ account: wallet({ household_id: SPACE }) });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.ledgerCalls.length, 1);
  assert.equal(result.ledgerCalls[0].p_user_id, USER);
  assert.equal(result.ledgerCalls[0].p_household_id, SPACE);
  assert.deepEqual(result.writes, [97_000]);
});

test("an unreadable user's today changes nothing", async () => {
  for (const wallNow of [
    { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } },
    { data: "not a time", error: null },
  ]) {
    const result = await adjust({ wallNow });
    assert.equal(result.status, 500, JSON.stringify(result.body));
    assert.equal(result.body.code, "SERVER_ERROR");
    assert.deepEqual(result.ledgerCalls, []);
    assert.deepEqual(result.writes, []);
  }
});

test("a failed ledger read changes nothing", async () => {
  for (const ledger of [
    { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } },
    { data: [], error: null },
  ]) {
    const result = await adjust({ ledger });
    assert.equal(result.status, 500, JSON.stringify(result.body));
    assert.equal(result.body.code, "SERVER_ERROR");
    assert.deepEqual(result.writes, []);
  }
});
