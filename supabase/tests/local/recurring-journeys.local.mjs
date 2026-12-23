import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { localPsqlArgs } from "./actors.mjs";
import { actor, call, grantPlus, ok, refused, sharedSpace, sql, sqlJson, literal, unwrap } from "./edge-http.mjs";

// Journeys across save, occurrence, lifecycle and read endpoints. Fixed dates
// are either wholly in the past (bounded by end_date, so their due slots never
// change) or derived from the current date, so the suite is robust to when it
// runs. Owners without a preferred timezone are evaluated in UTC.

const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const today = () => isoDay(Date.now());
const addDays = (iso, days) => isoDay(Date.parse(`${iso}T00:00:00Z`) + days * DAY);
const localToday = (offsetHours) => isoDay(Date.now() + offsetHours * 3_600_000);
const daysFrom = (start, end) => {
  const out = [];
  for (let day = start; day <= end; day = addDays(day, 1)) out.push(day);
  return out;
};

const entry = (overrides = {}) => ({
  amount: 50, category: "groceries", currency: "EUR", accountId: null,
  categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

async function series(owner, { anchor, frequency = "monthly", interval = 1, end, endpoint = "save-expense", rule = {}, ...overrides }) {
  const body = entry({
    date: anchor, isRecurring: true,
    recurrence_rule: { frequency, interval, anchor_date: anchor, ...(end ? { end_date: end } : {}), ...rule },
    ...overrides,
  });
  const { data } = endpoint === "save-income"
    ? await ok(owner, "save-income", body)
    : await ok(owner, "save-expense", body);
  assert.equal(data.is_recurring, true);
  return data;
}

const wallet = async (owner, name, openingBalanceCents = 10_000) =>
  (await ok(owner, "save-wallet", { name, currency: "EUR", openingBalanceCents })).data;

const balance = async (owner, walletId) => {
  const { data } = await ok(owner, "list-wallets", { currency: "EUR" });
  return data.find(({ id }) => id === walletId)?.current_balance_cents;
};

const pocketRows = async (owner, start, endExclusive) => unwrap(await owner.client.rpc("pocket_period_rows_v1", {
  p_user_id: owner.id, p_scope: "personal", p_household_id: null,
  p_range_start: start, p_range_end: endExclusive, p_currencies: ["EUR"], p_include_projected: true,
}));

const projected = async (owner, seriesId, start, endExclusive) =>
  (await pocketRows(owner, start, endExclusive))
    .filter(({ recurring_id, is_projected }) => is_projected && recurring_id === seriesId)
    .map(({ row_date, amount_cents, category }) => [row_date, Number(amount_cents), category])
    .sort(([a], [b]) => a.localeCompare(b));

const slots = async (caller, recurringId, extra = {}) => (await ok(caller, "list-recurring-occurrences",
  { recurringId, limit: 100, reminderHistoryVersion: 1, ...extra })).data.items;

const ledger = async (owner, recurringId) => unwrap(await owner.client.from("recurring_occurrences")
  .select("scheduled_occurrence_date,status,actual_transaction_id,amount_cents,paid_date,was_skipped_before_confirmation,updated_at")
  .eq("recurring_id", recurringId).order("scheduled_occurrence_date"));

const actuals = async (owner, recurringId) => unwrap(await owner.client.from("expenses")
  .select("id,type,date,scheduled_occurrence_date,amount_cents,category,account_id,household_id,deleted_at")
  .eq("parent_recurring_id", recurringId).is("deleted_at", null).order("scheduled_occurrence_date"));

const template = async (owner, recurringId) => unwrap(await owner.client.from("expenses")
  .select("amount_cents,category,account_id,recurrence_rule,deleted_at").eq("id", recurringId).single());

const feed = async (owner, start, end) => unwrap(await owner.client.rpc("get_user_transactions_page_v6", {
  p_user_id: owner.id, p_currencies: ["EUR"], p_start_date: start, p_end_date: end,
})).items;

const confirmation = (recurringId, scheduled, overrides = {}) => ({
  recurringId, scheduledOccurrenceDate: scheduled, paidDate: scheduled, amount: 50, accountId: null,
  clientRecordId: randomUUID(), idempotencyKey: randomUUID(), ...overrides,
});

test("contracts: \"save-expense\" and \"save-income\" schedules project exactly their calendar slots and list only due ones", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const window = ["2024-01-01", "2029-01-01"];
  const cases = [
    { anchor: "2026-03-01", frequency: "daily", interval: 3, end: "2026-03-13",
      dates: ["2026-03-01", "2026-03-04", "2026-03-07", "2026-03-10", "2026-03-13"] },
    { anchor: "2026-03-02", frequency: "weekly", end: "2026-03-30",
      dates: ["2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23", "2026-03-30"] },
    { anchor: "2026-03-02", frequency: "biweekly", end: "2026-04-13",
      dates: ["2026-03-02", "2026-03-16", "2026-03-30", "2026-04-13"] },
    // The 31st clamps to each month's last day and returns to the 31st.
    { anchor: "2026-01-31", frequency: "monthly", end: "2026-06-30",
      dates: ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30"] },
    { anchor: "2025-12-31", frequency: "monthly", interval: 2, end: "2026-06-30",
      dates: ["2025-12-31", "2026-02-28", "2026-04-30", "2026-06-30"] },
    // A leap-day anchor falls on Feb 28 in common years and Feb 29 again in 2028.
    { anchor: "2024-02-29", frequency: "yearly", end: "2028-12-31",
      dates: ["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"] },
  ];
  for (const scenario of cases) {
    const saved = await series(owner, { ...scenario, amount: 7.5 });
    assert.equal(saved.recurrence_rule.frequency, scenario.frequency);
    assert.deepEqual(await projected(owner, saved.id, ...window),
      scenario.dates.map((day) => [day, 750, "groceries"]), `${scenario.frequency} from ${scenario.anchor}`);
    // Only slots already due are listed (newest first), each with the template terms.
    const due = scenario.dates.filter((day) => day <= today()).reverse();
    const listed = await slots(owner, saved.id);
    assert.deepEqual(listed.map(({ scheduled_occurrence_date }) => scheduled_occurrence_date), due);
    assert(listed.every(({ status, amount_cents, currency, is_reminder }) =>
      status === "pending" && Number(amount_cents) === 750 && currency === "EUR" && is_reminder === false));
  }

  // A schedule that starts later lists only its next slot, which may be paid early.
  const later = addDays(today(), 40);
  const upcoming = await series(owner, { anchor: later, amount: 9 });
  assert.deepEqual((await slots(owner, upcoming.id)).map(({ scheduled_occurrence_date, status }) =>
    [scheduled_occurrence_date, status]), [[later, "pending"]]);

  // Recurring income lists its slots but never projects into Pocket spending.
  const income = await series(owner, {
    endpoint: "save-income", anchor: "2026-01-20", end: "2026-03-20", amount: 2500, category: "salary",
  });
  assert.equal(income.type, "income");
  assert.deepEqual((await slots(owner, income.id)).map(({ scheduled_occurrence_date, amount_cents }) =>
    [scheduled_occurrence_date, Number(amount_cents)]), [["2026-03-20", 250_000], ["2026-02-20", 250_000], ["2026-01-20", 250_000]]);
  assert.deepEqual(await projected(owner, income.id, ...window), []);
});

test("regression: an edited confirmation (\"save-recurring-occurrence-override\", \"update-recurring-occurrence\", \"confirm-recurring-occurrence\") changes only its own payment", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const home = await wallet(owner, "Synthetic home wallet");
  const card = await wallet(owner, "Synthetic card wallet");
  const rent = await series(owner, { anchor: "2026-01-31", end: "2026-06-30", accountId: home.id });

  const override = {
    recurringId: rent.id, scheduledOccurrenceDate: "2026-02-28", paidDate: "2026-03-02", amount: 47.5,
    accountId: card.id, category: "dining", currency: "EUR", idempotencyKey: randomUUID(),
  };
  const first = (await ok(owner, "save-recurring-occurrence-override", override)).data;
  assert.equal(first.duplicate, false);
  const paid = first.transaction;
  assert.deepEqual(
    { date: paid.date, scheduled: paid.scheduled_occurrence_date, amount: Number(paid.amount_cents), category: paid.category, account: paid.account_id },
    { date: "2026-03-02", scheduled: "2026-02-28", amount: 4750, category: "dining", account: card.id });
  const replay = (await ok(owner, "save-recurring-occurrence-override", override)).data;
  assert.equal(replay.duplicate, true);
  assert.equal(replay.transaction.id, paid.id);
  assert.deepEqual((await actuals(owner, rent.id)).map(({ id }) => id), [paid.id], "a replay records nothing new");
  assert.equal((await refused(owner, "save-recurring-occurrence-override",
    { ...override, scheduledOccurrenceDate: "2026-03-31", currency: "USD", idempotencyKey: randomUUID() }, 400)).code,
  "OCCURRENCE_CURRENCY_MISMATCH");

  // Only the chosen wallet moves; the template and every other slot keep their terms.
  assert.equal(await balance(owner, card.id), 5250);
  assert.equal(await balance(owner, home.id), 10_000);
  assert.deepEqual(await template(owner, rent.id).then(({ amount_cents, category, account_id }) =>
    [Number(amount_cents), category, account_id]), [5000, "groceries", home.id]);
  assert.deepEqual(await projected(owner, rent.id, "2026-02-01", "2026-04-01"), [["2026-03-31", 5000, "groceries"]]);
  const march = await pocketRows(owner, "2026-03-01", "2026-03-03");
  assert.deepEqual(march.filter(({ expense_id }) => expense_id === paid.id)
    .map(({ row_date, amount_cents, category }) => [row_date, Number(amount_cents), category]), [["2026-03-02", 4750, "dining"]]);
  assert.deepEqual((await feed(owner, "2026-03-02", "2026-03-02")).map(({ id, amount_cents, account_id, parent_recurring_id }) =>
    [id, Number(amount_cents), account_id, parent_recurring_id]), [[paid.id, 4750, card.id, rent.id]]);

  // Editing the recorded payment: amount and an explicit "no wallet".
  const edited = (await ok(owner, "update-recurring-occurrence", {
    recurringId: rent.id, scheduledOccurrenceDate: "2026-02-28", amount: 45, accountId: null,
  })).data;
  assert.equal(edited.locked, false);
  assert.deepEqual([Number(edited.transaction.amount_cents), edited.transaction.account_id, edited.transaction.date],
    [4500, null, "2026-03-02"]);
  assert.equal(await balance(owner, card.id), 10_000);
  assert.equal(Number((await template(owner, rent.id)).amount_cents), 5000);
  assert.equal((await refused(owner, "update-recurring-occurrence", {
    recurringId: rent.id, scheduledOccurrenceDate: "2026-03-31", amount: 45,
  }, 400)).code, "OCCURRENCE_NOT_CONFIRMED");
  assert.equal((await refused(owner, "update-recurring-occurrence", {
    recurringId: rent.id, scheduledOccurrenceDate: "2026-02-28", paidDate: addDays(today(), 3),
  }, 400)).code, "OCCURRENCE_PAID_DATE_IN_FUTURE");

  // "Update future amount" moves the template forward, never recorded history.
  // Like every template change (owner decision 2026-12-15), it applies after
  // the due cutoff: this schedule ended in June, so April–June stay at 50.
  await ok(owner, "confirm-recurring-occurrence", confirmation(rent.id, "2026-03-31", {
    amount: 55, accountId: home.id, updateFutureAmount: true,
  }));
  assert.equal(Number((await template(owner, rent.id)).amount_cents), 5500);
  assert.deepEqual((await ledger(owner, rent.id)).map(({ scheduled_occurrence_date, status, amount_cents }) =>
    [scheduled_occurrence_date, status, Number(amount_cents)]), [["2026-02-28", "confirmed", 4500], ["2026-03-31", "confirmed", 5500]]);
  assert.deepEqual((await actuals(owner, rent.id)).map(({ scheduled_occurrence_date, amount_cents, category, account_id }) =>
    [scheduled_occurrence_date, Number(amount_cents), category, account_id]),
  [["2026-02-28", 4500, "dining", null], ["2026-03-31", 5500, "groceries", home.id]]);
  assert.deepEqual(await projected(owner, rent.id, "2026-04-01", "2026-07-01"),
    [["2026-04-30", 5000, "groceries"], ["2026-05-31", 5000, "groceries"], ["2026-06-30", 5000, "groceries"]]);
  assert.equal(await balance(owner, home.id), 4500);
  assert.equal(await balance(owner, card.id), 10_000);
});

test("regression: confirm racing skip, reused idempotency keys, and undo then re-confirm leave one consistent outcome per slot", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const cash = await wallet(owner, "Synthetic race wallet");
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, accountId: cash.id });

  const request = confirmation(gym.id, "2026-01-10", { amount: 20, accountId: cash.id });
  const [confirmed, skipped] = await Promise.all([
    call(owner, "confirm-recurring-occurrence", request),
    call(owner, "skip-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: "2026-01-10" }),
  ]);
  assert.equal(confirmed.status, 200, confirmed.text);
  const skipFirst = skipped.status === 200;
  if (!skipFirst) assert.deepEqual([skipped.status, skipped.body.code], [400, "OCCURRENCE_CONFLICT"]);
  let [january] = await ledger(owner, gym.id);
  assert.deepEqual([january.status, january.actual_transaction_id, january.was_skipped_before_confirmation],
    ["confirmed", request.clientRecordId, skipFirst]);
  assert.deepEqual((await actuals(owner, gym.id)).map(({ id }) => id), [request.clientRecordId]);
  assert.equal(await balance(owner, cash.id), 8000);

  // Undo returns the slot to whatever it was before the payment.
  const undone = (await ok(owner, "unconfirm-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: "2026-01-10" })).data;
  assert.equal(undone.occurrence.status, skipFirst ? "skipped" : "pending");
  assert.equal(undone.restored_projection, !skipFirst);
  assert.deepEqual(await projected(owner, gym.id, "2026-01-01", "2026-02-01"), skipFirst ? [] : [["2026-01-10", 2000, "groceries"]]);
  assert.equal(await balance(owner, cash.id), 10_000);
  assert.deepEqual(await actuals(owner, gym.id), []);

  // One key belongs to one slot: a stale replay for another slot is refused whole.
  const key = randomUUID();
  const february = confirmation(gym.id, "2026-02-10", { amount: 20, accountId: cash.id, idempotencyKey: key });
  await ok(owner, "confirm-recurring-occurrence", february);
  const reused = await refused(owner, "confirm-recurring-occurrence",
    confirmation(gym.id, "2026-03-10", { amount: 20, accountId: cash.id, idempotencyKey: key }), 400);
  assert.equal(reused.code, "OCCURRENCE_DUPLICATE_RECORD");
  // Same slot, same payment, another client record id: the first payment is returned.
  const retried = (await ok(owner, "confirm-recurring-occurrence", { ...february, clientRecordId: randomUUID() })).data;
  assert.deepEqual([retried.duplicate, retried.transaction.id], [true, february.clientRecordId]);
  // Same slot, different payment: refused, the recorded payment stays.
  assert.equal((await refused(owner, "confirm-recurring-occurrence", { ...february, amount: 21 }, 400)).code, "OCCURRENCE_CONFLICT");
  assert.deepEqual((await ledger(owner, gym.id)).filter(({ status }) => status !== "skipped" && status !== "pending")
    .map(({ scheduled_occurrence_date, amount_cents }) => [scheduled_occurrence_date, Number(amount_cents)]), [["2026-02-10", 2000]]);
  assert.deepEqual((await actuals(owner, gym.id)).map(({ id }) => id), [february.clientRecordId]);
  assert.equal(await balance(owner, cash.id), 8000);
  assert.deepEqual(await projected(owner, gym.id, "2026-03-01", "2026-04-01"), [["2026-03-10", 2000, "groceries"]]);

  // Undo, then record the slot again with a different amount.
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: "2026-02-10" });
  const again = confirmation(gym.id, "2026-02-10", { amount: 22, accountId: cash.id });
  await ok(owner, "confirm-recurring-occurrence", again);
  assert.deepEqual((await actuals(owner, gym.id)).map(({ id, amount_cents }) => [id, Number(amount_cents)]), [[again.clientRecordId, 2200]]);
  const [undoneRow] = await sqlJson(`select deleted_reason from public.expenses where id = ${literal(february.clientRecordId)}`);
  assert.equal(undoneRow.deleted_reason, "recurring_occurrence_unconfirmed");
  assert.equal(await balance(owner, cash.id), 7800);
});

test("regression: Shared Space recurring templates are member-visible and members confirm, split, undo and re-confirm them", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const utilities = await series(owner, { anchor: "2026-02-05", end: "2026-04-05", amount: 30, householdId });
  assert.equal(utilities.household_id, householdId);

  const listed = async (caller) => (await ok(caller, "recurring-read",
    { operation: "listSeries", householdId, currencies: ["EUR"], reminderHistoryVersion: 1 })).data.items.map(({ id }) => id);
  assert.deepEqual(await listed(member), [utilities.id]);
  assert.deepEqual((await ok(outsider, "recurring-read", { operation: "listSeries", currencies: ["EUR"] })).data.items, []);
  assert.equal((await refused(outsider, "list-recurring-occurrences", { recurringId: utilities.id }, 403)).code, "OCCURRENCE_UNAUTHORIZED");
  assert.deepEqual((await slots(member, utilities.id)).map(({ scheduled_occurrence_date }) => scheduled_occurrence_date),
    ["2026-04-05", "2026-03-05", "2026-02-05"]);

  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  assert.equal((await refused(outsider, "confirm-recurring-occurrence",
    confirmation(utilities.id, "2026-02-05", { amount: 30 }), 403)).code, "OCCURRENCE_UNAUTHORIZED");
  const shared = confirmation(utilities.id, "2026-02-05", { amount: 30, customSplits: split });
  const recorded = (await ok(member, "confirm-recurring-occurrence", shared)).data;
  assert(recorded.split_group_id, "the confirmed payment is split");
  assert.equal(recorded.transaction.household_id, householdId);
  assert.equal(recorded.occurrence.confirmed_by_user_id, member.id);
  const lines = await sqlJson(`select user_id, amount_cents from public.expense_split_lines
    where split_group_id = ${literal(recorded.split_group_id)} order by amount_cents, user_id`);
  assert.deepEqual(lines.map(({ amount_cents }) => Number(amount_cents)), [1500, 1500]);
  assert.deepEqual(lines.map(({ user_id }) => user_id).sort(), [owner.id, member.id].sort());

  const undone = (await ok(member, "unconfirm-recurring-occurrence", { recurringId: utilities.id, scheduledOccurrenceDate: "2026-02-05" })).data;
  assert.equal(undone.occurrence.status, "pending");
  assert.deepEqual(await sqlJson(`select id from public.expense_split_groups where id = ${literal(recorded.split_group_id)}`), []);

  // The slot can be recorded again after an undo, by either member.
  const again = confirmation(utilities.id, "2026-02-05", { amount: 31 });
  const reconfirmed = await call(owner, "confirm-recurring-occurrence", again);
  assert.equal(reconfirmed.status, 200, `re-confirming an undone Shared Space slot: ${reconfirmed.text}`);
  const live = unwrap(await member.client.from("expenses").select("id,amount_cents")
    .eq("parent_recurring_id", utilities.id).is("deleted_at", null));
  assert.deepEqual(live.map(({ id, amount_cents }) => [id, Number(amount_cents)]), [[again.clientRecordId, 3100]]);
  assert.deepEqual(await sqlJson(`select deleted_reason, amount_cents from public.expenses
    where id = ${literal(recorded.transaction.id)} and deleted_at is not null`),
  [{ deleted_reason: "recurring_occurrence_unconfirmed", amount_cents: 3000 }], "the undone payment stays a tombstone");

  // Once the split is actually settled, the payment can no longer be undone or re-priced.
  const march = (await ok(member, "confirm-recurring-occurrence",
    confirmation(utilities.id, "2026-03-05", { amount: 30, customSplits: split }))).data;
  const scope = { p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR" };
  const owed = unwrap(await owner.client.rpc("households_get_settlement_calculation_v3", scope));
  assert.equal(owed.net_cents, 1500, "the owner owes the paying member half");
  const settled = unwrap(await owner.client.rpc("households_settle_amount_and_notify_v2", {
    ...scope, p_mode: "to_member", p_amount_cents: 1500,
    p_expected_snapshot_token: owed.snapshot_token, p_client_mutation_id: randomUUID(),
  }));
  assert.equal(settled.status, "applied");
  const marchSlot = { recurringId: utilities.id, scheduledOccurrenceDate: "2026-03-05" };
  assert.equal((await refused(member, "unconfirm-recurring-occurrence", marchSlot, 400)).code, "OCCURRENCE_SETTLEMENT_LOCKED");
  assert.equal((await refused(member, "update-recurring-occurrence", { ...marchSlot, amount: 40 }, 400)).code,
    "OCCURRENCE_SETTLEMENT_LOCKED");
  assert.deepEqual((await ledger(owner, utilities.id)).map(({ scheduled_occurrence_date, status, actual_transaction_id, amount_cents }) =>
    [scheduled_occurrence_date, status, actual_transaction_id, Number(amount_cents)]),
  [["2026-02-05", "confirmed", again.clientRecordId, 3100], ["2026-03-05", "confirmed", march.transaction.id, 3000]]);

  // A removed member loses the schedule.
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  assert.equal((await refused(member, "confirm-recurring-occurrence",
    confirmation(utilities.id, "2026-04-05", { amount: 30 }), 403)).code, "OCCURRENCE_UNAUTHORIZED");
  assert.equal((await refused(member, "skip-recurring-occurrence",
    { recurringId: utilities.id, scheduledOccurrenceDate: "2026-04-05" }, 403)).code, "OCCURRENCE_UNAUTHORIZED");
  assert.deepEqual((await ledger(owner, utilities.id)).map(({ scheduled_occurrence_date, status }) => [scheduled_occurrence_date, status]),
    [["2026-02-05", "confirmed"], ["2026-03-05", "confirmed"]]);
});

