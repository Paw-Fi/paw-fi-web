import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { overlapWrites } from "./contention.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Cross-feature journeys for the expense and income lifecycle. Each step
// changes one transaction through the same Edge Functions the apps call, then
// reads every dependent surface: the stored row, wallet balances
// (list-wallets), Pocket spend (get_pockets_month_v3 / pocket_period_rows_v1),
// the feed and its summary (get_user_transactions_page_v6 / _summary_v2) and
// the legacy list/summary endpoints. Edge calls in this file: "save-expense",
// "save-income", "update-expense", "delete-expense", "update-transactions-batch",
// "save-transactions-batch", "manage-user-categories", "list-expenses",
// "list-income", "income-summary", "expenses-summary", "acknowledge-income",
// "save-wallet", "list-wallets", "households-summary". The file-import tests
// call "save-transactions-batch" with the payload Mobile's import wizard sends.
// The "No wallet" contract also uses "confirm-recurring-occurrence" and
// "create-wallet-transfer".
//
// "expenses-summary" renders its chart through a third-party service whenever
// the breakdown is non-empty, so it is only called for windows whose spending
// breakdown is empty (no outbound request is made then).

const july = { start: "2026-07-01", end: "2026-07-31" };
const august = { start: "2026-08-01", end: "2026-08-31" };
const day = "2026-07-14";

const entry = (overrides = {}) => ({
  amount: 12.34, category: "groceries", currency: "EUR", date: day, accountId: null,
  categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

const saveExpense = async (user, overrides) => (await ok(user, "save-expense", entry(overrides))).data;
const saveIncome = async (user, overrides) =>
  (await ok(user, "save-income", entry({ category: "salary", ...overrides }))).data;

async function edit(user, expenseId, updates, baseline) {
  const reply = await ok(user, "update-expense", { expenseId, updates, ...(baseline ? { baseline } : {}) });
  assert.equal(reply.success, true);
  assert.notEqual(reply.applied, false, `edit not applied: ${JSON.stringify(reply.conflicts)}`);
  return reply.data;
}

const wallet = async (user, currency, openingBalanceCents, name = `Synthetic ${currency} wallet`) =>
  (await ok(user, "save-wallet", { name, currency, openingBalanceCents })).data.id;

async function balances(user, currency, ids) {
  const { data } = await ok(user, "list-wallets", { currency });
  return ids.map((id) => data.find((row) => row.id === id)?.current_balance_cents);
}

const row = async (user, id) => unwrap(await user.client.from("expenses")
  .select("id,type,amount_cents,currency,category,date,account_id,merchant,household_id,privacy_scope")
  .eq("id", id)).at(0);

const feed = async (user, window, args = {}) => unwrap(await user.client.rpc("get_user_transactions_page_v6", {
  p_user_id: user.id, p_currencies: ["EUR"], p_start_date: window.start, p_end_date: window.end, ...args,
}));
const feedIds = async (...args) => (await feed(...args)).items.map(({ id }) => id).sort();

const summary = async (user, window, args = {}) => unwrap(await user.client.rpc("get_user_transactions_summary_v2", {
  p_user_id: user.id, p_currencies: ["EUR"], p_start_date: window.start, p_end_date: window.end, ...args,
}));
const categoryTotals = (reply) => Object.fromEntries(
  reply.category_summaries.map(({ category, amount_cents }) => [category, amount_cents]));

async function planPockets(user, month, pockets) {
  unwrap(await user.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const ids = Object.fromEntries(pockets.map(([name]) => [name, randomUUID()]));
  const saved = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month,
    p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.length * 10_000,
      pockets: pockets.map(([name, categories]) => ({
        name, budgetAmountCents: 10_000, rolloverGroupId: ids[name], categories, currencyTracking: "all",
      })),
    },
  }));
  assert.equal(saved.success, true);
  return ids; // the Pocket id an explicit selection names, by Pocket name
}

const pocketSpend = async (user, month) => Object.fromEntries(unwrap(await user.client.rpc("get_pockets_month_v3", {
  p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_currency: "EUR",
  p_include_projected_recurring: false,
})).envelopes.map(({ name, spent_cents }) => [name, spent_cents]));

const pocketRows = async (user, window, currencies = ["EUR"]) => unwrap(await user.client.rpc("pocket_period_rows_v1", {
  p_user_id: user.id, p_scope: "personal", p_household_id: null, p_range_start: window.start,
  p_range_end: window.end, p_currencies: currencies, p_include_projected: false,
})).map(({ expense_id, category, currency, amount_cents }) => [expense_id, category, currency, Number(amount_cents)])
  .sort(([a], [b]) => a.localeCompare(b));

const byId = (rows) => [...rows].sort(([a], [b]) => a.localeCompare(b));

test("regression: editing an expense's amount, category, merchant and wallet moves every dependent total, and deletion restores them", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await planPockets(owner, july.start, [["Food", ["groceries"]], ["Fun", ["dining"]]]);
  const walletA = await wallet(owner, "EUR", 10_000, "Synthetic A");
  const walletB = await wallet(owner, "EUR", 5_000, "Synthetic B");
  // An unrelated expense in the same month: no step below may change it.
  const control = await saveExpense(owner, { amount: 5, date: "2026-07-02" });
  const controlBefore = await row(owner, control.id);

  const saved = await saveExpense(owner, {
    amount: 25, accountId: walletA, merchant: "Synthetic Bakery", description: "Synthetic loaf",
  });
  const id = saved.id;
  assert.deepEqual(await row(owner, id), {
    id, type: "expense", amount_cents: 2500, currency: "EUR", category: "groceries", date: day,
    account_id: walletA, merchant: "Synthetic Bakery", household_id: null, privacy_scope: "full",
  });
  const observe = async () => ({
    wallets: await balances(owner, "EUR", [walletA, walletB]),
    pockets: await pocketSpend(owner, july.start),
    categories: categoryTotals(await summary(owner, july)),
    spent: (await summary(owner, july)).expense_total_cents,
  });
  assert.deepEqual(await observe(), {
    wallets: [7_500, 5_000], pockets: { Food: 3_000, Fun: 0 }, categories: { groceries: 3_000 }, spent: 3_000,
  });
  assert.deepEqual(await pocketRows(owner, july), byId([
    [control.id, "groceries", "EUR", 500], [id, "groceries", "EUR", 2_500],
  ]));
  assert.deepEqual(await feedIds(owner, july), [control.id, id].sort());
  const listed = await ok(owner, "list-expenses", {
    userId: owner.id, startDate: july.start, endDate: july.end, currency: "EUR",
  });
  assert.deepEqual(listed.data.map((expense) => expense.id).sort(), [control.id, id].sort());

  await edit(owner, id, { amount_cents: 3_000 }, { amount_cents: 2_500, currency: "EUR" });
  assert.deepEqual(await observe(), {
    wallets: [7_000, 5_000], pockets: { Food: 3_500, Fun: 0 }, categories: { groceries: 3_500 }, spent: 3_500,
  });

  // Automatic Pocket membership follows the category.
  await edit(owner, id, { category: "dining" }, { category: "groceries" });
  assert.deepEqual(await observe(), {
    wallets: [7_000, 5_000], pockets: { Food: 500, Fun: 3_000 },
    categories: { groceries: 500, dining: 3_000 }, spent: 3_500,
  });
  assert.deepEqual(await feedIds(owner, july, { p_category: "dining" }), [id]);
  assert.deepEqual(await feedIds(owner, july, { p_categories: ["groceries"] }), [control.id]);

  await edit(owner, id, { merchant: "Synthetic Grocer Two" });
  assert.equal((await row(owner, id)).merchant, "Synthetic Grocer Two");
  assert.deepEqual(await feedIds(owner, july, { p_search_query: "GROCER two" }), [id]);
  assert.deepEqual(await feedIds(owner, july, { p_search_query: "bakery" }), []);
  assert.deepEqual(await feedIds(owner, july, { p_search_query: "30.00" }), [id]);
  assert.deepEqual((await observe()).wallets, [7_000, 5_000]);

  // Moving the wallet credits the old wallet and debits the new one.
  await edit(owner, id, { account_id: walletB }, { account_id: walletA });
  assert.deepEqual(await observe(), {
    wallets: [10_000, 2_000], pockets: { Food: 500, Fun: 3_000 },
    categories: { groceries: 500, dining: 3_000 }, spent: 3_500,
  });
  assert.deepEqual(await feedIds(owner, july, { p_account_id: walletB }), [id]);
  assert.deepEqual(await feedIds(owner, july, { p_account_id: walletA }), []);
  assert.deepEqual(await feedIds(owner, july, { p_account_id: walletA, p_include_unassigned_account: true }), [control.id]);

  assert.equal((await ok(owner, "delete-expense", { expenseId: id })).deletedCount, 1);
  assert.deepEqual(await observe(), {
    wallets: [10_000, 5_000], pockets: { Food: 500, Fun: 0 }, categories: { groceries: 500 }, spent: 500,
  });
  assert.deepEqual(await pocketRows(owner, july), [[control.id, "groceries", "EUR", 500]]);
  assert.deepEqual(await feedIds(owner, july), [control.id]);
  assert.deepEqual((await ok(owner, "list-expenses", {
    userId: owner.id, startDate: july.start, endDate: july.end, currency: "EUR",
  })).data.map((expense) => expense.id), [control.id]);
  assert.deepEqual(await row(owner, control.id), controlBefore);
});

test("regression: moving an expense to another currency or month re-homes it in period totals and never leaves it on a wallet of another currency", { timeout: 300_000 }, async () => {
  // Provider-owned FX quote for the expense date, seeded once per stack.
  await sql(`insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', ${literal(day)}, '{"USD":1,"EUR":0.8}', 'local-qa-journeys') on conflict do nothing`);
  const [{ rate }] = await sqlJson(`select (rates ->> 'EUR')::numeric as rate from public.currency_rate_daily
    where base_currency = 'USD' and rate_date = ${literal(day)}`);
  const owner = await actor();
  await planPockets(owner, july.start, [["All groceries", ["groceries"]]]);
  const eur = await wallet(owner, "EUR", 10_000);
  const { id } = await saveExpense(owner, { amount: 30, accountId: eur });
  assert.deepEqual(await balances(owner, "EUR", [eur]), [7_000]);
  assert.deepEqual(await pocketSpend(owner, july.start), { "All groceries": 3_000 });

  // Without a wallet in the request the binding is re-resolved for the new
  // currency; with no USD wallet it becomes unassigned.
  await edit(owner, id, { currency: "USD" }, { amount_cents: 3_000, currency: "EUR" });
  assert.deepEqual(await row(owner, id).then(({ currency, account_id, amount_cents }) =>
    ({ currency, account_id, amount_cents })), { currency: "USD", account_id: null, amount_cents: 3_000 });
  assert.deepEqual(await balances(owner, "EUR", [eur]), [10_000]);
  assert.deepEqual(await pocketSpend(owner, july.start), { "All groceries": Math.round(3_000 * Number(rate)) },
    "the Pocket aggregate converts the foreign spend");
  assert.deepEqual(await pocketRows(owner, july, ["EUR", "USD"]), [[id, "groceries", "USD", 3_000]],
    "the Pocket row stays native");
  assert.deepEqual(await feedIds(owner, july), []);
  const usdFeed = await feed(owner, july, { p_currencies: ["USD"] });
  assert.deepEqual(usdFeed.items.map(({ id: rowId, currency, amount_cents }) => [rowId, currency, amount_cents]),
    [[id, "USD", 3_000]]);
  assert.equal((await summary(owner, july)).expense_total_cents, 0);
  assert.equal((await summary(owner, july, { p_currencies: ["USD"] })).expense_total_cents, 3_000);

  const mismatch = await refused(owner, "update-expense", { expenseId: id, updates: { account_id: eur } }, 400);
  assert.equal(mismatch.code, "VALIDATION_ERROR");
  assert.equal((await row(owner, id)).account_id, null);
  assert.deepEqual(await balances(owner, "EUR", [eur]), [10_000]);

  const usd = await wallet(owner, "USD", 10_000);
  await edit(owner, id, { account_id: usd });
  assert.deepEqual(await balances(owner, "USD", [usd]), [7_000]);
  // Currency and wallet change together: both wallets follow.
  await edit(owner, id, { currency: "EUR", account_id: eur }, { currency: "USD", account_id: usd });
  assert.deepEqual([...await balances(owner, "EUR", [eur]), ...await balances(owner, "USD", [usd])], [7_000, 10_000]);
  assert.deepEqual(await pocketSpend(owner, july.start), { "All groceries": 3_000 });

  await refused(owner, "update-expense", { expenseId: id, updates: { date: "2026-02-30" } }, 400);
  await edit(owner, id, { date: "2026-08-03" }, { date: day });
  assert.equal((await row(owner, id)).date, "2026-08-03");
  assert.deepEqual(await pocketSpend(owner, july.start), { "All groceries": 0 });
  assert.deepEqual(await pocketRows(owner, july), []);
  assert.deepEqual(await feedIds(owner, july), []);
  assert.deepEqual(await feedIds(owner, august), [id]);
  assert.equal((await summary(owner, july)).expense_total_cents, 0);
  assert.equal((await summary(owner, august)).expense_total_cents, 3_000);
  assert.deepEqual(await balances(owner, "EUR", [eur]), [7_000], "a date move does not change the wallet");

  await ok(owner, "delete-expense", { expenseId: id });
  assert.deepEqual(await balances(owner, "EUR", [eur]), [10_000]);
  assert.deepEqual(await feedIds(owner, august), []);
});

