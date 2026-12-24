import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  actor, call, contactOf, grantPlus, insertLegacyExpense, legacyRow, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap,
} from "./edge-http.mjs";
import { withOpenFixtureTransaction } from "./contention.mjs";

// Wallet journeys: each scenario changes a wallet or transfer through the real
// Edge Functions as an ordinary signed-in user, then reads every dependent
// surface (wallet ledger, wallet overview, transaction feed, Pockets, recurring
// reads, Mobile delta sync) and checks the persisted rows.
//
// The transfer scenarios here cover transfer contract version 1 (one amount
// and currency for both wallets), which every installed app still sends.
// Version 2 (cross-currency transfers with a received principal, rate and
// fee) is covered by transfers-journeys.local.mjs.

const today = new Date().toISOString().slice(0, 10);
// First day of the month `monthsBack` months before today (UTC).
const monthStart = (monthsBack) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 10);
};
const dayOf = (monthsBack, day) => `${monthStart(monthsBack).slice(0, 8)}${String(day).padStart(2, "0")}`;
const thisMonth = monthStart(0);

const entry = (overrides = {}) => ({
  amount: 12.34, category: "groceries", currency: "EUR", date: today,
  accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});
const wallet = async (user, body) =>
  (await ok(user, "save-wallet", { currency: "EUR", openingBalanceCents: 0, ...body })).data;
const expense = async (user, overrides) => (await ok(user, "save-expense", entry(overrides))).data;
const income = async (user, overrides) =>
  (await ok(user, "save-income", entry({ category: "salary", ...overrides }))).data;

// Wallet id -> current balance as list-wallets reports it.
async function balances(user, { currency = "EUR", householdId, includeArchived } = {}) {
  const { data } = await ok(user, "list-wallets", { currency, householdId, includeArchived });
  return Object.fromEntries(data.map(({ id, current_balance_cents }) => [id, current_balance_cents]));
}

async function overview(user, { currency = "EUR", householdId, months = [thisMonth] } = {}) {
  return (await ok(user, "wallets-overview", {
    selectedCurrency: currency, currentMonthStart: thisMonth, monthStarts: months, householdId,
  })).data;
}
const snapshotOf = (data, month) => {
  const snapshot = data.month_snapshots.find(({ month_start }) => month_start === month);
  assert(snapshot, `no snapshot for ${month}`);
  return {
    income: snapshot.income_total_cents,
    spent: snapshot.spent_total_cents,
    netWorth: snapshot.net_worth_cents,
    wallets: Object.fromEntries(snapshot.wallet_balances.map(({ wallet_id, balance_cents }) => [wallet_id, balance_cents])),
  };
};
const sum = (record) => Object.values(record).reduce((total, value) => total + value, 0);

async function feedIds(user, args = {}) {
  const { items } = unwrap(await user.client.rpc("get_user_transactions_page_v6", {
    p_user_id: user.id, p_currencies: ["EUR"], p_start_date: today, p_end_date: today, ...args,
  }));
  return items;
}

const transferRow = async (user, id) => unwrap(await user.client.from("account_transfers")
  .select("id,from_account_id,to_account_id,amount_cents,currency").eq("id", id));

// One Pocket month plan with automatic tracking of every currency.
async function planPockets(user, period, pockets) {
  unwrap(await user.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const plan = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: period,
    p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.reduce((total, { budgetAmountCents }) => total + budgetAmountCents, 0),
      pockets: pockets.map((pocket) => ({ rolloverGroupId: randomUUID(), currencyTracking: "all", ...pocket })),
    },
  }));
  assert.equal(plan.success, true, JSON.stringify(plan));
}
async function pocketSpend(user, period) {
  const month = unwrap(await user.client.rpc("get_pockets_month_v3", {
    p_user_id: user.id, p_scope: "personal", p_budget_month: period,
    p_currency: "EUR", p_include_projected_recurring: false,
  }));
  return Object.fromEntries(month.envelopes.map(({ name, spent_cents }) => [name, spent_cents]));
}

const storedRows = (ids) => sqlJson(`select id, account_id, deleted_at is not null as deleted
  from public.expenses where id in (${ids.map(literal).join(", ")}) order by id`);

test("regression: archive and restore keep a wallet's history, transfers, Pocket spend and overview in step", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const outsider = await actor();
  await grantPlus(owner.id);
  const main = await wallet(owner, { name: "Synthetic main", openingBalanceCents: 10_000 });
  assert.equal(main.is_default, true, "the first wallet of a currency becomes its default");
  const side = await wallet(owner, { name: "Synthetic side", openingBalanceCents: 5_000 });
  await planPockets(owner, today, [{ name: "Groceries", budgetAmountCents: 20_000, categories: ["groceries"] }]);

  const spent = await expense(owner, { amount: 20, accountId: side.id });
  const earned = await income(owner, { amount: 50, accountId: side.id });
  const transfer = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: main.id, toAccountId: side.id, amountCents: 1000, currency: "EUR", date: today,
    clientRecordId: randomUUID(),
  })).data;
  // A USD series keeps its projections out of the EUR overview totals below.
  await wallet(owner, { name: "Synthetic dollars", currency: "USD" });
  const bills = await wallet(owner, { name: "Synthetic dollar bills", currency: "USD", openingBalanceCents: 900 });
  const series = (await ok(owner, "save-expense", entry({
    amount: 3, category: "utilities", currency: "USD", date: dayOf(1, 6), accountId: bills.id, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: dayOf(1, 6) },
  }))).data;
  assert.deepEqual(await balances(owner), { [main.id]: 9000, [side.id]: 9000 });
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 2000 });
  const before = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual([before.income, before.spent, before.netWorth], [5000, 2000, 18_000]);

  // Authorization comes before any wallet state is revealed.
  assert.equal((await refused(outsider, "archive-wallet", { accountId: side.id }, 403)).code, "UNAUTHORIZED");
  assert.equal((await refused(outsider, "archive-wallet", { accountId: main.id }, 403)).code, "UNAUTHORIZED",
    "an outsider must not learn which wallet is the default");
  assert.deepEqual(await sqlJson(`select is_archived from public.accounts where id in (${literal(main.id)}, ${literal(side.id)})`),
    [{ is_archived: false }, { is_archived: false }]);

  assert.deepEqual((await ok(owner, "archive-wallet", { accountId: side.id })).data, { id: side.id, archived: true });
  assert.deepEqual(await balances(owner), { [main.id]: 9000 }, "the transfer into the archived wallet still leaves main");
  assert.deepEqual(await balances(owner, { includeArchived: true }), { [main.id]: 9000, [side.id]: 9000 });
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 2000 }, "archiving never removes spending");
  const archived = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual(archived.wallets, await balances(owner), "the overview lists the same active wallets");
  assert.deepEqual([archived.income, archived.spent, archived.netWorth], [5000, 2000, 9000]);
  const sideFeed = await feedIds(owner, { p_account_id: side.id });
  for (const id of [spent.id, earned.id]) assert(sideFeed.some((row) => row.id === id), `history row ${id} stays in the wallet feed`);

  // An archived wallet takes no new money movement.
  const blocked = await call(owner, "save-expense", entry({ accountId: side.id }));
  assert.deepEqual([blocked.status, blocked.body?.code], [400, "VALIDATION_ERROR"], blocked.text);
  assert.equal((await refused(owner, "create-wallet-transfer", {
    fromAccountId: main.id, toAccountId: side.id, amountCents: 1, currency: "EUR", date: today,
  }, 404)).code, "NOT_FOUND");
  assert.equal((await refused(owner, "update-wallet-transfer", {
    transferId: transfer.id, fromAccountId: main.id, toAccountId: side.id, amountCents: 1500, currency: "EUR", date: today,
  }, 404)).code, "NOT_FOUND");
  assert.deepEqual((await transferRow(owner, transfer.id)).map(({ amount_cents }) => amount_cents), [1000]);
  await ok(owner, "archive-wallet", { accountId: bills.id });
  const occurrenceId = randomUUID();
  const confirm = await call(owner, "confirm-recurring-occurrence", {
    recurringId: series.id, scheduledOccurrenceDate: dayOf(1, 6), paidDate: dayOf(1, 6), amount: 3,
    accountId: bills.id, clientRecordId: occurrenceId, idempotencyKey: randomUUID(),
  });
  assert.notEqual(confirm.status, 200, `a recurring payment cannot be booked into an archived wallet: ${confirm.text}`);
  assert.equal(confirm.body?.success, false);
  assert.deepEqual(await sqlJson(`select id from public.expenses where id = ${literal(occurrenceId)}`), []);
  await ok(owner, "restore-wallet", { accountId: bills.id });
  assert.equal((await balances(owner, { currency: "USD" }))[bills.id], 900);
  assert.deepEqual(await balances(owner, { includeArchived: true }), { [main.id]: 9000, [side.id]: 9000 });

  // History already bound to the archived wallet can still be corrected in place.
  const corrected = await ok(owner, "update-expense", {
    expenseId: spent.id, updates: { amount_cents: 2500 }, baseline: { amount_cents: 2000, currency: "EUR" },
  });
  assert.equal(corrected.data.amount_cents, 2500);
  assert.equal(corrected.data.account_id, side.id);

  assert.equal((await refused(outsider, "restore-wallet", { accountId: side.id }, 403)).code, "UNAUTHORIZED");
  assert.equal((await refused(outsider, "restore-wallet", { accountId: main.id }, 403)).code, "UNAUTHORIZED",
    "an outsider must not learn that a wallet exists and is active");
  assert.deepEqual((await ok(owner, "restore-wallet", { accountId: side.id })).data, { id: side.id, restored: true });
  assert.deepEqual((await ok(owner, "restore-wallet", { accountId: side.id })).data,
    { id: side.id, restored: true, alreadyActive: true });
  const restored = await balances(owner);
  assert.deepEqual(restored, { [main.id]: 9000, [side.id]: 8500 });
  assert.deepEqual(await sqlJson(`select id, is_default from public.accounts where id in (${literal(main.id)}, ${literal(side.id)}) order by name`),
    [{ id: main.id, is_default: true }, { id: side.id, is_default: false }]);
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 2500 });
  const after = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual(after.wallets, restored);
  assert.deepEqual([after.income, after.spent, after.netWorth], [5000, 2500, 17_500]);
});