test("regression: template edits (\"update-expense\") and schedule replacement (\"recurring-lifecycle\") never rewrite recorded payments", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const first = await wallet(owner, "Synthetic first wallet");
  const second = await wallet(owner, "Synthetic second wallet");
  const anchor = "2026-01-15";
  const phone = await series(owner, { anchor, amount: 30, accountId: first.id });
  await ok(owner, "confirm-recurring-occurrence", confirmation(phone.id, "2026-01-15", { amount: 30, accountId: first.id }));
  await ok(owner, "confirm-recurring-occurrence", confirmation(phone.id, "2026-02-15", { amount: 28, paidDate: "2026-02-16", accountId: first.id }));
  const history = await actuals(owner, phone.id);
  const historyLedger = (await ledger(owner, phone.id)).map(({ updated_at: _updated, ...row }) => row);
  assert.equal(await balance(owner, first.id), 4200);

  // Amount, category and wallet edits apply to the template and to slots after
  // the due cutoff only; the past-due March slot keeps the terms it fell due under.
  const edited = await ok(owner, "update-expense", {
    expenseId: phone.id, updates: { amount_cents: 3500, category: "dining", account_id: second.id },
  });
  assert.equal(Number(edited.data.amount_cents), 3500);
  assert.deepEqual(await actuals(owner, phone.id), history);
  assert.deepEqual((await ledger(owner, phone.id)).map(({ updated_at: _updated, ...row }) => row), historyLedger);
  assert.equal(await balance(owner, first.id), 4200);
  assert.equal(await balance(owner, second.id), 10_000);
  const pocketsAfterEdit = await projected(owner, phone.id, "2026-03-01", "2026-04-01");
  assert.deepEqual(pocketsAfterEdit, [["2026-03-15", 3000, "groceries"]]);

  // The cadence of a series with history is locked; replacement is the way to change it.
  const rule = (await template(owner, phone.id)).recurrence_rule;
  const locked = await refused(owner, "update-expense", {
    expenseId: phone.id, updates: { recurrence_rule: { ...rule, frequency: "weekly" } },
  }, 400);
  assert.deepEqual([locked.code, locked.reason], ["VALIDATION_ERROR", "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED"]);

  const budget = (await ok(owner, "recurring-read", { operation: "getReplacementBudget", recurringId: phone.id })).data;
  const start = addDays(today(), 1);
  assert.deepEqual(budget, { first_start_date: start, remaining_count: null, occurrence_limited: false });
  const replace = { operation: "replace", recurringId: phone.id, startDate: today(), frequency: "weekly", interval: 2 };
  assert.equal((await refused(owner, "recurring-lifecycle", { ...replace, replacementId: randomUUID() }, 400)).code,
    "OCCURRENCE_REPLACEMENT_START_CONFLICT");
  assert.equal((await refused(owner, "recurring-lifecycle", { ...replace, startDate: start }, 400)).code, "VALIDATION_ERROR");
  const replacementId = randomUUID();
  const replaced = (await ok(owner, "recurring-lifecycle", { ...replace, startDate: start, replacementId })).data;
  const latestDue = today().slice(8) >= "15" ? `${today().slice(0, 8)}15` : `${addDays(`${today().slice(0, 8)}01`, -1).slice(0, 8)}15`;
  assert.deepEqual([replaced.replaced_series_id, replaced.replacement_series_id, replaced.replaced_end_date, replaced.duplicate],
    [phone.id, replacementId, latestDue, false]);
  const replayed = (await ok(owner, "recurring-lifecycle", { ...replace, startDate: start, replacementId })).data;
  assert.equal(replayed.duplicate, true);
  assert.equal((await refused(owner, "recurring-lifecycle", { ...replace, startDate: start, replacementId: randomUUID() }, 400)).code,
    "OCCURRENCE_REPLACEMENT_NOT_ELIGIBLE");

  const old = await template(owner, phone.id);
  assert.equal(old.recurrence_rule.end_date, latestDue);
  assert(old.recurrence_rule.stopped_at);
  const successor = await template(owner, replacementId);
  assert.deepEqual([Number(successor.amount_cents), successor.category, successor.account_id], [3500, "dining", second.id]);
  assert.deepEqual([successor.recurrence_rule.anchor_date, successor.recurrence_rule.frequency, successor.recurrence_rule.interval,
    successor.recurrence_rule.replaces_series_id, successor.recurrence_rule.end_date], [start, "weekly", 2, phone.id, undefined]);
  assert.deepEqual(await actuals(owner, phone.id), history, "replacement keeps recorded payments");
  assert.deepEqual((await ledger(owner, phone.id)).map(({ updated_at: _updated, ...row }) => row), historyLedger);
  assert.equal(await balance(owner, first.id), 4200);
  assert.deepEqual((await projected(owner, phone.id, addDays(latestDue, 1), addDays(start, 60))), []);
  assert.deepEqual(await projected(owner, replacementId, start, addDays(start, 29)),
    [[start, 3500, "dining"], [addDays(start, 14), 3500, "dining"], [addDays(start, 28), 3500, "dining"]]);

  // A stopped schedule is immutable; it cannot be deleted while it has history.
  const stoppedEdit = await refused(owner, "update-expense", {
    expenseId: phone.id, updates: { recurrence_rule: { ...old.recurrence_rule, frequency: "weekly" } },
  }, 400);
  assert.equal(stoppedEdit.reason, "RECURRING_STOPPED_RULE_CHANGE");
  assert.equal((await refused(owner, "delete-recurring-template", { recurringId: phone.id }, 403)).code, "RECURRING_HAS_HISTORY");
  // The replacement has nothing due or recorded yet, so it can be discarded.
  assert.deepEqual(await ok(owner, "delete-recurring-template", { recurringId: replacementId }),
    { success: true, deleted: true, deletedOccurrenceTransactionCount: 0 });
  assert.deepEqual(await projected(owner, replacementId, start, addDays(start, 29)), []);
  assert.deepEqual(await actuals(owner, phone.id), history);
  const restop = (await ok(owner, "recurring-lifecycle", { operation: "stop", recurringId: phone.id })).data;
  assert.deepEqual(restop.recurrence_rule, old.recurrence_rule);
});

test("contracts: recurring reminders (\"recurring-lifecycle\" complete, edit, undo) record no money and refuse stale revisions", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const reminder = await series(owner, {
    anchor: "2026-03-10", end: "2026-05-10", amount: 0, category: "uncategorized", rule: { is_reminder: true },
  });
  assert.equal(reminder.recurrence_rule.is_reminder, true);
  assert.equal(reminder.recurrence_rule.projection_enabled, false);
  assert.deepEqual(await projected(owner, reminder.id, "2026-01-01", "2026-07-01"), []);
  const listed = await slots(owner, reminder.id);
  assert.deepEqual(listed.map(({ scheduled_occurrence_date, is_reminder, amount_cents }) => [scheduled_occurrence_date, is_reminder, amount_cents]),
    [["2026-05-10", true, null], ["2026-04-10", true, null], ["2026-03-10", true, null]]);

  const slot = { recurringId: reminder.id, scheduledOccurrenceDate: "2026-03-10" };
  assert.equal((await refused(owner, "confirm-recurring-occurrence", confirmation(reminder.id, "2026-03-10", { amount: 5 }), 400)).code,
    "OCCURRENCE_NOT_FINANCIAL");
  const complete = { operation: "completeReminder", ...slot, completionDate: "2026-03-11", notes: "Synthetic note", idempotencyKey: randomUUID() };
  const completed = (await ok(owner, "recurring-lifecycle", complete)).data;
  assert.deepEqual([completed.duplicate, completed.occurrence.status, completed.occurrence.completion_date, completed.occurrence.actual_transaction_id],
    [false, "completed_no_transaction", "2026-03-11", null]);
  assert.equal((await ok(owner, "recurring-lifecycle", complete)).data.duplicate, true);
  assert.equal((await refused(owner, "recurring-lifecycle", { ...complete, notes: "Changed" }, 400)).code, "OCCURRENCE_CONFLICT");
  assert.equal((await refused(owner, "recurring-lifecycle", {
    ...complete, scheduledOccurrenceDate: "2026-04-10", completionDate: addDays(today(), 2), idempotencyKey: randomUUID(),
  }, 400)).code, "OCCURRENCE_PAID_DATE_IN_FUTURE");
  assert.equal((await refused(owner, "skip-recurring-occurrence", slot, 400)).code, "OCCURRENCE_CONFLICT");
  assert.deepEqual(await actuals(owner, reminder.id), [], "a completed reminder records no transaction");
  assert.deepEqual(await feed(owner, "2026-03-01", "2026-03-31"), []);

  // Edits carry the revision they were based on; a stale one is refused.
  const revision = completed.occurrence.updated_at;
  const edit = { operation: "editReminder", ...slot, completionDate: "2026-03-12", notes: "Edited", expectedUpdatedAt: revision };
  const revised = (await ok(owner, "recurring-lifecycle", { ...edit, idempotencyKey: randomUUID() })).data;
  assert.deepEqual([revised.occurrence.completion_date, revised.occurrence.completion_notes], ["2026-03-12", "Edited"]);
  assert.notEqual(revised.occurrence.updated_at, revision);
  assert.equal((await refused(owner, "recurring-lifecycle", { ...edit, notes: "Stale", idempotencyKey: randomUUID() }, 400)).code,
    "OCCURRENCE_CONFLICT");
  const undo = { operation: "undoReminder", ...slot, idempotencyKey: randomUUID() };
  assert.equal((await refused(owner, "recurring-lifecycle", { ...undo, expectedUpdatedAt: revision }, 400)).code, "OCCURRENCE_CONFLICT");
  const reopened = (await ok(owner, "recurring-lifecycle", { ...undo, expectedUpdatedAt: revised.occurrence.updated_at })).data;
  assert.equal(reopened.occurrence.status, "pending");
  assert.equal((await template(owner, reminder.id)).recurrence_rule.excluded_dates?.includes("2026-03-10") ?? false, false);
  assert.deepEqual((await ledger(owner, reminder.id)).map(({ scheduled_occurrence_date, status }) => [scheduled_occurrence_date, status]),
    [["2026-03-10", "pending"]]);

  // Reminder commands apply only to reminders.
  const bill = await series(owner, { anchor: "2026-03-10", end: "2026-05-10", amount: 5 });
  assert.equal((await refused(owner, "recurring-lifecycle", { ...complete, recurringId: bill.id, idempotencyKey: randomUUID() }, 400)).code,
    "OCCURRENCE_NOT_A_REMINDER");
});

test("regression: the owner's timezone decides which slots are due (\"update-preferred-timezone\"), not the financial month start", { timeout: 240_000 }, async () => {
  // Avoid running across a local midnight of either zone (10:00 and 12:00 UTC).
  const minute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  const nearBoundary = [600, 720].find((boundary) => boundary - minute >= 0 && boundary - minute < 2);
  if (nearBoundary !== undefined) await delay((nearBoundary - minute + 1) * 60_000);

  const east = await actor();
  const west = await actor();
  await ok(east, "update-preferred-timezone", { timezone: "UTC+14:00" });
  await ok(west, "update-preferred-timezone", { timezone: "UTC-12:00" });
  await ok(west, "update-financial-month-start-day", { financialMonthStartDay: 25 });
  const westToday = localToday(-12);
  const eastToday = localToday(14);
  const next = addDays(westToday, 1);
  assert(eastToday >= next, "UTC+14 is always at least a calendar day ahead of UTC-12");

  const eastSeries = await series(east, { anchor: westToday, frequency: "daily", amount: 5 });
  const westSeries = await series(west, { anchor: westToday, frequency: "daily", amount: 5 });
  const dates = async (caller, id) => (await slots(caller, id)).map(({ scheduled_occurrence_date }) => scheduled_occurrence_date);
  assert.deepEqual(await dates(east, eastSeries.id), daysFrom(westToday, eastToday).reverse());
  assert.deepEqual(await dates(west, westSeries.id), [westToday]);

  await ok(east, "confirm-recurring-occurrence", confirmation(eastSeries.id, next, { amount: 5 }));
  assert.equal((await refused(west, "confirm-recurring-occurrence",
    confirmation(westSeries.id, next, { amount: 5, paidDate: westToday }), 400)).code, "OCCURRENCE_NOT_DUE");
  assert.equal((await refused(west, "confirm-recurring-occurrence",
    confirmation(westSeries.id, next, { amount: 5 }), 400)).code, "OCCURRENCE_PAID_DATE_IN_FUTURE");

  // Stop keeps exactly the slots due in the owner's own zone.
  assert.equal((await ok(east, "recurring-lifecycle", { operation: "stop", recurringId: eastSeries.id })).data.recurrence_rule.end_date, eastToday);
  assert.equal((await ok(west, "recurring-lifecycle", { operation: "stop", recurringId: westSeries.id })).data.recurrence_rule.end_date, westToday);
  assert.deepEqual(await dates(west, westSeries.id), [westToday]);
});

test("regression: recurring income moves its wallet only when confirmed and stays out of Pocket spending", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const account = await wallet(owner, "Synthetic salary wallet");
  const salary = await series(owner, {
    endpoint: "save-income", anchor: "2026-01-20", end: "2026-03-20", amount: 25, category: "salary", accountId: account.id,
  });
  const bill = await series(owner, { anchor: "2026-01-20", end: "2026-03-20", amount: 10, accountId: account.id });
  assert.equal(await balance(owner, account.id), 10_000, "templates have no wallet effect");
  const range = ["2026-01-01", "2026-04-01"];
  assert.deepEqual(await projected(owner, salary.id, ...range), []);
  assert.equal((await projected(owner, bill.id, ...range)).length, 3, "expense projections in the same range");

  const paid = confirmation(salary.id, "2026-01-20", { amount: 26, accountId: account.id, paidDate: "2026-01-21" });
  const recorded = (await ok(owner, "confirm-recurring-occurrence", paid)).data.transaction;
  assert.deepEqual([recorded.type, Number(recorded.amount_cents), recorded.category], ["income", 2600, salary.category]);
  assert.equal(await balance(owner, account.id), 12_600);
  assert.deepEqual((await feed(owner, "2026-01-21", "2026-01-21")).map(({ id, type, amount_cents }) => [id, type, Number(amount_cents)]),
    [[paid.clientRecordId, "income", 2600]]);
  assert.deepEqual((await pocketRows(owner, ...range)).filter(({ expense_id, recurring_id }) =>
    expense_id === paid.clientRecordId || recurring_id === salary.id), [], "income never counts as Pocket spending");
  assert.equal(Number((await template(owner, salary.id)).amount_cents), 2500, "the template keeps its amount");

  await ok(owner, "skip-recurring-occurrence", { recurringId: salary.id, scheduledOccurrenceDate: "2026-02-20" });
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: salary.id, scheduledOccurrenceDate: "2026-01-20" });
  assert.equal(await balance(owner, account.id), 10_000);
  assert.deepEqual((await slots(owner, salary.id)).map(({ scheduled_occurrence_date, status }) => [scheduled_occurrence_date, status]),
    [["2026-03-20", "pending"], ["2026-02-20", "skipped"], ["2026-01-20", "pending"]]);
});

// The authoritative reading of a stored preferred timezone (migration
// 20261217140000): IANA names use the zone database (DST included); fixed
// offsets are ahead of UTC for "+" (ISO 8601); anything else is UTC.
const offsetMinutes = (zone) => {
  const upper = zone.toUpperCase();
  const body = ["UTC", "GMT"].includes(upper.slice(0, 3)) ? upper.slice(3) : upper;
  if (body[0] !== "+" && body[0] !== "-") return null;
  const digits = body.slice(1);
  const [hours, minutes = "00"] = digits.includes(":") ? digits.split(":")
    : digits.length <= 2 ? [digits] : [digits.slice(0, -2), digits.slice(-2)];
  const total = Number(hours) * 60 + Number(minutes);
  if (!Number.isInteger(total) || Number(minutes) > 59 || total > 840) return 0;
  return body[0] === "-" ? -total : total;
};
const expectedWall = (zone, instantMs) => {
  const offset = offsetMinutes(zone);
  if (offset !== null) return new Date(instantMs + offset * 60_000).toISOString().slice(0, 16);
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(instantMs)).map(({ type, value }) => [type, value]));
  } catch {
    return new Date(instantMs).toISOString().slice(0, 16);
  }
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
};

test("regression: one timezone reading for confirm, list, due cutoff, Stop and reminder delivery (IANA with DST, \"UTC+5:30\", \"UTC-3\", invalid values)", { timeout: 300_000 }, async () => {
  // Stored values exactly as different clients and older releases wrote them.
  const zones = [
    { sent: "Asia/Kolkata", stored: "Asia/Kolkata" },
    { raw: "UTC+5:30" },
    { raw: "UTC+14" },
    { sent: "UTC-3", stored: "UTC-03:00" },
    { sent: "America/New_York", stored: "America/New_York" },
    { raw: "+05:30" },
    { raw: "Mars/Olympus_Mons" },
    { raw: "UTC+15:00" },
  ];
  const owners = [];
  for (const zone of zones) {
    const owner = await actor();
    const saved = await ok(owner, "update-preferred-timezone", { timezone: zone.sent ?? "UTC" });
    if (zone.sent) assert.equal(saved.results.preferredTimezone, zone.stored);
    else await sql(`update public.user_contacts set preferred_timezone = ${literal(zone.raw)} where user_id = ${literal(owner.id)}`);
    owners.push({ owner, zone: zone.stored ?? zone.raw });
  }
  // update-preferred-timezone stores canonical east-positive offsets and refuses out-of-range ones.
  const probe = owners[0].owner;
  assert.equal((await ok(probe, "update-preferred-timezone", { timezone: "UTC+5:30" })).results.preferredTimezone, "UTC+05:30");
  assert.equal((await ok(probe, "update-preferred-timezone", { timezone: "GMT-3" })).results.preferredTimezone, "UTC-03:00");
  for (const invalid of ["UTC+15:00", "UTC+5:75", "Mars/Olympus_Mons"]) {
    assert.equal((await refused(probe, "update-preferred-timezone", { timezone: invalid }, 400)).error, "Invalid timezone", invalid);
  }
  await ok(probe, "update-preferred-timezone", { timezone: "Asia/Kolkata" });

  // Every SQL path reads the same wall clock, at minute precision, as the rule above.
  for (const { owner, zone } of owners) {
    const id = literal(owner.id);
    const [clock] = await sqlJson(`select
      to_char(current_timestamp at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') as instant,
      to_char(public.recurring_user_wall_now_v1(${id}), 'YYYY-MM-DD"T"HH24:MI') as confirm_wall,
      to_char(public.recurring_recipient_wall_now_v1(${id}, current_timestamp), 'YYYY-MM-DD"T"HH24:MI') as cutoff_wall,
      public.recurring_wall_timestamp_to_utc_v1(public.recurring_recipient_wall_now_v1(${id}, current_timestamp), ${id})
        = current_timestamp as delivery_round_trip,
      public.recurring_owner_due_cutoff_v1(${id}, '{"due_time": "18:00:00"}'::jsonb)::text as evening_cutoff`);
    const wall = expectedWall(zone, Date.parse(`${clock.instant}Z`));
    assert.deepEqual([clock.confirm_wall, clock.cutoff_wall, clock.delivery_round_trip], [wall, wall, true], zone);
    const eveningCutoff = wall.slice(11) < "18:00" ? addDays(wall.slice(0, 10), -1) : wall.slice(0, 10);
    // recurring_owner_due_cutoff_v1 reads clock_timestamp(); allow it to cross a minute.
    assert(clock.evening_cutoff === eveningCutoff
      || clock.evening_cutoff === (wall.slice(11) === "17:59" ? wall.slice(0, 10) : eveningCutoff), zone);
  }

  // Fixed instants: DST changes, a leap day, month and year ends, and refused values.
  const cases = [
    ["America/New_York", "2026-03-08T06:59Z", "2026-03-08T01:59"],
    ["America/New_York", "2026-03-08T07:00Z", "2026-03-08T03:00"],
    ["America/New_York", "2026-11-01T05:30Z", "2026-11-01T01:30"],
    ["America/New_York", "2026-11-01T06:30Z", "2026-11-01T01:30"],
    ["America/New_York", "2026-11-01T07:30Z", "2026-11-01T02:30"],
    ["Asia/Kolkata", "2028-02-28T20:00Z", "2028-02-29T01:30"],
    ["UTC+5:30", "2028-02-28T20:00Z", "2028-02-29T01:30"],
    ["UTC+0530", "2026-03-31T18:30Z", "2026-04-01T00:00"],
    ["+05:30", "2026-03-31T18:29Z", "2026-03-31T23:59"],
    ["UTC-3", "2028-03-01T02:00Z", "2028-02-29T23:00"],
    ["GMT-3", "2026-01-01T02:59Z", "2025-12-31T23:59"],
    ["UTC-03:00", "2027-03-01T02:00Z", "2027-02-28T23:00"],
    ["UTC+14", "2026-12-31T10:00Z", "2027-01-01T00:00"],
    ["Etc/GMT+5", "2026-06-01T12:00Z", "2026-06-01T07:00"],
    ["Japan", "2026-06-01T15:00Z", "2026-06-02T00:00"],
    ["Mars/Olympus_Mons", "2026-06-01T12:00Z", "2026-06-01T12:00"],
    ["UTC+15:00", "2026-06-01T12:00Z", "2026-06-01T12:00"],
    ["UTC+5:75", "2026-06-01T12:00Z", "2026-06-01T12:00"],
    ["EST5EDT,M3.2.0/2,M11.1.0/2", "2026-06-01T12:00Z", "2026-06-01T12:00"],
    ["", "2026-06-01T12:00Z", "2026-06-01T12:00"],
  ];
  const values = cases.map(([zone, instant]) => `(${literal(zone)}, ${literal(instant)}::timestamptz)`).join(", ");
  const walls = await sqlJson(`select zone, to_char(public.user_wall_time_v1(zone, instant), 'YYYY-MM-DD"T"HH24:MI') as wall,
      public.user_wall_time_instant_v1(zone, public.user_wall_time_v1(zone, instant)) = instant as round_trip
    from (values ${values}) given(zone, instant)`);
  assert.deepEqual(walls.map(({ zone, wall }) => [zone, wall]), cases.map(([zone, , wall]) => [zone, wall]));
  for (const [index, [zone, instant, wall]] of cases.entries()) {
    assert.equal(wall, expectedWall(zone, Date.parse(instant)), `the rule above for ${zone}`);
    // The repeated 01:30 on the last Sunday of DST maps back to one of its two instants.
    if (!(zone === "America/New_York" && instant.startsWith("2026-11-01T0"))) assert.equal(walls[index].round_trip, true, zone);
  }
  // Reminder delivery converts a local wall time across the DST change.
  const newYork = literal(owners[4].owner.id);
  assert.deepEqual(await sqlJson(`select
      to_char(public.recurring_wall_timestamp_to_utc_v1('2026-03-07 09:00', ${newYork}) at time zone 'UTC', 'HH24:MI') as before_change,
      to_char(public.recurring_wall_timestamp_to_utc_v1('2026-03-09 09:00', ${newYork}) at time zone 'UTC', 'HH24:MI') as after_change`),
  [{ before_change: "14:00", after_change: "13:00" }]);

  // HTTP: confirm, the occurrence list and Stop agree on "today" in each zone.
  const boundaries = owners.map(({ zone }) => {
    const [hours, minutes] = expectedWall(zone, Date.now()).slice(11).split(":").map(Number);
    return 1440 - (hours * 60 + minutes);
  });
  const soonest = Math.min(...boundaries);
  if (soonest <= 3) await delay((soonest + 1) * 60_000);
  for (const { owner, zone } of owners) {
    const local = expectedWall(zone, Date.now()).slice(0, 10);
    const daily = await series(owner, { anchor: local, frequency: "daily", amount: 5 });
    const tomorrow = addDays(local, 1);
    assert.deepEqual((await slots(owner, daily.id)).map(({ scheduled_occurrence_date }) => scheduled_occurrence_date), [local], zone);
    assert.equal((await refused(owner, "confirm-recurring-occurrence",
      confirmation(daily.id, tomorrow, { amount: 5, paidDate: local }), 400)).code, "OCCURRENCE_NOT_DUE", zone);
    await ok(owner, "confirm-recurring-occurrence", confirmation(daily.id, local, { amount: 5 }));
    assert.equal((await ok(owner, "recurring-lifecycle", { operation: "stop", recurringId: daily.id })).data.recurrence_rule.end_date,
      local, zone);
  }
});

