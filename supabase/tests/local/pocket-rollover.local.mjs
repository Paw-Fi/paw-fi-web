import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, ok, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Pocket detail "carried over" reads against the disposable stack:
// get_pocket_rollover_history_v2 (Mobile pocket_details_provider.dart and
// Desktop fetchDashboardPocketRolloverHistory, both with p_limit_months 12)
// and get_pocket_rollover_breakdown_v2 (Mobile only). Both clients fall back
// to the v1 reads only when v2 is missing (42883), so v1 is not exercised.
// Every value is worked out by hand from the cycle rules in
// get_pocket_rollover_cycles_v2 (20261212090000): incoming = the previous
// saved cycle's carry when rollover is on; carry = remaining, 0 when rollover
// is off, 0 for a negative remaining unless negative carry is on, capped by
// rollover_cap_cents. Each history row must also agree with the month read
// the same app shows above it (Mobile get_pockets_month_v4, Desktop v3).
// `sql()` only seeds one provider-owned FX quote and reads stored rows.
// Edge endpoints exercised (register in backend-inventory.mjs): "save-expense",
// "update-financial-month-start-day", "confirm-recurring-occurrence",
// "unconfirm-recurring-occurrence", "skip-recurring-occurrence",
// "households-create-invite", "households-accept-invite" (via sharedSpace).

const rpc = async (user, name, args) => unwrap(await user.client.rpc(name, args));
const scopeOf = (householdId) => (householdId ? "household" : "personal");

async function save(user, { month, revision, snapshot, currency = "EUR", householdId = null }) {
  const reply = await rpc(user, "save_pockets_month_v1", {
    p_user_id: user.id, p_scope: scopeOf(householdId), p_household_id: householdId, p_period_month: month,
    p_currency: currency, p_expected_revision: revision, p_mutation_id: randomUUID(), p_snapshot: snapshot,
  });
  assert.equal(reply.success, true, JSON.stringify(reply));
  return reply;
}

const monthArgs = (user, { month, currency = "EUR", householdId = null, projected = true }) => ({
  p_user_id: user.id, p_scope: scopeOf(householdId), p_budget_month: month, p_household_id: householdId,
  p_currency: currency, p_include_projected_recurring: projected,
});
// Installed clients still ask for forecasts by default (projected = true).
const mobileMonth = (user, query) => rpc(user, "get_pockets_month_v4", monthArgs(user, query));
const desktopMonth = (user, query) => rpc(user, "get_pockets_month_v3", monthArgs(user, query));

// Exactly the parameters Mobile and Desktop send.
const historyArgs = (user, { month, group, currency = "EUR", householdId = null, limit = 12, actorId = user.id }) => ({
  p_user_id: actorId, p_scope: scopeOf(householdId), p_household_id: householdId, p_currency: currency,
  p_rollover_group_id: group, p_budget_month: month, p_limit_months: limit,
});
const history = (user, query) => rpc(user, "get_pocket_rollover_history_v2", historyArgs(user, query));
const breakdownArgs = (user, query) => {
  const { p_limit_months: _limit, ...args } = historyArgs(user, query);
  return args;
};
const breakdown = (user, query) => rpc(user, "get_pocket_rollover_breakdown_v2", breakdownArgs(user, query));

async function spend(user, fields) {
  const reply = await ok(user, "save-expense", {
    accountId: null, currency: "EUR", categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...fields,
  });
  assert.equal(reply.success, true);
  return reply.data;
}
const assign = (user, changes) => rpc(user, "set_pocket_transaction_assignments_v1", {
  p_user_id: user.id, p_mutation_id: randomUUID(), p_changes: changes,
});
const pocketNamed = (snapshot, name) => {
  const pocket = snapshot.envelopes.find((envelope) => envelope.name === name);
  assert(pocket, `Pocket ${name} is missing`);
  return pocket;
};
const idsByName = (snapshot) => Object.fromEntries(snapshot.envelopes.map(({ name, id }) => [name, id]));

// One history row as get_pocket_rollover_cycles_v2 reports it. The caller
// gives the hand-derived base, incoming, spent and carry; available and
// remaining follow from base + incoming - spent (no opening or override here).
function cycle({ period, budget, name, base, incoming = 0, spent, carry, enabled = true, negative = false,
  cap = null, capApplied = 0, dropped = 0, fxMissing = 0 }) {
  const effective = enabled ? incoming : 0;
  return {
    period_month: period, budget_month: budget ?? `${period.slice(0, 8)}01`, name,
    base_budget_cents: base, rollover_from_previous_cents: effective, automatic_incoming_cents: enabled ? incoming : 0,
    opening_rollover_cents: 0, effective_carry_over_cents: effective, carry_override_cents: null,
    available_budget_cents: base + effective, spent_cents: spent, remaining_cents: base + effective - spent,
    carry_to_next_cents: carry, rollover_enabled: enabled, rollover_negative: negative, rollover_cap_cents: cap,
    cap_applied_cents: capApplied, negative_dropped_cents: dropped, rollover_calculation_version: 2,
    fx_missing_count: fxMissing,
  };
}