test("regression: income credits its wallet, stays out of spending and Pockets, and edits and deletion keep income reads in step", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await planPockets(owner, july.start, [["Pay", ["salary"]]]);
  const account = await wallet(owner, "EUR", 1_000);
  const { id } = await saveIncome(owner, {
    amount: 100, accountId: account, merchant: "Synthetic Employer", date: "2026-07-20",
  });
  const window = { userId: owner.id, startDate: july.start, endDate: july.end, currency: "EUR" };
  const reads = async () => {
    const listed = await ok(owner, "list-income", window);
    const { data: incomeSummary } = await ok(owner, "income-summary", window);
    const totals = await summary(owner, july);
    return {
      wallet: (await balances(owner, "EUR", [account]))[0],
      listed: listed.data.map(({ id: rowId, amountMajor }) => [rowId, amountMajor]),
      incomeSummary: [incomeSummary.totalIncome, incomeSummary.transactionCount],
      feed: [totals.income_total_cents, totals.expense_total_cents],
      pockets: await pocketSpend(owner, july.start),
    };
  };
  assert.deepEqual(await reads(), {
    wallet: 11_000, listed: [[id, 100]], incomeSummary: [100, 1], feed: [10_000, 0], pockets: { Pay: 0 },
  });
  assert.deepEqual(await feedIds(owner, july, { p_type: "income" }), [id]);
  assert.deepEqual(await feedIds(owner, july, { p_type: "expense" }), []);
  assert.deepEqual(await pocketRows(owner, july), [], "income is never Pocket spending");
  const spending = await ok(owner, "expenses-summary", {
    startDate: july.start, endDate: july.end, currency: "EUR",
  });
  assert.deepEqual(spending.data.breakdown, [], "income is not part of the spending breakdown");
  assert.equal(spending.data.chartImageUrl, null);

  await edit(owner, id, { amount_cents: 12_000 }, { amount_cents: 10_000, currency: "EUR" });
  assert.deepEqual(await reads(), {
    wallet: 13_000, listed: [[id, 120]], incomeSummary: [120, 1], feed: [12_000, 0], pockets: { Pay: 0 },
  });
  await edit(owner, id, { account_id: null }, { account_id: account });
  assert.deepEqual(await reads(), {
    wallet: 1_000, listed: [[id, 120]], incomeSummary: [120, 1], feed: [12_000, 0], pockets: { Pay: 0 },
  });

  await ok(owner, "delete-expense", { expenseId: id });
  assert.deepEqual(await reads(), {
    wallet: 1_000, listed: [], incomeSummary: [0, 0], feed: [0, 0], pockets: { Pay: 0 },
  });
  assert.deepEqual(await feedIds(owner, july, { p_type: "income" }), []);
});

test("regression: a private Space income stays invisible to members through save, acknowledgement, edits and deletion", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const shared = await saveIncome(owner, { amount: 50, householdId, privacyScope: "full" });
  const hidden = await saveIncome(owner, { amount: 70, householdId, privacyScope: "private" });
  assert.equal((await row(owner, hidden.id)).privacy_scope, "private");
  // A private Space expense (written as the apps' direct insert path does).
  const privateExpense = unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, household_id: householdId, date: day, amount_cents: 900, currency: "EUR",
    privacy_scope: "private", category: "health", type: "expense",
  }).select("id").single()).id;
  const spaceArgs = { p_household_id: householdId };
  const scope = { householdId, startDate: day, endDate: day, currency: "EUR" };
  const memberView = async () => ({
    feed: await feedIds(member, { start: day, end: day }, spaceArgs),
    income: (await summary(member, { start: day, end: day }, spaceArgs)).income_total_cents,
    listed: (await ok(member, "list-income", { userId: member.id, ...scope })).data.map(({ id }) => id),
    incomeSummary: (await ok(member, "income-summary", { userId: member.id, ...scope })).data.totalIncome,
    expenses: (await ok(member, "list-expenses", { userId: member.id, ...scope })).data.map(({ id }) => id),
  });

  assert.deepEqual(await memberView(), {
    feed: [shared.id], income: 5_000, listed: [shared.id], incomeSummary: 50, expenses: [],
  });
  assert.deepEqual((await ok(owner, "list-expenses", { userId: owner.id, ...scope })).data.map(({ id }) => id),
    [privateExpense]);
  assert.equal((await ok(owner, "income-summary", { userId: owner.id, ...scope })).data.totalIncome, 120);
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, spaceArgs),
    [shared.id, hidden.id, privateExpense].sort());
  assert.equal((await summary(owner, { start: day, end: day }, spaceArgs)).income_total_cents, 12_000);

  await refused(member, "acknowledge-income", { incomeId: hidden.id }, 404);
  await refused(outsider, "acknowledge-income", { incomeId: shared.id }, 404);
  for (let attempt = 0; attempt < 2; attempt++) {
    const acknowledged = await ok(member, "acknowledge-income", { incomeId: shared.id });
    assert.deepEqual(acknowledged.data.acknowledgedBy, [member.id], "acknowledging twice records one member");
  }

  // The private row cannot be reached by id either.
  const before = await row(owner, hidden.id);
  assert.equal((await refused(member, "update-expense", {
    expenseId: hidden.id, updates: { amount_cents: 1 },
  }, 404)).code, "NOT_FOUND");
  await refused(member, "delete-expense", { expenseId: hidden.id }, 404);
  assert.equal(await row(member, hidden.id), undefined);
  assert.deepEqual(await row(owner, hidden.id), before);

  await edit(owner, hidden.id, { amount_cents: 8_000 }, { amount_cents: 7_000, currency: "EUR" });
  assert.deepEqual(await memberView(), {
    feed: [shared.id], income: 5_000, listed: [shared.id], incomeSummary: 50, expenses: [],
  });
  assert.equal((await summary(owner, { start: day, end: day }, spaceArgs)).income_total_cents, 13_000);

  await ok(owner, "delete-expense", { expenseId: shared.id });
  assert.deepEqual(await memberView(), { feed: [], income: 0, listed: [], incomeSummary: 0, expenses: [] });
  await refused(member, "acknowledge-income", { incomeId: shared.id }, 404);
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, spaceArgs), [hidden.id, privateExpense].sort());
});

test("regression: moving a Space expense to personal removes it, and its split, from every member view", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const today = new Date().toISOString().slice(0, 10);
  const window = { start: today, end: today };
  const { id } = await saveExpense(owner, { amount: 40, householdId, date: today });
  const spaceSummary = async (user) => (await ok(user, "households-summary", {
    household_id: householdId, currency: "EUR", start_date: today, end_date: today,
  })).totals.total_expenses_cents;
  assert.deepEqual(await feedIds(member, window, { p_household_id: householdId }), [id]);
  assert.equal(await spaceSummary(member), 4_000);
  const splitGroups = () => sqlJson(`select id from public.expense_split_groups where expense_id = ${literal(id)}`);
  const splitBefore = await splitGroups();
  assert.equal(splitBefore.length, 1, "a Space expense is split between members by default");

  await edit(owner, id, { household_id: null });
  const moved = await row(owner, id);
  assert.equal(moved.household_id, null);
  assert.equal(moved.amount_cents, 4_000);
  assert.deepEqual(await feedIds(member, window, { p_household_id: householdId }), []);
  assert.equal(await spaceSummary(member), 0);
  assert.equal(await row(member, id), undefined, "the member can no longer read the personal row");
  assert.deepEqual(await feedIds(owner, window), [id]);
  assert.deepEqual(await sqlJson(`select split_group_id from public.expenses where id = ${literal(id)}`),
    [{ split_group_id: null }]);
  assert.deepEqual(await splitGroups(), [], "the old Space split is not left behind for the member to settle");
});