test("regression: every edit of a row in an archived wallet keeps that wallet; no edit puts another row into it", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const old = await wallet(owner, { name: "Synthetic old", householdId });
  const current = await wallet(owner, { name: "Synthetic current", householdId });
  const split = (mine, theirs) => ({ splitType: "amount",
    memberSplits: [{ userId: owner.id, amount: mine }, { userId: member.id, amount: theirs }] });
  const start = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  const monthly = (anchor) => ({ date: anchor, isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor } });
  const shared = { householdId, accountId: old.id, amount: 20, customSplits: split(10, 10) };
  const spent = await expense(owner, shared);
  const earned = await income(owner, shared);
  const series = await expense(owner, { ...shared, ...monthly(start) });
  const elsewhere = await expense(owner, { ...shared, accountId: current.id });
  // A confirmed payment of a personal series, and one more slot to confirm.
  const mine = await wallet(owner, { name: "Synthetic mine" });
  const mineOld = await wallet(owner, { name: "Synthetic mine old" });
  const plain = await expense(owner, { accountId: mineOld.id, amount: 20 });
  const plainElsewhere = await expense(owner, { accountId: mine.id, amount: 20 });
  const rent = await expense(owner, { accountId: mineOld.id, amount: 30, ...monthly(dayOf(2, 6)) });
  const confirm = (month) => ({ recurringId: rent.id, scheduledOccurrenceDate: dayOf(month, 6), paidDate: dayOf(month, 6),
    amount: 30, accountId: mineOld.id, clientRecordId: randomUUID(), idempotencyKey: randomUUID() });
  await ok(owner, "confirm-recurring-occurrence", confirm(2));
  for (const { id } of [old, mineOld]) await ok(owner, "archive-wallet", { accountId: id });

  const state = async (id) => (await sqlJson(`select e.account_id as wallet, e.amount_cents::int as cents,
      (select g.payer_user_id from public.expense_split_groups g where g.id = e.split_group_id) as payer,
      (select json_agg(l.amount_cents::int order by l.amount_cents) from public.expense_split_lines l where l.split_group_id = e.split_group_id) as lines
    from public.expenses e where e.id = ${literal(id)}`))[0];
  const update = (id, updates, extra = {}) => ok(owner, "update-expense", { expenseId: id, updates, ...extra });
  for (const { id } of [spent, earned, series]) {
    const before = await state(id);
    assert.equal(before.wallet, old.id, "archiving keeps the history");
    await update(id, { amount_cents: 4000 });
    assert.deepEqual(await state(id), { ...before, cents: 4000, lines: [2000, 2000] });
    await update(id, {}, { reSplitRequested: true, splitUpdate: split(10, 30) });
    assert.deepEqual(await state(id), { ...before, cents: 4000, lines: [1000, 3000] });
    await update(id, { payer_user_id: member.id });
    assert.deepEqual(await state(id), { ...before, cents: 4000, lines: [1000, 3000], payer: member.id });
    // Naming the wallet it already has is no new binding.
    await update(id, { amount_cents: 5000, account_id: old.id });
    assert.deepEqual([(await state(id)).wallet, (await state(id)).cents], [old.id, 5000]);
  }
  assert.equal((await balances(owner, { householdId, includeArchived: true }))[old.id], 0, "5000 in, 5000 out");
  await update(plain.id, { amount_cents: 2500, account_id: mineOld.id });
  await ok(owner, "update-transactions-batch", { transactionIds: [plain.id], updates: { category: "dining", account_id: mineOld.id } });
  assert.deepEqual([(await state(plain.id)).wallet, (await state(plain.id)).cents], [mineOld.id, 2500]);

  // A confirmed payment: amount, and the wallet named or not.
  const paid = { recurringId: rent.id, scheduledOccurrenceDate: dayOf(2, 6) };
  for (const change of [{ amount: 31 }, { amount: 32, accountId: mineOld.id }, { description: "Synthetic note" }]) {
    const { transaction } = (await ok(owner, "update-recurring-occurrence", { ...paid, ...change })).data;
    assert.equal(transaction.account_id, mineOld.id);
  }
  assert.equal((await balances(owner, { includeArchived: true }))[mineOld.id], -(2500 + 3200));

  // New rows stay out, with a final code.
  const untouched = [await state(elsewhere.id), await state(plainElsewhere.id)];
  for (const [name, body] of [
    ["update-expense", { expenseId: elsewhere.id, updates: { account_id: old.id } }],
    ["update-expense", { expenseId: elsewhere.id, updates: { amount_cents: 4000, account_id: old.id } }],
    ["update-expense", { expenseId: plainElsewhere.id, updates: { account_id: mineOld.id } }],
    ["update-transactions-batch", { transactionIds: [plain.id, plainElsewhere.id], updates: { account_id: mineOld.id } }],
  ]) {
    const { code, reason } = await refused(owner, name, body, 400);
    assert.deepEqual([code, reason], ["VALIDATION_ERROR", "WALLET_UNAVAILABLE"], name);
  }
  assert.deepEqual([await state(elsewhere.id), await state(plainElsewhere.id)], untouched);
  assert.equal((await refused(owner, "confirm-recurring-occurrence", confirm(1), 400)).code, "OCCURRENCE_ACCOUNT_SCOPE_MISMATCH");
  await ok(owner, "update-recurring-occurrence", { ...paid, accountId: mine.id });
  assert.equal((await refused(owner, "update-recurring-occurrence", { ...paid, accountId: mineOld.id }, 400)).code,
    "OCCURRENCE_ACCOUNT_SCOPE_MISMATCH", "once out, it does not go back in");
});

test("regression: restore-wallet enforces save-wallet's free wallet limit; Plus and in-limit restores still work", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const first = await wallet(owner, { name: "Synthetic first", openingBalanceCents: 100 });
  const parked = await wallet(owner, { name: "Synthetic parked", openingBalanceCents: 200 });
  await ok(owner, "archive-wallet", { accountId: parked.id });
  // Archiving frees a slot, so a free user can create another wallet...
  const third = await wallet(owner, { name: "Synthetic third", openingBalanceCents: 300 });
  const archived = () => sqlJson(`select id, is_archived from public.accounts
    where user_id = ${literal(owner.id)} order by name`);
  const before = await archived();

  // ...but restoring the archived one would make three active wallets.
  const refusedRestore = await refused(owner, "restore-wallet", { accountId: parked.id }, 403);
  const refusedCreate = await refused(owner, "save-wallet", { name: "Synthetic fourth", currency: "EUR" }, 403);
  assert.deepEqual(refusedRestore, refusedCreate, "restore answers exactly like save-wallet, so clients open the same Plus sheet");
  assert.equal(refusedRestore.code, "WALLET_LIMIT_REACHED");
  assert.equal(refusedRestore.pricingUrl, "https://moneko.io/pricing");
  assert(refusedRestore.error.includes("more than 2 wallets"), refusedRestore.error);
  assert.deepEqual(await archived(), before, "a refused restore writes nothing");
  assert.deepEqual(await balances(owner), { [first.id]: 100, [third.id]: 300 });

  // Under the limit the restore works, and replaying it at the limit is harmless.
  await ok(owner, "archive-wallet", { accountId: third.id });
  assert.deepEqual((await ok(owner, "restore-wallet", { accountId: parked.id })).data, { id: parked.id, restored: true });
  assert.deepEqual((await ok(owner, "restore-wallet", { accountId: parked.id })).data,
    { id: parked.id, restored: true, alreadyActive: true });
  assert.equal((await refused(owner, "restore-wallet", { accountId: third.id }, 403)).code, "WALLET_LIMIT_REACHED");

  // Plus lifts the limit for restores as it does for creation.
  await grantPlus(owner.id);
  assert.deepEqual((await ok(owner, "restore-wallet", { accountId: third.id })).data, { id: third.id, restored: true });
  assert.deepEqual(await balances(owner), { [first.id]: 100, [parked.id]: 200, [third.id]: 300 });
});

