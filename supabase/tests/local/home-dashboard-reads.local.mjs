import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "./actors.mjs";
import { actor, contactOf, grantPlus, literal, ok, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Home dashboard and transaction-detail reads, called exactly as the apps call
// them: Mobile `dashboard_lazy_providers.dart` / `dashboard_user_context_provider.dart`
// / `notification_dispatcher.dart` / `use_foreground_app_activity.dart`, Desktop
// `home-api.ts` / `insights-api.ts` / `confirmed-occurrence-actuals.ts` /
// `use-foreground-app-activity.ts`. Every row is written through the Edge
// Functions the apps use; the only direct client writes are the ones the
// existing Space suites also use (a Space and a member's own private or
// balances_only row, which no save endpoint creates). SQL seeds only an FX
// quote and reads rows no user may read.
//
// The reads return native rows and per-currency totals. Converting into the
// display currency is done by the apps; the server never converts, so a
// quote must never change what these reads return.

const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const today = () => isoDay(Date.now());
const addDays = (iso, days) => isoDay(Date.parse(`${iso}T00:00:00Z`) + days * DAY);

const entry = (cents, overrides = {}) => ({
  amount: cents / 100, category: "groceries", currency: "EUR", date: today(), accountId: null,
  categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});
const expense = async (who, cents, overrides) => (await ok(who, "save-expense", entry(cents, overrides))).data;
const income = async (who, cents, overrides) =>
  (await ok(who, "save-income", entry(cents, { category: "salary", ...overrides }))).data;

// --- The exact RPC calls of the apps ---------------------------------------

const rpc = async (who, name, args) => unwrap(await who.client.rpc(name, args));

async function rpcRefused(who, name, args, code = "42501") {
  const reply = await who.client.rpc(name, args);
  assert.equal(reply.error?.code, code, `${name}: ${JSON.stringify(reply.error ?? reply.data)}`);
  assert.equal(reply.data, null);
}

// Mobile fetchCalendarTransactions / Desktop home-api (per native currency) and insights (p_currency null).
const calendarArgs = (who, { householdId = null, currency = null, start, end, userId = who.id }) => ({
  p_user_id: userId, p_household_id: householdId, p_currency: currency, p_start_date: start, p_end_date: end,
});
const calendar = (who, query) => rpc(who, "get_dashboard_calendar_transactions_v2", calendarArgs(who, query));

// Mobile fetchRecentTransactions / Desktop home-api (p_limit 8).
const recentArgs = (who, { householdId = null, currency = null, limit = 8, userId = who.id } = {}) => ({
  p_user_id: userId, p_household_id: householdId, p_currency: currency, p_limit: limit,
});
const recent = (who, query) => rpc(who, "get_dashboard_recent_transactions_v2", recentArgs(who, query));

// Mobile dashboardCurrencySummariesProvider / Desktop fetchAvailableCurrencies.
const summaries = async (who, householdId = null) =>
  (await rpc(who, "get_dashboard_currency_summaries_v1", { p_user_id: who.id, p_household_id: householdId }))
    .map(({ currency, transaction_count, income_total_cents, expense_total_cents }) => ({
      currency, count: Number(transaction_count), income: Number(income_total_cents), expense: Number(expense_total_cents),
    }));

// Mobile onboarding checklist.
const activity = (who) => rpc(who, "get_dashboard_user_activity_v1", { p_user_id: who.id });

// Mobile notification dispatcher / Desktop deep link and confirmed-occurrence actuals.
const byId = (who, id) => rpc(who, "get_user_expense_by_id_v2", { p_user_id: who.id, p_expense_id: id });

const ids = (rows) => rows.map(({ id }) => id);
const sorted = (values) => [...values].sort();

// The fields both apps parse from a dashboard row (ExpenseEntry.fromJson,
// parseHomeTransaction), including the merchant identity enrichment.
const ENRICHED_KEYS = ["merchant_id", "merchant_domain", "merchant_structured_name", "merchant_logo_url", "category_icon_key"];
function assertRow(row, expected) {
  assert(row, `row ${expected.id} is returned`);
  const actual = Object.fromEntries(Object.keys(expected).map((key) =>
    [key, key === "amount_cents" || key === "analytics_spending_multiplier" ? Number(row[key]) : row[key]]));
  assert.deepEqual(actual, expected);
  for (const key of ENRICHED_KEYS) assert(Object.hasOwn(row, key), `${key} is present on ${row.id}`);
}

test("home-dashboard: personal calendar, recent rows and currency totals stay native across currencies, income, deletions and financial-cycle boundaries", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  assert.deepEqual(await activity(owner), { has_logged_transactions: false });
  assert.deepEqual(await summaries(owner), []);
  assert.deepEqual(await recent(owner), []);

  const usdWallet = (await ok(owner, "save-wallet", { name: "Synthetic USD", currency: "USD", openingBalanceCents: 50_000 })).data;
  // A financial cycle that starts on the 25th: 2026-10-25 .. 2026-11-24.
  const cycle = { start: "2026-10-25", end: "2026-11-24" };
  const before = await expense(owner, 1000, { date: "2026-10-24" });
  const first = await expense(owner, 2550, { date: "2026-10-25", category: "dining" });
  const salary = await income(owner, 300_000, { date: "2026-11-01" });
  const last = await expense(owner, 4000, { date: "2026-11-24", currency: "USD", accountId: usdWallet.id });
  const removed = await expense(owner, 777, { date: "2026-11-24" });
  const after = await expense(owner, 1500, { date: "2026-11-25" });
  assert.equal((await ok(owner, "delete-expense", { expenseId: removed.id })).deletedCount, 1);

  // Calendar: inclusive cycle bounds, newest first, deleted rows never return.
  assert.deepEqual(ids(await calendar(owner, cycle)), [last.id, salary.id, first.id]);
  assert.deepEqual(ids(await calendar(owner, { ...cycle, currency: "EUR" })), [salary.id, first.id]);
  assert.deepEqual(ids(await calendar(owner, { ...cycle, currency: "usd" })), [last.id], "the currency filter ignores case");
  assert.deepEqual(ids(await calendar(owner, { start: "2026-11-25", end: "2026-12-24" })), [after.id]);
  assert.deepEqual(ids(await calendar(owner, { start: "2026-09-25", end: "2026-10-24" })), [before.id]);

  const rows = Object.fromEntries((await calendar(owner, cycle)).map((row) => [row.id, row]));
  assertRow(rows[first.id], {
    id: first.id, user_id: owner.id, household_id: null, account_id: null, date: "2026-10-25", amount_cents: 2550,
    currency: "EUR", category: "dining", type: "expense", is_recurring: false,
    analytics_spending_multiplier: 1, analytics_counts_toward_income: false,
  });
  assertRow(rows[salary.id], {
    id: salary.id, date: "2026-11-01", amount_cents: 300_000, currency: "EUR", category: "salary", type: "income",
    analytics_spending_multiplier: 0, analytics_counts_toward_income: true,
  });
  assertRow(rows[last.id], {
    id: last.id, account_id: usdWallet.id, date: "2026-11-24", amount_cents: 4000, currency: "USD", type: "expense",
  });

  // Recent: dates are not bounded; newest first; the limit is clamped to 1..20.
  assert.deepEqual(ids(await recent(owner)), [after.id, last.id, salary.id, first.id, before.id]);
  assert.deepEqual(ids(await recent(owner, { currency: "EUR" })), [after.id, salary.id, first.id, before.id]);
  assert.deepEqual(ids(await recent(owner, { currency: "EUR", limit: 2 })), [after.id, salary.id]);
  assert.deepEqual(ids(await recent(owner, { limit: 0 })), [after.id]);

  // Currency totals: one native total per currency, income and spending apart.
  const expectedTotals = [
    { currency: "EUR", count: 4, income: 300_000, expense: 1000 + 2550 + 1500 },
    { currency: "USD", count: 1, income: 0, expense: 4000 },
  ];
  assert.deepEqual(await summaries(owner), expectedTotals);

  // A new FX quote never converts a row or a native total on the server.
  await sql(`insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('EUR', ${literal(today())}, '{"EUR":1,"USD":1.25}', 'local-qa-home-dashboard')
    on conflict (base_currency, rate_date) do update set rates = excluded.rates`);
  assert.deepEqual(await summaries(owner), expectedTotals);
  const usdRow = (await calendar(owner, { ...cycle, currency: "USD" }))[0];
  assert.deepEqual([Number(usdRow.amount_cents), usdRow.currency], [4000, "USD"]);

  // Detail by id: the owner's live row; deleted, unknown and malformed ids name nothing.
  assertRow(await byId(owner, first.id), {
    id: first.id, user_id: owner.id, household_id: null, date: "2026-10-25", amount_cents: 2550, currency: "EUR",
    category: "dining", type: "expense", is_recurring: false,
  });
  for (const id of [removed.id, randomUUID(), "not-a-transaction-id"]) assert.equal(await byId(owner, id), null, id);

  assert.deepEqual(await activity(owner), { has_logged_transactions: true });
  // None of it is visible to anyone else.
  assert.equal(await byId(stranger, first.id), null);
  assert.deepEqual(await calendar(stranger, cycle), []);
  assert.deepEqual(await summaries(stranger), []);
  assert.deepEqual(await activity(stranger), { has_logged_transactions: false });
});