const firstOfMonth = (offset) => {
  const now = new Date(`${today()}T00:00:00Z`);
  return isoDay(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
};

// Projected Pocket rows (any currency): [date, amount, currency, category].
const slotTerms = async (caller, seriesId, start, endExclusive, { currencies = null, householdId = null } = {}) =>
  unwrap(await caller.client.rpc("pocket_period_rows_v1", {
    p_user_id: caller.id, p_scope: householdId ? "household" : "personal", p_household_id: householdId,
    p_range_start: start, p_range_end: endExclusive, p_currencies: currencies, p_include_projected: true,
  })).filter(({ recurring_id, is_projected }) => is_projected && recurring_id === seriesId)
    .map(({ row_date, amount_cents, currency, category }) => [row_date, Number(amount_cents), currency, category])
    .sort(([a], [b]) => a.localeCompare(b));

// Due slots as list-recurring-occurrences shows them: [date, status, amount, currency, category, wallet].
const dueSlots = async (caller, seriesId) => (await slots(caller, seriesId))
  .filter(({ scheduled_occurrence_date }) => scheduled_occurrence_date <= today())
  .map(({ scheduled_occurrence_date, status, amount_cents, currency, effective_category, effective_account_id }) =>
    [scheduled_occurrence_date, status, amount_cents == null ? null : Number(amount_cents), currency, effective_category,
      effective_account_id]);

const datedTerms = async (caller, seriesId) => {
  const { recurrence_rule: rule } = (await ok(caller, "recurring-read",
    { operation: "getSeries", recurringId: seriesId, reminderHistoryVersion: 1 })).data;
  return [rule.has_dated_terms === true, (rule.effective_terms ?? []).map(({ through_date, amount_cents, currency, category, account_id }) =>
    [through_date, Number(amount_cents), currency, category, account_id])];
};

test("regression: a template edit (\"update-expense\") changes future slots only; due slots keep their terms through confirm, skip, undo and occurrence edits", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id); // three wallets
  const home = await wallet(owner, "Synthetic old wallet");
  const card = await wallet(owner, "Synthetic new wallet");
  const dollars = (await ok(owner, "save-wallet", { name: "Synthetic dollar wallet", currency: "USD", openingBalanceCents: 10_000 })).data;
  // Four slots already due (the newest on the 1st of this month) and two ahead.
  const [s0, s1, s2, s3, f1, f2] = [-3, -2, -1, 0, 1, 2].map(firstOfMonth);
  const end = addDays(f2, 1);
  const bill = await series(owner, { anchor: s0, amount: 30, accountId: home.id });
  await ok(owner, "confirm-recurring-occurrence", confirmation(bill.id, s0, { amount: 30, accountId: home.id }));
  const old = (day) => [day, 3000, "EUR", "groceries"];
  assert.deepEqual(await datedTerms(owner, bill.id), [false, []]);

  // Amount, category (the Pocket key of a projected slot) and wallet change.
  await ok(owner, "update-expense", { expenseId: bill.id, updates: { amount_cents: 3500, category: "dining", account_id: card.id } });
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end),
    [old(s1), old(s2), old(s3), [f1, 3500, "EUR", "dining"], [f2, 3500, "EUR", "dining"]]);
  assert.deepEqual(await dueSlots(owner, bill.id), [
    [s3, "pending", 3000, "EUR", "groceries", home.id], [s2, "pending", 3000, "EUR", "groceries", home.id],
    [s1, "pending", 3000, "EUR", "groceries", home.id], [s0, "confirmed", 3000, "EUR", "groceries", home.id]]);
  assert.deepEqual(await datedTerms(owner, bill.id), [true, [[s3, 3000, "EUR", "groceries", home.id]]]);
  assert.deepEqual((await actuals(owner, bill.id)).map(({ scheduled_occurrence_date, amount_cents, account_id }) =>
    [scheduled_occurrence_date, Number(amount_cents), account_id]), [[s0, 3000, home.id]]);
  assert.deepEqual([await balance(owner, home.id), await balance(owner, card.id)], [7000, 10_000]);

  // A second edit before another slot falls due keeps the terms those slots fell due under.
  await ok(owner, "update-expense", { expenseId: bill.id, updates: { amount_cents: 4000, currency: "USD", account_id: dollars.id } });
  assert.deepEqual(await datedTerms(owner, bill.id), [true, [[s3, 3000, "EUR", "groceries", home.id]]]);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end),
    [old(s1), old(s2), old(s3), [f1, 4000, "USD", "dining"], [f2, 4000, "USD", "dining"]]);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end, { currencies: ["EUR"] }), [old(s1), old(s2), old(s3)]);
  // A name-only edit records nothing.
  await ok(owner, "update-expense", { expenseId: bill.id, updates: { raw_text: "Synthetic renamed bill" } });
  assert.equal((await datedTerms(owner, bill.id))[1].length, 1);

  // Confirming a past-due slot records the old terms; a client that shows the new
  // template terms for it is refused rather than silently re-pricing history.
  assert.equal((await refused(owner, "confirm-recurring-occurrence",
    confirmation(bill.id, s1, { amount: 40, accountId: dollars.id }), 400)).code, "OCCURRENCE_HISTORICAL_TERMS_REQUIRED");
  assert.equal((await refused(owner, "confirm-recurring-occurrence", confirmation(bill.id, s1, {
    amount: 30, accountId: home.id, expectedTerms: { amount_cents: 4000, currency: "USD", account_id: dollars.id },
  }), 400)).code, "OCCURRENCE_HISTORICAL_TERMS_CHANGED");
  const slotTermsSeen = { amount_cents: 3000, currency: "EUR", account_id: home.id };
  const paid = confirmation(bill.id, s1, { amount: 30, accountId: home.id, expectedTerms: slotTermsSeen });
  const recorded = (await ok(owner, "confirm-recurring-occurrence", paid)).data.transaction;
  assert.deepEqual([Number(recorded.amount_cents), recorded.currency, recorded.category, recorded.account_id],
    [3000, "EUR", "groceries", home.id]);
  assert.equal(await balance(owner, home.id), 4000);
  assert.equal((await refused(owner, "confirm-recurring-occurrence", confirmation(bill.id, s2, {
    amount: 30, accountId: home.id, expectedTerms: slotTermsSeen, updateFutureAmount: true,
  }), 400)).code, "OCCURRENCE_INVALID_INPUT");

  // Skip and undo keep the slot on its own terms.
  await ok(owner, "skip-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: s2 });
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: s1 });
  assert.equal(await balance(owner, home.id), 7000);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, f1), [old(s1), old(s3)]);
  assert.deepEqual((await dueSlots(owner, bill.id)).map(([day, status, amount, currency]) => [day, status, amount, currency]),
    [[s3, "pending", 3000, "EUR"], [s2, "skipped", null, null], [s1, "pending", 3000, "EUR"], [s0, "confirmed", 3000, "EUR"]]);

  // The occurrence-edit workflow is the explicit way to change one due slot.
  const override = { recurringId: bill.id, scheduledOccurrenceDate: s3, paidDate: s3, idempotencyKey: randomUUID() };
  assert.equal((await refused(owner, "save-recurring-occurrence-override",
    { ...override, amount: 40, accountId: dollars.id, currency: "USD", category: "dining" }, 400)).code, "OCCURRENCE_CURRENCY_MISMATCH");
  const changed = (await ok(owner, "save-recurring-occurrence-override",
    { ...override, amount: 33, accountId: card.id, currency: "EUR", category: "health" })).data.transaction;
  assert.deepEqual([Number(changed.amount_cents), changed.currency, changed.category, changed.account_id],
    [3300, "EUR", "health", card.id]);
  assert.equal(await balance(owner, card.id), 6700);
  // Editing the recorded payment changes only that payment.
  const repriced = (await ok(owner, "update-recurring-occurrence",
    { recurringId: bill.id, scheduledOccurrenceDate: s3, amount: 34 })).data.transaction;
  assert.equal(Number(repriced.amount_cents), 3400);
  assert.deepEqual(await datedTerms(owner, bill.id), [true, [[s3, 3000, "EUR", "groceries", home.id]]]);
  assert.equal(Number((await template(owner, bill.id)).amount_cents), 4000);

  // The next slot uses the new terms, and may be paid early in the new currency.
  const early = (await ok(owner, "confirm-recurring-occurrence",
    confirmation(bill.id, f1, { amount: 40, paidDate: today(), accountId: dollars.id }))).data.transaction;
  assert.deepEqual([Number(early.amount_cents), early.currency, early.category, early.account_id], [4000, "USD", "dining", dollars.id]);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end), [old(s1), [f2, 4000, "USD", "dining"]]);

  // Replacing the schedule keeps the old series' due slots on their terms.
  const replacementId = randomUUID();
  await ok(owner, "recurring-lifecycle", { operation: "replace", recurringId: bill.id, replacementId,
    startDate: addDays(f1, 1), frequency: "monthly", interval: 1 });
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end), [old(s1)]);
  assert.deepEqual((await slotTerms(owner, replacementId, f1, addDays(f2, 2))).map(([, amount, currency, category]) => [amount, currency, category]),
    [[4000, "USD", "dining"], [4000, "USD", "dining"]]);
});

test("regression: Shared Space template edits keep due slots on their terms for every member", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [s0, s1, f1] = [-1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const rent = await series(owner, { anchor: s0, amount: 300, householdId, category: "housing" });
  await ok(owner, "update-expense", { expenseId: rent.id, updates: { amount_cents: 32_000, category: "utilities" } });
  const space = { householdId };
  for (const caller of [owner, member]) {
    assert.deepEqual(await slotTerms(caller, rent.id, s0, end, space),
      [[s0, 30_000, "EUR", "housing"], [s1, 30_000, "EUR", "housing"], [f1, 32_000, "EUR", "utilities"]]);
    assert.deepEqual((await dueSlots(caller, rent.id)).map(([day, , amount, , category]) => [day, amount, category]),
      [[s1, 30_000, "housing"], [s0, 30_000, "housing"]]);
  }
  // A member confirms a past-due slot on its own terms, split between both.
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s0, {
    amount: 300, customSplits: split, expectedTerms: { amount_cents: 30_000, currency: "EUR", account_id: null },
  }))).data;
  assert.deepEqual([Number(paid.transaction.amount_cents), paid.transaction.category, paid.transaction.household_id],
    [30_000, "housing", householdId]);
  const lines = await sqlJson(`select amount_cents from public.expense_split_lines
    where split_group_id = ${literal(paid.split_group_id)} order by amount_cents`);
  assert.deepEqual(lines.map(({ amount_cents }) => Number(amount_cents)), [15_000, 15_000]);
  await ok(member, "unconfirm-recurring-occurrence", { recurringId: rent.id, scheduledOccurrenceDate: s0 });
  assert.deepEqual(await slotTerms(member, rent.id, s0, s1, space), [[s0, 30_000, "EUR", "housing"]]);
});