// The Pocket card in the month read (Mobile v4 and Desktop v3) shows the same
// numbers as that month's row of the "carried over" history.
async function assertMonthAgrees(user, query, group, row) {
  for (const [label, read] of [["Mobile v4", mobileMonth], ["Desktop v3", desktopMonth]]) {
    const month = await read(user, { ...query, month: row.budget_month });
    assert.equal(month.period_month, row.period_month, `${label} cycle start for ${row.budget_month}`);
    const pocket = month.envelopes.find(({ pocket_id }) => pocket_id === group);
    assert(pocket, `${label}: Pocket ${row.name} in ${row.budget_month}`);
    assert.deepEqual({
      base: pocket.base_budget_amount_cents, incoming: pocket.automatic_incoming_cents,
      fromPrevious: pocket.rollover_from_previous_cents, effective: pocket.effective_carry_over_cents,
      available: pocket.available_budget_cents, spent: pocket.spent_cents, remaining: pocket.remaining_cents,
      enabled: pocket.rollover_enabled, negative: pocket.rollover_negative, cap: pocket.rollover_cap_cents,
    }, {
      base: row.base_budget_cents, incoming: row.automatic_incoming_cents,
      fromPrevious: row.rollover_from_previous_cents, effective: row.effective_carry_over_cents,
      available: row.available_budget_cents, spent: row.spent_cents, remaining: row.remaining_cents,
      enabled: row.rollover_enabled, negative: row.rollover_negative, cap: row.rollover_cap_cents,
    }, `${label} ${row.name} ${row.budget_month}`);
  }
}

// History through `month` equals `expected`, and every row agrees with the month read.
async function assertHistory(user, query, expected) {
  const rows = await history(user, query);
  assert.deepEqual(rows, expected, `history of ${expected[0]?.name} through ${query.month}`);
  for (const row of rows) await assertMonthAgrees(user, query, query.group, row);
  return rows;
}