test("regression: batch edits are all-or-nothing and never bind rows to a foreign-currency or foreign wallet", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  await grantPlus(owner.id); // more than two wallets is a Plus entitlement
  await planPockets(owner, july.start, [["Food", ["groceries"]], ["Fun", ["dining"]]]);
  const walletA = await wallet(owner, "EUR", 10_000, "Synthetic batch A");
  const walletB = await wallet(owner, "EUR", 10_000, "Synthetic batch B");
  const usdWallet = await wallet(owner, "USD", 10_000);
  const foreignWallet = await wallet(other, "EUR", 10_000);
  const first = (await saveExpense(owner, { amount: 10, accountId: walletA })).id;
  const second = (await saveExpense(owner, { amount: 20, accountId: walletA })).id;
  const dollars = (await saveExpense(owner, { amount: 5, currency: "USD", category: "travel" })).id;
  const theirs = (await saveExpense(other, { amount: 7 })).id;
  const snapshot = async () => ({
    rows: await Promise.all([first, second, dollars].map((id) => row(owner, id))),
    theirs: await row(other, theirs),
    wallets: [...await balances(owner, "EUR", [walletA, walletB]), ...await balances(owner, "USD", [usdWallet])],
    pockets: await pocketSpend(owner, july.start),
  });
  const before = await snapshot();
  assert.deepEqual(before.wallets, [7_000, 10_000, 10_000]);
  assert.deepEqual(before.pockets, { Food: 3_000, Fun: 0 });

  const batch = (transactionIds, updates, extra = {}) => call(owner, "update-transactions-batch", {
    transactionIds, currencies: ["EUR"], updates, ...extra,
  });
  // Sent one at a time: each refusal is checked against an unchanged ledger.
  for (const [send, status, code] of [
    [() => batch([first, theirs], { category: "dining" }), 400, "REJECTED"],
    [() => batch([first, dollars], { category: "dining" }), 400, "REJECTED"],
    [() => batch([first, randomUUID()], { category: "dining" }), 400, "REJECTED"],
    // A wrong wallet or currency is final, so it gets the 400 the single edit
    // (update-expense) gives too, not 409: a resend is refused every time. A
    // real conflict with stored data (SQLSTATE 23xxx) stays 409.
    [() => batch([first, second], { category: "dining", account_id: usdWallet }), 400, "VALIDATION_ERROR"],
    [() => batch([first, second], { category: "dining", account_id: foreignWallet }), 400, "VALIDATION_ERROR"],
    [() => batch([first, second], { currency: "USD" }), 400, "VALIDATION_ERROR"],
    [() => batch([first, second], { privacy_scope: "private" }), 400, "REJECTED"],
    // update-expense refuses these amounts; a batch edit must too.
    [() => batch([first, second], { amount_cents: 0 }), 400, "VALIDATION_ERROR"],
    [() => batch([first, second], { amount_cents: -500 }), 400, "VALIDATION_ERROR"],
    [() => batch([first, second], { amount_cents: 12.5 }), 400, "VALIDATION_ERROR"],
    [() => batch([first, first], { category: "dining" }), 400, undefined],
  ]) {
    const reply = await send();
    assert.equal(reply.status, status, reply.text);
    assert.equal(reply.body?.code, code, reply.text);
    assert.deepEqual(await snapshot(), before, "a refused batch writes nothing");
  }

  const moved = await ok(owner, "update-transactions-batch", {
    transactionIds: [first, second], currencies: ["EUR"],
    updates: { category: "dining", account_id: walletB },
    baselinesById: {
      [first]: { category: "groceries", account_id: walletA },
      [second]: { category: "groceries", account_id: walletA },
    },
  });
  assert.equal(moved.conflictsById, undefined);
  assert.deepEqual(moved.data.map(({ id, category, account_id }) => [id, category, account_id]).sort(),
    [[first, "dining", walletB], [second, "dining", walletB]].sort());
  const after = await snapshot();
  assert.deepEqual(after.wallets, [10_000, 7_000, 10_000]);
  assert.deepEqual(after.pockets, { Food: 0, Fun: 3_000 });
  assert.deepEqual(after.rows[2], before.rows[2]);
  assert.deepEqual(after.theirs, before.theirs);
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, { p_category: "dining" }), [first, second].sort());

  // Batch deletion is per row: the caller's rows go, another user's row and
  // an unknown id are reported and left untouched.
  const unknown = randomUUID();
  const deletion = await ok(owner, "delete-expense", { expenseIds: [first, theirs, unknown] });
  assert.equal(deletion.deletedCount, 1);
  assert.deepEqual(deletion.failedIds.map(({ id }) => id).sort(), [theirs, unknown].sort());
  assert.deepEqual(await row(other, theirs), before.theirs);
  assert.deepEqual(await balances(owner, "EUR", [walletA, walletB]), [10_000, 8_000]);
  const replay = await ok(owner, "delete-expense", { expenseIds: [first] });
  assert.equal(replay.deletedCount, 0);
  assert.equal(replay.alreadyDeletedCount, 1);
  await ok(owner, "delete-expense", { expenseIds: [second, dollars] });
  assert.deepEqual(await balances(owner, "EUR", [walletA, walletB]), [10_000, 10_000]);
  assert.deepEqual(await pocketSpend(owner, july.start), { Food: 0, Fun: 0 });
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, { p_currencies: ["EUR", "USD"] }), []);
});

test("regression: save retries replay one transaction; a reused key with another intent or after deletion is refused", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const account = await wallet(owner, "EUR", 10_000);
  const key = randomUUID();
  const request = entry({ amount: 12, accountId: account, idempotencyKey: key });
  const created = await ok(owner, "save-expense", request);
  assert.notEqual(created.duplicate, true);
  const replayed = await ok(owner, "save-expense", { ...request, description: "Resent from the outbox" });
  assert.equal(replayed.duplicate, true);
  assert.equal(replayed.data.id, created.data.id);

  for (const [name, body] of [
    ["save-expense", { ...request, amount: 13 }],
    ["save-expense", { ...request, accountId: null }],
    ["save-expense", { ...request, date: "2026-07-15" }],
    ["save-income", { ...request, category: "salary" }],
  ]) {
    const conflict = await refused(owner, name, body, 409);
    assert.equal(conflict.saveKeyConflict, true, `${name}: ${JSON.stringify(conflict)}`);
  }
  const keyed = () => sqlJson(`select id, deleted_at is not null as deleted from public.expenses
    where user_id = ${literal(owner.id)} and idempotency_key = ${literal(key)}`);
  assert.deepEqual(await keyed(), [{ id: created.data.id, deleted: false }]);
  assert.deepEqual(await balances(owner, "EUR", [account]), [8_800]);

  await ok(owner, "delete-expense", { expenseId: created.data.id });
  assert.equal((await refused(owner, "save-expense", request, 410)).code, "TRANSACTION_DELETED");
  assert.deepEqual(await keyed(), [{ id: created.data.id, deleted: true }], "a late retry never resurrects it");
  assert.deepEqual(await balances(owner, "EUR", [account]), [10_000]);

  // clientMutationId is the key when no idempotencyKey is sent.
  const mutation = { ...entry({ amount: 3 }), idempotencyKey: undefined, clientMutationId: randomUUID() };
  const [one, two] = [await ok(owner, "save-income", mutation), await ok(owner, "save-income", mutation)];
  assert.equal(two.data.id, one.data.id);
  assert.equal(two.duplicate, true);
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, { p_type: "income" }), [one.data.id]);
});

test("regression: a mixed save batch stores only its valid rows, and replays add nothing", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const account = await wallet(owner, "EUR", 10_000);
  const keys = Array.from({ length: 5 }, () => randomUUID());
  const body = {
    transactions: [
      { ...entry({ amount: 8, accountId: account, idempotencyKey: keys[0] }), type: "expense" },
      { ...entry({ amount: 0, accountId: account, idempotencyKey: keys[1] }), type: "expense" },
      { ...entry({ amount: 20, category: "salary", accountId: account, idempotencyKey: keys[2] }), type: "income" },
      { ...entry({ amount: 5, currency: "USD", accountId: account, idempotencyKey: keys[3] }), type: "expense" },
      // Rounds to zero cents: save-expense refuses it, so the batch must too.
      { ...entry({ amount: 0.004, accountId: account, idempotencyKey: keys[4] }), type: "expense" },
    ],
  };
  const outcome = (reply) => reply.results.map(({ index, success, duplicate }) => [index, success, duplicate === true])
    .sort(([a], [b]) => a - b);
  const first = await ok(owner, "save-transactions-batch", body);
  assert.deepEqual(outcome(first),
    [[0, true, false], [1, false, false], [2, true, false], [3, false, false], [4, false, false]]);
  const stored = () => sqlJson(`select idempotency_key as key, type, amount_cents, account_id from public.expenses
    where user_id = ${literal(owner.id)} and deleted_at is null order by amount_cents`);
  const expected = [
    { key: keys[0], type: "expense", amount_cents: 800, account_id: account },
    { key: keys[2], type: "income", amount_cents: 2_000, account_id: account },
  ];
  assert.deepEqual(await stored(), expected);
  assert.deepEqual(await balances(owner, "EUR", [account]), [11_200]);

  const replays = await Promise.all([1, 2].map(() => ok(owner, "save-transactions-batch", body)));
  for (const replay of replays) {
    for (const index of [0, 2]) {
      const result = replay.results.find((item) => item.index === index);
      assert.equal(result.success === true || result.duplicate === true, true, JSON.stringify(result));
    }
  }
  assert.deepEqual(await stored(), expected, "replays never store a second copy");
  assert.deepEqual(await balances(owner, "EUR", [account]), [11_200]);
  assert.equal((await summary(owner, { start: day, end: day })).expense_total_cents, 800);
});

for (const inSpace of [false, true]) {
  test(`regression: a resent batch in ${inSpace ? "a Space" : "Personal"} answers a since deleted row as already saved and saves its new rows`, { timeout: 300_000 }, async () => {
    const owner = await actor();
    const householdId = inSpace ? await sharedSpace(owner, [await actor()]) : null;
    const row = (type, amount) => ({ ...entry({ amount, ...(type === "income" ? { category: "salary" } : {}) }), type });
    const send = async (transactions) => {
      const reply = await ok(owner, "save-transactions-batch", { ...(householdId ? { householdId } : {}), transactions });
      return [...reply.results].sort((a, b) => a.index - b.index);
    };
    const stored = (exceptKey = "") => sqlJson(`select id, idempotency_key as key, amount_cents::int as cents, deleted_at is not null as deleted
      from public.expenses where user_id = ${literal(owner.id)} and idempotency_key <> ${literal(exceptKey)} order by amount_cents`);
    const rows = [row("expense", 3), row("expense", 4), row("income", 50), row("income", 60)];
    const first = await send(rows);
    assert.deepEqual(first.map(({ success }) => success), [true, true, true, true]);
    for (const index of [0, 2]) await ok(owner, "delete-expense", { expenseId: first[index].id });
    const before = await stored();
    assert.deepEqual(before.map(({ deleted }) => deleted), [true, false, true, false]);

    const added = row("expense", 9);
    const again = await send([...rows, added]);
    assert.deepEqual(again.slice(0, 4).map(({ id, success, duplicate, duplicateKind }) => [id, success, duplicate, duplicateKind]),
      first.map(({ id }) => [id, false, true, "request"]), JSON.stringify(again));
    assert.equal(again[4].success, true, "the new row is saved");
    assert.deepEqual(await stored(added.idempotencyKey), before, "nothing is stored twice or restored");
  });
}

test("regression: custom category rename, rules and deletion change only the caller's matching rows and keep Pocket tracking", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  for (const [user, transactionType] of [[owner, "expense"], [owner, "income"], [other, "expense"]]) {
    assert.deepEqual(await ok(user, "manage-user-categories", {
      action: "upsert", name: "Synthetic Coffee", transactionType, iconKey: "tag",
    }), { success: true });
  }
  await planPockets(owner, july.start, [["Coffee", ["synthetic coffee"]], ["Food", ["groceries"]]]);
  const coffee = (await saveExpense(owner, { amount: 10, category: "Synthetic Coffee" })).id;
  const incomeCoffee = (await saveIncome(owner, { amount: 30, category: "synthetic coffee" })).id;
  const groceries = (await saveExpense(owner, { amount: 4 })).id;
  const theirs = (await saveExpense(other, { amount: 6, category: "synthetic coffee" })).id;
  const categories = async () => ({
    coffee: (await row(owner, coffee)).category,
    incomeCoffee: (await row(owner, incomeCoffee)).category,
    groceries: (await row(owner, groceries)).category,
    theirs: (await row(other, theirs)).category,
  });
  assert.deepEqual(await categories(), {
    coffee: "synthetic coffee", incomeCoffee: "synthetic coffee", groceries: "groceries", theirs: "synthetic coffee",
  });
  assert.deepEqual(await pocketSpend(owner, july.start), { Coffee: 1_000, Food: 400 });

  await refused(null, "manage-user-categories", { action: "upsert", name: "x", transactionType: "expense" }, 401);
  await refused(owner, "manage-user-categories", {
    action: "rename", oldName: "never created", oldTransactionType: "expense", newName: "y", newTransactionType: "expense",
  }, 404);
  await refused(owner, "manage-user-categories", { action: "upsert", name: "x", transactionType: "transfer" }, 400);

  assert.deepEqual(await ok(owner, "manage-user-categories", {
    action: "rename", oldName: "Synthetic Coffee", oldTransactionType: "expense",
    newName: "Synthetic Espresso", newTransactionType: "expense",
  }), { success: true });
  assert.deepEqual(await categories(), {
    coffee: "synthetic espresso", incomeCoffee: "synthetic coffee", groceries: "groceries", theirs: "synthetic coffee",
  });
  assert.deepEqual(await pocketSpend(owner, july.start), { Coffee: 1_000, Food: 400 },
    "the Pocket follows the renamed category");
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, { p_category: "synthetic espresso" }), [coffee]);
  assert.deepEqual(await feedIds(other, { start: day, end: day }, { p_category: "synthetic coffee" }), [theirs]);

  // A category rule changes future unresolved saves only.
  assert.equal((await ok(owner, "manage-user-categories", {
    action: "save_rule", transactionType: "expense", fromCategory: "groceries", toCategory: "dining",
  })).success, true);
  const ruled = (await saveExpense(owner, { amount: 2, categoryAlreadyResolved: false })).id;
  const chosen = (await saveExpense(owner, { amount: 3 })).id;
  assert.equal((await row(owner, ruled)).category, "dining");
  assert.equal((await row(owner, chosen)).category, "groceries", "a resolved category is stored as chosen");
  assert.equal((await categories()).groceries, "groceries", "a rule never rewrites saved rows");
  assert.equal((await ok(owner, "manage-user-categories", {
    action: "delete_rule", transactionType: "expense", fromCategory: "groceries",
  })).success, true);
  const unruled = (await saveExpense(owner, { amount: 1, categoryAlreadyResolved: false })).id;
  assert.equal((await row(owner, unruled)).category, "groceries");

  assert.deepEqual(await ok(owner, "manage-user-categories", {
    action: "delete", name: "synthetic espresso", transactionType: "expense",
  }), { success: true });
  assert.deepEqual(await categories(), {
    coffee: "other", incomeCoffee: "synthetic coffee", groceries: "groceries", theirs: "synthetic coffee",
  });
  const custom = (userId) => sqlJson(`select name, transaction_type from public.user_transaction_categories
    where user_id = ${literal(userId)} and name in ('synthetic coffee', 'synthetic espresso') order by transaction_type`);
  assert.deepEqual(await custom(owner.id), [{ name: "synthetic coffee", transaction_type: "income" }]);
  assert.deepEqual(await custom(other.id), [{ name: "synthetic coffee", transaction_type: "expense" }]);
});