test("regression: renaming or deleting a category (\"manage-user-categories\") relabels due recurring slots like their payments and records no boundary", { timeout: 240_000 }, async () => {
  const owner = await actor();
  await ok(owner, "manage-user-categories", { action: "upsert", name: "Synthetic Gym", transactionType: "expense", iconKey: "tag" });
  const [s0, s1, f1] = [-1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const gym = await series(owner, { anchor: s0, amount: 20, category: "synthetic gym" });
  await ok(owner, "update-expense", { expenseId: gym.id, updates: { amount_cents: 2500 } });
  assert.deepEqual(await datedTerms(owner, gym.id), [true, [[s1, 2000, "EUR", "synthetic gym", null]]]);

  await ok(owner, "manage-user-categories", {
    action: "rename", oldName: "Synthetic Gym", oldTransactionType: "expense", newName: "Synthetic Fitness", newTransactionType: "expense",
  });
  assert.deepEqual(await datedTerms(owner, gym.id), [true, [[s1, 2000, "EUR", "synthetic fitness", null]]]);
  assert.deepEqual(await slotTerms(owner, gym.id, s0, end),
    [[s0, 2000, "EUR", "synthetic fitness"], [s1, 2000, "EUR", "synthetic fitness"], [f1, 2500, "EUR", "synthetic fitness"]]);

  // A template without recorded terms gains none from a relabel.
  const yoga = await series(owner, { anchor: s0, amount: 9, category: "synthetic fitness" });
  await ok(owner, "manage-user-categories", { action: "delete", name: "synthetic fitness", transactionType: "expense", fallbackCategory: "health" });
  assert.deepEqual(await datedTerms(owner, yoga.id), [false, []]);
  for (const id of [gym.id, yoga.id]) {
    assert.deepEqual((await slotTerms(owner, id, s0, end)).map(([, , , category]) => category), ["health", "health", "health"]);
  }
  assert.equal((await datedTerms(owner, gym.id))[1].length, 1);
});

// Split lines carry settlement_ledger_seq from insertion (and may name the
// settlement that preceded them in cycle_boundary_event_id). Neither is
// evidence that the line was settled (20261216140000); only a settled line, a
// settlement allocation or a settled-cycle baseline/cutover line is. Undo,
// repricing, the read flag and the expense delete guard share that definition.
test("regression: a split recurring payment is settlement-locked only once a settlement is allocated to it (undo, repricing, read flag, delete guard)", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [first, second] = [-3, -2].map(firstOfMonth);
  const power = await series(owner, { anchor: first, amount: 30, householdId, category: "utilities" });
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const confirmSplit = async (day) => (await ok(member, "confirm-recurring-occurrence",
    confirmation(power.id, day, { amount: 30, customSplits: split }))).data;
  const evidence = async (paid) => {
    const id = literal(paid.transaction.id);
    const [row] = await sqlJson(`select
        public.recurring_occurrence_has_settlement_activity_v1(${id}, ${literal(paid.split_group_id)}) as occurrence_locked,
        cardinality(public.expenses_with_settlement_activity_v1(array[${id}]::uuid[])) = 1 as delete_locked,
        (select bool_and(line.settlement_ledger_seq is not null) from public.expense_split_lines line
          where line.split_group_id = ${literal(paid.split_group_id)}) as every_line_sequenced`);
    const detail = (await ok(member, "recurring-read",
      { operation: "getOccurrence", occurrenceId: paid.occurrence.id, reminderHistoryVersion: 1 })).data;
    return { ...row, read_locked: detail.settlement_locked };
  };

  // No settlement yet: sequenced lines are not settled; undo, repricing and re-confirm work.
  let paid = await confirmSplit(first);
  assert.deepEqual(await evidence(paid), {
    occurrence_locked: false, delete_locked: false, every_line_sequenced: true, read_locked: false,
  });
  const moved = (await ok(member, "update-recurring-occurrence",
    { recurringId: power.id, scheduledOccurrenceDate: first, paidDate: addDays(first, 1) })).data;
  assert.deepEqual([moved.locked, moved.transaction.date], [false, addDays(first, 1)]);
  await ok(member, "unconfirm-recurring-occurrence", { recurringId: power.id, scheduledOccurrenceDate: first });
  paid = await confirmSplit(first);
  await ok(owner, "update-expense", { expenseId: power.id, updates: { amount_cents: 3200 } });

  // A recorded settlement payment allocated to it locks the payment everywhere.
  const scope = { p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR" };
  const owed = unwrap(await owner.client.rpc("households_get_settlement_calculation_v3", scope));
  assert.equal(owed.net_cents, 1500);
  assert.equal(unwrap(await owner.client.rpc("households_settle_amount_and_notify_v2", {
    ...scope, p_mode: "to_member", p_amount_cents: 1500,
    p_expected_snapshot_token: owed.snapshot_token, p_client_mutation_id: randomUUID(),
  })).status, "applied");
  assert.deepEqual(await evidence(paid), {
    occurrence_locked: true, delete_locked: true, every_line_sequenced: true, read_locked: true,
  });
  // The refusals leave the payment, its ledger row and its split exactly as stored.
  const stored = async () => ({
    payment: await sqlJson(`select date::text, amount_cents, currency, account_id, split_group_id, deleted_at, updated_at
      from public.expenses where id = ${literal(paid.transaction.id)}`),
    occurrence: await sqlJson(`select status, actual_transaction_id, paid_date::text, amount_cents, split_group_id, updated_at
      from public.recurring_occurrences where id = ${literal(paid.occurrence.id)}`),
    lines: await sqlJson(`select id, user_id, amount_cents, is_settled, settled_at, settlement_ledger_seq
      from public.expense_split_lines where split_group_id = ${literal(paid.split_group_id)} order by user_id`),
  });
  const before = await stored();
  assert.deepEqual([before.payment.length, before.occurrence.length, before.lines.length], [1, 1, 2]);
  assert.deepEqual([before.payment[0].date, Number(before.payment[0].amount_cents), before.payment[0].deleted_at,
    before.occurrence[0].status], [first, 3000, null, "confirmed"]);
  const slot = { recurringId: power.id, scheduledOccurrenceDate: first };
  assert.equal((await refused(member, "unconfirm-recurring-occurrence", slot, 400)).code, "OCCURRENCE_SETTLEMENT_LOCKED");
  assert.equal((await refused(member, "update-recurring-occurrence", { ...slot, paidDate: addDays(first, 2) }, 400)).code,
    "OCCURRENCE_SETTLEMENT_LOCKED");
  assert.equal((await refused(owner, "delete-expense", { expenseId: paid.transaction.id }, 422)).code, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual(await stored(), before);

  // A payment split after that settlement is not settled by it.
  const later = await confirmSplit(second);
  assert.deepEqual(await evidence(later), {
    occurrence_locked: false, delete_locked: false, every_line_sequenced: true, read_locked: false,
  });
  await ok(member, "update-recurring-occurrence",
    { recurringId: power.id, scheduledOccurrenceDate: second, paidDate: addDays(second, 1) });
  await ok(member, "unconfirm-recurring-occurrence", { recurringId: power.id, scheduledOccurrenceDate: second });
  assert.deepEqual((await ledger(owner, power.id)).map(({ scheduled_occurrence_date, status }) => [scheduled_occurrence_date, status]),
    [[first, "confirmed"], [second, "pending"]]);
  // Template edits never touch the settled payment.
  await ok(owner, "update-expense", { expenseId: power.id, updates: { amount_cents: 3400 } });
  assert.equal(Number((await actuals(owner, power.id))[0].amount_cents), 3000);
});

// Real contention: a psql fixture holds the template row lock (every confirm,
// skip, undo and edit of a slot takes it first), the requests are started, and
// the fixture commits only after pg_blocking_pids shows every request queued
// behind it. The database then orders them. With `lead`, the first request is
// queued before the others start, so it is the first to get the row.
async function overlapOnTemplate(templateId, requests, { lead = false } = {}) {
  const args = localPsqlArgs();
  const fixtureId = randomUUID();
  const lock = spawn("psql", [...args, "-v", `fixture_id=${fixtureId}`], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  let pending;
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '10s';
      set local idle_in_transaction_session_timeout = '30s';
      set local application_name = 'moneko-recurring-slot-lock';
      select :'fixture_id' from public.expenses where id = ${literal(templateId)} for update;
    `);
    assert.equal((await lines.next()).value, fixtureId);
    const queued = `
      with recursive blocked(pid) as (
        select pid from pg_stat_activity where application_name = 'moneko-recurring-slot-lock'
        union
        select activity.pid from pg_stat_activity activity join blocked on blocked.pid = any(pg_blocking_pids(activity.pid))
      ) select count(*) - 1 from blocked;`;
    const deadline = Date.now() + 20_000;
    const started = [];
    for (const count of lead ? [1, requests.length] : [requests.length]) {
      started.push(...requests.slice(started.length, count).map((request) => request()));
      pending = Promise.allSettled(started);
      let waiting = 0;
      while (waiting < count && Date.now() < deadline) {
        const { stdout } = await promisify(execFile)("psql", [...args, "-c", queued], { timeout: 5000 });
        waiting = Number(stdout.trim());
        if (waiting < count) await delay(50);
      }
      assert.equal(waiting, count, "every request must queue behind the template lock");
    }
    lock.stdin.end("commit;\n");
    assert.equal((await closed)[0], 0);
    return (await pending).map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
    await pending;
  }
}

// One slot is always in exactly one of three states, and its money agrees.
async function assertSlotConsistent(owner, seriesId, day, walletId, openingCents, label) {
  const [row] = (await ledger(owner, seriesId)).filter(({ scheduled_occurrence_date }) => scheduled_occurrence_date === day);
  const all = await sqlJson(`select id, amount_cents::int as cents, deleted_at is not null as deleted, deleted_reason
    from public.expenses where parent_recurring_id = ${literal(seriesId)} and scheduled_occurrence_date = ${literal(day)}`);
  const live = all.filter(({ deleted }) => !deleted);
  const pocket = await projected(owner, seriesId, day, addDays(day, 1));
  if (row.status === "confirmed") {
    assert.deepEqual(live.map(({ id, cents }) => [id, cents]), [[row.actual_transaction_id, Number(row.amount_cents)]], label);
    assert.equal(await balance(owner, walletId), openingCents - Number(row.amount_cents), `${label}: one debit`);
    assert.deepEqual(pocket, [], `${label}: a recorded slot is not also projected`);
  } else {
    assert.deepEqual(live, [], `${label}: ${row.status} slot has no live payment`);
    assert.equal(await balance(owner, walletId), openingCents, `${label}: no debit`);
    assert.equal(pocket.length, row.status === "pending" ? 1 : 0, `${label}: projection follows the status`);
  }
  assert(all.every(({ deleted, deleted_reason }) => !deleted || deleted_reason === "recurring_occurrence_unconfirmed"), label);
  return { row, all };
}

// The request that gets the row first decides each overlap, so every order that
// ends differently is forced instead of left to chance.
const competingRequests = ({ skipLeads, undoLeads }) => async () => {
  const owner = await actor();
  const cash = await wallet(owner, "Synthetic contention wallet");
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, accountId: cash.id });
  const day = "2026-01-10";
  const slot = { recurringId: gym.id, scheduledOccurrenceDate: day };

  // Two different payments and a skip are queued together: one payment wins.
  const first = confirmation(gym.id, day, { amount: 20, accountId: cash.id });
  const second = confirmation(gym.id, day, { amount: 21, accountId: cash.id });
  const pay = [
    () => call(owner, "confirm-recurring-occurrence", first),
    () => call(owner, "confirm-recurring-occurrence", second),
  ];
  const skip = () => call(owner, "skip-recurring-occurrence", slot);
  const replies = await overlapOnTemplate(gym.id, skipLeads ? [skip, ...pay] : [...pay, skip], { lead: true });
  const [replyFirst, replySecond, replySkip] = skipLeads ? [replies[1], replies[2], replies[0]] : replies;
  const winners = [[first, replyFirst], [second, replySecond]].filter(([, reply]) => reply.status === 200);
  assert.equal(winners.length, 1, "exactly one of two different payments is recorded");
  const [winner, winnerReply] = winners[0];
  assert.equal(winnerReply.body.data.duplicate, false);
  const [, loserReply] = [[first, replyFirst], [second, replySecond]].find(([, reply]) => reply.status !== 200);
  assert.deepEqual([loserReply.status, loserReply.body.code], [400, "OCCURRENCE_CONFLICT"]);
  const skipWon = replySkip.status === 200;
  assert.equal(skipWon, skipLeads, "a skip is accepted only before a payment is recorded");
  if (!skipWon) assert.deepEqual([replySkip.status, replySkip.body.code], [400, "OCCURRENCE_CONFLICT"]);
  const { row, all } = await assertSlotConsistent(owner, gym.id, day, cash.id, 10_000, "after the first overlap");
  assert.deepEqual([row.status, row.actual_transaction_id, Number(row.amount_cents), row.was_skipped_before_confirmation],
    ["confirmed", winner.clientRecordId, Math.round(winner.amount * 100), skipWon]);
  assert.equal(all.length, 1, "the losing payment wrote no row, not even a tombstone");

  // A confirmed slot is raced by undo, an edit and a new payment.
  const third = confirmation(gym.id, day, { amount: 30, accountId: cash.id });
  const race = [
    () => call(owner, "unconfirm-recurring-occurrence", slot),
    () => call(owner, "update-recurring-occurrence", { ...slot, amount: 25 }),
    () => call(owner, "confirm-recurring-occurrence", third),
  ];
  const raced = await overlapOnTemplate(gym.id, undoLeads ? race : race.reverse(), { lead: true });
  const [undo, edit, rerecord] = undoLeads ? raced : raced.reverse();
  assert([200, 400].includes(undo.status) && [200, 400].includes(edit.status) && [200, 400].includes(rerecord.status),
    `${undo.text} ${edit.text} ${rerecord.text}`);
  for (const refusal of [undo, edit, rerecord].filter(({ status }) => status !== 200)) {
    assert(["OCCURRENCE_CONFLICT", "OCCURRENCE_NOT_CONFIRMED"].includes(refusal.body.code), refusal.text);
  }
  assert.equal(undo.status, 200, "the payment is confirmed when undo runs, so undo always succeeds");
  const outcome = await assertSlotConsistent(owner, gym.id, day, cash.id, 10_000, "after the second overlap");
  assert.equal(outcome.row.status === "confirmed", undoLeads, "the new payment is recorded only after undo");
  if (outcome.row.status === "confirmed") {
    // Only a payment recorded after undo can remain.
    assert.equal(outcome.row.actual_transaction_id, third.clientRecordId);
    // An edit ordered after the new payment may re-price it.
    assert([3000, 2500].includes(Number(outcome.row.amount_cents)), String(outcome.row.amount_cents));
    assert.equal(rerecord.status, 200);
  } else {
    // Undo returns a slot that was skipped before it was paid to that skip.
    assert.equal(outcome.row.status, skipWon ? "skipped" : "pending");
    assert.equal(rerecord.status, 400, "the new payment lost to the existing one, then undo removed it");
  }
  // Every earlier payment of the slot is a tombstone released by undo, never a live row.
  assert(outcome.all.filter(({ deleted }) => deleted).every(({ deleted_reason }) => deleted_reason === "recurring_occurrence_unconfirmed"));
};
for (const skipLeads of [true, false]) {
  for (const undoLeads of [true, false]) {
    test(`regression: with the template row locked, competing confirm, skip, undo and edit requests for one slot leave exactly one consistent outcome (${skipLeads ? "skip" : "payment"} first, then ${undoLeads ? "undo" : "new payment"} first)`,
      { timeout: 300_000 }, competingRequests({ skipLeads, undoLeads }));
  }
}

test("regression: a split recurring payment recorded after a full settlement names that settlement as its cycle boundary and is locked only by its own settlement", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [first, second] = [-3, -2].map(firstOfMonth);
  const power = await series(owner, { anchor: first, amount: 30, householdId, category: "utilities" });
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const confirmSplit = async (day) => (await ok(member, "confirm-recurring-occurrence",
    confirmation(power.id, day, { amount: 30, customSplits: split }))).data;
  const lineState = (groupId) => sqlJson(`select user_id, cycle_boundary_event_id, settlement_ledger_seq::int as seq, is_settled
    from public.expense_split_lines where split_group_id = ${literal(groupId)} order by user_id`);
  const locked = async (paid) => (await sqlJson(`select public.recurring_occurrence_has_settlement_activity_v1(
    ${literal(paid.transaction.id)}, ${literal(paid.split_group_id)}) as locked`))[0].locked;
  const settle = async () => {
    const scope = { p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR" };
    const owed = unwrap(await owner.client.rpc("households_get_settlement_calculation_v3", scope));
    assert.equal(owed.net_cents, 1500, "the owner owes the paying member half of the unsettled payment");
    assert.equal(unwrap(await owner.client.rpc("households_settle_amount_and_notify_v2", {
      ...scope, p_mode: "to_member", p_amount_cents: 1500,
      p_expected_snapshot_token: owed.snapshot_token, p_client_mutation_id: randomUUID(),
    })).status, "applied");
  };

  const paidFirst = await confirmSplit(first);
  assert((await lineState(paidFirst.split_group_id)).every(({ cycle_boundary_event_id }) => cycle_boundary_event_id === null),
    "no settlement precedes the first payment");
  // The boundary belongs to a payer/participant pair: the payer's own line has no counterpart.
  const boundaryByUser = async (groupId) => Object.fromEntries((await lineState(groupId)).map(({ user_id, cycle_boundary_event_id, is_settled }) =>
    [user_id === owner.id ? "owner" : "member", [cycle_boundary_event_id, is_settled]]));
  await settle();
  const [settlement] = await sqlJson(`select id from public.household_settlement_events where household_id = ${literal(householdId)}`);
  assert(settlement?.id, "one recorded settlement");
  assert.equal(await locked(paidFirst), true, "the settlement payment is allocated to the first payment");

  // The next payment opens the cycle that settlement closed: its lines name the
  // settlement and carry a ledger sequence, and neither makes it settled.
  const paidSecond = await confirmSplit(second);
  const lines = await lineState(paidSecond.split_group_id);
  assert.deepEqual(await boundaryByUser(paidSecond.split_group_id), { owner: [settlement.id, false], member: [null, false] });
  assert(lines.every(({ seq }) => Number(seq) > 0));
  assert.equal(await locked(paidSecond), false, "naming the earlier settlement is not settlement activity of this payment");
  const slot = { recurringId: power.id, scheduledOccurrenceDate: second };
  await ok(member, "update-recurring-occurrence", { ...slot, paidDate: addDays(second, 1) });
  await ok(member, "unconfirm-recurring-occurrence", slot);
  const again = await confirmSplit(second);
  assert.deepEqual(await boundaryByUser(again.split_group_id), { owner: [settlement.id, false], member: [null, false] });

  // Its own settlement then locks it, while the first stays locked.
  await settle();
  assert.deepEqual([await locked(again), await locked(paidFirst)], [true, true]);
  assert.equal((await refused(member, "unconfirm-recurring-occurrence", slot, 400)).code, "OCCURRENCE_SETTLEMENT_LOCKED");
  assert.equal((await refused(member, "update-recurring-occurrence", { ...slot, amount: 31 }, 400)).code, "OCCURRENCE_SETTLEMENT_LOCKED");
  assert.equal((await refused(owner, "delete-expense", { expenseId: again.transaction.id }, 422)).code, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual((await ledger(owner, power.id)).map(({ scheduled_occurrence_date, status, amount_cents }) =>
    [scheduled_occurrence_date, status, Number(amount_cents)]), [[first, "confirmed", 3000], [second, "confirmed", 3000]]);
});

test("contracts: recurrence projection and \"is scheduled\" agree on month-end, leap-day and custom-interval slots", { timeout: 120_000 }, async () => {
  const cases = [
    // The 30th clamps to Feb 28 / Feb 29 and returns to the 30th.
    { anchor: "2027-01-30", frequency: "monthly", interval: 1, end: "2028-04-30", dates: [
      "2027-01-30", "2027-02-28", "2027-03-30", "2027-04-30", "2027-05-30", "2027-06-30", "2027-07-30", "2027-08-30",
      "2027-09-30", "2027-10-30", "2027-11-30", "2027-12-30", "2028-01-30", "2028-02-29", "2028-03-30", "2028-04-30"] },
    { anchor: "2027-01-29", frequency: "monthly", interval: 1, end: "2027-04-29", dates: ["2027-01-29", "2027-02-28", "2027-03-29", "2027-04-29"] },
    { anchor: "2028-01-29", frequency: "monthly", interval: 1, end: "2028-04-29", dates: ["2028-01-29", "2028-02-29", "2028-03-29", "2028-04-29"] },
    { anchor: "2024-02-29", frequency: "monthly", interval: 12, end: "2028-12-31", dates: ["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"] },
    { anchor: "2024-02-29", frequency: "yearly", interval: 2, end: "2032-12-31", dates: ["2024-02-29", "2026-02-28", "2028-02-29", "2030-02-28", "2032-02-29"] },
    { anchor: "2026-11-30", frequency: "monthly", interval: 3, end: "2027-11-30", dates: ["2026-11-30", "2027-02-28", "2027-05-30", "2027-08-30", "2027-11-30"] },
    { anchor: "2026-12-28", frequency: "weekly", interval: 3, end: "2027-03-01", dates: ["2026-12-28", "2027-01-18", "2027-02-08", "2027-03-01"] },
    { anchor: "2026-03-01", frequency: "daily", interval: 45, end: "2026-06-30", dates: ["2026-03-01", "2026-04-15", "2026-05-30"] },
    { anchor: "2026-12-31", frequency: "yearly", interval: 1, end: "2028-12-31", dates: ["2026-12-31", "2027-12-31", "2028-12-31"] },
  ];
  for (const { anchor, frequency, interval, end, dates } of cases) {
    const [result] = await sqlJson(`select
      (select coalesce(json_agg(day::text order by day), '[]'::json) from public.project_recurring_occurrence_dates_v1(
        ${literal(anchor)}::date, ${literal(frequency)}, ${interval}, ${literal(anchor)}::date, ${literal(end)}::date, ${literal(end)}::date) day) as projected,
      (select coalesce(json_agg((day::date)::text order by day), '[]'::json) from generate_series(
        ${literal(anchor)}::date - 3, ${literal(end)}::date + 3, interval '1 day') as candidate(day)
        where public.recurring_occurrence_is_scheduled_v1(jsonb_build_object('frequency', ${literal(frequency)}, 'interval', ${interval},
          'anchor_date', ${literal(anchor)}, 'end_date', ${literal(end)}), day::date)) as scheduled`);
    assert.deepEqual(result.projected, dates, `projection ${frequency}/${interval} from ${anchor}`);
    assert.deepEqual(result.scheduled, dates, `is-scheduled ${frequency}/${interval} from ${anchor}`);
  }
  // Excluded dates leave the projection but not the schedule.
  const [excluded] = await sqlJson(`select
    (select coalesce(json_agg(day::text order by day), '[]'::json) from public.project_recurring_occurrence_dates_v1(
      '2026-01-31', 'monthly', 1, '2026-01-01', '2026-05-31', '2026-05-31', array['2026-02-28']::date[]) day) as projected,
    public.recurring_occurrence_is_scheduled_v1('{"frequency":"monthly","interval":1,"anchor_date":"2026-01-31","excluded_dates":["2026-02-28"]}'::jsonb, '2026-02-28') as scheduled`);
  assert.deepEqual(excluded, { projected: ["2026-01-31", "2026-03-31", "2026-04-30", "2026-05-31"], scheduled: true });
});

// Overdue-confirmation nudges are queued by the scheduler's SQL job with an
// explicit "now", so each recipient's own local clock can be fixed exactly.
const enqueueNudges = (instant) => sqlJson(`select public.enqueue_recurring_overdue_confirmation_nudges_v1(${literal(instant)}::timestamptz) as created`);
const nudgeEvents = (seriesIds) => sqlJson(`select id, user_id, household_id, is_sent, delivery_error,
    payload ->> 'expense_id' as series, payload ->> 'occurrence_date' as day, (payload ->> 'stage')::int as stage,
    payload ->> 'phase' as phase, (payload ->> 'amount_cents')::int as amount, payload ->> 'currency' as currency,
    payload ->> 'deep_link' as deep_link, payload ->> 'expires_at' as expires_at
  from public.notification_events
  where event_type = 'recurring_reminder' and payload ->> 'expense_id' = any(array[${seriesIds.map(literal).join(",")}])
  order by created_at, id`);
const nudgeLedger = (seriesIds) => sqlJson(`select expense_id, occurrence_date::text as day, recipient_user_id, stage::int as stage
  from public.recurring_overdue_nudges_sent where expense_id = any(array[${seriesIds.map(literal).join(",")}]::uuid[])`);
const deliverable = async (eventId) => {
  const out = await sql(`begin; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
    select public.is_recurring_reminder_deliverable_v1(${literal(eventId)}); commit;`);
  return out.split("\n").map((line) => line.trim()).filter((line) => line === "t" || line === "f").at(-1) === "t";
};

test("regression: overdue-confirmation nudges reach each Space member on their own local clock, once, and never for a resolved slot", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const solo = await actor();
  await ok(owner, "update-preferred-timezone", { timezone: "Asia/Kolkata" });
  await ok(member, "update-preferred-timezone", { timezone: "America/New_York" });
  await ok(solo, "update-preferred-timezone", { timezone: "UTC" });
  const householdId = await sharedSpace(owner, [member]);
  const day = "2026-11-10";
  const bill = { anchor: day, end: day, amount: 10 };
  const mine = await series(owner, bill);
  const theirs = await series(solo, bill);
  const shared = await series(owner, { ...bill, householdId });
  const ids = [mine.id, theirs.id, shared.id];
  const summary = async () => (await nudgeEvents(ids)).map(({ series: id, user_id, stage }) =>
    `${[mine.id, theirs.id, shared.id].indexOf(id)}:${[owner.id, member.id, solo.id].indexOf(user_id)}:${stage}`).sort();
  const ledgerSummary = async () => (await nudgeLedger(ids)).map(({ expense_id, recipient_user_id, stage }) =>
    `${ids.indexOf(expense_id)}:${[owner.id, member.id, solo.id].indexOf(recipient_user_id)}:${stage}`).sort();

  // 03:40Z is 09:10 on the 11th in Kolkata: the day after the due date, inside
  // the first nudge's 30-minute window. New York (22:40 on the 10th) and UTC
  // (03:40) have not reached 09:00 on the 11th.
  await enqueueNudges("2026-11-11T03:40:00Z");
  assert.deepEqual(await summary(), ["0:0:1", "2:0:1"]);
  const [personal] = (await nudgeEvents([mine.id]));
  assert.deepEqual([personal.user_id, personal.household_id, personal.phase, personal.day, personal.amount, personal.currency, personal.is_sent],
    [owner.id, null, "overdue", day, 1000, "EUR", false]);
  assert.equal(personal.deep_link, `moneko://recurring/${mine.id}?occurrence_date=${day}`);
  // 09:00 on the 11th in Kolkata (03:30Z) plus the one-day delivery window.
  assert.equal(Date.parse(personal.expires_at), Date.parse("2026-11-12T03:30:00Z"));
  assert.equal((await nudgeEvents([shared.id]))[0].household_id, householdId);

  // The same instant, or later in the same window, queues nothing again.
  const queued = await ledgerSummary();
  await enqueueNudges("2026-11-11T03:40:00Z");
  await enqueueNudges("2026-11-11T03:49:00Z");
  assert.deepEqual([await summary(), await ledgerSummary()], [["0:0:1", "2:0:1"], queued]);

  // 09:10 in UTC: only the UTC owner. The Kolkata owner's window closed hours ago
  // and is not replayed.
  await enqueueNudges("2026-11-11T09:10:00Z");
  assert.deepEqual(await summary(), ["0:0:1", "1:2:1", "2:0:1"]);
  // 09:10 in New York (UTC-5 after the November change): the Space member only.
  await enqueueNudges("2026-11-11T14:10:00Z");
  assert.deepEqual(await summary(), ["0:0:1", "1:2:1", "2:0:1", "2:1:1"]);
  const memberNudge = (await nudgeEvents([shared.id])).find(({ user_id }) => user_id === member.id);
  assert.equal(Date.parse(memberNudge.expires_at), Date.parse("2026-11-12T14:00:00Z"));
  assert.equal(await deliverable(memberNudge.id), true);

  // Resolving a slot withdraws its queued nudges and no later stage is queued for it.
  await ok(owner, "confirm-recurring-occurrence", confirmation(mine.id, day, { amount: 10 }));
  await ok(solo, "skip-recurring-occurrence", { recurringId: theirs.id, scheduledOccurrenceDate: day });
  assert.deepEqual(await summary(), ["2:0:1", "2:1:1"]);

  // Three days after the due date, Kolkata 09:10 on the 13th: the unresolved Space
  // slot's earlier nudges are settled as expired, the third-day nudge is queued.
  await enqueueNudges("2026-11-13T03:40:00Z");
  await enqueueNudges("2026-11-13T09:10:00Z");
  await enqueueNudges("2026-11-13T14:10:00Z");
  assert.deepEqual(await summary(), ["2:0:1", "2:0:3", "2:1:1", "2:1:3"]);
  const sharedEvents = await nudgeEvents([shared.id]);
  for (const stage of [1]) {
    for (const event of sharedEvents.filter((item) => item.stage === stage)) {
      assert.deepEqual([event.is_sent, event.delivery_error], [true, "Recurring confirmation nudge expired before delivery"]);
    }
  }
  const third = sharedEvents.filter(({ stage }) => stage === 3);
  assert(third.every(({ is_sent }) => is_sent === false));
  assert.deepEqual(await ledgerSummary(), ["0:0:1", "1:2:1", "2:0:1", "2:0:3", "2:1:1", "2:1:3"]);
  const before = await ledgerSummary();
  for (const instant of ["2026-11-13T03:40:00Z", "2026-11-13T14:10:00Z"]) await enqueueNudges(instant);
  assert.deepEqual([await summary(), await ledgerSummary()], [["2:0:1", "2:0:3", "2:1:1", "2:1:3"], before]);

  // Delivery re-checks authorization: a member who left is no longer nudged.
  const [ownerThird, memberThird] = ["owner", "member"].map((who) => third.find(({ user_id }) => user_id === (who === "owner" ? owner.id : member.id)));
  assert.deepEqual([await deliverable(ownerThird.id), await deliverable(memberThird.id)], [true, true]);
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  assert.deepEqual([await deliverable(ownerThird.id), await deliverable(memberThird.id)], [true, false]);
});

test("regression: editing the amount of a Shared Space template with a template split re-splits future slots only", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [s0, s1, f1] = [-1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const rent = await series(owner, { anchor: s0, amount: 30, householdId, category: "housing", customSplits: split });
  const templateLines = async () => (await sqlJson(`select line.amount_cents::int as cents
    from public.expense_split_groups grp join public.expense_split_lines line on line.split_group_id = grp.id
    where grp.expense_id = ${literal(rent.id)} order by line.amount_cents, line.user_id`)).map(({ cents }) => cents);
  assert.deepEqual(await templateLines(), [1500, 1500]);

  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s0, { amount: 30, customSplits: split }))).data;
  const paidLines = () => sqlJson(`select amount_cents::int as cents from public.expense_split_lines
    where split_group_id = ${literal(paid.split_group_id)} order by user_id`);
  assert.deepEqual((await paidLines()).map(({ cents }) => cents), [1500, 1500]);

  await ok(owner, "update-expense", { expenseId: rent.id, updates: { amount_cents: 4000 }, customSplits: split });
  assert.equal(Number((await template(owner, rent.id)).amount_cents), 4000);
  assert.deepEqual(await templateLines(), [2000, 2000]);
  // Due slots and the recorded payment keep the terms and split they were due under.
  assert.deepEqual(await slotTerms(owner, rent.id, s0, end, { householdId }),
    [[s1, 3000, "EUR", "housing"], [f1, 4000, "EUR", "housing"]], "the recorded slot is not projected again");
  assert.deepEqual(await datedTerms(owner, rent.id), [true, [[s1, 3000, "EUR", "housing", null]]]);
  assert.deepEqual((await paidLines()).map(({ cents }) => cents), [1500, 1500]);
  assert.deepEqual((await actuals(owner, rent.id)).map(({ amount_cents }) => Number(amount_cents)), [3000]);

  // The still-pending due slot records and splits on its own terms.
  const next = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s1, {
    amount: 30, customSplits: split, expectedTerms: { amount_cents: 3000, currency: "EUR", account_id: null },
  }))).data;
  assert.deepEqual((await sqlJson(`select amount_cents::int as cents from public.expense_split_lines
    where split_group_id = ${literal(next.split_group_id)}`)).map(({ cents }) => cents), [1500, 1500]);
  assert.equal(Number(next.transaction.amount_cents), 3000);
});

// The state migrations-archive/20260724160000 left on 194 Production
// templates: a template group found by expense_id that the template does not
// link. Triggers are off for this fixture only, so the template's own
// auto-split group is swapped for an unlinked one exactly as the migration
// left it.
async function unlinkedTemplateSplit(templateId, householdId, payerId, lines, totalCents, { settled = false } = {}) {
  const groupId = randomUUID();
  await sql(`begin; set local session_replication_role = replica;
    update public.expenses set split_group_id = null where id = ${literal(templateId)};
    delete from public.expense_split_lines where split_group_id in
      (select id from public.expense_split_groups where expense_id = ${literal(templateId)});
    delete from public.expense_split_groups where expense_id = ${literal(templateId)};
    insert into public.expense_split_groups (id, household_id, expense_id, payer_user_id, split_type, currency,
      total_amount_cents, description, is_recurring_template)
    values (${literal(groupId)}, ${literal(householdId)}, ${literal(templateId)}, ${literal(payerId)}, 'amount', 'EUR',
      ${totalCents}, 'template', true);
    insert into public.expense_split_lines (split_group_id, user_id, amount_cents, is_settled)
    values ${lines.map(([userId, cents], index) =>
      `(${literal(groupId)}, ${literal(userId)}, ${cents}, ${settled && index === 0})`).join(", ")};
    commit;`);
  return groupId;
}

const templateRow = async (id) => (await sqlJson(`select to_jsonb(e) as row from public.expenses e where id = ${literal(id)}`))[0].row;
const withoutLink = ({ split_group_id, updated_at, sync_revision, ...row }) => row;
const groupLines = async (groupId) => (await sqlJson(`select user_id, amount_cents::int as cents, is_settled
  from public.expense_split_lines where split_group_id = ${literal(groupId)} order by amount_cents, user_id`));
const groupsOf = async (expenseId) => (await sqlJson(`select id from public.expense_split_groups
  where expense_id = ${literal(expenseId)} order by id`)).map(({ id }) => id);
const relink = async () => (await sqlJson(`select public.relink_recurring_template_splits_v1() as result`))[0].result;

test("regression: unlinked template splits (July template split migration) are relinked without touching payments, then edit, confirm and re-split normally (\"update-expense\", \"confirm-recurring-occurrence\")", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [s0, s1] = [-1, 0].map(firstOfMonth);
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const rent = await series(owner, { anchor: s0, amount: 30, householdId, category: "housing", customSplits: split });
  const gym = await series(owner, { anchor: s0, amount: 30, householdId, category: "fitness", customSplits: split });
  const club = await series(owner, { anchor: s0, amount: 30, householdId, category: "fitness", customSplits: split });

  // A recorded, split payment from before the repair.
  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s0, { amount: 30, customSplits: split }))).data;
  const scope = { p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR" };
  const settlementNet = async () => unwrap(await owner.client.rpc("households_get_settlement_calculation_v3", scope)).net_cents;
  const history = async () => ({
    payment: await templateRow(paid.transaction.id),
    lines: await groupLines(paid.split_group_id),
    occurrences: await ledger(owner, rent.id),
    net: await settlementNet(),
  });

  const rentGroup = await unlinkedTemplateSplit(rent.id, householdId, owner.id, [[owner.id, 1000], [member.id, 2000]], 3000);
  // Its total no longer matches the template: left untouched by the repair.
  const gymGroup = await unlinkedTemplateSplit(gym.id, householdId, owner.id, [[owner.id, 1000], [member.id, 1500]], 2500);
  // A settled line: never linked, and never removed by a later re-split.
  const clubGroup = await unlinkedTemplateSplit(club.id, householdId, owner.id, [[owner.id, 1500], [member.id, 1500]], 3000, { settled: true });
  const before = { history: await history(), rent: await templateRow(rent.id), gym: await templateRow(gym.id), club: await templateRow(club.id) };
  assert.equal(before.rent.split_group_id, null);

  const repaired = await relink();
  const rentAfter = await templateRow(rent.id);
  assert.equal(rentAfter.split_group_id, rentGroup, `the valid template split is linked: ${JSON.stringify(repaired)}`);
  assert.deepEqual(withoutLink(rentAfter), withoutLink(before.rent), "the template changes only its link");
  assert(Date.parse(rentAfter.updated_at) > Date.parse(before.rent.updated_at), "updated_at publishes the link to the Mobile delta");
  assert.deepEqual((await groupLines(rentGroup)).map(({ cents }) => cents), [1000, 2000], "the user's ratios are kept");
  assert.deepEqual(await templateRow(gym.id), before.gym, "a mismatched split stays exactly as it was");
  assert.deepEqual(await templateRow(club.id), before.club);
  assert.deepEqual((await groupLines(gymGroup)).map(({ cents }) => cents), [1000, 1500]);
  assert.deepEqual(await history(), before.history, "payments, their splits, the occurrence ledger and the settlement are unchanged");

  await relink();
  assert.deepEqual(await templateRow(rent.id), rentAfter, "the repair is idempotent");

  // A later edit without a split change keeps the relinked ratios.
  await ok(owner, "update-expense", { expenseId: rent.id, householdId, updates: { category: "utilities" } });
  assert.equal((await templateRow(rent.id)).split_group_id, rentGroup);
  assert.deepEqual((await groupLines(rentGroup)).map(({ cents }) => cents), [1000, 2000]);
  // A re-split (as the recurring editor sends it) rewrites the same group.
  await ok(owner, "update-expense", {
    expenseId: rent.id, householdId, updates: {}, reSplitRequested: true,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 15 }, { userId: member.id, amount: 15 }] },
  });
  assert.deepEqual(await groupsOf(rent.id), [rentGroup]);
  assert.deepEqual((await groupLines(rentGroup)).map(({ cents }) => cents), [1500, 1500]);

  // A future confirmation records its own split; the template split is untouched.
  const next = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s1, {
    amount: 30, customSplits: split, expectedTerms: { amount_cents: 3000, currency: "EUR", account_id: null },
  }))).data;
  assert.notEqual(next.split_group_id, rentGroup);
  assert.deepEqual((await groupLines(next.split_group_id)).map(({ cents }) => cents), [1500, 1500]);
  assert.deepEqual((await groupLines(rentGroup)).map(({ cents }) => cents), [1500, 1500]);
  assert.deepEqual(await groupsOf(rent.id), [rentGroup]);
  assert.deepEqual((await history()).payment, before.history.payment, "the earlier payment is still unchanged");

  // Re-splitting the mismatched template replaces its unlinked group instead of failing with 23505.
  const edited = await call(owner, "update-expense", { expenseId: gym.id, householdId, updates: { amount_cents: 4000 }, customSplits: split });
  assert.equal(edited.status, 200, `re-splitting a template with an unlinked template group: ${edited.text}`);
  const [gymLinked] = await groupsOf(gym.id);
  assert.notEqual(gymLinked, gymGroup);
  assert.equal((await templateRow(gym.id)).split_group_id, gymLinked);
  assert.deepEqual((await groupLines(gymLinked)).map(({ cents }) => cents), [2000, 2000]);

  // An unlinked group with a settled line is never removed: a final 400, not a retried 500.
  const refusedEdit = await call(owner, "update-expense", { expenseId: club.id, householdId, updates: { amount_cents: 4000 }, customSplits: split });
  assert.equal(refusedEdit.status, 400, refusedEdit.text);
  assert.deepEqual(await groupsOf(club.id), [clubGroup]);
  assert.deepEqual(await templateRow(club.id), before.club);
});

