import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { localPsqlArgs } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Transfer contract version 2: wallets of different currencies, a received
// principal at a confirmed exchange rate, and an optional fee in the source
// currency that is one ordinary expense owned by the transfer. Each scenario
// writes through the real Edge Functions as a signed-in user, then reads every
// dependent surface: wallet ledger (list-wallets), wallets-overview, the
// transaction feed, Pockets, Mobile delta sync and the stored rows.

const today = new Date().toISOString().slice(0, 10);
const thisMonth = `${today.slice(0, 8)}01`;

const wallet = async (user, body) =>
  (await ok(user, "save-wallet", { currency: "EUR", openingBalanceCents: 0, ...body })).data;

async function balances(user, currency, householdId) {
  const { data } = await ok(user, "list-wallets", { currency, householdId });
  return Object.fromEntries(data.map(({ id, current_balance_cents }) => [id, current_balance_cents]));
}

async function month(user, currency, householdId) {
  const { data } = await ok(user, "wallets-overview", {
    selectedCurrency: currency, currentMonthStart: thisMonth, monthStarts: [thisMonth], householdId,
  });
  const snapshot = data.month_snapshots.find(({ month_start }) => month_start === thisMonth);
  return {
    income: snapshot.income_total_cents,
    spent: snapshot.spent_total_cents,
    wallets: Object.fromEntries(snapshot.wallet_balances.map(({ wallet_id, balance_cents }) => [wallet_id, balance_cents])),
  };
}

async function feed(user, args = {}) {
  const { items } = unwrap(await user.client.rpc("get_user_transactions_page_v6", {
    p_user_id: user.id, p_start_date: today, p_end_date: today, p_include_transfers: true, ...args,
  }));
  return items;
}

async function planPockets(user, pockets) {
  unwrap(await user.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const plan = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: today,
    p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.reduce((total, { budgetAmountCents }) => total + budgetAmountCents, 0),
      pockets: pockets.map((pocket) => ({ rolloverGroupId: randomUUID(), currencyTracking: "all", ...pocket })),
    },
  }));
  assert.equal(plan.success, true, JSON.stringify(plan));
}

async function pocketSpend(user) {
  const pockets = unwrap(await user.client.rpc("get_pockets_month_v3", {
    p_user_id: user.id, p_scope: "personal", p_budget_month: today,
    p_currency: "EUR", p_include_projected_recurring: false,
  }));
  return Object.fromEntries(pockets.envelopes.map(({ name, spent_cents }) => [name, spent_cents]));
}

const pull = async (user, cursor = 0) => unwrap(await user.client.rpc("mobile_sync_pull_v1", {
  p_user_id: user.id, p_cursor: cursor, p_verify: true,
}));

const storedTransfer = async (id) => (await sqlJson(`select id, from_account_id, to_account_id,
    amount_cents::int, currency, to_amount_cents::int, to_currency, exchange_rate::text,
    fee_amount_cents::int, fee_expense_id, transfer_contract_version, note
  from public.account_transfers where id = ${literal(id)}`))[0] ?? null;

const storedFee = async (id) => (await sqlJson(`select id, account_id, amount_cents::int, currency, category,
    type::text, transfer_fee_transfer_id, deleted_at is not null as deleted,
    analytics_spending_multiplier::int as multiplier, analytics_counts_toward_income as income
  from public.expenses where id = ${literal(id)}`))[0] ?? null;