test("regression: confirmed wallet deletion removes its own history and transfers, then Pockets, feeds and recurring reads follow", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const outsider = await actor();
  await grantPlus(owner.id);
  const primary = await wallet(owner, { name: "Synthetic primary", openingBalanceCents: 10_000 });
  const doomed = await wallet(owner, { name: "Synthetic doomed", openingBalanceCents: 4000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD" });
  assert.deepEqual([primary.is_default, doomed.is_default, dollars.is_default], [true, false, true]);
  await planPockets(owner, today, [{ name: "Groceries", budgetAmountCents: 20_000, categories: ["groceries"] }]);

  const bound = await expense(owner, { amount: 15, accountId: doomed.id });
  const loose = await expense(owner, { amount: 7 });
  const transfer = (create) => ok(owner, "create-wallet-transfer", {
    amountCents: 2500, currency: "EUR", date: today, clientRecordId: randomUUID(), ...create,
  });
  const inbound = (await transfer({ fromAccountId: primary.id, toAccountId: doomed.id })).data;
  const outbound = (await transfer({ fromAccountId: doomed.id, toAccountId: primary.id, amountCents: 500 })).data;
  const anchor = dayOf(2, 8);
  const series = (await ok(owner, "save-expense", entry({
    amount: 9, category: "utilities", date: anchor, accountId: doomed.id, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor },
  }))).data;
  const occurrenceId = randomUUID();
  await ok(owner, "confirm-recurring-occurrence", {
    recurringId: series.id, scheduledOccurrenceDate: anchor, paidDate: anchor, amount: 9,
    accountId: doomed.id, clientRecordId: occurrenceId, idempotencyKey: randomUUID(),
  });
  assert.deepEqual(await balances(owner), { [primary.id]: 8000, [doomed.id]: 3600 });
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 2200 });
  const listSeries = async () => (await ok(owner, "recurring-read", {
    operation: "listSeries", currencies: ["EUR"],
  })).data.items.map(({ id }) => id);
  assert.deepEqual(await listSeries(), [series.id]);

  const unconfirmed = await refused(owner, "delete-wallet", { accountId: doomed.id }, 400);
  assert.equal(unconfirmed.code, "VALIDATION_ERROR");
  assert.equal((await refused(outsider, "delete-wallet", { accountId: doomed.id, confirmDestructiveDelete: true }, 403)).code,
    "UNAUTHORIZED");
  assert.deepEqual(await balances(owner), { [primary.id]: 8000, [doomed.id]: 3600 }, "refused deletes change nothing");

  const { data: deleted } = await ok(owner, "delete-wallet", { accountId: doomed.id, confirmDestructiveDelete: true });
  assert.equal(deleted.deleted, true);
  assert.deepEqual(new Set(deleted.transactionIds), new Set([bound.id, series.id, occurrenceId]));
  assert.deepEqual(new Set(deleted.transferIds), new Set([inbound.id, outbound.id]));
  assert.equal(deleted.replacementDefaultAccountId, null);
  assert.deepEqual(await sqlJson(`select id from public.accounts where id = ${literal(doomed.id)}`), []);
  assert.deepEqual(await storedRows([bound.id, series.id, occurrenceId, loose.id]),
    [bound.id, series.id, occurrenceId, loose.id].sort().map((id) => id === loose.id
      ? { id, account_id: null, deleted: false }
      : { id, account_id: null, deleted: true }));
  assert.deepEqual(await sqlJson(`select id from public.account_transfers
    where id in (${literal(inbound.id)}, ${literal(outbound.id)})`), []);

  // Both transfer legs leave together, so the surviving wallet returns to its
  // opening balance; unassigned spending is untouched.
  assert.deepEqual(await balances(owner), { [primary.id]: 10_000 });
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 700 });
  assert.deepEqual(await listSeries(), []);
  assert.deepEqual((await feedIds(owner, { p_include_transfers: true })).map(({ id }) => id), [loose.id]);
  assert.deepEqual(snapshotOf(await overview(owner), thisMonth).wallets, { [primary.id]: 10_000 });

  // Deleting a default wallet hands the default to a wallet of the same owner,
  // scope and currency when one exists...
  const successor = await wallet(owner, { name: "Synthetic successor", openingBalanceCents: 100 });
  const { data: replaced } = await ok(owner, "delete-wallet", { accountId: primary.id, confirmDestructiveDelete: true });
  assert.equal(replaced.replacementDefaultAccountId, successor.id);
  assert.deepEqual(await sqlJson(`select id, is_default from public.accounts where user_id = ${literal(owner.id)} order by currency`),
    [{ id: successor.id, is_default: true }, { id: dollars.id, is_default: true }]);
  // ...and the last wallet of a currency deletes too, leaving no default
  // (owner decision 2026-12-22: wallets are optional).
  const { data: last } = await ok(owner, "delete-wallet", { accountId: successor.id, confirmDestructiveDelete: true });
  assert.equal(last.replacementDefaultAccountId, null);
  assert.deepEqual(await sqlJson(`select id, is_default from public.accounts where user_id = ${literal(owner.id)}`),
    [{ id: dollars.id, is_default: true }]);
});

// A save body that names no wallet at all (the field is absent, not null).
const withoutAccountField = (overrides = {}) => {
  const { accountId: _absent, ...body } = entry(overrides);
  return body;
};
const activeDefaults = (where) => sqlJson(`select id from public.accounts
  where ${where} and is_default and not is_archived order by id`);

test("regression: any default wallet deletes or archives, later saves without a wallet stay unassigned, explicit bindings still validate, system wallets stay protected", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const personalDefaults = () => activeDefaults(`user_id = ${literal(owner.id)} and household_id is null and currency = 'EUR'`);

  // The only personal EUR wallet, the default, holding an expense.
  const only = await wallet(owner, { name: "Synthetic only" });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD" });
  assert.equal(only.is_default, true);
  const bound = await expense(owner, { amount: 4, accountId: only.id });
  const { data: deleted } = await ok(owner, "delete-wallet", { accountId: only.id, confirmDestructiveDelete: true });
  assert.equal(deleted.replacementDefaultAccountId, null);
  assert.deepEqual(deleted.transactionIds, [bound.id]);
  assert.deepEqual(await storedRows([bound.id]), [{ id: bound.id, account_id: null, deleted: true }],
    "its transactions go exactly as with any other wallet");
  assert.deepEqual(await personalDefaults(), []);
  assert.deepEqual(await activeDefaults(`id = ${literal(dollars.id)}`), [{ id: dollars.id }], "other currencies keep theirs");

  // A save that names no wallet stays unassigned (expense and income)...
  const loose = (await ok(owner, "save-expense", withoutAccountField({ amount: 6 }))).data;
  const looseIncome = (await ok(owner, "save-income", withoutAccountField({ category: "salary", amount: 9 }))).data;
  assert.deepEqual(await storedRows([loose.id, looseIncome.id]), [loose.id, looseIncome.id].sort()
    .map((id) => ({ id, account_id: null, deleted: false })));
  // ...while an explicit binding still validates: never the deleted wallet,
  // never a wallet of another currency.
  assert.equal((await refused(owner, "save-expense", entry({ amount: 2, accountId: only.id }), 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(owner, "save-expense", entry({ amount: 2, accountId: dollars.id }), 400)).code, "VALIDATION_ERROR");
  const fresh = await wallet(owner, { name: "Synthetic fresh" });
  assert.equal(fresh.is_default, true, "the next EUR wallet becomes the default again");
  const kept = (await ok(owner, "save-expense", entry({ amount: 3, accountId: fresh.id }))).data;
  const named = (await ok(owner, "save-expense", withoutAccountField({ amount: 1 }))).data;
  assert.deepEqual(await storedRows([kept.id, named.id]), [kept.id, named.id].sort()
    .map((id) => ({ id, account_id: fresh.id, deleted: false })), "a default resolves again once one exists");

  // Archiving a default wallet: it stops being the default and nothing is promoted.
  const spare = await wallet(owner, { name: "Synthetic spare" });
  assert.equal(spare.is_default, false);
  assert.deepEqual((await ok(owner, "archive-wallet", { accountId: fresh.id })).data, { id: fresh.id, archived: true });
  assert.deepEqual(await sqlJson(`select id, is_default, is_archived from public.accounts
    where id in (${literal(fresh.id)}, ${literal(spare.id)}) order by name`),
  [{ id: fresh.id, is_default: false, is_archived: true }, { id: spare.id, is_default: false, is_archived: false }]);
  assert.deepEqual(await personalDefaults(), []);
  const afterArchive = (await ok(owner, "save-expense", withoutAccountField({ amount: 2 }))).data;
  assert.deepEqual(await storedRows([afterArchive.id]), [{ id: afterArchive.id, account_id: null, deleted: false }]);

  // A Space default wallet created by one member deletes for another member.
  const householdId = await sharedSpace(owner, [member]);
  const spaceDefault = await wallet(member, { name: "Synthetic Space wallet", householdId });
  assert.equal(spaceDefault.is_default, true);
  const { data: spaceDeleted } = await ok(owner, "delete-wallet", { accountId: spaceDefault.id, confirmDestructiveDelete: true });
  assert.equal(spaceDeleted.replacementDefaultAccountId, null);
  assert.deepEqual(await activeDefaults(`household_id = ${literal(householdId)}`), []);
  const shared = (await ok(member, "save-expense", withoutAccountField({ amount: 5, householdId }))).data;
  assert.deepEqual(await storedRows([shared.id]), [{ id: shared.id, account_id: null, deleted: false }]);

  // A system wallet (legacy rows only; nothing creates them now) stays protected.
  await sql(`insert into public.accounts (user_id, name, icon, color, currency, is_system)
    values (${literal(owner.id)}, 'Synthetic system', 'wallet', '#000000', 'GBP', true)`);
  const [system] = await sqlJson(`select id from public.accounts where user_id = ${literal(owner.id)} and is_system`);
  assert.equal((await refused(owner, "delete-wallet", { accountId: system.id, confirmDestructiveDelete: true }, 400)).code,
    "SYSTEM_WALLET_PROTECTED");
  assert.deepEqual(await sqlJson(`select id from public.accounts where id = ${literal(system.id)}`), [{ id: system.id }]);
});