// Production 2026-12-19..22 (update-expense, phase commit_split_write): the
// Mobile and Desktop recurring income editors send `source: null` for an
// empty income source. The plain update clears the column, but the split RPCs
// refused the same patch with P0001 "source must be text", a 500 the outboxes
// retried.
test("regression: a split edit with an empty income source (\"update-expense\") clears the source instead of failing with 500", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const f1 = firstOfMonth(1);
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const storedSource = async (id) => (await templateRow(id)).source;
  const splitCents = async (id) => (await groupLines((await templateRow(id)).split_group_id)).map(({ cents }) => cents);
  // The recurring income editor's update payload.
  const editorUpdates = (amountCents) => ({
    amount_cents: amountCents, category: "salary", currency: "EUR", date: f1, is_recurring: true,
    recurrence_rule: { frequency: "monthly", anchor_date: f1, projection_enabled: true },
    household_id: householdId, account_id: null, raw_text: null, merchant: null,
    merchant_id: null, merchant_structured_name: null, source: null,
  });

  // A Space income template without a split gains one (the editor sends customSplits).
  const salary = await series(owner, { endpoint: "save-income", anchor: f1, amount: 40, householdId, category: "salary" });
  await ok(owner, "update-expense", { expenseId: salary.id, householdId, updates: { source: "Employer" } });
  assert.equal(await storedSource(salary.id), "Employer");
  const added = await call(owner, "update-expense", {
    expenseId: salary.id, householdId, updates: editorUpdates(6000), customSplits: split, payerUserId: owner.id,
  });
  assert.equal(added.status, 200, `adding a split with an empty source: ${added.text}`);
  assert.equal(await storedSource(salary.id), null, "an empty source clears it, as without a split");
  assert.deepEqual(await splitCents(salary.id), [3000, 3000]);

  // A re-split of the now split template (the editor sends splitUpdate).
  await ok(owner, "update-expense", { expenseId: salary.id, householdId, updates: { source: "Employer" } });
  const resplit = await call(owner, "update-expense", {
    expenseId: salary.id, householdId, updates: editorUpdates(6000), reSplitRequested: true, payerUserId: owner.id,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 20 }, { userId: member.id, amount: 40 }] },
  });
  assert.equal(resplit.status, 200, `re-splitting with an empty source: ${resplit.text}`);
  assert.equal(await storedSource(salary.id), null);
  assert.deepEqual(await splitCents(salary.id), [2000, 4000]);

  // A one-off Space income goes through the same patch (households_commit_expense_split_write_with_patch_v3).
  const bonus = (await ok(owner, "save-income", entry({ date: f1, amount: 30, householdId, category: "salary", customSplits: split }))).data;
  await ok(owner, "update-expense", { expenseId: bonus.id, householdId, updates: { source: "Employer" } });
  const oneOff = await call(owner, "update-expense", {
    expenseId: bonus.id, householdId, updates: { amount_cents: 5000, source: null }, customSplits: split,
  });
  assert.equal(oneOff.status, 200, `a one-off split edit with an empty source: ${oneOff.text}`);
  assert.equal(await storedSource(bonus.id), null);
  assert.deepEqual(await splitCents(bonus.id), [2500, 2500]);
});

test("regression: configured recurring reminders (\"check_recurring_reminders\", pg_cron every 10 minutes) count their lead from the owner's local day, once", { timeout: 240_000 }, async () => {
  const kolkata = await actor();
  const losAngeles = await actor();
  const utc = await actor();
  await ok(kolkata, "update-preferred-timezone", { timezone: "Asia/Kolkata" });
  await ok(losAngeles, "update-preferred-timezone", { timezone: "America/Los_Angeles" });
  await ok(utc, "update-preferred-timezone", { timezone: "UTC" });
  const householdId = await sharedSpace(kolkata, [losAngeles]);
  const day = "2027-01-15";
  const lead = (value, unit) => ({ reminder: { enabled: true, value, unit } });
  const rows = {
    kolkata: await series(kolkata, { anchor: day, amount: 10, rule: lead(1, "days") }),
    losAngeles: await series(losAngeles, { anchor: day, amount: 10, rule: lead(1, "days") }),
    losAngelesHours: await series(losAngeles, { anchor: day, amount: 10, rule: lead(2, "hours") }),
    utc: await series(utc, { anchor: day, amount: 10, rule: lead(1, "days") }),
    space: await series(kolkata, { anchor: day, amount: 10, householdId, rule: lead(1, "days") }),
  };
  assert.deepEqual(rows.kolkata.recurrence_rule.reminder, { enabled: true, value: 1, unit: "days" });
  const names = Object.keys(rows);
  const who = { [kolkata.id]: "kolkata", [losAngeles.id]: "losAngeles", [utc.id]: "utc" };
  const state = async () => (await sqlJson(`select user_id, payload ->> 'expense_id' as series, payload ->> 'occurrence_date' as day,
      household_id from public.notification_events where event_type = 'recurring_reminder'
      and payload ->> 'expense_id' = any(array[${names.map((name) => literal(rows[name].id)).join(",")}])`))
    .map((event) => `${names.find((name) => rows[name].id === event.series)}>${who[event.user_id]}@${event.day}`).sort();
  const run = (instant) => sql(`select public.check_recurring_reminders(${literal(instant)}::timestamptz)`);

  // "1 day before" opens at 00:00 on the 14th in the owner's zone, never earlier.
  // Kolkata 23:50 on the 13th: nothing yet.
  await run("2027-01-13T18:20:00Z");
  assert.deepEqual(await state(), []);
  // Kolkata 00:00 on the 14th: the Kolkata series, and the Space series for every member.
  await run("2027-01-13T18:30:00Z");
  assert.deepEqual(await state(), [`kolkata>kolkata@${day}`, `space>kolkata@${day}`, `space>losAngeles@${day}`]);
  // 00:00Z on the 14th is 16:00 on the 13th in Los Angeles: too early there.
  await run("2027-01-14T00:00:00Z");
  assert.deepEqual(await state(), [`kolkata>kolkata@${day}`, `space>kolkata@${day}`, `space>losAngeles@${day}`, `utc>utc@${day}`]);
  await run("2027-01-14T07:50:00Z");
  assert.equal((await state()).filter((entry) => entry.startsWith("losAngeles>")).length, 0, "23:50 on the 13th in Los Angeles");
  await run("2027-01-14T08:00:00Z");
  assert.deepEqual(await state(), [`kolkata>kolkata@${day}`, `losAngeles>losAngeles@${day}`, `space>kolkata@${day}`,
    `space>losAngeles@${day}`, `utc>utc@${day}`]);
  // "2 hours before" is 22:00 on the 14th in Los Angeles (06:00Z on the 15th), not 22:00Z on the 14th.
  await run("2027-01-15T05:50:00Z");
  assert.equal((await state()).filter((entry) => entry.startsWith("losAngelesHours>")).length, 0);
  await run("2027-01-15T06:00:00Z");
  assert.deepEqual((await state()).filter((entry) => entry.startsWith("losAngelesHours>")), [`losAngelesHours>losAngeles@${day}`]);

  // Every later run, including the ones above again, queues nothing twice.
  const settled = await state();
  assert.equal(settled.length, 6);
  for (const instant of ["2027-01-13T18:30:00Z", "2027-01-14T08:00:00Z", "2027-01-15T06:00:00Z", "2027-01-15T06:10:00Z", "2027-01-15T12:00:00Z"]) {
    await run(instant);
  }
  assert.deepEqual(await state(), settled);
});

// Production 2026-12-17 (update-expense, phase commit_split_write): a cadence
// change of a Shared Space template that has a template split and history went
// through the split RPC, whose recurring-series guard refusal was answered as
// a retryable 500 "Failed to finalize expense splits" and reported as an
// error. It is the same final 400 as on templates without a split, and is
// counted as an expected refusal (alerting only at regression volume).
test("regression: a refused schedule change of a split Space template (\"update-expense\") is a final 400 counted as expected", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const anchor = firstOfMonth(-1);
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const rent = await series(owner, { anchor, amount: 30, householdId, category: "housing", customSplits: split });
  await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, anchor, { amount: 30, customSplits: split }));
  const stored = async () => ({
    template: await sqlJson(`select amount_cents::int, date::text, recurrence_rule, split_group_id, updated_at
      from public.expenses where id = ${literal(rent.id)}`),
    lines: await sqlJson(`select line.user_id, line.amount_cents::int from public.expense_split_groups grp
      join public.expense_split_lines line on line.split_group_id = grp.id
      where grp.expense_id = ${literal(rent.id)} order by line.user_id`),
  });
  const before = await stored();

  // An amount edit with a moved start date: the split commit owns the write.
  const refusal = await refused(owner, "update-expense", {
    expenseId: rent.id, updates: { amount_cents: 4000, date: addDays(anchor, 3) }, customSplits: split,
  }, 400);
  assert.deepEqual([refusal.code, refusal.reason], ["VALIDATION_ERROR", "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED"]);
  assert.deepEqual(await stored(), before, "the refused edit changes neither the template nor its split");

  // Reported in the background: poll briefly for the aggregate.
  let reports = [];
  for (let attempt = 0; attempt < 20 && !reports.length; attempt++) {
    reports = await sqlJson(`select severity, error_code, phase, persistence, retryable,
        cardinality(affected_user_hashes) as users, sample_context::text as context
      from public.edge_error_aggregates
      where function_name = 'update-expense' and error_code = 'OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED'
        and public.edge_error_user_hash(${literal(owner.id)}) = any(affected_user_hashes)`);
    if (!reports.length) await delay(250);
  }
  assert.equal(reports.length, 1, "one expected report");
  const [report] = reports;
  assert.deepEqual([report.severity, report.phase, report.persistence, report.retryable, report.users],
    ["expected", "commit_split_write", "not_persisted", false, 1]);
  assert.equal(report.context.includes(owner.id), false, "no raw user id in the report");
  assert.deepEqual(await sqlJson(`select severity from public.edge_error_aggregates
    where function_name = 'update-expense' and severity in ('error', 'critical')
      and public.edge_error_user_hash(${literal(owner.id)}) = any(affected_user_hashes)`), []);
});

// Production 2026-12-17 (update-expense, OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED):
// app 6.0.0 rebuilds recurrence_rule.anchor_date from the row date on every
// template save. A template whose stored anchor differs from its date (a legal
// state left by older timezone handling) could then never be edited once it
// had history. The anchor moves only when the start date (the row date) moves.
const anchorState = async (seriesId) => (await sqlJson(`select date::text as date,
    recurrence_rule ->> 'anchor_date' as anchor, amount_cents::int as cents
  from public.expenses where id = ${literal(seriesId)}`))[0];
const recordedHistory = async (seriesId) => ({
  occurrences: await sqlJson(`select scheduled_occurrence_date::text as day, status, actual_transaction_id,
      amount_cents::int as cents, paid_date::text as paid
    from public.recurring_occurrences where recurring_id = ${literal(seriesId)} order by scheduled_occurrence_date`),
  payments: await sqlJson(`select id, date::text as date, amount_cents::int as cents, currency, category,
      account_id, split_group_id
    from public.expenses where parent_recurring_id = ${literal(seriesId)} and deleted_at is null order by date`),
});
// The stored date drifts one day before the anchor. greatest(anchor, date) and
// the anchor stay as they were, so the series guard accepts it with history.
const driftTemplateDate = async (seriesId, anchor) => {
  await sql(`update public.expenses set date = ${literal(addDays(anchor, -1))}::date where id = ${literal(seriesId)}`);
  assert.deepEqual(await anchorState(seriesId).then(({ date, anchor: stored }) => [date, stored]),
    [addDays(anchor, -1), anchor]);
  return addDays(anchor, -1);
};
// The exact rule an app 6.0.0 editor sends: anchor_date rebuilt from the date.
const appRule = (date, overrides = {}) => ({ frequency: "monthly", interval: 1, anchor_date: date, ...overrides });

test("regression: a 6.0.0 amount edit (\"update-expense\") of a template with history keeps its drifted anchor; a moved start date or cadence stays refused", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const [s0, s1, f1] = [-1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const bill = await series(owner, { anchor: s0, amount: 30 });
  await ok(owner, "confirm-recurring-occurrence", confirmation(bill.id, s0, { amount: 30 }));
  const shownDate = await driftTemplateDate(bill.id, s0);
  const history = await recordedHistory(bill.id);
  assert.equal(history.payments.length, 1);

  await ok(owner, "update-expense", { expenseId: bill.id, updates: {
    amount_cents: 4000, date: shownDate, is_recurring: true, recurrence_rule: appRule(shownDate),
  } });
  assert.deepEqual(await anchorState(bill.id), { date: shownDate, anchor: s0, cents: 4000 });
  assert.deepEqual(await recordedHistory(bill.id), history, "recorded occurrences and payments are unchanged");
  assert.deepEqual(await datedTerms(owner, bill.id), [true, [[s1, 3000, "EUR", "groceries", null]]]);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end),
    [[s1, 3000, "EUR", "groceries"], [f1, 4000, "EUR", "groceries"]], "slots stay on the stored anchor");

  // An intentional start-date change, or a cadence change, still moves
  // historical occurrence identities: refused, and nothing changes.
  const after = { state: await anchorState(bill.id), history: await recordedHistory(bill.id),
    terms: await datedTerms(owner, bill.id) };
  const moved = addDays(s0, 3);
  for (const updates of [
    { amount_cents: 4500, date: moved, is_recurring: true, recurrence_rule: appRule(moved) },
    { date: moved },
    { amount_cents: 4500, date: shownDate, is_recurring: true, recurrence_rule: appRule(shownDate, { frequency: "weekly" }) },
    { date: shownDate, is_recurring: true, recurrence_rule: appRule(shownDate, { interval: 2 }) },
  ]) {
    const refusal = await refused(owner, "update-expense", { expenseId: bill.id, updates }, 400);
    assert.deepEqual([refusal.code, refusal.reason], ["VALIDATION_ERROR", "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED"],
      JSON.stringify(updates));
  }
  assert.deepEqual({ state: await anchorState(bill.id), history: await recordedHistory(bill.id),
    terms: await datedTerms(owner, bill.id) }, after, "refused edits change nothing");
});

test("regression: a 6.0.0 amount edit with customSplits (\"update-expense\") of a split Space template with history keeps its drifted anchor", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [s0, s1, f1] = [-1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const rent = await series(owner, { anchor: s0, amount: 30, householdId, category: "housing", customSplits: split });
  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s0, { amount: 30, customSplits: split }))).data;
  const shownDate = await driftTemplateDate(rent.id, s0);
  const templateLines = async () => (await sqlJson(`select line.amount_cents::int as cents
    from public.expense_split_groups grp join public.expense_split_lines line on line.split_group_id = grp.id
    where grp.expense_id = ${literal(rent.id)} order by line.amount_cents, line.user_id`)).map(({ cents }) => cents);
  const paidLines = async () => (await sqlJson(`select user_id, amount_cents::int as cents, is_settled
    from public.expense_split_lines where split_group_id = ${literal(paid.split_group_id)} order by user_id`));
  const history = { recorded: await recordedHistory(rent.id), lines: await paidLines() };

  // The production shape: an amount edit with the template split re-sent.
  await ok(owner, "update-expense", { expenseId: rent.id, updates: {
    amount_cents: 4000, date: shownDate, is_recurring: true, recurrence_rule: appRule(shownDate),
  }, customSplits: split });
  assert.deepEqual(await anchorState(rent.id), { date: shownDate, anchor: s0, cents: 4000 });
  assert.deepEqual(await templateLines(), [2000, 2000]);
  assert.deepEqual({ recorded: await recordedHistory(rent.id), lines: await paidLines() }, history,
    "the recorded payment and its split are unchanged");
  assert.deepEqual(await datedTerms(owner, rent.id), [true, [[s1, 3000, "EUR", "housing", null]]]);
  // The kept anchor keeps every slot identity; only the slot after the due
  // cutoff takes the new amount. The rule the edit sent had no excluded_dates:
  // the paid slot stays excluded and is not projected next to its payment.
  assert((await template(owner, rent.id)).recurrence_rule.excluded_dates.includes(s0));
  assert.deepEqual(await slotTerms(owner, rent.id, s0, end, { householdId }),
    [[s1, 3000, "EUR", "housing"], [f1, 4000, "EUR", "housing"]]);
  // Every member still sees and lists the series on the stored anchor.
  assert.deepEqual((await dueSlots(member, rent.id)).map(([day, status]) => [day, status]),
    [[s1, "pending"], [s0, "confirmed"]]);
});

test("regression: without history a start-date change (\"update-expense\") moves the anchor with the date; other edits keep it", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const [f1, f2, f3] = [1, 2, 3].map(firstOfMonth);
  const plan = await series(owner, { anchor: f1, amount: 30 });
  assert.deepEqual(await anchorState(plan.id), { date: f1, anchor: f1, cents: 3000 });

  // A rule whose anchor disagrees with an unchanged date keeps the stored anchor.
  await ok(owner, "update-expense", { expenseId: plan.id, updates: {
    amount_cents: 3500, is_recurring: true, recurrence_rule: appRule(addDays(f1, 2)),
  } });
  assert.deepEqual(await anchorState(plan.id), { date: f1, anchor: f1, cents: 3500 });

  // A moved start date moves the anchor, whatever anchor the request carries.
  const moved = addDays(f1, 4);
  await ok(owner, "update-expense", { expenseId: plan.id, updates: {
    date: moved, is_recurring: true, recurrence_rule: appRule(f1),
  } });
  assert.deepEqual(await anchorState(plan.id), { date: moved, anchor: moved, cents: 3500 });

  // A date-only edit (no rule) moves the anchor too, keeping the rest of the rule.
  const later = addDays(f1, 6);
  await ok(owner, "update-expense", { expenseId: plan.id, updates: { date: later } });
  assert.deepEqual(await anchorState(plan.id), { date: later, anchor: later, cents: 3500 });
  assert.deepEqual((await template(owner, plan.id)).recurrence_rule.frequency, "monthly");
  assert.deepEqual((await slotTerms(owner, plan.id, f1, f3)).map(([day]) => day), [later, addDays(f2, 6)]);
});

// Production 6.0.0 (20261220091000): a template edit whose recurrence_rule had
// no excluded_dates (6.0.0 and web editors, update-expense, Space patches)
// replaced the stored list. Skipped slots and payments that differ from the
// template (another date or amount, or a split with its own group) were then
// projected again next to the payment: a double count in Pockets.
const excludedDates = async (caller, seriesId) =>
  [...((await template(caller, seriesId)).recurrence_rule.excluded_dates ?? [])].sort();
// The read wallets-overview and month reviews use for dated series: [date, amount].
const projectedRpc = async (caller, seriesId, start, endExclusive, householdId = null) =>
  unwrap(await caller.client.rpc("get_projected_scoped_recurring_expenses_v1", {
    p_user_id: caller.id, p_scope: householdId ? "household" : "personal", p_household_id: householdId,
    p_currency: "EUR", p_range_start: start, p_range_end: addDays(endExclusive, -1),
  })).filter(({ recurring_id }) => recurring_id === seriesId)
    .map(({ date, amount_cents }) => [date, Number(amount_cents)])
    .sort(([a], [b]) => a.localeCompare(b));

test("regression: a personal template edit without excluded_dates (\"update-expense\") keeps skipped and differently paid slots unprojected; undo and re-confirm still work", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const [s0, s1, s2, f1] = [-2, -1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const bill = await series(owner, { anchor: s0, amount: 30, category: "utilities" });
  await ok(owner, "skip-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: s0 });
  // Paid two days late and for more: no projected row matches the payment exactly.
  await ok(owner, "confirm-recurring-occurrence", confirmation(bill.id, s1, { amount: 31, paidDate: addDays(s1, 2) }));
  assert.deepEqual(await excludedDates(owner, bill.id), [s0, s1]);
  const history = await recordedHistory(bill.id);

  // The app 6.0.0 shape: an amount edit with a rebuilt rule and no excluded_dates.
  await ok(owner, "update-expense", { expenseId: bill.id, updates: {
    amount_cents: 3500, date: s0, is_recurring: true, recurrence_rule: appRule(s0),
  } });
  assert.deepEqual(await excludedDates(owner, bill.id), [s0, s1], "the stored list is kept");
  assert.deepEqual(await recordedHistory(bill.id), history, "payments and ledger rows are unchanged");
  const expected = [[s2, 3000, "EUR", "utilities"], [f1, 3500, "EUR", "utilities"]];
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end), expected);
  assert.deepEqual(await projectedRpc(owner, bill.id, s0, end), [[s2, 3000], [f1, 3500]]);
  assert.deepEqual((await dueSlots(owner, bill.id)).map(([day, status]) => [day, status]),
    [[s2, "pending"], [s1, "confirmed"], [s0, "skipped"]]);

  // An explicit empty or stale list cannot drop a slot the ledger records.
  for (const excluded_dates of [[], [s0]]) {
    await ok(owner, "update-expense", { expenseId: bill.id, updates: {
      date: s0, is_recurring: true, recurrence_rule: appRule(s0, { excluded_dates }),
    } });
    assert.deepEqual(await excludedDates(owner, bill.id), [s0, s1], JSON.stringify(excluded_dates));
    assert.deepEqual(await slotTerms(owner, bill.id, s0, end), expected, JSON.stringify(excluded_dates));
  }

  // Undo projects the slot again on its own terms; recording it again hides it.
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: s1 });
  assert.deepEqual(await excludedDates(owner, bill.id), [s0]);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end), [[s1, 3000, "EUR", "utilities"], ...expected]);
  assert.deepEqual(await projectedRpc(owner, bill.id, s0, end), [[s1, 3000], [s2, 3000], [f1, 3500]]);
  await ok(owner, "confirm-recurring-occurrence", confirmation(bill.id, s1, {
    amount: 32, paidDate: addDays(s1, 3), expectedTerms: { amount_cents: 3000, currency: "EUR", account_id: null },
  }));
  assert.deepEqual(await excludedDates(owner, bill.id), [s0, s1]);
  assert.deepEqual(await slotTerms(owner, bill.id, s0, end), expected);
  assert.deepEqual(await projectedRpc(owner, bill.id, s0, end), [[s2, 3000], [f1, 3500]]);
});

test("regression: a Shared Space template edit without excluded_dates (\"update-expense\") keeps skipped and split-paid slots unprojected for every member", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [s0, s1, s2, f1] = [-2, -1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const rent = await series(owner, { anchor: s0, amount: 30, householdId, category: "housing" });
  await ok(owner, "skip-recurring-occurrence", { recurringId: rent.id, scheduledOccurrenceDate: s0 });
  // The split payment has its own split group, so it never matches the template exactly.
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s1, { amount: 30, customSplits: split }))).data;
  const paidLines = async () => await sqlJson(`select user_id, amount_cents::int as cents, is_settled
    from public.expense_split_lines where split_group_id = ${literal(paid.split_group_id)} order by user_id`);
  const history = { recorded: await recordedHistory(rent.id), lines: await paidLines() };

  await ok(owner, "update-expense", { expenseId: rent.id, updates: {
    amount_cents: 4000, date: s0, is_recurring: true, recurrence_rule: appRule(s0),
  } });
  assert.deepEqual(await excludedDates(owner, rent.id), [s0, s1], "the stored list is kept");
  assert.deepEqual({ recorded: await recordedHistory(rent.id), lines: await paidLines() }, history,
    "the payment, its split and the ledger are unchanged");
  const expected = [[s2, 3000, "EUR", "housing"], [f1, 4000, "EUR", "housing"]];
  for (const caller of [owner, member]) {
    assert.deepEqual(await slotTerms(caller, rent.id, s0, end, { householdId }), expected);
    assert.deepEqual((await dueSlots(caller, rent.id)).map(([day, status]) => [day, status]),
      [[s2, "pending"], [s1, "confirmed"], [s0, "skipped"]]);
  }
  assert.deepEqual(await projectedRpc(owner, rent.id, s0, end, householdId), [[s2, 3000], [f1, 4000]]);

  // Undo by the member who paid projects the slot again; recording it again hides it.
  await ok(member, "unconfirm-recurring-occurrence", { recurringId: rent.id, scheduledOccurrenceDate: s1 });
  assert.deepEqual(await excludedDates(owner, rent.id), [s0]);
  assert.deepEqual(await slotTerms(member, rent.id, s0, end, { householdId }), [[s1, 3000, "EUR", "housing"], ...expected]);
  await ok(member, "confirm-recurring-occurrence", confirmation(rent.id, s1, {
    amount: 30, customSplits: split, expectedTerms: { amount_cents: 3000, currency: "EUR", account_id: null },
  }));
  assert.deepEqual(await excludedDates(owner, rent.id), [s0, s1]);
  assert.deepEqual(await slotTerms(owner, rent.id, s0, end, { householdId }), expected);
});

