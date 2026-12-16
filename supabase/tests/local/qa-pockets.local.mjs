import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, ok, sharedSpace, sql, sqlJson, literal, unwrap } from "./edge-http.mjs";

// Release QA for Pockets (Agent 4). Gaps not covered by pockets-journeys:
// historical rows written by earlier app versions (custom-date keys, legacy
// per-month allocations, duplicate links by case/space, Korean custom
// categories, KRW), a PHP Pocket converting KRW/USD, and the Mobile
// "assign_pocket_category" outbox write (a direct envelope_category_links
// upsert), whose terminal errors decide which message the app shows.
// Expected values are worked out by hand; `sql()` seeds rows that only earlier
// app versions or the FX provider can write, and reads persisted rows.
// Edge endpoints exercised (register in backend-inventory.mjs): "save-expense",
// "update-expense", "delete-expense", "update-financial-month-start-day",
// "households-create-invite", "households-accept-invite" (via sharedSpace).

const rpc = async (user, name, args) => unwrap(await user.client.rpc(name, args));
const saveArgs = (user, { month, revision, snapshot, currency, householdId = null, mutationId = randomUUID() }) => ({
  p_user_id: user.id, p_scope: householdId ? "household" : "personal", p_household_id: householdId,
  p_period_month: month, p_currency: currency, p_expected_revision: revision, p_mutation_id: mutationId, p_snapshot: snapshot,
});
async function save(user, plan) {
  const reply = await rpc(user, "save_pockets_month_v1", saveArgs(user, plan));
  assert.equal(reply.success, true, JSON.stringify(reply));
  return reply;
}
const monthArgs = (user, { month, currency, householdId = null }) => ({
  p_user_id: user.id, p_scope: householdId ? "household" : "personal", p_budget_month: month,
  p_household_id: householdId, p_currency: currency, p_include_projected_recurring: false,
});
const mobileMonth = (user, query) => rpc(user, "get_pockets_month_v4", monthArgs(user, query));
const desktopMonth = (user, query) => rpc(user, "get_pockets_month_v3", monthArgs(user, query));
const pocketDetails = (user, { month, pocketId, householdId = null }) => rpc(user, "get_pocket_period_members_v1", {
  p_user_id: user.id, p_scope: householdId ? "household" : "personal", p_household_id: householdId,
  p_budget_month: month, p_pocket_id: pocketId, p_include_projected_recurring: false,
});
const serviceMonth = async (user, { month, currency, householdId = null }) => JSON.parse(await sql(`
  select public.get_pocket_month_for_actor_v1(${literal(user.id)}, ${literal(householdId ? "household" : "personal")},
    ${literal(month)}, ${householdId ? literal(householdId) : "null"}, ${literal(currency)})::text`));
const field = (snapshot, key) => Object.fromEntries(snapshot.envelopes.map((envelope) => [envelope.name, envelope[key]]));
const pocketNamed = (snapshot, name) => {
  const pocket = snapshot.envelopes.find((envelope) => envelope.name === name);
  assert(pocket, `Pocket ${name} is missing`);
  return pocket;
};
const unassigned = (snapshot) => snapshot.uncategorized_totals.map(({ category, amount_cents }) => [category, amount_cents])
  .sort(([a], [b]) => a.localeCompare(b));

// Mobile (v4), Desktop (v3), Pocket details and the bots/Siri read agree.
async function assertSpend(user, query, expected) {
  const mobile = await mobileMonth(user, query);
  const desktop = await desktopMonth(user, query);
  assert.deepEqual(field(mobile, "spent_cents"), expected, "Mobile month read (v4)");
  assert.deepEqual(field(desktop, "spent_cents"), expected, "Desktop month read (v3)");
  for (const envelope of mobile.envelopes) {
    assert.equal(envelope.remaining_cents, envelope.available_budget_cents - envelope.spent_cents, envelope.name);
    assert.equal((await pocketDetails(user, { ...query, pocketId: envelope.pocket_id })).spent_cents, envelope.spent_cents,
      `Pocket details for ${envelope.name}`);
  }
  const service = await serviceMonth(user, query);
  assert.deepEqual(Object.fromEntries(service.envelopes.map(({ id, spent_cents }) => [id, spent_cents])),
    Object.fromEntries(mobile.envelopes.map(({ id, spent_cents }) => [id, spent_cents])), "service-role month read (bots, Siri)");
  return mobile;
}
async function spend(user, fields) {
  const reply = await ok(user, "save-expense", {
    accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...fields,
  });
  assert.equal(reply.success, true);
  return reply.data;
}
const assign = (user, changes) => rpc(user, "set_pocket_transaction_assignments_v1", {
  p_user_id: user.id, p_mutation_id: randomUUID(), p_changes: changes,
});
const budgetRows = (userId) => sqlJson(`select period_month::text as month, currency from public.budgets
  where user_id = ${literal(userId)} and household_id is null order by period_month, currency`);

