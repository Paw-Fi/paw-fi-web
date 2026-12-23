// File import of a recurring series (owner decisions OD5/OD10, 2026-12-22):
// save-transactions-batch's planning read detects the series on the server;
// a save makes the series' past payments CONFIRMED occurrences of one series,
// so they count everywhere under the confirmed-only rule, and replays,
// gaps, ended series, stored copies, existing series and Spaces behave as the
// owner decided.
//
// Endpoints: "save-transactions-batch", "save-wallet", "list-wallets",
// "save-expense", "confirm-recurring-occurrence", "unconfirm-recurring-occurrence",
// "recurring-read", "recurring-lifecycle", "delete-expense", "update-expense",
// "households-create-invite", "households-accept-invite".
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { overlapWrites } from "./contention.mjs";
import { actor, call, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Dates relative to the database's today (the series' timing is relative to it).
const [{ today }] = await sqlJson("select current_date::text as today");
const monthDay = (offset, day) => {
  const [year, month] = today.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1 + offset, day));
  return date.toISOString().slice(0, 10);
};

const row = (date, amount, merchant, extra = {}) => ({
  type: "expense", amount, currency: "EUR", date, category: "subscriptions", description: merchant,
  merchant, accountId: null, isRecurring: false, clientCreatedAt: `${date}T09:00:00.000Z`, ...extra,
});

const plan = async (user, transactions, extra = {}) =>
  (await ok(user, "save-transactions-batch", { planRecurringSeries: true, rows: transactions, ...extra })).plan;

// A save of the rows with the series the plan found, as an app sends it.
const saveWithPlan = (user, debugTraceId, transactions, series, extra = {}) => {
  const seriesOf = new Map(series.flatMap((entry) => entry.rowIndexes.map((index) => [index, entry.seriesId])));
  return call(user, "save-transactions-batch", {
    debugTraceId, manualImportMode: true, skipSemanticDuplicates: true,
    recurringSeries: series.map(({ seriesId, frequency, interval, firstDate, lastDate, existingRecurringId }) =>
      ({ seriesId, frequency, interval, firstDate, lastDate, existingRecurringId })),
    transactions: transactions.map((transaction, index) =>
      seriesOf.has(index) ? { ...transaction, recurringImport: { seriesId: seriesOf.get(index) } } : transaction),
    ...extra,
  });
};

const ledger = async (recurringId) => sqlJson(`
  select scheduled_occurrence_date::text as slot, status, confirmation_source as source, actual_transaction_id
  from public.recurring_occurrences where recurring_id = ${literal(recurringId)} order by scheduled_occurrence_date`);
const actuals = async (recurringId) => sqlJson(`
  select id, date::text, scheduled_occurrence_date::text as slot, amount_cents, account_id, recurring_confirmation_source as source
  from public.expenses where parent_recurring_id = ${literal(recurringId)} and deleted_at is null order by date`);
const walletBalance = async (user, walletId) =>
  (await ok(user, "list-wallets", { currency: "EUR" })).data.find((wallet) => wallet.id === walletId)?.current_balance_cents;
const verdicts = (reply) => reply.body.results.map(({ index, success, duplicateKind, code, recurring }) =>
  [index, success, duplicateKind ?? "-", code ?? "-", recurring?.link ?? "-"]);

test("journey: six monthly payments become one series of confirmed payments that count once, and a resend changes nothing", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic import wallet", currency: "EUR", openingBalanceCents: 100_000 })).data;
  const amounts = [15.99, 15.99, 16.05, 15.99, 15.99, 16.1];
  const transactions = [
    ...amounts.map((amount, position) => row(monthDay(position - 6, 5), amount, "Netflix.com", { accountId: wallet.id })),
    row(monthDay(-1, 7), 42.5, "Lidl", { category: "groceries", accountId: wallet.id }),
  ];

  const detected = await plan(owner, transactions);
  assert.equal(detected.today, today);
  assert.equal(detected.series.length, 1);
  const [series] = detected.series;
  assert.deepEqual(
    { rowIndexes: series.rowIndexes, frequency: series.frequency, interval: series.interval, firstDate: series.firstDate,
      lastDate: series.lastDate, existingRecurringId: series.existingRecurringId, ended: series.ended, endDate: series.endDate },
    { rowIndexes: [0, 1, 2, 3, 4, 5], frequency: "monthly", interval: 1, firstDate: monthDay(-6, 5),
      lastDate: monthDay(-1, 5), existingRecurringId: null, ended: false, endDate: null },
  );
  assert.equal(series.nextOccurrenceDate, monthDay(0, 5));
  assert.equal(unwrap(await owner.client.from("expenses").select("id").eq("user_id", owner.id)).length, 0, "a plan saves nothing");

  const traceId = `import-${randomUUID()}:0-7`;
  const saved = await saveWithPlan(owner, traceId, transactions, detected.series);
  assert.equal(saved.status, 200, saved.text.slice(0, 400));
  assert.deepEqual(verdicts(saved), [
    ...amounts.map((_, index) => [index, true, "-", "-", "confirmed"]),
    [6, true, "-", "-", "-"],
  ]);
  const [summary] = saved.body.recurringSeries;
  assert.equal(summary.status, "created");
  assert.deepEqual(summary.counts, { confirmed: 6 });
  assert.equal(summary.nextOccurrenceDate, monthDay(0, 5));
  assert.equal(summary.endDate, null);

  const [template] = await sqlJson(`select id, is_recurring, amount_cents, date::text, recurrence_rule, idempotency_key, import_request_key, account_id
    from public.expenses where id = ${literal(summary.recurringId)}`);
  assert.equal(template.is_recurring, true);
  assert.equal(template.amount_cents, 1610, "the series takes the latest payment's terms");
  assert.equal(template.date, monthDay(-6, 5));
  assert.equal(template.recurrence_rule.anchor_date, monthDay(-6, 5));
  assert.equal(template.recurrence_rule.frequency, "monthly");
  assert.equal(template.recurrence_rule.end_date, undefined);
  assert.deepEqual(template.recurrence_rule.excluded_dates, amounts.map((_, position) => monthDay(position - 6, 5)));
  assert.equal(template.idempotency_key, `import-recurring-series:v1:${series.seriesId}`);
  assert.equal(template.import_request_key, null);
  assert.equal(template.account_id, wallet.id);

  const payments = await actuals(template.id);
  assert.deepEqual(payments.map(({ date, slot, amount_cents, account_id, source }) => [date, slot, Number(amount_cents), account_id, source]),
    amounts.map((amount, position) =>
      [monthDay(position - 6, 5), monthDay(position - 6, 5), Math.round(amount * 100), wallet.id, "user"]));
  assert.deepEqual((await ledger(template.id)).map(({ slot, status, source }) => [slot, status, source]),
    amounts.map((_, position) => [monthDay(position - 6, 5), "confirmed", "user"]));

  // Counted once: in the wallet, and in Pocket rows as actual (never projected) payments.
  const paidCents = amounts.reduce((total, amount) => total + Math.round(amount * 100), 0) + 4250;
  assert.equal(await walletBalance(owner, wallet.id), 100_000 - paidCents);
  const pocketRows = unwrap(await owner.client.rpc("pocket_period_rows_v1", {
    p_user_id: owner.id, p_scope: "personal", p_household_id: null,
    p_range_start: monthDay(-6, 1), p_range_end: monthDay(0, 0), p_currencies: ["EUR"], p_include_projected: true,
  }));
  assert.equal(pocketRows.filter((entry) => entry.is_projected).length, 0, "paid slots are never projected again");
  assert.equal(pocketRows.reduce((total, entry) => total + Number(entry.amount_cents), 0), paidCents);
  const listed = (await ok(owner, "recurring-read", { operation: "listSeries", currencies: ["EUR"] })).data.items;
  assert.deepEqual(listed.map(({ id }) => id), [template.id]);

  // A resend after a lost reply: every row is its own replay; nothing is added.
  const resent = await saveWithPlan(owner, traceId, transactions, detected.series);
  assert.equal(resent.status, 200, resent.text.slice(0, 400));
  assert.deepEqual(verdicts(resent), [
    ...amounts.map((_, index) => [index, false, "request", "-", "replayed"]),
    [6, false, "request", "-", "-"],
  ]);
  assert.deepEqual(resent.body.recurringSeries.map(({ status, recurringId }) => [status, recurringId]), [["replayed", template.id]]);
  assert.equal((await actuals(template.id)).length, 6);
  assert.equal(await walletBalance(owner, wallet.id), 100_000 - paidCents);
  const [{ templates }] = await sqlJson(`select count(*)::int as templates from public.expenses
    where user_id = ${literal(owner.id)} and is_recurring and deleted_at is null`);
  assert.equal(templates, 1);
});

