import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { client } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";
import { account, startPlaidStub, txn } from "./plaid-stub.mjs";

// Cross-domain lifecycle journeys: one user (or one Space) lives through
// several features and two financial months, and after every phase the test
// reads the persisted rows and every dependent surface (wallet ledger and
// overview, Pocket spend per month, the feed, settlement pair balances,
// recurring slots and payments) and compares them with values worked out by
// hand from the inputs and written below as constants. Only Plaid's HTTP API is
// replaced (plaid-stub.mjs); `sql` seeds provider-owned FX quotes and reads
// rows no single user may read.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "save-wallet", "list-wallets", "wallets-overview", "archive-wallet", "save-expense",
// "save-transactions-batch", "update-expense", "delete-expense", "create-wallet-transfer",
// "confirm-recurring-occurrence", "unconfirm-recurring-occurrence", "list-recurring-occurrences",
// "manage-user-categories", "households-create-invite", "households-accept-invite",
// "households-summary", "plaid-create-link-token", "plaid-exchange-public-token",
// "bank-sync-processor", "plaid-webhook", "delete-wallet".

// ---- Controlled dates: the previous month (M-1), this month (M), next month (M+1).
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const now = new Date();
const monthStart = (offset) => isoDay(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
const PREV = monthStart(-1);
const THIS = monthStart(0);
const NEXT = monthStart(1);
const prevDay = (day) => `${PREV.slice(0, 8)}${String(day).padStart(2, "0")}`;
const TODAY = isoDay(Date.now());
const PREV_END = isoDay(Date.parse(THIS) - 86_400_000);

const entry = (overrides = {}) => ({
  currency: "EUR", date: THIS, accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

// ---- Wallets ------------------------------------------------------------
const makeWallet = async (user, body) =>
  (await ok(user, "save-wallet", { currency: "EUR", openingBalanceCents: 0, ...body })).data;
async function balances(user, currency, { includeArchived, householdId } = {}) {
  const { data } = await ok(user, "list-wallets", { currency, includeArchived, householdId });
  return Object.fromEntries(data.map(({ id, current_balance_cents }) => [id, current_balance_cents]));
}
async function overviewMonth(user, currency, month = THIS) {
  const { data } = await ok(user, "wallets-overview", {
    selectedCurrency: currency, currentMonthStart: THIS, monthStarts: [month],
  });
  const snapshot = data.month_snapshots.find(({ month_start }) => month_start === month);
  assert(snapshot, `no ${currency} overview snapshot for ${month}`);
  return {
    netWorth: snapshot.net_worth_cents,
    wallets: Object.fromEntries(snapshot.wallet_balances.map(({ wallet_id, balance_cents }) => [wallet_id, balance_cents])),
  };
}

// ---- Pockets ------------------------------------------------------------
const monthArgs = (user, month) => ({
  p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_household_id: null,
  p_currency: "EUR", p_include_projected_recurring: false,
});
const mobileMonth = async (user, month) => unwrap(await user.client.rpc("get_pockets_month_v4", monthArgs(user, month)));
// Spend per Pocket as Desktop (v3) and Mobile (v4) read it; both must agree.
async function pocketSpend(user, month) {
  const [desktop, mobile] = await Promise.all([
    user.client.rpc("get_pockets_month_v3", monthArgs(user, month)).then(unwrap), mobileMonth(user, month),
  ]);
  const spent = (snapshot) => Object.fromEntries(snapshot.envelopes.map(({ name, spent_cents }) => [name, spent_cents]));
  assert.deepEqual(spent(desktop), spent(mobile), `Desktop and Mobile agree on ${month}`);
  return spent(mobile);
}
// Saves a month plan as an app does: read the month (which continues an
// earlier plan when persistence applies), keep the ids of Pockets that stay,
// delete the ones that are no longer listed.
async function planMonth(user, month, pockets) {
  unwrap(await user.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const current = await mobileMonth(user, month);
  const existing = Object.fromEntries(current.envelopes.map((envelope) => [envelope.name, envelope]));
  const names = new Set(pockets.map(({ name }) => name));
  const saved = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month, p_currency: "EUR",
    p_expected_revision: current.server_revision ?? 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.reduce((total, { budgetAmountCents }) => total + budgetAmountCents, 0),
      pockets: pockets.map((pocket) => ({ ...(existing[pocket.name] ? { id: existing[pocket.name].id } : {}), ...pocket })),
      deletedPocketIds: current.envelopes.filter(({ name }) => !names.has(name)).map(({ id }) => id),
    },
  }));
  assert.equal(saved.success, true, JSON.stringify(saved));
}
const assign = async (user, changes) => {
  const reply = unwrap(await user.client.rpc("set_pocket_transaction_assignments_v1", {
    p_user_id: user.id, p_mutation_id: randomUUID(), p_changes: changes,
  }));
  assert.equal(reply.success, true, JSON.stringify(reply));
  return reply;
};

// ---- Feed and stored rows -----------------------------------------------
async function feed(user, currencies, start, end) {
  const { items } = unwrap(await user.client.rpc("get_user_transactions_page_v6", {
    p_user_id: user.id, p_currencies: currencies, p_start_date: start, p_end_date: end, p_page_size: 200,
  }));
  return items.map(({ id, amount_cents }) => [id, Math.abs(Number(amount_cents))]).sort(([a], [b]) => a.localeCompare(b));
}
const personalRows = (userId) => sqlJson(`select id, type::text as type, amount_cents::int as cents, currency, account_id,
  category, date::text as date, deleted_at is not null as deleted
  from public.expenses where user_id = ${literal(userId)} and household_id is null
    and coalesce(is_recurring, false) = false order by id`);
// The model of every personal row, as the journey created it.
function rowModel() {
  const rows = new Map();
  return {
    rows,
    add(id, row) { assert(!rows.has(id), `row ${id} recorded twice`); rows.set(id, { deleted: false, ...row }); },
    set(id, changes) { assert(rows.has(id), `unknown row ${id}`); Object.assign(rows.get(id), changes); },
    stored: () => [...rows.entries()].map(([id, row]) => ({
      id, type: row.type, cents: row.cents, currency: row.currency, account_id: row.wallet, category: row.category,
      date: row.date, deleted: row.deleted,
    })).sort((a, b) => a.id.localeCompare(b.id)),
    feed: (currency, start, end) => [...rows.entries()]
      .filter(([, row]) => !row.deleted && row.currency === currency && row.date >= start && row.date <= end)
      .map(([id, row]) => [id, row.cents]).sort(([a], [b]) => a.localeCompare(b)),
  };
}
const noDuplicates = async (userId) => {
  assert.deepEqual(await sqlJson(`select idempotency_key, count(*)::int as copies from public.expenses
    where user_id = ${literal(userId)} and idempotency_key is not null group by idempotency_key having count(*) > 1`), [],
  "no idempotency key is stored twice");
  assert.deepEqual(await sqlJson(`select provider_transaction_id, count(*)::int as copies from public.expenses
    where user_id = ${literal(userId)} and provider_transaction_id is not null group by provider_transaction_id having count(*) > 1`), [],
  "no provider transaction is stored twice");
};