test("regression: in a Shared Space only a wallet's creator, the Space owner or a Space admin deletes or archives it, and a deleted Space default hands over to another member's wallet", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const creator = await actor();
  const member = await actor();
  for (const user of [owner, admin, creator, member]) await grantPlus(user.id);
  const householdId = await sharedSpace(owner, [admin, creator, member]);
  await sql(`update public.household_members set role = 'admin'
    where household_id = ${literal(householdId)} and user_id = ${literal(admin.id)}`);
  const spaceDefaults = () => activeDefaults(`household_id = ${literal(householdId)} and currency = 'EUR'`);
  const stored = (id) => sqlJson(`select is_default, is_archived from public.accounts where id = ${literal(id)}`);
  const remove = (user, id, status) => status
    ? refused(user, "delete-wallet", { accountId: id, confirmDestructiveDelete: true }, status)
    : ok(user, "delete-wallet", { accountId: id, confirmDestructiveDelete: true });

  const creatorDefault = await wallet(creator, { name: "Synthetic creator euros", householdId });
  const memberEuros = await wallet(member, { name: "Synthetic member euros", householdId });
  assert.deepEqual([creatorDefault.is_default, memberEuros.is_default], [true, false]);

  // An ordinary member cannot delete or archive another member's wallet,
  // through the Edge Functions or directly.
  assert.equal((await remove(member, creatorDefault.id, 403)).code, "SPACE_ROLE_REQUIRED");
  assert.equal((await refused(member, "archive-wallet", { accountId: creatorDefault.id }, 403)).code, "SPACE_ROLE_REQUIRED");
  const directArchive = await member.client.from("accounts").update({ is_archived: true }).eq("id", creatorDefault.id);
  assert.deepEqual([directArchive.error?.code, directArchive.error?.message], ["42501", "SPACE_ROLE_REQUIRED"],
    "the accounts trigger refuses a direct archive");
  assert.deepEqual(unwrap(await member.client.from("accounts").delete().eq("id", creatorDefault.id).select("id")), [],
    "the delete policy hides the wallet from a direct delete");
  // Nor can they first make it theirs, or move it out of the Space, and then
  // act as its creator: a direct write never changes a wallet's creator or
  // scope, not even the creator's own.
  const memberSpace = await sharedSpace(member, [], { name: "Synthetic member Space" });
  for (const [user, rewrite] of [
    [member, { user_id: member.id }],
    [member, { household_id: null, user_id: member.id }],
    [member, { household_id: memberSpace }],
    [creator, { household_id: null }],
  ]) {
    const { error } = await user.client.from("accounts").update(rewrite).eq("id", creatorDefault.id);
    assert.deepEqual([error?.code, error?.message], ["42501", "ACCOUNT_SCOPE_IMMUTABLE"], JSON.stringify(rewrite));
  }
  assert.deepEqual(await sqlJson(`select user_id, household_id, is_default, is_archived from public.accounts
    where id = ${literal(creatorDefault.id)}`),
  [{ user_id: creator.id, household_id: householdId, is_default: true, is_archived: false }], "nothing changed");

  // The creator deletes their own Space default: another member's wallet in
  // the same currency takes over, and saves naming no wallet land on it.
  const { data: handedOver } = await remove(creator, creatorDefault.id);
  assert.equal(handedOver.replacementDefaultAccountId, memberEuros.id);
  assert.deepEqual(await spaceDefaults(), [{ id: memberEuros.id }]);
  const resolved = (await ok(creator, "save-expense", withoutAccountField({ amount: 5, householdId }))).data;
  assert.deepEqual(await storedRows([resolved.id]), [{ id: resolved.id, account_id: memberEuros.id, deleted: false }]);

  // The Space owner and a Space admin manage any member's wallet; archiving
  // the default promotes nothing.
  const memberSpare = await wallet(member, { name: "Synthetic member spare", householdId });
  // Ordinary edits still pass, directly and through update-wallet: a rename
  // and handing the default over and back.
  assert.deepEqual(unwrap(await owner.client.from("accounts").update({ name: "Synthetic member euros renamed" })
    .eq("id", memberEuros.id).select("id, name")), [{ id: memberEuros.id, name: "Synthetic member euros renamed" }]);
  await ok(member, "update-wallet", { accountId: memberSpare.id, isDefault: true });
  assert.deepEqual(await spaceDefaults(), [{ id: memberSpare.id }]);
  unwrap(await member.client.from("accounts").update({ is_default: false }).eq("id", memberSpare.id).select("id"));
  unwrap(await member.client.from("accounts").update({ is_default: true }).eq("id", memberEuros.id).select("id"));
  assert.deepEqual(await spaceDefaults(), [{ id: memberEuros.id }]);
  assert.deepEqual((await ok(owner, "archive-wallet", { accountId: memberEuros.id })).data, { id: memberEuros.id, archived: true });
  assert.deepEqual(await stored(memberEuros.id), [{ is_default: false, is_archived: true }]);
  assert.deepEqual(await spaceDefaults(), [], "archiving a default promotes nothing");
  // A wallet is created, and made active again, by save-wallet and restore-wallet only, which apply
  // the free plan's wallet limit: never by writing the table, with or without Plus (`20261228060400`).
  const directInsert = await member.client.from("accounts").insert({
    user_id: member.id, household_id: householdId, name: "Synthetic direct wallet", icon: "wallet", color: "#000000", currency: "EUR",
  });
  assert.equal(directInsert.error?.code, "42501", "a direct insert is refused");
  const directRestore = await member.client.from("accounts").update({ is_archived: false }).eq("id", memberEuros.id);
  assert.deepEqual([directRestore.error?.code, directRestore.error?.message], ["42501", "WALLET_RESTORE_GOES_THROUGH_SERVER"]);
  assert.deepEqual(await stored(memberEuros.id), [{ is_default: false, is_archived: true }]);
  await remove(admin, memberSpare.id);
  const creatorSpare = await wallet(creator, { name: "Synthetic creator spare", householdId });
  const creatorOther = await wallet(creator, { name: "Synthetic creator other", householdId });
  await ok(admin, "archive-wallet", { accountId: creatorSpare.id });
  await remove(owner, creatorOther.id);
  // The creator archives their own wallet.
  const creatorLast = await wallet(creator, { name: "Synthetic creator last", householdId });
  await ok(creator, "archive-wallet", { accountId: creatorLast.id });
  assert.deepEqual(await sqlJson(`select id, is_archived from public.accounts
    where household_id = ${literal(householdId)} order by name`), [
    { id: creatorLast.id, is_archived: true },
    { id: creatorSpare.id, is_archived: true },
    { id: memberEuros.id, is_archived: true },
  ]);
});

test("regression: deleting a default wallet while another transaction holds its first successor promotes the next one without waiting", { timeout: 120_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const first = await wallet(owner, { name: "Synthetic a default" });
  const held = await wallet(owner, { name: "Synthetic b held" });
  const next = await wallet(owner, { name: "Synthetic c next" });
  assert.deepEqual([first.is_default, held.is_default, next.is_default], [true, false, false]);

  // A second session locks the wallet that would be chosen first (as a
  // concurrent deletion of it would) and keeps the lock during the delete.
  const { data } = await withOpenFixtureTransaction(
    "select id from public.accounts where id = :'fixture_id' for update;", held.id, async (finish) => {
      const reply = await ok(owner, "delete-wallet", { accountId: first.id, confirmDestructiveDelete: true });
      await finish("rollback");
      return reply;
    });
  assert.equal(data.replacementDefaultAccountId, next.id, "the locked wallet is passed over, not waited for");
  assert.deepEqual(await activeDefaults(`user_id = ${literal(owner.id)} and household_id is null and currency = 'EUR'`),
    [{ id: next.id }]);
});

test("regression: deleting a default wallet while an open expense write references its first successor still promotes that successor", { timeout: 120_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const first = await wallet(owner, { name: "Synthetic a default" });
  const referenced = await wallet(owner, { name: "Synthetic b referenced" });
  await wallet(owner, { name: "Synthetic c next" });

  // A second session keeps an expense insert into the successor open (its
  // foreign-key check holds KEY SHARE on the wallet, as a bank sync or batch
  // import does) while the default is deleted.
  const { data } = await withOpenFixtureTransaction(
    `insert into public.expenses (user_id, account_id, date, amount_cents, currency, category, type)
      values (${literal(owner.id)}, :'fixture_id', current_date, 100, 'EUR', 'groceries', 'expense')
      returning account_id;`, referenced.id, async (finish) => {
      const reply = await ok(owner, "delete-wallet", { accountId: first.id, confirmDestructiveDelete: true });
      await finish("rollback");
      return reply;
    });
  assert.equal(data.replacementDefaultAccountId, referenced.id, "a referencing write does not pass the successor over");
  assert.deepEqual(await activeDefaults(`user_id = ${literal(owner.id)} and household_id is null and currency = 'EUR'`),
    [{ id: referenced.id }]);
});

test("regression: moving transactions between wallets moves both balances once and keeps Pockets, overview and delta sync aligned", { timeout: 240_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const first = await wallet(owner, { name: "Synthetic first", openingBalanceCents: 10_000 });
  const second = await wallet(owner, { name: "Synthetic second" });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD" });
  await planPockets(owner, today, [{ name: "Groceries", budgetAmountCents: 20_000, categories: ["groceries"] }]);
  const pull = async (cursor = 0) => unwrap(await owner.client.rpc("mobile_sync_pull_v1", {
    p_user_id: owner.id, p_cursor: cursor, p_verify: true,
  }));

  const spent = await expense(owner, { amount: 30, accountId: first.id });
  const earned = await income(owner, { amount: 40, accountId: first.id });
  assert.deepEqual(await balances(owner), { [first.id]: 11_000, [second.id]: 0 });
  const horizon = (await pull()).horizon;

  const moved = await ok(owner, "update-expense", {
    expenseId: spent.id, updates: { account_id: second.id }, baseline: { account_id: first.id },
  });
  assert.equal(moved.data.account_id, second.id);
  const afterMove = await balances(owner);
  assert.deepEqual(afterMove, { [first.id]: 14_000, [second.id]: -3000 });
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 3000 }, "a wallet move is not new spending");
  assert.deepEqual((await feedIds(owner, { p_account_id: first.id })).map(({ id }) => id), [earned.id]);
  assert.deepEqual((await feedIds(owner, { p_account_id: second.id })).map(({ id }) => id), [spent.id]);
  const moveSnapshot = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual(moveSnapshot.wallets, afterMove);
  assert.deepEqual([moveSnapshot.income, moveSnapshot.spent, moveSnapshot.netWorth], [4000, 3000, 11_000]);
  const delta = await pull(horizon);
  assert.deepEqual(delta.transactions.map(({ id, account_id }) => [id, account_id]), [[spent.id, second.id]]);

  // A row never binds to a wallet in another currency, and a stale move loses.
  assert.equal((await refused(owner, "update-expense", {
    expenseId: spent.id, updates: { account_id: dollars.id },
  }, 400)).code, "VALIDATION_ERROR");
  const stale = await ok(owner, "update-expense", {
    expenseId: spent.id, updates: { account_id: first.id }, baseline: { account_id: first.id },
  });
  assert.equal(stale.applied, false);
  assert.deepEqual(stale.conflicts, ["account_id"]);
  assert.deepEqual(await storedRows([spent.id]), [{ id: spent.id, account_id: second.id, deleted: false }]);
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [dollars.id]: 0 });

  // Unassigning keeps the income in totals but removes it from every wallet.
  await ok(owner, "update-expense", { expenseId: earned.id, updates: { account_id: null }, baseline: { account_id: first.id } });
  const unassigned = await balances(owner);
  assert.deepEqual(unassigned, { [first.id]: 10_000, [second.id]: -3000 });
  const finalSnapshot = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual(finalSnapshot.wallets, unassigned);
  assert.deepEqual([finalSnapshot.income, finalSnapshot.spent, finalSnapshot.netWorth], [4000, 3000, 7000]);
});