test("journey: a gap is skipped, a series that stopped is created ended, and a stored copy becomes its payment", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const first = monthDay(-10, 12);
  // The first payment was imported before, as an ordinary transaction.
  const earlier = await call(owner, "save-transactions-batch", {
    debugTraceId: `import-${randomUUID()}:0-1`, manualImportMode: true, skipSemanticDuplicates: true,
    transactions: [row(first, 9.99, "Spotify AB")],
  });
  assert.equal(earlier.status, 200, earlier.text.slice(0, 400));
  const storedId = earlier.body.results[0].id;

  const transactions = [-10, -9, -7, -6].map((offset) => row(monthDay(offset, 12), 9.99, "Spotify AB"));
  const detected = await plan(owner, transactions);
  assert.equal(detected.series.length, 1);
  assert.deepEqual([detected.series[0].frequency, detected.series[0].ended, detected.series[0].endDate, detected.series[0].nextOccurrenceDate],
    ["monthly", true, monthDay(-6, 12), null]);

  const saved = await saveWithPlan(owner, `import-${randomUUID()}:0-4`, transactions, detected.series);
  assert.equal(saved.status, 200, saved.text.slice(0, 400));
  assert.deepEqual(verdicts(saved), [
    [0, false, "semantic", "-", "linked_stored"],
    [1, true, "-", "-", "confirmed"],
    [2, true, "-", "-", "confirmed"],
    [3, true, "-", "-", "confirmed"],
  ]);
  assert.equal(saved.body.results[0].recurring.transactionId, storedId);
  const [summary] = saved.body.recurringSeries;
  assert.deepEqual([summary.status, summary.endDate, summary.nextOccurrenceDate, summary.counts],
    ["created", monthDay(-6, 12), null, { confirmed: 3, linked_stored: 1 }]);

  assert.deepEqual((await ledger(summary.recurringId)).map(({ slot, status, source }) => [slot, status, source]), [
    [monthDay(-10, 12), "confirmed", "user"],
    [monthDay(-9, 12), "confirmed", "user"],
    [monthDay(-8, 12), "skipped", "system"],
    [monthDay(-7, 12), "confirmed", "user"],
    [monthDay(-6, 12), "confirmed", "user"],
  ]);
  const payments = await actuals(summary.recurringId);
  assert.equal(payments[0].id, storedId, "the stored copy is the slot's payment; it is not saved twice");
  assert.equal(payments.length, 4);
  // An ended series with every slot recorded is never due.
  const badge = (await ok(owner, "recurring-read", { operation: "badge", currencies: ["EUR"] })).data;
  assert.equal(badge, false);
});

test("journey: rows of a series the user already has confirm its open slots; a slot already paid is a duplicate", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const anchor = monthDay(-4, 20);
  const template = (await ok(owner, "save-expense", {
    amount: 30, category: "fitness", currency: "EUR", date: anchor, description: "Gym membership", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor },
  })).data;
  const paidId = randomUUID();
  await ok(owner, "confirm-recurring-occurrence", {
    recurringId: template.id, scheduledOccurrenceDate: monthDay(-3, 20), paidDate: monthDay(-3, 21), amount: 30,
    accountId: null, clientRecordId: paidId, idempotencyKey: randomUUID(),
  });

  const transactions = [-3, -2, -1].map((offset) => row(monthDay(offset, 20), 30, "Gym membership", { category: "fitness" }));
  const detected = await plan(owner, transactions);
  assert.deepEqual(detected.series.map(({ rowIndexes, existingRecurringId }) => [rowIndexes, existingRecurringId]),
    [[[0, 1, 2], template.id]]);

  const saved = await saveWithPlan(owner, `import-${randomUUID()}:0-3`, transactions, detected.series);
  assert.equal(saved.status, 200, saved.text.slice(0, 400));
  assert.deepEqual(verdicts(saved), [
    [0, false, "recurring_occurrence", "-", "duplicate_occurrence"],
    [1, true, "-", "-", "confirmed"],
    [2, true, "-", "-", "confirmed"],
  ]);
  assert.equal(saved.body.results[0].id, paidId);
  assert.deepEqual(saved.body.recurringSeries.map(({ status, recurringId }) => [status, recurringId]), [["attached", template.id]]);
  assert.deepEqual((await ledger(template.id)).map(({ slot, status }) => [slot, status]), [
    [monthDay(-3, 20), "confirmed"],
    [monthDay(-2, 20), "confirmed"],
    [monthDay(-1, 20), "confirmed"],
  ]);
  // An existing series keeps its own schedule: the first slot stays open.
  assert.equal((await actuals(template.id)).length, 3);

  // Another user's series is never attached.
  const other = await actor();
  const attempt = await saveWithPlan(other, `import-${randomUUID()}:0-1`, [row(monthDay(0, 1), 30, "Gym membership")], [{
    seriesId: randomUUID(), rowIndexes: [0], existingRecurringId: template.id, firstDate: monthDay(0, 1), lastDate: monthDay(0, 1),
  }]);
  assert.equal(attempt.status, 200, attempt.text.slice(0, 400));
  assert.deepEqual(verdicts(attempt), [[0, true, "-", "-", "plain_series_unavailable"]]);
  assert.deepEqual(attempt.body.recurringSeries.map(({ status, reason }) => [status, reason]),
    [["unavailable", "RECURRING_SERIES_UNAUTHORIZED"]]);
  assert.equal((await actuals(template.id)).length, 3);
});

test("contracts: a second payment in a paid slot and a payment after today stay ordinary transactions", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const seriesId = randomUUID();
  const transactions = [
    row(monthDay(-2, 8), 12, "Cloud storage"),
    row(monthDay(-1, 8), 12, "Cloud storage"),
    row(monthDay(-1, 9), 12, "Cloud storage"),
    row(monthDay(1, 8), 12, "Cloud storage"),
  ];
  const saved = await saveWithPlan(owner, `import-${randomUUID()}:0-4`, transactions, [{
    seriesId, rowIndexes: [0, 1, 2, 3], frequency: "monthly", interval: 1,
    firstDate: monthDay(-2, 8), lastDate: monthDay(1, 8), existingRecurringId: null,
  }]);
  assert.equal(saved.status, 200, saved.text.slice(0, 400));
  assert.deepEqual(verdicts(saved), [
    [0, true, "-", "-", "confirmed"],
    [1, true, "-", "-", "confirmed"],
    [2, true, "-", "-", "plain_same_slot"],
    [3, true, "-", "-", "plain_future"],
  ]);
  const recurringId = saved.body.recurringSeries[0].recurringId;
  assert.equal((await actuals(recurringId)).length, 2);
  const [{ plain }] = await sqlJson(`select count(*)::int as plain from public.expenses
    where user_id = ${literal(owner.id)} and not is_recurring and parent_recurring_id is null and deleted_at is null`);
  assert.equal(plain, 2, "the rows that are not a payment of the series are still saved");

  // Validation: a row naming no series, or dated outside its series.
  const invalid = await call(owner, "save-transactions-batch", {
    debugTraceId: `import-${randomUUID()}:0-2`, manualImportMode: true, skipSemanticDuplicates: true,
    recurringSeries: [{ seriesId, frequency: "monthly", interval: 1, firstDate: monthDay(-2, 8), lastDate: monthDay(-1, 8) }],
    transactions: [
      row(monthDay(-1, 8), 12, "Cloud storage", { recurringImport: { seriesId: randomUUID() } }),
      row(monthDay(0, 8), 12, "Cloud storage", { recurringImport: { seriesId } }),
    ],
  });
  assert.equal(invalid.status, 200, invalid.text.slice(0, 400));
  assert.deepEqual(verdicts(invalid), [
    [0, false, "-", "RECURRING_SERIES_UNKNOWN", "-"],
    [1, false, "-", "RECURRING_SERIES_DATE_OUTSIDE_SPAN", "-"],
  ]);
  const notImport = await refused(owner, "save-transactions-batch", {
    recurringSeries: [{ seriesId, frequency: "monthly", interval: 1, firstDate: monthDay(-2, 8), lastDate: monthDay(-1, 8) }],
    transactions: [row(monthDay(-1, 8), 12, "Cloud storage")],
  }, 400);
  assert.equal(notImport.code, "RECURRING_SERIES_INVALID");

  // The database functions are the service role's only.
  for (const [name, args] of [
    ["import_recurring_series_v1", { p_actor_user_id: owner.id, p_household_id: null, p_series: {}, p_template: null, p_template_split: null, p_rows: [] }],
    ["plan_import_recurring_series_v1", { p_actor_user_id: owner.id, p_household_id: null, p_texts: [] }],
  ]) {
    const direct = await owner.client.rpc(name, args);
    assert(direct.error, `${name} must not be callable by a user`);
  }
});