test("contracts: invalid amounts, dates and bindings are refused before anything is written", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const account = await wallet(owner, "EUR", 10_000);
  const theirWallet = await wallet(other, "EUR", 10_000);
  const otherSpace = await sharedSpace(other);
  const nothingWritten = async () => {
    assert.deepEqual(await feedIds(owner, { start: "2026-01-01", end: "2026-12-31" }, {
      p_currencies: ["EUR", "USD"],
    }), []);
    assert.deepEqual(await balances(owner, "EUR", [account]), [10_000]);
  };

  await refused(null, "save-expense", entry(), 401);
  for (const overrides of [
    { amount: 0.004 }, { amount: 1e17 }, { amount: null }, { category: "" }, { date: "2026-02-30" },
    { date: "not a date" }, { merchant: "m".repeat(256) }, { accountId: theirWallet },
    { accountId: account, currency: "USD" }, { accountId: "not-a-uuid" },
  ]) {
    await refused(owner, "save-expense", entry(overrides), 400);
  }
  assert.equal((await refused(owner, "save-expense", entry({ householdId: otherSpace }), 403)).code, "UNAUTHORIZED");
  for (const overrides of [{ amount: 0 }, { privacyScope: "secret" }, { ownerType: "stranger" }, { date: "2026-13-01" }]) {
    await refused(owner, "save-income", entry({ category: "salary", ...overrides }), 400);
  }
  await nothingWritten();

  const { id } = await saveExpense(owner, { amount: 10, accountId: account });
  for (const updates of [{ amount_cents: 0 }, { amount_cents: -100 }, { amount_cents: 12.5 }, { date: "2026-04-31" }]) {
    await refused(owner, "update-expense", { expenseId: id, updates }, 400);
  }
  await refused(other, "update-expense", { expenseId: id, updates: { amount_cents: 1 } }, 403);
  await refused(other, "delete-expense", { expenseId: id }, 403);
  assert.deepEqual(await row(owner, id).then(({ amount_cents, account_id }) => ({ amount_cents, account_id })),
    { amount_cents: 1_000, account_id: account });

  // The sign of a major amount never flips direction: the transaction type
  // does. An expense always debits its wallet and an income always credits it.
  const negativeExpense = await saveExpense(owner, { amount: -2.5, accountId: account });
  const negativeIncome = await saveIncome(owner, { amount: -4, accountId: account });
  assert.equal((await row(owner, negativeExpense.id)).amount_cents, 250);
  assert.equal((await row(owner, negativeIncome.id)).amount_cents, 400);
  assert.deepEqual(await balances(owner, "EUR", [account]), [10_000 - 1_000 - 250 + 400]);
  assert.equal((await summary(owner, { start: day, end: day })).expense_total_cents, 1_250);
});

test("regression: a save without a supported currency is refused instead of being stored in a guessed default", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const stored = () => sqlJson(`select type, currency, amount_cents from public.expenses
    where user_id = ${literal(owner.id)} and deleted_at is null order by amount_cents`);
  // Missing, unknown and non-ISO notations: a client must name the currency.
  for (const currency of [undefined, null, "", "XYZ", "円", "EURO"]) {
    for (const name of ["save-expense", "save-income"]) {
      const body = entry({ currency, ...(name === "save-income" ? { category: "salary" } : {}) });
      assert.equal((await refused(owner, name, body, 400)).code, "VALIDATION_ERROR", `${name} ${currency}`);
    }
  }
  const batch = await ok(owner, "save-transactions-batch", {
    transactions: [undefined, "XYZ", "円", "eur"].map((currency, index) =>
      ({ ...entry({ amount: index + 1, currency }), type: "expense" })),
  });
  assert.deepEqual(batch.results.map(({ index, success }) => [index, success]).sort(([a], [b]) => a - b),
    [[0, false], [1, false], [2, false], [3, true]]);
  // A supported code in any letter case is stored as named.
  await saveIncome(owner, { amount: 9, currency: " usd " });
  assert.deepEqual(await stored(), [
    { type: "expense", currency: "EUR", amount_cents: 400 },
    { type: "income", currency: "USD", amount_cents: 900 },
  ]);
});

test("regression: an unkeyed save naming a Space the caller does not belong to is refused, not filed as Personal", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  const householdId = await sharedSpace(owner);
  for (const name of ["save-expense", "save-income"]) {
    // Older clients and assistants send no idempotency key.
    const body = { ...entry({ householdId, category: name === "save-income" ? "salary" : "groceries" }), idempotencyKey: undefined };
    assert.equal((await refused(stranger, name, body, 403)).code, "UNAUTHORIZED", name);
  }
  assert.deepEqual(await sqlJson(`select id from public.expenses where user_id = ${literal(stranger.id)}`), [],
    "nothing is saved to the caller's Personal space either");
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, { p_household_id: householdId }), []);
});

test("regression: replaying a stored save after leaving its Space says it was saved, without the row; a save never stored is still UNAUTHORIZED", { timeout: 300_000 }, async () => {
  // The apps offer "Save to Personal" for UNAUTHORIZED, so calling a stored
  // save unsaved would record it twice.
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const template = { isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day } };
  const saves = [
    ["save-expense", entry({ householdId })],
    ["save-income", entry({ householdId, category: "salary", amount: 90 })],
    ["save-expense", entry({ householdId, amount: 7, ...template })],
    ["save-income", entry({ householdId, category: "salary", amount: 70, ...template })],
  ];
  const line = (amount) => ({ type: "expense", amount, currency: "EUR", date: day, category: "groceries", idempotencyKey: randomUUID() });
  const batch = { householdId, transactions: [line(3), line(4)] };
  // Mobile queues a save and sends it through the batch under the same key.
  const queued = batch.transactions.map(({ type: _type, ...rest }) => ["save-expense", entry({ ...rest, householdId })]);
  for (const [name, body] of [...saves, ["save-transactions-batch", batch]]) {
    assert.equal((await ok(member, name, body)).success, true, name);
  }
  const stored = () => sqlJson(`select id, household_id, amount_cents::int as cents from public.expenses
    where user_id = ${literal(member.id)} order by id`);
  const before = await stored();
  assert.equal(before.length, 6);
  // One stored batch row is deleted before the member leaves.
  const deleted = (await sqlJson(`select id from public.expenses where import_request_key = ${literal(batch.transactions[0].idempotencyKey)}`))[0].id;
  await ok(member, "delete-expense", { expenseId: deleted });

  assert.equal(unwrap(await member.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", member.id).select("id")).length, 1);
  for (const [name, body] of [...saves, ...queued, ["save-transactions-batch", batch]]) {
    assert.deepEqual(await refused(member, name, body, 403), {
      success: false, code: "SAVED_NOT_ACCESSIBLE",
      error: "This was already saved in a Space you can no longer access.",
    }, name);
  }
  for (const [name, body] of [
    ...saves.map(([name, body]) => [name, { ...body, idempotencyKey: randomUUID() }]),
    ["save-transactions-batch", { householdId, transactions: [line(5)] }],
    ["save-transactions-batch", { householdId, transactions: [...batch.transactions, line(5)] }],
  ]) {
    assert.equal((await refused(member, name, body, 403)).code, "UNAUTHORIZED", name);
  }
  assert.deepEqual(await stored(), before, "nothing was written, in the Space or in Personal");

  // Back in the Space, the same keys answer as ordinary replays.
  const invite = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "member" });
  await ok(member, "households-accept-invite", { token: invite.token });
  for (const [name, body] of saves) assert.equal((await ok(member, name, body)).duplicate, true, name);
  assert.deepEqual(await stored(), before);
});