test("home-dashboard: a wallet transfer shows only its fee as one ordinary expense and its principals never count", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const day = today();
  const wallet = async (name, currency, openingBalanceCents) =>
    (await ok(owner, "save-wallet", { name, currency, openingBalanceCents })).data;
  const main = await wallet("Synthetic main", "EUR", 100_000);
  const savings = await wallet("Synthetic savings", "EUR", 0);
  const dollars = await wallet("Synthetic dollars", "USD", 0);
  const lunch = await expense(owner, 500, { date: day, accountId: main.id, category: "dining" });

  const withFee = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: main.id, toAccountId: savings.id, amountCents: 20_000, currency: "EUR",
    toAmountCents: 20_000, toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 150,
    transferContractVersion: 2, date: day, time: "09:00:00", note: "Synthetic move", clientRecordId: randomUUID(),
  })).data;
  const crossCurrency = (await ok(owner, "create-wallet-transfer", {
    fromAccountId: main.id, toAccountId: dollars.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 10_825, toCurrency: "USD", exchangeRate: "1.0825", feeAmountCents: 0,
    transferContractVersion: 2, date: day, time: "10:00:00", clientRecordId: randomUUID(),
  })).data;
  const feeId = withFee.fee_expense_id;
  assert.ok(feeId, "the fee has its own expense");
  assert.equal(crossCurrency.fee_expense_id ?? null, null, "a zero fee creates no expense");

  const range = { start: day, end: day };
  assert.deepEqual(sorted(ids(await calendar(owner, range))), sorted([feeId, lunch.id]));
  assert.deepEqual(await calendar(owner, { ...range, currency: "USD" }), [], "the received principal is not a row");
  assert.deepEqual(sorted(ids(await recent(owner))), sorted([feeId, lunch.id]));
  const fee = (await calendar(owner, range)).find(({ id }) => id === feeId);
  assertRow(fee, {
    id: feeId, account_id: main.id, amount_cents: 150, currency: "EUR", category: "bank fees", type: "expense",
    is_recurring: false, analytics_spending_multiplier: 1, analytics_counts_toward_income: false,
  });
  assert.deepEqual(await summaries(owner), [{ currency: "EUR", count: 2, income: 0, expense: 650 }],
    "only the fee and the ordinary expense are spending");

  assertRow(await byId(owner, feeId), { id: feeId, amount_cents: 150, currency: "EUR", type: "expense" });
  for (const leg of ["out", "in"]) assert.equal(await byId(owner, `transfer:${withFee.id}:${leg}`), null);

  // Deleting the transfer removes its fee from every read.
  await ok(owner, "delete-wallet-transfer", { transferId: withFee.id });
  assert.deepEqual(ids(await calendar(owner, range)), [lunch.id]);
  assert.deepEqual(await summaries(owner), [{ currency: "EUR", count: 1, income: 0, expense: 500 }]);
  assert.equal(await byId(owner, feeId), null);
});