test("pocket-rollover: underspend carries forward, overspend carries only when negative carry is on, rollover off carries nothing, and every row matches the month read", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const [jan, feb, mar, apr] = ["2025-01-01", "2025-02-01", "2025-03-01", "2025-04-01"];
  const dining = randomUUID();
  const groceries = randomUUID();
  const plan = (groceriesRollover, extra = {}) => ({
    totalBudgetCents: 18000, pockets: [
      { name: "Dining", budgetAmountCents: 10000, rolloverGroupId: dining, rolloverEnabled: true, rolloverNegative: false,
        categories: ["entertainment"], ...extra.Dining },
      { name: "Groceries", budgetAmountCents: 8000, rolloverGroupId: groceries, rolloverEnabled: groceriesRollover,
        categories: ["groceries"], ...extra.Groceries },
    ],
  });
  // Groceries rollover is off in January and February, on from March.
  for (const [month, on] of [[jan, false], [feb, false], [mar, true], [apr, true]]) {
    await save(owner, { month, revision: 0, snapshot: plan(on) });
  }
  for (const [amount, category, date] of [
    [60, "entertainment", "2025-01-10"], [150, "entertainment", "2025-02-10"], [25, "entertainment", "2025-03-10"],
    [30, "groceries", "2025-01-12"], [90, "groceries", "2025-02-12"], [50, "groceries", "2025-03-12"],
    [10, "groceries", "2025-04-12"],
  ]) await spend(owner, { amount, category, date });

  // Dining: Jan 10000 - 6000 = 4000 carried; Feb 14000 - 15000 = -1000 dropped
  // (negative carry off); Mar 10000 - 2500 = 7500 carried into April.
  const d = (period, fields) => cycle({ period, name: "Dining", base: 10000, ...fields });
  await assertHistory(owner, { month: apr, group: dining }, [
    d(jan, { spent: 6000, carry: 4000 }),
    d(feb, { incoming: 4000, spent: 15000, carry: 0, dropped: 1000 }),
    d(mar, { spent: 2500, carry: 7500 }),
    d(apr, { incoming: 7500, spent: 0, carry: 17500 }),
  ]);
  // Groceries: nothing carries while rollover is off (Jan 5000 left, Feb 1000
  // over); March starts from 0 and carries its 3000 into April.
  const g = (period, fields) => cycle({ period, name: "Groceries", base: 8000, ...fields });
  await assertHistory(owner, { month: apr, group: groceries }, [
    g(jan, { enabled: false, spent: 3000, carry: 0 }),
    g(feb, { enabled: false, spent: 9000, carry: 0 }),
    g(mar, { spent: 5000, carry: 3000 }),
    g(apr, { incoming: 3000, spent: 1000, carry: 10000 }),
  ]);
  // The history ends at the month asked for, newest months first when limited.
  assert.deepEqual((await history(owner, { month: feb, group: dining })).map(({ budget_month }) => budget_month), [jan, feb]);
  assert.deepEqual((await history(owner, { month: apr, group: dining, limit: 2 })).map(({ budget_month }) => budget_month), [mar, apr]);
  assert.deepEqual(await history(owner, { month: apr, group: dining, currency: "USD" }), [], "another currency has no cycles");
  assert.deepEqual(await history(owner, { month: apr, group: randomUUID() }), []);

  // February carries its overspend once negative carry is turned on there.
  const febIds = idsByName(await mobileMonth(owner, { month: feb }));
  await save(owner, { month: feb, revision: 1, snapshot: plan(false, {
    Dining: { id: febIds.Dining, rolloverNegative: true }, Groceries: { id: febIds.Groceries },
  }) });
  // March's own cap: 6500 left, at most 5000 carries (1500 held back).
  const marIds = idsByName(await mobileMonth(owner, { month: mar }));
  await save(owner, { month: mar, revision: 1, snapshot: plan(true, {
    Dining: { id: marIds.Dining, rolloverCapCents: 5000 }, Groceries: { id: marIds.Groceries },
  }) });
  await assertHistory(owner, { month: apr, group: dining }, [
    d(jan, { spent: 6000, carry: 4000 }),
    d(feb, { incoming: 4000, spent: 15000, carry: -1000, negative: true }),
    d(mar, { incoming: -1000, spent: 2500, carry: 5000, cap: 5000, capApplied: 1500 }),
    d(apr, { incoming: 5000, spent: 0, carry: 15000 }),
  ]);

  // The breakdown sheet for March: what came in and what goes to April.
  const marchHistory = await history(owner, { month: mar, group: dining });
  assert.deepEqual(await breakdown(owner, { month: mar, group: dining }), {
    period_month: mar, currency: "EUR", total_incoming_rollover_cents: -1000, opening_rollover_cents: 0,
    current_rollover_total_cents: -1000, carry_override_cents: null, rollover_calculation_version: 2,
    contributions: [], adjustments: [], monthly_history: marchHistory, warnings: [],
    next_month_preview: {
      period_month: apr, raw_carry_cents: 6500, carry_cents: 5000, cap_applied_cents: 1500,
      negative_dropped_cents: 0, rollover_negative: false, rollover_cap_cents: 5000,
    },
  });
  const february = await breakdown(owner, { month: feb, group: dining });
  assert.deepEqual([february.total_incoming_rollover_cents, february.next_month_preview], [4000, {
    period_month: mar, raw_carry_cents: -1000, carry_cents: -1000, cap_applied_cents: 0,
    negative_dropped_cents: 0, rollover_negative: true, rollover_cap_cents: null,
  }]);
  const groceriesFeb = await breakdown(owner, { month: feb, group: groceries });
  assert.deepEqual([groceriesFeb.total_incoming_rollover_cents, groceriesFeb.next_month_preview.raw_carry_cents,
    groceriesFeb.next_month_preview.carry_cents], [0, -1000, 0], "rollover off carries nothing either way");
});

