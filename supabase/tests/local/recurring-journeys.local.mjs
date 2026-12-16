import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