test("regression: a Korean KRW user's Pocket history from earlier app versions opens in every month with hand-checked totals", { timeout: 300_000 }, async () => {
  const owner = await actor();
  assert.equal((await ok(owner, "update-financial-month-start-day", { financialMonthStartDay: 25 })).results.financialMonthStartDay, 25);

  // Rows exactly as earlier app versions stored them: a stable July key with a
  // per-month allocation, a Pocket whose one category was linked four times by
  // case and spaces, a Korean custom category, and an August month keyed by
  // the custom cycle date (short-lived rollout).
  const food = randomUUID();
  const july = { budget: randomUUID(), food: randomUUID(), transport: randomUUID() };
  const august = { budget: randomUUID(), food: randomUUID() };
  const user = literal(owner.id);
  await sql(`
    insert into public.budgets (id, user_id, period_month, currency, total_budget_cents)
    values (${literal(july.budget)}, ${user}, '2026-07-01', 'KRW', 100000000),
           (${literal(august.budget)}, ${user}, '2026-08-25', 'KRW', 60000000);
    insert into public.budget_envelopes (id, budget_id, user_id, name, currency, budget_amount_cents, rollover_group_id)
    values (${literal(july.food)}, ${literal(july.budget)}, ${user}, '식비', 'KRW', 50000000, ${literal(food)}),
           (${literal(july.transport)}, ${literal(july.budget)}, ${user}, '교통', 'KRW', 10000000, gen_random_uuid()),
           (${literal(august.food)}, ${literal(august.budget)}, ${user}, '식비', 'KRW', 60000000, ${literal(food)});
    insert into public.envelope_allocations (envelope_id, period_month, amount_cents)
    values (${literal(july.food)}, '2026-07-01', 45000000);
    insert into public.envelope_category_links (envelope_id, category)
    values (${literal(july.food)}, '식비'), (${literal(july.food)}, 'Groceries'),
           (${literal(july.food)}, ' groceries '), (${literal(july.food)}, 'groceries'),
           (${literal(july.transport)}, 'transportation'),
           (${literal(august.food)}, 'groceries');
  `);
  assert.deepEqual(await sqlJson(`select currency_tracking from public.budget_envelopes where budget_id in
    (${literal(july.budget)}, ${literal(august.budget)}) group by 1`), [{ currency_tracking: null }],
  "historical Pockets carry no tracking policy");

  // Cycles with start day 25: July = Jul 25 – Aug 24, August = Aug 25 – Sep 24.
  const krw = (amount, category, date) => spend(owner, { amount, currency: "KRW", category, date });
  const e1 = await krw(12345, "groceries", "2026-07-26");
  const e2 = await krw(30000, "식비", "2026-07-30");
  await krw(1250, "transportation", "2026-08-20");
  await krw(5000, "groceries", "2026-08-26");
  await krw(7000, "groceries", "2026-07-20");
  const cafe = await krw(4500, "카페", "2026-08-01");
  assert.deepEqual(await sqlJson(`select category, currency, amount_cents::int as cents from public.expenses
    where id in (${literal(e2.id)}, ${literal(cafe.id)}) order by amount_cents`),
  [{ category: "카페", currency: "KRW", cents: 450000 }, { category: "식비", currency: "KRW", cents: 3000000 }],
  "Korean custom categories and KRW amounts are stored as entered");

  // Each spending row counts once, also with the same category linked four times.
  let plan = await assertSpend(owner, { month: "2026-07-01", currency: "KRW" }, { "식비": 4234500, "교통": 125000 });
  assert.equal(plan.period_month, "2026-07-25");
  assert.deepEqual(field(plan, "base_budget_amount_cents"), { "식비": 45000000, "교통": 10000000 },
    "the legacy per-month allocation stays the July budget");
  assert.deepEqual(unassigned(plan), [["카페", 450000]]);
  assert.equal(plan.envelopes.every(({ currency_tracking }) => currency_tracking === "base"), true);
  const details = await pocketDetails(owner, { month: "2026-07-01", pocketId: food });
  assert.deepEqual(details.members.map(({ expense_id, currency, amount_cents, contribution_cents }) =>
    [expense_id, currency, amount_cents, contribution_cents]).sort(([a], [b]) => a.localeCompare(b)),
  [[e1.id, "KRW", 1234500, 1234500], [e2.id, "KRW", 3000000, 3000000]].sort(([a], [b]) => a.localeCompare(b)));

  plan = await assertSpend(owner, { month: "2026-08-01", currency: "KRW" }, { "식비": 500000 });
  assert.equal(plan.budget.id, august.budget, "the custom-date keyed month is the August plan");
  assert.equal(pocketNamed(plan, "식비").pocket_id, food, "one Pocket identity across both keys");

  // Reading never adds a second August row beside the custom-date key.
  const rowsBefore = await budgetRows(owner.id);
  await mobileMonth(owner, { month: "2026-08-01", currency: "KRW" });
  assert.deepEqual(await budgetRows(owner.id), rowsBefore);

  // Editing a historical month as Mobile does (no currencyTracking key).
  plan = await mobileMonth(owner, { month: "2026-07-01", currency: "KRW" });
  const ids = field(plan, "id");
  await save(owner, { month: "2026-07-25", currency: "KRW", revision: plan.server_revision, snapshot: {
    totalBudgetCents: 100000000, pockets: [
      { id: ids["식비"], name: "식비", budgetAmountCents: 48000000, categories: ["식비", "groceries"], rolloverGroupId: food },
      { id: ids["교통"], name: "교통·주유", budgetAmountCents: 12000000, categories: ["transportation"] },
    ] } });
  plan = await assertSpend(owner, { month: "2026-07-01", currency: "KRW" }, { "식비": 4234500, "교통·주유": 125000 });
  assert.deepEqual(field(plan, "base_budget_amount_cents"), { "식비": 48000000, "교통·주유": 12000000 });
  assert.deepEqual(await sqlJson(`select currency_tracking from public.budget_envelopes where budget_id = ${literal(july.budget)}
    group by 1`), [{ currency_tracking: null }], "editing a Pocket never changes its currency tracking");
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.budgets where user_id = ${literal(owner.id)}
    and date_trunc('month', period_month) = '2026-07-01'`), [{ n: 1 }]);

  // A month saved ahead keeps its plan; months between it and today are not invented.
  const current = await rpc(owner, "pocket_current_anchor_month_v1", { p_user_id: owner.id });
  const [cy, cm] = current.split("-").map(Number);
  const ahead = new Date(Date.UTC(cy, cm + 1, 1)).toISOString().slice(0, 10);
  const between = new Date(Date.UTC(cy, cm, 1)).toISOString().slice(0, 10);
  await save(owner, { month: ahead, currency: "KRW", revision: 0, snapshot: { totalBudgetCents: 50000000, pockets: [
    { name: "식비", budgetAmountCents: 50000000, categories: ["groceries"], rolloverGroupId: food },
  ] } });
  plan = await assertSpend(owner, { month: ahead, currency: "KRW" }, { "식비": 0 });
  assert.equal(pocketNamed(plan, "식비").pocket_id, food);
  const gap = await mobileMonth(owner, { month: between, currency: "KRW" });
  assert.deepEqual(gap.envelopes, [], "a future month before the saved-ahead month is not filled in");
  // The current cycle reads without an error and every reader agrees with it.
  const now = await mobileMonth(owner, { month: current, currency: "KRW" });
  await assertSpend(owner, { month: current, currency: "KRW" }, field(now, "spent_cents"));
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.budgets where user_id = ${literal(owner.id)}
    and date_trunc('month', period_month) = ${literal(between)}`), [{ n: 0 }]);
});