test("regression: a cross-currency transfer with a fee moves each wallet natively, counts only the fee as spending and keeps edits, retries, sync and deletion consistent", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 100_000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  await planPockets(owner, [{ name: "Fees", budgetAmountCents: 10_000, categories: ["bank fees"] }]);
  const start = await pull(owner);

  const create = {
    fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 10_825, toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250,
    transferContractVersion: 2, date: today, time: "08:30:00", note: "Synthetic move", clientRecordId: randomUUID(),
  };

  // Refusals write nothing.
  const ownRows = () => sqlJson(`select id from public.account_transfers where created_by_user_id = ${literal(owner.id)}`);
  for (const [changes, error] of [
    [{ toAmountCents: 10_826 }, "The received amount must equal the amount times the exchange rate"],
    [{ toCurrency: "EUR", toAmountCents: 10_000, exchangeRate: "1" }, "Transfer currency must match both wallet currencies"],
    [{ exchangeRate: "0", toAmountCents: 10_825 }, "exchangeRate must be > 0"],
    [{ feeAmountCents: -1 }, "feeAmountCents must be >= 0"],
    [{ transferContractVersion: undefined }, "Send transferContractVersion 2 with received amounts"],
    [{ transferContractVersion: 3 }, "Unsupported transferContractVersion"],
  ]) {
    const reply = await refused(owner, "create-wallet-transfer", { ...create, ...changes }, 400);
    assert.deepEqual([reply.code, reply.error], ["VALIDATION_ERROR", error]);
  }
  const legacy = await refused(owner, "create-wallet-transfer", {
    fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", date: today,
  }, 400);
  assert.equal(legacy.error, "Transfer currency must match both wallet currencies", "version 1 stays same-currency");
  assert.equal((await refused(other, "create-wallet-transfer", create, 403)).code, "UNAUTHORIZED",
    "another user's wallets");
  // Two days ahead is later than today in every time zone.
  const future = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  assert.equal((await refused(owner, "create-wallet-transfer", { ...create, date: future }, 422)).code,
    "TRANSFER_DATE_IN_FUTURE");
  assert.deepEqual(await ownRows(), []);
  assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: 100_000 });

  // Three concurrent submissions of one create apply once.
  const replies = await Promise.all([1, 2, 3].map(() => ok(owner, "create-wallet-transfer", create)));
  const saved = replies[0].data;
  assert.equal(new Set(replies.map(({ data }) => data.id)).size, 1);
  assert.equal((await refused(owner, "create-wallet-transfer", { ...create, toAmountCents: 10_826, exchangeRate: "1.0826" }, 409)).code,
    "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(await ownRows(), [{ id: saved.id }]);
  const feeId = saved.fee_expense_id;
  assert.ok(feeId, "the fee has its own expense");
  assert.equal(saved.fee_expense.id, feeId);
  assert.deepEqual(await storedTransfer(saved.id), {
    id: saved.id, from_account_id: euros.id, to_account_id: dollars.id,
    amount_cents: 10_000, currency: "EUR", to_amount_cents: 10_825, to_currency: "USD", exchange_rate: "1.0825",
    fee_amount_cents: 250, fee_expense_id: feeId, transfer_contract_version: 2, note: "Synthetic move",
  });
  assert.deepEqual(await storedFee(feeId), {
    id: feeId, account_id: euros.id, amount_cents: 250, currency: "EUR", category: "bank fees", type: "expense",
    transfer_fee_transfer_id: saved.id, deleted: false, multiplier: 1, income: false,
  });

  // Each wallet moves in its own currency; only the fee is spending.
  const expectAll = async ({ eur, usd, fee }) => {
    assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: eur });
    assert.deepEqual(await balances(owner, "USD"), { [dollars.id]: usd });
    assert.deepEqual(await month(owner, "EUR"), { income: 0, spent: fee, wallets: { [euros.id]: eur } });
    assert.deepEqual(await month(owner, "USD"), { income: 0, spent: 0, wallets: { [dollars.id]: usd } });
    assert.deepEqual(await pocketSpend(owner), { Fees: fee });
  };
  await expectAll({ eur: 100_000 - 10_000 - 250, usd: 5000 + 10_825, fee: 250 });

  // Rows stay native: the euro feed lists the source leg and the fee, the
  // dollar feed the received leg. Every leg carries the transfer's values.
  const eurRows = await feed(owner, { p_currencies: ["EUR"] });
  assert.deepEqual(eurRows.map(({ id, amount_cents, currency }) => [id, amount_cents, currency]).sort(), [
    [feeId, 250, "EUR"], [`transfer:${saved.id}:out`, 10_000, "EUR"],
  ].sort());
  const [incoming] = await feed(owner, { p_currencies: ["USD"] });
  assert.deepEqual({
    id: incoming.id, amount: incoming.amount_cents, currency: incoming.currency, account: incoming.account_id,
    source: incoming.source_amount_cents, sourceCurrency: incoming.source_currency, rate: incoming.exchange_rate,
    fee: incoming.fee_amount_cents, feeId: incoming.fee_expense_id, version: incoming.transfer_contract_version,
    multiplier: incoming.analytics_spending_multiplier, income: incoming.analytics_counts_toward_income,
  }, {
    id: `transfer:${saved.id}:in`, amount: 10_825, currency: "USD", account: dollars.id,
    source: 10_000, sourceCurrency: "EUR", rate: "1.0825", fee: 250, feeId, version: 2, multiplier: 0, income: false,
  });
  assert.equal(eurRows.find(({ id }) => id === feeId).transfer_fee_transfer_id, saved.id);
  assert.deepEqual((await feed(owner, { p_currencies: ["EUR", "USD"], p_type: "expense" })).map(({ id }) => id), [feeId],
    "principals are never spending");
  assert.deepEqual((await feed(owner, { p_currencies: ["USD"], p_account_id: dollars.id })).map(({ id, amount_cents }) => [id, amount_cents]),
    [[`transfer:${saved.id}:in`, 10_825]]);

  const created = await pull(owner, start.horizon);
  const synced = Object.fromEntries([...created.transactions, ...created.transfers].map((row) => [row.id, row]));
  assert.deepEqual([synced[`transfer:${saved.id}:in`]?.amount_cents, synced[`transfer:${saved.id}:in`]?.currency,
    synced[`transfer:${saved.id}:out`]?.amount_cents, synced[`transfer:${saved.id}:out`]?.currency,
    synced[`transfer:${saved.id}:in`]?.to_amount_cents, synced[`transfer:${saved.id}:out`]?.exchange_rate,
    synced[feeId]?.amount_cents, synced[feeId]?.transfer_fee_transfer_id],
  [10_825, "USD", 10_000, "EUR", 10_825, "1.0825", 250, saved.id]);

  // A later quote never reprices a recorded transfer.
  await sql(`insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('EUR', ${literal(today)}, '{"EUR":1,"USD":2.5}', 'local-qa-transfers')
    on conflict (base_currency, rate_date) do update set rates = excluded.rates`);
  assert.equal((await storedTransfer(saved.id)).to_amount_cents, 10_825);
  await expectAll({ eur: 89_750, usd: 15_825, fee: 250 });

  // An edit made from the stored values applies; both legs and the fee move together.
  const baseline = {
    from_account_id: euros.id, to_account_id: dollars.id, amount_cents: 10_000, currency: "EUR",
    to_amount_cents: 10_825, to_currency: "USD", exchange_rate: "1.0825", fee_amount_cents: 250,
    date: today, time: "08:30:00", note: "Synthetic move",
  };
  const edit = {
    ...create, clientRecordId: undefined, transferId: saved.id,
    toAmountCents: 11_000, exchangeRate: "1.1", feeAmountCents: 300, baseline,
  };
  const edited = await ok(owner, "update-wallet-transfer", edit);
  assert.equal(edited.applied, undefined);
  assert.deepEqual([edited.data.to_amount_cents, edited.data.fee_amount_cents, edited.data.fee_expense_id],
    [11_000, 300, feeId]);
  await expectAll({ eur: 100_000 - 10_000 - 300, usd: 5000 + 11_000, fee: 300 });
  assert.equal((await storedFee(feeId)).amount_cents, 300);

  // The same edit replayed after a lost reply is already applied.
  const replayed = await ok(owner, "update-wallet-transfer", edit);
  assert.equal(replayed.applied, undefined);
  assert.equal(replayed.data.to_amount_cents, 11_000);
  // An edit made from the old values never undoes the newer one.
  const late = await ok(owner, "update-wallet-transfer", { ...edit, toAmountCents: 10_900, exchangeRate: "1.09" });
  assert.equal(late.applied, false);
  assert.deepEqual(late.conflicts, ["to_amount_cents", "exchange_rate", "fee_amount_cents"]);
  assert.equal(late.data.to_amount_cents, 11_000);
  // An app that only knows version 1 cannot overwrite a received amount or a fee.
  const old = await refused(owner, "update-wallet-transfer", {
    transferId: saved.id, fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", date: today,
  }, 409);
  assert.equal(old.code, "TRANSFER_CLIENT_UPDATE_REQUIRED");
  assert.equal((await refused(other, "update-wallet-transfer", edit, 403)).code, "UNAUTHORIZED");
  assert.equal((await storedTransfer(saved.id)).to_amount_cents, 11_000);

  // Removing the fee removes its spending; adding one back reuses its row.
  const noFee = await ok(owner, "update-wallet-transfer", {
    ...edit, feeAmountCents: 0, baseline: { ...baseline, to_amount_cents: 11_000, exchange_rate: "1.1", fee_amount_cents: 300 },
  });
  assert.equal(noFee.data.fee_expense, null);
  assert.equal((await storedFee(feeId)).deleted, true);
  await expectAll({ eur: 90_000, usd: 16_000, fee: 0 });
  const feeBack = await ok(owner, "update-wallet-transfer", {
    ...edit, feeAmountCents: 120, baseline: { fee_amount_cents: 0 },
  });
  assert.equal(feeBack.data.fee_expense_id, feeId);
  assert.deepEqual([(await storedFee(feeId)).deleted, (await storedFee(feeId)).amount_cents], [false, 120]);
  await expectAll({ eur: 89_880, usd: 16_000, fee: 120 });

  // An app that predates fees deletes the fee as an ordinary expense: the
  // transfer follows instead of refusing, so nothing is stuck in its queue.
  await ok(owner, "delete-expense", { expenseId: feeId });
  assert.deepEqual([(await storedTransfer(saved.id)).fee_amount_cents, (await storedTransfer(saved.id)).fee_expense_id],
    [0, feeId]);
  await expectAll({ eur: 90_000, usd: 16_000, fee: 0 });

  const beforeDelete = await pull(owner, created.horizon);
  assert.deepEqual(beforeDelete.transfers.filter(({ id }) => id.includes(saved.id))
    .map(({ id, amount_cents, fee_amount_cents }) => [id, amount_cents, fee_amount_cents]),
  [[`transfer:${saved.id}:in`, 11_000, 0], [`transfer:${saved.id}:out`, 10_000, 0]],
  "the follow-up of a deleted fee reaches other devices");
  assert.ok(beforeDelete.removedTransactionIds.includes(feeId));
  await ok(owner, "update-wallet-transfer", { ...edit, feeAmountCents: 75, baseline: {} });
  assert.equal((await storedFee(feeId)).deleted, false);
  assert.equal((await refused(other, "delete-wallet-transfer", { transferId: saved.id }, 403)).code, "UNAUTHORIZED");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await ok(owner, "delete-wallet-transfer", { transferId: saved.id })).data.id, saved.id);
  }
  assert.equal(await storedTransfer(saved.id), null);
  assert.equal((await storedFee(feeId)).deleted, true, "the fee leaves with its transfer");
  await expectAll({ eur: 100_000, usd: 5000, fee: 0 });
  const removed = await pull(owner, beforeDelete.horizon);
  assert.deepEqual(removed.removedTransferIds, [saved.id]);
  assert.deepEqual(removed.transfers, []);
  assert.ok(removed.removedTransactionIds.includes(feeId), "the fee is removed on every device");
  assert.ok(removed.transactions.every(({ id }) => id !== feeId));
});