test("pocket-rollover: a financial month starting on the 15th and foreign spending converted at its dated quote carry into the next cycle", { timeout: 180_000 }, async () => {
  // Provider boundary: one dated USD-based quote. Only this suite quotes CAD;
  // CHF has no quote anywhere, so it is reported as missing, never 1:1.
  await sql(`insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', '2025-03-14', '{"USD":1,"EUR":0.92,"CAD":1.38}', 'local-qa-pocket-rollover')
    on conflict (base_currency, rate_date) do nothing`);
  assert.deepEqual(await sqlJson(`select rate_date::text as day, rates from public.currency_rate_daily
    where base_currency = 'USD' and rates ? 'CAD' and rate_date <= '2025-03-14' order by rate_date desc limit 1`),
  [{ day: "2025-03-14", rates: { USD: 1, EUR: 0.92, CAD: 1.38 } }], "this suite's CAD quote is the one used");

  const owner = await actor();
  assert.equal((await ok(owner, "update-financial-month-start-day", { financialMonthStartDay: 15 })).results.financialMonthStartDay, 15);
  const travel = randomUUID();
  const snapshot = { totalBudgetCents: 20000, pockets: [{
    name: "Travel", budgetAmountCents: 20000, rolloverGroupId: travel, rolloverEnabled: true,
    categories: ["travel"], currencyTracking: "all",
  }] };
  // Mobile sends the cycle start of the month it saves.
  await save(owner, { month: "2025-02-15", revision: 0, snapshot });
  await save(owner, { month: "2025-03-15", revision: 0, snapshot });

  // February's cycle is Feb 15 – Mar 14. Feb 14 belongs to January's cycle,
  // which has no Pocket; Mar 15 opens March's cycle.
  await spend(owner, { amount: 40, category: "travel", date: "2025-02-14" });
  await spend(owner, { amount: 10, category: "travel", date: "2025-02-15" });
  const cad = await spend(owner, { amount: 50, currency: "CAD", category: "travel", date: "2025-03-14" });
  await spend(owner, { amount: 10, currency: "CHF", category: "travel", date: "2025-03-01" });
  await spend(owner, { amount: 20, category: "travel", date: "2025-03-15" });
  assert.deepEqual(await sqlJson(`select currency, amount_cents::int as cents from public.expenses where id = '${cad.id}'`),
    [{ currency: "CAD", cents: 5000 }], "the row stays native");

  // 5000 CAD cents × 0.92 / 1.38 = 3333.33 → 3333; Feb spent 1000 + 3333 = 4333,
  // 20000 - 4333 = 15667 carried; March 35667 available, 2000 spent.
  const t = (period, fields) => cycle({ period, name: "Travel", base: 20000, ...fields });
  const expected = [
    t("2025-02-15", { budget: "2025-02-01", spent: 4333, carry: 15667, fxMissing: 1 }),
    t("2025-03-15", { budget: "2025-03-01", incoming: 15667, spent: 2000, carry: 33667 }),
  ];
  // Mobile sends the calendar month of the cycle as p_budget_month.
  await assertHistory(owner, { month: "2025-03-01", group: travel }, expected);
  assert.equal(pocketNamed(await mobileMonth(owner, { month: "2025-02-01" }), "Travel").fx_missing_count, 1);
  assert.deepEqual(await history(owner, { month: "2025-03-01", group: travel, currency: "CAD" }), [],
    "the carry is kept in the Pocket's own currency only");

  const march = await breakdown(owner, { month: "2025-03-01", group: travel });
  assert.deepEqual([march.period_month, march.currency, march.total_incoming_rollover_cents, march.monthly_history],
    ["2025-03-15", "EUR", 15667, expected]);
  assert.deepEqual(march.next_month_preview, {
    period_month: "2025-04-15", raw_carry_cents: 33667, carry_cents: 33667, cap_applied_cents: 0,
    negative_dropped_cents: 0, rollover_negative: false, rollover_cap_cents: null,
  });
});

