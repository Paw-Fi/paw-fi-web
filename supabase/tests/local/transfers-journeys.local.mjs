import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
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
