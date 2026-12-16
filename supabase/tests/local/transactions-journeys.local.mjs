import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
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
// "save-wallet", "list-wallets", "households-summary".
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
  const saved = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month,
    p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.length * 10_000,
      pockets: pockets.map(([name, categories]) => ({
        name, budgetAmountCents: 10_000, rolloverGroupId: randomUUID(), categories, currencyTracking: "all",
      })),
    },
  }));
  assert.equal(saved.success, true);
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
    [() => batch([first, second], { category: "dining", account_id: usdWallet }), 409, "CONFLICT"],
    [() => batch([first, second], { category: "dining", account_id: foreignWallet }), 409, "CONFLICT"],
    [() => batch([first, second], { currency: "USD" }), 409, "CONFLICT"],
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