// ---- Recurring ----------------------------------------------------------
const confirmation = (recurringId, scheduled, overrides = {}) => ({
  recurringId, scheduledOccurrenceDate: scheduled, paidDate: scheduled, accountId: null,
  clientRecordId: randomUUID(), idempotencyKey: randomUUID(), ...overrides,
});
const recurringActuals = (userId, recurringId) => sqlJson(`select id, scheduled_occurrence_date::text as slot,
  amount_cents::int as cents, account_id, deleted_at is not null as deleted, deleted_reason
  from public.expenses where user_id = ${literal(userId)} and parent_recurring_id = ${literal(recurringId)}
  order by scheduled_occurrence_date, created_at`);
const recurringLedger = async (user, recurringId) => unwrap(await user.client.from("recurring_occurrences")
  .select("scheduled_occurrence_date,status,actual_transaction_id,amount_cents").eq("recurring_id", recurringId)
  .order("scheduled_occurrence_date"))
  .map(({ scheduled_occurrence_date, status, actual_transaction_id, amount_cents }) =>
    [scheduled_occurrence_date, status, actual_transaction_id, amount_cents == null ? null : Number(amount_cents)]);
const dueSlots = async (user, recurringId) => (await ok(user, "list-recurring-occurrences",
  { recurringId, limit: 100, reminderHistoryVersion: 1 })).data.items
  .filter(({ scheduled_occurrence_date }) => scheduled_occurrence_date <= TODAY)
  .map(({ scheduled_occurrence_date, status, amount_cents }) =>
    [scheduled_occurrence_date, status, amount_cents == null ? null : Number(amount_cents)]);

// ---- Shared Spaces ------------------------------------------------------
const calculation = async (viewer, householdId, other) => unwrap(await viewer.client.rpc(
  "households_get_settlement_calculation_v3", { p_household_id: householdId, p_member_user_id: other.id, p_currency: "EUR" }));
async function settle(viewer, householdId, other, mode, cents) {
  const { snapshot_token: token } = await calculation(viewer, householdId, other);
  const reply = unwrap(await viewer.client.rpc("households_settle_amount_and_notify_v2", {
    p_household_id: householdId, p_member_user_id: other.id, p_currency: "EUR", p_mode: mode, p_amount_cents: cents,
    p_expected_snapshot_token: token, p_client_mutation_id: randomUUID(),
  }));
  assert.equal(reply.status, "applied", JSON.stringify(reply));
  assert.equal(reply.applied_amount_cents, cents);
  return reply;
}
// `expected` is from `left`'s side: positive means `left` owes `right`.
async function pairBalance(householdId, left, right, expected, label) {
  assert.equal((await calculation(left, householdId, right)).net_cents, expected, `${label}: left side`);
  assert.equal((await calculation(right, householdId, left)).net_cents, 0 - expected || 0, `${label}: right side`);
}
const splitLines = (expenseId) => sqlJson(`select l.user_id, l.amount_cents::int as cents, g.payer_user_id
  from public.expense_split_lines l join public.expense_split_groups g on g.id = l.split_group_id
  where g.expense_id = ${literal(expenseId)} order by l.user_id`);
const formerBalances = async (viewer) => unwrap(await viewer.client.rpc("households_get_former_space_balances_v1"))
  .map(({ household_id, other_user_id, net_cents }) => [household_id, other_user_id, Number(net_cents)])
  .sort(([, a], [, b]) => a.localeCompare(b));