test("regression: received principals round once, half up, in hundredths of every currency", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 50_000 });
  const yen = await wallet(owner, { name: "Synthetic yen", currency: "JPY" });
  // Omani rial: a three-decimal currency, stored in hundredths like every other.
  const rials = await wallet(owner, { name: "Synthetic rials", currency: "OMR" });
  const transfer = (overrides) => ({
    fromAccountId: euros.id, toAccountId: yen.id, amountCents: 1234, currency: "EUR", toCurrency: "JPY",
    transferContractVersion: 2, date: today, clientRecordId: randomUUID(), ...overrides,
  });

  // 12.34 EUR at 161.237 is 1989.664... JPY: stored as 198966.
  await refused(owner, "create-wallet-transfer", transfer({ exchangeRate: "161.237", toAmountCents: 198_967 }), 400);
  const rated = (await ok(owner, "create-wallet-transfer", transfer({ exchangeRate: "161.237", toAmountCents: 198_966 }))).data;
  // Received amount typed by the user: the client derives the rate.
  const typed = (await ok(owner, "create-wallet-transfer", transfer({
    exchangeRate: "161.264181523500810372771475", toAmountCents: 199_000,
  }))).data;
  // An exact half rounds up.
  const half = (await ok(owner, "create-wallet-transfer", transfer({
    amountCents: 1, exchangeRate: "2.5", toAmountCents: 3,
  }))).data;
  await refused(owner, "create-wallet-transfer", transfer({ amountCents: 1, exchangeRate: "2.5", toAmountCents: 2 }), 400);
  // An exponent is the same decimal, stored in plain form.
  const omr = (await ok(owner, "create-wallet-transfer", transfer({
    toAccountId: rials.id, toCurrency: "OMR", amountCents: 100_000, exchangeRate: "3.3e-1", toAmountCents: 33_000,
  }))).data;
  // A JSON number rate.
  const numeric = (await ok(owner, "create-wallet-transfer", transfer({
    toAccountId: rials.id, toCurrency: "OMR", amountCents: 1000, exchangeRate: 0.4123, toAmountCents: 412,
  }))).data;
  assert.deepEqual(
    [rated.to_amount_cents, typed.to_amount_cents, half.to_amount_cents, omr.to_amount_cents, numeric.to_amount_cents],
    [198_966, 199_000, 3, 33_000, 412]);
  assert.equal((await storedTransfer(typed.id)).exchange_rate, "161.264181523500810372771475");
  assert.equal((await storedTransfer(omr.id)).exchange_rate, "0.33");
  assert.equal((await storedTransfer(numeric.id)).exchange_rate, "0.4123");
  assert.deepEqual(await balances(owner, "JPY"), { [yen.id]: 198_966 + 199_000 + 3 });
  assert.deepEqual(await balances(owner, "OMR"), { [rials.id]: 33_412 });
  assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: 50_000 - 1234 - 1234 - 1 - 100_000 - 1000 });

  // Same currency in version 2: received equals sent at rate 1.
  const second = await wallet(owner, { name: "Synthetic second euros" });
  await refused(owner, "create-wallet-transfer", transfer({
    toAccountId: second.id, toCurrency: "EUR", exchangeRate: "1.01", toAmountCents: 1246,
  }), 400);
  const same = (await ok(owner, "create-wallet-transfer", transfer({
    toAccountId: second.id, toCurrency: "EUR", exchangeRate: "1", toAmountCents: 1234,
  }))).data;
  assert.deepEqual([same.to_amount_cents, same.transfer_contract_version], [1234, 2]);
});

// Create idempotency: the same clientRecordId with the same request returns
// the stored transfer; with a different one (even only the date or the clock)
// it is refused and moves nothing. `date` is a calendar date taken as
// written (a time or offset after it is ignored, never converted); `time` is
// a wall clock with no offset, so a clock with an offset is not "the same
// instant elsewhere" but an invalid clock.
test("regression: a create retry replays only an identical request; another date or clock is a conflict and nothing moves twice", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 100_000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD" });
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const request = {
    fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 10_825, toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250,
    transferContractVersion: 2, date: today, time: "08:30:00", clientRecordId: randomUUID(),
  };
  const { data: first } = await ok(owner, "create-wallet-transfer", request);

  // The same request, the date written with a time or an offset after it.
  for (const date of [today, `${today}T00:00:00Z`, `${today}T23:30:00-11:00`, `${today}T00:30:00+14:00`]) {
    assert.equal((await ok(owner, "create-wallet-transfer", { ...request, date })).data.id, first.id, date);
  }
  // Another calendar date or another clock with the same key.
  for (const changes of [{ date: yesterday }, { time: "08:31:00" }, { time: "08:30:01" }, { time: null }, { time: undefined }]) {
    assert.equal((await refused(owner, "create-wallet-transfer", { ...request, ...changes }, 409)).code,
      "IDEMPOTENCY_CONFLICT", JSON.stringify(changes));
  }
  // A clock with an offset is not accepted at all.
  for (const time of ["08:30:00Z", "08:30:00+02:00", "06:30:00-02:00"]) {
    assert.equal((await refused(owner, "create-wallet-transfer", { ...request, time }, 400)).error, "Invalid time", time);
  }
  // Concurrent retries, one identical and one with another clock.
  const raced = await Promise.all([
    call(owner, "create-wallet-transfer", request),
    call(owner, "create-wallet-transfer", { ...request, time: "09:00:00" }),
  ]);
  assert.deepEqual(raced.map(({ status }) => status).sort(), [200, 409]);

  const rows = await sqlJson(`select id, date::text, time::text, amount_cents::int, to_amount_cents::int,
      fee_amount_cents::int, fee_expense_id from public.account_transfers where created_by_user_id = ${literal(owner.id)}`);
  assert.deepEqual(rows, [{
    id: first.id, date: today, time: "08:30:00", amount_cents: 10_000, to_amount_cents: 10_825,
    fee_amount_cents: 250, fee_expense_id: first.fee_expense_id,
  }], "exactly one transfer, as first recorded");
  assert.deepEqual(await sqlJson(`select id, amount_cents::int from public.expenses
    where transfer_fee_transfer_id = ${literal(first.id)} and deleted_at is null`),
  [{ id: first.fee_expense_id, amount_cents: 250 }], "one fee");
  assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: 100_000 - 10_000 - 250 });
  assert.deepEqual(await balances(owner, "USD"), { [dollars.id]: 10_825 });
  assert.equal((await month(owner, "EUR")).spent, 250);
});

