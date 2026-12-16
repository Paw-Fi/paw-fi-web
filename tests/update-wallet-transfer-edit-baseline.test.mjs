// A late transfer edit never undoes a newer confirmed change
// (update-wallet-transfer `baseline`).
//
// Since transfer contract version 2 the comparison runs inside
// mutate_wallet_transfer_v2: it locks the transfer row, compares the baseline
// with the stored values and writes in one transaction. This file checks the
// Edge boundary: the real handler and shared/wallet-transfer-mutation.ts run
// with a scripted service client, so the assertions are what reaches the
// database function, what never does, and how its outcome is answered. The
// comparison itself is exercised against real PostgreSQL by the live suites
// named in each test (supabase/tests/local).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, loadHandler, sessionHeaders } from "./security-harness.mjs";

const TOKEN = "session-token";
const OWNER = "a0000000-0000-4000-8000-000000000001";
const TRANSFER_ID = "b0000000-0000-4000-8000-000000000001";
const CHECKING = "c0000000-0000-4000-8000-000000000001";
const SAVINGS = "c0000000-0000-4000-8000-000000000002";
const OTHER_WALLET = "c0000000-0000-4000-8000-000000000003";
const HOUSEHOLD = "d0000000-0000-4000-8000-000000000001";

/** The transfer as stored when this device made its edit. */
const original = {
  id: TRANSFER_ID,
  from_account_id: CHECKING,
  to_account_id: SAVINGS,
  amount_cents: 1000,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: null,
  created_by_user_id: OWNER,
  household_id: null,
};

/** The stored values this device's edit was made from. */
const baseline = {
  from_account_id: CHECKING,
  to_account_id: SAVINGS,
  amount_cents: 1000,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: null,
};

/** This device's edit: RM 10.00 becomes RM 15.00, with a note. */
const edit = {
  transferId: TRANSFER_ID,
  fromAccountId: CHECKING,
  toAccountId: SAVINGS,
  amountCents: 1500,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: "Rent share",
};

/** What a version 1 edit asks the database function to store. */
const editPayload = {
  transferId: TRANSFER_ID,
  fromAccountId: CHECKING,
  toAccountId: SAVINGS,
  amountCents: "1500",
  currency: "MYR",
  toAmountCents: "1500",
  toCurrency: "MYR",
  exchangeRate: "1",
  feeAmountCents: "0",
  transferContractVersion: 1,
  date: "2026-10-01",
  time: "09:30:00",
  note: "Rent share",
};
const edited = {
  ...original,
  amount_cents: 1500,
  note: "Rent share",
};

/**
 * The real update-wallet-transfer handler. `outcome(args)` stands in for
 * mutate_wallet_transfer_v2 and returns `{ data, error }` as PostgREST does.
 */
async function update(body, outcome, { signedIn = true } = {}) {
  const client = createScriptedClient({
    sessions: { [TOKEN]: OWNER },
    rpc: (_name, args) => outcome(args),
  });
  const { send } = await loadHandler("update-wallet-transfer/index.ts", { client });
  const reply = await send(body, signedIn ? sessionHeaders(TOKEN) : {});
  return {
    reply,
    calls: client.rpcCalls.map(({ name, args }) => ({
      name,
      // The handler runs in its own realm; compare plain JSON values.
      args: JSON.parse(JSON.stringify(args)),
    })),
    tableQueries: client.queries,
  };
}

const applied = (data) => () => ({ data: { applied: true, data }, error: null });
const kept = (data, conflicts) => () => ({
  data: { applied: false, conflicts, data },
  error: null,
});
const raised = (message, code) => () => ({ data: null, error: { message, code } });

function onlyCall(calls) {
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "mutate_wallet_transfer_v2");
  assert.equal(calls[0].args.p_actor_user_id, OWNER);
  assert.equal(calls[0].args.p_operation, "update");
  return calls[0].args.p_payload;
}

test("without a baseline the edit writes exactly as before", async () => {
  // Web and older builds send none; a value that is not an object is none
  // either. The database function then writes without a comparison.
  // Live: transactions.local.mjs "same-currency transfer preserves both ledger
  // legs and does not count as spending" (its later edits).
  const withoutBaseline = [
    {},
    { baseline: null },
    { baseline: ["amount_cents"] },
    { baseline: "1000" },
  ];
  for (const extra of withoutBaseline) {
    const { reply, calls, tableQueries } = await update({ ...edit, ...extra }, applied(edited));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { success: true, data: edited });
    assert.deepEqual(onlyCall(calls), editPayload);
    assert.deepEqual(tableQueries, [], "the handler reads and writes no table itself");
  }
});

test("an edit made from the stored transfer applies", async () => {
  // The baseline reaches the database function in the text form it compares
  // with (wallet_transfer_baseline_values_v2): formatting the database does
  // not keep is not a change, and only the fields sent are compared.
  // Live: transactions.local.mjs "same-currency transfer preserves both ledger
  // legs and does not count as spending" and transfers-journeys.local.mjs
  // "a cross-currency transfer with a fee moves each wallet natively, ...".
  const stored = {
    from_account_id: CHECKING,
    to_account_id: SAVINGS,
    amount_cents: "1000",
    currency: "MYR",
    date: "2026-10-01",
    time: "09:30:00",
    note: null,
  };
  const cases = [
    [baseline, stored],
    [
      {
        from_account_id: CHECKING.toUpperCase(),
        to_account_id: SAVINGS.toUpperCase(),
        amount_cents: "1000",
        currency: "myr",
        date: "2026-10-01T00:00:00.000",
        time: "09:30:00",
        note: "",
      },
      stored,
    ],
    [{ amount_cents: 1000 }, { amount_cents: "1000" }],
    // No recorded time is sent as no recorded time.
    [{ ...baseline, time: null }, { ...stored, time: null }],
  ];
  for (const [sent, compared] of cases) {
    const { reply, calls } = await update({ ...edit, baseline: sent }, applied(edited));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { success: true, data: edited });
    assert.deepEqual(onlyCall(calls), { ...editPayload, baseline: compared });
  }
});