test("regression: \"update-expense\" with \"No wallet\" and a split change in one edit takes the expense out of its wallet exactly once; an omitted wallet is kept, a named one is set", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id); // more than two wallets is a Plus entitlement
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const spaceWallet = async (name, currency = "EUR") => (await ok(owner, "save-wallet",
    { name, currency, openingBalanceCents: 100_000, householdId })).data.id;
  const [cash, card, dollars] = [await spaceWallet("Synthetic cash"), await spaceWallet("Synthetic card"),
    await spaceWallet("Synthetic dollars", "USD")];
  const personal = await wallet(owner, "EUR", 0);
  const shares = async () => {
    const reply = async (currency) => (await ok(owner, "list-wallets", { currency, householdId })).data;
    const rows = [...await reply("EUR"), ...await reply("USD")];
    return [cash, card, dollars].map((id) => rows.find((entry) => entry.id === id)?.current_balance_cents);
  };
  const split = (mine, theirs) => ({ splitType: "amount",
    memberSplits: [{ userId: owner.id, amount: mine }, { userId: member.id, amount: theirs }] });
  const resplit = (mine, theirs) => ({ reSplitRequested: true, splitUpdate: split(mine, theirs) });
  const update = (expenseId, updates, extra = {}) => ok(owner, "update-expense", { expenseId, updates, ...extra });
  const state = async (id) => (await sqlJson(`select e.account_id as wallet, e.currency, e.amount_cents::int as cents,
    g.payer_user_id as payer, (select array_agg(l.amount_cents::int order by l.amount_cents) from public.expense_split_lines l
      where l.split_group_id = g.id) as lines
    from public.expenses e join public.expense_split_groups g on g.id = e.split_group_id where e.id = ${literal(id)}`))[0];

  const { id } = await saveExpense(owner, { householdId, accountId: cash, amount: 30, customSplits: split(15, 15) });
  assert.deepEqual(await shares(), [97_000, 100_000, 100_000]);

  // Amount, payer and shares, each together with "No wallet".
  await update(id, { amount_cents: 4000, account_id: null });
  assert.deepEqual(await state(id), { wallet: null, currency: "EUR", cents: 4000, payer: owner.id, lines: [2000, 2000] });
  assert.deepEqual(await shares(), [100_000, 100_000, 100_000], "the old 30.00 left the wallet once, the new 40.00 never entered it");
  await update(id, { amount_cents: 5000, account_id: cash });
  assert.deepEqual(await shares(), [95_000, 100_000, 100_000], "a named wallet is set");
  await update(id, { payer_user_id: member.id, account_id: null });
  assert.deepEqual([(await state(id)).wallet, (await state(id)).payer], [null, member.id]);
  assert.deepEqual(await shares(), [100_000, 100_000, 100_000]);
  await update(id, { account_id: card }, resplit(20, 30));
  assert.deepEqual(await shares(), [100_000, 95_000, 100_000]);
  await update(id, { account_id: null }, resplit(10, 40));
  assert.deepEqual([(await state(id)).wallet, (await state(id)).lines], [null, [1000, 4000]]);
  assert.deepEqual(await shares(), [100_000, 100_000, 100_000]);
  // Unassigned stays unassigned when the wallet is not sent, also when the unchanged currency is.
  await update(id, { amount_cents: 6000, currency: "EUR" });
  assert.equal((await state(id)).wallet, null);

  // Not sent keeps the wallet.
  await update(id, { amount_cents: 7000, account_id: cash });
  await update(id, { amount_cents: 8000 });
  await update(id, { amount_cents: 9000, currency: "EUR", household_id: householdId });
  assert.equal((await state(id)).wallet, cash);
  assert.deepEqual(await shares(), [91_000, 100_000, 100_000]);

  // A wallet of another scope or currency is refused, and nothing moves.
  for (const wrong of [personal, dollars]) {
    assert.equal((await refused(owner, "update-expense", { expenseId: id,
      updates: { amount_cents: 1000, account_id: wrong } }, 400)).code, "VALIDATION_ERROR");
  }
  assert.deepEqual(await shares(), [91_000, 100_000, 100_000]);

  // With a new currency: "No wallet", then a wallet of that currency.
  await update(id, { currency: "USD", account_id: null });
  assert.deepEqual([(await state(id)).wallet, (await state(id)).currency], [null, "USD"]);
  assert.deepEqual(await shares(), [100_000, 100_000, 100_000]);
  await update(id, { amount_cents: 1000, account_id: dollars });
  assert.deepEqual(await shares(), [100_000, 100_000, 99_000]);

  // Shared income and a shared series go through the same writers.
  const income = await saveIncome(owner, { householdId, accountId: cash, amount: 30, customSplits: split(15, 15) });
  assert.deepEqual(await shares(), [103_000, 100_000, 99_000]);
  await update(income.id, { amount_cents: 4000, account_id: null });
  assert.equal((await state(income.id)).wallet, null);
  assert.deepEqual(await shares(), [100_000, 100_000, 99_000]);
  const start = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  const series = await saveExpense(owner, { householdId, accountId: cash, amount: 30, date: start, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: start }, customSplits: split(15, 15) });
  await update(series.id, { amount_cents: 4000 });
  assert.equal((await state(series.id)).wallet, cash);
  await update(series.id, { amount_cents: 5000, account_id: null });
  assert.deepEqual([(await state(series.id)).wallet, (await state(series.id)).lines], [null, [2500, 2500]]);
  await update(series.id, { amount_cents: 6000, account_id: card });
  assert.equal((await state(series.id)).wallet, card);

  // The calls of the update-expense deployed before this change (named
  // arguments, no p_clear_account) still resolve, and still keep the wallet.
  const released = async (name, expenseId, cents, previous) => sql(`begin;
    select set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true);
    select public.${name}(p_actor_user_id => ${literal(owner.id)}, p_expense_id => e.id, p_split_group_id => g.id,
      p_household_id => e.household_id, p_payer_user_id => g.payer_user_id, p_split_type => 'amount', p_currency => e.currency,
      p_total_amount_cents => ${cents}, p_description => 'Released call',
      p_lines => jsonb_build_array(jsonb_build_object('user_id', ${literal(owner.id)}, 'amount_cents', ${cents / 2}),
        jsonb_build_object('user_id', ${literal(member.id)}, 'amount_cents', ${cents / 2})),
      p_expected_parent => jsonb_build_object('household_id', e.household_id, 'currency', e.currency,
        'amount_cents', e.amount_cents, 'split_group_id', e.split_group_id, 'account_id', e.account_id),
      ${previous ? "p_previous_split_group_id => g.id," : ""} p_target_account_id => null, p_expense_patch => '{}'::jsonb)
    from public.expenses e join public.expense_split_groups g on g.id = e.split_group_id where e.id = ${literal(expenseId)};
    commit;`);
  await released("households_commit_expense_split_write_with_patch_v3", id, 2000, true);
  await released("households_commit_recurring_template_split_v1", series.id, 7000, false);
  assert.deepEqual([(await state(id)).wallet, (await state(id)).cents], [dollars, 2000]);
  assert.deepEqual([(await state(series.id)).wallet, (await state(series.id)).cents], [card, 7000]);
});

test("contracts: \"No wallet\" is accepted on every kind of saved transaction \"update-expense\" edits, and a transfer is not one", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const [cash, savings] = [await wallet(owner, "EUR", 100_000, "Synthetic cash"), await wallet(owner, "EUR", 0, "Synthetic savings")];
  const clear = async (id) => {
    await edit(owner, id, { account_id: null });
    assert.equal((await row(owner, id)).account_id, null);
  };
  await clear((await saveExpense(owner, { accountId: cash, amount: 10 })).id);
  await clear((await saveIncome(owner, { accountId: cash, amount: 20 })).id);
  assert.deepEqual(await balances(owner, "EUR", [cash]), [100_000]);

  const series = await saveExpense(owner, { accountId: cash, amount: 30, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day } });
  const paid = (await ok(owner, "confirm-recurring-occurrence", { recurringId: series.id, scheduledOccurrenceDate: day,
    paidDate: day, amount: 30, accountId: cash, clientRecordId: randomUUID(), idempotencyKey: randomUUID() })).data;
  const paidId = (await sqlJson(`select actual_transaction_id as id from public.recurring_occurrences
    where recurring_id = ${literal(series.id)} and status = 'confirmed'`))[0].id;
  assert.ok(paid);
  assert.deepEqual(await balances(owner, "EUR", [cash]), [97_000]);
  await clear(paidId);
  await clear(series.id);
  assert.deepEqual(await balances(owner, "EUR", [cash]), [100_000]);

  // A transfer keeps both wallets: it is not a transaction this endpoint
  // edits. Its fee is one: without the source wallet it stops being the fee.
  const { data: transfer } = await ok(owner, "create-wallet-transfer", { fromAccountId: cash, toAccountId: savings,
    amountCents: 5000, currency: "EUR", toAmountCents: 5000, toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 100,
    date: day, transferContractVersion: 2, clientRecordId: randomUUID() });
  await refused(owner, "update-expense", { expenseId: transfer.id, updates: { account_id: null } }, 404);
  assert.deepEqual(await balances(owner, "EUR", [cash, savings]), [94_900, 5000]);
  await clear(transfer.fee_expense_id);
  assert.deepEqual(await balances(owner, "EUR", [cash, savings]), [95_000, 5000]);
  assert.deepEqual(await sqlJson(`select fee_amount_cents::int as fee, fee_expense_id from public.account_transfers
    where id = ${literal(transfer.id)}`), [{ fee: 0, fee_expense_id: null }]);

  // A settled split: the wallet alone may go, the amount may not.
  const householdId = await sharedSpace(owner, [member]);
  const shared = (await ok(owner, "save-wallet", { name: "Synthetic shared", currency: "EUR", openingBalanceCents: 10_000, householdId })).data.id;
  const settled = await saveExpense(owner, { householdId, accountId: shared, amount: 30, customSplits: { splitType: "amount",
    memberSplits: [{ userId: owner.id, amount: 15 }, { userId: member.id, amount: 15 }] } });
  const scope = { p_household_id: householdId, p_member_user_id: owner.id, p_currency: "EUR" };
  const due = unwrap(await member.client.rpc("households_get_settlement_calculation_v3", scope));
  assert.equal(unwrap(await member.client.rpc("households_settle_amount_and_notify_v2", { ...scope, p_mode: "to_member",
    p_amount_cents: 1500, p_expected_snapshot_token: due.snapshot_token, p_client_mutation_id: randomUUID() })).status, "applied");
  assert.equal((await refused(owner, "update-expense", { expenseId: settled.id,
    updates: { amount_cents: 4000, account_id: null } }, 400)).reason, "SPLIT_LINES_SETTLED");
  assert.equal((await row(owner, settled.id)).account_id, shared);
  await clear(settled.id);
  assert.equal((await ok(owner, "list-wallets", { currency: "EUR", householdId })).data
    .find(({ id }) => id === shared).current_balance_cents, 10_000);
});

test("contracts: only the creator, the Space owner or a Space admin edits or deletes another member's shared expense", { timeout: 300_000 }, async () => {
  // Owner decision 2026-12-15. Ordinary members keep full rights on their own
  // Space expenses; every refusal is a final 403 and writes nothing.
  const owner = await actor();
  const admin = await actor();
  const member = await actor();
  const other = await actor();
  const householdId = await sharedSpace(owner, [admin, member, other]);
  const roleRow = async (who) => unwrap(await owner.client.from("household_members").select("id")
    .eq("household_id", householdId).eq("user_id", who.id).single()).id;
  unwrap(await owner.client.from("household_members").update({ role: "admin" }).eq("id", await roleRow(admin)).select("id"));
  const ownersExpense = await saveExpense(owner, { amount: 18, householdId });
  const othersExpense = await saveExpense(other, { amount: 7, householdId });
  const membersExpense = await saveExpense(member, { amount: 5, householdId });
  const stored = async (id) => (await sqlJson(`select amount_cents::int as cents, category, deleted_at is null as active
    from public.expenses where id = ${literal(id)}`))[0];
  const before = await stored(ownersExpense.id);

  // An ordinary member: no single edit, delete, batch edit or direct write.
  const editReply = await refused(member, "update-expense", { expenseId: ownersExpense.id, updates: { amount_cents: 2_000 } }, 403);
  assert.equal(editReply.code, "SPACE_ROLE_REQUIRED");
  const deleteReply = await refused(member, "delete-expense", { expenseId: ownersExpense.id }, 403);
  assert.equal(deleteReply.code, "SPACE_ROLE_REQUIRED");
  // A request that also names the member's own expense is refused as a whole.
  const mixed = await refused(member, "delete-expense", { expenseIds: `${membersExpense.id},${ownersExpense.id}` }, 403);
  assert.deepEqual(mixed.refusedExpenseIds, [ownersExpense.id]);
  assert.equal((await stored(membersExpense.id)).active, true, "nothing in a refused request is deleted");
  const batch = await refused(member, "update-transactions-batch", {
    transactionIds: [membersExpense.id, ownersExpense.id], householdId, updates: { category: "dining" },
  }, 403);
  assert.equal(batch.code, "SPACE_ROLE_REQUIRED");
  assert.deepEqual(unwrap(await member.client.from("expenses").update({ amount_cents: 1 }).eq("id", ownersExpense.id).select("id")), []);
  assert.deepEqual(unwrap(await member.client.from("expenses").delete().eq("id", ownersExpense.id).select("id")), []);
  assert.deepEqual(await stored(ownersExpense.id), before);
  assert.equal((await stored(membersExpense.id)).category, "groceries");

  // The member manages their own Space expense.
  assert.equal((await edit(member, membersExpense.id, { category: "dining" })).category, "dining");
  const ownBatch = await ok(member, "update-transactions-batch", {
    transactionIds: [membersExpense.id], householdId, updates: { category: "household" },
  });
  assert.equal(ownBatch.data[0].category, "household");

  // An admin and the Space owner manage any member's full expense.
  assert.equal((await edit(admin, ownersExpense.id, { amount_cents: 2_000 })).amount_cents, 2_000);
  assert.equal((await edit(owner, othersExpense.id, { category: "dining" })).category, "dining");
  const adminBatch = await ok(admin, "update-transactions-batch", {
    transactionIds: [ownersExpense.id, othersExpense.id], householdId, updates: { category: "transport" },
  });
  assert.deepEqual(adminBatch.data.map(({ category }) => category), ["transport", "transport"]);
  assert.equal((await ok(admin, "delete-expense", { expenseId: othersExpense.id })).deletedCount, 1);
  assert.equal((await ok(member, "delete-expense", { expenseId: membersExpense.id })).deletedCount, 1);
  assert.deepEqual(await feedIds(owner, { start: day, end: day }, { p_household_id: householdId }), [ownersExpense.id]);

  // The right follows the current role: a demoted admin is refused.
  unwrap(await owner.client.from("household_members").update({ role: "member" }).eq("id", await roleRow(admin)).select("id"));
  await refused(admin, "update-expense", { expenseId: ownersExpense.id, updates: { amount_cents: 2_100 } }, 403);
  await refused(admin, "delete-expense", { expenseId: ownersExpense.id }, 403);
  assert.deepEqual(await stored(ownersExpense.id), { cents: 2_000, category: "transport", active: true });
});