test("regression: overlapping edits of one cross-currency transfer cannot both replace its baseline", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 20_000 });
  const pounds = await wallet(owner, { name: "Synthetic pounds", currency: "GBP" });
  const { data: saved } = await ok(owner, "create-wallet-transfer", {
    fromAccountId: euros.id, toAccountId: pounds.id, amountCents: 1000, currency: "EUR",
    toAmountCents: 850, toCurrency: "GBP", exchangeRate: "0.85", transferContractVersion: 2,
    date: today, clientRecordId: randomUUID(),
  });
  const edit = (toAmountCents, exchangeRate) => ok(owner, "update-wallet-transfer", {
    transferId: saved.id, fromAccountId: euros.id, toAccountId: pounds.id, amountCents: 1000, currency: "EUR",
    toAmountCents, toCurrency: "GBP", exchangeRate, transferContractVersion: 2, date: today,
    baseline: { to_amount_cents: 850, exchange_rate: "0.85" },
  });
  const replies = await Promise.all([edit(860, "0.86"), edit(870, "0.87")]);
  const applied = replies.filter((reply) => reply.applied !== false);
  assert.equal(applied.length, 1, "only one incompatible write may apply");
  const rejected = replies.find((reply) => reply.applied === false);
  assert.deepEqual(rejected.conflicts, ["to_amount_cents", "exchange_rate"]);
  assert.equal(rejected.data.to_amount_cents, applied[0].data.to_amount_cents);
  assert.deepEqual(await balances(owner, "GBP"), { [pounds.id]: applied[0].data.to_amount_cents });
  assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: 19_000 });
});

test("contracts: Shared Space cross-currency transfers follow membership, and deleting a wallet removes the transfer's fee", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const shared = await wallet(owner, { name: "Shared euros", householdId, openingBalanceCents: 30_000 });
  // The first dollar wallet is the Space's default and cannot be deleted.
  const spare = await wallet(owner, { name: "Shared default dollars", householdId, currency: "USD" });
  const travel = await wallet(owner, { name: "Shared dollars", householdId, currency: "USD" });
  const body = {
    fromAccountId: shared.id, toAccountId: travel.id, amountCents: 5000, currency: "EUR",
    toAmountCents: 5400, toCurrency: "USD", exchangeRate: "1.08", feeAmountCents: 150,
    transferContractVersion: 2, date: today,
  };
  assert.equal((await refused(outsider, "create-wallet-transfer", body, 403)).code, "UNAUTHORIZED");
  const { data: saved } = await ok(member, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() });
  assert.equal(saved.household_id, householdId);
  assert.equal((await storedFee(saved.fee_expense_id)).account_id, shared.id);
  assert.deepEqual(await balances(owner, "EUR", householdId), { [shared.id]: 30_000 - 5000 - 150 });
  assert.deepEqual(await balances(owner, "USD", householdId), { [spare.id]: 0, [travel.id]: 5400 });
  assert.equal((await month(owner, "EUR", householdId)).spent, 150, "every member sees the fee as Space spending");
  // Only the member who recorded the transfer may change it.
  assert.equal((await refused(owner, "update-wallet-transfer", { ...body, transferId: saved.id }, 403)).code, "UNAUTHORIZED");

  // Deleting the destination wallet removes the transfer and its fee.
  await ok(owner, "delete-wallet", { accountId: travel.id, confirmDestructiveDelete: true });
  assert.equal(await storedTransfer(saved.id), null);
  assert.equal((await storedFee(saved.fee_expense_id)).deleted, true);
  assert.deepEqual(await balances(owner, "EUR", householdId), { [shared.id]: 30_000 });
  assert.equal((await month(owner, "EUR", householdId)).spent, 0);
});

const monthStart = (monthsBack) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 10);
};

// One month of the overview (income, spending and wallet balances at month end).
async function monthOf(user, currency, start, householdId) {
  const { data } = await ok(user, "wallets-overview", {
    selectedCurrency: currency, currentMonthStart: thisMonth, monthStarts: [start], householdId,
  });
  const snapshot = data.month_snapshots.find(({ month_start }) => month_start === start);
  assert(snapshot, `no snapshot for ${start}`);
  return {
    income: snapshot.income_total_cents,
    spent: snapshot.spent_total_cents,
    wallets: Object.fromEntries(snapshot.wallet_balances.map(({ wallet_id, balance_cents }) => [wallet_id, balance_cents])),
  };
}