test("journey: a Space series is shared and split like its other rows; non-Latin merchants are detected", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const equal = { splitType: "equal", memberSplits: [{ userId: owner.id }, { userId: member.id }] };
  const transactions = [-3, -2, -1].map((offset) =>
    row(monthDay(offset, 3), 1490, "ネットフリックス", { currency: "JPY", customSplits: equal }));
  transactions.push(...[-3, -2, -1].map((offset) =>
    row(monthDay(offset, 4), 60, "اشتراك الإنترنت", { customSplits: equal })));

  assert.equal((await refused(outsider, "save-transactions-batch", { planRecurringSeries: true, householdId, rows: transactions }, 403)).code,
    "UNAUTHORIZED");
  const detected = await plan(owner, transactions, { householdId });
  assert.deepEqual(detected.series.map(({ rowIndexes }) => rowIndexes), [[0, 1, 2], [3, 4, 5]]);

  const saved = await saveWithPlan(owner, `import-${randomUUID()}:0-6`, transactions, detected.series, { householdId });
  assert.equal(saved.status, 200, saved.text.slice(0, 400));
  assert.deepEqual(verdicts(saved).map(([, success, , , link]) => [success, link]), Array(6).fill([true, "confirmed"]));
  for (const summary of saved.body.recurringSeries) {
    assert.equal(summary.status, "created");
    const [template] = await sqlJson(`select household_id, split_group_id from public.expenses where id = ${literal(summary.recurringId)}`);
    assert.equal(template.household_id, householdId);
    assert(template.split_group_id, "the series is split like its payments");
    const splits = await sqlJson(`
      select e.household_id, g.recurring_occurrence_id is not null as linked, o.split_group_id = g.id as ledger_split,
        (select count(*)::int from public.expense_split_lines s where s.split_group_id = g.id) as lines
      from public.expenses e
      join public.expense_split_groups g on g.id = e.split_group_id
      join public.recurring_occurrences o on o.actual_transaction_id = e.id
      where e.parent_recurring_id = ${literal(summary.recurringId)}`);
    assert.deepEqual(splits.map(({ household_id, linked, ledger_split, lines }) => [household_id, linked, ledger_split, lines]),
      Array(3).fill([householdId, true, true, 2]));
  }
  // The member sees the Space series.
  const seen = (await ok(member, "recurring-read", { operation: "listSeries", currencies: ["EUR", "JPY"], householdId })).data.items;
  assert.equal(seen.length, 2);
});

const purchases = (user) => sqlJson(`
  select id, date::text, amount_cents::int, parent_recurring_id from public.expenses
  where user_id = ${literal(user.id)} and not coalesce(is_recurring, false) and deleted_at is null order by date, id`);

test("regression: identical rows of one file are all saved; a series template never counts as a stored copy", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const transactions = [-3, -3, -2, -1].map((offset) => row(monthDay(offset, 6), 9.5, "Bus pass"));
  const traceId = `import-${randomUUID()}:0-4`;
  // The first part of the file creates the series; the identical first
  // payments arrive with it and again as another file.
  const detected = await plan(owner, transactions);
  assert.deepEqual(detected.series.map(({ rowIndexes }) => rowIndexes), [[0, 1, 2, 3]]);
  const saved = await saveWithPlan(owner, traceId, transactions, detected.series);
  assert.deepEqual(verdicts(saved).map(([, success, , , link]) => [success, link]),
    [[true, "confirmed"], [true, "plain_same_slot"], [true, "confirmed"], [true, "confirmed"]]);
  assert.equal((await purchases(owner)).length, 4);

  // The file again, now with three identical first payments: only the third is new.
  const again = [transactions[0], ...transactions];
  const replan = await plan(owner, again);
  const second = await saveWithPlan(owner, `import-${randomUUID()}:0-5`, again, replan.series);
  assert.equal(second.body.results.filter(({ success }) => success).length, 1, second.text.slice(0, 900));
  assert.equal((await purchases(owner)).length, 5);
  const third = await saveWithPlan(owner, `import-${randomUUID()}:0-5`, again, (await plan(owner, again)).series);
  assert.equal(third.body.results.filter(({ success }) => success).length, 0, "a repeated import adds nothing");

  // Without a plan: the first payment of a series added by hand is stored nowhere yet.
  const manual = await actor();
  const date = monthDay(-1, 6);
  await ok(manual, "save-expense", { amount: 9.5, category: "subscriptions", currency: "EUR", date, description: "Bus pass",
    merchant: "Bus pass", accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: date } });
  const ordinary = () => call(manual, "save-transactions-batch", { debugTraceId: `import-${randomUUID()}:0-1`, manualImportMode: true,
    skipSemanticDuplicates: true, transactions: [row(date, 9.5, "Bus pass")] });
  assert.deepEqual(verdicts(await ordinary()), [[0, true, "-", "-", "-"]]);
  assert.deepEqual(verdicts(await ordinary()), [[0, false, "semantic", "-", "-"]], "a real stored copy is still skipped");
});

test("regression: two purchases in a slot the user already recorded: one is that payment, the other is saved, in any chunking", { timeout: 240_000 }, async () => {
  for (const chunked of [false, true]) {
    const owner = await actor();
    const anchor = monthDay(-2, 20);
    const template = (await ok(owner, "save-expense", { amount: 30, category: "fitness", currency: "EUR", date: anchor, description: "Gym membership",
      accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
      recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor } })).data;
    await ok(owner, "confirm-recurring-occurrence", { recurringId: template.id, scheduledOccurrenceDate: anchor, paidDate: anchor,
      amount: 30, accountId: null, clientRecordId: randomUUID(), idempotencyKey: randomUUID() });
    const file = [row(monthDay(-2, 22), 30, "Gym membership"), row(anchor, 30, "Gym membership"), row(anchor, 30, "Gym membership")];
    const importFile = async () => {
      const { series } = await plan(owner, file);
      assert.deepEqual(series.map(({ rowIndexes, existingRecurringId }) => [rowIndexes, existingRecurringId]), [[[1], template.id]]);
      if (!chunked) return (await saveWithPlan(owner, `import-${randomUUID()}:0-3`, file, series)).body.results;
      // Rows of one key stay in one request; the other row travels alone.
      const first = await saveWithPlan(owner, `import-${randomUUID()}:0-1`, [file[0]], []);
      const rest = await saveWithPlan(owner, `import-${randomUUID()}:1-3`, file.slice(1), series.map((entry) => ({ ...entry, rowIndexes: [0] })));
      return [...first.body.results, ...rest.body.results];
    };
    const kinds = (results) => results.map(({ success, duplicateKind }) => (success ? "saved" : duplicateKind)).sort();
    assert.deepEqual(kinds(await importFile()), ["recurring_occurrence", "saved", "saved"]);
    assert.equal((await purchases(owner)).length, 3);
    assert.deepEqual(kinds(await importFile()), ["recurring_occurrence", "semantic", "semantic"], "importing the file again adds nothing");
    assert.equal((await purchases(owner)).length, 3);
  }
});

test("regression: a series split over requests, newest first, is one series, and an undone payment is unconfirmed again", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const transactions = [-1, -2, -4, -5].map((offset) => row(monthDay(offset, 9), 20, "Phone plan"));
  const { series } = await plan(owner, transactions);
  const part = (start) => saveWithPlan(owner, `import-${randomUUID()}:${start}-${start + 2}`, transactions.slice(start, start + 2),
    series.map((entry) => ({ ...entry, rowIndexes: [0, 1] })));
  const newest = await part(0);
  assert.equal(newest.body.recurringSeries[0].status, "created", newest.text.slice(0, 600));
  const oldest = await part(2);
  assert.equal(oldest.body.recurringSeries[0].status, "appended", oldest.text.slice(0, 600));
  const recurringId = newest.body.recurringSeries[0].recurringId;
  assert.equal(oldest.body.recurringSeries[0].recurringId, recurringId);
  assert.deepEqual((await ledger(recurringId)).map(({ slot, status, source }) => [slot, status, source]), [
    [monthDay(-5, 9), "confirmed", "user"], [monthDay(-4, 9), "confirmed", "user"], [monthDay(-3, 9), "skipped", "system"],
    [monthDay(-2, 9), "confirmed", "user"], [monthDay(-1, 9), "confirmed", "user"],
  ]);
  // A slot the import had provisionally skipped goes back to unconfirmed, not to skipped (OD14 resets the same ledger row).
  const undone = await ok(owner, "unconfirm-recurring-occurrence", { recurringId, scheduledOccurrenceDate: monthDay(-4, 9) });
  assert.equal(undone.success, true);
  const [slot] = (await ledger(recurringId)).filter((entry) => entry.slot === monthDay(-4, 9));
  assert.deepEqual([slot.status, slot.source, slot.actual_transaction_id], ["pending", null, null]);
  // The payment can be imported again into the open slot.
  const again = [transactions[2]];
  const replanned = await plan(owner, again);
  assert.equal(replanned.series[0].existingRecurringId, recurringId);
  assert.deepEqual(verdicts(await saveWithPlan(owner, `import-${randomUUID()}:0-1`, again, replanned.series)),
    [[0, true, "-", "-", "confirmed"]]);
  assert.equal((await purchases(owner)).length, 4);
});