const removeMember = async (owner, householdId, member) =>
  assert.deepEqual(unwrap(await owner.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", member.id).select("user_id")), [{ user_id: member.id }]);

// ---- Bank (Plaid stub) -------------------------------------------------
const internal = () => ({ headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
async function drainJobs(connectionId) {
  for (let round = 0; round < 60; round += 1) {
    const [{ queued }] = await sqlJson(`select count(*)::int as queued from public.bank_sync_jobs
      where bank_connection_id = ${literal(connectionId)}
        and (status = 'processing' or (status = 'pending' and (next_attempt_at is null or next_attempt_at <= now())))`);
    if (queued === 0) return;
    await ok(null, "bank-sync-processor", {}, internal());
    await delay(200); // The first import can still be running since the exchange has started it.
  }
  assert.fail(`sync jobs for ${connectionId} did not drain`);
}
async function connectBank(user, item) {
  const link = await ok(user, "plaid-create-link-token", { platform: "ios", countryCode: "US" });
  const reply = await ok(user, "plaid-exchange-public-token", {
    publicToken: item.publicToken, linkCompletionNonce: link.linkCompletionNonce, countryCode: "US",
    institutionId: item.institutionId, institutionName: "Synthetic Bank",
    selectedAccounts: item.accounts.map(({ account_id: id }) => ({ id })),
  });
  assert.equal(reply.initialSyncQueued, true);
  await drainJobs(reply.connectionId);
  return reply.connectionId;
}
const bankRows = async (userId) => Object.fromEntries((await sqlJson(`select id, provider_transaction_id as txn,
  amount_cents::int as cents, currency, type::text as type, category, account_id, provider_pending as pending,
  deleted_at is not null as deleted, deleted_reason, date::text as date
  from public.expenses where user_id = ${literal(userId)} and provider = 'plaid'`)).map((row) => [row.txn, row]));

// =========================================================================
test("regression: lifecycle 1 — a Plus user with three currencies' wallets, a bank link, Pockets, a Shared Space, rent, transfers and two devices keeps every surface equal to hand-derived values across two months", { timeout: 900_000 }, async (t) => {
  const user = await actor();
  const partner = await actor();
  const outsider = await actor();
  await grantPlus(user.id);
  const model = rowModel();

  // ---- 1. Wallets ------------------------------------------------------
  const main = (await makeWallet(user, { name: "Synthetic main", openingBalanceCents: 200_000 })).id;
  const cash = (await makeWallet(user, { name: "Synthetic cash", openingBalanceCents: 30_000 })).id;
  const travel = (await makeWallet(user, { name: "Synthetic travel", currency: "USD", openingBalanceCents: 50_000 })).id;

  // ---- 2. Bank link: one EUR checking account, initial import ---------
  const stub = await startPlaidStub();
  t.after(() => stub.close());
  const tag = randomUUID().slice(0, 8);
  const checking = account({ id: `${tag}-chk`, name: "Synthetic checking", currency: "EUR", current: 1234.56, mask: "4321" });
  const item = stub.item({ accounts: [checking], institutionId: `ins_${tag}` });
  const groceries = { currency: "EUR", primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_GROCERIES", merchant: "Synthetic Market" };
  const bankTxn = (id, amount, date, extra = {}) => txn({ id: `${tag}-${id}`, accountId: checking.account_id, amount, date, ...groceries, ...extra });
  item.page({ added: [
    bankTxn("b1", 25, prevDay(3)),
    bankTxn("b2", 40, prevDay(8)),
    bankTxn("b3", -1000, prevDay(12), { primary: "INCOME", detailed: "INCOME_WAGES", name: "Synthetic payroll", merchant: null }),
    bankTxn("b4", 15, THIS),
    bankTxn("b5", 12.34, THIS, { pending: true }),
  ] });
  const connectionId = await connectBank(user, item);
  const [bankAccount] = await sqlJson(`select id, currency, provider_balance_current_cents::int as cents
    from public.bank_accounts where bank_connection_id = ${literal(connectionId)}`);
  assert.deepEqual([bankAccount.currency, bankAccount.cents], ["EUR", 123_456]);
  const bank = (await makeWallet(user, { name: "Synthetic bank", openingBalanceCents: 0, linkedBankAccountId: bankAccount.id })).id;
  let imported = await bankRows(user.id);
  const b = (id) => imported[`${tag}-${id}`];
  // The provider's classification of a grocery charge, whatever its catalog name.
  const bankCategory = b("b1").category;
  assert.notEqual(bankCategory, "dining", "the journey needs grocery bank rows outside the Dining Pocket");
  assert.deepEqual(["b1", "b2", "b3", "b4", "b5"].map((id) =>
    [b(id).cents, b(id).currency, b(id).type, b(id).pending, b(id).account_id, b(id).date, b(id).deleted]), [
    [2500, "EUR", "expense", false, bank, prevDay(3), false],
    [4000, "EUR", "expense", false, bank, prevDay(8), false],
    [100_000, "EUR", "income", false, bank, prevDay(12), false],
    [1500, "EUR", "expense", false, bank, THIS, false],
    [1234, "EUR", "expense", true, bank, THIS, false],
  ], "imported rows, bound to the linked wallet");
  for (const id of ["b1", "b2", "b3", "b4", "b5"]) {
    model.add(b(id).id, { type: b(id).type, cents: b(id).cents, currency: "EUR", wallet: bank, category: b(id).category, date: b(id).date });
  }
  const e0 = (await ok(user, "save-expense", entry({ amount: 30, category: "groceries", date: prevDay(20), accountId: main }))).data.id;
  model.add(e0, { type: "expense", cents: 3000, currency: "EUR", wallet: main, category: "groceries", date: prevDay(20) });

  // ---- 3. Pockets for M-1 and M --------------------------------------
  const [FOOD, DINING, TRAVEL] = [randomUUID(), randomUUID(), randomUUID()];
  const foodCategories = [...new Set(["groceries", bankCategory])];
  const food = { name: "Food", rolloverGroupId: FOOD, budgetAmountCents: 40_000, categories: foodCategories, currencyTracking: "base" };
  const dining = { name: "Dining", rolloverGroupId: DINING, budgetAmountCents: 20_000, categories: ["dining"], currencyTracking: "base" };
  // Every currency, and only what is explicitly placed in it.
  const travelPocket = { name: "Travel", rolloverGroupId: TRAVEL, budgetAmountCents: 30_000, categories: [], currencyTracking: "all" };
  await planMonth(user, PREV, [food, dining]);
  await planMonth(user, THIS, [food, dining, travelPocket]);
  // M-1: b1 25.00 + b2 40.00 + e0 30.00. M: b4 15.00; the pending b5 is not spending yet.
  const PREV_SPEND = { Food: 9500, Dining: 0 };
  assert.deepEqual(await pocketSpend(user, PREV), PREV_SPEND);
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 1500, Dining: 0, Travel: 0 });
  assert.deepEqual(await balances(user, "EUR"), { [main]: 197_000, [cash]: 30_000, [bank]: 123_456 },
    "the bank wallet shows the provider balance");

  // ---- 4. Expenses through several channels (all dated M) ------------
  // Provider-owned USD quote for M's first day: 1 USD = 0.80 EUR.
  await sql(`insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', ${literal(THIS)}, '{"USD":1,"EUR":0.8}', 'local-qa-lifecycle') on conflict do nothing`);
  assert.deepEqual(await sqlJson(`select rates from public.currency_rate_daily where base_currency = 'USD' and rate_date = ${literal(THIS)}`),
    [{ rates: { USD: 1, EUR: 0.8 } }], `this journey's quote for ${THIS} is the stored one`);

  const e1 = (await ok(user, "save-expense", entry({ amount: 45.6, category: "groceries", accountId: main }))).data.id;
  model.add(e1, { type: "expense", cents: 4560, currency: "EUR", wallet: main, category: "groceries", date: THIS });
  const batch = await ok(user, "save-transactions-batch", { transactions: [
    { ...entry({ amount: 12, category: "groceries", accountId: cash }), type: "expense" },
    { ...entry({ amount: 8.5, category: "dining", accountId: cash }), type: "expense" },
  ] });
  assert(batch.results.every(({ success, id }) => success && id), JSON.stringify(batch.results));
  const [e2, e3] = [...batch.results].sort((a, z) => a.index - z.index).map(({ id }) => id);
  model.add(e2, { type: "expense", cents: 1200, currency: "EUR", wallet: cash, category: "groceries", date: THIS });
  model.add(e3, { type: "expense", cents: 850, currency: "EUR", wallet: cash, category: "dining", date: THIS });
  // The shape the iOS app sends for a verified Siri item; its retry is the same transaction.
  const siriKey = `siri-${randomUUID()}-0`;
  const siriItem = entry({ userId: user.id, amount: 9.99, category: "groceries", accountId: main, idempotencyKey: siriKey,
    clientMutationId: siriKey, clientCreatedAt: `${THIS}T08:00:00Z` });
  const e4 = (await ok(user, "save-expense", siriItem)).data.id;
  const siriRetry = await ok(user, "save-expense", siriItem);
  assert.deepEqual([siriRetry.duplicate, siriRetry.data.id], [true, e4]);
  model.add(e4, { type: "expense", cents: 999, currency: "EUR", wallet: main, category: "groceries", date: THIS });
  const e5 = (await ok(user, "save-expense", entry({ amount: 20, currency: "USD", category: "travel", accountId: travel, pocketId: TRAVEL }))).data.id;
  model.add(e5, { type: "expense", cents: 2000, currency: "USD", wallet: travel, category: "travel", date: THIS });

  // main 197,000 − 4,560 − 999; cash 30,000 − 1,200 − 850; travel USD 500.00 − 20.00.
  assert.deepEqual(await balances(user, "EUR"), { [main]: 191_441, [cash]: 27_950, [bank]: 123_456 });
  assert.deepEqual(await balances(user, "USD"), { [travel]: 48_000 });
  // Food 1,500 + 4,560 + 1,200 + 999; Dining 850; Travel USD 20.00 × 0.80.
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 8259, Dining: 850, Travel: 1600 });
  assert.deepEqual(await pocketSpend(user, PREV), PREV_SPEND);

  // ---- 5. Edits ---------------------------------------------------------
  await ok(user, "update-expense", { expenseId: e1, updates: { category: "dining" } });
  model.set(e1, { category: "dining" });
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3699, Dining: 5410, Travel: 1600 }, "the category moves 45.60 to Dining");
  await ok(user, "update-expense", { expenseId: e4, updates: { account_id: cash }, baseline: { account_id: main } });
  model.set(e4, { wallet: cash });
  assert.deepEqual(await balances(user, "EUR"), { [main]: 192_440, [cash]: 26_951, [bank]: 123_456 }, "9.99 moves main → cash");
  await assign(user, [{ expenseId: e2, pocketId: DINING, state: "include" }]);
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 2499, Dining: 6610, Travel: 1600 }, "an explicit Pocket is the only Pocket");
  await assign(user, [{ expenseId: e2, membershipPolicy: "automatic" }]);
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3699, Dining: 5410, Travel: 1600 }, "Track automatically returns it to Food");
  assert.deepEqual(await pocketSpend(user, PREV), PREV_SPEND);

  // ---- 6. Shared Space with the partner -------------------------------
  const householdId = await sharedSpace(user, [partner], { name: "Synthetic lifecycle Space" });
  const equal = { splitType: "equal", memberSplits: [{ userId: user.id }, { userId: partner.id }] };
  const shared = (await ok(user, "save-expense", entry({ amount: 90, category: "groceries", householdId, customSplits: equal }))).data.id;
  const partnerShared = (await ok(partner, "save-expense", entry({ amount: 40, category: "dining", householdId, customSplits: equal }))).data.id;
  // partner owes 45.00 for the user's 90.00; the user owes 20.00 for the partner's 40.00.
  await pairBalance(householdId, partner, user, 2500, "after both shared expenses");
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3699, Dining: 5410, Travel: 1600 }, "Space rows stay out of Personal Pockets");
  await settle(partner, householdId, user, "to_member", 1000);
  await pairBalance(householdId, partner, user, 1500, "after a partial payment");
  const lockedDelete = await refused(user, "delete-expense", { expenseId: shared }, 422);
  assert.equal(lockedDelete.code, "SETTLED_EXPENSE_LOCKED");
  assert.equal((await settle(partner, householdId, user, "to_member", 1500)).cleared_pair_balance, true);
  await pairBalance(householdId, partner, user, 0, "after the full payment");
  assert.deepEqual(await sqlJson(`select id, amount_cents::int as cents, deleted_at is null as active from public.expenses
    where household_id = ${literal(householdId)} order by amount_cents`),
  [{ id: partnerShared, cents: 4000, active: true }, { id: shared, cents: 9000, active: true }]);
  assert.deepEqual(await balances(user, "EUR"), { [main]: 192_440, [cash]: 26_951, [bank]: 123_456 }, "settlements never move wallets");

  // ---- 7. Monthly rent: anchored on M-1's first day, so both slots are due.
  const rent = (await ok(user, "save-expense", entry({
    amount: 800, category: "rent", date: PREV, accountId: main, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: PREV },
  }))).data.id;
  assert.deepEqual(await balances(user, "EUR"), { [main]: 192_440, [cash]: 26_951, [bank]: 123_456 }, "a schedule moves no money");
  const paidPrev = confirmation(rent, PREV, { amount: 800, accountId: main });
  await ok(user, "confirm-recurring-occurrence", paidPrev);
  model.add(paidPrev.clientRecordId, { type: "expense", cents: 80_000, currency: "EUR", wallet: main, category: "rent", date: PREV });
  // The new amount applies after the due cutoff: M's slot is already due and keeps 800.00.
  await ok(user, "update-expense", { expenseId: rent, updates: { amount_cents: 85_000 } });
  assert.equal((await refused(user, "confirm-recurring-occurrence",
    confirmation(rent, THIS, { amount: 850, accountId: main }), 400)).code, "OCCURRENCE_HISTORICAL_TERMS_REQUIRED");
  const paidThis = confirmation(rent, THIS, { amount: 800, accountId: main,
    expectedTerms: { amount_cents: 80_000, currency: "EUR", account_id: main } });
  await ok(user, "confirm-recurring-occurrence", paidThis);
  model.add(paidThis.clientRecordId, { type: "expense", cents: 80_000, currency: "EUR", wallet: main, category: "rent", date: THIS });
  assert.deepEqual((await recurringActuals(user.id, rent)).map(({ id, slot, cents, deleted }) => [id, slot, cents, deleted]),
    [[paidPrev.clientRecordId, PREV, 80_000, false], [paidThis.clientRecordId, THIS, 80_000, false]]);
  const projectedNext = unwrap(await user.client.rpc("pocket_period_rows_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_range_start: NEXT, p_range_end: monthStart(2),
    p_currencies: ["EUR"], p_include_projected: true,
  })).filter(({ recurring_id, is_projected }) => is_projected && recurring_id === rent)
    .map(({ row_date, amount_cents }) => [row_date, Number(amount_cents)]);
  assert.deepEqual(projectedNext, [[NEXT, 85_000]], "the next slot uses the new amount");
  assert.deepEqual(await balances(user, "EUR"), { [main]: 32_440, [cash]: 26_951, [bank]: 123_456 });
  assert.deepEqual(await pocketSpend(user, PREV), PREV_SPEND, "rent is in no Pocket");

  // ---- 8. Transfers ----------------------------------------------------
  const sameCurrency = { fromAccountId: main, toAccountId: cash, amountCents: 10_000, currency: "EUR", date: THIS, clientRecordId: randomUUID() };
  const t1 = (await ok(user, "create-wallet-transfer", sameCurrency)).data.id;
  assert.equal((await ok(user, "create-wallet-transfer", sameCurrency)).data.id, t1, "a resent create replays");
  const crossCurrency = (await ok(user, "create-wallet-transfer", {
    fromAccountId: main, toAccountId: travel, amountCents: 10_000, currency: "EUR", toAmountCents: 10_800, toCurrency: "USD",
    exchangeRate: "1.08", feeAmountCents: 150, transferContractVersion: 2, date: THIS, clientRecordId: randomUUID(),
  })).data;
  const fee = crossCurrency.fee_expense_id;
  model.add(fee, { type: "expense", cents: 150, currency: "EUR", wallet: main, category: "bank fees", date: THIS });
  assert.deepEqual(await sqlJson(`select id, amount_cents::int as sent, to_amount_cents::int as received, fee_amount_cents::int as fee
    from public.account_transfers where created_by_user_id = ${literal(user.id)} order by amount_cents, to_amount_cents`),
  [{ id: t1, sent: 10_000, received: 10_000, fee: 0 }, { id: crossCurrency.id, sent: 10_000, received: 10_800, fee: 150 }]);
  // main 32,440 − 10,000 − 10,000 − 150; cash + 10,000; travel USD + 108.00.
  assert.deepEqual(await balances(user, "EUR"), { [main]: 12_290, [cash]: 36_951, [bank]: 123_456 });
  assert.deepEqual(await balances(user, "USD"), { [travel]: 58_800 });
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3699, Dining: 5410, Travel: 1600 }, "principals and the fee are in no Pocket");

  // ---- 9. A second device edits while the first holds an older baseline.
  const device = client();
  unwrap(await device.auth.signInWithPassword({ email: user.email, password: user.password }));
  const seenByBoth = { amount_cents: 4560, currency: "EUR" };
  const newer = await ok({ client: device }, "update-expense", { expenseId: e1, updates: { amount_cents: 5000 }, baseline: seenByBoth });
  assert.notEqual(newer.applied, false);
  const stale = await ok(user, "update-expense", { expenseId: e1, updates: { amount_cents: 4800 }, baseline: seenByBoth });
  assert.deepEqual([stale.applied, stale.conflicts, stale.data.amount_cents], [false, ["amount_cents"], 5000]);
  model.set(e1, { cents: 5000 });
  assert.deepEqual(await balances(user, "EUR"), { [main]: 11_850, [cash]: 36_951, [bank]: 123_456 });
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3699, Dining: 5850, Travel: 1600 });

  // ---- 10. Incremental bank sync ---------------------------------------
  await ok(user, "update-expense", { expenseId: b("b4").id, updates: { category: "dining" } });
  model.set(b("b4").id, { category: "dining" });
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 2199, Dining: 7350, Travel: 1600 });
  item.accounts[0].balances.current = 1200;
  item.page({
    added: [bankTxn("b5-posted", 12.5, THIS, { pendingId: `${tag}-b5` })],
    modified: [bankTxn("b4", 16, THIS)],
    removed: [`${tag}-b3`],
  });
  const signed = stub.webhook({
    webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: item.itemId,
    initial_update_complete: true, historical_update_complete: true, environment: "sandbox",
  });
  assert.equal((await call(null, "plaid-webhook", signed.body, { headers: signed.headers })).status, 200);
  await drainJobs(connectionId);
  const pendingId = b("b5").id;
  imported = await bankRows(user.id);
  assert.equal(imported[`${tag}-b5`], undefined, "the pending row became the posted row");
  assert.deepEqual([b("b5-posted").id, b("b5-posted").cents, b("b5-posted").pending], [pendingId, 1250, false]);
  assert.deepEqual([b("b4").cents, b("b4").category], [1600, "dining"], "the provider amount, the user's category");
  assert.deepEqual([b("b3").deleted, b("b3").deleted_reason], [true, "provider_removed"]);
  model.set(pendingId, { cents: 1250, category: b("b5-posted").category });
  model.set(b("b4").id, { cents: 1600 });
  model.set(b("b3").id, { deleted: true });
  assert.deepEqual(await balances(user, "EUR"), { [main]: 11_850, [cash]: 36_951, [bank]: 120_000 }, "the provider balance follows");
  // Food 2,199 + 12.50 posted; Dining 7,350 − 15.00 + 16.00.
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3449, Dining: 7450, Travel: 1600 });

  // ---- 11. M-1 history is untouched by every M change ------------------
  assert.deepEqual(await pocketSpend(user, PREV), PREV_SPEND);

  // ---- 12. Archive, next month's plan, member removal ------------------
  await ok(user, "archive-wallet", { accountId: cash });
  assert.deepEqual(await balances(user, "EUR"), { [main]: 11_850, [bank]: 120_000 });
  assert.deepEqual(await balances(user, "EUR", { includeArchived: true }), { [main]: 11_850, [cash]: 36_951, [bank]: 120_000 });
  await planMonth(user, NEXT, [dining, travelPocket]);
  assert.deepEqual(await pocketSpend(user, NEXT), { Dining: 0, Travel: 0 }, "Food is gone from M+1");
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3449, Dining: 7450, Travel: 1600 }, "M keeps Food");
  await removeMember(user, householdId, partner);
  assert.deepEqual(await formerBalances(partner), [], "a fully settled former member keeps no pair");
  await refused(partner, "households-summary", { household_id: householdId, currency: "EUR" }, 403);
  assert.deepEqual(unwrap(await partner.client.from("expenses").select("id").eq("household_id", householdId)), [],
    "the former member reads no Space row, not even their own");

  // ---- 13. Final state -------------------------------------------------
  assert.deepEqual(await personalRows(user.id), model.stored(), "every personal row as the journey left it");
  await noDuplicates(user.id);
  assert.deepEqual(await feed(user, ["EUR"], PREV, PREV_END), model.feed("EUR", PREV, PREV_END), "M-1 EUR feed");
  assert.deepEqual(await feed(user, ["EUR"], THIS, TODAY), model.feed("EUR", THIS, TODAY), "M EUR feed");
  assert.deepEqual(await feed(user, ["USD"], PREV, TODAY), model.feed("USD", PREV, TODAY), "USD feed");
  assert.deepEqual(await overviewMonth(user, "EUR"), { netWorth: 131_850, wallets: { [main]: 11_850, [bank]: 120_000 } });
  assert.deepEqual(await overviewMonth(user, "USD"), { netWorth: 58_800, wallets: { [travel]: 58_800 } });
  assert.deepEqual(await pocketSpend(user, PREV), PREV_SPEND);
  assert.deepEqual(await pocketSpend(user, THIS), { Food: 3449, Dining: 7450, Travel: 1600 });
  assert.deepEqual(await recurringLedger(user, rent), [
    [PREV, "confirmed", paidPrev.clientRecordId, 80_000], [THIS, "confirmed", paidThis.clientRecordId, 80_000],
  ]);
  const explicit = await sqlJson(`select expense_id, pocket_id from public.pocket_transaction_assignments
    where state = 'include' and expense_id in (${[...model.rows.keys()].map(literal).join(", ")})`);
  assert.deepEqual(explicit, [{ expense_id: e5, pocket_id: TRAVEL }], "only the USD expense is explicitly placed");

  // Nothing private of the user reaches the outsider or the former member.
  // Bank links are read only through the apps' security-definer RPCs (Mobile
  // bank_*_provider.dart, Desktop wallets-api.ts); the user sees their own
  // link there, nobody else does.
  const listed = async (viewer, name) => {
    const reply = await viewer.client.rpc(name);
    assert.ifError(reply.error && new Error(`${name} as ${viewer === user ? "the owner" : "another user"}: `
      + `HTTP ${reply.status} ${JSON.stringify(reply.error)}`));
    return reply.data.map(({ id }) => id);
  };
  assert.deepEqual(await listed(user, "list_mobile_bank_connections"), [connectionId]);
  for (const viewer of [outsider, partner]) {
    assert.deepEqual(await listed(viewer, "list_mobile_bank_connections"), []);
    assert.deepEqual(unwrap(await viewer.client.from("expenses").select("id").eq("user_id", user.id)), []);
    assert.deepEqual(unwrap(await viewer.client.from("accounts").select("id").eq("user_id", user.id)), []);
    assert.deepEqual(unwrap(await viewer.client.from("account_transfers").select("id").in("id", [t1, crossCurrency.id])), []);
    // Bank links are not readable through the Data API at all.
    assert.equal((await viewer.client.from("bank_connections").select("id").eq("id", connectionId)).error?.code, "42501");
    assert.equal((await viewer.client.from("bank_accounts").select("id").eq("id", bankAccount.id)).error?.code, "42501");
    assert.deepEqual(unwrap(await viewer.client.from("recurring_occurrences").select("recurring_id").eq("recurring_id", rent)), []);
    assert.deepEqual(unwrap(await viewer.client.from("pocket_transaction_assignments").select("expense_id").eq("expense_id", e5)), []);
    await refused(viewer, "update-expense", { expenseId: e1, updates: { amount_cents: 1 } }, 403);
  }
  assert.equal((await sqlJson(`select amount_cents::int as cents from public.expenses where id = ${literal(e1)}`))[0].cents, 5000);
  // The bank account list the apps read: the owner's account only, for the owner only.
  assert.deepEqual(await listed(user, "list_mobile_bank_accounts"), [bankAccount.id]);
  for (const viewer of [outsider, partner]) assert.deepEqual(await listed(viewer, "list_mobile_bank_accounts"), []);
});