const entry = (overrides = {}) => ({
  amount: 10, category: "groceries", currency: "EUR", date: today, accountId: null,
  categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

// Real overlap: one psql transaction holds `lockSql` open (it must print the
// fixture id), each request starts only after the previous one is visibly
// queued behind that lock (pg_blocking_pids), and the lock is released once
// all of them wait. The queue order is therefore the order given, and every
// request that needs more locks competes for them with the others already
// holding some. Returns every reply in request order.
async function queuedBehindLock(lockSql, requests) {
  const tag = `qa-transfer-lock-${randomUUID().slice(0, 8)}`;
  const fixtureId = randomUUID();
  const lock = spawn("psql", [...localPsqlArgs(), "-v", `fixture_id=${fixtureId}`],
    { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  const replies = [];
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '20s';
      set local idle_in_transaction_session_timeout = '60s';
      set local application_name = '${tag}';
      ${lockSql}
    `);
    assert.equal((await lines.next()).value, fixtureId);
    for (const [index, request] of requests.entries()) {
      replies.push(request().then((value) => ({ value }), (error) => ({ error })));
      let queued = 0;
      const deadline = Date.now() + 20_000;
      while (queued < index + 1 && Date.now() < deadline) {
        const { stdout } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", `
          with recursive blocked(pid) as (
            select pid from pg_stat_activity where application_name = '${tag}'
            union
            select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
          )
          select count(*) - 1 from blocked;`], { timeout: 5000 });
        queued = Number(stdout.trim());
        if (queued < index + 1) await delay(50);
      }
      assert.equal(queued >= index + 1, true, `request ${index + 1} must queue behind the fixture's lock`);
    }
    lock.stdin.end("commit;\n");
    assert.equal((await closed)[0], 0);
    return (await Promise.all(replies)).map((reply) => {
      if (reply.error) throw reply.error;
      return reply.value;
    });
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
    await Promise.allSettled(replies);
  }
}

const lockTransfer = (id) =>
  `select :'fixture_id' from public.account_transfers where id = ${literal(id)} for update;`;

const liveFees = (transferId) => sqlJson(`select id, account_id, amount_cents::int, currency, date::text
  from public.expenses where transfer_fee_transfer_id = ${literal(transferId)} and deleted_at is null`);

test("regression: an edit that moves a transfer to other wallets, currencies and a past month moves both legs and its one fee together and changes nothing else", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const eurA = await wallet(owner, { name: "Synthetic euros A", openingBalanceCents: 100_000 });
  const eurB = await wallet(owner, { name: "Synthetic euros B", openingBalanceCents: 50_000 });
  const usd = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const gbp = await wallet(owner, { name: "Synthetic pounds", currency: "GBP" });
  const earlier = `${monthStart(1).slice(0, 8)}15`;

  // History that this edit must never touch: one expense and one other transfer.
  const groceries = (await ok(owner, "save-expense", entry({ amount: 10, accountId: eurA.id }))).data;
  const bystander = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: eurB.id, toAccountId: eurA.id, amountCents: 2000, currency: "EUR", date: today, clientRecordId: randomUUID(),
  })).data;
  const saved = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: eurA.id, toAccountId: usd.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2,
    date: today, time: "08:30:00", clientRecordId: randomUUID(),
  })).data;
  const feeId = saved.fee_expense_id;
  const untouched = async () => ({
    groceries: (await sqlJson(`select * from public.expenses where id = ${literal(groceries.id)}`))[0],
    bystander: (await sqlJson(`select * from public.account_transfers where id = ${literal(bystander.id)}`))[0],
  });
  const history = await untouched();

  // 10.00 EUR spent; EUR A paid 100.00 + 2.50 fee and got 20.00 from EUR B.
  assert.deepEqual(await balances(owner, "EUR"), { [eurA.id]: 100_000 - 1000 + 2000 - 10_000 - 250, [eurB.id]: 48_000 });
  const horizon = (await pull(owner)).horizon;

  const edit = (changes, baseline) => ok(owner, "update-wallet-transfer", {
    transferId: saved.id, fromAccountId: eurA.id, toAccountId: usd.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 10_825, toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2,
    date: today, time: "08:30:00", ...changes, baseline,
  });
  const syncedSince = async (cursor) => {
    const delta = await pull(owner, cursor);
    return { delta, ids: [...delta.transfers.map(({ id }) => id), ...delta.transactions.map(({ id }) => id)].sort() };
  };

  // 1. The received side moves to a pound wallet at another rate.
  await edit({ toAccountId: gbp.id, toAmountCents: 8500, toCurrency: "GBP", exchangeRate: "0.85" },
    { to_account_id: usd.id, to_amount_cents: 10_825, to_currency: "USD", exchange_rate: "1.0825" });
  assert.deepEqual(await balances(owner, "EUR"), { [eurA.id]: 90_750, [eurB.id]: 48_000 });
  assert.deepEqual(await balances(owner, "USD"), { [usd.id]: 5000 });
  assert.deepEqual(await balances(owner, "GBP"), { [gbp.id]: 8500 });
  assert.deepEqual(await liveFees(saved.id), [{ id: feeId, account_id: eurA.id, amount_cents: 250, currency: "EUR", date: today }]);
  const first = await syncedSince(horizon);
  assert.deepEqual(first.ids.filter((id) => id !== feeId),
    [`transfer:${saved.id}:in`, `transfer:${saved.id}:out`].sort(), "only this transfer (and its fee) is re-sent");
  assert.deepEqual([first.delta.transfers.find(({ id }) => id.endsWith(":in")).currency,
    first.delta.transfers.find(({ id }) => id.endsWith(":in")).amount_cents], ["GBP", 8500]);

  // 2. The source wallet, the fee and the date change: the fee follows into
  // last month; this month keeps only the groceries as spending.
  const second = await edit({
    fromAccountId: eurB.id, toAccountId: gbp.id, toAmountCents: 8500, toCurrency: "GBP", exchangeRate: "0.85",
    feeAmountCents: 400, date: earlier,
  }, { from_account_id: eurA.id, to_account_id: gbp.id, fee_amount_cents: 250, date: today });
  assert.equal(second.applied, undefined);
  assert.deepEqual(await balances(owner, "EUR"), { [eurA.id]: 101_000, [eurB.id]: 50_000 - 2000 - 10_000 - 400 });
  assert.deepEqual(await liveFees(saved.id), [{ id: feeId, account_id: eurB.id, amount_cents: 400, currency: "EUR", date: earlier }]);
  assert.deepEqual(await monthOf(owner, "EUR", thisMonth), { income: 0, spent: 1000, wallets: { [eurA.id]: 101_000, [eurB.id]: 37_600 } });
  assert.deepEqual(await monthOf(owner, "EUR", monthStart(1)), {
    income: 0, spent: 400, wallets: { [eurA.id]: 100_000, [eurB.id]: 50_000 - 10_000 - 400 },
  });
  assert.deepEqual((await feed(owner, { p_currencies: ["EUR"], p_start_date: earlier, p_end_date: earlier })).map(({ id, account_id, amount_cents }) => [id, account_id, amount_cents]).sort(),
    [[feeId, eurB.id, 400], [`transfer:${saved.id}:out`, eurB.id, 10_000]].sort());

  // 3. Both currencies change: a dollar wallet now pays euros into EUR A.
  await ok(owner, "update-wallet-transfer", {
    transferId: saved.id, fromAccountId: usd.id, toAccountId: eurA.id, amountCents: 3000, currency: "USD",
    toAmountCents: 2790, toCurrency: "EUR", exchangeRate: "0.93", feeAmountCents: 100, transferContractVersion: 2,
    date: earlier, time: "08:30:00",
    baseline: { from_account_id: eurB.id, to_account_id: gbp.id, amount_cents: 10_000, currency: "EUR",
      to_amount_cents: 8500, to_currency: "GBP", exchange_rate: "0.85", fee_amount_cents: 400 },
  });
  assert.deepEqual(await balances(owner, "EUR"), { [eurA.id]: 101_000 + 2790, [eurB.id]: 48_000 });
  assert.deepEqual(await balances(owner, "USD"), { [usd.id]: 5000 - 3000 - 100 });
  assert.deepEqual(await balances(owner, "GBP"), { [gbp.id]: 0 });
  assert.deepEqual(await liveFees(saved.id), [{ id: feeId, account_id: usd.id, amount_cents: 100, currency: "USD", date: earlier }]);
  assert.deepEqual(await monthOf(owner, "USD", monthStart(1)), { income: 0, spent: 100, wallets: { [usd.id]: 1900 } });
  assert.deepEqual(await monthOf(owner, "EUR", monthStart(1)), { income: 0, spent: 0, wallets: { [eurA.id]: 102_790, [eurB.id]: 50_000 } });
  assert.deepEqual(await monthOf(owner, "EUR", thisMonth), { income: 0, spent: 1000, wallets: { [eurA.id]: 103_790, [eurB.id]: 48_000 } });
  assert.deepEqual(await monthOf(owner, "GBP", thisMonth), { income: 0, spent: 0, wallets: { [gbp.id]: 0 } });
  assert.deepEqual(await storedFee(feeId), {
    id: feeId, account_id: usd.id, amount_cents: 100, currency: "USD", category: "bank fees", type: "expense",
    transfer_fee_transfer_id: saved.id, deleted: false, multiplier: 1, income: false,
  });
  const legs = (await syncedSince(horizon)).delta.transfers.filter(({ id }) => id.includes(saved.id));
  assert.deepEqual(legs.map(({ id, amount_cents, currency }) => [id, amount_cents, currency]).sort(),
    [[`transfer:${saved.id}:in`, 2790, "EUR"], [`transfer:${saved.id}:out`, 3000, "USD"]].sort());

  // Nothing outside the edited transfer changed, and there is still one fee row.
  assert.deepEqual(await untouched(), history);
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.expenses where transfer_fee_transfer_id = ${literal(saved.id)}`), [{ n: 1 }]);
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.account_transfers where created_by_user_id = ${literal(owner.id)}`), [{ n: 2 }]);

  // Deleting it returns every wallet to its history without the transfer.
  await ok(owner, "delete-wallet-transfer", { transferId: saved.id });
  assert.deepEqual(await balances(owner, "EUR"), { [eurA.id]: 101_000, [eurB.id]: 48_000 });
  assert.deepEqual(await balances(owner, "USD"), { [usd.id]: 5000 });
  assert.deepEqual(await monthOf(owner, "USD", monthStart(1)), { income: 0, spent: 0, wallets: { [usd.id]: 5000 } });
  assert.deepEqual(await untouched(), history);
});