test("regression: early payments, deleted payments, own merchants and undone replays of an existing series", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const series = async (overrides) => (await ok(owner, "save-expense", { amount: 75, category: "rent", currency: "EUR", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true, ...overrides })).data;
  const dayFrom = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

  // Paid yesterday for the slot in three days: that slot is paid. The series
  // names no merchant, so the payment keeps its own.
  const anchor = dayFrom(3);
  const rent = await series({ date: anchor, description: "房租", recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor } });
  assert.equal(rent.merchant ?? null, null);
  const early = [row(dayFrom(-1), 75, "房租")];
  const earlyPlan = await plan(owner, early);
  assert.deepEqual(earlyPlan.series.map(({ existingRecurringId }) => existingRecurringId), [rent.id]);
  const traceId = `import-${randomUUID()}:0-1`;
  const paid = await saveWithPlan(owner, traceId, early, earlyPlan.series);
  assert.deepEqual(verdicts(paid), [[0, true, "-", "-", "confirmed"]]);
  assert.equal(paid.body.results[0].recurring.scheduledOccurrenceDate, anchor);
  const [stored] = await sqlJson(`select merchant from public.expenses where id = ${literal(paid.body.results[0].id)}`);
  assert.equal(stored.merchant, "房租");

  // Undone, then the lost request is resent: it answers finally and saves nothing.
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: rent.id, scheduledOccurrenceDate: anchor });
  const resent = await saveWithPlan(owner, traceId, early, earlyPlan.series);
  assert.deepEqual(verdicts(resent), [[0, false, "request", "-", "replayed"]]);
  assert.equal(resent.body.results[0].id, "");
  assert.equal((await actuals(rent.id)).length, 0);

  // A confirmed slot whose transaction was deleted takes the payment again.
  const again = await saveWithPlan(owner, `import-${randomUUID()}:0-1`, early, earlyPlan.series);
  assert.deepEqual(verdicts(again), [[0, true, "-", "-", "confirmed"]]);
  await ok(owner, "delete-expense", { expenseId: again.body.results[0].id });
  const reimported = await saveWithPlan(owner, `import-${randomUUID()}:0-1`, early, earlyPlan.series);
  assert.deepEqual(verdicts(reimported), [[0, true, "-", "-", "confirmed"]]);
  assert.deepEqual((await ledger(rent.id)).map(({ slot, status, actual_transaction_id: id }) => [slot, status, id]),
    [[anchor, "confirmed", reimported.body.results[0].id]]);
});

test("journey: Portfolio expense and income series stay in the Portfolio, unsplit, across chunks, a resend and a later file", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const outsider = await actor();
  const householdId = unwrap(await owner.client.from("households").insert({
    name: "Synthetic Portfolio", owner_id: owner.id, currency: "EUR", is_portfolio: true,
  }).select("id").single()).id;
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic portfolio wallet", currency: "EUR", openingBalanceCents: 100_000, householdId,
  })).data;
  const scope = { householdId, isPortfolio: true };
  const transactions = [
    ...[-3, -2].map((offset) => row(monthDay(offset, 5), 40, "Broker fee", { accountId: wallet.id })),
    ...[-3, -2].map((offset) => row(monthDay(offset, 10), 250, "Rental income", { type: "income", category: "rental", accountId: wallet.id })),
    row(monthDay(-1, 5), 40, "Broker fee", { accountId: wallet.id }),
    row(monthDay(-1, 10), 250, "Rental income", { type: "income", category: "rental", accountId: wallet.id }),
  ];
  const { series } = await plan(owner, transactions, scope);
  assert.deepEqual(series.map(({ rowIndexes, existingRecurringId }) => [rowIndexes, existingRecurringId]), [[[0, 1, 4], null], [[2, 3, 5], null]]);
  await refused(outsider, "save-transactions-batch", { planRecurringSeries: true, rows: transactions, ...scope }, 403);

  // Two chunks, each naming the whole series.
  const chunk = (start, end, traceId) => saveWithPlan(owner, traceId, transactions.slice(start, end), series.map((entry) => ({
    ...entry, rowIndexes: entry.rowIndexes.filter((index) => index >= start && index < end).map((index) => index - start),
  })), scope);
  const firstTrace = `import-${randomUUID()}:0-4`;
  const first = await chunk(0, 4, firstTrace);
  assert.deepEqual(verdicts(first), [0, 1, 2, 3].map((index) => [index, true, "-", "-", "confirmed"]), first.text.slice(0, 900));
  assert.deepEqual(first.body.recurringSeries.map(({ status }) => status), ["created", "created"]);
  const second = await chunk(4, 6, `import-${randomUUID()}:4-6`);
  assert.deepEqual(verdicts(second), [0, 1].map((index) => [index, true, "-", "-", "confirmed"]), second.text.slice(0, 900));
  assert.deepEqual(second.body.recurringSeries.map(({ status }) => status), ["appended", "appended"]);
  assert.deepEqual(verdicts(await chunk(0, 4, firstTrace)), [0, 1, 2, 3].map((index) => [index, false, "request", "-", "replayed"]));

  const stored = await sqlJson(`
    select type::text, is_recurring, household_id, account_id, split_group_id, parent_recurring_id is not null as linked, count(*)::int as count
    from public.expenses where user_id = ${literal(owner.id)} and deleted_at is null
    group by 1, 2, 3, 4, 5, 6 order by type, is_recurring`);
  const expected = (type, is_recurring, count) =>
    ({ type, is_recurring, household_id: householdId, account_id: wallet.id, split_group_id: null, linked: !is_recurring, count });
  assert.deepEqual(stored, [expected("expense", false, 3), expected("expense", true, 1), expected("income", false, 3), expected("income", true, 1)]);
  // Paid once each: 3 x 250 in, 3 x 40 out.
  const balance = (await ok(owner, "list-wallets", { currency: "EUR", householdId })).data.find(({ id }) => id === wallet.id);
  assert.equal(balance.current_balance_cents, 100_000 + 75_000 - 12_000);

  // A later file: its rows belong to the Portfolio's series, not to a Personal one.
  const later = [row(monthDay(-4, 5), 40, "Broker fee", { accountId: wallet.id }), row(monthDay(-1, 5), 40, "Broker fee", { accountId: wallet.id })];
  const attached = (await plan(owner, later, scope)).series;
  assert.deepEqual(attached.map(({ rowIndexes, existingRecurringId }) => [rowIndexes, existingRecurringId]),
    [[[1], first.body.recurringSeries[0].recurringId]], "a payment before the series' start stays ordinary");
  assert((await plan(owner, later.map((entry) => ({ ...entry, accountId: null })))).series.every(({ existingRecurringId }) => existingRecurringId === null),
    "Personal does not see the Portfolio's series");
  const laterSaved = await saveWithPlan(owner, `import-${randomUUID()}:0-2`, later, attached, scope);
  assert.deepEqual(verdicts(laterSaved), [[0, true, "-", "-", "-"], [1, false, "semantic", "-", "stored_slot_taken"]]);
});

// --- A later file continues a series an earlier import created as ended ---

const months = (offsets, extra = {}) => offsets.map((offset) => row(monthDay(offset, 6), 19.9, "Synthetic Magazine", extra));
const seriesOfUser = (user) => sqlJson(`
  select id, recurrence_rule ->> 'end_date' as "endDate", deleted_at is not null as deleted from public.expenses
  where user_id = ${literal(user.id)} and is_recurring order by created_at, id`);
const importFile = async (user, transactions, scope = {}) => {
  const { series } = await plan(user, transactions, scope);
  const saved = await saveWithPlan(user, `import-${randomUUID()}:0-${transactions.length}`, transactions, series, scope);
  assert.equal(saved.status, 200, saved.text.slice(0, 600));
  return { series, saved };
};
const links = (saved) => verdicts(saved).map(([, , , , link]) => link);