// =========================================================================
test("regression: lifecycle 2 — a free user's manual single-currency months: plan limits refuse cleanly, retries never duplicate, Pockets follow renames and continue into the next month", { timeout: 600_000 }, async (t) => {
  const user = await actor();
  const outsider = await actor();
  const model = rowModel();

  // ---- 1. Free-plan limits refuse before writing anything ------------
  const main = (await makeWallet(user, { name: "Synthetic free main", openingBalanceCents: 100_000 })).id;
  const savings = (await makeWallet(user, { name: "Synthetic free savings", openingBalanceCents: 50_000 })).id;
  for (const currency of ["EUR", "USD"]) {
    assert.equal((await refused(user, "save-wallet", { name: "Synthetic third", currency }, 403)).code, "WALLET_LIMIT_REACHED");
  }
  assert.deepEqual((await sqlJson(`select id from public.accounts where user_id = ${literal(user.id)}`)).map(({ id }) => id).sort(),
    [main, savings].sort(), "refused wallets are not stored");
  assert.equal((await refused(user, "plaid-create-link-token", { platform: "ios", countryCode: "US" }, 403)).errorCode,
    "plaid_subscription_required");
  assert.deepEqual(await sqlJson(`select id from public.bank_connections where user_id = ${literal(user.id)}`), []);

  // ---- 2. Pockets with automatic tracking only, from M-1 --------------
  assert.deepEqual(await ok(user, "manage-user-categories", {
    action: "upsert", name: "Synthetic Hobby", transactionType: "expense", iconKey: "tag",
  }), { success: true });
  const [FOOD, HOBBY] = [randomUUID(), randomUUID()];
  await planMonth(user, PREV, [
    { name: "Food", rolloverGroupId: FOOD, budgetAmountCents: 20_000, categories: ["groceries"], rolloverEnabled: true },
    { name: "Hobby", rolloverGroupId: HOBBY, budgetAmountCents: 10_000, categories: ["synthetic hobby"], rolloverEnabled: false },
  ]);

  // ---- 3. Expenses in M-1 with lost-response retries -----------------
  const first = entry({ amount: 30, category: "groceries", date: prevDay(5), accountId: main });
  const f1 = (await ok(user, "save-expense", first)).data.id;
  const resent = await ok(user, "save-expense", first);
  assert.deepEqual([resent.duplicate, resent.data.id], [true, f1], "a resend after a lost reply is the same expense");
  model.add(f1, { type: "expense", cents: 3000, currency: "EUR", wallet: main, category: "groceries", date: prevDay(5) });
  const f2 = (await ok(user, "save-expense", entry({ amount: 15, category: "Synthetic Hobby", date: prevDay(6), accountId: main }))).data.id;
  model.add(f2, { type: "expense", cents: 1500, currency: "EUR", wallet: main, category: "synthetic hobby", date: prevDay(6) });
  const doomed = entry({ amount: 10, category: "groceries", date: prevDay(7), accountId: savings });
  const f3 = (await ok(user, "save-expense", doomed)).data.id;
  assert.equal((await ok(user, "delete-expense", { expenseId: f3 })).deletedCount, 1);
  assert.equal((await refused(user, "save-expense", doomed, 410)).code, "TRANSACTION_DELETED", "a late retry never resurrects it");
  model.add(f3, { type: "expense", cents: 1000, currency: "EUR", wallet: savings, category: "groceries", date: prevDay(7), deleted: true });
  const move = { fromAccountId: main, toAccountId: savings, amountCents: 5000, currency: "EUR", date: prevDay(8), clientRecordId: randomUUID() };
  const moved = (await ok(user, "create-wallet-transfer", move)).data.id;
  assert.equal((await ok(user, "create-wallet-transfer", move)).data.id, moved);
  assert.deepEqual(await sqlJson(`select id, amount_cents::int as cents from public.account_transfers
    where created_by_user_id = ${literal(user.id)}`), [{ id: moved, cents: 5000 }], "the retried transfer exists once");

  // ---- 4. Recurring: confirm, undo, confirm again ---------------------
  const bill = (await ok(user, "save-expense", entry({
    amount: 20, category: "groceries", date: PREV, accountId: main, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: PREV },
  }))).data.id;
  const firstPayment = confirmation(bill, PREV, { amount: 20, accountId: main });
  await ok(user, "confirm-recurring-occurrence", firstPayment);
  assert.deepEqual(await pocketSpend(user, PREV), { Food: 5000, Hobby: 1500 });
  await ok(user, "unconfirm-recurring-occurrence", { recurringId: bill, scheduledOccurrenceDate: PREV });
  assert.deepEqual(await pocketSpend(user, PREV), { Food: 3000, Hobby: 1500 }, "an undone payment leaves the Pocket");
  assert.deepEqual(await balances(user, "EUR"), { [main]: 100_000 - 3000 - 1500 - 5000, [savings]: 55_000 });
  const secondPayment = confirmation(bill, PREV, { amount: 20, accountId: main });
  await ok(user, "confirm-recurring-occurrence", secondPayment);
  model.add(firstPayment.clientRecordId, { type: "expense", cents: 2000, currency: "EUR", wallet: main, category: "groceries", date: PREV, deleted: true });
  model.add(secondPayment.clientRecordId, { type: "expense", cents: 2000, currency: "EUR", wallet: main, category: "groceries", date: PREV });
  assert.deepEqual((await recurringActuals(user.id, bill)).map(({ id, slot, deleted, deleted_reason }) => [id, slot, deleted, deleted_reason]),
    [[firstPayment.clientRecordId, PREV, true, "recurring_occurrence_unconfirmed"], [secondPayment.clientRecordId, PREV, false, null]],
    "exactly one live payment for the slot");
  assert.deepEqual(await dueSlots(user, bill), [[THIS, "pending", 2000], [PREV, "confirmed", 2000]]);

  // ---- 5. Next month ----------------------------------------------------
  const f4 = (await ok(user, "save-expense", entry({ amount: 12, category: "groceries", accountId: main }))).data.id;
  model.add(f4, { type: "expense", cents: 1200, currency: "EUR", wallet: main, category: "groceries", date: THIS });
  const f5 = (await ok(user, "save-expense", entry({ amount: 8, category: "synthetic hobby", accountId: savings }))).data.id;
  model.add(f5, { type: "expense", cents: 800, currency: "EUR", wallet: savings, category: "synthetic hobby", date: THIS });
  const persistentFrom = unwrap(await user.client.rpc("pocket_feature_from_month_v1", {
    p_feature: "persistent_pockets", p_scope_kind: "personal", p_scope_id: user.id,
  }));
  const continued = await mobileMonth(user, THIS);
  if (persistentFrom <= THIS) {
    assert.equal(continued.budget.is_continuation, true, "M continues M-1's plan on read");
    const byName = Object.fromEntries(continued.envelopes.map((envelope) => [envelope.name, envelope]));
    // Food carries M-1's remaining 200.00 − 50.00; Hobby does not roll over.
    assert.deepEqual([byName.Food.pocket_id, byName.Food.base_budget_amount_cents, byName.Food.automatic_incoming_cents,
      byName.Food.available_budget_cents], [FOOD, 20_000, 15_000, 35_000]);
    assert.deepEqual([byName.Hobby.pocket_id, byName.Hobby.available_budget_cents], [HOBBY, 10_000]);
    assert.deepEqual(await pocketSpend(user, THIS), { Food: 1200, Hobby: 800 });
  } else {
    t.diagnostic(`persistent Pockets start ${persistentFrom}, after ${THIS}: continuation not checked`);
  }

  // A rename relabels rows in every month and the Pocket follows it.
  assert.deepEqual(await ok(user, "manage-user-categories", {
    action: "rename", oldName: "Synthetic Hobby", oldTransactionType: "expense", newName: "Synthetic Crafts", newTransactionType: "expense",
  }), { success: true });
  model.set(f2, { category: "synthetic crafts" });
  model.set(f5, { category: "synthetic crafts" });
  assert.deepEqual(await pocketSpend(user, PREV), { Food: 5000, Hobby: 1500 });
  if (persistentFrom <= THIS) assert.deepEqual(await pocketSpend(user, THIS), { Food: 1200, Hobby: 800 });
  // Choosing the renamed category moves an expense between Pockets.
  await ok(user, "update-expense", { expenseId: f4, updates: { category: "synthetic crafts" } });
  model.set(f4, { category: "synthetic crafts" });
  if (persistentFrom <= THIS) assert.deepEqual(await pocketSpend(user, THIS), { Food: 0, Hobby: 2000 });
  assert.deepEqual(await pocketSpend(user, PREV), { Food: 5000, Hobby: 1500 }, "M-1 is unchanged by M's edits");

  // Final: main 100,000 − 30.00 − 15.00 − 50.00 transfer − 20.00 rent − 12.00; savings 500.00 + 50.00 − 8.00.
  assert.deepEqual(await balances(user, "EUR"), { [main]: 87_300, [savings]: 54_200 });
  assert.deepEqual(await overviewMonth(user, "EUR"), { netWorth: 141_500, wallets: { [main]: 87_300, [savings]: 54_200 } });
  assert.deepEqual(await personalRows(user.id), model.stored());
  await noDuplicates(user.id);
  assert.deepEqual(await feed(user, ["EUR"], PREV, TODAY), model.feed("EUR", PREV, TODAY));
  assert.deepEqual(unwrap(await outsider.client.from("expenses").select("id").eq("user_id", user.id)), []);
  assert.deepEqual(unwrap(await outsider.client.from("account_transfers").select("id").eq("id", moved)), []);
});