test("regression: slots the ledger records but a pre-fix edit dropped from excluded_dates are not projected, and the next edit restores them", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const [s0, s1, f1] = [-1, 0, 1].map(firstOfMonth);
  const end = addDays(f1, 1);
  const gym = await series(owner, { anchor: s0, amount: 20, category: "health" });
  await ok(owner, "confirm-recurring-occurrence", confirmation(gym.id, s0, { amount: 21 }));
  await ok(owner, "skip-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: s1 });
  // The state a 6.0.0 edit left before 20261220091000. The guard now keeps the
  // list, so the fixture writes it with triggers off (disposable database only).
  await sql(`begin;
    set local session_replication_role = replica;
    update public.expenses set recurrence_rule = recurrence_rule - 'excluded_dates' where id = ${literal(gym.id)};
    commit;`);
  assert.deepEqual(await excludedDates(owner, gym.id), []);
  // The ledger alone keeps both slots out of the projection.
  assert.deepEqual(await slotTerms(owner, gym.id, s0, end), [[f1, 2000, "EUR", "health"]]);
  assert.deepEqual(await projectedRpc(owner, gym.id, s0, end), [[f1, 2000]]);
  // Any later write through the series guard, here a name-only edit, restores them.
  await ok(owner, "update-expense", { expenseId: gym.id, updates: { raw_text: "Synthetic renamed gym" } });
  assert.deepEqual(await excludedDates(owner, gym.id), [s0, s1]);
  assert.deepEqual(await slotTerms(owner, gym.id, s0, end), [[f1, 2000, "EUR", "health"]]);
});

test("contracts: the chat bots' internal key may only stop a series (\"recurring-lifecycle\"), with the app's checks", { timeout: 180_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const bot = { headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } };
  const owner = await actor();
  const outsider = await actor();
  // A schedule with due slots has history: the bot's delete is refused.
  const rent = await series(owner, { anchor: addDays(today(), -70), frequency: "monthly", amount: 12 });
  assert.equal((await refused(null, "delete-recurring-template", { recurringId: rent.id, userId: owner.id }, 403, bot)).code,
    "RECURRING_HAS_HISTORY");

  // Only stop, and only for the user the bot names.
  for (const operation of ["replace", "completeReminder", "editReminder", "undoReminder"]) {
    assert.equal((await refused(null, "recurring-lifecycle", { operation, recurringId: rent.id, userId: owner.id }, 401, bot)).code,
      "UNAUTHORIZED");
  }
  assert.equal((await refused(null, "recurring-lifecycle", { operation: "stop", recurringId: rent.id }, 401, bot)).code,
    "UNAUTHORIZED");
  // The database authorizes the named user as for the app.
  assert.equal((await refused(null, "recurring-lifecycle", { operation: "stop", recurringId: rent.id, userId: outsider.id }, 403, bot)).code,
    "OCCURRENCE_UNAUTHORIZED");
  // A signed-in app still acts only for its own user.
  assert.equal((await refused(outsider, "recurring-lifecycle", { operation: "stop", recurringId: rent.id, userId: owner.id }, 403)).code,
    "OCCURRENCE_UNAUTHORIZED");
  assert.equal((await template(owner, rent.id)).recurrence_rule.stopped_at, undefined);

  const stopped = (await ok(null, "recurring-lifecycle", { operation: "stop", recurringId: rent.id, userId: owner.id }, bot)).data;
  assert.equal(stopped.stopped, true);
  const stored = await template(owner, rent.id);
  assert(stored.recurrence_rule.stopped_at);
  assert.equal(stored.deleted_at, null);
  // A replay changes nothing; the app sees the same stopped schedule.
  const replay = (await ok(null, "recurring-lifecycle", { operation: "stop", recurringId: rent.id, userId: owner.id }, bot)).data;
  assert.deepEqual(replay.recurrence_rule, stored.recurrence_rule);
  assert.deepEqual((await ok(owner, "recurring-lifecycle", { operation: "stop", recurringId: rent.id })).data.recurrence_rule,
    stored.recurrence_rule);
});

test("contracts: only its creator, the Space owner or a Space admin stops, replaces, edits or deletes another member's series (\"recurring-lifecycle\", \"delete-recurring-template\", \"update-expense\"); members still record its payments", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const member = await actor();
  const creator = await actor();
  const householdId = await sharedSpace(owner, [member, creator]);
  const invite = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "admin" });
  assert.equal((await ok(admin, "households-accept-invite", { token: invite.token })).success, true);

  const due = addDays(today(), -70);
  const bill = await series(creator, { anchor: due, amount: 40, householdId, category: "utilities" });
  const gym = await series(creator, { anchor: due, amount: 20, householdId, category: "fitness" });
  const phone = await series(creator, { anchor: due, amount: 15, householdId, category: "utilities" });
  const later = (days) => series(creator, { anchor: addDays(today(), days), amount: 9, householdId });
  const [fresh, own] = [await later(20), await later(21)];
  const before = await template(owner, bill.id);
  const bot = { headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } };

  // A plain member: every series-level change is refused, through every path.
  // The lifecycle endpoint answers under the OCCURRENCE_ prefix, which
  // installed apps treat as final for its durable writes.
  const roleRefused = async (fn, body, code = "SPACE_ROLE_REQUIRED") =>
    assert.equal((await refused(member, fn, body, 403)).code, code, `${fn} ${JSON.stringify(body)}`);
  await roleRefused("recurring-lifecycle", { operation: "stop", recurringId: bill.id }, "OCCURRENCE_SPACE_ROLE_REQUIRED");
  await roleRefused("recurring-lifecycle", { operation: "replace", recurringId: bill.id, replacementId: randomUUID(),
    startDate: addDays(today(), 1), frequency: "weekly", interval: 1 }, "OCCURRENCE_SPACE_ROLE_REQUIRED");
  await roleRefused("delete-recurring-template", { recurringId: bill.id });
  await roleRefused("delete-recurring-template", { recurringId: fresh.id });
  await roleRefused("update-expense", { expenseId: bill.id, updates: { amount_cents: 1 } });
  assert.equal((await refused(null, "recurring-lifecycle", { operation: "stop", recurringId: bill.id, userId: member.id }, 403, bot)).code,
    "OCCURRENCE_SPACE_ROLE_REQUIRED", "the chat bots act with the member's rights");
  assert.deepEqual(await template(owner, bill.id), before, "a refused change changes nothing");
  assert.equal((await template(owner, fresh.id)).deleted_at, null);

  // ... but still records the series' due payments.
  const [first, second] = (await slots(member, bill.id)).map(({ scheduled_occurrence_date }) => scheduled_occurrence_date).sort();
  assert.equal(first, due);
  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(bill.id, first, { amount: 40 }))).data;
  assert.equal(paid.occurrence.confirmed_by_user_id, member.id);
  await ok(member, "skip-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: second });
  await ok(member, "unconfirm-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: first });

  // Its creator, an admin and the owner may.
  await ok(creator, "update-expense", { expenseId: bill.id, updates: { amount_cents: 4100 } });
  await ok(admin, "update-expense", { expenseId: bill.id, updates: { category: "housing" } });
  assert.deepEqual([Number((await template(owner, bill.id)).amount_cents), (await template(owner, bill.id)).category], [4100, "housing"]);
  for (const [who, id] of [[admin, bill.id], [owner, gym.id], [creator, phone.id]]) {
    assert.equal((await ok(who, "recurring-lifecycle", { operation: "stop", recurringId: id })).data.stopped, true);
    assert((await template(owner, id)).recurrence_rule.stopped_at);
  }
  // A retry of a stop that already happened (a lost reply) writes nothing and
  // succeeds before the role is checked.
  const stoppedBill = await template(owner, bill.id);
  const stamp = async () => (await sqlJson(`select updated_at from public.expenses where id = ${literal(bill.id)}`))[0].updated_at;
  const stoppedAt = await stamp();
  for (const who of [admin, member]) {
    const replay = (await ok(who, "recurring-lifecycle", { operation: "stop", recurringId: bill.id })).data;
    assert.deepEqual([replay.stopped, replay.recurrence_rule], [true, stoppedBill.recurrence_rule]);
  }
  assert.deepEqual(await template(owner, bill.id), stoppedBill);
  assert.equal(await stamp(), stoppedAt, "nothing was written");
  for (const [who, id] of [[owner, fresh.id], [creator, own.id]]) {
    assert.equal((await ok(who, "delete-recurring-template", { recurringId: id })).deleted, true);
    // A deleted row is hidden from every client ("Deleted transactions are
    // hidden"), so the deletion is read from the database.
    assert.deepEqual(await sqlJson(`select deleted_at is not null as deleted, deleted_reason from public.expenses
      where id = ${literal(id)}`), [{ deleted: true, deleted_reason: "user_deleted" }]);
  }

  // A demoted admin loses the right.
  const adminMembership = unwrap(await owner.client.from("household_members").select("id")
    .eq("household_id", householdId).eq("user_id", admin.id).single()).id;
  unwrap(await owner.client.from("household_members").update({ role: "member" }).eq("id", adminMembership).select("id"));
  const left = await later(22);
  assert.equal((await refused(admin, "delete-recurring-template", { recurringId: left.id }, 403)).code, "SPACE_ROLE_REQUIRED");
});

test("contracts: a member records and edits another member's payments, but a new future amount (\"confirm-recurring-occurrence\", \"save-recurring-occurrence-override\", \"update-recurring-occurrence\") needs its creator, the Space owner or a Space admin", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const creator = await actor();
  const householdId = await sharedSpace(owner, [member, creator]);
  // Unsplit series: a new future amount on a split Space template fails for
  // every caller (the template split owns its amount), a separate defect.
  await sql(`update public.households set ai_use_default_split = false where id = ${literal(householdId)}`);
  const due = addDays(today(), -70);
  const bill = await series(creator, { anchor: due, amount: 40, householdId, category: "utilities" });
  const gym = await series(creator, { anchor: due, amount: 20, householdId, category: "fitness" });
  assert.deepEqual(await sqlJson(`select split_group_id from public.expenses where id in (${literal(bill.id)}, ${literal(gym.id)})`),
    [{ split_group_id: null }, { split_group_id: null }]);
  const [first] = (await slots(member, bill.id)).map(({ scheduled_occurrence_date }) => scheduled_occurrence_date).sort();
  assert.equal(first, due);
  const recorded = async (id) => (await ledger(creator, id)).map(({ scheduled_occurrence_date, status, amount_cents }) =>
    [scheduled_occurrence_date, status, Number(amount_cents)]);
  const amount = async (id) => Number((await template(creator, id)).amount_cents);

  // The whole request is refused: no payment is recorded, the series keeps its amount.
  for (const fn of ["confirm-recurring-occurrence", "save-recurring-occurrence-override"]) {
    assert.equal((await refused(member, fn, confirmation(bill.id, first, { amount: 45, updateFutureAmount: true }), 403)).code,
      "OCCURRENCE_SPACE_ROLE_REQUIRED", fn);
  }
  assert.deepEqual(await recorded(bill.id), []);
  assert.deepEqual(await actuals(creator, bill.id), []);
  assert.equal(await amount(bill.id), 4000);

  // The payment alone, with its own amount, is the member's to record and edit.
  const paid = (await ok(member, "confirm-recurring-occurrence", confirmation(bill.id, first, { amount: 45 }))).data;
  assert.equal(paid.occurrence.confirmed_by_user_id, member.id);
  const edit = { recurringId: bill.id, scheduledOccurrenceDate: first, amount: 46 };
  assert.equal((await refused(member, "update-recurring-occurrence", { ...edit, updateFutureAmount: true }, 403)).code,
    "OCCURRENCE_SPACE_ROLE_REQUIRED");
  assert.deepEqual(await recorded(bill.id), [[first, "confirmed", 4500]], "a refused edit changes nothing");
  await ok(member, "update-recurring-occurrence", edit);
  assert.deepEqual(await recorded(bill.id), [[first, "confirmed", 4600]]);
  assert.equal(await amount(bill.id), 4000, "the series keeps its amount");

  // Its creator and the Space owner may move the future amount.
  await ok(creator, "update-recurring-occurrence", { ...edit, amount: 47, updateFutureAmount: true });
  assert.equal(await amount(bill.id), 4700);
  await ok(owner, "confirm-recurring-occurrence", confirmation(gym.id, due, { amount: 25, updateFutureAmount: true }));
  assert.equal(await amount(gym.id), 2500);
});

// The split of a Space series template: its lines by member (cents, then the
// percentage and shares they keep), checked to add up.
const templateSplit = async (id) => {
  const [row] = await sqlJson(`select t.amount_cents, t.split_group_id, g.split_type::text as split_type, g.total_amount_cents,
      g.payer_user_id, exists (select 1 from public.household_settlement_finalized_split_groups finalized
        where finalized.split_group_id = g.id) as finalized,
      (select json_object_agg(line.user_id, json_build_array(line.amount_cents, line.percentage, line.shares))
        from public.expense_split_lines line where line.split_group_id = g.id) as lines
    from public.expenses t join public.expense_split_groups g on g.id = t.split_group_id where t.id = ${literal(id)}`);
  assert(row, "the series is split");
  const lines = Object.fromEntries(Object.entries(row.lines).map(([user, [cents]]) => [user, Number(cents)]));
  const weights = Object.fromEntries(Object.entries(row.lines).map(([user, [, percentage, shares]]) =>
    [user, [percentage == null ? null : Number(percentage), shares]]));
  assert.equal(Object.values(lines).reduce((sum, cents) => sum + cents, 0), Number(row.total_amount_cents), "the lines add up");
  return { amount: Number(row.amount_cents), group: row.split_group_id, type: row.split_type, total: Number(row.total_amount_cents),
    payer: row.payer_user_id, finalized: row.finalized, lines, weights };
};
const centsOf = (people, lines) => people.map(({ id }) => lines[id]);
const paymentsOf = async (who, id) => (await ledger(who, id)).map(({ status, amount_cents }) => [status, Number(amount_cents)]);
const seriesTerms = (id) => sqlJson(`select through_date::text, terms from public.recurring_series_terms
  where series_id = ${literal(id)} order by through_date`);

test("contracts: a new future amount on a split Space series (\"update-recurring-occurrence\", \"confirm-recurring-occurrence\") re-splits it like the series editor; members are still refused", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const creator = await actor();
  const leaver = await actor();
  const householdId = await sharedSpace(owner, [member, creator, leaver]);
  const due = addDays(today(), -70);
  const everyone = [owner, member, creator, leaver];
  const custom = (cents) => ({ splitType: "amount",
    memberSplits: everyone.map((who, index) => ({ userId: who.id, amount: cents[index] / 100 })) });

  // Equal split: a member may record and edit the payment but not move the
  // future amount; its creator moves it and the split follows, odd cents
  // where the series editor ("update-expense") puts them.
  const rent = await series(creator, { anchor: due, amount: 30, householdId, category: "housing" });
  const rentTwin = await series(creator, { anchor: due, amount: 30, householdId, category: "housing" });
  const rentBefore = await templateSplit(rent.id);
  assert.deepEqual([rentBefore.type, rentBefore.total, centsOf(everyone, rentBefore.lines)],
    ["equal", 3000, [750, 750, 750, 750]]);
  await ok(creator, "confirm-recurring-occurrence", confirmation(rent.id, due, { amount: 30 }));
  const edit = { recurringId: rent.id, scheduledOccurrenceDate: due, amount: 30.03, updateFutureAmount: true };
  assert.equal((await refused(member, "update-recurring-occurrence", edit, 403)).code, "OCCURRENCE_SPACE_ROLE_REQUIRED");
  assert.deepEqual(await templateSplit(rent.id), rentBefore, "a refused request changes nothing");
  await ok(creator, "update-recurring-occurrence", edit);
  await ok(creator, "update-expense", { expenseId: rentTwin.id, updates: { amount_cents: 3003 } });
  const rentAfter = await templateSplit(rent.id);
  assert.deepEqual([rentAfter.amount, rentAfter.group, rentAfter.type, rentAfter.total, rentAfter.payer, rentAfter.finalized],
    [3003, rentBefore.group, "equal", 3003, creator.id, rentBefore.finalized]);
  assert.deepEqual(Object.values(rentAfter.lines).sort(), [750, 751, 751, 751], "whole cents, largest remainder");
  assert.deepEqual(centsOf(everyone, rentAfter.lines), centsOf(everyone, (await templateSplit(rentTwin.id)).lines),
    "the odd cents go to the same members as in the series editor");
  assert.deepEqual(await paymentsOf(creator, rent.id), [["confirmed", 3003]]);

  // Custom amounts: re-allocated in proportion to the current lines, exactly
  // as the series editor does for an amount-only edit. Confirming in two
  // writes (the paid slot, then the split amount) records the same dated
  // terms as an unsplit series confirmed in one.
  const cents = [2500, 1000, 500, 0];
  const gym = await series(creator, { anchor: due, amount: 40, householdId, category: "fitness", customSplits: custom(cents) });
  const twin = await series(creator, { anchor: due, amount: 40, householdId, category: "fitness", customSplits: custom(cents) });
  const solo = await series(creator, { anchor: due, amount: 40, category: "fitness" });
  const latestDue = (await slots(creator, gym.id)).map(({ scheduled_occurrence_date }) => scheduled_occurrence_date).sort().at(-1);
  const gymBefore = await templateSplit(gym.id);
  assert.deepEqual([gymBefore.type, centsOf(everyone, gymBefore.lines)], ["amount", cents]);
  assert.equal((await refused(member, "confirm-recurring-occurrence",
    confirmation(gym.id, due, { amount: 47.3, updateFutureAmount: true }), 403)).code, "OCCURRENCE_SPACE_ROLE_REQUIRED");
  assert.deepEqual(await ledger(creator, gym.id), []);
  await ok(owner, "confirm-recurring-occurrence", confirmation(gym.id, due, { amount: 47.3, updateFutureAmount: true }));
  await ok(creator, "update-expense", { expenseId: twin.id, updates: { amount_cents: 4730 } });
  await ok(creator, "confirm-recurring-occurrence", confirmation(solo.id, due, { amount: 47.3, updateFutureAmount: true }));
  const gymAfter = await templateSplit(gym.id);
  assert.deepEqual([gymAfter.amount, gymAfter.group, gymAfter.type, gymAfter.total], [4730, gymBefore.group, "amount", 4730]);
  assert.deepEqual(centsOf(everyone, gymAfter.lines), [2956, 1183, 591, 0]);
  assert.deepEqual(centsOf(everyone, gymAfter.lines), centsOf(everyone, (await templateSplit(twin.id)).lines),
    "the same split as the series editor");
  assert.deepEqual(await paymentsOf(creator, gym.id), [["confirmed", 4730]]);
  const [gymTerms, soloTerms] = [await seriesTerms(gym.id), await seriesTerms(solo.id)];
  assert.deepEqual(gymTerms.map(({ through_date, terms }) => [through_date, Number(terms.amount_cents)]), [[latestDue, 4000]],
    "slots already due keep the previous amount");
  assert.equal(gymTerms[0].terms.recurrence_rule.excluded_dates, undefined);
  assert.deepEqual(gymTerms.map(({ through_date, terms }) => [through_date, terms.recurrence_rule]),
    soloTerms.map(({ through_date, terms }) => [through_date, terms.recurrence_rule]));
  const ruleAfter = async (who, id) => {
    const { has_dated_terms, excluded_dates } = (await template(who, id)).recurrence_rule;
    return { has_dated_terms, excluded_dates };
  };
  assert.deepEqual(await ruleAfter(creator, gym.id), { has_dated_terms: true, excluded_dates: [due] });
  assert.deepEqual(await ruleAfter(creator, gym.id), await ruleAfter(creator, solo.id));

  // A member who left: their share goes to the others in their proportions, and
  // a new future amount follows that split (20261226032000).
  const water = await series(creator, { anchor: due, amount: 20, householdId, category: "utilities" });
  const waterTwin = await series(creator, { anchor: due, amount: 20, householdId, category: "utilities" });
  const phone = await series(creator, { anchor: due, amount: 20, householdId, category: "utilities", payerUserId: leaver.id });
  const heating = await series(creator, { anchor: due, amount: 40, householdId, category: "utilities", customSplits: custom([1600, 800, 800, 800]) });
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", leaver.id));
  const staying = [owner, member, creator];
  const waterLeft = await templateSplit(water.id);
  assert.deepEqual([Object.values(waterLeft.lines).sort(), waterLeft.lines[leaver.id]], [[666, 667, 667], undefined]);
  assert.deepEqual(centsOf(staying, (await templateSplit(heating.id)).lines), [2000, 1000, 1000]);
  await ok(creator, "confirm-recurring-occurrence", confirmation(water.id, due, { amount: 20.02, updateFutureAmount: true }));
  await ok(creator, "update-expense", { expenseId: waterTwin.id, updates: { amount_cents: 2002 } });
  const waterAfter = await templateSplit(water.id);
  assert.equal(waterAfter.total, 2002);
  assert.deepEqual(Object.values(waterAfter.lines).sort(), [667, 667, 668]);
  assert.deepEqual(centsOf(staying, waterAfter.lines), centsOf(staying, (await templateSplit(waterTwin.id)).lines));

  // The payer left: the series has none, also after an amount edit, and
  // whoever confirms a payment paid it, even when the request (queued before
  // the leave) still names the former member and their share.
  assert.equal((await templateSplit(phone.id)).payer, null);
  await ok(creator, "update-expense", { expenseId: phone.id, updates: { amount_cents: 2100 } });
  assert.equal((await templateSplit(phone.id)).payer, null);
  const queued = (await ok(member, "confirm-recurring-occurrence", confirmation(phone.id, due, {
    amount: 40, payerUserId: leaver.id, customSplits: custom([1600, 800, 800, 800]),
  }))).data;
  const [paidGroup] = await sqlJson(`select payer_user_id from public.expense_split_groups where id = ${literal(queued.split_group_id)}`);
  assert.equal(paidGroup.payer_user_id, member.id);
  assert.deepEqual((await groupLines(queued.split_group_id)).map(({ cents }) => cents), [1000, 1000, 2000]);
  assert.deepEqual(await paymentsOf(creator, phone.id), [["confirmed", 4000]]);
});

test("contracts: a new future amount keeps percentage and shares splits like the series editor and refuses a settled split (\"confirm-recurring-occurrence\", \"update-recurring-occurrence\")", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const creator = await actor();
  const fourth = await actor();
  const people = [owner, member, creator, fourth];
  const householdId = await sharedSpace(owner, [member, creator, fourth]);
  const due = addDays(today(), -70);
  const splitBy = (splitType, key, values) => ({ splitType,
    memberSplits: people.map((who, index) => ({ userId: who.id, [key]: values[index] })) });
  const bill = (amount, customSplits) => series(creator, { anchor: due, amount, householdId, category: "utilities", customSplits });

  // Percentages are kept and weigh the new total.
  const percent = splitBy("percentage", "percentage", [50, 25, 15, 10]);
  const [stream, streamTwin] = [await bill(20, percent), await bill(20, percent)];
  assert.deepEqual(centsOf(people, (await templateSplit(stream.id)).lines), [1000, 500, 300, 200]);
  await ok(creator, "confirm-recurring-occurrence", confirmation(stream.id, due, { amount: 20.01, updateFutureAmount: true }));
  await ok(creator, "update-expense", { expenseId: streamTwin.id, updates: { amount_cents: 2001 } });
  const streamAfter = await templateSplit(stream.id);
  assert.deepEqual([streamAfter.type, streamAfter.total, centsOf(people, streamAfter.lines)],
    ["percentage", 2001, [1001, 500, 300, 200]]);
  assert.deepEqual(centsOf(people, streamAfter.weights).map(([percentage]) => percentage), [50, 25, 15, 10]);
  const streamEditor = await templateSplit(streamTwin.id);
  assert.deepEqual([streamAfter.lines, streamAfter.weights], [streamEditor.lines, streamEditor.weights]);

  // Shares are kept and weigh the new total (here through an edited payment).
  const shared = splitBy("shares", "shares", [3, 2, 2, 1]);
  const [car, carTwin] = [await bill(16, shared), await bill(16, shared)];
  assert.deepEqual(centsOf(people, (await templateSplit(car.id)).lines), [600, 400, 400, 200]);
  await ok(creator, "confirm-recurring-occurrence", confirmation(car.id, due, { amount: 16 }));
  await ok(creator, "update-recurring-occurrence",
    { recurringId: car.id, scheduledOccurrenceDate: due, amount: 16.01, updateFutureAmount: true });
  await ok(creator, "update-expense", { expenseId: carTwin.id, updates: { amount_cents: 1601 } });
  const carAfter = await templateSplit(car.id);
  assert.deepEqual([carAfter.type, carAfter.total, centsOf(people, carAfter.lines)], ["shares", 1601, [601, 400, 400, 200]]);
  assert.deepEqual(centsOf(people, carAfter.weights).map(([, count]) => count), [3, 2, 2, 1]);
  const carEditor = await templateSplit(carTwin.id);
  assert.deepEqual([carAfter.lines, carAfter.weights], [carEditor.lines, carEditor.weights]);

  // A settled line: the series editor refuses to re-split it, so a new future
  // amount is refused finally with nothing written.
  const insurance = await bill(40);
  const settled = await templateSplit(insurance.id);
  await sql(`begin;
    select set_config('moneko.settlement_split_write_expense_id', ${literal(insurance.id)}, true);
    update public.expense_split_lines set is_settled = true, settled_at = now()
    where split_group_id = ${literal(settled.group)} and user_id = ${literal(member.id)};
    commit;`);
  const before = await templateSplit(insurance.id);
  // The series editor refuses it finally too (400 VALIDATION_ERROR, which
  // released apps cancel a queued edit on).
  assert.deepEqual(await refused(creator, "update-expense", { expenseId: insurance.id, updates: { amount_cents: 4400 } }, 400),
    { success: false, error: "Cannot change splits after any lines have been settled", code: "VALIDATION_ERROR",
      reason: "SPLIT_LINES_SETTLED" });
  assert.deepEqual(await templateSplit(insurance.id), before);
  assert.equal((await refused(owner, "confirm-recurring-occurrence",
    confirmation(insurance.id, due, { amount: 44, updateFutureAmount: true }), 400)).code, "OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED");
  assert.deepEqual(await ledger(creator, insurance.id), []);
  assert.deepEqual(await templateSplit(insurance.id), before);
  assert.equal(Number((await template(creator, insurance.id)).amount_cents), 4000);
});