test("journey: old statements imported one after another, two of them at once, give one series", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const first = await importFile(owner, months([-20, -19, -18]));
  const { recurringId } = first.saved.body.recurringSeries[0];
  assert.equal(first.series[0].ended, true);
  const paidLate = row(monthDay(-18, 11), 19.9, "Synthetic Magazine", { description: "Synthetic Magazine second copy" });

  // The second statement misses a month and holds a second purchase of the last paid month.
  const second = await importFile(owner, [paidLate, ...months([-16, -15, -14])]);
  assert.deepEqual(second.series.map(({ rowIndexes, existingRecurringId, ended, endDate, nextOccurrenceDate }) =>
    [rowIndexes, existingRecurringId, ended, endDate, nextOccurrenceDate]), [[[1, 2, 3], recurringId, true, monthDay(-14, 6), null]]);
  assert.deepEqual(links(second.saved), ["-", "confirmed", "confirmed", "confirmed"]);
  assert.equal(second.saved.body.results[0].success, true, "a second purchase of a paid month is saved");
  assert.deepEqual(second.saved.body.recurringSeries.map(({ status, recurringId: id, endDate, nextOccurrenceDate }) => [status, id, endDate, nextOccurrenceDate]),
    [["attached", recurringId, monthDay(-14, 6), null]]);
  assert.deepEqual(await seriesOfUser(owner), [{ id: recurringId, endDate: monthDay(-14, 6), deleted: false }]);

  // A single payment of the next month is enough to continue it.
  const third = await importFile(owner, months([-13]));
  assert.deepEqual(third.series.map(({ existingRecurringId, endDate }) => [existingRecurringId, endDate]), [[recurringId, monthDay(-13, 6)]]);

  // Two statements planned from the same state and saved at once, one of them in two requests, its last rows first.
  const older = months([-12, -11, -10]);
  const newer = months([-9, -8, -7, -4, -3, -2, -1]);
  const [olderPlan, newerPlan] = await Promise.all([plan(owner, older), plan(owner, newer)]);
  assert.deepEqual([olderPlan, newerPlan].map(({ series }) => series.map(({ existingRecurringId, ended }) => [existingRecurringId, ended])),
    [[[recurringId, true]], [[recurringId, false]]]);
  const part = (start, end) => saveWithPlan(owner, `import-${randomUUID()}:${start}-${end}`, newer.slice(start, end),
    [{ ...newerPlan.series[0], rowIndexes: Array.from({ length: end - start }, (_, index) => index) }]);
  const newerTail = part(4, 7);
  const replies = await Promise.all([newerTail, saveWithPlan(owner, `import-${randomUUID()}:0-3`, older, olderPlan.series), part(0, 4)]);
  for (const reply of replies) assert(links(reply).every((link) => link === "confirmed"), reply.text.slice(0, 900));

  assert.deepEqual(await seriesOfUser(owner), [{ id: recurringId, endDate: null, deleted: false }]);
  const skipped = [-17, -6, -5];
  assert.deepEqual((await ledger(recurringId)).map(({ slot, status, source }) => [slot, status, source]),
    Array.from({ length: 20 }, (_, index) => index - 20).map((offset) =>
      [monthDay(offset, 6), ...(skipped.includes(offset) ? ["skipped", "system"] : ["confirmed", "user"])]));
  assert.equal((await actuals(recurringId)).length, 17);
  assert.equal((await purchases(owner)).length, 18, "17 payments and the second purchase");
});

test("contracts: a series the user ended, changed or deleted is never continued by an import, also with a plan made before", { timeout: 300_000 }, async () => {
  const rule = (series) => ({ frequency: "monthly", interval: 1, anchor_date: series.anchor });
  const changes = {
    stopped: (user, series) => ok(user, "recurring-lifecycle", { operation: "stop", recurringId: series.id }),
    "ended by the user on the same day": async (user, series) => {
      await ok(user, "update-expense", { expenseId: series.id, updates: { recurrence_rule: { ...rule(series), end_date: monthDay(-18, 20) } } });
      await ok(user, "update-expense", { expenseId: series.id, updates: { recurrence_rule: { ...rule(series), end_date: series.endDate } } });
    },
    "amount changed and changed back": async (user, series) => {
      await ok(user, "update-expense", { expenseId: series.id, updates: { amount_cents: 2500 } });
      await ok(user, "update-expense", { expenseId: series.id, updates: { amount_cents: 1990 } });
    },
    // The history guard refuses a plain delete; a wallet or data deletion soft-deletes the row like this.
    deleted: (_user, series) => sql(`update public.expenses set deleted_at = now(), deleted_reason = 'wallet_deleted' where id = ${literal(series.id)}`),
  };
  for (const [name, change] of Object.entries(changes)) {
    const owner = await actor();
    await importFile(owner, months([-20, -19, -18]));
    const [created] = await seriesOfUser(owner);
    const later = months([-17]);
    const before = await plan(owner, later);
    assert.equal(before.series[0]?.existingRecurringId, created.id, name);
    await change(owner, { ...created, anchor: monthDay(-20, 6) });
    const [changed] = await seriesOfUser(owner);

    assert.deepEqual((await plan(owner, later)).series, [], name);
    const stale = await saveWithPlan(owner, `import-${randomUUID()}:0-1`, later, before.series);
    assert.deepEqual(verdicts(stale), [[0, true, "-", "-", name === "deleted" ? "plain_series_unavailable" : "plain_unscheduled"]], `${name}: ${stale.text.slice(0, 600)}`);
    assert.deepEqual(await seriesOfUser(owner), [changed], `${name}: the series stays as the user left it`);
  }
  // Rows that do not keep its schedule do not continue it either.
  const owner = await actor();
  await importFile(owner, months([-20, -19, -18]));
  assert.deepEqual((await plan(owner, months([-10]))).series, []);
  // A purchase between two months takes no month: the next real payment is still that month's.
  const between = await importFile(owner, [row(monthDay(-18, 24), 19.9, "Synthetic Magazine")]);
  assert.deepEqual(verdicts(between.saved), [[0, true, "-", "-", "-"]]);
  const next = await importFile(owner, months([-17], { description: "Synthetic Magazine card payment" }));
  assert.deepEqual(links(next.saved), ["confirmed"]);
});

test("permissions: a Space member who may not edit an ended series does not continue it; its creator and an admin do", { timeout: 300_000 }, async () => {
  const [owner, creator, member] = [await actor(), await actor(), await actor()];
  const householdId = await sharedSpace(owner, [creator, member]);
  const scope = { householdId };
  await importFile(creator, months([-20, -19, -18]), scope);
  const [{ id: recurringId }] = await seriesOfUser(creator);

  const later = months([-17, -16, -15]);
  const before = await plan(creator, later, scope);
  assert.equal(before.series[0].existingRecurringId, recurringId);
  assert.deepEqual((await plan(member, later, scope)).series, [], "ordinary rows, no second series");
  // Even with another member's plan.
  const forged = await saveWithPlan(member, `import-${randomUUID()}:0-3`, later, before.series, scope);
  assert.deepEqual(links(forged), Array(3).fill("plain_unscheduled"), forged.text.slice(0, 900));
  assert.equal((await seriesOfUser(creator))[0].endDate, monthDay(-18, 6));
  assert.deepEqual(await seriesOfUser(member), []);

  for (const [user, offset] of [[creator, -17], [owner, -16]]) {
    const { saved } = await importFile(user, months([offset]), scope);
    assert.deepEqual(links(saved), ["confirmed"], saved.text.slice(0, 900));
    assert.equal((await seriesOfUser(creator))[0].endDate, monthDay(offset, 6));
  }

  const portfolio = unwrap(await owner.client.from("households").insert({
    name: "Synthetic Portfolio", owner_id: owner.id, currency: "EUR", is_portfolio: true,
  }).select("id").single()).id;
  const inPortfolio = { householdId: portfolio, isPortfolio: true };
  await importFile(owner, months([-20, -19, -18]), inPortfolio);
  const continued = await importFile(owner, months([-17, -16]), inPortfolio);
  assert.deepEqual(links(continued.saved), ["confirmed", "confirmed"]);
  assert.deepEqual((await seriesOfUser(owner)).map(({ endDate }) => endDate), [monthDay(-16, 6)]);
});