test("home-dashboard: only confirmed recurring occurrences appear and count; templates and unconfirmed occurrences never do", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const rule = (anchor, end) => ({ frequency: "monthly", interval: 1, anchor_date: anchor, ...(end ? { end_date: end } : {}) });
  // Overdue: Jan..Jun 2026 slots are all due and unconfirmed.
  const rent = await expense(owner, 5000, {
    date: "2026-01-15", isRecurring: true, recurrence_rule: rule("2026-01-15", "2026-06-15"),
  });
  // Upcoming: the first slot is ten days ahead.
  const upcomingDay = addDays(today(), 10);
  const pay = await income(owner, 200_000, {
    date: upcomingDay, isRecurring: true, recurrence_rule: rule(upcomingDay),
  });
  assert.equal(rent.is_recurring, true);
  assert.equal(pay.is_recurring, true);

  const wide = { start: "2026-01-01", end: addDays(today(), 400) };
  const nothing = async () => {
    assert.deepEqual(await calendar(owner, wide), []);
    assert.deepEqual(await recent(owner), []);
    assert.deepEqual(await summaries(owner), []);
    assert.deepEqual(await activity(owner), { has_logged_transactions: false }, "a schedule alone is not a logged transaction");
  };
  await nothing();
  // The template itself stays readable by id for its detail page.
  assertRow(await byId(owner, rent.id), { id: rent.id, amount_cents: 5000, is_recurring: true, type: "expense" });

  const clientRecordId = randomUUID();
  await ok(owner, "confirm-recurring-occurrence", {
    recurringId: rent.id, scheduledOccurrenceDate: "2026-02-15", paidDate: "2026-02-16", amount: 52,
    accountId: null, clientRecordId, idempotencyKey: randomUUID(),
  });
  const shown = await calendar(owner, wide);
  assert.deepEqual(ids(shown), [clientRecordId], "only the confirmed occurrence, on its paid date");
  assertRow(shown[0], {
    id: clientRecordId, date: "2026-02-16", amount_cents: 5200, currency: "EUR", type: "expense", is_recurring: false,
    analytics_spending_multiplier: 1,
  });
  assert.deepEqual(await calendar(owner, { start: "2026-02-15", end: "2026-02-15" }), [], "not on its scheduled date");
  assert.deepEqual(ids(await recent(owner)), [clientRecordId]);
  assert.deepEqual(await summaries(owner), [{ currency: "EUR", count: 1, income: 0, expense: 5200 }]);
  assert.deepEqual(await activity(owner), { has_logged_transactions: true });
  assertRow(await byId(owner, clientRecordId), { id: clientRecordId, amount_cents: 5200, is_recurring: false });

  // Undoing the confirmation takes it out of every read again.
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: rent.id, scheduledOccurrenceDate: "2026-02-15" });
  await nothing();
  assert.equal(await byId(owner, clientRecordId), null);
});