test("regression: a split series line settled after the series editor read the split stays settled; the split write refuses (\"update-expense\")", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const insurance = await series(owner, { anchor: addDays(today(), -70), amount: 40, householdId, category: "insurance" });
  const split = await templateSplit(insurance.id);
  assert.deepEqual([split.type, split.lines[owner.id], split.lines[member.id]], ["equal", 2000, 2000]);
  // The series editor read the split (nothing settled) and re-split it for
  // 44.00; then a line is settled before its write commits.
  const lines = [owner, member].map(({ id }) => ({ user_id: id, amount_cents: 2200, percentage: null, shares: null }));
  await sql(`begin;
    select set_config('moneko.settlement_split_write_expense_id', ${literal(insurance.id)}, true);
    update public.expense_split_lines set is_settled = true, settled_at = now()
    where split_group_id = ${literal(split.group)} and user_id = ${literal(member.id)};
    commit;`);
  const settled = await templateSplit(insurance.id);
  const write = sql(`begin;
    select set_config('request.jwt.claim.role', 'service_role', true);
    select public.households_commit_recurring_template_split_v1(
      ${literal(owner.id)}, ${literal(insurance.id)}, ${literal(split.group)}, ${literal(householdId)},
      ${literal(split.payer)}, 'equal', 'EUR', 4400, null, ${literal(JSON.stringify(lines))}::jsonb,
      '{"amount_cents": 4000, "currency": "EUR"}'::jsonb, null, '{}'::jsonb);
    commit;`);
  await assert.rejects(write, (error) => String(error.stderr).includes("settlement_split_group_with_settled_lines_is_immutable"));
  const [line] = await sqlJson(`select is_settled, settled_at is not null as has_settled_at from public.expense_split_lines
    where split_group_id = ${literal(split.group)} and user_id = ${literal(member.id)}`);
  assert.deepEqual(line, { is_settled: true, has_settled_at: true }, "the settled line stays settled");
  assert.deepEqual(await templateSplit(insurance.id), settled);
  assert.equal(Number((await template(owner, insurance.id)).amount_cents), 4000);
  // update-expense answers that refusal, and a fresh edit, with the same final 400.
  assert.equal((await refused(owner, "update-expense", { expenseId: insurance.id, updates: { amount_cents: 4400 } }, 400)).code,
    "VALIDATION_ERROR");
  assert.deepEqual(await templateSplit(insurance.id), settled);
});

// Owner decision OD14 (2026-12-22, 20261222165000): a deleted payment leaves
// its slot unpaid again, in the same transaction, whoever deletes it.
const slotRow = async (seriesId, day) => (await sqlJson(`select status, confirmation_source, actual_transaction_id,
    split_group_id, paid_date, amount_cents, currency, confirmed_at, confirmed_by_user_id, idempotency_key, request_fingerprint
  from public.recurring_occurrences where recurring_id = ${literal(seriesId)} and scheduled_occurrence_date = ${literal(day)}`))[0];
const unpaidRow = {
  status: "pending", confirmation_source: null, actual_transaction_id: null, split_group_id: null, paid_date: null,
  amount_cents: null, currency: null, confirmed_at: null, confirmed_by_user_id: null, idempotency_key: null,
  request_fingerprint: null,
};
const paymentRow = async (id) => (await sqlJson(`select parent_recurring_id, scheduled_occurrence_date, recurring_confirmed_at is not null as confirmed,
    deleted_at is not null as deleted from public.expenses where id = ${literal(id)}`))[0];

test("regression: deleting a recurring payment (\"delete-expense\") makes its slot unpaid on its own terms, reaches other devices, and stale queued commands stay harmless", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const cash = await wallet(owner, "Synthetic deleted payment wallet");
  const card = await wallet(owner, "Synthetic edited payment wallet");
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, accountId: cash.id });
  const february = confirmation(gym.id, "2026-02-10", { amount: 23, accountId: card.id, paidDate: "2026-02-12" });
  await ok(owner, "confirm-recurring-occurrence", february);
  const march = confirmation(gym.id, "2026-03-10", { amount: 20, accountId: cash.id });
  await ok(owner, "confirm-recurring-occurrence", march);
  // Every slot of this schedule is due, so this edit records their terms at 20.
  await ok(owner, "update-expense", { expenseId: gym.id, updates: { amount_cents: 9900 } });
  const terms = () => sqlJson(`select through_date, terms from public.recurring_series_terms where series_id = ${literal(gym.id)} order by 1`);
  const recordedTerms = await terms();
  assert.equal(recordedTerms.length, 1);
  assert.equal(await balance(owner, card.id), 7700);

  const pull = async (cursor) => unwrap(await owner.client.rpc("mobile_sync_pull_v1", { p_user_id: owner.id, p_cursor: cursor }));
  const { horizon } = await pull(0);
  const revision = async () => Number((await sqlJson(`select sync_revision from public.expenses where id = ${literal(gym.id)}`))[0].sync_revision);
  const revisionBefore = await revision();

  assert.equal((await ok(owner, "delete-expense", { expenseId: february.clientRecordId })).deletedCount, 1);
  assert.deepEqual(await slotRow(gym.id, "2026-02-10"), unpaidRow);
  assert.deepEqual(await excludedDates(owner, gym.id), ["2026-03-10"], "only the deleted payment's slot is due again");
  // Due again with the terms it fell due under, not the deleted payment's or the edited ones.
  assert.deepEqual(await projected(owner, gym.id, "2026-02-01", "2026-04-01"), [["2026-02-10", 2000, "groceries"]]);
  const listed = (await slots(owner, gym.id)).find(({ scheduled_occurrence_date }) => scheduled_occurrence_date === "2026-02-10");
  assert.deepEqual([listed.status, Number(listed.amount_cents), listed.effective_account_id, listed.actual_transaction_id],
    ["pending", 2000, cash.id, null]);
  assert.deepEqual(await terms(), recordedTerms, "the recorded terms are untouched");
  assert.equal(await balance(owner, card.id), 10_000);
  const spent = (await pocketRows(owner, "2026-02-01", "2026-03-01")).filter(({ is_projected }) => !is_projected);
  assert.deepEqual(spent, [], "an unpaid slot counts nowhere");

  // Another device pulls the removed payment and the changed series.
  const delta = await pull(horizon);
  assert.deepEqual(delta.removedTransactionIds, [february.clientRecordId]);
  assert.deepEqual(delta.transactions.map(({ id }) => id), [gym.id]);
  assert(await revision() > revisionBefore);

  // Commands queued elsewhere before the deletion arrived there.
  const slot = { recurringId: gym.id, scheduledOccurrenceDate: "2026-02-10" };
  assert.equal((await refused(owner, "unconfirm-recurring-occurrence", slot, 400)).code, "OCCURRENCE_NOT_CONFIRMED");
  assert.equal((await refused(owner, "update-recurring-occurrence", { ...slot, amount: 24 }, 400)).code, "OCCURRENCE_NOT_CONFIRMED");
  const seen = { expectedTerms: { amount_cents: 2000, currency: "EUR", account_id: cash.id } };
  assert.equal((await refused(owner, "confirm-recurring-occurrence", { ...february, ...seen }, 400)).code,
    "OCCURRENCE_DUPLICATE_RECORD", "a resent confirmation that names its record never revives the deleted payment");
  assert.deepEqual(await slotRow(gym.id, "2026-02-10"), unpaidRow);
  assert.deepEqual((await actuals(owner, gym.id)).map(({ id }) => id), [march.clientRecordId]);

  // Recorded again, then the first deletion is resent: the new payment stays.
  const again = confirmation(gym.id, "2026-02-10", { amount: 20, accountId: cash.id });
  await ok(owner, "confirm-recurring-occurrence", again);
  const resent = await ok(owner, "delete-expense", { expenseId: february.clientRecordId });
  assert.deepEqual([resent.success, resent.deletedCount, resent.alreadyDeletedCount], [true, 0, 1]);
  assert.equal((await slotRow(gym.id, "2026-02-10")).actual_transaction_id, again.clientRecordId);
  assert.deepEqual(await excludedDates(owner, gym.id), ["2026-02-10", "2026-03-10"]);

  // A batch deletes both payments of one series.
  assert.equal((await ok(owner, "delete-expense", { expenseIds: `${again.clientRecordId},${march.clientRecordId}` })).deletedCount, 2);
  assert.deepEqual([await slotRow(gym.id, "2026-02-10"), await slotRow(gym.id, "2026-03-10")], [unpaidRow, unpaidRow]);
  assert.deepEqual(await excludedDates(owner, gym.id), []);
  assert.equal(await balance(owner, cash.id), 10_000);

  // A slot skipped before it was paid is skipped again, exactly as after Undo.
  const january = { recurringId: gym.id, scheduledOccurrenceDate: "2026-01-10" };
  await ok(owner, "skip-recurring-occurrence", january);
  const late = confirmation(gym.id, "2026-01-10", { amount: 20, accountId: cash.id });
  await ok(owner, "confirm-recurring-occurrence", late);
  await ok(owner, "delete-expense", { expenseId: late.clientRecordId });
  assert.deepEqual(await slotRow(gym.id, "2026-01-10"), { ...unpaidRow, status: "skipped", confirmation_source: "user" });
  assert.deepEqual(await excludedDates(owner, gym.id), ["2026-01-10"]);

  // Recurring income follows the same rule.
  const salary = await series(owner, { endpoint: "save-income", anchor: "2026-01-20", end: "2026-02-20", amount: 100, category: "salary", accountId: cash.id });
  const pay = confirmation(salary.id, "2026-01-20", { amount: 100, accountId: cash.id });
  await ok(owner, "confirm-recurring-occurrence", pay);
  assert.equal(await balance(owner, cash.id), 20_000);
  await ok(owner, "delete-expense", { expenseId: pay.clientRecordId });
  assert.deepEqual(await slotRow(salary.id, "2026-01-20"), unpaidRow);
  assert.equal(await balance(owner, cash.id), 10_000);
});

test("regression: deleting a Shared Space recurring payment (\"delete-expense\") drops its split and makes the slot unpaid for every member; a settled one stays paid", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const utilities = await series(owner, { anchor: "2026-02-05", end: "2026-04-05", amount: 30, householdId });
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const paid = (await ok(member, "confirm-recurring-occurrence",
    confirmation(utilities.id, "2026-02-05", { amount: 30, customSplits: split }))).data;
  assert.equal((await refused(member, "delete-expense", { expenseId: paid.transaction.id }, 403)).code, "SPACE_ROLE_REQUIRED");
  assert.equal((await slotRow(utilities.id, "2026-02-05")).status, "confirmed", "a refused deletion changes nothing");

  await ok(owner, "delete-expense", { expenseId: paid.transaction.id });
  assert.deepEqual(await slotRow(utilities.id, "2026-02-05"), unpaidRow);
  assert.deepEqual(await sqlJson(`select id from public.expense_split_groups where id = ${literal(paid.split_group_id)}`), []);
  const listed = (await slots(member, utilities.id)).find(({ scheduled_occurrence_date }) => scheduled_occurrence_date === "2026-02-05");
  assert.equal(listed.status, "pending");

  // The slot key of the deleted payment does not block the next one.
  const again = (await ok(member, "confirm-recurring-occurrence",
    confirmation(utilities.id, "2026-02-05", { amount: 30, customSplits: split }))).data;
  const scope = { p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR" };
  const owed = unwrap(await owner.client.rpc("households_get_settlement_calculation_v3", scope));
  assert.equal(owed.net_cents, 1500, "only the live payment is owed");
  assert.equal(unwrap(await owner.client.rpc("households_settle_amount_and_notify_v2", {
    ...scope, p_mode: "to_member", p_amount_cents: 1500,
    p_expected_snapshot_token: owed.snapshot_token, p_client_mutation_id: randomUUID(),
  })).status, "applied");
  assert.equal((await refused(owner, "delete-expense", { expenseId: again.transaction.id }, 422)).code, "SETTLED_EXPENSE_LOCKED");
  assert.equal((await slotRow(utilities.id, "2026-02-05")).actual_transaction_id, again.transaction.id);
  assert.deepEqual(await excludedDates(owner, utilities.id), ["2026-02-05"]);
});

test("regression: wallet deletion (\"delete-wallet\"), a direct delete and a bank removal make the slot unpaid; a payment that comes back never leaves it both unpaid and paid", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const home = await wallet(owner, "Synthetic series wallet");
  const card = await wallet(owner, "Synthetic removed wallet");
  const rent = await series(owner, { anchor: "2026-01-15", end: "2026-04-15", amount: 40, accountId: home.id });
  const bound = await series(owner, { anchor: "2026-01-15", end: "2026-04-15", amount: 5, accountId: card.id });
  const pay = async (seriesId, day, overrides = {}) => {
    const request = confirmation(seriesId, day, { amount: 40, accountId: home.id, ...overrides });
    await ok(owner, "confirm-recurring-occurrence", request);
    return request.clientRecordId;
  };

  // A wallet takes its payments, and the series bound to it, along.
  await pay(rent.id, "2026-01-15", { accountId: card.id });
  await pay(bound.id, "2026-01-15", { amount: 5, accountId: card.id });
  const kept = await pay(rent.id, "2026-02-15");
  await ok(owner, "delete-wallet", { accountId: card.id, confirmDestructiveDelete: true });
  assert.deepEqual(await slotRow(rent.id, "2026-01-15"), unpaidRow);
  assert.deepEqual(await slotRow(bound.id, "2026-01-15"), unpaidRow);
  assert.equal((await slotRow(rent.id, "2026-02-15")).actual_transaction_id, kept);
  assert.deepEqual(await excludedDates(owner, rent.id), ["2026-02-15"]);

  // A signed-in client deleting the row itself (the web dashboard).
  const direct = await pay(rent.id, "2026-03-15");
  unwrap(await owner.client.from("expenses").delete().eq("id", direct));
  assert.equal(await paymentRow(direct), undefined);
  assert.deepEqual(await slotRow(rent.id, "2026-03-15"), unpaidRow);

  // Written as the bank sync writes them.
  const mark = (id, reason) => sql(`update public.expenses set deleted_at = now(), deleted_reason = ${literal(reason)} where id = ${literal(id)}`);
  const restore = (id) => sql(`update public.expenses set deleted_at = null, deleted_reason = null where id = ${literal(id)}`);

  // Disabling a bank account only hides its rows: the slot stays paid throughout.
  await mark(kept, "bank_account_inactive");
  assert.deepEqual([(await slotRow(rent.id, "2026-02-15")).status, await excludedDates(owner, rent.id)], ["confirmed", ["2026-02-15"]]);
  await restore(kept);
  assert.equal((await slotRow(rent.id, "2026-02-15")).actual_transaction_id, kept);

  // Removed by the bank, then reported again while the slot is still unpaid.
  await mark(kept, "provider_removed");
  assert.deepEqual(await slotRow(rent.id, "2026-02-15"), unpaidRow);
  await restore(kept);
  const back = await slotRow(rent.id, "2026-02-15");
  assert.deepEqual([back.status, back.actual_transaction_id, back.paid_date, Number(back.amount_cents), back.currency],
    ["confirmed", kept, "2026-02-15", 4000, "EUR"]);
  assert.deepEqual(await excludedDates(owner, rent.id), ["2026-02-15"]);

  // Reported again after the user recorded the slot anew: an ordinary transaction.
  await mark(kept, "provider_removed");
  const replacement = await pay(rent.id, "2026-02-15");
  await restore(kept);
  assert.deepEqual(await paymentRow(kept),
    { parent_recurring_id: null, scheduled_occurrence_date: null, confirmed: false, deleted: false });
  assert.equal((await slotRow(rent.id, "2026-02-15")).actual_transaction_id, replacement);

  // Reported again after the user skipped the slot: the skip stands.
  await mark(replacement, "provider_removed");
  await ok(owner, "skip-recurring-occurrence", { recurringId: rent.id, scheduledOccurrenceDate: "2026-02-15" });
  await restore(replacement);
  assert.equal((await paymentRow(replacement)).parent_recurring_id, null);
  assert.equal((await slotRow(rent.id, "2026-02-15")).status, "skipped");
});

test("regression: with the template row locked, deleting a payment (\"delete-expense\") that is also undone or edited leaves one consistent outcome and no deadlock", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const cash = await wallet(owner, "Synthetic delete contention wallet");
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, accountId: cash.id });
  const day = "2026-01-10";
  const slot = { recurringId: gym.id, scheduledOccurrenceDate: day };
  for (const order of ["undo first", "delete first"]) {
    const paid = confirmation(gym.id, day, { amount: 20, accountId: cash.id });
    await ok(owner, "confirm-recurring-occurrence", paid);
    const undo = () => call(owner, "unconfirm-recurring-occurrence", slot);
    const remove = () => call(owner, "delete-expense", { expenseId: paid.clientRecordId });
    const edit = () => call(owner, "update-recurring-occurrence", { ...slot, amount: 25 });
    const requests = order === "undo first" ? [undo, remove, edit] : [remove, undo, edit];
    const replies = await overlapOnTemplate(gym.id, requests, { lead: true });
    const [undone, removed, edited] = [undo, remove, edit].map((request) => replies[requests.indexOf(request)]);
    assert.equal(removed.status, 200, `${order}: ${removed.text}`);
    for (const reply of [undone, edited]) {
      assert(reply.status === 200 || (reply.status === 400 && reply.body.code === "OCCURRENCE_NOT_CONFIRMED"), `${order}: ${reply.text}`);
    }
    assert.deepEqual(await slotRow(gym.id, day), unpaidRow, order);
    assert.deepEqual(await actuals(owner, gym.id), [], order);
    assert.deepEqual(await excludedDates(owner, gym.id), [], order);
    assert.equal(await balance(owner, cash.id), 10_000, order);
  }
});

test("regression: with the Space series locked, deleting its payment (\"delete-expense\") while a member records or undoes another command never deadlocks", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const split = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  for (const leader of ["remove", "record", "undo"]) {
    const bill = await series(owner, { anchor: "2026-01-05", end: "2026-04-05", amount: 30, householdId });
    const paid = (await ok(member, "confirm-recurring-occurrence",
      confirmation(bill.id, "2026-01-05", { amount: 30, customSplits: split }))).data.transaction;
    const commands = {
      remove: () => call(owner, "delete-expense", { expenseId: paid.id }),
      record: () => call(member, "confirm-recurring-occurrence", confirmation(bill.id, "2026-02-05", { amount: 30, customSplits: split })),
      undo: () => call(member, "unconfirm-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: "2026-01-05" }),
    };
    const order = [leader, ...Object.keys(commands).filter((name) => name !== leader)];
    const replies = await overlapOnTemplate(bill.id, order.map((name) => commands[name]), { lead: true });
    const reply = Object.fromEntries(order.map((name, index) => [name, replies[index]]));
    assert.equal(reply.remove.status, 200, `${leader} first: ${reply.remove.text}`);
    assert.equal(reply.record.status, 200, `${leader} first: ${reply.record.text}`);
    assert(reply.undo.status === 200 || (reply.undo.status === 400 && reply.undo.body.code === "OCCURRENCE_NOT_CONFIRMED"),
      `${leader} first: ${reply.undo.text}`);
    assert.deepEqual(await slotRow(bill.id, "2026-01-05"), unpaidRow, leader);
    assert.equal((await slotRow(bill.id, "2026-02-05")).status, "confirmed", leader);
    assert.deepEqual(await excludedDates(owner, bill.id), ["2026-02-05"], leader);
  }
  // A payment moved into the Space from a Personal series: its own Space lock comes after the series.
  for (const leader of ["remove", "undo"]) {
    const gym = await series(owner, { anchor: "2026-01-05", end: "2026-04-05", amount: 30 });
    const paid = confirmation(gym.id, "2026-01-05", { amount: 30 });
    await ok(owner, "confirm-recurring-occurrence", paid);
    await ok(owner, "update-expense", { expenseId: paid.clientRecordId, updates: { household_id: householdId } });
    const commands = {
      remove: () => call(owner, "delete-expense", { expenseId: paid.clientRecordId }),
      undo: () => call(owner, "unconfirm-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: "2026-01-05" }),
    };
    const order = leader === "remove" ? ["remove", "undo"] : ["undo", "remove"];
    const replies = await overlapOnTemplate(gym.id, order.map((name) => commands[name]), { lead: true });
    const reply = Object.fromEntries(order.map((name, index) => [name, replies[index]]));
    assert.equal(reply.remove.status, 200, `moved, ${leader} first: ${reply.remove.text}`);
    assert(reply.undo.status === 200 || (reply.undo.status === 400 && reply.undo.body.code === "OCCURRENCE_NOT_CONFIRMED"),
      `moved, ${leader} first: ${reply.undo.text}`);
    assert.deepEqual(await slotRow(gym.id, "2026-01-05"), unpaidRow, `moved, ${leader}`);
  }
});

test("security: a user who restores a row of their own that names another user's series never pays or changes that series", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20 });
  const paid = confirmation(gym.id, "2026-02-10", { amount: 20 });
  await ok(owner, "confirm-recurring-occurrence", paid);
  await ok(owner, "delete-expense", { expenseId: paid.clientRecordId });
  const before = await sqlJson(`select to_jsonb(e) as row from public.expenses e where e.id = ${literal(gym.id)}
    union all select to_jsonb(o) from public.recurring_occurrences o where o.recurring_id = ${literal(gym.id)} order by 1`);
  // A deleted row as already stored, without the write-time triggers.
  const storedDeleted = (id, userId, seriesId, day, householdId = null) => sql(`begin; set local session_replication_role = replica;
    insert into public.expenses (id, user_id, household_id, date, amount_cents, currency, category, type, is_recurring,
      parent_recurring_id, scheduled_occurrence_date, deleted_at, deleted_reason)
    values (${literal(id)}, ${literal(userId)}, ${householdId ? literal(householdId) : "null"}, ${literal(day)}, 2000, 'EUR', 'groceries', 'expense', false,
      ${literal(seriesId)}, ${literal(day)}, now(), 'provider_removed'); commit;`);
  // The stranger's own row comes back as when a bank reports it again. (Clients
  // cannot restore a row themselves: the policies hide deleted rows.)
  const reported = (id) => sql(`update public.expenses set deleted_at = null, deleted_reason = null where id = ${literal(id)}`);
  for (const day of ["2026-01-10", "2026-02-10"]) {
    const id = randomUUID();
    await storedDeleted(id, stranger.id, gym.id, day);
    await reported(id);
    assert.deepEqual(await paymentRow(id),
      { parent_recurring_id: null, scheduled_occurrence_date: null, confirmed: false, deleted: false }, day);
  }
  assert.deepEqual(await sqlJson(`select to_jsonb(e) as row from public.expenses e where e.id = ${literal(gym.id)}
    union all select to_jsonb(o) from public.recurring_occurrences o where o.recurring_id = ${literal(gym.id)} order by 1`), before);

  // A member's payment of a series shared in their Space does come back to its slot.
  const householdId = await sharedSpace(owner, [stranger]);
  const rent = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, householdId });
  const id = randomUUID();
  await storedDeleted(id, stranger.id, rent.id, "2026-01-10", householdId);
  await reported(id);
  const slot = await slotRow(rent.id, "2026-01-10");
  assert.deepEqual([slot.status, slot.actual_transaction_id, Number(slot.amount_cents)], ["confirmed", id, 2000]);

  // Not to a series its creator keeps private.
  await sql(`update public.expenses set privacy_scope = 'private' where id = ${literal(rent.id)}`);
  const hidden = randomUUID();
  await storedDeleted(hidden, stranger.id, rent.id, "2026-02-10", householdId);
  await reported(hidden);
  assert.deepEqual(await paymentRow(hidden),
    { parent_recurring_id: null, scheduled_occurrence_date: null, confirmed: false, deleted: false });
});