test("regression: a series that keeps failing leaves an ended series as it was; its rows are then saved as ordinary transactions, once", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await importFile(owner, months([-20, -19, -18]));
  const [{ id: recurringId }] = await seriesOfUser(owner);
  const state = async () => ({
    series: await sqlJson(`select to_jsonb(e) as row from public.expenses e where id = ${literal(recurringId)}`),
    ledger: await ledger(recurringId),
    marker: await sqlJson(`select ended_on::text from public.import_ended_recurring_series where recurring_id = ${literal(recurringId)}`),
  });
  const before = await state();

  // Two identical purchases, a healthy series and an ordinary row travel with the failing series.
  const transactions = [
    ...months([-17, -16, -15]), row(monthDay(-16, 6), 19.9, "Synthetic Magazine"),
    ...[-3, -2, -1].map((offset) => row(monthDay(offset, 9), 7, "Synthetic Radio")),
    row(monthDay(-1, 20), 3.5, "Synthetic Bakery"),
  ];
  const { series } = await plan(owner, transactions);
  assert.deepEqual(series.map(({ rowIndexes }) => rowIndexes), [[0, 1, 2], [4, 5, 6]]);
  // The first series also holds the identical row, so both are sent in one failing call.
  series[0].rowIndexes = [0, 1, 2, 3];
  const trace = `import-${randomUUID()}:0-8`;
  const name = `synthetic_series_failure_${owner.id.replaceAll("-", "").slice(0, 12)}`;
  await sql(`
    create function public.${name}() returns trigger language plpgsql as $f$ begin raise exception 'synthetic permanent failure'; end $f$;
    create trigger ${name} before insert on public.expenses for each row
      when (new.parent_recurring_id = ${literal(recurringId)}::uuid and new.date = ${literal(monthDay(-15, 6))}::date)
      execute function public.${name}();`);
  try {
    let healthy = "confirmed";
    for (let answer = 1; answer <= 3; answer += 1) {
      const failed = await saveWithPlan(owner, trace, transactions, series);
      assert.equal(failed.status, 200, failed.text.slice(0, 600));
      assert.deepEqual(verdicts(failed).filter(([index]) => index < 4),
        [0, 1, 2, 3].map((index) => [index, false, "-", "RECURRING_SERIES_SAVE_FAILED", "-"]), failed.text.slice(0, 900));
      assert.deepEqual(links(failed).slice(4, 7), Array(3).fill(healthy));
      healthy = "replayed";
      assert.deepEqual(await state(), before, "a failed save changes nothing");
    }
    // The end of the retries: the same request; only the failed rows lose their series.
    const [, radio] = series;
    const normal = await saveWithPlan(owner, trace, transactions, [radio]);
    assert.deepEqual(verdicts(normal), [
      ...[0, 1, 2, 3].map((index) => [index, true, "-", "-", "-"]),
      ...[4, 5, 6].map((index) => [index, false, "request", "-", "replayed"]),
      [7, false, "request", "-", "-"],
    ], normal.text.slice(0, 1200));
    // Its reply may be lost too.
    const again = await saveWithPlan(owner, trace, transactions, [radio]);
    assert(verdicts(again).every(([, , kind]) => kind === "request"), again.text.slice(0, 900));
  } finally {
    await sql(`drop trigger if exists ${name} on public.expenses; drop function if exists public.${name}();`);
  }
  // A late retry of the original request changes nothing either.
  const late = await saveWithPlan(owner, trace, transactions, series);
  assert(verdicts(late).every(([, , kind]) => kind === "request"), late.text.slice(0, 900));
  assert.deepEqual(await state(), before);
  assert.deepEqual((await purchases(owner)).map(({ date, amount_cents }) => [date, amount_cents]).sort(),
    [...months([-20, -19, -18]), ...transactions].map(({ date, amount }) => [date, Math.round(amount * 100)]).sort(), "every row is stored once");
});

test("regression: a late last payment of an ended series is linked once, in any request order, saved twice at once or sent again by an overlapping file", { timeout: 300_000 }, async () => {
  const late = (offset, extra) => row(monthDay(offset, 9), 19.9, "Synthetic Magazine", extra);
  const later = [...months([-17, -16]), late(-15)];
  const chunkOf = (user, series, start, end) => saveWithPlan(user, `import-${randomUUID()}:${start}-${end}`, later.slice(start, end),
    [{ ...series[0], rowIndexes: Array.from({ length: end - start }, (_, index) => index) }]);
  // Two saves at once; one told to try again sends the same request again.
  const atOnce = (user, transactions, serieses) => Promise.all(serieses.map(async (entry) => {
    const trace = `import-${randomUUID()}:0-${transactions.length}`;
    let reply = await saveWithPlan(user, trace, transactions, entry);
    if (verdicts(reply).some(([, , , code]) => code === "RECURRING_SERIES_SAVE_FAILED")) {
      assert.deepEqual(reply.body.recurringSeries.map(({ status, reason }) => [status, reason]), [["failed", "RECURRING_SERIES_CONCURRENT_SAVE"]]);
      reply = await saveWithPlan(user, trace, transactions, entry);
    }
    assert(verdicts(reply).every(([, success, kind]) => success || kind !== "-"), reply.text.slice(0, 900));
  }));
  const expectSix = async (user, recurringId, label) => {
    assert.deepEqual(await seriesOfUser(user), [{ id: recurringId, endDate: monthDay(-15, 6), deleted: false }], label);
    assert.deepEqual((await actuals(recurringId)).map(({ date, slot }) => [date, slot]),
      [...[-20, -19, -18, -17, -16].map((offset) => [monthDay(offset, 6), monthDay(offset, 6)]), [monthDay(-15, 9), monthDay(-15, 6)]], label);
    assert((await ledger(recurringId)).every(({ status }) => status === "confirmed"), label);
    assert.equal((await purchases(user)).length, 6, `${label}: every payment is stored once`);
  };

  const inParts = await actor();
  const { recurringId } = (await importFile(inParts, months([-20, -19, -18]))).saved.body.recurringSeries[0];
  const { series } = await plan(inParts, later);
  assert.deepEqual(links(await chunkOf(inParts, series, 0, 2)), ["confirmed", "confirmed"]);
  assert.deepEqual(links(await chunkOf(inParts, series, 2, 3)), ["confirmed"]);
  await expectSix(inParts, recurringId, "last rows second");

  const twice = await actor();
  const created = (await importFile(twice, months([-20, -19, -18]))).saved.body.recurringSeries[0];
  const same = (await plan(twice, later)).series;
  await atOnce(twice, later, [same, same]);
  await expectSix(twice, created.recurringId, "saved twice at once");

  // The same new file planned and saved twice at once: one series, every row (also an identical one) once.
  const fresh = await actor();
  const file = [...months([-3, -2, -1]), ...months([-1])];
  const plans = await Promise.all([plan(fresh, file), plan(fresh, file)]);
  await atOnce(fresh, file, plans.map((entry) => entry.series));
  assert.equal((await seriesOfUser(fresh)).length, 1);
  assert.equal((await purchases(fresh)).length, 4);

  // Planned twice and saved in two requests each, interleaved: still one series.
  const mixed = await actor();
  const whole = months([-6, -5, -4, -3, -2, -1]);
  const [one, two] = await Promise.all([plan(mixed, whole), plan(mixed, whole)]);
  for (const [{ series: planned }, start] of [[one, 0], [two, 0], [two, 3], [one, 3]]) {
    const reply = await saveWithPlan(mixed, `import-${randomUUID()}:${start}-${start + 3}`, whole.slice(start, start + 3), [{ ...planned[0], rowIndexes: [0, 1, 2] }]);
    assert(verdicts(reply).every(([, success, kind]) => success || kind !== "-"), reply.text.slice(0, 900));
  }
  const [single, ...others] = await seriesOfUser(mixed);
  assert.deepEqual(others, []);
  assert.deepEqual((await ledger(single.id)).map(({ status }) => status), Array(6).fill("confirmed"));
  assert.equal((await purchases(mixed)).length, 6);

  // Two files planned at once that hold two subscriptions alike in name and first date, at the same
  // price, nearly the same or 1.5% apart: every payment is stored.
  for (const [cents, seriesCount] of [[10000, 1], [10050, 1], [10150, 2]]) {
    const subscriber = await actor();
    const policy = (name, amount) => [-3, -2, -1].map((offset) => row(monthDay(offset, 1), amount, "Synthetic Insurance", { description: `Policy ${name}` }));
    const files = [policy("A", 100), policy("B", cents / 100)];
    const planned = await Promise.all(files.map((rows) => plan(subscriber, rows)));
    for (const [index, rows] of files.entries()) {
      const reply = await saveWithPlan(subscriber, `import-${randomUUID()}:0-3`, rows, planned[index].series);
      assert(verdicts(reply).every(([, success]) => success), reply.text.slice(0, 900));
    }
    assert.deepEqual((await purchases(subscriber)).map(({ amount_cents }) => amount_cents).sort((a, b) => a - b), [10000, 10000, 10000, cents, cents, cents]);
    assert.equal((await seriesOfUser(subscriber)).length, seriesCount);
  }

  // The next statement holds the late payment again, described differently: alone, then with the next month.
  const renamed = { description: "Synthetic Magazine card payment" };
  const alone = await importFile(inParts, [late(-15, renamed)]);
  assert.deepEqual(verdicts(alone.saved), [[0, false, "recurring_occurrence", "-", "duplicate_occurrence"]]);
  await expectSix(inParts, recurringId, "sent again alone");
  const overlapping = await importFile(inParts, [late(-15, renamed), ...months([-14])]);
  assert.deepEqual(verdicts(overlapping.saved), [[0, false, "recurring_occurrence", "-", "duplicate_occurrence"], [1, true, "-", "-", "confirmed"]]);
  assert.deepEqual((await seriesOfUser(inParts)).map(({ endDate }) => endDate), [monthDay(-14, 6)]);
  assert.equal((await purchases(inParts)).length, 7);
});