test("regression: an edit to an unsupported currency is refused instead of becoming USD", { timeout: 90_000 }, async () => {
  const owner = await actor();
  const saved = (await ok(owner, "save-expense", {
    amount: 9.99, category: "groceries", currency: "EUR", date: "2026-10-04",
    accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  for (const currency of ["XYZ", "円", ""]) {
    const reply = await call(owner, "update-expense", { expenseId: saved.id, updates: { currency } });
    assert.equal(reply.status, 400, `${JSON.stringify(currency)}: ${reply.text}`);
    assert.equal(reply.body.code, "VALIDATION_ERROR");
  }
  assert.deepEqual(await sqlJson(`select currency, amount_cents from public.expenses where id = ${literal(saved.id)}`),
    [{ currency: "EUR", amount_cents: 999 }]);
  const moved = await ok(owner, "update-expense", { expenseId: saved.id, updates: { currency: "usd" } });
  assert.equal(moved.data.currency, "USD", "a supported code is normalized");
});

// The file import in the Mobile app (import_preparation.dart) saves through
// save-transactions-batch with this shape. A row always carries `accountId`
// (null means "unassigned"), and the chunk's debugTraceId makes every row's
// request key replayable.
const importRow = (overrides = {}) => ({
  type: "expense", amount: 5, category: "uncategorized", currency: "EUR", date: day, accountId: null,
  clientCreatedAt: "2026-07-14T12:00:00.000Z", isRecurring: false, ...overrides,
});
const importChunk = (user, debugTraceId, transactions, extra = {}) => call(user, "save-transactions-batch", {
  userId: user.id, debugTraceId, manualImportMode: true, progressOffset: 0, progressTotal: transactions.length,
  skipSemanticDuplicates: true, transactions, ...extra,
});
const verdicts = (reply) => reply.body.results
  .map(({ index, success, duplicate, duplicateKind }) => [index, success, duplicate === true ? duplicateKind : "-"])
  .sort(([a], [b]) => a - b);
const savedRows = (user) => sqlJson(`select type, amount_cents::int as cents, currency, category, account_id,
  household_id from public.expenses where user_id = ${literal(user.id)} and deleted_at is null
  order by type, currency, amount_cents, raw_text`);
const importTrace = (user, range) => `import-${Date.now()}-${user.id.slice(0, 8)}:${range}`;

test("regression: a file import stores exactly its valid rows; replays and duplicates add nothing; request keys never collide across users", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const stranger = await actor();
  const account = await wallet(owner, "EUR", 10_000);
  const trace = importTrace(owner, "0-8");
  const rows = [
    importRow({ description: "Synthetic コーヒー" }),
    importRow({ description: "Synthetic コーヒー" }), // a second, genuine purchase
    importRow({ description: "قهوة تجريبية" }), // another script, same amount and day
    importRow({ type: "income", category: "salary", amount: 20, description: "Synthetic Gehalt", accountId: account }),
    importRow({ amount: 0, description: "zero amount" }),
    importRow({ date: "2026-02-30", description: "impossible day" }),
    importRow({ currency: "USD", accountId: account, description: "USD row on an EUR wallet" }),
    importRow({ currency: "USD", amount: 7.5, description: "Synthetic USD import" }),
  ];
  const first = await importChunk(owner, trace, rows);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(verdicts(first), [
    [0, true, "-"], [1, true, "-"], [2, true, "-"], [3, true, "-"],
    [4, false, "-"], [5, false, "-"], [6, false, "-"], [7, true, "-"],
  ]);
  for (const index of [4, 5, 6]) {
    const { error } = first.body.results.find((result) => result.index === index);
    assert.equal(typeof error, "string");
    assert.doesNotMatch(error, /duplicate key|violates/i, "a refused row never shows a database error");
  }
  const expected = [
    { type: "expense", cents: 500, currency: "EUR", category: "uncategorized", account_id: null, household_id: null },
    { type: "expense", cents: 500, currency: "EUR", category: "uncategorized", account_id: null, household_id: null },
    { type: "expense", cents: 500, currency: "EUR", category: "uncategorized", account_id: null, household_id: null },
    { type: "expense", cents: 750, currency: "USD", category: "uncategorized", account_id: null, household_id: null },
    { type: "income", cents: 2_000, currency: "EUR", category: "salary", account_id: account, household_id: null },
  ].sort((a, b) => a.type.localeCompare(b.type) || a.currency.localeCompare(b.currency) || a.cents - b.cents);
  assert.deepEqual(await savedRows(owner), expected);
  // Only the income is bound to the wallet; unassigned rows touch no wallet.
  assert.deepEqual(await balances(owner, "EUR", [account]), [12_000]);
  assert.deepEqual(await savedRows(other), []);

  const read = async () => ({
    eur: await summary(owner, { start: day, end: day }),
    both: await summary(owner, { start: day, end: day }, { p_currencies: ["EUR", "USD"] }),
    feed: await feedIds(owner, { start: day, end: day }, { p_currencies: ["EUR", "USD"] }),
  });
  const imported = await read();
  assert.equal(imported.eur.expense_total_cents, 1_500);
  assert.equal(imported.eur.income_total_cents, 2_000);
  assert.deepEqual(imported.both.currency_type_totals, [
    { currency: "EUR", expense_total_cents: 1_500, income_total_cents: 2_000, transaction_count: 4 },
    { currency: "USD", expense_total_cents: 750, income_total_cents: 0, transaction_count: 1 },
  ]);
  assert.equal(imported.feed.length, 5);

  // A resent chunk (lost reply, automatic retry) stores nothing and reports
  // the rows an earlier attempt saved.
  const replay = await importChunk(owner, trace, rows);
  assert.deepEqual(verdicts(replay), [
    [0, false, "request"], [1, false, "request"], [2, false, "request"], [3, false, "request"],
    [4, false, "-"], [5, false, "-"], [6, false, "-"], [7, false, "request"],
  ]);
  assert.deepEqual(await savedRows(owner), expected);
  assert.deepEqual(await balances(owner, "EUR", [account]), [12_000]);

  // The same file imported again under a new trace id skips what matches an
  // existing row, per occurrence: the second coffee matches the second row
  // already stored, a third identical purchase is new.
  const again = await importChunk(owner, importTrace(owner, "0-5"), [
    rows[0], rows[1], rows[0], rows[2], rows[3], rows[7],
  ]);
  assert.deepEqual(verdicts(again), [
    [0, false, "semantic"], [1, false, "semantic"], [2, true, "-"],
    [3, false, "semantic"], [4, false, "semantic"], [5, false, "semantic"],
  ]);
  assert.equal((await savedRows(owner)).length, expected.length + 1);
  assert.deepEqual(await balances(owner, "EUR", [account]), [12_000]);

  // Choosing to keep duplicates stores a copy, which is the user's decision.
  const kept = await importChunk(owner, importTrace(owner, "5-6"), [rows[3]], { skipSemanticDuplicates: false });
  assert.deepEqual(verdicts(kept), [[0, true, "-"]]);
  assert.deepEqual(await balances(owner, "EUR", [account]), [14_000]);

  // Another user's identical trace id and row index is another request.
  const theirs = await importChunk(other, trace, [importRow({ amount: 9, description: "Synthetic other user" })]);
  assert.deepEqual(verdicts(theirs), [[0, true, "-"]]);
  assert.deepEqual(await savedRows(other), [
    { type: "expense", cents: 900, currency: "EUR", category: "uncategorized", account_id: null, household_id: null },
  ]);
  assert.equal((await savedRows(owner)).length, expected.length + 2);
  assert.equal((await ok(other, "list-expenses", {
    userId: other.id, startDate: day, endDate: day, currency: "EUR",
  })).data.length, 1);

  // A body user id never redirects rows to someone else's account.
  const spoof = await call(stranger, "save-transactions-batch", {
    userId: owner.id, debugTraceId: importTrace(stranger, "0-1"), manualImportMode: true,
    transactions: [importRow({ amount: 3, description: "spoofed owner" })],
  });
  assert.equal(spoof.status, 200, spoof.text);
  assert.equal((await savedRows(stranger)).length, 1);
  assert.equal((await savedRows(owner)).length, expected.length + 2);

  // Refusals write nothing: a Space the caller is not in, and an oversized file chunk.
  const beforeRefusals = await savedRows(owner);
  const foreignSpace = await sharedSpace(other);
  const outsider = await importChunk(owner, importTrace(owner, "0-1"), [importRow()], { householdId: foreignSpace });
  assert.equal(outsider.status, 403, outsider.text);
  assert.equal(outsider.body.code, "UNAUTHORIZED");
  const oversized = await importChunk(owner, importTrace(owner, "0-501"), Array.from({ length: 501 }, () => importRow()));
  assert.equal(oversized.status, 400, oversized.text.slice(0, 200));
  assert.deepEqual(await savedRows(owner), beforeRefusals);
  assert.deepEqual(await sqlJson(`select id from public.expenses where household_id = ${literal(foreignSpace)}`), []);
});

// The duplicate check reads stored rows by key, and the keys travel in the
// read's URL. A full chunk of statement lines in other scripts made that URL
// far longer than the API gateway accepts (HTTP 400), so the chunk failed the
// same way on every retry.
// The stored semantic key is the database's (its trigger computes it); a
// separate TypeScript copy of that computation read combining marks and long
// text differently, so re-imported Thai, Devanagari, ... rows were stored again.
test("regression: a full multilingual import chunk is checked for stored duplicates and replays", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const lines = [
    "Сільпо, супермаркет (Київ) — оплата карткою", "セブン-イレブン 渋谷道玄坂店 カード払い（交通系）",
    "ร้านกาแฟอเมซอน สาขาสยามพารากอน, ชำระด้วยบัตร", "बिग बाज़ार (मुंबई) – कार्ड भुगतान, किराना",
    "كارفور مصر، مدينة نصر (دفع بالبطاقة)", "스타벅스 강남역점 (체크카드), 아메리카노",
    "আড়ং, ধানমন্ডি — পাঞ্জাবি", "مَطْعَمُ الْفَوَّالِ — فُولٌ وَطَعْمِيَّةٌ", "סוּפֶּר שׁוּפֶּרְסַל, תֵּל אָבִיב",
    // Vietnamese typed with combining marks (NFD), as some keyboards do.
    "Cà phê sữa đá, Phở bò tái".normalize("NFD"),
    // Longer than the 80 characters the key keeps; with characters outside
    // the Basic Multilingual Plane, which take two UTF-16 units each.
    "Оплата комунальних послуг за грудень: електроенергія, газопостачання, водопостачання, вивезення сміття — особовий рахунок",
    "𠮷野家 渋谷店 𩸽定食 𠮷野家 渋谷店 𩸽定食 𠮷野家 渋谷店 𩸽定食 𠮷野家 渋谷店 𩸽定食 𠮷野家 渋谷店 𩸽定食 𠮷野家 渋谷店 𩸽定食 カード払い",
  ];
  // 247 different purchases, then one purchase three times.
  const rows = [
    ...Array.from({ length: 247 }, (_, index) =>
      importRow({ amount: 1 + index, description: `Synthetic ${lines[index % lines.length]} ${index}` })),
    ...Array.from({ length: 3 }, () => importRow({ amount: 90, description: `Synthetic ${lines[0]}` })),
  ];
  const trace = importTrace(owner, "0-250");
  const first = await importChunk(owner, trace, rows);
  assert.equal(first.status, 200, first.text.slice(0, 500));
  assert.deepEqual(verdicts(first), rows.map((_, index) => [index, true, "-"]));

  // A resend of the chunk is its replay, row by row.
  const replay = await importChunk(owner, trace, rows);
  assert.equal(replay.status, 200, replay.text.slice(0, 500));
  assert.deepEqual(verdicts(replay), rows.map((_, index) => [index, false, "request"]));

  // The file again skips each stored row once; a fourth identical purchase is new.
  const again = await importChunk(owner, importTrace(owner, "0-251"), [...rows, rows[249]]);
  assert.equal(again.status, 200, again.text.slice(0, 500));
  assert.deepEqual(verdicts(again), [
    ...rows.map((_, index) => [index, false, "semantic"]),
    [250, true, "-"],
  ]);
  assert.equal((await savedRows(owner)).length, 251);
});

// PostgREST answers at most max_rows (1000) rows per read. A purchase stored
// more often than that must not hide another stored purchase checked in the
// same read.
test("regression: stored duplicates beyond one PostgREST page are still skipped", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const rent = importRow({ amount: 700, description: "Synthetic Оренда квартири" });
  // Its key sorts after the rent's ("8000" > "70000" cents), so an unordered
  // read through the key index returns the rent copies first.
  const shop = importRow({ amount: 80, description: "Synthetic Сільпо" });
  const fresh = importRow({ amount: 3, description: "Synthetic Нова Пошта" });
  const stored = await importChunk(owner, importTrace(owner, "0-1"), [rent]);
  assert.deepEqual(verdicts(stored), [[0, true, "-"]]);
  // 1,050 more stored copies of the rent, ahead of the shop row in storage.
  await sql(`insert into public.expenses
    select (jsonb_populate_record(null::public.expenses, to_jsonb(e) || jsonb_build_object(
      'id', gen_random_uuid(), 'import_request_key', null, 'idempotency_key', null,
      'wallet_capture_idempotency_key', null))).*
    from public.expenses e cross join generate_series(1, 1050)
    where e.user_id = ${literal(owner.id)} and e.deleted_at is null`);
  assert.deepEqual(verdicts(await importChunk(owner, importTrace(owner, "1-2"), [shop])), [[0, true, "-"]]);
  assert.equal((await savedRows(owner)).length, 1052);

  const again = await importChunk(owner, importTrace(owner, "0-3"), [rent, shop, fresh]);
  assert.equal(again.status, 200, again.text.slice(0, 500));
  assert.deepEqual(verdicts(again), [[0, false, "semantic"], [1, false, "semantic"], [2, true, "-"]]);
  assert.equal((await savedRows(owner)).length, 1053);
});