test("regression: version 1 transfers move only between same-currency wallets and their principals never count as spending or income", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  await grantPlus(owner.id);
  const source = await wallet(owner, { name: "Synthetic source", openingBalanceCents: 10_000 });
  const target = await wallet(owner, { name: "Synthetic target", openingBalanceCents: 1000 });
  const third = await wallet(owner, { name: "Synthetic third" });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const foreign = await wallet(other, { name: "Foreign wallet" });
  await planPockets(owner, today, [{ name: "Groceries", budgetAmountCents: 20_000, categories: ["groceries"] }]);
  const ownTransfers = () => sqlJson(`select id, from_account_id, to_account_id, amount_cents
    from public.account_transfers where created_by_user_id = ${literal(owner.id)}`);
  const body = (overrides) => ({
    fromAccountId: source.id, toAccountId: target.id, amountCents: 2000, currency: "EUR", date: today, ...overrides,
  });

  for (const [request, error] of [
    [body({ toAccountId: dollars.id }), "Transfer currency must match both wallet currencies"],
    [body({ toAccountId: dollars.id, currency: "USD" }), "Transfer currency must match both wallet currencies"],
    // A received amount without transferContractVersion 2 is refused, never
    // silently saved as a same-currency transfer.
    [body({ toAccountId: dollars.id, toAmountCents: 2150, exchangeRate: 1.075 }),
      "Send transferContractVersion 2 with received amounts"],
  ]) {
    const reply = await refused(owner, "create-wallet-transfer", request, 400);
    assert.deepEqual([reply.code, reply.error], ["VALIDATION_ERROR", error]);
  }
  assert.equal((await refused(owner, "create-wallet-transfer", body({ toAccountId: foreign.id }), 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(owner, "create-wallet-transfer", body({ toAccountId: source.id }), 400)).code, "VALIDATION_ERROR");
  assert.deepEqual(await ownTransfers(), [], "refused transfers write nothing");
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [dollars.id]: 5000 });

  const saved = (await ok(owner, "create-wallet-transfer", body({ clientRecordId: randomUUID() }))).data;
  assert.deepEqual(await balances(owner), { [source.id]: 8000, [target.id]: 3000, [third.id]: 0 });
  const moved = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual([moved.income, moved.spent, moved.netWorth], [0, 0, 11_000]);
  assert.deepEqual(await pocketSpend(owner, today), { Groceries: 0 });
  assert.deepEqual(await feedIds(owner, { p_include_transfers: true, p_type: "expense" }), []);

  // Re-pointing the transfer moves the credit from one wallet to the other.
  const edit = { transferId: saved.id, ...body({ toAccountId: third.id }), baseline: { to_account_id: target.id } };
  assert.equal((await ok(owner, "update-wallet-transfer", edit)).data.to_account_id, third.id);
  assert.deepEqual(await balances(owner), { [source.id]: 8000, [target.id]: 1000, [third.id]: 2000 });
  assert.deepEqual(await feedIds(owner, { p_account_id: target.id }), []);
  assert.deepEqual((await feedIds(owner, { p_account_id: third.id })).length, 1);
  for (const [changes, status] of [
    [{ toAccountId: dollars.id }, 400],
    [{ toAccountId: dollars.id, currency: "USD" }, 400],
    [{ toAccountId: foreign.id }, 400],
    [{ toAccountId: source.id }, 400],
  ]) {
    await refused(owner, "update-wallet-transfer", { transferId: saved.id, ...body(changes) }, status);
  }
  assert.equal((await refused(other, "update-wallet-transfer", { transferId: saved.id, ...body({ toAccountId: foreign.id }) }, 403)).code,
    "UNAUTHORIZED");
  assert.deepEqual(await ownTransfers(), [{ id: saved.id, from_account_id: source.id, to_account_id: third.id, amount_cents: 2000 }]);
  const edited = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual(edited.wallets, await balances(owner));
  assert.deepEqual([edited.income, edited.spent, edited.netWorth], [0, 0, 11_000]);

  assert.equal((await refused(other, "delete-wallet-transfer", { transferId: saved.id }, 403)).code, "UNAUTHORIZED");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await ok(owner, "delete-wallet-transfer", { transferId: saved.id })).data.id, saved.id);
  }
  assert.deepEqual(await ownTransfers(), []);
  assert.deepEqual(await balances(owner), { [source.id]: 10_000, [target.id]: 1000, [third.id]: 0 });
});

test("regression: duplicate transfer submissions apply once and concurrent wallet writes all land", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const from = await wallet(owner, { name: "Synthetic busy", openingBalanceCents: 10_000 });
  const to = await wallet(owner, { name: "Synthetic receiver" });
  const request = {
    fromAccountId: from.id, toAccountId: to.id, amountCents: 1500, currency: "EUR", date: today, clientRecordId: randomUUID(),
  };
  const replies = await Promise.all([1, 2, 3].map(() => ok(owner, "create-wallet-transfer", request)));
  assert.equal(new Set(replies.map(({ data }) => data.id)).size, 1, "every retry returns the one stored transfer");
  const stored = () => sqlJson(`select id, amount_cents from public.account_transfers
    where created_by_user_id = ${literal(owner.id)}`);
  assert.deepEqual(await stored(), [{ id: replies[0].data.id, amount_cents: 1500 }]);
  assert.equal((await refused(owner, "create-wallet-transfer", { ...request, amountCents: 1600 }, 409)).code,
    "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(await stored(), [{ id: replies[0].data.id, amount_cents: 1500 }]);
  assert.deepEqual(await balances(owner), { [from.id]: 8500, [to.id]: 1500 });

  await Promise.all([
    ok(owner, "create-wallet-transfer", { ...request, amountCents: 1000, clientRecordId: randomUUID() }),
    expense(owner, { amount: 5, accountId: from.id }),
    income(owner, { amount: 20, accountId: from.id }),
    expense(owner, { amount: 3, accountId: to.id }),
  ]);
  const settled = await balances(owner);
  assert.deepEqual(settled, { [from.id]: 9000, [to.id]: 2200 });
  assert.deepEqual(snapshotOf(await overview(owner), thisMonth).wallets, settled);

  // Two corrections of one wallet at once: the result is exactly one of the
  // requested balances, never a mix, and the other wallet is untouched.
  await Promise.all([5000, 7000].map((target) =>
    ok(owner, "update-wallet-balance", { accountId: from.id, targetBalanceCents: target })));
  const corrected = await balances(owner);
  assert([5000, 7000].includes(corrected[from.id]), `corrected balance ${corrected[from.id]}`);
  assert.equal(corrected[to.id], 2200);
  // Ledger effects on the busy wallet are -1000 cents in total, so the
  // opening balance alone carries the correction.
  assert.deepEqual(await sqlJson(`select opening_balance_cents::int as opening from public.accounts where id = ${literal(from.id)}`),
    [{ opening: corrected[from.id] + 1000 }]);
  await ok(owner, "update-wallet-balance", { accountId: from.id, targetBalanceCents: 6000 });
  await expense(owner, { amount: 1, accountId: from.id });
  assert.deepEqual(await balances(owner), { [from.id]: 5900, [to.id]: 2200 }, "later spending applies on top of a correction");
});

test("regression: a repeated update-wallet-balance after a lost reply keeps what was recorded in between; its id is one change of one user", { timeout: 240_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id); // more than two wallets is a Plus entitlement
  const member = await actor();
  const cash = await wallet(owner, { name: "Synthetic cash", openingBalanceCents: 1000 });
  const other = await wallet(owner, { name: "Synthetic other", openingBalanceCents: 1000 });
  const mutationId = `mobile:wallet_${randomUUID()}`;
  const change = { accountId: cash.id, targetBalanceCents: 10_000, clientMutationId: mutationId, note: "count" };

  // The change lands, its reply is lost, an expense follows, the client retries.
  const first = await ok(owner, "update-wallet-balance", change);
  await expense(owner, { amount: 25, accountId: cash.id });
  const retried = await ok(owner, "update-wallet-balance", change);
  assert.equal((await balances(owner))[cash.id], 7500, "the expense still counts");
  assert.deepEqual(retried.meta, first.meta, "the first result");
  assert.deepEqual(retried.meta, {
    previous_balance_cents: 1000, target_balance_cents: 10_000, opening_balance_delta_cents: 9000, note: "count",
  });
  assert.equal(retried.data.id, cash.id);
  assert.equal(Number(retried.data.opening_balance_cents), 10_000);

  // The id names one change: another target or wallet is refused for good.
  for (const reused of [{ targetBalanceCents: 1 }, { accountId: other.id }]) {
    assert.equal((await refused(owner, "update-wallet-balance", { ...change, ...reused }, 409)).code, "IDEMPOTENCY_CONFLICT");
  }
  assert.deepEqual(await balances(owner), { [cash.id]: 7500, [other.id]: 1000 });

  // Desktop's name for it, and a new change, which applies to the balance now.
  const next = { accountId: cash.id, targetBalanceCents: 500, idempotencyKey: `desktop:${randomUUID()}` };
  await ok(owner, "update-wallet-balance", next);
  await income(owner, { amount: 1, accountId: cash.id });
  await ok(owner, "update-wallet-balance", next);
  assert.equal((await balances(owner))[cash.id], 600);

  // Without an id each request sets the balance, as before.
  await ok(owner, "update-wallet-balance", { accountId: cash.id, targetBalanceCents: 500 });
  await expense(owner, { amount: 1, accountId: cash.id });
  await ok(owner, "update-wallet-balance", { accountId: cash.id, targetBalanceCents: 500 });
  assert.equal((await balances(owner))[cash.id], 500);

  // Overlapping requests with one id: one change, one receipt.
  const burst = { accountId: other.id, targetBalanceCents: 4000, clientMutationId: `mobile:wallet_${randomUUID()}` };
  const replies = await Promise.all(Array.from({ length: 4 }, () => ok(owner, "update-wallet-balance", burst)));
  assert.equal(new Set(replies.map(({ meta }) => JSON.stringify(meta))).size, 1);
  assert.equal(replies[0].meta.opening_balance_delta_cents, 3000);
  assert.equal((await balances(owner))[other.id], 4000);
  assert.deepEqual(await sqlJson(`select count(*)::int as receipts from public.wallet_balance_adjustment_receipts
    where mutation_id = ${literal(burst.clientMutationId)}`), [{ receipts: 1 }]);

  // Another user: the id opens nothing, and in a Space it is their own.
  assert.equal((await refused(member, "update-wallet-balance", change, 403)).code, "UNAUTHORIZED");
  const householdId = await sharedSpace(owner, [member]);
  const shared = (await ok(owner, "save-wallet", { name: "Synthetic shared", currency: "EUR", openingBalanceCents: 0, householdId })).data;
  const sharedChange = { accountId: shared.id, targetBalanceCents: 100, clientMutationId: mutationId.replace("mobile", "space") };
  await ok(owner, "update-wallet-balance", sharedChange);
  const theirs = await ok(member, "update-wallet-balance", { ...sharedChange, targetBalanceCents: 300 });
  assert.equal(theirs.meta.previous_balance_cents, 100, "their own change, not the owner's receipt");
  assert.equal((await balances(owner, { householdId }))[shared.id], 300);
  // Removed since: refused before the id is looked up.
  await sql(`delete from public.household_members where household_id = ${literal(householdId)} and user_id = ${literal(member.id)}`);
  assert.equal((await refused(member, "update-wallet-balance", { ...sharedChange, targetBalanceCents: 300 }, 403)).code, "UNAUTHORIZED");

  // The receipts are the server's alone.
  for (const reply of [
    await owner.client.from("wallet_balance_adjustment_receipts").select("mutation_id"),
    await owner.client.rpc("apply_wallet_balance_adjustment_v1", { p_user_id: owner.id, p_mutation_id: "x", p_account_id: cash.id,
      p_target_balance_cents: 1, p_opening_balance_cents: 1, p_meta: {} }),
  ]) assert.equal(reply.error?.code, "42501");
});