test("a replay of an edit that already applied is not a conflict", async () => {
  // The first attempt was written but its reply was lost; the outbox sends the
  // same edit with the same baseline. The database function finds every
  // requested value already stored and answers applied, without a write.
  // Live: transfers-journeys.local.mjs "a cross-currency transfer with a fee
  // ..." ("The same edit replayed after a lost reply is already applied").
  const { reply, calls } = await update({ ...edit, baseline }, applied(edited));
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { success: true, data: edited });
  assert.equal(Object.hasOwn(reply.body, "applied"), false);
  assert.equal(calls.length, 1, "one request, never a second write");
});

test("a concurrent duplicate confirms the stored edit without a second write", async () => {
  // The lock, comparison and write are one database call, so a duplicate that
  // waited on the row lock sees the stored edit. The handler makes exactly
  // one call and no follow-up read or write of its own.
  // Live: transactions.local.mjs "two overlapping transfer edits cannot both
  // replace the same baseline" (requests queued behind a held row lock) and
  // transfers-journeys.local.mjs "overlapping edits of one cross-currency
  // transfer cannot both replace its baseline".
  const { reply, calls, tableQueries } = await update({ ...edit, baseline }, applied(edited));
  assert.deepEqual(reply.body, { success: true, data: edited });
  assert.equal(calls.length, 1);
  assert.deepEqual(tableQueries, []);
});

test("an edit made before another device's newer change leaves that change", async () => {
  // Another device changed RM 10.00 to RM 25.00 while this device's edit,
  // made from RM 10.00, waited offline. The database function keeps the
  // stored transfer and names the field; the handler answers it unchanged.
  // Live: transactions.local.mjs "same-currency transfer preserves both ledger
  // legs ..." (late edit with conflicts ["amount_cents"]).
  const newer = { ...original, amount_cents: 2500, updated_at: "2026-10-02T08:00:00+00:00" };
  const { reply } = await update({ ...edit, baseline }, kept(newer, ["amount_cents"]));
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, {
    success: true,
    applied: false,
    data: newer,
    conflicts: ["amount_cents"],
  });
});

test("a newer change to any field the baseline names keeps the whole transfer", async () => {
  // A transfer is one movement of money: the database function keeps all of
  // it and lists every changed baseline field in column order. The handler
  // passes the list through as is.
  // Live: transfers-journeys.local.mjs "a cross-currency transfer with a fee
  // ..." (late edit with conflicts ["to_amount_cents", "exchange_rate",
  // "fee_amount_cents"]).
  const cases = [
    [{ ...original, date: "2026-10-03", note: "Paid on Friday" }, ["date", "note"]],
    [{ ...original, time: null }, ["time"]],
    [{ ...original, to_account_id: OTHER_WALLET }, ["to_account_id"]],
  ];
  for (const [newer, conflicts] of cases) {
    const { reply } = await update({ ...edit, baseline }, kept(newer, conflicts));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { success: true, applied: false, data: newer, conflicts });
  }
});

test("a caller the checks refuse never receives the stored transfer", async () => {
  // Authorization runs before the comparison inside the database function, so
  // a refused caller gets only the refusal, never the stored values.
  // Live: wallets-journeys.local.mjs "contracts: Shared Space wallet operations
  // follow current membership ..." and transfers-journeys.local.mjs
  // "contracts: Shared Space cross-currency transfers follow membership ...".
  const signedOut = await update({ ...edit, baseline }, applied(edited), { signedIn: false });
  assert.equal(signedOut.reply.status, 401);
  assert.equal(signedOut.calls.length, 0, "no database call without a session");
  const refusals = [
    ["not the creator, or no longer in the Space", raised("UNAUTHORIZED", "42501"), 403, "UNAUTHORIZED"],
    ["wallets of another Space", raised("CROSS_SCOPE", "22023"), 400, "VALIDATION_ERROR"],
  ];
  for (const [label, outcome, status, code] of refusals) {
    const { reply } = await update({ ...edit, baseline }, outcome);
    assert.equal(reply.status, status, label);
    assert.equal(reply.body.success, false, label);
    assert.equal(reply.body.code, code, label);
    for (const key of ["data", "applied", "conflicts"]) {
      assert.equal(Object.hasOwn(reply.body, key), false, `${label}: ${key}`);
    }
  }

  // A creator who is still a member of the Space gets the conflict.
  const sharedNewer = { ...original, amount_cents: 2500, household_id: HOUSEHOLD };
  const { reply } = await update({ ...edit, baseline }, kept(sharedNewer, ["amount_cents"]));
  assert.deepEqual(reply.body, {
    success: true,
    applied: false,
    data: sharedNewer,
    conflicts: ["amount_cents"],
  });
});

test("a transfer deleted after the checks is neither written nor shown", async () => {
  // The database function reads the transfer under its row lock, so a
  // transfer another device deleted is simply not found.
  // Live: transfers-journeys.local.mjs "a cross-currency transfer with a fee
  // ..." (deleting twice; the edit endpoint shares the same lookup).
  const { reply } = await update({ ...edit, baseline }, raised("TRANSFER_NOT_FOUND", "P0002"));
  assert.equal(reply.status, 404);
  assert.deepEqual(reply.body, {
    success: false,
    error: "Transfer not found",
    code: "NOT_FOUND",
  });
});