test("regression: a payment is a duplicate only of the same recorded payment; when in doubt it is stored", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const anchor = monthDay(-6, 20);
  const template = (await ok(owner, "save-expense", {
    amount: 30, category: "fitness", currency: "EUR", date: anchor, description: "Gym membership", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor },
  })).data;
  const paid = (date, description, amount = 30) => row(date, amount, "Gym membership", { category: "fitness", description });
  const byHand = (offset) => ok(owner, "confirm-recurring-occurrence", {
    recurringId: template.id, scheduledOccurrenceDate: monthDay(offset, 20), paidDate: monthDay(offset, 20), amount: 30,
    accountId: null, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  });
  const verdict = async (...rows) => links((await importFile(owner, rows)).saved);

  // Recorded by hand; the bank booked it after a weekend: the same payment.
  await byHand(-5);
  assert.deepEqual(await verdict(paid(monthDay(-5, 23), "Card 1")), ["duplicate_occurrence"]);
  // A purchase eleven days before a payment recorded by hand is another one.
  await byHand(-4);
  assert.deepEqual(await verdict(paid(monthDay(-4, 9), "Card 2")), ["plain_same_slot"]);
  // A purchase of an earlier file took the month; the real payment of a later file is stored.
  assert.deepEqual(await verdict(paid(monthDay(-3, 9), "Card 3")), ["confirmed"]);
  assert.deepEqual(await verdict(paid(monthDay(-3, 20), "Card 4")), ["plain_same_slot"]);
  // Overlapping files: a slightly different amount or a moved date is not certain, the same values are.
  assert.deepEqual(await verdict(paid(monthDay(-2, 20), "Card 5")), ["confirmed"]);
  assert.deepEqual(await verdict(paid(monthDay(-2, 20), "Card 6", 30.2)), ["plain_same_slot"]);
  assert.deepEqual(await verdict(paid(monthDay(-2, 22), "Card 7")), ["plain_same_slot"]);
  assert.deepEqual(await verdict(paid(monthDay(-2, 20), "Card 8")), ["duplicate_occurrence"]);
  // Two payments of one day and amount, one of them recorded: the other is stored.
  assert.deepEqual((await verdict(paid(monthDay(-2, 20), "Card 5"), paid(monthDay(-2, 20), "Card 9"))).sort(), ["-", "stored_slot_taken"]);
  assert.equal((await purchases(owner)).length, 9);
  assert.equal((await actuals(template.id)).length, 4);
});

test("regression: one recorded payment stands for one row: any row order, its own wallet, once, and its amount", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const openingWallet = async (name) => (await ok(owner, "save-wallet", { name, currency: "EUR", openingBalanceCents: 100_000 })).data;
  const [first, second] = [await openingWallet("Synthetic first wallet"), await openingWallet("Synthetic second wallet")];
  const anchor = monthDay(-7, 20);
  const template = (await ok(owner, "save-expense", {
    amount: 30, category: "fitness", currency: "EUR", date: anchor, description: "Gym membership", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor },
  })).data;
  const paid = (date, description, extra = {}) => row(date, 30, "Gym membership", { category: "fitness", description, ...extra });
  const byHand = (offset, amount = 30) => ok(owner, "confirm-recurring-occurrence", {
    recurringId: template.id, scheduledOccurrenceDate: monthDay(offset, 20), paidDate: monthDay(offset, 20), amount,
    accountId: null, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  });
  const verdict = async (...rows) => links((await importFile(owner, rows)).saved);
  const stored = async () => (await purchases(owner)).length;

  // Two payments of one day and amount, one recorded: the file's order does not matter.
  for (const [offset, order] of [[-6, ["B", "A"]], [-5, ["A", "B"]]]) {
    assert.deepEqual(await verdict(paid(monthDay(offset, 20), "Card A")), ["confirmed"]);
    const before = await stored();
    await verdict(...order.map((name) => paid(monthDay(offset, 20), `Card ${name}`)));
    assert.equal(await stored(), before + 1, order.join());
    // The whole file again adds nothing.
    await verdict(...order.map((name) => paid(monthDay(offset, 20), `Card ${name}`)));
    assert.equal(await stored(), before + 1, `${order.join()} again`);
  }
  // Also when the plan is stale and names the other row.
  const both = [paid(monthDay(-5, 20), "Card C"), paid(monthDay(-5, 20), "Card A")];
  const stale = await saveWithPlan(owner, `import-${randomUUID()}:0-2`, both, [{
    seriesId: randomUUID(), rowIndexes: [0], existingRecurringId: template.id, firstDate: monthDay(-5, 20), lastDate: monthDay(-5, 20),
  }]);
  assert.deepEqual(links(stale), ["plain_same_slot", "-"], stale.text.slice(0, 900));

  // The same day and amount from another wallet is another payment.
  assert.deepEqual(await verdict(paid(monthDay(-4, 20), "Card D", { accountId: first.id })), ["confirmed"]);
  assert.deepEqual(await verdict(paid(monthDay(-4, 20), "Card E", { accountId: second.id })), ["plain_same_slot"]);

  // A payment recorded by hand stands for one row, whenever that row is sent again.
  await byHand(-3);
  assert.deepEqual(await verdict(paid(monthDay(-3, 21), "Card F")), ["duplicate_occurrence"]);
  assert.deepEqual(await verdict(paid(monthDay(-3, 26), "Card G")), ["plain_same_slot"]);
  assert.deepEqual(await verdict(paid(monthDay(-3, 21), "Card F exported again")), ["duplicate_occurrence"]);
  // An overlapping file with a purchase on the recorded day too: only that purchase is new.
  let before = await stored();
  assert.deepEqual((await verdict(paid(monthDay(-3, 20), "Card X"), paid(monthDay(-3, 21), "Card F"))).sort(), ["-", "duplicate_occurrence"]);
  assert.equal(await stored(), before + 1);
  // A payment entered by hand that a file's identical row linked stands for that row.
  await ok(owner, "save-expense", {
    amount: 30, category: "fitness", currency: "EUR", date: monthDay(-1, 20), description: "Card L", merchant: "Gym membership",
    accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  });
  assert.deepEqual(await verdict(paid(monthDay(-1, 20), "Card L")), ["linked_stored"]);
  before = await stored();
  assert.deepEqual(await verdict(paid(monthDay(-1, 23), "Card M")), ["plain_same_slot"]);
  assert.equal(await stored(), before + 1);
  // Another amount recorded by hand is another payment.
  await byHand(-2, 90);
  assert.deepEqual(await verdict(paid(monthDay(-2, 22), "Card H")), ["plain_same_slot"]);
});

// --- The server-only tables behind the rules above ---

const serverTables = ["import_ended_recurring_series", "import_matched_recurring_payments"];
// A monthly series whose payments are entered by hand.
async function seriesByHand(owner, scope = {}) {
  const anchor = monthDay(-6, 20);
  const template = (await ok(owner, "save-expense", {
    amount: 30, category: "fitness", currency: "EUR", date: anchor, description: "Gym membership", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor }, ...scope,
  })).data;
  const byHand = async (offset) => {
    const id = randomUUID();
    await ok(owner, "confirm-recurring-occurrence", {
      recurringId: template.id, scheduledOccurrenceDate: monthDay(offset, 20), paidDate: monthDay(offset, 20), amount: 30,
      description: "Gym membership", accountId: null, clientRecordId: id, idempotencyKey: randomUUID(),
    });
    return id;
  };
  return { template, byHand, paid: (date, description) => row(date, 30, "Gym membership", { category: "fitness", description }) };
}
const marks = async (ids) => (await sqlJson(`select transaction_id from public.import_matched_recurring_payments
  where transaction_id in (${ids.map(literal).join(", ")})`)).length;

test("security: only the server reaches the import tables, through functions with a fixed search path", { timeout: 120_000 }, async () => {
  assert.deepEqual(await sqlJson(`
    select c.relname as name, c.relrowsecurity as rls,
      exists (select 1 from unnest(array['anon', 'authenticated', 'service_role']) r(role)
        cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(privilege)
        where has_table_privilege(r.role, c.oid, p.privilege)) as granted,
      (select count(*)::int from pg_policy policy where policy.polrelid = c.oid) as policies
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in (${serverTables.map(literal).join(", ")}) order by 1`),
  serverTables.map((name) => ({ name, rls: true, granted: false, policies: 0 })));
  const functions = await sqlJson(`
    select p.proname as name, p.prosecdef as definer, coalesce(array_to_string(p.proconfig, ','), '') like '%search_path=%' as fixed,
      has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute') as open
    from pg_proc p where p.pronamespace = 'public'::regnamespace and (${serverTables.map((name) => `p.prosrc like '%${name}%'`).join(" or ")}) order by 1`);
  assert(functions.length >= 7, JSON.stringify(functions));
  assert.deepEqual(functions.filter(({ definer, fixed, open }) => !definer || !fixed || open), []);
  const user = await actor();
  for (const table of serverTables) {
    const id = table === serverTables[0] ? "recurring_id" : "transaction_id";
    assert.equal((await user.client.from(table).select("*")).error?.code, "42501", table);
    assert.equal((await user.client.from(table).insert({ [id]: randomUUID() })).error?.code, "42501", table);
  }
});