test("regression: two concurrent sends of one import request store the row once and the later one answers as the request replay", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const trace = importTrace(owner, "0-1");
  const rows = [importRow({ amount: 6, description: "Synthetic raced import" })];
  // Both sends pass the request-key read, then their inserts queue behind a
  // lock on the owner's auth row (the insert's foreign-key check). On release
  // one insert commits and the other meets the unique request key (23505).
  const raced = await overlapWrites(`select id from auth.users where id = :'fixture_id' for update;`, owner.id,
    [1, 2].map(() => () => importChunk(owner, trace, rows)));
  for (const reply of raced) assert.equal(reply.status, 200, reply.text);
  const stored = await sqlJson(`select id from public.expenses where user_id = ${literal(owner.id)} and deleted_at is null`);
  assert.equal(stored.length, 1, "the row is stored once");
  const winner = raced.find((reply) => reply.body.results[0].success === true);
  const loser = raced.find((reply) => reply !== winner);
  assert(winner && loser, `one send stores the row: ${raced.map((reply) => reply.text.slice(0, 300)).join(" | ")}`);
  assert.equal(winner.body.results[0].id, stored[0].id);
  // The later send answers exactly like a resend after the row was stored.
  const replay = await importChunk(owner, trace, rows);
  assert.deepEqual(verdicts(replay), [[0, false, "request"]]);
  assert.deepEqual(loser.body.results, replay.body.results, loser.text.slice(0, 400));
  assert.deepEqual(loser.body.summary, replay.body.summary);
  assert.equal(loser.body.success, true);
  assert.equal(loser.body.results[0].id, stored[0].id);
  assert.deepEqual(await sqlJson(`select id from public.expenses where user_id = ${literal(owner.id)} and deleted_at is null`), stored);
});

test("regression: update-expense refuses a recurring flag without a schedule as a validation error and changes nothing", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const plain = (await saveExpense(owner, { amount: 7 })).id;
  const template = (await saveExpense(owner, {
    amount: 9, isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day },
  })).id;
  const stored = () => sqlJson(`select id, amount_cents, is_recurring, recurrence_rule, sync_revision, updated_at
    from public.expenses where id in (${literal(plain)}, ${literal(template)}) order by amount_cents`);
  const before = await stored();
  for (const [expenseId, updates] of [
    [plain, { is_recurring: true }],
    [plain, { is_recurring: true, recurrence_rule: null }],
    [template, { recurrence_rule: null }],
  ]) {
    const reply = await refused(owner, "update-expense", { expenseId, updates }, 400);
    assert.equal(reply.success, false);
    assert.equal(reply.code, "VALIDATION_ERROR");
    assert.equal(reply.error, "recurrence_rule is required when is_recurring is true");
  }
  assert.deepEqual(await stored(), before);
  // The shape both apps send for a template edit (flag with its schedule) still applies.
  const edited = await edit(owner, template, {
    is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day },
  });
  assert.equal(edited.is_recurring, true);
  assert.equal(edited.recurrence_rule.frequency, "monthly");
});

test("regression: a file import into a Space splits each row, keeps wallets of other scopes out and stays out of the importer's Personal reads", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const personalWallet = await wallet(owner, "EUR", 10_000, "Synthetic personal");
  const spaceWallet = (await ok(owner, "save-wallet", {
    name: "Synthetic Space wallet", currency: "EUR", openingBalanceCents: 10_000, householdId,
  })).data.id;
  const reply = await importChunk(owner, importTrace(owner, "0-4"), [
    importRow({ amount: 8, description: "Synthetic Space coffee", accountId: spaceWallet }),
    importRow({ amount: 2, description: "Synthetic Space snack" }),
    importRow({ type: "income", category: "salary", amount: 30, description: "Synthetic Space refund" }),
    importRow({ amount: 4, description: "Personal wallet in a Space", accountId: personalWallet }),
  ], { householdId });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(verdicts(reply), [[0, true, "-"], [1, true, "-"], [2, true, "-"], [3, false, "-"]]);
  const rows = await sqlJson(`select id, type, amount_cents::int as cents, account_id, household_id from public.expenses
    where user_id = ${literal(owner.id)} and deleted_at is null order by type, amount_cents`);
  assert.deepEqual(rows.map(({ id, ...rest }) => rest), [
    { type: "expense", cents: 200, account_id: null, household_id: householdId },
    { type: "expense", cents: 800, account_id: spaceWallet, household_id: householdId },
    { type: "income", cents: 3_000, account_id: null, household_id: householdId },
  ]);
  // Expenses are split equally between the two members by default.
  const [snack, coffee] = rows;
  const lines = (id) => sqlJson(`select l.amount_cents::int as cents from public.expense_split_lines l
    join public.expense_split_groups g on g.id = l.split_group_id where g.expense_id = ${literal(id)} order by l.user_id`);
  assert.deepEqual(await lines(snack.id), [{ cents: 100 }, { cents: 100 }]);
  assert.deepEqual(await lines(coffee.id), [{ cents: 400 }, { cents: 400 }]);
  assert.deepEqual(await balances(owner, "EUR", [personalWallet]), [10_000]);
  const spaceBalance = async () => (await ok(owner, "list-wallets", { currency: "EUR", householdId })).data
    .find(({ id }) => id === spaceWallet).current_balance_cents;
  assert.equal(await spaceBalance(), 9_200);

  const spaceArgs = { p_household_id: householdId };
  const window = { start: day, end: day };
  assert.deepEqual(await feedIds(member, window, spaceArgs), rows.map(({ id }) => id).sort());
  assert.equal((await summary(member, window, spaceArgs)).expense_total_cents, 1_000);
  assert.equal((await summary(member, window, spaceArgs)).income_total_cents, 3_000);
  assert.deepEqual(await feedIds(owner, window), [], "Space rows are not Personal rows");
  assert.deepEqual(await feedIds(member, window), []);
});

test("regression: moving a transaction between Personal and a Space re-homes its wallet, split and Pocket membership, and an explicit Pocket survives edits", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const stranger = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const pockets = await planPockets(owner, july.start, [["Auto", ["groceries"]], ["Chosen", ["dining"]]]);
  const personal = await wallet(owner, "EUR", 10_000, "Synthetic personal");
  const spaceWallet = (await ok(owner, "save-wallet", {
    name: "Synthetic Space wallet", currency: "EUR", openingBalanceCents: 10_000, householdId,
  })).data.id;
  const spaceBalance = async () => (await ok(owner, "list-wallets", { currency: "EUR", householdId })).data
    .find(({ id }) => id === spaceWallet).current_balance_cents;
  const assignments = (id) => sqlJson(`select pocket_id, state from public.pocket_transaction_assignments
    where expense_id = ${literal(id)}`);
  const splitLines = (id) => sqlJson(`select l.amount_cents::int as cents from public.expense_split_lines l
    join public.expense_split_groups g on g.id = l.split_group_id where g.expense_id = ${literal(id)} order by l.amount_cents`);
  const splitGroups = async (id) => (await sqlJson(`select id from public.expense_split_groups
    where expense_id = ${literal(id)}`)).length;
  const walletsNow = async () => [(await balances(owner, "EUR", [personal]))[0], await spaceBalance()];

  const { id } = (await ok(owner, "save-expense", entry({
    amount: 10, accountId: personal, pocketId: pockets.Chosen,
  }))).data;
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 1_000 });
  assert.deepEqual(await assignments(id), [{ pocket_id: pockets.Chosen, state: "include" }]);
  assert.deepEqual(await walletsNow(), [9_000, 10_000]);

  // An explicit Pocket is the one decision about this expense: its category
  // and month do not move it into another Pocket, and it counts once.
  await edit(owner, id, { category: "transport" }, { category: "groceries" });
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 1_000 });
  await edit(owner, id, { category: "groceries" }, { category: "transport" });
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 1_000 },
    "an automatic Pocket for the category does not take it over");
  await edit(owner, id, { date: "2026-08-02" }, { date: day });
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 0 });
  await edit(owner, id, { date: day }, { date: "2026-08-02" });
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 1_000 });

  // Into the Space: the Personal wallet and the Personal Pocket decision no
  // longer apply; the Space wallet is resolved and the Space splits it.
  await edit(owner, id, { household_id: householdId });
  assert.deepEqual(await sqlJson(`select household_id, account_id from public.expenses where id = ${literal(id)}`),
    [{ household_id: householdId, account_id: spaceWallet }]);
  assert.deepEqual(await walletsNow(), [10_000, 9_000]);
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 0 });
  assert.deepEqual(await assignments(id), [], "no explicit decision is left pointing at a Space row");
  assert.deepEqual(await splitLines(id), [{ cents: 500 }, { cents: 500 }]);
  assert.deepEqual(await feedIds(member, { start: day, end: day }, { p_household_id: householdId }), [id]);
  assert.equal((await summary(member, { start: day, end: day }, { p_household_id: householdId })).expense_total_cents, 1_000);

  // A Space edit re-splits and moves the Space wallet.
  await edit(owner, id, { amount_cents: 4_000 }, { amount_cents: 1_000, currency: "EUR" });
  assert.deepEqual(await splitLines(id), [{ cents: 2_000 }, { cents: 2_000 }]);
  assert.deepEqual(await walletsNow(), [10_000, 6_000]);

  // A Space the caller is not in refuses the move and changes nothing.
  const foreignSpace = await sharedSpace(stranger);
  assert.equal((await refused(owner, "update-expense", { expenseId: id, updates: { household_id: foreignSpace } }, 403)).code,
    "UNAUTHORIZED");
  assert.deepEqual((await row(owner, id)).household_id, householdId);
  assert.deepEqual(await walletsNow(), [10_000, 6_000]);

  // Back to Personal: the Space split disappears, the Personal wallet is
  // debited and the category decides the Pocket again.
  await edit(owner, id, { household_id: null });
  assert.deepEqual(await sqlJson(`select household_id, account_id from public.expenses where id = ${literal(id)}`),
    [{ household_id: null, account_id: personal }]);
  assert.equal(await splitGroups(id), 0);
  assert.deepEqual(await walletsNow(), [6_000, 10_000]);
  assert.deepEqual(await feedIds(member, { start: day, end: day }, { p_household_id: householdId }), []);
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 4_000, Chosen: 0 });

  await ok(owner, "delete-expense", { expenseId: id });
  assert.deepEqual(await walletsNow(), [10_000, 10_000]);
  assert.deepEqual(await pocketSpend(owner, july.start), { Auto: 0, Chosen: 0 });
  assert.deepEqual(await assignments(id), []);
});