test("security: a signed-in user cannot put a row of their own under another user's recurring series and block its slots", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20 });
  const start = addDays(today(), 20);
  const fresh = await series(owner, { anchor: start, amount: 9 });
  const row = (caller, seriesId, day, extra = {}) => ({
    id: randomUUID(), user_id: caller.id, date: day, amount_cents: 100, currency: "EUR", category: "groceries",
    type: "expense", is_recurring: false, parent_recurring_id: seriesId, scheduled_occurrence_date: day, ...extra,
  });
  // PostgREST with the caller's own session, as any signed-in client can.
  const insert = async (caller, values) => (await caller.client.from("expenses").insert(values)).error?.code ?? "accepted";
  const link = async (caller, id, seriesId, day) => (await caller.client.from("expenses")
    .update({ parent_recurring_id: seriesId, scheduled_occurrence_date: day }).eq("id", id)).error?.code ?? "accepted";
  const plain = (await ok(stranger, "save-expense", entry({ amount: 1, date: "2026-03-10" }))).data.id;
  const answer = ({ status, body }) => [status, body.code ?? null];

  const attempts = {
    insert: await insert(stranger, row(stranger, gym.id, "2026-02-10")),
    update: await link(stranger, plain, gym.id, "2026-03-10"),
    unstarted: await insert(stranger, row(stranger, fresh.id, start)),
    unknown: await insert(stranger, row(stranger, randomUUID(), "2026-02-10")),
  };
  const due = (await slots(owner, gym.id)).map(({ scheduled_occurrence_date: day, status }) => [day, status]);
  const forecast = (await projected(owner, gym.id, "2026-01-01", "2026-05-01")).map(([day]) => day);
  // What the series' owner then experiences.
  const experience = {
    inserted: answer(await call(owner, "confirm-recurring-occurrence", confirmation(gym.id, "2026-02-10", { amount: 20 }))),
    updated: answer(await call(owner, "confirm-recurring-occurrence", confirmation(gym.id, "2026-03-10", { amount: 20 }))),
    deleteUnstarted: answer(await call(owner, "delete-recurring-template", { recurringId: fresh.id })),
    visibleRows: (await actuals(owner, gym.id)).map(({ scheduled_occurrence_date: day, amount_cents: cents }) => [day, Number(cents)]),
    recordedCents: (await feed(owner, "2026-01-01", "2026-04-30")).reduce((sum, item) => sum + Number(item.amount_cents), 0),
  };
  assert.deepEqual({ attempts, due, forecast, experience }, {
    attempts: { insert: "42501", update: "42501", unstarted: "42501", unknown: "42501" },
    due: [["2026-04-10", "pending"], ["2026-03-10", "pending"], ["2026-02-10", "pending"], ["2026-01-10", "pending"]],
    forecast: ["2026-01-10", "2026-02-10", "2026-03-10", "2026-04-10"],
    experience: {
      inserted: [200, null], updated: [200, null], deleteUnstarted: [200, null],
      visibleRows: [["2026-02-10", 2000], ["2026-03-10", 2000]], recordedCents: 4000,
    },
  });

  // Clients never write the link, not even to their own series, nor change or clear a stored one.
  const mine = unwrap(await owner.client.from("expenses").select("id,user_id,household_id,date,amount_cents,currency,category,type,is_recurring,parent_recurring_id,scheduled_occurrence_date")
    .eq("parent_recurring_id", gym.id).eq("scheduled_occurrence_date", "2026-02-10").single());
  const write = async (values) => (await owner.client.from("expenses").update(values).eq("id", mine.id)).error?.code ?? "accepted";
  assert.deepEqual({
    own: await insert(owner, row(owner, gym.id, "2026-04-10")),
    dateOnly: await insert(owner, row(owner, null, "2026-04-10")),
    moved: await write({ scheduled_occurrence_date: "2026-04-10" }),
    movedRow: await write({ ...mine, scheduled_occurrence_date: "2026-04-10" }),
    cleared: await write({ parent_recurring_id: null, scheduled_occurrence_date: null }),
  }, { own: "42501", dateOnly: "42501", moved: "42501", movedRow: "42501", cleared: "42501" });
  // Whole rows that carry the stored link unchanged, and ordinary writes, are accepted.
  assert.equal(await write({ ...mine, category: "dining" }), "accepted");
  assert.equal((await owner.client.from("expenses").upsert({ ...mine, category: "travel" })).error?.code ?? "accepted", "accepted");
  assert.equal(await write({ category: "fitness" }), "accepted");
  const { parent_recurring_id: parent, scheduled_occurrence_date: scheduled, category } = (await sqlJson(
    `select parent_recurring_id, scheduled_occurrence_date, category from public.expenses where id = ${literal(mine.id)}`))[0];
  assert.deepEqual([parent, scheduled, category, (await slotRow(gym.id, "2026-02-10")).actual_transaction_id],
    [gym.id, "2026-02-10", "fitness", mine.id]);
  assert.equal(await insert(owner, { ...row(owner, null, null), date: "2026-04-11" }), "accepted");

  // Not even while the linked row an insert repeats is being deleted.
  const deleting = sql(`begin; delete from public.expenses where id = ${literal(mine.id)}; select pg_sleep(2); commit;`);
  await delay(700);
  assert.equal(await insert(stranger, row(stranger, gym.id, "2026-02-10", { id: mine.id })), "42501");
  await deleting;
  assert.deepEqual(await slotRow(gym.id, "2026-02-10"), unpaidRow);

  // The server links to a series of the row's own user or one shared in its Space.
  const householdId = await sharedSpace(owner, [stranger]);
  const rent = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, householdId });
  const stored = (seriesId, day, space) => sql(`insert into public.expenses (id, user_id, household_id, date, amount_cents,
      currency, category, type, is_recurring, privacy_scope, parent_recurring_id, scheduled_occurrence_date)
    values (${literal(randomUUID())}, ${literal(stranger.id)}, ${space ? literal(space) : "null"}, ${literal(day)}, 100,
      'EUR', 'groceries', 'expense', false, 'full', ${literal(seriesId)}, ${literal(day)})`);
  const notAccessible = /RECURRING_SERIES_NOT_ACCESSIBLE/;
  await assert.rejects(stored(gym.id, "2026-04-10", null), notAccessible);
  await assert.rejects(stored(rent.id, "2026-01-10", null), notAccessible, "a Personal row under a Space series");
  await stored(rent.id, "2026-01-10", householdId);
  await sql(`update public.expenses set privacy_scope = 'private' where id = ${literal(rent.id)}`);
  await assert.rejects(stored(rent.id, "2026-02-10", householdId), notAccessible, "a series its creator keeps private");
});

test("regression: a queued edit (\"update-recurring-occurrence\") or undo of a payment that is gone is refused finally and changes nothing; a transient failure stays retryable", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const cash = await wallet(owner, "Synthetic stale edit wallet");
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-05-10", amount: 20, accountId: cash.id });
  const pay = async (day) => {
    const request = confirmation(gym.id, day, { amount: 20, accountId: cash.id });
    await ok(owner, "confirm-recurring-occurrence", request);
    return request.clientRecordId;
  };
  const recorded = () => sqlJson(`select to_jsonb(e) as row from public.expenses e where e.user_id = ${literal(owner.id)}
    union all select to_jsonb(o) from public.recurring_occurrences o where o.recurring_id = ${literal(gym.id)} order by 1`);
  // As a client queues it; a resend carries the same keys.
  const editOf = (day) => {
    const key = `recurring-occurrence:v1:${owner.id}:${gym.id}:${day}`;
    return { recurringId: gym.id, scheduledOccurrenceDate: day, amount: 27, paidDate: day, accountId: cash.id,
      merchant: "Synthetic edit", updateFutureAmount: false, clientMutationId: key, idempotencyKey: key };
  };
  const refusedForGood = async (label, day) => {
    const before = await recorded();
    for (const attempt of ["first", "resent"]) {
      const reply = await call(owner, "update-recurring-occurrence", editOf(day));
      assert.deepEqual([reply.status, reply.body?.code], [400, "OCCURRENCE_NOT_CONFIRMED"], `${label}, ${attempt} edit: ${reply.text}`);
    }
    const undo = await call(owner, "unconfirm-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: day });
    assert.deepEqual([undo.status, undo.body?.code], [400, "OCCURRENCE_NOT_CONFIRMED"], `${label}, undo: ${undo.text}`);
    assert.deepEqual(await recorded(), before, `${label}: nothing changed`);
  };
  // Rows as they were left before deletions reset the slot: written without triggers.
  const untracked = (statement) => sql(`begin; set local session_replication_role = replica; ${statement}; commit;`);

  const stuck = await pay("2026-01-10");
  await untracked(`update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = ${literal(stuck)}`);
  assert.equal((await slotRow(gym.id, "2026-01-10")).actual_transaction_id, stuck);
  await refusedForGood("slot still confirmed, payment deleted", "2026-01-10");

  const missing = await pay("2026-02-10");
  await untracked(`delete from public.expenses where id = ${literal(missing)}`);
  assert.equal((await slotRow(gym.id, "2026-02-10")).actual_transaction_id, missing);
  await refusedForGood("slot still confirmed, payment row missing", "2026-02-10");

  const deleted = await pay("2026-03-10");
  await ok(owner, "delete-expense", { expenseId: deleted });
  await refusedForGood("payment deleted, then the edit arrives", "2026-03-10");
  assert.equal((await slotRow(gym.id, "2026-03-10")).status, "pending");

  // A failure that passes (here a lock timeout while the payment is written) is
  // answered as retryable, writes nothing, and the same edit then succeeds.
  const live = await pay("2026-04-10");
  await sql(`create function public.synthetic_lock_timeout() returns trigger language plpgsql as $f$
      begin raise exception 'synthetic lock timeout' using errcode = '55P03'; end $f$;
    create trigger synthetic_lock_timeout before update on public.expenses for each row
      when (old.id = ${literal(live)}) execute function public.synthetic_lock_timeout();`);
  const before = await recorded();
  try {
    const reply = await call(owner, "update-recurring-occurrence", editOf("2026-04-10"));
    assert.deepEqual([reply.status, reply.body?.code], [503, "SERVER_ERROR"], reply.text);
    assert.deepEqual(await recorded(), before);
  } finally {
    await sql("drop function public.synthetic_lock_timeout() cascade");
  }
  await ok(owner, "update-recurring-occurrence", editOf("2026-04-10"));
  assert.equal(Number((await slotRow(gym.id, "2026-04-10")).amount_cents), 2700);
});

test("regression: moving a recurring payment (\"update-expense\", \"update-transactions-batch\") to another date, wallet, currency or Space is not a deletion: its slot stays paid", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const cash = await wallet(owner, "Synthetic move wallet");
  const card = await wallet(owner, "Synthetic second move wallet");
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20, accountId: cash.id });
  const paid = confirmation(gym.id, "2026-01-10", { amount: 20, accountId: cash.id });
  await ok(owner, "confirm-recurring-occurrence", paid);
  const id = paid.clientRecordId;
  const before = await slotRow(gym.id, "2026-01-10");
  const current = async () => (await sqlJson(`select date, account_id, currency, household_id, category, deleted_at
    from public.expenses where id = ${literal(id)}`))[0];
  for (const [label, move, changed] of [
    ["another month", () => ok(owner, "update-expense", { expenseId: id, updates: { date: "2026-02-03" } }), { date: "2026-02-03" }],
    ["another wallet", () => ok(owner, "update-expense", { expenseId: id, updates: { account_id: card.id } }), { account_id: card.id }],
    ["a batch edit", () => ok(owner, "update-transactions-batch", { transactionIds: [id], updates: { category: "dining" } }), { category: "dining" }],
    ["a Space", () => ok(owner, "update-expense", { expenseId: id, updates: { household_id: householdId } }), { household_id: householdId }],
    ["Personal", () => ok(owner, "update-expense", { expenseId: id, updates: { household_id: null } }), { household_id: null }],
    ["another currency", () => ok(owner, "update-expense", { expenseId: id, updates: { currency: "USD", account_id: null } }), { currency: "USD" }],
  ]) {
    await move();
    const row = await current();
    for (const [field, value] of Object.entries(changed)) assert.equal(row[field], value, `${label}: moved`);
    assert.equal(row.deleted_at, null, label);
    assert.deepEqual(await slotRow(gym.id, "2026-01-10"), before, `${label}: the slot stays paid`);
    assert.deepEqual(await excludedDates(owner, gym.id), ["2026-01-10"], label);
  }
  // Deleting the moved payment still finds its slot.
  await ok(owner, "delete-expense", { expenseId: id });
  assert.deepEqual(await slotRow(gym.id, "2026-01-10"), unpaidRow);
  assert.deepEqual(await excludedDates(owner, gym.id), []);
});

test("regression: a slot an import skipped by itself and then paid is unpaid after its payment is deleted (\"delete-expense\") or undone, not skipped", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const gym = await series(owner, { anchor: "2026-01-10", end: "2026-04-10", amount: 20 });
  // As a file import records a gap: the user never chose to skip it.
  await sql(`insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status, confirmation_source)
    values (${literal(gym.id)}, '2026-01-10', 'skipped', 'system'), (${literal(gym.id)}, '2026-02-10', 'skipped', 'system')`);
  const slot = (day) => ({ recurringId: gym.id, scheduledOccurrenceDate: day });
  const pay = async (day) => {
    const request = confirmation(gym.id, day, { amount: 20 });
    await ok(owner, "confirm-recurring-occurrence", request);
    return request.clientRecordId;
  };
  await ok(owner, "delete-expense", { expenseId: await pay("2026-01-10") });
  await pay("2026-02-10");
  const undone = (await ok(owner, "unconfirm-recurring-occurrence", slot("2026-02-10"))).data;
  assert.deepEqual([undone.occurrence.status, undone.restored_projection], ["pending", true]);
  assert.deepEqual([await slotRow(gym.id, "2026-01-10"), await slotRow(gym.id, "2026-02-10")], [unpaidRow, unpaidRow]);
  assert.deepEqual(await excludedDates(owner, gym.id), []);
});

test("regression: two identical series keep their own forecast: a payment of one never hides the other's slot, an unlinked payment (\"save-expense\") hides exactly one", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const day = "2026-02-10";
  const forecast = async (ids, space = null) => {
    const shown = [];
    for (const id of ids) {
      const dates = (await projectedRpc(owner, id, "2026-02-01", "2026-03-01", space)).map(([date]) => date);
      assert(dates.length <= 1);
      if (dates.length) shown.push(id);
    }
    return shown;
  };
  for (const [scope, space] of [["Personal", null], ["Space", householdId]]) {
    const allowance = { anchor: "2026-01-10", end: "2026-04-10", amount: 25, ...(space ? { householdId: space } : {}) };
    // The same allowance for two children.
    const twins = [(await series(owner, allowance)).id, (await series(owner, allowance)).id].sort();
    assert.deepEqual(await forecast(twins, space), twins, `${scope}: both are due`);
    const paid = confirmation(twins[0], day, { amount: 25 });
    await ok(owner, "confirm-recurring-occurrence", paid);
    assert.deepEqual(await forecast(twins, space), [twins[1]], `${scope}: the other child's allowance is still due`);
    // A Shared Space splits every expense, so a payment recorded by hand there
    // has its own split and never matches a series' slot.
    if (space) continue;
    assert.deepEqual((await projected(owner, twins[1], "2026-02-01", "2026-03-01")).map(([date]) => date), [day], "Pocket forecasts agree");
    // A payment recorded by hand, linked to no series, hides one open slot.
    const byHand = async () => (await ok(owner, "save-expense", entry({ amount: 25, date: day }))).data.id;
    const first = await byHand();
    assert.deepEqual(await forecast(twins), [], "the hand-recorded payment covers the open slot");
    // With both slots open it hides one of them, and a second payment the other.
    await ok(owner, "unconfirm-recurring-occurrence", { recurringId: twins[0], scheduledOccurrenceDate: day });
    assert.equal((await forecast(twins)).length, 1, "one payment, one hidden slot");
    const second = await byHand();
    assert.deepEqual(await forecast(twins), [], "two payments, two hidden slots");
    await ok(owner, "delete-expense", { expenseIds: `${first},${second}` });
    assert.deepEqual(await forecast(twins), twins, "both are due again");
  }
});

test("regression: the one-time repair (20261222167000) makes slots due since 2026-09-23 whose payment was deleted before the rule unpaid, and changes no other slot, total or reminder", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const cash = await wallet(owner, "Synthetic repair wallet");
  const weekly = (anchor, extra = {}) => series(owner, { anchor, frequency: "weekly", amount: 20, accountId: cash.id, ...extra });
  const reminder = { reminder: { enabled: true, value: 1, unit: "days" } };
  const older = await weekly("2026-09-22", { end: "2026-10-20" });
  const recent = await weekly("2026-09-23", { rule: reminder });
  const early = addDays(today(), 20);
  const upcoming = await series(owner, { anchor: early, amount: 20, accountId: cash.id, rule: reminder });
  const pay = async (id, day, paidDate = day) => {
    const request = confirmation(id, day, { amount: 20, accountId: cash.id, paidDate });
    await ok(owner, "confirm-recurring-occurrence", request);
    return request.clientRecordId;
  };
  const paid = {
    beforeLimit: await pay(older.id, "2026-09-22"),
    onLimit: await pay(recent.id, "2026-09-23"),
    hidden: await pay(recent.id, "2026-09-30"),
    ambiguous: await pay(recent.id, "2026-10-07"),
    live: await pay(recent.id, "2026-10-14"),
    upcoming: await pay(upcoming.id, early, today()),
  };
  await ok(owner, "skip-recurring-occurrence", { recurringId: recent.id, scheduledOccurrenceDate: "2026-10-21" });
  paid.skippedFirst = await pay(recent.id, "2026-10-21");
  const other = (await ok(owner, "save-expense", entry({ amount: 20, date: "2026-10-08" }))).data;

  // The state an earlier deletion left: the row is gone, the slot still names
  // it. A reminder was sent for two slots and one is still waiting.
  await sql(`begin; set local session_replication_role = replica;
    update public.expenses set deleted_at = now(), deleted_reason = case id
      when ${literal(paid.hidden)} then 'bank_account_inactive' else 'user_deleted' end
      where id in (${["beforeLimit", "onLimit", "hidden", "ambiguous", "upcoming", "skippedFirst"].map((key) => literal(paid[key])).join(", ")});
    update public.expenses set parent_recurring_id = ${literal(recent.id)}, scheduled_occurrence_date = '2026-10-07'
      where id = ${literal(other.id)};
    insert into public.recurring_transaction_reminders_sent (expense_id, occurrence_date)
      values (${literal(recent.id)}, '2026-09-23'), (${literal(upcoming.id)}, ${literal(early)}) on conflict do nothing;
    insert into public.notification_events (user_id, event_type, payload, is_sent) values (${literal(owner.id)}, 'recurring_reminder',
      jsonb_build_object('expense_id', ${literal(recent.id)}, 'occurrence_date', '2026-09-23'), false);
    commit;`);

  const kept = [[older.id, "2026-09-22"], [recent.id, "2026-09-30"], [recent.id, "2026-10-07"], [recent.id, "2026-10-14"]];
  const keptSlots = () => Promise.all(kept.map(([id, day]) => slotRow(id, day)));
  const money = async () => ({
    transactions: await sqlJson(`select to_jsonb(e) as row from public.expenses e
      where e.user_id = ${literal(owner.id)} and e.is_recurring is not true order by e.id`),
    balance: await balance(owner, cash.id),
    feed: (await feed(owner, "2026-09-01", today())).map(({ id, amount_cents: cents }) => [id, cents]),
    pockets: (await pocketRows(owner, "2026-09-01", addDays(today(), 60))).filter(({ is_projected: forecast }) => !forecast),
  });
  const before = { slots: await keptSlots(), money: await money() };
  assert.deepEqual(before.slots.map(({ status }) => status), kept.map(() => "confirmed"));

  const repair = await readFile(new URL("../../migrations/20261222167000_repair_deleted_recurring_payments.sql", import.meta.url), "utf8");
  for (const notice of ["3 (2 unpaid, 1 skipped)", "0 (0 unpaid, 0 skipped)"]) {
    const { stderr } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", repair], { timeout: 10_000 });
    assert(stderr.includes(`Recurring slots repaired: ${notice}`), stderr);
    assert.deepEqual(await slotRow(recent.id, "2026-09-23"), unpaidRow);
    assert.deepEqual(await slotRow(upcoming.id, early), unpaidRow);
    assert.deepEqual(await slotRow(recent.id, "2026-10-21"), { ...unpaidRow, status: "skipped", confirmation_source: "user" });
    assert.deepEqual({ slots: await keptSlots(), money: await money() }, before);
    assert.deepEqual(await excludedDates(owner, older.id), ["2026-09-22"]);
    assert.deepEqual(await excludedDates(owner, recent.id), ["2026-09-30", "2026-10-07", "2026-10-14", "2026-10-21"]);
    assert.deepEqual(await excludedDates(owner, upcoming.id), []);
  }

  // Nobody is notified about a repaired slot, neither now nor when the
  // reminder of the upcoming one, already sent once, would be due.
  for (const at of ["now()", `${literal(addDays(early, -1))}::timestamptz + interval '12 hours'`]) {
    await sql(`select public.check_recurring_reminders(${at})`);
  }
  await sql("select public.enqueue_recurring_overdue_confirmation_nudges_v1(now())");
  assert.deepEqual(await sqlJson(`select payload from public.notification_events where event_type = 'recurring_reminder'
    and ((payload ->> 'expense_id' = ${literal(recent.id)} and payload ->> 'occurrence_date' in ('2026-09-23', '2026-10-21'))
      or (payload ->> 'expense_id' = ${literal(upcoming.id)} and payload ->> 'occurrence_date' = ${literal(early)}))`), []);

  // Repaired slots are due and can be paid again.
  assert.equal((await slots(owner, recent.id)).find(({ scheduled_occurrence_date: day }) => day === "2026-09-23").status, "pending");
  await pay(recent.id, "2026-09-23");
  await pay(upcoming.id, early, today());
  assert.equal(await balance(owner, cash.id), before.money.balance - 4000);
});

test("regression: a paid occurrence is edited (\"update-recurring-occurrence\") on the user's own day, and one paid ahead keeps its date", { timeout: 240_000 }, async () => {
  const owner = await actor();
  await ok(owner, "update-preferred-timezone", { timezone: "Pacific/Kiritimati" });
  // UTC+14: from 10:00 UTC on this is already the server's tomorrow.
  const paidDate = localToday(14);
  const gym = await series(owner, { anchor: addDays(paidDate, -2), frequency: "daily", amount: 15.99 });
  await ok(owner, "confirm-recurring-occurrence", confirmation(gym.id, addDays(paidDate, -1), { amount: 15.99, paidDate }));
  const edit = (body) => ok(owner, "update-recurring-occurrence", { recurringId: gym.id, scheduledOccurrenceDate: addDays(paidDate, -1), ...body });
  let { transaction } = (await edit({ amount: 17.99, paidDate })).data;
  assert.deepEqual([Number(transaction.amount_cents), transaction.date], [1799, paidDate]);

  // Recorded ahead of its day (or by a member in a later zone): the amount is still editable, a new future date is not.
  const ahead = addDays(paidDate, 3);
  await sql(`update public.expenses set date = ${literal(ahead)} where id = ${literal(transaction.id)}`);
  ({ transaction } = (await edit({ amount: 18.5 })).data);
  assert.deepEqual([Number(transaction.amount_cents), transaction.date], [1850, ahead]);
  assert.equal((await refused(owner, "update-recurring-occurrence", {
    recurringId: gym.id, scheduledOccurrenceDate: addDays(paidDate, -1), paidDate: addDays(paidDate, 4),
  }, 400)).code, "OCCURRENCE_PAID_DATE_IN_FUTURE");
});