test("regression: a PHP Pocket tracking every currency converts KRW and USD at each date, keeps its policy on edits and follows decisions", { timeout: 300_000 }, async () => {
  // FX provider boundary: two dated USD-based quotes used only by this scenario.
  await sql(`insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', '2025-07-03', '{"USD":1,"PHP":58,"KRW":1400}', 'local-qa-a4-pockets'),
           ('USD', '2025-07-17', '{"USD":1,"PHP":57,"KRW":1350}', 'local-qa-a4-pockets')
    on conflict (base_currency, rate_date) do nothing`);
  assert.deepEqual(await sqlJson(`select rate_date::text as day, rates from public.currency_rate_daily
    where base_currency = 'USD' and rate_date between '2025-07-01' and '2025-07-31' order by rate_date`), [
    { day: "2025-07-03", rates: { USD: 1, PHP: 58, KRW: 1400 } },
    { day: "2025-07-17", rates: { USD: 1, PHP: 57, KRW: 1350 } },
  ]);

  const owner = await actor();
  const month = "2025-07-01";
  const query = { month, currency: "PHP" };
  const created = await save(owner, { month, currency: "PHP", revision: 0, snapshot: { totalBudgetCents: 3000000, pockets: [
    { id: "optimistic-travel", name: "Travel", budgetAmountCents: 2000000, categories: ["travel"], currencyTracking: "all" },
    { id: "optimistic-food", name: "Pagkain", budgetAmountCents: 1000000, categories: ["groceries"] },
  ] } });
  const krwTravel = await spend(owner, { amount: 12345, currency: "KRW", category: "travel", date: "2025-07-03" });
  const usdTravel = await spend(owner, { amount: 20, currency: "USD", category: "travel", date: "2025-07-17" });
  const phpTravel = await spend(owner, { amount: 1500.5, currency: "PHP", category: "travel", date: "2025-07-10" });
  const krwGroceries = await spend(owner, { amount: 9900, currency: "KRW", category: "groceries", date: "2025-07-05" });

  // 1234500 × 58 / 1400 = 51143.57 → 51144; 2000 × 57 = 114000; PHP 150050 native.
  let plan = await assertSpend(owner, query, { Pagkain: 0, Travel: 315194 });
  assert.equal(plan.budget.id, created.budgetId);
  assert.deepEqual(field(plan, "currency_tracking"), { Pagkain: "base", Travel: "all" });
  const travelId = pocketNamed(plan, "Travel").pocket_id;
  const foodId = pocketNamed(plan, "Pagkain").pocket_id;
  const travel = await pocketDetails(owner, { month, pocketId: travelId });
  assert.deepEqual(travel.members.map(({ expense_id, currency, amount_cents, contribution_cents, fx_status }) =>
    [expense_id, currency, amount_cents, contribution_cents, fx_status]).sort(([a], [b]) => a.localeCompare(b)), [
    [krwTravel.id, "KRW", 1234500, 51144, "converted"],
    [usdTravel.id, "USD", 2000, 114000, "converted"],
    [phpTravel.id, "PHP", 150050, 150050, "native"],
  ].sort(([a], [b]) => a.localeCompare(b)), "rows stay native; only the Pocket total converts");
  assert.deepEqual(unassigned(await mobileMonth(owner, { month, currency: "KRW" })), [["groceries", 990000]]);

  // Editing names and amounts as Mobile does (no currencyTracking key) keeps "all".
  const ids = field(plan, "id");
  await save(owner, { month, currency: "PHP", revision: plan.server_revision, snapshot: { totalBudgetCents: 3500000, pockets: [
    { id: ids.Travel, name: "Biyahe", budgetAmountCents: 2500000, categories: ["travel"] },
    { id: ids.Pagkain, name: "Pagkain", budgetAmountCents: 1000000, categories: ["groceries"] },
  ] } });
  plan = await assertSpend(owner, query, { Biyahe: 315194, Pagkain: 0 });
  assert.deepEqual(field(plan, "currency_tracking"), { Biyahe: "all", Pagkain: "base" });

  // Explicit choice: KRW groceries into the native-only Pocket, converted at
  // the nearest earlier quote (Jul 3): 990000 × 58 / 1400 = 41014.29 → 41014.
  assert.equal((await assign(owner, [{ expenseId: krwGroceries.id, pocketId: foodId, state: "include" }])).success, true);
  await assertSpend(owner, query, { Biyahe: 315194, Pagkain: 41014 });
  assert.deepEqual(unassigned(await mobileMonth(owner, { month, currency: "KRW" })), []);
  // Track automatically: back to category rules (native-only Pocket → unassigned).
  assert.equal((await assign(owner, [{ expenseId: krwGroceries.id, membershipPolicy: "automatic" }])).success, true);
  await assertSpend(owner, query, { Biyahe: 315194, Pagkain: 0 });
  assert.deepEqual(unassigned(await mobileMonth(owner, { month, currency: "KRW" })), [["groceries", 990000]]);
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.pocket_transaction_policies
    where expense_id = ${literal(krwGroceries.id)}`), [{ n: 0 }]);

  // A category change and a deletion move the converted total.
  assert.equal((await ok(owner, "update-expense", { expenseId: usdTravel.id, updates: { category: "groceries" } })).success, true);
  await assertSpend(owner, query, { Biyahe: 201194, Pagkain: 0 });
  assert.deepEqual(unassigned(await mobileMonth(owner, { month, currency: "USD" })), [["groceries", 2000]]);
  assert.equal((await ok(owner, "delete-expense", { expenseId: phpTravel.id })).success, true);
  await assertSpend(owner, query, { Biyahe: 51144, Pagkain: 0 });
});

test("regression: Mobile's category-to-Pocket link write counts at once, is idempotent on replay and is refused terminally for a removed member or a deleted Pocket", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member], { currency: "PHP" });
  const month = "2026-03-01";
  const query = { month, currency: "PHP", householdId };
  await save(owner, { month, currency: "PHP", householdId, revision: 0, snapshot: { totalBudgetCents: 500000, pockets: [
    { id: "optimistic-food", name: "Pagkain", budgetAmountCents: 400000, categories: ["groceries"] },
    { id: "optimistic-other", name: "Iba pa", budgetAmountCents: 100000, categories: ["transportation"] },
  ] } });
  await spend(member, { amount: 150, currency: "PHP", category: "커피", date: "2026-03-04", householdId });
  await spend(owner, { amount: 300, currency: "PHP", category: "groceries", date: "2026-03-05", householdId });
  let plan = await assertSpend(member, query, { "Iba pa": 0, Pagkain: 30000 });
  assert.deepEqual(unassigned(plan), [["커피", 15000]]);
  const revision = plan.server_revision;
  const envelope = pocketNamed(plan, "Pagkain").id;

  // Exactly the request `_assignPocketCategory` sends (outbox and screen).
  const link = (user, envelopeId, category) => user.client.from("envelope_category_links").upsert({
    envelope_id: envelopeId, category, created_at: new Date().toISOString(),
  }, { onConflict: "envelope_id,category" });
  assert.equal((await link(member, envelope, "커피")).error, null);
  plan = await assertSpend(owner, query, { "Iba pa": 0, Pagkain: 45000 });
  assert.deepEqual(unassigned(plan), []);
  assert.equal(plan.server_revision, revision + 1, "the link is a Pocket month change other devices see");
  const stale = await rpc(owner, "save_pockets_month_v1", saveArgs(owner, { month, currency: "PHP", householdId, revision,
    snapshot: { totalBudgetCents: 500000, pockets: [] } }));
  assert.equal(stale.code, "REVISION_CONFLICT", "an older queued save cannot drop the new link");
  assert.equal((await link(member, envelope, "커피")).error, null, "an outbox replay succeeds");
  assert.equal((await mobileMonth(owner, query)).server_revision, revision + 1, "and changes nothing");
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.envelope_category_links
    where envelope_id = ${literal(envelope)} and category = '커피'`), [{ n: 1 }]);

  // Terminal refusals Mobile classifies with isTerminalPocketDatabaseError.
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  const removed = await link(member, envelope, "transportation");
  assert.equal(removed.error?.code, "42501", JSON.stringify(removed.error));
  plan = await mobileMonth(owner, query);
  await save(owner, { month, currency: "PHP", householdId, revision: plan.server_revision, snapshot: {
    totalBudgetCents: 100000, pockets: [{ id: pocketNamed(plan, "Iba pa").id, name: "Iba pa", budgetAmountCents: 100000,
      categories: ["transportation"] }], deletedPocketIds: [envelope] } });
  const deleted = await link(owner, envelope, "groceries");
  assert.equal(deleted.error?.code, "42501", JSON.stringify(deleted.error));
  plan = await assertSpend(owner, query, { "Iba pa": 0 });
  assert.deepEqual(unassigned(plan), [["groceries", 30000], ["커피", 15000]].sort(([a], [b]) => a.localeCompare(b)));
});