test("regression: repeated and overlapping save-wallet requests with one clientMutationId create one wallet, also at the free limit; without it each request creates one", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const mutationId = `mobile:wallet_${randomUUID()}`;
  const create = { name: "Synthetic once", currency: "EUR", openingBalanceCents: 500, clientMutationId: mutationId };
  const replies = await Promise.all([1, 2, 3].map(() => ok(owner, "save-wallet", create)));
  const created = replies[0].data;
  assert.deepEqual(new Set(replies.map(({ data }) => data.id)), new Set([created.id]), "every repeat returns the one stored wallet");
  const stored = () => sqlJson(`select id, client_mutation_id from public.accounts
    where user_id = ${literal(owner.id)} order by created_at, id`);
  assert.deepEqual(await stored(), [{ id: created.id, client_mutation_id: mutationId }]);

  // A create without the id behaves as before; the free limit is now reached,
  // yet a repeat of the first create still returns its wallet.
  const second = await wallet(owner, { name: "Synthetic second" });
  assert.equal((await ok(owner, "save-wallet", create)).data.id, created.id);
  assert.equal((await refused(owner, "save-wallet", { name: "Synthetic third", currency: "EUR" }, 403)).code,
    "WALLET_LIMIT_REACHED");
  // The id names one wallet: a different currency or Space is not a repeat.
  assert.equal((await refused(owner, "save-wallet", { ...create, currency: "USD" }, 409)).code, "VALIDATION_ERROR");
  assert.deepEqual((await stored()).map(({ id }) => id), [created.id, second.id]);
  assert.deepEqual(await balances(owner), { [created.id]: 500, [second.id]: 0 });

  // Ids are per user: the same id from another account is that account's own create.
  const theirs = (await ok(other, "save-wallet", create)).data;
  assert.notEqual(theirs.id, created.id);
  assert.equal(theirs.user_id, other.id);
});

test("contracts: Shared Space wallet operations follow current membership and private rows stay out of others' balances", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const shared = await wallet(owner, { name: "Synthetic shared cash", openingBalanceCents: 10_000, householdId });
  const pot = await wallet(member, { name: "Synthetic shared pot", householdId });
  const personal = await wallet(owner, { name: "Synthetic personal" });
  const transferBody = (overrides) => ({
    fromAccountId: shared.id, toAccountId: pot.id, amountCents: 3000, currency: "EUR", date: today, ...overrides,
  });

  const transfer = (await ok(member, "create-wallet-transfer", transferBody({ clientRecordId: randomUUID() }))).data;
  assert.equal(transfer.household_id, householdId);
  assert.equal((await refused(outsider, "create-wallet-transfer", transferBody(), 403)).code, "UNAUTHORIZED");
  assert.equal((await refused(owner, "create-wallet-transfer", transferBody({ fromAccountId: personal.id }), 400)).code,
    "VALIDATION_ERROR", "money cannot cross between a personal wallet and a Space");
  // Only the member who recorded a transfer may change or remove it.
  assert.equal((await refused(owner, "update-wallet-transfer", { transferId: transfer.id, ...transferBody({ amountCents: 1 }) }, 403)).code,
    "UNAUTHORIZED");
  assert.equal((await refused(owner, "delete-wallet-transfer", { transferId: transfer.id }, 403)).code, "UNAUTHORIZED");

  unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, household_id: householdId, account_id: shared.id, date: today, amount_cents: 1000,
    currency: "EUR", privacy_scope: "full", category: "groceries", type: "expense",
  }));
  unwrap(await member.client.from("expenses").insert([
    { user_id: member.id, household_id: householdId, account_id: pot.id, date: today, amount_cents: 700,
      currency: "EUR", privacy_scope: "private", category: "health", type: "expense" },
    { user_id: member.id, household_id: householdId, account_id: pot.id, date: today, amount_cents: 400,
      currency: "EUR", privacy_scope: "balances_only", category: "dining", type: "expense" },
  ]));

  const ownerView = await balances(owner, { householdId });
  const memberView = await balances(member, { householdId });
  assert.deepEqual(ownerView, { [shared.id]: 6000, [pot.id]: 2600 }, "another member's private row is not in the owner's balance");
  assert.deepEqual(memberView, { [shared.id]: 6000, [pot.id]: 1900 });
  const ownerOverview = await overview(owner, { householdId });
  const ownerSnapshot = snapshotOf(ownerOverview, thisMonth);
  assert.deepEqual(ownerSnapshot.wallets, ownerView, "the overview uses the wallet ledger's visibility rule");
  assert.deepEqual([ownerSnapshot.spent, ownerSnapshot.netWorth], [1400, 8600]);
  assert.equal(JSON.stringify(ownerOverview).includes("health"), false);
  const memberSnapshot = snapshotOf(await overview(member, { householdId }), thisMonth);
  assert.deepEqual(memberSnapshot.wallets, memberView);
  assert.deepEqual([memberSnapshot.spent, memberSnapshot.netWorth], [2100, 7900]);

  await refused(outsider, "list-wallets", { householdId }, 403);
  await refused(outsider, "wallets-overview", { selectedCurrency: "EUR", currentMonthStart: thisMonth, householdId }, 403);
  await refused(outsider, "archive-wallet", { accountId: pot.id }, 403);
  await refused(outsider, "delete-wallet", { accountId: pot.id, confirmDestructiveDelete: true }, 403);

  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  await refused(member, "list-wallets", { householdId }, 403);
  await refused(member, "wallets-overview", { selectedCurrency: "EUR", currentMonthStart: thisMonth, householdId }, 403);
  await refused(member, "create-wallet-transfer", transferBody({ amountCents: 10 }), 403);
  await refused(member, "update-wallet-transfer", { transferId: transfer.id, ...transferBody({ amountCents: 10 }) }, 403);
  await refused(member, "delete-wallet-transfer", { transferId: transfer.id }, 403);
  await refused(member, "archive-wallet", { accountId: pot.id }, 403);
  await refused(member, "delete-wallet", { accountId: pot.id, confirmDestructiveDelete: true }, 403);
  assert.deepEqual(await transferRow(owner, transfer.id), [{
    id: transfer.id, from_account_id: shared.id, to_account_id: pot.id, amount_cents: 3000, currency: "EUR",
  }]);
  assert.deepEqual(await sqlJson(`select is_archived from public.accounts where id = ${literal(pot.id)}`), [{ is_archived: false }]);
  // The remaining member still manages the wallet another member created.
  await ok(owner, "archive-wallet", { accountId: pot.id });
  assert.deepEqual(await balances(owner, { householdId }), { [shared.id]: 6000 });
});

test("regression: wallets-overview past months include transfers, count only that month's activity and agree with the ledger", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const first = await wallet(owner, { name: "Synthetic history A", openingBalanceCents: 10_000 });
  const second = await wallet(owner, { name: "Synthetic history B" });
  const [older, recent] = [monthStart(2), monthStart(1)];
  await expense(owner, { amount: 12, date: dayOf(2, 10), accountId: first.id });
  await ok(owner, "create-wallet-transfer", {
    fromAccountId: first.id, toAccountId: second.id, amountCents: 3000, currency: "EUR", date: dayOf(2, 12),
    clientRecordId: randomUUID(),
  });
  await income(owner, { amount: 20, date: dayOf(1, 4), accountId: second.id });
  await expense(owner, { amount: 2, accountId: second.id });

  const ledger = await balances(owner);
  assert.deepEqual(ledger, { [first.id]: 5800, [second.id]: 4800 });
  const data = await overview(owner, { months: [older, recent, thisMonth] });
  assert.deepEqual(snapshotOf(data, older), {
    income: 0, spent: 1200, netWorth: 8800, wallets: { [first.id]: 5800, [second.id]: 3000 },
  });
  assert.deepEqual(snapshotOf(data, recent), {
    income: 2000, spent: 0, netWorth: 10_800, wallets: { [first.id]: 5800, [second.id]: 5000 },
  });
  assert.deepEqual(snapshotOf(data, thisMonth), {
    income: 0, spent: 200, netWorth: sum(ledger), wallets: ledger,
  });
  const series = Object.fromEntries(data.history.net_worth_series.map(({ month_start, net_worth_cents }) => [month_start, net_worth_cents]));
  assert.deepEqual([series[older], series[recent], series[thisMonth]], [8800, 10_800, 10_600]);
});