test("regression: a fee edited as an ordinary expense by an older app is followed by its transfer, and moving it to another wallet detaches it for good", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const main = await wallet(owner, { name: "Synthetic main", openingBalanceCents: 100_000 });
  const other = await wallet(owner, { name: "Synthetic other" });
  const usd = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const body = (overrides) => ({
    fromAccountId: main.id, toAccountId: usd.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today, ...overrides,
  });
  const saved = (await ok(owner, "create-wallet-transfer", body({ clientRecordId: randomUUID() }))).data;
  const feeId = saved.fee_expense_id;
  const horizon = (await pull(owner)).horizon;

  // A new amount becomes the transfer's fee: the wallet, the overview and
  // the other devices all see 4.00.
  const repriced = await ok(owner, "update-expense", {
    expenseId: feeId, updates: { amount_cents: 400 }, baseline: { amount_cents: 250, currency: "EUR" },
  });
  assert.equal(repriced.data.amount_cents, 400);
  assert.equal((await storedTransfer(saved.id)).fee_amount_cents, 400);
  assert.deepEqual(await balances(owner, "EUR"), { [main.id]: 100_000 - 10_000 - 400, [other.id]: 0 });
  assert.deepEqual(await balances(owner, "USD"), { [usd.id]: 15_825 });
  assert.deepEqual(await month(owner, "EUR"), { income: 0, spent: 400, wallets: { [main.id]: 89_600, [other.id]: 0 } });
  const repricedLegs = (await pull(owner, horizon)).transfers.filter(({ id }) => id.includes(saved.id));
  assert.deepEqual(repricedLegs.map(({ id, fee_amount_cents }) => [id, fee_amount_cents]).sort(),
    [[`transfer:${saved.id}:in`, 400], [`transfer:${saved.id}:out`, 400]].sort());
  // The transfer's own baseline now describes the new fee.
  const stale = await ok(owner, "update-wallet-transfer", {
    ...body({ feeAmountCents: 300 }), transferId: saved.id, baseline: { fee_amount_cents: 250 },
  });
  assert.equal(stale.applied, false);
  assert.deepEqual(stale.conflicts, ["fee_amount_cents"]);
  assert.equal((await storedFee(feeId)).amount_cents, 400);

  // Moving the fee to another wallet makes it an ordinary expense there.
  await ok(owner, "update-expense", {
    expenseId: feeId, updates: { account_id: other.id }, baseline: { account_id: main.id },
  });
  assert.deepEqual([(await storedTransfer(saved.id)).fee_amount_cents, (await storedTransfer(saved.id)).fee_expense_id], [0, null]);
  assert.deepEqual(await sqlJson(`select account_id, transfer_fee_transfer_id, deleted_at is not null as deleted
    from public.expenses where id = ${literal(feeId)}`), [{ account_id: other.id, transfer_fee_transfer_id: null, deleted: false }]);
  assert.deepEqual(await balances(owner, "EUR"), { [main.id]: 90_000, [other.id]: -400 });
  assert.deepEqual((await month(owner, "EUR")).spent, 400, "still spending, now an ordinary expense");

  // A later transfer fee is a new row; deleting the transfer leaves the detached expense alone.
  const fee = await ok(owner, "update-wallet-transfer", {
    ...body({ feeAmountCents: 150 }), transferId: saved.id, baseline: { fee_amount_cents: 0 },
  });
  assert.notEqual(fee.data.fee_expense_id, feeId);
  assert.deepEqual(await balances(owner, "EUR"), { [main.id]: 100_000 - 10_000 - 150, [other.id]: -400 });
  assert.equal((await month(owner, "EUR")).spent, 550);
  await ok(owner, "delete-wallet-transfer", { transferId: saved.id });
  assert.deepEqual(await balances(owner, "EUR"), { [main.id]: 100_000, [other.id]: -400 });
  assert.deepEqual(await balances(owner, "USD"), { [usd.id]: 5000 });
  assert.equal((await month(owner, "EUR")).spent, 400);
  assert.equal((await storedFee(feeId)).deleted, false);
  assert.equal((await storedFee(fee.data.fee_expense_id)).deleted, true);
});