test("pocket-rollover: explicit and automatic membership and confirmed-only recurring payments decide what carries", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const [may, june] = ["2025-05-01", "2025-06-01"];
  const food = randomUUID();
  const home = randomUUID();
  for (const month of [may, june]) {
    await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 20000, pockets: [
      { name: "Food", budgetAmountCents: 10000, rolloverGroupId: food, rolloverEnabled: true, categories: ["groceries"] },
      { name: "Home", budgetAmountCents: 10000, rolloverGroupId: home, rolloverEnabled: true, categories: ["household"] },
    ] } });
  }
  await spend(owner, { amount: 10, category: "groceries", date: "2025-05-04" });
  // Saved into Home explicitly: never in Food by its category.
  const chosen = await spend(owner, { amount: 20, category: "groceries", date: "2025-05-06", pocketId: home });
  const excluded = await spend(owner, { amount: 5, category: "household", date: "2025-05-08" });
  assert.equal((await assign(owner, [{ expenseId: excluded.id, pocketId: home, state: "exclude" }])).success, true);
  // A monthly bill in Food's category: its occurrences count only once confirmed.
  const bill = await spend(owner, {
    amount: 30, category: "groceries", date: "2025-05-03", isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2025-05-03", end_date: "2025-06-30" },
  });

  const assertCarry = async (foodMaySpent, homeMaySpent) => {
    const f = (period, fields) => cycle({ period, name: "Food", base: 10000, ...fields });
    const h = (period, fields) => cycle({ period, name: "Home", base: 10000, ...fields });
    const foodLeft = 10000 - foodMaySpent;
    const homeLeft = 10000 - homeMaySpent;
    await assertHistory(owner, { month: june, group: food }, [
      f(may, { spent: foodMaySpent, carry: foodLeft }), f(june, { incoming: foodLeft, spent: 0, carry: 10000 + foodLeft }),
    ]);
    await assertHistory(owner, { month: june, group: home }, [
      h(may, { spent: homeMaySpent, carry: homeLeft }), h(june, { incoming: homeLeft, spent: 0, carry: 10000 + homeLeft }),
    ]);
  };
  // Food: 1000 by category. Home: 2000 explicit; the excluded 500 never counts.
  // The overdue May and June bills are unconfirmed: nothing.
  await assertCarry(1000, 2000);

  const slot = { recurringId: bill.id, scheduledOccurrenceDate: "2025-05-03" };
  assert.equal((await ok(owner, "confirm-recurring-occurrence", {
    ...slot, paidDate: "2025-05-03", amount: 30, accountId: null, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  })).success, true);
  await assertCarry(4000, 2000);
  // Skipping June's bill records nothing; June stays at 0 spent.
  assert.equal((await ok(owner, "skip-recurring-occurrence", { recurringId: bill.id, scheduledOccurrenceDate: "2025-06-03" })).success, true);
  await assertCarry(4000, 2000);

  // Track automatically: the chosen expense now counts in Food by its category.
  assert.equal((await assign(owner, [{ expenseId: chosen.id, membershipPolicy: "automatic" }])).success, true);
  await assertCarry(6000, 0);
  // Undoing the confirmation takes the bill out of May's carry again.
  assert.equal((await ok(owner, "unconfirm-recurring-occurrence", slot)).success, true);
  await assertCarry(3000, 0);
});

test("pocket-rollover: a Space Pocket's carry is read by members with the same rules and refused to a stranger and a removed member", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const stranger = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const [aug, sep] = ["2025-08-01", "2025-09-01"];
  const groceries = randomUUID();
  for (const month of [aug, sep]) {
    await save(owner, { month, householdId, revision: 0, snapshot: { totalBudgetCents: 20000, pockets: [
      { name: "Groceries", budgetAmountCents: 20000, rolloverGroupId: groceries, rolloverEnabled: true, categories: ["groceries"] },
    ] } });
  }
  await spend(owner, { amount: 50, category: "groceries", date: "2025-08-03", householdId });
  await spend(member, { amount: 30, category: "groceries", date: "2025-08-05", householdId });
  // A private row the member keeps to themselves (as the month read treats it).
  unwrap(await member.client.from("expenses").insert({
    user_id: member.id, household_id: householdId, date: "2025-08-06", amount_cents: 700, currency: "EUR",
    privacy_scope: "private", category: "groceries", type: "expense",
  }));

  const query = { month: sep, group: groceries, householdId };
  const g = (period, fields) => cycle({ period, name: "Groceries", base: 20000, ...fields });
  // Owner: 5000 + 3000 = 8000 spent, 12000 carried. The member also sees their
  // own private 700: 8700 spent, 11300 carried — each matches their month read.
  await assertHistory(owner, query, [g(aug, { spent: 8000, carry: 12000 }), g(sep, { incoming: 12000, spent: 0, carry: 32000 })]);
  await assertHistory(member, query, [g(aug, { spent: 8700, carry: 11300 }), g(sep, { incoming: 11300, spent: 0, carry: 31300 })]);
  assert.equal((await breakdown(member, query)).total_incoming_rollover_cents, 11300);

  const refusedRead = async (caller, name, args) => {
    const reply = await caller.client.rpc(name, args);
    assert.equal(reply.error?.code, "42501", `${name}: ${JSON.stringify(reply)}`);
    assert.equal(reply.data, null);
  };
  const reads = (caller, extra = {}) => [
    ["get_pocket_rollover_history_v2", historyArgs(caller, { ...query, ...extra })],
    ["get_pocket_rollover_breakdown_v2", breakdownArgs(caller, { ...query, ...extra })],
  ];
  // A stranger asking as themselves or as the owner.
  for (const [name, args] of [...reads(stranger), ...reads(stranger, { actorId: owner.id })]) {
    await refusedRead(stranger, name, args);
  }
  // The personal scope never reads a Space's cycles.
  for (const [name, args] of reads(owner)) await refusedRead(owner, name, { ...args, p_scope: "personal" });

  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  for (const [name, args] of reads(member)) await refusedRead(member, name, args);
  assert.equal((await history(owner, query)).length, 2, "the Space keeps its history");
});