test("home-dashboard: Shared Space reads show members every full row, hide other members' private and balances_only rows, and refuse non-members and removed members", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const leaver = await actor();
  const outsider = await actor();
  const quiet = await actor();
  await grantPlus(owner.id); // a second Shared Space is a Plus benefit
  const householdId = await sharedSpace(owner, [member, leaver]);
  const day = "2026-11-10";
  const shared = (who, cents, overrides) => expense(who, cents, { date: day, householdId, ...overrides });

  const ownerFull = await shared(owner, 1200);
  const memberUsd = await shared(member, 800, { currency: "USD", category: "travel" });
  const leaverRow = await shared(leaver, 300);
  const removed = await shared(owner, 450);
  assert.equal((await ok(owner, "delete-expense", { expenseId: removed.id })).deletedCount, 1);
  const personal = await expense(owner, 111, { date: day });
  // A member's own restricted rows (no save endpoint writes these scopes).
  const [privateRow, balancesOnly] = unwrap(await owner.client.from("expenses").insert([
    { user_id: owner.id, household_id: householdId, date: day, amount_cents: 700, currency: "EUR",
      privacy_scope: "private", category: "gifts", type: "expense", raw_text: "Synthetic surprise" },
    { user_id: owner.id, household_id: householdId, date: day, amount_cents: 900, currency: "EUR",
      privacy_scope: "balances_only", category: "health", type: "expense", raw_text: "Synthetic clinic" },
  ]).select("id"));
  assert.deepEqual(await sqlJson(`select privacy_scope::text as scope from public.expenses where id in
    (${[ownerFull.id, memberUsd.id, leaverRow.id].map(literal).join(",")}) group by 1`), [{ scope: "full" }]);

  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", leaver.id));

  const range = { householdId, start: day, end: day };
  // The owner sees all of their own rows and every other member's full row.
  assert.deepEqual(sorted(ids(await calendar(owner, range))),
    sorted([ownerFull.id, privateRow.id, balancesOnly.id, memberUsd.id, leaverRow.id]));
  assert.deepEqual(await summaries(owner, householdId), [
    { currency: "EUR", count: 4, income: 0, expense: 1200 + 700 + 900 + 300 },
    { currency: "USD", count: 1, income: 0, expense: 800 },
  ]);
  const ownView = (await calendar(owner, range)).find(({ id }) => id === privateRow.id);
  assert.deepEqual([ownView.category, ownView.raw_text], ["gifts", "Synthetic surprise"]);
  assert.deepEqual(ids(await calendar(owner, { start: day, end: day })), [personal.id], "Personal never includes Space rows");

  // A member never receives the owner's private or balances_only rows, not even masked.
  const memberCalendar = await calendar(member, range);
  assert.deepEqual(sorted(ids(memberCalendar)), sorted([ownerFull.id, memberUsd.id, leaverRow.id]));
  assertRow(memberCalendar.find(({ id }) => id === ownerFull.id), {
    id: ownerFull.id, user_id: owner.id, household_id: householdId, amount_cents: 1200, currency: "EUR",
    category: "groceries", type: "expense",
  });
  assert.deepEqual(sorted(ids(await recent(member, { householdId }))), sorted([ownerFull.id, memberUsd.id, leaverRow.id]));
  assert.deepEqual(ids(await recent(member, { householdId, currency: "USD" })), [memberUsd.id]);
  assert.deepEqual(await summaries(member, householdId), [
    { currency: "EUR", count: 2, income: 0, expense: 1200 + 300 },
    { currency: "USD", count: 1, income: 0, expense: 800 },
  ]);
  assert.deepEqual(await calendar(member, { start: day, end: day }), [], "the member's Personal scope has no Space rows");
  assertRow(await byId(member, ownerFull.id), { id: ownerFull.id, amount_cents: 1200, household_id: householdId });
  for (const id of [privateRow.id, balancesOnly.id, removed.id]) assert.equal(await byId(member, id), null, id);
  assertRow(await byId(owner, privateRow.id), { id: privateRow.id, amount_cents: 700, category: "gifts" });

  // Non-members are refused, whichever user id they claim.
  for (const [name, args] of [
    ["get_dashboard_calendar_transactions_v2", calendarArgs(outsider, range)],
    ["get_dashboard_recent_transactions_v2", recentArgs(outsider, { householdId })],
    ["get_dashboard_currency_summaries_v1", { p_user_id: outsider.id, p_household_id: householdId }],
    ["get_dashboard_calendar_transactions_v2", calendarArgs(outsider, { ...range, userId: owner.id })],
    ["get_dashboard_recent_transactions_v2", recentArgs(outsider, { householdId, userId: owner.id })],
    ["get_dashboard_currency_summaries_v1", { p_user_id: owner.id, p_household_id: householdId }],
    ["get_user_expense_by_id_v2", { p_user_id: owner.id, p_expense_id: ownerFull.id }],
    ["get_dashboard_user_activity_v1", { p_user_id: owner.id }],
  ]) await rpcRefused(outsider, name, args);
  for (const id of [ownerFull.id, privateRow.id, personal.id]) assert.equal(await byId(outsider, id), null, id);

  // A removed member keeps only their own row.
  await rpcRefused(leaver, "get_dashboard_calendar_transactions_v2", calendarArgs(leaver, range));
  await rpcRefused(leaver, "get_dashboard_recent_transactions_v2", recentArgs(leaver, { householdId }));
  await rpcRefused(leaver, "get_dashboard_currency_summaries_v1", { p_user_id: leaver.id, p_household_id: householdId });
  assert.equal(await byId(leaver, ownerFull.id), null);
  assertRow(await byId(leaver, leaverRow.id), { id: leaverRow.id, user_id: leaver.id, amount_cents: 300 });
  assert.deepEqual(await calendar(leaver, { start: day, end: day }), []);

  // "Has logged transactions" counts a Space's visible rows, never a hidden one.
  const privateSpace = await sharedSpace(owner, [quiet], { name: "Synthetic private Space" });
  unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, household_id: privateSpace, date: day, amount_cents: 100, currency: "EUR",
    privacy_scope: "private", category: "gifts", type: "expense",
  }));
  assert.deepEqual(await activity(quiet), { has_logged_transactions: false }, "another member's private row stays hidden");
  assert.deepEqual(await summaries(quiet, privateSpace), []);
  await shared(owner, 250);
  const joiner = await actor();
  const invite = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "member" });
  assert.equal((await ok(joiner, "households-accept-invite", { token: invite.token })).success, true);
  assert.deepEqual(await activity(joiner), { has_logged_transactions: true }, "a Space's full rows count for a new member");
});