// =========================================================================
test("regression: lifecycle 3 — a three-member Space through every split type, role changes, a partial payment, a removal with debt and a locked wallet keeps hand-derived pair balances", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = unwrap(await owner.client.from("households").insert({
    name: "Synthetic lifecycle Space", owner_id: owner.id, currency: "EUR",
  }).select("id").single()).id;
  for (const [who, role] of [[admin, "admin"], [member, "member"]]) {
    const invite = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: role });
    assert.equal((await ok(who, "households-accept-invite", { token: invite.token })).success, true);
  }
  const spaceWallet = (await ok(owner, "save-wallet", {
    name: "Synthetic Space wallet", currency: "EUR", openingBalanceCents: 10_000, householdId,
  })).data.id;
  const shared = async (who, amount, customSplits, extra = {}) =>
    (await ok(who, "save-expense", entry({ amount, category: "groceries", householdId, customSplits, ...extra }))).data.id;

  // One expense per split type. Shares per member [owner, admin, member]:
  const x1 = await shared(owner, 30, { splitType: "equal", memberSplits: [owner, admin, member].map(({ id }) => ({ userId: id })) },
    { accountId: spaceWallet }); //            10.00 / 10.00 / 10.00, paid by the owner
  const x2 = await shared(admin, 20, { splitType: "amount", memberSplits: [
    { userId: owner.id, amount: 5 }, { userId: admin.id, amount: 5 }, { userId: member.id, amount: 10 },
  ] }); //                                     5.00 / 5.00 / 10.00, paid by the admin
  const x3 = await shared(member, 10, { splitType: "percentage", memberSplits: [
    { userId: owner.id, percentage: 50 }, { userId: admin.id, percentage: 25 }, { userId: member.id, percentage: 25 },
  ] }); //                                     5.00 / 2.50 / 2.50, paid by the member
  const x4 = await shared(owner, 12, { splitType: "shares", memberSplits: [
    { userId: owner.id, shares: 1 }, { userId: admin.id, shares: 1 }, { userId: member.id, shares: 2 },
  ] }, { accountId: spaceWallet }); //         3.00 / 3.00 / 6.00, paid by the owner
  const shares = async (id) => Object.fromEntries((await splitLines(id)).map(({ user_id, cents }) => [user_id, cents]));
  assert.deepEqual(await shares(x1), { [owner.id]: 1000, [admin.id]: 1000, [member.id]: 1000 });
  assert.deepEqual(await shares(x2), { [owner.id]: 500, [admin.id]: 500, [member.id]: 1000 });
  assert.deepEqual(await shares(x3), { [owner.id]: 500, [admin.id]: 250, [member.id]: 250 });
  assert.deepEqual(await shares(x4), { [owner.id]: 300, [admin.id]: 300, [member.id]: 600 });
  // member→owner 10.00 + 6.00 − 5.00; member→admin 10.00 − 2.50; admin→owner 10.00 + 3.00 − 5.00.
  await pairBalance(householdId, member, owner, 1100, "member and owner");
  await pairBalance(householdId, member, admin, 750, "member and admin");
  await pairBalance(householdId, admin, owner, 800, "admin and owner");
  assert.equal((await balances(owner, "EUR", { householdId }))[spaceWallet], 10_000 - 3000 - 1200);

  // A plain member cannot change the owner's expense; the admin can.
  assert.equal((await refused(member, "update-expense", { expenseId: x1, updates: { amount_cents: 1 } }, 403)).code, "SPACE_ROLE_REQUIRED");
  assert.equal((await refused(member, "delete-expense", { expenseId: x1 }, 403)).code, "SPACE_ROLE_REQUIRED");
  assert.deepEqual(await shares(x1), { [owner.id]: 1000, [admin.id]: 1000, [member.id]: 1000 }, "a refused edit changes nothing");
  await ok(admin, "update-expense", { expenseId: x1, updates: { amount_cents: 3600 } });
  assert.deepEqual(await shares(x1), { [owner.id]: 1200, [admin.id]: 1200, [member.id]: 1200 }, "the equal split follows the amount");
  await pairBalance(householdId, member, owner, 1300, "member and owner after the admin's edit");
  await pairBalance(householdId, admin, owner, 1000, "admin and owner after the admin's edit");
  assert.equal((await balances(member, "EUR", { householdId }))[spaceWallet], 10_000 - 3600 - 1200, "every member sees the wallet");

  // The member pays the owner 3.00; it is allocated to the owner's expenses on the Space wallet.
  await settle(member, householdId, owner, "to_member", 300);
  await pairBalance(householdId, member, owner, 1000, "after a partial payment");
  await pairBalance(householdId, member, admin, 750, "other pairs unchanged");
  const allocated = await sqlJson(`select expense_id, sum(allocated_amount_cents)::int as cents
    from public.household_settlement_event_allocations_v2 where household_id = ${literal(householdId)} group by expense_id`);
  assert.equal(allocated.reduce((sum, { cents }) => sum + cents, 0), 300);
  assert(allocated.every(({ expense_id }) => [x1, x4].includes(expense_id)), JSON.stringify(allocated));
  for (const { expense_id } of allocated) {
    assert.equal((await refused(owner, "delete-expense", { expenseId: expense_id }, 422)).code, "SETTLED_EXPENSE_LOCKED");
  }
  // A demoted admin loses the right to edit the owner's expense.
  const adminRow = unwrap(await owner.client.from("household_members").select("id")
    .eq("household_id", householdId).eq("user_id", admin.id).single()).id;
  unwrap(await owner.client.from("household_members").update({ role: "member" }).eq("id", adminRow).select("id"));
  assert.equal((await refused(admin, "update-expense", { expenseId: x4, updates: { category: "dining" } }, 403)).code, "SPACE_ROLE_REQUIRED");

  // The Space wallet holds a settled expense, so it cannot be deleted. (A
  // second wallet exists, so the default-wallet rule is not what refuses it.)
  const spare = (await ok(owner, "save-wallet", { name: "Synthetic spare", currency: "EUR", openingBalanceCents: 0, householdId })).data.id;
  const walletDelete = await refused(owner, "delete-wallet", { accountId: spaceWallet, confirmDestructiveDelete: true }, 422);
  assert.equal(walletDelete.code, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual(await balances(owner, "EUR", { householdId }), { [spaceWallet]: 5200, [spare]: 0 }, "the wallet is intact");
  assert.deepEqual(await sqlJson(`select count(*)::int as live from public.expenses where household_id = ${literal(householdId)}
    and deleted_at is null`), [{ live: 4 }]);

  // The member leaves owing 10.00 to the owner and 7.50 to the admin.
  await removeMember(owner, householdId, member);
  assert.deepEqual(await formerBalances(member), [[householdId, owner.id, 1000], [householdId, admin.id, 750]]
    .sort(([, a], [, z]) => a.localeCompare(z)));
  await refused(member, "households-summary", { household_id: householdId, currency: "EUR" }, 403);
  await refused(member, "list-wallets", { householdId, currency: "EUR" }, 403);
  assert.deepEqual(unwrap(await member.client.from("expenses").select("id").eq("household_id", householdId)), []);
  assert.deepEqual(unwrap(await member.client.from("household_settlement_events").select("id").eq("household_id", householdId)), []);
  // Only their own pairs' history may still be settled.
  await settle(member, householdId, owner, "to_member", 1000);
  await settle(admin, householdId, member, "from_member", 750);
  assert.deepEqual(await formerBalances(member), []);
  await pairBalance(householdId, member, owner, 0, "former pair with the owner");
  await pairBalance(householdId, member, admin, 0, "former pair with the admin");

  // Final: only admin→owner 10.00 remains, and every reader agrees.
  await pairBalance(householdId, admin, owner, 1000, "remaining pair");
  for (const viewer of [owner, admin]) {
    const view = await ok(viewer, "households-summary", { household_id: householdId, currency: "EUR", start_date: THIS, end_date: TODAY });
    assert.equal(view.balances[owner.id], 1000);
    assert.equal(view.balances[admin.id], -1000);
    assert.equal(view.balances[member.id] ?? 0, 0);
  }
  assert.deepEqual(await sqlJson(`select coalesce(sum(amount_cents), 0)::int as paid from public.household_settlement_events
    where household_id = ${literal(householdId)}`), [{ paid: 300 + 1000 + 750 }]);
  assert.deepEqual(unwrap(await outsider.client.from("expenses").select("id").eq("household_id", householdId)), []);
  await refused(outsider, "households-summary", { household_id: householdId, currency: "EUR" }, 403);
});