// The month-save snapshots the apps send when an AI first plan is applied:
// Mobile `createBudgetFromTemplate` (outbox, no replacement) and Desktop
// `buildFirstPocketPlanSnapshot` (`replaceMissingPockets: true`).
const firstPlanSnapshot = (client, plan, currency) => ({
  budgetId: null,
  totalBudgetCents: plan.reduce((sum, { amountCents }) => sum + amountCents, 0),
  replaceMissingPockets: client === "desktop",
  replaceCategories: true,
  deletedPocketIds: [],
  pockets: plan.map(({ name, amountCents, categories }, index) => ({
    id: `optimistic-${client}-${index}`,
    name,
    budgetAmountCents: amountCents,
    currency,
    icon: "account_balance_wallet",
    color: null,
    logoUrl: null,
    categories: [...new Set(categories.map((category) => category.trim().toLowerCase()))],
    ...(client === "desktop"
      ? { rolloverEnabled: false, rolloverNegative: false, rolloverCapCents: null, openingRolloverCents: 0, rolloverGroupId: null }
      : {}),
  })),
});
const monthRows = async ({ userId, householdId = null, currency, month }) => sqlJson(`
  select b.total_budget_cents::bigint as total, e.name, e.currency, e.budget_amount_cents::bigint as amount,
    coalesce((select array_agg(l.category order by l.category collate "C") from public.envelope_category_links l
      where l.envelope_id = e.id), '{}') as categories
  from public.budgets b left join public.budget_envelopes e on e.budget_id = b.id
  where ${householdId ? `b.household_id = ${literal(householdId)}` : `b.user_id = ${literal(userId)} and b.household_id is null`}
    and b.currency = ${literal(currency)} and date_trunc('month', b.period_month) = ${literal(month)}
  order by e.name collate "C"`);