test("home-dashboard: Transactions totals and Home's currency counts in a Shared Space count exactly the rows Home lists, never another member's restricted row, even one that names the reader's contact", { timeout: 180_000 }, async () => {
  // Owner decision 2026-12-22 (20261222161000). Row level security also shows
  // a row whose contact is the reader's; Home and the page leave another
  // member's restricted row out, and so must get_user_transactions_summary_v2.
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const day = "2026-11-12";
  const full = await expense(owner, 1200, { date: day, householdId });
  const memberContact = await contactOf(member.id);
  const restricted = unwrap(await owner.client.from("expenses").insert([
    { user_id: owner.id, contact_id: memberContact, household_id: householdId, date: day, amount_cents: 700,
      currency: "EUR", privacy_scope: "private", category: "gifts", type: "expense" },
    { user_id: owner.id, contact_id: memberContact, household_id: householdId, date: day, amount_cents: 900,
      currency: "EUR", privacy_scope: "balances_only", category: "health", type: "expense" },
  ]).select("id"));
  const totals = async (who) => rpc(who, "get_user_transactions_summary_v2", {
    p_user_id: who.id, p_household_id: householdId, p_start_date: day, p_end_date: day,
  });
  const range = { householdId, start: day, end: day };

  assert.deepEqual(ids(await calendar(member, range)), [full.id]);
  const memberTotals = await totals(member);
  assert.deepEqual([memberTotals.transaction_count, Number(memberTotals.expense_total_cents)], [1, 1200]);
  assert.deepEqual(memberTotals.currency_type_totals.map(({ currency, transaction_count, expense_total_cents }) =>
    [currency, transaction_count, Number(expense_total_cents)]), [["EUR", 1, 1200]]);
  // Home's currency list and counts follow the same rule.
  assert.deepEqual(await summaries(member, householdId), [{ currency: "EUR", count: 1, income: 0, expense: 1200 }]);

  // The owner counts their own restricted rows, as Home lists them.
  assert.deepEqual(sorted(ids(await calendar(owner, range))), sorted([full.id, ...restricted.map(({ id }) => id)]));
  const ownerTotals = await totals(owner);
  assert.deepEqual([ownerTotals.transaction_count, Number(ownerTotals.expense_total_cents)], [3, 1200 + 700 + 900]);
  assert.deepEqual(await summaries(owner, householdId), [{ currency: "EUR", count: 3, income: 0, expense: 1200 + 700 + 900 }]);
});