test("regression: a version 1 transfer upgrades to version 2 by an edit, and an older app may edit it only while it has no fee", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const from = await wallet(owner, { name: "Synthetic from", openingBalanceCents: 100_000 });
  const to = await wallet(owner, { name: "Synthetic to" });
  const old = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: from.id, toAccountId: to.id, amountCents: 5000, currency: "EUR", date: today, clientRecordId: randomUUID(),
  })).data;
  assert.deepEqual([(await storedTransfer(old.id)).transfer_contract_version, (await storedTransfer(old.id)).fee_expense_id], [1, null]);

  const upgraded = await ok(owner, "update-wallet-transfer", {
    transferId: old.id, fromAccountId: from.id, toAccountId: to.id, amountCents: 5000, currency: "EUR",
    toAmountCents: 5000, toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 100, transferContractVersion: 2, date: today,
    baseline: { amount_cents: 5000, fee_amount_cents: 0 },
  });
  assert.deepEqual([upgraded.data.transfer_contract_version, upgraded.data.fee_amount_cents], [2, 100]);
  assert.deepEqual(await balances(owner, "EUR"), { [from.id]: 94_900, [to.id]: 5000 });
  assert.equal((await month(owner, "EUR")).spent, 100);
  // An older app cannot erase the fee it does not know about.
  const v1 = { transferId: old.id, fromAccountId: from.id, toAccountId: to.id, amountCents: 6000, currency: "EUR", date: today };
  assert.equal((await refused(owner, "update-wallet-transfer", v1, 409)).code, "TRANSFER_CLIENT_UPDATE_REQUIRED");
  assert.deepEqual(await balances(owner, "EUR"), { [from.id]: 94_900, [to.id]: 5000 });

  // Once the fee is gone the older app edits it again; it stays version 2 and the fee stays gone.
  await ok(owner, "update-wallet-transfer", {
    transferId: old.id, fromAccountId: from.id, toAccountId: to.id, amountCents: 5000, currency: "EUR",
    toAmountCents: 5000, toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 0, transferContractVersion: 2, date: today,
  });
  const edited = await ok(owner, "update-wallet-transfer", v1);
  assert.deepEqual([edited.data.amount_cents, edited.data.to_amount_cents, edited.data.transfer_contract_version, edited.data.fee_amount_cents],
    [6000, 6000, 2, 0]);
  assert.deepEqual(await storedTransfer(old.id), {
    id: old.id, from_account_id: from.id, to_account_id: to.id, amount_cents: 6000, currency: "EUR", to_amount_cents: 6000,
    to_currency: "EUR", exchange_rate: "1", fee_amount_cents: 0, fee_expense_id: edited.data.fee_expense_id,
    transfer_contract_version: 2, note: null,
  });
  assert.deepEqual(await liveFees(old.id), []);
  assert.deepEqual(await balances(owner, "EUR"), { [from.id]: 94_000, [to.id]: 6000 });
  assert.equal((await month(owner, "EUR")).spent, 0);
});

test("regression: overlapping delete and edit of one transfer, queued behind a real lock, leave no transfer, no live fee and untouched balances", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 100_000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const body = {
    fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
  };
  const saved = (await ok(owner, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() })).data;
  const horizon = (await pull(owner)).horizon;
  const edit = () => call(owner, "update-wallet-transfer", {
    ...body, transferId: saved.id, feeAmountCents: 300, baseline: { fee_amount_cents: 250 },
  });
  const remove = () => call(owner, "delete-wallet-transfer", { transferId: saved.id });

  const replies = await queuedBehindLock(lockTransfer(saved.id), [edit, remove, remove, edit]);
  const [firstEdit, firstDelete, secondDelete, secondEdit] = replies;
  assert.deepEqual([firstDelete.status, secondDelete.status], [200, 200], "a delete and its replay both succeed");
  assert.equal(firstDelete.body.data.id, saved.id);
  for (const reply of [firstEdit, secondEdit]) {
    assert.equal([200, 404].includes(reply.status), true, `${reply.status} ${reply.text}`);
    if (reply.status === 404) assert.equal(reply.body.code, "NOT_FOUND");
  }
  assert.equal(await storedTransfer(saved.id), null);
  assert.deepEqual(await liveFees(saved.id), []);
  assert.equal((await storedFee(saved.fee_expense_id)).deleted, true);
  assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: 100_000 });
  assert.deepEqual(await balances(owner, "USD"), { [dollars.id]: 5000 });
  assert.deepEqual(await month(owner, "EUR"), { income: 0, spent: 0, wallets: { [euros.id]: 100_000 } });
  const delta = await pull(owner, horizon);
  assert.deepEqual(delta.removedTransferIds, [saved.id], "one removal, however the requests interleaved");
  assert.deepEqual(delta.transfers, []);
  assert.equal(delta.removedTransactionIds.includes(saved.fee_expense_id), true);
});

test("regression: an older app's fee edit overlapping a transfer edit never deadlocks and the fee and its transfer end up equal", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 100_000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const body = {
    fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
  };
  const saved = (await ok(owner, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() })).data;
  const feeId = saved.fee_expense_id;
  // The transfer edit queues first (it will own the transfer lock when the
  // fixture releases it) and the fee edit second (it already holds the fee's row lock).
  const transferEdit = () => call(owner, "update-wallet-transfer", {
    ...body, transferId: saved.id, feeAmountCents: 300, baseline: { fee_amount_cents: 250 },
  });
  const feeEdit = () => call(owner, "update-expense", {
    expenseId: feeId, updates: { amount_cents: 500 }, baseline: { amount_cents: 250, currency: "EUR" },
  });
  const [byTransfer, byExpense] = await queuedBehindLock(lockTransfer(saved.id), [transferEdit, feeEdit]);
  assert.deepEqual([byTransfer.status, byExpense.status], [200, 200], `${byTransfer.text} | ${byExpense.text}`);
  const stored = await storedTransfer(saved.id);
  const fee = await storedFee(feeId);
  assert.equal(fee.deleted, false);
  assert.equal(stored.fee_amount_cents, fee.amount_cents, "the fee and its transfer never disagree");
  assert.equal([300, 500].includes(fee.amount_cents), true);
  assert.deepEqual(await balances(owner, "EUR"), { [euros.id]: 100_000 - 10_000 - fee.amount_cents });
  assert.equal((await month(owner, "EUR")).spent, fee.amount_cents);
});

test("regression: deleting a transfer's source wallet overlapping an edit of that transfer never deadlocks and leaves one consistent outcome", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const kept = await wallet(owner, { name: "Synthetic kept euros", openingBalanceCents: 20_000 });
  const source = await wallet(owner, { name: "Synthetic source euros", openingBalanceCents: 100_000 });
  const spare = await wallet(owner, { name: "Synthetic spare dollars", currency: "USD" });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const body = {
    fromAccountId: source.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
  };
  const saved = (await ok(owner, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() })).data;
  // The transfer edit takes the transfer lock first; the wallet deletion
  // already holds the wallet row when it reaches the fee and the transfer.
  const transferEdit = () => call(owner, "update-wallet-transfer", {
    ...body, transferId: saved.id, feeAmountCents: 300, baseline: { fee_amount_cents: 250 },
  });
  const deletion = () => call(owner, "delete-wallet", { accountId: source.id, confirmDestructiveDelete: true });
  const [edited, deleted] = await queuedBehindLock(lockTransfer(saved.id), [transferEdit, deletion]);
  assert.equal(deleted.status, 200, `${deleted.text} | ${edited.text}`);
  assert.equal([200, 404].includes(edited.status), true, `${edited.status} ${edited.text}`);
  assert.deepEqual(await sqlJson(`select id from public.accounts where id = ${literal(source.id)}`), []);
  assert.equal(await storedTransfer(saved.id), null);
  assert.deepEqual(await liveFees(saved.id), []);
  assert.equal((await storedFee(saved.fee_expense_id)).deleted, true);
  assert.deepEqual(await balances(owner, "EUR"), { [kept.id]: 20_000 });
  assert.deepEqual(await balances(owner, "USD"), { [spare.id]: 0, [dollars.id]: 5000 });
});