test("regression: applying an AI first plan creates exactly the proposed Pockets once, on either app, personal or Space", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const month = "2026-02-01";
  const query = { month, currency: "KRW" };
  // Spending already filed under an earlier-catalogue key and a Korean custom category.
  await spend(owner, { amount: 12000, currency: "KRW", category: "dining out", date: "2026-02-03" });
  await spend(owner, { amount: 4500, currency: "KRW", category: "카페", date: "2026-02-04" });
  await spend(owner, { amount: 30000, currency: "KRW", category: "groceries", date: "2026-02-05" });
  const before = await mobileMonth(owner, query);
  assert.equal(before.server_revision, 0, "an empty month reads revision 0, so the save is sent, not held");
  assert.deepEqual(before.envelopes, []);

  const plan = [
    { name: "외식", amountCents: 30000000, categories: ["Dining Out", "카페"] },
    { name: "장보기", amountCents: 20000000, categories: ["groceries"] },
  ];
  const mobileApply = saveArgs(owner, { month, currency: "KRW", revision: 0, mutationId: "mobile:first-plan:1",
    snapshot: firstPlanSnapshot("mobile", plan, "KRW") });
  const applied = await rpc(owner, "save_pockets_month_v1", mobileApply);
  assert.equal(applied.success, true, JSON.stringify(applied));
  const expectedRows = [
    { total: 50000000, name: "외식", currency: "KRW", amount: 30000000, categories: ["dining out", "카페"] },
    { total: 50000000, name: "장보기", currency: "KRW", amount: 20000000, categories: ["groceries"] },
  ];
  assert.deepEqual(await monthRows({ userId: owner.id, currency: "KRW", month }), expectedRows);
  const plan1 = await assertSpend(owner, query, { "외식": 1650000, "장보기": 3000000 });
  assert.equal(plan1.budget.total_budget_cents, 50000000, "the month total is the plan total");
  assert.deepEqual(unassigned(plan1), []);

  // A lost reply: the outbox replays the same mutation and gets the same receipt.
  assert.deepEqual(await rpc(owner, "save_pockets_month_v1", mobileApply), applied);
  // A second tap, and the other app applying the same plan, carry the empty
  // month's revision: refused, nothing duplicated.
  for (const retry of [
    saveArgs(owner, { month, currency: "KRW", revision: 0, snapshot: firstPlanSnapshot("mobile", plan, "KRW") }),
    saveArgs(owner, { month, currency: "KRW", revision: 0, snapshot: firstPlanSnapshot("desktop", plan, "KRW") }),
  ]) {
    const refused = await rpc(owner, "save_pockets_month_v1", retry);
    assert.deepEqual([refused.success, refused.code], [false, "REVISION_CONFLICT"]);
  }
  assert.deepEqual(await monthRows({ userId: owner.id, currency: "KRW", month }), expectedRows);

  // Two devices applying at the same moment: one plan is saved once.
  const march = "2026-03-01";
  const outcomes = await Promise.all(["mobile", "desktop"].map((client) =>
    rpc(owner, "save_pockets_month_v1", saveArgs(owner, { month: march, currency: "KRW", revision: 0,
      snapshot: firstPlanSnapshot(client, plan, "KRW") }))));
  assert.deepEqual(outcomes.map(({ success }) => success).sort(), [false, true]);
  assert.deepEqual(await monthRows({ userId: owner.id, currency: "KRW", month: march }), expectedRows);

  // Why the review now rejects repeated names: the month save keys new
  // Pockets by name, so two proposals named alike become one Pocket.
  const april = "2026-04-01";
  await rpc(owner, "save_pockets_month_v1", saveArgs(owner, { month: april, currency: "KRW", revision: 0,
    snapshot: firstPlanSnapshot("mobile", [
      { name: "식비", amountCents: 30000000, categories: ["groceries"] },
      { name: "식비", amountCents: 20000000, categories: ["dining out"] },
    ], "KRW") }));
  assert.deepEqual(await monthRows({ userId: owner.id, currency: "KRW", month: april }),
    [{ total: 50000000, name: "식비", currency: "KRW", amount: 20000000, categories: ["dining out"] }]);

  // A Space: a plain member may apply (same authorization as any Pocket
  // save); someone outside the Space may not.
  const spaceOwner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(spaceOwner, [member], { currency: "PHP" });
  const spaceQuery = { month, currency: "PHP", householdId };
  const spacePlan = [
    { name: "Pagkain", amountCents: 1500000, categories: ["groceries"] },
    { name: "Pamasahe", amountCents: 500050, categories: ["transportation"] },
  ];
  const outside = await outsider.client.rpc("save_pockets_month_v1", saveArgs(outsider, { month, currency: "PHP",
    householdId, revision: 0, snapshot: firstPlanSnapshot("desktop", spacePlan, "PHP") }));
  assert.equal(outside.error?.code, "42501");
  const spaceApplied = await rpc(member, "save_pockets_month_v1", saveArgs(member, { month, currency: "PHP",
    householdId, revision: 0, snapshot: firstPlanSnapshot("desktop", spacePlan, "PHP") }));
  assert.equal(spaceApplied.success, true, JSON.stringify(spaceApplied));
  assert.deepEqual(await monthRows({ householdId, currency: "PHP", month }), [
    { total: 2000050, name: "Pagkain", currency: "PHP", amount: 1500000, categories: ["groceries"] },
    { total: 2000050, name: "Pamasahe", currency: "PHP", amount: 500050, categories: ["transportation"] },
  ]);
  await spend(spaceOwner, { amount: 75.5, currency: "PHP", category: "transportation", date: "2026-02-10", householdId });
  const spaceView = await assertSpend(spaceOwner, spaceQuery, { Pagkain: 0, Pamasahe: 7550 });
  assert.equal(spaceView.budget.total_budget_cents, 2000050);
});