test("lifecycle: undo, delete, Space deletion, financial reset, account deletion and permanent deletion leave no mark, and the row is imported again", { timeout: 300_000 }, async () => {
  const removals = {
    undo: (owner, { template }) => ok(owner, "unconfirm-recurring-occurrence", { recurringId: template.id, scheduledOccurrenceDate: monthDay(-3, 20) }),
    delete: (owner, { payment }) => ok(owner, "delete-expense", { expenseId: payment }),
    "permanent deletion of the payment": (_owner, { payment }) => sql(`
      delete from public.recurring_occurrences where actual_transaction_id = ${literal(payment)};
      delete from public.expenses where id = ${literal(payment)};`),
    "Space deletion": async (owner, { householdId }) => assert.ifError((await owner.client.rpc("delete_household", { p_household_id: householdId })).error),
    "financial reset": async (owner) => assert.equal(unwrap(await owner.client.rpc("reset_user_financial_data"))?.success, true),
    "account deletion": async (owner) => assert.equal(unwrap(await owner.client.rpc("delete_user_account"))?.success, true),
  };
  for (const [name, remove] of Object.entries(removals)) {
    const owner = await actor();
    const householdId = name === "Space deletion"
      ? unwrap(await owner.client.from("households").insert({ name: "Synthetic marked Space", owner_id: owner.id, currency: "EUR" }).select("id").single()).id
      : null;
    const scope = householdId ? { householdId } : {};
    const { template, byHand, paid } = await seriesByHand(owner, scope);
    const payment = await byHand(-3);
    assert.deepEqual(links((await importFile(owner, [paid(monthDay(-3, 21), "Card 1")], scope)).saved), ["duplicate_occurrence"], name);
    const ended = (await importFile(owner, months([-20, -19, -18]), scope)).saved.body.recurringSeries[0].recurringId;
    const endedRecords = async () => (await sqlJson(`select 1 as one from public.import_ended_recurring_series where recurring_id = ${literal(ended)}`)).length;
    assert.deepEqual([await marks([payment]), await endedRecords()], [1, 1], name);

    await remove(owner, { template, payment, householdId });
    assert.equal(await marks([payment]), 0, name);
    if (["Space deletion", "financial reset", "account deletion"].includes(name)) assert.equal(await endedRecords(), 0, name);
    else assert.deepEqual(links((await importFile(owner, [paid(monthDay(-3, 21), "Card 1")])).saved), ["confirmed"], `${name}: the row is not skipped`);
  }
});

test("concurrency: two imports at once, of one user or of two Space members, cannot both use one payment entered by hand", { timeout: 300_000 }, async () => {
  const [owner, member] = [await actor(), await actor()];
  const householdId = await sharedSpace(owner, [member]);
  for (const [name, users, scope] of [["one user", [member, member], {}], ["two members", [member, owner], { householdId }]]) {
    const { template, byHand, paid } = await seriesByHand(member, scope);
    const payment = await byHand(-3);
    const files = [[paid(monthDay(-3, 21), "Card 1")], [paid(monthDay(-3, 22), "Card 2")]];
    const plans = await Promise.all(files.map((file, index) => plan(users[index], file, scope)));
    assert.deepEqual(plans.map(({ series }) => series[0]?.existingRecurringId), [template.id, template.id], name);
    // Both saves wait for the series before either decides.
    const replies = await overlapWrites("select id from public.expenses where id = :'fixture_id' for update;", template.id,
      files.map((file, index) => () => saveWithPlan(users[index], `import-${randomUUID()}:0-1`, file, plans[index].series, scope)));
    assert.deepEqual(replies.flatMap(links).sort(), ["duplicate_occurrence", "plain_same_slot"], name);
    assert.equal(await marks([payment]), 1, name);
  }
});

test("regression: a failed import leaves no mark on a payment entered by hand", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const { template, byHand, paid } = await seriesByHand(owner);
  const [third, second] = [await byHand(-3), await byHand(-2)];
  const file = [paid(monthDay(-2, 21), "Card 3"), paid(monthDay(-1, 20), "Card 4")];
  const { series } = await plan(owner, file);
  assert.deepEqual(series.map(({ rowIndexes }) => rowIndexes), [[0, 1]]);
  // An ordinary row that is the payment itself, next to a series row that fails.
  const taken = [paid(monthDay(-3, 20), "Gym membership"), paid(monthDay(-1, 20), "Card 4")];
  const saveTaken = () => saveWithPlan(owner, `import-${randomUUID()}:0-2`, taken, [{
    ...series[0], seriesId: randomUUID(), rowIndexes: [1], firstDate: monthDay(-1, 20), lastDate: monthDay(-1, 20),
  }]);
  const name = `synthetic_mark_failure_${owner.id.replaceAll("-", "").slice(0, 12)}`;
  await sql(`
    create function public.${name}() returns trigger language plpgsql as $f$ begin raise exception 'synthetic failure'; end $f$;
    create trigger ${name} before insert on public.expenses for each row
      when (new.parent_recurring_id = ${literal(template.id)}::uuid and new.date = ${literal(monthDay(-1, 20))}::date)
      execute function public.${name}();`);
  try {
    const failed = await saveWithPlan(owner, `import-${randomUUID()}:0-2`, file, series);
    assert.deepEqual(verdicts(failed), [0, 1].map((index) => [index, false, "-", "RECURRING_SERIES_SAVE_FAILED", "-"]), failed.text.slice(0, 900));
    // Also the mark for an ordinary row, written before the series' rows.
    assert.equal(verdicts(await saveTaken())[1][3], "RECURRING_SERIES_SAVE_FAILED");
    assert.equal(await marks([third]), 0);
  } finally {
    await sql(`drop trigger if exists ${name} on public.expenses; drop function if exists public.${name}();`);
  }
  assert.equal(await marks([second]), 0);
  // Without the failure the same request does leave that mark.
  assert.deepEqual(links(await saveTaken()), ["-", "confirmed"]);
  assert.equal(await marks([third]), 1);
  // The payment still stands for the row that is imported next.
  assert.deepEqual(links((await importFile(owner, [paid(monthDay(-2, 22), "Card 5")])).saved), ["duplicate_occurrence"]);
});

// Payments deleted before 20261222165000 left their slot recorded as paid. A
// one-time repair (20261222167000) resets the recent ones with
// reset_deleted_recurring_payment_v1; the older ones stay as they are.
test("regression: a file pays a slot whose payment was deleted, repaired or not, and the repair keeps the record that an import ended the series", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const { recurringId } = (await importFile(owner, months([-20, -19, -18]))).saved.body.recurringSeries[0];
  const [left, repaired] = await actuals(recurringId);
  // The reason Undo uses: the slot is not reset with it, as before 20261222165000.
  await sql(`update public.expenses set deleted_at = now(), deleted_reason = 'recurring_occurrence_unconfirmed'
    where id in (${literal(left.id)}, ${literal(repaired.id)})`);
  assert.deepEqual((await ledger(recurringId)).map(({ status }) => status), ["confirmed", "confirmed", "confirmed"]);
  await sql(`select public.reset_deleted_recurring_payment_v1(${literal(repaired.id)})`);
  assert.deepEqual((await ledger(recurringId)).map(({ status }) => status), ["confirmed", "pending", "confirmed"]);
  assert.equal((await sqlJson(`select 1 as one from public.import_ended_recurring_series where recurring_id = ${literal(recurringId)}`)).length, 1);

  assert.deepEqual(links((await importFile(owner, months([-20, -19]))).saved), ["confirmed", "confirmed"]);
  const paid = await ledger(recurringId);
  assert.deepEqual(paid.map(({ status }) => status), ["confirmed", "confirmed", "confirmed"]);
  assert.deepEqual(paid.map((slot) => slot.actual_transaction_id), (await actuals(recurringId)).map(({ id }) => id));
  assert.equal((await purchases(owner)).length, 3);
  // The series still counts as ended by an import: a later file continues it.
  assert.deepEqual(links((await importFile(owner, months([-17]))).saved), ["confirmed"]);
  assert.deepEqual((await seriesOfUser(owner)).map(({ id, endDate }) => [id, endDate]), [[recurringId, monthDay(-17, 6)]]);
});