test("regression: a bank-linked wallet keeps the provider balance authoritative through wallet edits and deletion disables the link", { timeout: 240_000 }, async () => {
  const owner = await actor();
  // Plus: the free two-wallet check runs before save-wallet reuses a linked wallet.
  await grantPlus(owner.id);
  const connectionId = randomUUID();
  const bankAccountId = randomUUID();
  // Provider-owned rows: a token-less Plaid link, so nothing can reach Plaid.
  await sql(`
    insert into public.bank_connections (id, user_id, plaid_item_id, status, item_status, item_health_state)
    values (${literal(connectionId)}, ${literal(owner.id)}, ${literal(`item-${connectionId}`)}, 'active', 'active', 'healthy');
    insert into public.bank_accounts (id, user_id, bank_connection_id, plaid_account_id, name, currency, type, provider_balance_current_cents)
    values (${literal(bankAccountId)}, ${literal(owner.id)}, ${literal(connectionId)}, ${literal(`acct-${bankAccountId}`)},
      'Synthetic checking', 'EUR', 'depository', 123456);
  `);
  const manual = await wallet(owner, { name: "Synthetic manual", openingBalanceCents: 1000 });
  const linked = await wallet(owner, { name: "Synthetic bank", openingBalanceCents: 500, linkedBankAccountId: bankAccountId });
  assert.equal(linked.linked_bank_account_id, bankAccountId);
  const relinked = await wallet(owner, { name: "Synthetic bank again", linkedBankAccountId: bankAccountId });
  assert.equal(relinked.id, linked.id, "linking the same bank account again reuses its wallet");
  const usdLink = await call(owner, "save-wallet", { name: "Wrong currency", currency: "USD", linkedBankAccountId: bankAccountId });
  assert.deepEqual([usdLink.status, usdLink.body.code], [400, "VALIDATION_ERROR"]);

  const spent = await expense(owner, { amount: 10, accountId: linked.id });
  const listed = async () => (await ok(owner, "list-wallets", { currency: "EUR" })).data.find(({ id }) => id === linked.id);
  assert.deepEqual([(await listed()).current_balance_cents, (await listed()).has_provider_balance], [123_456, true]);
  assert.equal((await refused(owner, "update-wallet-balance", { accountId: linked.id, targetBalanceCents: 1 }, 409)).code,
    "BANK_LINKED_BALANCE_MANAGED");
  // Desktop's wallet editor resends every field, including the stored opening
  // balance, on a rename: that still succeeds.
  const linkedRow = () => sqlJson(`select name, opening_balance_cents::int as opening, is_default, updated_at
    from public.accounts where id = ${literal(linked.id)}`);
  const desktopEdit = {
    accountId: linked.id, name: "Synthetic bank renamed", icon: "wallet", color: "#6B7280",
    openingBalanceCents: 500, goalAmountCents: null, isDefault: false, excludeFromAnalytics: false,
  };
  assert.equal((await ok(owner, "update-wallet", desktopEdit)).data.name, "Synthetic bank renamed");
  const renamed = await linkedRow();
  assert.deepEqual(renamed.map(({ name, opening }) => [name, opening]), [["Synthetic bank renamed", 500]]);
  // A different opening balance belongs to the bank sync, as in update-wallet-balance.
  for (const edit of [
    { accountId: linked.id, openingBalanceCents: 99_999 },
    { ...desktopEdit, name: "Synthetic bank moved", openingBalanceCents: 501, isDefault: true },
  ]) {
    assert.deepEqual(await refused(owner, "update-wallet", edit, 409), {
      success: false, error: "Linked bank balances are managed by the bank sync", code: "BANK_LINKED_BALANCE_MANAGED",
    });
    assert.deepEqual(await linkedRow(), renamed, "a refused edit writes nothing");
  }
  assert.deepEqual(await sqlJson(`select id from public.accounts where user_id = ${literal(owner.id)} and is_default`),
    [{ id: manual.id }], "the refused default change did not clear the other default");
  // Unlinked wallets keep an editable opening balance.
  await ok(owner, "update-wallet", { accountId: manual.id, openingBalanceCents: 1200 });
  assert.equal((await balances(owner))[manual.id], 1200);
  await ok(owner, "update-wallet", { accountId: manual.id, openingBalanceCents: 1000 });
  assert.deepEqual([(await listed()).current_balance_cents, (await listed()).has_provider_balance], [123_456, true]);
  const current = snapshotOf(await overview(owner), thisMonth);
  assert.equal(current.wallets[linked.id], 123_456);
  assert.equal(current.netWorth, 123_456 + 1000);

  // Without a provider balance the ledger takes over; credit balances are debts.
  await sql(`update public.bank_accounts set provider_balance_current_cents = null where id = ${literal(bankAccountId)}`);
  assert.deepEqual([(await listed()).current_balance_cents, (await listed()).has_provider_balance], [500 - 1000, false]);
  await sql(`update public.bank_accounts set type = 'credit', provider_balance_current_cents = 5000 where id = ${literal(bankAccountId)}`);
  assert.equal((await listed()).current_balance_cents, -5000);
  assert.equal(snapshotOf(await overview(owner), thisMonth).wallets[linked.id], -5000);
  assert.equal((await balances(owner))[manual.id], 1000);

  const { data: deleted } = await ok(owner, "delete-wallet", { accountId: linked.id, confirmDestructiveDelete: true });
  assert.equal(deleted.bank.linkedBankAccountId, bankAccountId);
  assert.deepEqual(deleted.transactionIds, [spent.id]);
  // It was the link's only wallet, so the token-less link is removed locally.
  assert.deepEqual([deleted.bank.bankAccountStatus, deleted.bank.bankConnectionStatus], ["removed", "removed"]);
  assert.deepEqual(await sqlJson(`select id from public.bank_accounts where id = ${literal(bankAccountId)}`), []);
  assert.deepEqual(await sqlJson(`select status, removed_at is not null as removed from public.bank_connections
    where id = ${literal(connectionId)}`), [{ status: "disabled", removed: true }]);
  assert.deepEqual(await balances(owner), { [manual.id]: 1000 });
});

test("regression: dated FX converts a USD wallet expense in an EUR Pocket while wallets and rows stay native", { timeout: 240_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const [early, late] = [dayOf(1, 11), dayOf(1, 19)];
  // The provider boundary: the latest snapshot (served by currency-rates and
  // captured into the dated history by its trigger) plus one earlier quote.
  await sql(`
    insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', ${literal(early)}, '{"USD":1,"EUR":0.8}', 'local-qa') on conflict do nothing;
    insert into public.currency_rate_snapshots (base_currency, rates, source, source_updated_at, fetched_at, expires_at, updated_at)
    values ('USD', '{"USD":1,"EUR":0.5}', 'open.er-api.com', ${literal(`${late}T12:00:00Z`)}, now(), now() + interval '12 hours', now())
    on conflict (base_currency) do update set rates = excluded.rates, fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at, source_updated_at = excluded.source_updated_at, updated_at = excluded.updated_at;
  `);
  const served = await ok(owner, "currency-rates", undefined, { method: "GET" });
  assert.deepEqual([served.isStale, served.rates.EUR, served.sourceUpdatedAt.slice(0, 10)], [false, 0.5, late]);
  assert.deepEqual(await sqlJson(`select rate_date::text, (rates->>'EUR')::numeric as eur from public.currency_rate_daily
    where base_currency = 'USD' and rate_date in (${literal(early)}, ${literal(late)}) order by rate_date`),
  [{ rate_date: early, eur: 0.8 }, { rate_date: late, eur: 0.5 }], "both dated quotes are the seeded ones");

  await wallet(owner, { name: "Synthetic euros" });
  const spending = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 10_000 });
  const travel = await wallet(owner, { name: "Synthetic travel dollars", currency: "USD" });
  await planPockets(owner, early, [{ name: "Groceries", budgetAmountCents: 50_000, categories: ["groceries"] }]);
  const bought = await expense(owner, { amount: 10, currency: "USD", date: early, accountId: spending.id });
  assert.deepEqual(await pocketSpend(owner, early), { Groceries: 800 }, "USD 10.00 at 0.8 on its own date");
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [spending.id]: 9000, [travel.id]: 0 });
  const [row] = await feedIds(owner, { p_currencies: ["EUR", "USD"], p_start_date: early, p_end_date: early });
  assert.deepEqual([row.id, row.currency, row.amount_cents], [bought.id, "USD", 1000], "the row stays native");

  await ok(owner, "update-expense", {
    expenseId: bought.id, updates: { account_id: travel.id }, baseline: { account_id: spending.id },
  });
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [spending.id]: 10_000, [travel.id]: -1000 });
  assert.deepEqual(await pocketSpend(owner, early), { Groceries: 800 }, "moving wallets does not reprice");
  await ok(owner, "update-expense", { expenseId: bought.id, updates: { date: late }, baseline: { date: early } });
  assert.deepEqual(await pocketSpend(owner, early), { Groceries: 500 }, "a new date uses that date's quote");
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [spending.id]: 10_000, [travel.id]: -1000 });
  const usdMonth = snapshotOf(await overview(owner, { currency: "USD", months: [monthStart(1)] }), monthStart(1));
  assert.deepEqual([usdMonth.spent, usdMonth.wallets[travel.id]], [1000, -1000], "the USD overview stays in USD");

  await ok(owner, "delete-wallet", { accountId: travel.id, confirmDestructiveDelete: true });
  assert.deepEqual(await pocketSpend(owner, early), { Groceries: 0 });
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [spending.id]: 10_000 });
});