test("regression: deleting a transfer's source wallet removes its transfer and fee together and every other transfer stays", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const main = await wallet(owner, { name: "Synthetic main euros", openingBalanceCents: 20_000 });
  const source = await wallet(owner, { name: "Synthetic source euros", openingBalanceCents: 100_000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const groceries = (await ok(owner, "save-expense", entry({ amount: 10, accountId: source.id }))).data;
  const doomed = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: source.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
    clientRecordId: randomUUID(),
  })).data;
  const bystander = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: main.id, toAccountId: dollars.id, amountCents: 1000, currency: "EUR", toAmountCents: 1100,
    toCurrency: "USD", exchangeRate: "1.1", transferContractVersion: 2, date: today, clientRecordId: randomUUID(),
  })).data;
  assert.deepEqual(await balances(owner, "EUR"), { [main.id]: 19_000, [source.id]: 100_000 - 1000 - 10_000 - 250 });
  assert.deepEqual(await balances(owner, "USD"), { [dollars.id]: 5000 + 10_825 + 1100 });
  const horizon = (await pull(owner)).horizon;

  const { data: deleted } = await ok(owner, "delete-wallet", { accountId: source.id, confirmDestructiveDelete: true });
  assert.deepEqual(new Set(deleted.transactionIds), new Set([groceries.id, doomed.fee_expense_id]));
  assert.deepEqual(deleted.transferIds, [doomed.id]);
  assert.equal(await storedTransfer(doomed.id), null);
  assert.deepEqual(await sqlJson(`select id, account_id, deleted_at is not null as deleted
    from public.expenses where id in (${literal(groceries.id)}, ${literal(doomed.fee_expense_id)}) order by id`),
  [groceries.id, doomed.fee_expense_id].sort().map((id) => ({ id, account_id: null, deleted: true })));
  assert.deepEqual(await balances(owner, "EUR"), { [main.id]: 19_000 });
  assert.deepEqual(await balances(owner, "USD"), { [dollars.id]: 5000 + 1100 });
  assert.deepEqual(await month(owner, "EUR"), { income: 0, spent: 0, wallets: { [main.id]: 19_000 } });
  assert.deepEqual(await month(owner, "USD"), { income: 0, spent: 0, wallets: { [dollars.id]: 6100 } });
  assert.equal((await storedTransfer(bystander.id)).to_amount_cents, 1100);
  const delta = await pull(owner, horizon);
  assert.deepEqual(delta.removedTransferIds, [doomed.id]);
  assert.equal(delta.removedTransactionIds.includes(doomed.fee_expense_id), true);
  assert.equal(delta.removedTransactionIds.includes(groceries.id), true);
  assert.equal(delta.transfers.some(({ id }) => id.includes(bystander.id)), false, "the other transfer is not re-sent or removed");
});

for (const order of ["wallet first", "transfer first"]) {
  test(`regression: deleting a transfer's destination wallet overlapping that transfer's deletion never deadlocks (${order} in the queue)`, { timeout: 300_000 }, async () => {
    const owner = await actor();
    await grantPlus(owner.id);
    const kept = await wallet(owner, { name: "Synthetic kept euros", openingBalanceCents: 20_000 });
    const source = await wallet(owner, { name: "Synthetic source euros", openingBalanceCents: 100_000 });
    const spare = await wallet(owner, { name: "Synthetic spare dollars", currency: "USD" });
    const destination = await wallet(owner, { name: "Synthetic destination dollars", currency: "USD", openingBalanceCents: 5000 });
    const saved = (await ok(owner, "create-wallet-transfer", {
      fromAccountId: source.id, toAccountId: destination.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
      toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
      clientRecordId: randomUUID(),
    })).data;
    const horizon = (await pull(owner)).horizon;
    const removeTransfer = () => call(owner, "delete-wallet-transfer", { transferId: saved.id });
    const removeWallet = () => call(owner, "delete-wallet", { accountId: destination.id, confirmDestructiveDelete: true });
    const replies = await queuedBehindLock(lockTransfer(saved.id),
      order === "wallet first" ? [removeWallet, removeTransfer] : [removeTransfer, removeWallet]);
    const [byWallet, byTransfer] = order === "wallet first" ? replies : [replies[1], replies[0]];
    assert.equal(byWallet.status, 200, `${byWallet.text} | ${byTransfer.text}`);
    assert.equal([200, 404].includes(byTransfer.status), true, `${byTransfer.status} ${byTransfer.text}`);
    assert.deepEqual(await sqlJson(`select id from public.accounts where id = ${literal(destination.id)}`), []);
    assert.equal(await storedTransfer(saved.id), null);
    assert.deepEqual(await liveFees(saved.id), []);
    assert.equal((await storedFee(saved.fee_expense_id)).deleted, true);
    assert.deepEqual(await balances(owner, "EUR"), { [kept.id]: 20_000, [source.id]: 100_000 });
    assert.deepEqual(await balances(owner, "USD"), { [spare.id]: 0 });
    assert.deepEqual((await month(owner, "EUR")).spent, 0);
    const delta = await pull(owner, horizon);
    assert.deepEqual(delta.removedTransferIds, [saved.id]);
    assert.equal(delta.removedTransactionIds.includes(saved.fee_expense_id), true);
  });
}

test("regression: an edit that moves a transfer off a wallet overlapping that wallet's deletion keeps the moved transfer and its fee", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const source = await wallet(owner, { name: "Synthetic source euros", openingBalanceCents: 100_000 });
  const spare = await wallet(owner, { name: "Synthetic spare dollars", currency: "USD" });
  const old = await wallet(owner, { name: "Synthetic old dollars", currency: "USD", openingBalanceCents: 5000 });
  const next = await wallet(owner, { name: "Synthetic next dollars", currency: "USD", openingBalanceCents: 700 });
  const body = {
    fromAccountId: source.id, toAccountId: old.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
  };
  const saved = (await ok(owner, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() })).data;
  // The edit queues first and moves the transfer to another dollar wallet;
  // the deletion of the wallet it leaves queues second. Whatever the order
  // the database picks, the edit happened before the deletion could see it,
  // so the transfer must survive on its new wallet.
  const move = () => call(owner, "update-wallet-transfer", {
    ...body, transferId: saved.id, toAccountId: next.id, baseline: { to_account_id: old.id },
  });
  const removeOld = () => call(owner, "delete-wallet", { accountId: old.id, confirmDestructiveDelete: true });
  const [moved, deleted] = await queuedBehindLock(lockTransfer(saved.id), [move, removeOld]);
  assert.deepEqual([moved.status, deleted.status], [200, 200], `${moved.text} | ${deleted.text}`);
  assert.deepEqual(await sqlJson(`select id from public.accounts where id = ${literal(old.id)}`), []);
  assert.equal((await storedTransfer(saved.id))?.to_account_id, next.id, "the moved transfer is not removed with the wallet it left");
  assert.deepEqual(await liveFees(saved.id), [{ id: saved.fee_expense_id, account_id: source.id, amount_cents: 250, currency: "EUR", date: today }]);
  assert.deepEqual(await balances(owner, "EUR"), { [source.id]: 100_000 - 10_000 - 250 });
  assert.deepEqual(await balances(owner, "USD"), { [spare.id]: 0, [next.id]: 700 + 10_825 });
});