test("home-dashboard: record_daily_app_activity records one row per user, day and platform and only for the signed-in user", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const anonymous = client();
  const rows = (who) => sqlJson(`select activity_day::text as day, platform from public.daily_app_activity
    where user_id = ${literal(who.id)} order by platform`);
  const record = (who, platform, expectedActor = who.id) =>
    who.client.rpc("record_daily_app_activity", { p_platform: platform, p_expected_actor: expectedActor });

  for (const platform of ["mobile", "mobile", "desktop", "desktop", "mobile"]) {
    assert.equal(unwrap(await record(user, platform)), true, platform);
  }
  const [{ day }] = await sqlJson(`select ((statement_timestamp() at time zone 'UTC')::date)::text as day`);
  assert.deepEqual(await rows(user), [{ day, platform: "desktop" }, { day, platform: "mobile" }]);

  // Only the signed-in user, only supported platforms.
  const impersonation = await record(other, "mobile", user.id);
  assert.equal(impersonation.error?.code, "42501", JSON.stringify(impersonation));
  const unsupported = await record(user, "web");
  assert.equal(unsupported.error?.code, "22023", JSON.stringify(unsupported));
  const anon = await anonymous.rpc("record_daily_app_activity", { p_platform: "mobile", p_expected_actor: user.id });
  assert.ok(anon.error, "the anonymous role cannot record activity");
  assert.deepEqual(await rows(user), [{ day, platform: "desktop" }, { day, platform: "mobile" }]);
  assert.deepEqual(await rows(other), []);

  // No client reads the activity table, and the dashboard activity read is owner-only.
  const direct = await other.client.from("daily_app_activity").select("user_id").eq("user_id", user.id);
  assert(direct.error || direct.data.length === 0, JSON.stringify(direct));
  assert.deepEqual(await activity(user), { has_logged_transactions: false }, "app opens are not logged transactions");
  await rpcRefused(other, "get_dashboard_user_activity_v1", { p_user_id: user.id });
  const anonActivity = await anonymous.rpc("get_dashboard_user_activity_v1", { p_user_id: user.id });
  assert.equal(anonActivity.error?.code, "42501", JSON.stringify(anonActivity));
});