test("regression: a wallet holding a legacy invalid-currency row deletes; the row is kept as stored and strict validation still refuses new bad currencies", { timeout: 180_000 }, async () => {
  // Production has owner-less contact rows whose stored currency was never a
  // valid code (migration 20261218130000). Deleting their wallet failed (500).
  const owner = await actor();
  const keep = await wallet(owner, { name: "Synthetic keep" });
  const doomed = await wallet(owner, { name: "Synthetic doomed" });
  const contactId = await contactOf(owner.id);
  const legacy = await insertLegacyExpense({ contactId, accountId: doomed.id, currency: "xx$" });
  const stored = await legacyRow(legacy);
  assert.deepEqual(stored, {
    user_id: null, contact_id: contactId, household_id: null, account_id: doomed.id, currency: "xx$",
    cents: 1234, deleted: false, deleted_reason: null,
  });
  const ordinary = (await ok(owner, "save-expense", {
    amount: 4, category: "groceries", currency: "EUR", date: new Date().toISOString().slice(0, 10),
    accountId: doomed.id, categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;

  // Strict validation is unchanged for new values and real changes.
  const badInsert = await owner.client.from("expenses").insert({
    user_id: owner.id, date: "2026-12-01", amount_cents: 100, currency: "xx$", category: "groceries", type: "expense",
  }).select("id");
  assert.equal(badInsert.error?.code, "23514", JSON.stringify(badInsert));
  const refusedSql = (statement) => sql(statement).then(() => null, (error) => String(error.stderr ?? error.message));
  assert.match(await refusedSql(`update public.expenses set currency = 'zz#' where id = ${literal(legacy)}`) ?? "",
    /Invalid expense currency/, "changing a legacy currency to another invalid value is refused");
  assert.match(await refusedSql(`update public.expenses set account_id = ${literal(keep.id)} where id = ${literal(legacy)}`) ?? "",
    /does not match wallet currency/, "binding a legacy row to another wallet is refused");
  assert.deepEqual(await legacyRow(legacy), stored, "refused writes change nothing");

  // The wallet deletes; the legacy row gets exactly what any of its rows
  // gets (soft-deleted and unbound) and keeps its stored currency.
  await ok(owner, "delete-wallet", { accountId: doomed.id, confirmDestructiveDelete: true });
  assert.deepEqual(await legacyRow(legacy), { ...stored, account_id: null, deleted: true, deleted_reason: "user_deleted" });
  const ordinaryAfter = await legacyRow(ordinary.id);
  assert.deepEqual([ordinaryAfter.account_id, ordinaryAfter.deleted, ordinaryAfter.deleted_reason], [null, true, "user_deleted"]);
  const { data: wallets } = await ok(owner, "list-wallets", { currency: "EUR" });
  assert.deepEqual(wallets.map(({ id }) => id), [keep.id]);
});

const defaultsOf = async (user, householdId = null) => (await sqlJson(`select name from public.accounts
  where user_id = ${literal(user.id)} and household_id ${householdId ? `= ${literal(householdId)}` : "is null"}
    and is_default and not is_archived order by name`)).map(({ name }) => name);

test("regression: handing the default wallet over is all-or-nothing per currency and Space, and a refused request never leaves a currency without its default", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const first = await wallet(owner, { name: "Synthetic one" });
  const second = await wallet(owner, { name: "Synthetic two" });
  const third = await wallet(owner, { name: "Synthetic three" });
  const dollars = await wallet(owner, { name: "Synthetic usd", currency: "USD" });
  assert.deepEqual(await defaultsOf(owner), ["Synthetic one", "Synthetic usd"], "the first wallet of each currency is its default");

  // Handing over moves only that currency's default.
  await ok(owner, "update-wallet", { accountId: second.id, isDefault: true });
  assert.deepEqual(await defaultsOf(owner), ["Synthetic two", "Synthetic usd"]);
  const fourth = await wallet(owner, { name: "Synthetic four", isDefault: true });
  assert.equal(fourth.is_default, true);
  assert.deepEqual(await defaultsOf(owner), ["Synthetic four", "Synthetic usd"]);
  const spare = await wallet(owner, { name: "Synthetic usd two", currency: "USD", isDefault: true });
  assert.deepEqual(await defaultsOf(owner), ["Synthetic four", "Synthetic usd two"]);
  // A Space has its own default; the personal ones stay.
  const householdId = await sharedSpace(owner);
  const spaceOne = await wallet(owner, { name: "Synthetic space one", householdId });
  const spaceTwo = await wallet(owner, { name: "Synthetic space two", householdId, isDefault: true });
  assert.deepEqual(await defaultsOf(owner, householdId), ["Synthetic space two"]);
  assert.deepEqual(await defaultsOf(owner), ["Synthetic four", "Synthetic usd two"]);
  assert.equal(spaceOne.is_default, true);
  assert.equal(spaceTwo.is_default, true);

  // A request that fails after the handover started must leave the old default.
  const before = await sqlJson(`select id, name, opening_balance_cents::text as opening, is_default
    from public.accounts where user_id = ${literal(owner.id)} order by name`);
  const tooLarge = 1e30;
  const edit = await call(owner, "update-wallet", { accountId: third.id, isDefault: true, openingBalanceCents: tooLarge });
  assert.notEqual(edit.status, 200, edit.text);
  assert.deepEqual(await defaultsOf(owner), ["Synthetic four", "Synthetic usd two"], `a refused edit kept the default: ${edit.text}`);
  const create = await call(owner, "save-wallet", { name: "Synthetic five", currency: "EUR", isDefault: true, openingBalanceCents: tooLarge });
  assert.notEqual(create.status, 200, create.text);
  assert.deepEqual(await defaultsOf(owner), ["Synthetic four", "Synthetic usd two"], `a refused create kept the default: ${create.text}`);
  assert.deepEqual(await sqlJson(`select id, name, opening_balance_cents::text as opening, is_default
    from public.accounts where user_id = ${literal(owner.id)} order by name`), before, "nothing else changed");
  assert.equal([first, third, dollars, spare].every(({ id }) => id), true);
});

test("regression: a balance correction changes only the opening balance, also with cross-currency transfers and fees, and creates no transaction", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = await wallet(owner, { name: "Synthetic euros", openingBalanceCents: 100_000 });
  const dollars = await wallet(owner, { name: "Synthetic dollars", currency: "USD", openingBalanceCents: 5000 });
  const saved = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: euros.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR", toAmountCents: 10_825,
    toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 250, transferContractVersion: 2, date: today,
    clientRecordId: randomUUID(),
  })).data;
  const horizon = unwrap(await owner.client.rpc("mobile_sync_pull_v1", { p_user_id: owner.id, p_cursor: 0, p_verify: true })).horizon;
  const opening = async (id) => (await sqlJson(`select opening_balance_cents::int as opening from public.accounts where id = ${literal(id)}`))[0].opening;
  const feedBefore = (await feedIds(owner, { p_include_transfers: true, p_currencies: ["EUR", "USD"] })).map(({ id }) => id).sort();
  assert.deepEqual(await balances(owner), { [euros.id]: 89_750 });
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [dollars.id]: 15_825 });

  // Dollars: 158.25 -> 200.00.
  const raised = await ok(owner, "update-wallet-balance", { accountId: dollars.id, targetBalanceCents: 20_000 });
  assert.deepEqual([raised.meta.previous_balance_cents, raised.meta.opening_balance_delta_cents], [15_825, 4175]);
  assert.equal(await opening(dollars.id), 5000 + 4175);
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [dollars.id]: 20_000 });
  const usdMonth = snapshotOf(await overview(owner, { currency: "USD" }), thisMonth);
  assert.deepEqual([usdMonth.income, usdMonth.spent, usdMonth.netWorth, usdMonth.wallets], [0, 0, 20_000, { [dollars.id]: 20_000 }],
    "a correction is neither income nor spending");

  // Euros: 897.50 -> 500.00 and then to a debt of -12.34.
  await ok(owner, "update-wallet-balance", { accountId: euros.id, targetBalanceCents: 50_000 });
  assert.equal(await opening(euros.id), 100_000 - 39_750);
  assert.deepEqual(await balances(owner), { [euros.id]: 50_000 });
  const eurMonth = snapshotOf(await overview(owner), thisMonth);
  assert.deepEqual([eurMonth.income, eurMonth.spent, eurMonth.netWorth], [0, 250, 50_000], "the fee is still the only spending");
  await ok(owner, "update-wallet-balance", { accountId: euros.id, targetBalanceCents: -1234 });
  assert.equal(await opening(euros.id), 60_250 - 51_234);
  assert.deepEqual(await balances(owner), { [euros.id]: -1234 });
  // Correcting to the current balance changes nothing.
  const same = await ok(owner, "update-wallet-balance", { accountId: euros.id, targetBalanceCents: -1234 });
  assert.equal(same.meta.opening_balance_delta_cents, 0);
  assert.equal(await opening(euros.id), 9016);

  // No transaction, transfer or delta came from the corrections.
  assert.deepEqual((await feedIds(owner, { p_include_transfers: true, p_currencies: ["EUR", "USD"] })).map(({ id }) => id).sort(), feedBefore);
  const delta = unwrap(await owner.client.rpc("mobile_sync_pull_v1", { p_user_id: owner.id, p_cursor: horizon, p_verify: true }));
  assert.deepEqual([delta.transactions, delta.transfers, delta.removedTransactionIds, delta.removedTransferIds], [[], [], [], []]);

  // Removing the transfer returns the opening balances' own values; editing one is a plain edit.
  await ok(owner, "delete-wallet-transfer", { transferId: saved.id });
  assert.deepEqual(await balances(owner), { [euros.id]: 9016 });
  assert.deepEqual(await balances(owner, { currency: "USD" }), { [dollars.id]: 9175 });
  await ok(owner, "update-wallet", { accountId: euros.id, openingBalanceCents: 10_000 });
  assert.deepEqual(await balances(owner), { [euros.id]: 10_000 });
  assert.deepEqual(snapshotOf(await overview(owner), thisMonth).wallets, { [euros.id]: 10_000 });
  // A correction needs a number and an owned, active wallet.
  assert.equal((await refused(owner, "update-wallet-balance", { accountId: euros.id, targetBalanceCents: "abc" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(await actor(), "update-wallet-balance", { accountId: euros.id, targetBalanceCents: 1 }, 403)).code, "UNAUTHORIZED");
  assert.equal(await opening(euros.id), 10_000);
});