test("contracts: multi-currency reads agree with the persisted rows, keep rows native, and follow edits and deletion", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const both = ["EUR", "USD"];
  const wide = { start: "2026-07-01", end: "2026-08-31" };
  const e1 = (await saveExpense(owner, { amount: 10, category: "groceries", date: "2026-07-14" })).id;
  const e3 = (await saveExpense(owner, { amount: 5, currency: "USD", category: "groceries", date: "2026-07-14" })).id;
  const e2 = (await saveExpense(owner, { amount: 4.5, category: "dining", date: "2026-07-15" })).id;
  const e4 = (await saveExpense(owner, { amount: 7, currency: "USD", category: "dining", date: "2026-08-02" })).id;
  const i1 = (await saveIncome(owner, { amount: 100, category: "salary", date: "2026-07-20" })).id;
  const i2 = (await saveIncome(owner, { amount: 30, currency: "USD", category: "salary", date: "2026-08-03" })).id;
  const gone = (await saveExpense(owner, { amount: 99, currency: "USD", category: "groceries", date: "2026-07-14" })).id;
  await ok(owner, "delete-expense", { expenseId: gone });
  await saveExpense(other, { amount: 1234, currency: "USD", date: "2026-07-14" });
  const byKey = (items, key) => Object.fromEntries(items.map((item) => [key(item), item.amount_cents]));
  const read = (args = {}) => summary(owner, wide, { p_currencies: both, p_interval_granularity: "monthly", ...args });

  const mixed = await read();
  assert.equal(mixed.transaction_count, 6);
  assert.equal(mixed.has_multiple_currencies, true);
  // The per-currency breakdowns are the aggregate inputs; the unconverted sum is not a total.
  assert.deepEqual(mixed.currency_type_totals, [
    { currency: "EUR", expense_total_cents: 1_450, income_total_cents: 10_000, transaction_count: 3 },
    { currency: "USD", expense_total_cents: 1_200, income_total_cents: 3_000, transaction_count: 3 },
  ]);
  assert.deepEqual(byKey(mixed.currency_category_summaries, ({ category, currency }) => `${category}:${currency}`),
    { "groceries:EUR": 1_000, "dining:EUR": 450, "groceries:USD": 500, "dining:USD": 700 });
  assert.deepEqual(byKey(mixed.currency_period_totals, ({ bucket_start, currency }) => `${bucket_start}:${currency}`),
    { "2026-07-01:EUR": 1_450, "2026-07-01:USD": 500, "2026-08-01:USD": 700 });
  assert.deepEqual(categoryTotals(mixed), { groceries: 1_500, dining: 1_150 });

  const eurOnly = await read({ p_currencies: ["EUR"] });
  assert.deepEqual([eurOnly.transaction_count, eurOnly.expense_total_cents, eurOnly.income_total_cents,
    eurOnly.has_multiple_currencies], [3, 1_450, 10_000, false]);
  const usdJuly = await summary(owner, july, { p_currencies: ["USD"] });
  assert.deepEqual([usdJuly.transaction_count, usdJuly.expense_total_cents, usdJuly.income_total_cents], [1, 500, 0]);
  assert.equal((await summary(owner, wide, { p_currencies: ["EUR"], p_type: "income" })).income_total_cents, 10_000);
  assert.deepEqual(categoryTotals(await read({ p_categories: ["dining"] })), { dining: 1_150 });

  // Pages cover every row exactly once across currencies; rows stay native.
  const seen = [];
  let cursor = {};
  for (let pages = 0; pages < 6; pages++) {
    const page = await feed(owner, wide, { p_currencies: both, p_page_size: 2, ...cursor });
    seen.push(...page.items);
    if (!page.has_more) break;
    cursor = { p_cursor_id: page.next_cursor.id, p_cursor_date: page.next_cursor.date, p_cursor_created_at: page.next_cursor.created_at };
  }
  assert.deepEqual(seen.map(({ id }) => id).sort(), [e1, e2, e3, e4, i1, i2].sort());
  assert.deepEqual(seen.map(({ date }) => date), [...seen.map(({ date }) => date)].sort().reverse(), "newest first");
  assert.deepEqual(Object.fromEntries(seen.map(({ id, currency, amount_cents }) => [id, [currency, amount_cents]])), {
    [e1]: ["EUR", 1_000], [e2]: ["EUR", 450], [e3]: ["USD", 500], [e4]: ["USD", 700], [i1]: ["EUR", 10_000], [i2]: ["USD", 3_000],
  });
  assert.deepEqual(await feedIds(owner, wide, { p_currencies: both, p_search_query: "7.00" }), [e4]);
  assert.deepEqual(await feedIds(owner, wide, { p_currencies: both, p_type: "income" }), [i1, i2].sort());
  const legacy = await ok(owner, "list-expenses", { userId: owner.id, startDate: wide.start, endDate: wide.end, currency: "USD" });
  assert.deepEqual(legacy.data.map(({ id }) => id).sort(), [e3, e4].sort());
  assert.equal((await ok(owner, "income-summary", {
    userId: owner.id, startDate: wide.start, endDate: wide.end, currency: "USD",
  })).data.totalIncome, 30);

  // A currency edit moves a row between the currency groups; deletion removes it.
  await edit(owner, e3, { currency: "EUR" }, { currency: "USD" });
  const moved = await read();
  assert.deepEqual(moved.currency_type_totals.map(({ currency, expense_total_cents, transaction_count }) =>
    [currency, expense_total_cents, transaction_count]), [["EUR", 1_950, 4], ["USD", 700, 2]]);
  await ok(owner, "delete-expense", { expenseId: e4 });
  const afterDelete = await read();
  assert.deepEqual(afterDelete.currency_type_totals.map(({ currency, expense_total_cents, income_total_cents }) =>
    [currency, expense_total_cents, income_total_cents]), [["EUR", 1_950, 10_000], ["USD", 0, 3_000]]);
  assert.equal(afterDelete.has_multiple_currencies, false, "only EUR spending remains");
  assert.deepEqual(await feedIds(owner, wide, { p_currencies: ["USD"] }), [i2]);
  assert.deepEqual((await feed(other, wide, { p_currencies: both })).items.map(({ amount_cents }) => amount_cents), [123_400],
    "another user's rows never enter these totals");
});

test("contracts: direct database writes obey the wallet scope and currency guards of the Edge Functions", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner);
  const personal = await wallet(owner, "EUR", 10_000, "Synthetic personal");
  const dollars = await wallet(owner, "USD", 10_000);
  const spaceWallet = (await ok(owner, "save-wallet", {
    name: "Synthetic Space wallet", currency: "EUR", openingBalanceCents: 10_000, householdId,
  })).data.id;
  const theirs = await wallet(other, "EUR", 10_000);
  const base = { user_id: owner.id, date: day, amount_cents: 100, currency: "EUR", category: "groceries", type: "expense" };
  const { id } = await saveExpense(owner, { amount: 3, accountId: personal });
  const wallets = async () => [...await balances(owner, "EUR", [personal, spaceWallet]), ...await balances(owner, "USD", [dollars])];
  const before = { wallets: await wallets(), rows: await row(owner, id), count: (await feedIds(owner, { start: day, end: day })).length };

  for (const [name, patch, code] of [
    ["another user's wallet", { account_id: theirs }, "23503"],
    ["a Space wallet on a Personal row", { account_id: spaceWallet }, "23503"],
    ["a Personal wallet on a Space row", { account_id: personal, household_id: householdId }, "23503"],
    ["a wallet of another currency", { account_id: dollars }, "23514"],
  ]) {
    const inserted = await owner.client.from("expenses").insert({ ...base, ...patch }).select("id");
    assert.equal(inserted.error?.code, code, `insert: ${name}: ${inserted.error?.message}`);
  }
  for (const [name, patch, code] of [
    ["another user's wallet", { account_id: theirs }, "23503"],
    ["a Space wallet on a Personal row", { account_id: spaceWallet }, "23503"],
    ["a currency that no longer matches the wallet", { currency: "USD" }, "23514"],
    ["a Space it has a Personal wallet in", { household_id: householdId }, "23503"],
  ]) {
    const updated = await owner.client.from("expenses").update(patch).eq("id", id).select("id");
    assert.equal(updated.error?.code, code, `update: ${name}: ${updated.error?.message}`);
  }
  assert.deepEqual({ wallets: await wallets(), rows: await row(owner, id), count: (await feedIds(owner, { start: day, end: day })).length }, before,
    "no refused write changed a row, a wallet or the feed");
  assert.deepEqual(await sqlJson(`select id from public.expenses where user_id = ${literal(other.id)}`), []);
});

test("regression: save keys belong to the caller; two users sending the same key each keep their own transaction", { timeout: 120_000 }, async () => {
  const first = await actor();
  const second = await actor();
  const idempotencyKey = randomUUID();
  const one = await ok(first, "save-expense", entry({ amount: 4, idempotencyKey }));
  const two = await ok(second, "save-expense", entry({ amount: 6, idempotencyKey }));
  assert.notEqual(one.data.id, two.data.id);
  assert.notEqual(one.duplicate, true);
  assert.notEqual(two.duplicate, true);
  assert.equal((await row(first, one.data.id)).amount_cents, 400);
  assert.equal((await row(second, two.data.id)).amount_cents, 600);
  assert.equal(await row(first, two.data.id), undefined);
  const income = await ok(second, "save-income", entry({ amount: 2, category: "salary", idempotencyKey: randomUUID() }));
  assert.equal((await row(second, income.data.id)).type, "income");
});
