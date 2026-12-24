import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { client, localPsqlArgs } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Cross-feature Pocket journeys against the disposable stack. Every Pocket
// and transaction operation uses a signed-in user's token through the RPCs
// and Edge Functions the apps call. `sql()` only seeds provider-owned FX
// quotes and calls the service-role month read the bots/Siri use. Expected
// values are worked out by hand for each scenario; the database computes them.
// Edge endpoints exercised (register in backend-inventory.mjs): "save-expense",
// "update-expense", "delete-expense", "save-income", "save-wallet",
// "update-financial-month-start-day", "confirm-recurring-occurrence",
// "unconfirm-recurring-occurrence", "skip-recurring-occurrence",
// "households-create-invite", "households-accept-invite" (via sharedSpace),
// "generate-pocket-month-review", "pockets-month-review-notifications",
// "manage-user-categories".

const rpc = async (user, name, args) => unwrap(await user.client.rpc(name, args));

const saveArgs = (user, { month, revision, snapshot, currency = "EUR", householdId = null, mutationId = randomUUID() }) => ({
  p_user_id: user.id,
  p_scope: householdId ? "household" : "personal",
  p_household_id: householdId,
  p_period_month: month,
  p_currency: currency,
  p_expected_revision: revision,
  p_mutation_id: mutationId,
  p_snapshot: snapshot,
});
const trySave = (user, plan) => user.client.rpc("save_pockets_month_v1", saveArgs(user, plan));
async function save(user, plan) {
  const reply = await rpc(user, "save_pockets_month_v1", saveArgs(user, plan));
  assert.equal(reply.success, true, JSON.stringify(reply));
  return reply;
}

const monthArgs = (user, { month, currency = "EUR", householdId = null, projected = false }) => ({
  p_user_id: user.id,
  p_scope: householdId ? "household" : "personal",
  p_budget_month: month,
  p_household_id: householdId,
  p_currency: currency,
  p_include_projected_recurring: projected,
});
// Desktop reads v3; Mobile reads v4 (v3 plus the server revision).
const desktopMonth = (user, query) => rpc(user, "get_pockets_month_v3", monthArgs(user, query));
const mobileMonth = (user, query) => rpc(user, "get_pockets_month_v4", monthArgs(user, query));
const pocketDetails = (user, { month, pocketId, householdId = null, projected = false }) =>
  rpc(user, "get_pocket_period_members_v1", {
    p_user_id: user.id, p_scope: householdId ? "household" : "personal", p_household_id: householdId,
    p_budget_month: month, p_pocket_id: pocketId, p_include_projected_recurring: projected,
  });
// The service-role month read used by the bots, Siri and notifications.
const serviceMonth = async (user, { month, currency = "EUR", householdId = null }) => JSON.parse(await sql(`
  select public.get_pocket_month_for_actor_v1(${literal(user.id)}, ${literal(householdId ? "household" : "personal")},
    ${literal(month)}, ${householdId ? literal(householdId) : "null"}, ${literal(currency)})::text`));

const field = (snapshot, key) => Object.fromEntries(snapshot.envelopes.map((envelope) => [envelope.name, envelope[key]]));
const spentByName = (snapshot) => field(snapshot, "spent_cents");
const pocketNamed = (snapshot, name) => {
  const pocket = snapshot.envelopes.find((envelope) => envelope.name === name);
  assert(pocket, `Pocket ${name} is missing`);
  return pocket;
};
const unassigned = (snapshot) => snapshot.uncategorized_totals.map(({ category, amount_cents }) => [category, amount_cents]);

// Every reader the apps and backend consumers use must report the same spend.
async function assertSpend(user, query, expected) {
  const desktop = await desktopMonth(user, query);
  const mobile = await mobileMonth(user, query);
  assert.deepEqual(spentByName(desktop), expected, "Desktop month read (v3)");
  assert.deepEqual(spentByName(mobile), expected, "Mobile month read (v4)");
  for (const envelope of desktop.envelopes) {
    assert.equal(envelope.remaining_cents, envelope.available_budget_cents - envelope.spent_cents, envelope.name);
    const details = await pocketDetails(user, { ...query, pocketId: envelope.pocket_id });
    assert.equal(details.spent_cents, envelope.spent_cents, `Pocket details for ${envelope.name}`);
  }
  if (!query.projected) {
    const service = await serviceMonth(user, query);
    assert.deepEqual(
      Object.fromEntries(service.envelopes.map(({ id, spent_cents }) => [id, spent_cents])),
      Object.fromEntries(desktop.envelopes.map(({ id, spent_cents }) => [id, spent_cents])),
      "service-role month read",
    );
  }
  return mobile;
}

async function spend(user, fields) {
  const reply = await ok(user, "save-expense", {
    accountId: null, currency: "EUR", categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...fields,
  });
  assert.equal(reply.success, true);
  return reply.data;
}
async function edit(user, expenseId, updates) {
  const reply = await ok(user, "update-expense", { expenseId, updates });
  assert.equal(reply.success, true);
  return reply.data;
}
const assign = (user, changes, mutationId = randomUUID()) => rpc(user, "set_pocket_transaction_assignments_v1", {
  p_user_id: user.id, p_mutation_id: mutationId, p_changes: changes,
});
async function startDay(user, day) {
  const reply = await ok(user, "update-financial-month-start-day", { financialMonthStartDay: day });
  assert.equal(reply.results.financialMonthStartDay, day);
}

// A second signed-in device of the same user (its own session and token).
async function secondDevice(user) {
  const device = client();
  unwrap(await device.auth.signInWithPassword({ email: user.email, password: user.password }));
  return { id: user.id, email: user.email, password: user.password, client: device };
}

// Real concurrency: a separate psql session holds the database lock the
// operation takes (named by `lockSql`, which must print the fixture id once it
// holds the lock), every request is started, and the test waits until
// PostgreSQL reports each one blocked behind it before releasing the lock.
async function withOpenFixtureTransaction(lockSql, fixtureId, check) {
  const lock = spawn("psql", [...localPsqlArgs(), "-v", `fixture_id=${fixtureId}`], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '20s';
      set local idle_in_transaction_session_timeout = '40s';
      set local application_name = 'moneko-local-pocket-lock';
      ${lockSql}
    `);
    assert.equal((await lines.next()).value, fixtureId);
    return await check(async () => {
      lock.stdin.end("commit;\n");
      assert.equal((await closed)[0], 0);
    });
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
  }
}

async function overlapWrites(lockSql, fixtureId, writeRequests) {
  let pending;
  try {
    return await withOpenFixtureTransaction(lockSql, fixtureId, async (release) => {
      pending = Promise.allSettled(writeRequests.map((request) => request()));
      const blockedSql = `
        with recursive blocked(pid) as (
          select pid from pg_stat_activity where application_name = 'moneko-local-pocket-lock'
          union
          select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
        )
        select count(*) - 1 from blocked;
      `;
      let waiting = 0;
      const deadline = Date.now() + 20_000;
      while (waiting < writeRequests.length && Date.now() < deadline) {
        const { stdout } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", blockedSql], { timeout: 5000 });
        waiting = Number(stdout.trim());
        if (waiting < writeRequests.length) await delay(50);
      }
      assert.equal(waiting, writeRequests.length, "every request must queue behind the fixture's lock");
      await release();
      return (await pending).map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    });
  } finally {
    await pending;
  }
}
const advisoryKey = (expression) => `select :'fixture_id' from (select pg_advisory_xact_lock(hashtextextended(${expression}, 0))) held;`;

test("regression: month saves create, edit and delete Pockets while every reader keeps the same budget and spend", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const outsider = await actor();
  const month = "2026-08-01";
  const query = { month };
  assert.equal((await rpc(owner, "register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" })).capability, 2);
  assert.equal((await rpc(owner, "register_pocket_client_capability_v1", { p_capability: 1, p_platform: "ios" })).capability, 2,
    "an older device never lowers the stored capability");

  const created = await save(owner, {
    month, revision: 0, snapshot: {
      totalBudgetCents: 30000,
      pockets: [
        { id: "optimistic-food", name: "Food", budgetAmountCents: 15000, categories: ["groceries", "shopping"] },
        { id: "optimistic-transport", name: "Transport", budgetAmountCents: 5000, categories: ["transportation"] },
        { id: "optimistic-fun", name: "Fun", budgetAmountCents: 5000, categories: ["entertainment"] },
      ],
    },
  });
  assert.equal(created.revision, 1);
  assert.deepEqual(Object.keys(created.canonicalPocketIds).sort(), ["optimistic-food", "optimistic-fun", "optimistic-transport"]);

  const groceries = await spend(owner, { amount: 12.34, category: "groceries", date: "2026-08-03" });
  const shopping = await spend(owner, { amount: 20, category: "shopping", date: "2026-08-05" });
  await spend(owner, { amount: 7.5, category: "transportation", date: "2026-08-10" });
  const health = await spend(owner, { amount: 9.99, category: "healthcare", date: "2026-08-12" });
  assert.equal((await ok(owner, "save-income", {
    amount: 500, category: "salary", currency: "EUR", date: "2026-08-01", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).success, true);

  let plan = await assertSpend(owner, query, { Food: 3234, Fun: 0, Transport: 750 });
  assert.equal(plan.server_revision, 1);
  assert.equal(plan.budget.total_budget_cents, 30000);
  assert.deepEqual(field(plan, "remaining_cents"), { Food: 11766, Fun: 5000, Transport: 4250 });
  assert.deepEqual(unassigned(plan), [["healthcare", 999]]);
  assert.equal(plan.total_spend_cents, 4983, "income is never Pocket spending");
  const ids = field(plan, "id");
  const lineage = field(plan, "pocket_id");
  assert.deepEqual(new Set(Object.values(created.canonicalPocketIds)), new Set(Object.values(ids)));

  // One edit from two devices with the same mutation id: applied once.
  const update = {
    month, revision: 1, mutationId: randomUUID(), snapshot: {
      totalBudgetCents: 28000,
      pockets: [
        { id: ids.Food, name: "Food", budgetAmountCents: 12000, categories: ["groceries"] },
        { id: ids.Transport, name: "Commute", budgetAmountCents: 5000, categories: ["transportation"] },
        { id: ids.Fun, name: "Fun", budgetAmountCents: 6000, categories: ["entertainment", "shopping"] },
      ],
    },
  };
  const [first, retry] = await Promise.all([save(owner, update), save(owner, update)]);
  assert.deepEqual(retry, first);
  assert.equal(first.revision, 2);
  plan = await assertSpend(owner, query, { Commute: 750, Food: 1234, Fun: 2000 });
  assert.equal(plan.server_revision, 2);
  assert.deepEqual(field(plan, "base_budget_amount_cents"), { Commute: 5000, Food: 12000, Fun: 6000 });
  assert.deepEqual(field(plan, "remaining_cents"), { Commute: 4250, Food: 10766, Fun: 4000 });
  assert.deepEqual(field(plan, "pocket_id"), { Commute: lineage.Transport, Food: lineage.Food, Fun: lineage.Fun },
    "renaming and relinking keep the Pocket identity");

  await edit(owner, health.id, { category: "transportation" });
  await ok(owner, "delete-expense", { expenseId: groceries.id });
  plan = await assertSpend(owner, query, { Commute: 1749, Food: 0, Fun: 2000 });
  assert.deepEqual(unassigned(plan), []);

  const removal = {
    month, revision: 2, mutationId: randomUUID(), snapshot: {
      totalBudgetCents: 17000,
      pockets: [
        { id: ids.Transport, name: "Commute", budgetAmountCents: 5000, categories: ["transportation"] },
        { id: ids.Food, name: "Food", budgetAmountCents: 12000, categories: ["groceries"] },
      ],
      deletedPocketIds: [ids.Fun],
    },
  };
  const removed = await save(owner, removal);
  assert.equal(removed.revision, 3);
  plan = await assertSpend(owner, query, { Commute: 1749, Food: 0 });
  assert.equal(plan.budget.total_budget_cents, 17000);
  assert.deepEqual(unassigned(plan), [["shopping", 2000]], "the deleted Pocket's spending becomes unassigned");
  assert.equal(plan.actual_expenses.some(({ id }) => id === shopping.id), true);

  assert.deepEqual(await rpc(owner, "save_pockets_month_v1", saveArgs(owner, removal)), removed, "a replay returns the stored receipt");
  const stale = await rpc(owner, "save_pockets_month_v1", saveArgs(owner, { ...update, mutationId: randomUUID() }));
  assert.deepEqual(stale, { success: false, code: "REVISION_CONFLICT", expectedRevision: 1, currentRevision: 3 });
  const reused = await trySave(owner, { ...removal, snapshot: { ...removal.snapshot, totalBudgetCents: 1 } });
  assert.equal(reused.error?.code, "22023");
  const forged = await outsider.client.rpc("save_pockets_month_v1", saveArgs(owner, { ...removal, mutationId: randomUUID() }));
  assert.equal(forged.error?.code, "42501");
  assert.equal((await outsider.client.rpc("get_pockets_month_v3", monthArgs(owner, query))).error?.code, "42501");
  assert.equal((await outsider.client.rpc("get_pocket_period_members_v1", {
    p_user_id: owner.id, p_scope: "personal", p_household_id: null, p_budget_month: month,
    p_pocket_id: lineage.Food, p_include_projected_recurring: false,
  })).error?.code, "42501");
  plan = await assertSpend(owner, query, { Commute: 1749, Food: 0 });
  assert.equal(plan.server_revision, 3, "rejected writes leave the plan unchanged");
  assert.equal(plan.budget.total_budget_cents, 17000);
});

test("regression: changing the financial month start day moves Pocket cycle boundaries without rewriting saved months", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const groceries = (amount, date) => spend(owner, { amount, category: "groceries", date });
  const plan = (revision, month, id = "optimistic-groceries") => ({
    month, revision, snapshot: {
      totalBudgetCents: 10000,
      pockets: [{ id, name: "Groceries", budgetAmountCents: 10000, categories: ["groceries"] }],
    },
  });
  const saved = await save(owner, plan(0, "2026-09-01"));
  for (const [amount, date] of [[32, "2026-08-31"], [1, "2026-09-01"], [2, "2026-09-14"], [4, "2026-09-30"], [8, "2026-10-01"], [16, "2026-10-14"]]) {
    await groceries(amount, date);
  }
  let september = await assertSpend(owner, { month: "2026-09-01" }, { Groceries: 700 });
  assert.equal(september.period_month, "2026-09-01");

  await startDay(owner, 15);
  september = await assertSpend(owner, { month: "2026-09-01" }, { Groceries: 2800 });
  assert.equal(september.period_month, "2026-09-15");
  assert.equal(september.budget_month, "2026-09-01");
  assert.equal(september.budget.id, saved.budgetId);
  const august = await mobileMonth(owner, { month: "2026-08-01" });
  assert.deepEqual(august.envelopes, []);
  assert.equal(august.total_spend_cents, 3500, "August's cycle now ends on September 14");

  // Mobile sends the cycle start; it is the same scoped month and revision.
  // As in the apps, the saved Pocket is sent with its server ID: a second new
  // Pocket with its name is refused (20261226060500).
  const savedId = saved.canonicalPocketIds["optimistic-groceries"];
  const resaved = await save(owner, plan(1, "2026-09-15", savedId));
  assert.equal(resaved.budgetId, saved.budgetId);
  assert.equal(resaved.revision, 2);
  const conflict = await rpc(owner, "save_pockets_month_v1", saveArgs(owner, plan(1, "2026-09-20")));
  assert.equal(conflict.code, "REVISION_CONFLICT");
  assert.equal(conflict.currentRevision, 2);
  assert.deepEqual(unwrap(await owner.client.from("budgets").select("id,period_month").eq("currency", "EUR")),
    [{ id: saved.budgetId, period_month: "2026-09-01" }], "the saved month keeps its calendar key");

  // Start day 31 clamps to the last day of short months.
  await startDay(owner, 31);
  await save(owner, plan(0, "2026-02-01"));
  for (const [amount, date] of [[10, "2026-02-27"], [20, "2026-02-28"], [40, "2026-03-30"], [80, "2026-03-31"]]) {
    await groceries(amount, date);
  }
  const february = await assertSpend(owner, { month: "2026-02-01" }, { Groceries: 6000 });
  assert.equal(february.period_month, "2026-02-28");
  assert.equal((await mobileMonth(owner, { month: "2026-01-01" })).total_spend_cents, 1000);
  assert.equal((await mobileMonth(owner, { month: "2026-03-01" })).total_spend_cents, 8000);
  assert.equal((await mobileMonth(owner, { month: "2026-03-01" })).period_month, "2026-03-31");
});

test("regression: carry-over flows through historical months and only derived carry follows later edits", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const lineage = randomUUID();
  const dining = (id, overrides = {}) => ({
    ...(id ? { id } : {}), name: "Dining", budgetAmountCents: 10000, rolloverGroupId: lineage,
    rolloverEnabled: true, rolloverNegative: false, categories: ["entertainment"], ...overrides,
  });
  for (const month of ["2026-06-01", "2026-07-01", "2026-08-01"]) {
    await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 10000, pockets: [dining()] } });
  }
  const june = await spend(owner, { amount: 60, category: "entertainment", date: "2026-06-10" });
  await spend(owner, { amount: 150, category: "entertainment", date: "2026-07-10" });
  const carry = async (month) => {
    const pocket = pocketNamed(await mobileMonth(owner, { month }), "Dining");
    return {
      base: pocket.base_budget_amount_cents, incoming: pocket.automatic_incoming_cents,
      available: pocket.available_budget_cents, spent: pocket.spent_cents, remaining: pocket.remaining_cents,
    };
  };
  assert.deepEqual(await carry("2026-06-01"), { base: 10000, incoming: 0, available: 10000, spent: 6000, remaining: 4000 });
  assert.deepEqual(await carry("2026-07-01"), { base: 10000, incoming: 4000, available: 14000, spent: 15000, remaining: -1000 });
  assert.deepEqual(await carry("2026-08-01"), { base: 10000, incoming: 0, available: 10000, spent: 0, remaining: 10000 },
    "a negative balance is not carried by default");

  const envelopeId = async (month) => pocketNamed(await mobileMonth(owner, { month }), "Dining").id;
  const julyId = await envelopeId("2026-07-01");
  await save(owner, { month: "2026-07-01", revision: 1, snapshot: { totalBudgetCents: 10000, pockets: [dining(julyId, { rolloverNegative: true })] } });
  assert.deepEqual(await carry("2026-08-01"), { base: 10000, incoming: -1000, available: 9000, spent: 0, remaining: 9000 });

  const juneId = await envelopeId("2026-06-01");
  await save(owner, { month: "2026-06-01", revision: 1, snapshot: { totalBudgetCents: 10000, pockets: [dining(juneId, { rolloverCapCents: 2500 })] } });
  assert.deepEqual(await carry("2026-07-01"), { base: 10000, incoming: 2500, available: 12500, spent: 15000, remaining: -2500 });
  assert.deepEqual(await carry("2026-08-01"), { base: 10000, incoming: -2500, available: 7500, spent: 0, remaining: 7500 });

  // A transaction edit in an earlier cycle re-derives every later carry.
  await edit(owner, june.id, { amount_cents: 9000 });
  assert.deepEqual(await carry("2026-07-01"), { base: 10000, incoming: 1000, available: 11000, spent: 15000, remaining: -4000 });
  assert.deepEqual(await carry("2026-08-01"), { base: 10000, incoming: -4000, available: 6000, spent: 0, remaining: 6000 });

  // A manual carry correction belongs to the active cycle only.
  const rejected = await trySave(owner, {
    month: "2026-07-01", revision: 2,
    snapshot: { carryOverridesOnly: true, pockets: [{ id: julyId, carryOverrideCents: 0 }] },
  });
  assert.equal(rejected.error?.code, "22023");
  assert.equal((await mobileMonth(owner, { month: "2026-07-01" })).server_revision, 2);

  // Editing a historical allocation never rewrites a later saved month.
  await save(owner, { month: "2026-07-01", revision: 2, snapshot: { totalBudgetCents: 12000, pockets: [dining(julyId, { budgetAmountCents: 12000, rolloverNegative: true })] } });
  assert.deepEqual(await carry("2026-07-01"), { base: 12000, incoming: 1000, available: 13000, spent: 15000, remaining: -2000 });
  assert.deepEqual(await carry("2026-08-01"), { base: 10000, incoming: -2000, available: 8000, spent: 0, remaining: 8000 });
  assert.equal((await mobileMonth(owner, { month: "2026-08-01" })).budget.total_budget_cents, 10000);
});

test("regression: persistent Pockets continue into the current cycle and keep earlier months unchanged", { timeout: 300_000 }, async (t) => {
  const owner = await actor();
  const current = await rpc(owner, "pocket_current_anchor_month_v1", { p_user_id: owner.id });
  const persistentFrom = await rpc(owner, "pocket_feature_from_month_v1", {
    p_feature: "persistent_pockets", p_scope_kind: "personal", p_scope_id: owner.id,
  });
  if (persistentFrom > current) {
    t.skip(`persistence starts ${persistentFrom}, after the current cycle ${current}`);
    return;
  }
  const [year, monthNumber] = current.split("-").map(Number);
  const previousDate = new Date(Date.UTC(year, monthNumber - 2, 1));
  const previous = previousDate.toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(today.slice(0, 7), current.slice(0, 7), "start day 1 places today in the current anchor month");

  const lineage = randomUUID();
  const pocket = (overrides = {}) => ({
    name: "Groceries", budgetAmountCents: 5000, rolloverGroupId: lineage, rolloverEnabled: true,
    categories: ["groceries"], ...overrides,
  });
  const source = await save(owner, { month: previous, revision: 0, snapshot: { totalBudgetCents: 5000, pockets: [pocket()] } });
  await spend(owner, { amount: 30, category: "groceries", date: previous.slice(0, 8) + "10" });
  await spend(owner, { amount: 10, category: "groceries", date: today });

  let plan = await assertSpend(owner, { month: current }, { Groceries: 1000 });
  assert.equal(plan.budget.is_continuation, true);
  assert.equal(plan.budget.continued_from_budget_id, source.budgetId);
  assert.equal(plan.server_revision, 1, "continuation is a revision the next save must expect");
  let continued = pocketNamed(plan, "Groceries");
  assert.equal(continued.pocket_id, lineage);
  assert.deepEqual([continued.base_budget_amount_cents, continued.automatic_incoming_cents, continued.available_budget_cents],
    [5000, 2000, 7000]);
  assert.equal((await mobileMonth(owner, { month: current })).budget.id, plan.budget.id, "reading again never copies twice");

  const stale = await rpc(owner, "save_pockets_month_v1", saveArgs(owner, {
    month: current, revision: 0, snapshot: { totalBudgetCents: 5000, pockets: [pocket()] },
  }));
  assert.deepEqual([stale.code, stale.currentRevision], ["REVISION_CONFLICT", 1]);

  // A historical edit changes derived carry, never the continued plan.
  const previousId = pocketNamed(await mobileMonth(owner, { month: previous }), "Groceries").id;
  await save(owner, { month: previous, revision: 1, snapshot: { totalBudgetCents: 6000, pockets: [pocket({ id: previousId, budgetAmountCents: 6000 })] } });
  plan = await mobileMonth(owner, { month: current });
  continued = pocketNamed(plan, "Groceries");
  assert.deepEqual([continued.base_budget_amount_cents, continued.automatic_incoming_cents, continued.available_budget_cents],
    [5000, 3000, 8000]);
  assert.equal(plan.server_revision, 1);

  const edited = await save(owner, {
    month: current, revision: 1,
    snapshot: { totalBudgetCents: 7000, pockets: [pocket({ id: continued.id, budgetAmountCents: 7000 })] },
  });
  assert.equal(edited.revision, 2);
  plan = await assertSpend(owner, { month: current }, { Groceries: 1000 });
  continued = pocketNamed(plan, "Groceries");
  assert.deepEqual([continued.base_budget_amount_cents, continued.available_budget_cents, continued.remaining_cents],
    [7000, 10000, 9000]);
  assert.equal(pocketNamed(await mobileMonth(owner, { month: previous }), "Groceries").base_budget_amount_cents, 6000);

  // Removing every Pocket of the cycle stays removed.
  await save(owner, { month: current, revision: 2, snapshot: { totalBudgetCents: 0, pockets: [], deletedPocketIds: [continued.id] } });
  plan = await mobileMonth(owner, { month: current });
  assert.deepEqual(plan.envelopes, []);
  assert.equal(plan.server_revision, 3);
  assert.deepEqual(unassigned(plan), [["groceries", 1000]]);
  assert.equal(pocketNamed(await mobileMonth(owner, { month: previous }), "Groceries").spent_cents, 3000);
});

test("regression: an explicit Pocket is a single Pocket; exclusions, moves and automatic tracking never double count", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const may = "2026-05-01";
  const june = "2026-06-01";
  const food = randomUUID();
  const home = randomUUID();
  const gifts = randomUUID();
  const pocket = (name, rolloverGroupId, categories) => ({ name, rolloverGroupId, budgetAmountCents: 10000, categories });
  await save(owner, { month: may, revision: 0, snapshot: { totalBudgetCents: 30000, pockets: [
    pocket("Food", food, ["groceries"]), pocket("Home", home, ["household"]), pocket("Gifts", gifts, ["shopping"]),
  ] } });
  await save(owner, { month: june, revision: 0, snapshot: { totalBudgetCents: 20000, pockets: [
    pocket("Home", home, ["household"]), pocket("Gifts", gifts, ["shopping"]),
  ] } });

  const automatic = await spend(owner, { amount: 10, category: "groceries", date: "2026-05-04" });
  const chosenReply = await ok(owner, "save-expense", {
    amount: 20, category: "groceries", currency: "EUR", date: "2026-05-06", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), pocketId: home,
  });
  const chosen = chosenReply.data;
  let plan = await assertSpend(owner, { month: may }, { Food: 1000, Gifts: 0, Home: 2000 });
  assert.deepEqual(plan.pocket_membership_policies.map(({ expense_id, mode }) => [expense_id, mode]), [[chosen.id, "explicit"]]);

  assert.equal((await assign(owner, [{ expenseId: automatic.id, pocketId: food, state: "exclude" }])).success, true);
  plan = await assertSpend(owner, { month: may }, { Food: 0, Gifts: 0, Home: 2000 });
  assert.deepEqual(unassigned(plan), [["groceries", 1000]], "an excluded expense in no other Pocket is unassigned");
  assert.deepEqual((await pocketDetails(owner, { month: may, pocketId: food })).excluded.map(({ expense_id }) => expense_id), [automatic.id]);

  // Explicitly adding an expense to a Pocket makes it belong to that Pocket
  // only (20261217120100): it is explicit-only from now on.
  const added = await assign(owner, [{ expenseId: automatic.id, pocketId: gifts, state: "include" }]);
  assert.deepEqual(added.policies, [{ expenseId: automatic.id, membershipPolicy: "explicit" }]);
  plan = await assertSpend(owner, { month: may }, { Food: 0, Gifts: 1000, Home: 2000 });
  assert.equal(pocketNamed(plan, "Gifts").manual_member_count, 1);
  assert.deepEqual(unassigned(plan), []);

  // A category that matches another Pocket never adds a second Pocket.
  await edit(owner, automatic.id, { category: "household" });
  plan = await assertSpend(owner, { month: may }, { Food: 0, Gifts: 1000, Home: 2000 });
  assert.deepEqual((await pocketDetails(owner, { month: may, pocketId: gifts })).members.map(({ expense_id, membership }) =>
    [expense_id, membership]), [[automatic.id, "manual"]]);

  // Choosing another Pocket moves it; the previous inclusion is cleared.
  const moved = await assign(owner, [{ expenseId: automatic.id, pocketId: home, state: "include" }]);
  assert.deepEqual(moved.assignments.map(({ pocketId, state }) => [pocketId, state])
    .sort(([a], [b]) => a.localeCompare(b)),
  [[gifts, "automatic"], [home, "include"]].sort(([a], [b]) => a.localeCompare(b)));
  plan = await assertSpend(owner, { month: may }, { Food: 0, Gifts: 0, Home: 3000 });
  // One inclusion; the earlier Food exclusion stays (irrelevant while the
  // expense is explicit-only, cleared by Track automatically).
  assert.deepEqual(plan.pocket_assignments.filter(({ expense_id }) => expense_id === automatic.id)
    .map(({ pocket_id, state }) => [pocket_id, state]).sort(([a], [b]) => a.localeCompare(b)),
  [[food, "exclude"], [home, "include"]].sort(([a], [b]) => a.localeCompare(b)));
  const twoPockets = await owner.client.rpc("set_pocket_transaction_assignments_v1", {
    p_user_id: owner.id, p_mutation_id: randomUUID(), p_changes: [
      { expenseId: automatic.id, pocketId: food, state: "include" },
      { expenseId: automatic.id, pocketId: gifts, state: "include" },
    ],
  });
  assert.equal(twoPockets.error?.code, "22023", "one explicit Pocket per expense");
  await assertSpend(owner, { month: may }, { Food: 0, Gifts: 0, Home: 3000 });

  // An explicitly saved expense never joins a Pocket by category, whatever its category or date.
  await edit(owner, chosen.id, { category: "shopping" });
  await assertSpend(owner, { month: may }, { Food: 0, Gifts: 0, Home: 3000 });
  await edit(owner, chosen.id, { date: "2026-06-06" });
  await assertSpend(owner, { month: may }, { Food: 0, Gifts: 0, Home: 1000 });
  await assertSpend(owner, { month: june }, { Gifts: 0, Home: 2000 });

  // "Track automatically" removes the explicit Pocket and every explicit
  // decision of the expense (20261217120000): only the category rules
  // decide, so it now counts in Gifts by category and no longer in Home.
  const restored = await assign(owner, [{ expenseId: chosen.id, membershipPolicy: "automatic" }]);
  assert.deepEqual(restored.policies, [{ expenseId: chosen.id, membershipPolicy: "automatic" }]);
  assert.deepEqual(restored.assignments.map(({ expenseId, pocketId, state }) => [expenseId, pocketId, state]),
    [[chosen.id, home, "automatic"]], "the restore reports the cleared inclusion");
  plan = await assertSpend(owner, { month: june }, { Gifts: 2000, Home: 0 });
  assert.deepEqual(plan.pocket_assignments.filter(({ expense_id }) => expense_id === chosen.id), [],
    "no explicit decision survives the restore");
  assert.deepEqual(unassigned(plan), []);
  assert.deepEqual(plan.pocket_membership_policies, []);
  const delta = await rpc(owner, "get_pocket_assignment_delta_v1", {
    p_user_id: owner.id, p_since: null, p_since_id: null, p_limit: 500,
  });
  assert.deepEqual(delta.assignments.filter(({ expense_id }) => expense_id === chosen.id)
    .map(({ pocket_id, state }) => [pocket_id, state]), [[home, "automatic"]],
  "other devices receive the cleared inclusion through the assignment delta");

  // Track automatically on the moved expense restores category matching,
  // also where it had been excluded.
  await assign(owner, [{ expenseId: automatic.id, membershipPolicy: "automatic" }]);
  await assertSpend(owner, { month: may }, { Food: 0, Gifts: 0, Home: 1000 });
  await edit(owner, automatic.id, { category: "groceries" });
  plan = await assertSpend(owner, { month: may }, { Food: 1000, Gifts: 0, Home: 0 });
  assert.deepEqual(plan.pocket_assignments.filter(({ expense_id }) => expense_id === automatic.id), []);
  assert.deepEqual(plan.pocket_membership_policies, []);

  const template = await spend(owner, {
    amount: 5, category: "groceries", date: "2026-05-02", isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-05-02" },
  });
  const income = (await ok(owner, "save-income", {
    amount: 50, category: "groceries", currency: "EUR", date: "2026-05-03", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  for (const expenseId of [template.id, income.id]) {
    assert.equal((await assign(owner, [{ expenseId, pocketId: food, state: "include" }])).code, "INELIGIBLE");
  }
  assert.equal((await assign(owner, [{ expenseId: automatic.id, pocketId: randomUUID(), state: "include" }])).code, "POCKET_NOT_FOUND");
  await assertSpend(owner, { month: may }, { Food: 1000, Gifts: 0, Home: 0 });
});

test("regression: multi-currency Pockets convert at each expense date and follow amount, date, currency and policy changes", { timeout: 300_000 }, async () => {
  // Provider boundary: two dated USD-based quotes, seeded once.
  await sql(`
    insert into public.currency_rate_daily (base_currency, rate_date, rates, source)
    values ('USD', '2026-04-10', '{"USD":1,"EUR":0.8,"GBP":0.5}', 'local-qa-pockets'),
           ('USD', '2026-04-20', '{"USD":1,"EUR":0.9,"GBP":0.6}', 'local-qa-pockets')
    on conflict (base_currency, rate_date) do nothing;
  `);
  assert.deepEqual(await sqlJson(`select rate_date::text, rates from public.currency_rate_daily
    where base_currency = 'USD' and rate_date between '2026-04-01' and '2026-04-30' order by rate_date`), [
    { rate_date: "2026-04-10", rates: { USD: 1, EUR: 0.8, GBP: 0.5 } },
    { rate_date: "2026-04-20", rates: { USD: 1, EUR: 0.9, GBP: 0.6 } },
  ], "only this suite's April quotes exist");

  const owner = await actor();
  const month = "2026-04-01";
  await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 70000, pockets: [
    { id: "optimistic-travel", name: "Travel", budgetAmountCents: 50000, categories: ["travel"], currencyTracking: "all" },
    { id: "optimistic-food", name: "Food", budgetAmountCents: 20000, categories: ["groceries"] },
  ] } });
  const usd = await spend(owner, { amount: 100, currency: "USD", category: "travel", date: "2026-04-10" });
  await spend(owner, { amount: 50.01, currency: "GBP", category: "travel", date: "2026-04-20" });
  const chf = await spend(owner, { amount: 10, currency: "CHF", category: "travel", date: "2026-04-12" });
  const eur = await spend(owner, { amount: 12.34, category: "travel", date: "2026-04-15" });
  const usdGroceries = await spend(owner, { amount: 20, currency: "USD", category: "groceries", date: "2026-04-11" });

  // 10000 × 0.8 = 8000; 5001 × 0.9 / 0.6 = 7501.5 → 7502 (half away from zero); CHF has no quote.
  let plan = await assertSpend(owner, { month }, { Food: 0, Travel: 16736 });
  let travel = pocketNamed(plan, "Travel");
  assert.equal(travel.currency_tracking, "all");
  assert.equal(pocketNamed(plan, "Food").currency_tracking, "base");
  assert.equal(travel.fx_missing_count, 1);
  const travelDetails = await pocketDetails(owner, { month, pocketId: travel.pocket_id });
  assert.deepEqual(travelDetails.members.filter(({ fx_status }) => fx_status === "missing").map(({ expense_id, contribution_cents }) =>
    [expense_id, contribution_cents]), [[chf.id, null]], "a missing quote is reported, never converted 1:1");

  const view = (currency) => mobileMonth(owner, { month, currency });
  assert.deepEqual(unassigned(await view("USD")), [["groceries", 2000]], "a converted member is not unassigned in its own currency view");
  assert.deepEqual(unassigned(await view("GBP")), []);
  assert.deepEqual(unassigned(await view("CHF")), []);
  assert.equal((await view("USD")).envelopes.length, 0, "Pocket cards stay in their native budget");

  await edit(owner, usd.id, { amount_cents: 20000 });
  await assertSpend(owner, { month }, { Food: 0, Travel: 24736 });
  await edit(owner, usd.id, { date: "2026-04-20" });
  await assertSpend(owner, { month }, { Food: 0, Travel: 26736 });
  await edit(owner, usd.id, { currency: "EUR" });
  await assertSpend(owner, { month }, { Food: 0, Travel: 28736 });

  plan = await mobileMonth(owner, { month });
  const ids = field(plan, "id");
  await save(owner, { month, revision: plan.server_revision, snapshot: { totalBudgetCents: 70000, pockets: [
    { id: ids.Travel, name: "Travel", budgetAmountCents: 50000, categories: ["travel"], currencyTracking: "base" },
    { id: ids.Food, name: "Food", budgetAmountCents: 20000, categories: ["groceries"] },
  ] } });
  plan = await assertSpend(owner, { month }, { Food: 0, Travel: 21234 });
  assert.equal(pocketNamed(plan, "Travel").fx_missing_count, 0);
  assert.deepEqual(unassigned(await view("GBP")), [["travel", 5001]]);
  assert.deepEqual(unassigned(await view("CHF")), [["travel", 1000]]);

  // An explicit inclusion counts in any currency at its own date's quote.
  assert.equal((await assign(owner, [{ expenseId: usdGroceries.id, pocketId: pocketNamed(plan, "Food").pocket_id, state: "include" }])).success, true);
  await assertSpend(owner, { month }, { Food: 1600, Travel: 21234 });
  assert.deepEqual(unassigned(await view("USD")), []);

  // Wallet binding changes move money between wallets, never between Pockets.
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic EUR wallet", currency: "EUR", openingBalanceCents: 10000 })).data;
  const usdWallet = (await ok(owner, "save-wallet", { name: "Synthetic USD wallet", currency: "USD", openingBalanceCents: 10000 })).data;
  await edit(owner, eur.id, { account_id: wallet.id });
  const mismatch = await call(owner, "update-expense", { expenseId: eur.id, updates: { account_id: usdWallet.id } });
  assert.notEqual(mismatch.status, 200, "a transaction never binds to a wallet in another currency");
  assert.deepEqual(unwrap(await owner.client.from("expenses").select("account_id,currency").eq("id", eur.id)),
    [{ account_id: wallet.id, currency: "EUR" }]);
  await assertSpend(owner, { month }, { Food: 1600, Travel: 21234 });
});

// Owner rule (2026-12-17): a recurring occurrence is spending only once it is
// confirmed. Clients up to 6.0.1 still ask for forecasts (`projected: true`);
// the server must not count unconfirmed occurrences for them either.
test("regression: only confirmed recurring occurrences count as Pocket spending, whatever the client asks, and recurring income never counts", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const month = "2026-03-01";
  await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 40000, pockets: [
    { name: "Bills", budgetAmountCents: 20000, categories: ["utilities"] },
    { name: "Subscriptions", budgetAmountCents: 10000, categories: ["subscriptions"] },
    { name: "Pay", budgetAmountCents: 10000, categories: ["salary"] },
  ] } });
  const bills = await spend(owner, {
    amount: 50, category: "utilities", date: "2026-03-05", isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-03-05" },
  });
  await spend(owner, {
    amount: 10, category: "subscriptions", date: "2026-03-02", isRecurring: true,
    recurrence_rule: { frequency: "weekly", interval: 1, anchor_date: "2026-03-02" },
  });
  for (const extra of [
    { amount: 1000, date: "2026-03-01", isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-03-01" } },
    { amount: 300, date: "2026-03-15" },
  ]) {
    assert.equal((await ok(owner, "save-income", {
      category: "salary", currency: "EUR", accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...extra,
    })).success, true);
  }

  const queries = [{ month }, { month, projected: true }];
  async function assertConfirmedOnly(expected, totalCents) {
    for (const query of queries) {
      const plan = await assertSpend(owner, query, expected);
      const label = `projected=${query.projected === true}`;
      assert.equal(plan.total_spend_cents, totalCents, `${label}: unconfirmed occurrences and income are not spending`);
      assert.deepEqual(plan.projected_recurring_expenses ?? [], [], `${label}: no forecast is counted`);
      for (const envelope of plan.envelopes) {
        assert.equal(envelope.v2_projected_member_count ?? 0, 0, `${label}: ${envelope.name}`);
        const details = await pocketDetails(owner, { ...query, pocketId: envelope.pocket_id });
        assert((details.members ?? []).every(({ is_projected }) => is_projected !== true), `${label}: ${envelope.name} details`);
      }
    }
  }
  await assertConfirmedOnly({ Bills: 0, Pay: 0, Subscriptions: 0 }, 0);

  const occurrence = { recurringId: bills.id, scheduledOccurrenceDate: "2026-03-05" };
  const confirmed = await ok(owner, "confirm-recurring-occurrence", {
    ...occurrence, paidDate: "2026-03-05", amount: 48, accountId: null, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  });
  assert.equal(confirmed.success, true);
  await assertConfirmedOnly({ Bills: 4800, Pay: 0, Subscriptions: 0 }, 4800);

  assert.equal((await ok(owner, "unconfirm-recurring-occurrence", occurrence)).success, true);
  await assertConfirmedOnly({ Bills: 0, Pay: 0, Subscriptions: 0 }, 0);
  assert.equal((await ok(owner, "skip-recurring-occurrence", occurrence)).success, true);
  await assertConfirmedOnly({ Bills: 0, Pay: 0, Subscriptions: 0 }, 0);

  // Start day 10: March's cycle is March 10 - April 9; still nothing unconfirmed is spending.
  await startDay(owner, 10);
  await assertConfirmedOnly({ Bills: 0, Pay: 0, Subscriptions: 0 }, 0);
});

test("regression: Shared Space Pockets count each member's visible rows once and never expose private rows", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const month = "2026-06-01";
  const query = { month, householdId };
  const created = await save(owner, { month, householdId, revision: 0, snapshot: { totalBudgetCents: 25000, pockets: [
    { id: "optimistic-groceries", name: "Groceries", budgetAmountCents: 20000, categories: ["groceries"] },
    { id: "optimistic-other", name: "Other", budgetAmountCents: 5000, categories: ["uncategorized"] },
  ] } });
  assert.equal(created.revision, 1);

  const shared = await spend(owner, { amount: 10, category: "groceries", date: "2026-06-03", householdId });
  const insert = async (user, privacy_scope, amount_cents, date) => unwrap(await user.client.from("expenses").insert({
    user_id: user.id, household_id: householdId, date, amount_cents, currency: "EUR",
    privacy_scope, category: "groceries", type: "expense",
  }).select("id").single()).id;
  const memberPrivate = await insert(member, "private", 700, "2026-06-04");
  await insert(member, "balances_only", 300, "2026-06-05");
  const memberFull = await insert(member, "full", 500, "2026-06-06");
  const ownerPrivate = await insert(owner, "private", 400, "2026-06-07");

  let ownerView = await assertSpend(owner, query, { Groceries: 1900, Other: 300 });
  let memberView = await assertSpend(member, query, { Groceries: 2500, Other: 0 });
  assert.deepEqual(unassigned(ownerView), []);
  assert.equal(JSON.stringify(ownerView).includes(memberPrivate), false, "another member's private row never appears");
  assert.equal(JSON.stringify(memberView).includes(ownerPrivate), false);
  const groceries = pocketNamed(ownerView, "Groceries").pocket_id;
  assert.equal(JSON.stringify(await pocketDetails(owner, { month, householdId, pocketId: groceries })).includes(memberPrivate), false);
  assert.equal(memberView.server_revision, 1);

  assert.equal((await assign(owner, [{ expenseId: memberPrivate, pocketId: groceries, state: "include" }])).code, "NOT_FOUND");
  assert.equal((await assign(owner, [{ expenseId: memberFull, pocketId: groceries, state: "exclude" }])).success, true);
  ownerView = await assertSpend(owner, query, { Groceries: 1400, Other: 300 });
  memberView = await assertSpend(member, query, { Groceries: 2000, Other: 0 });
  assert.deepEqual(unassigned(memberView), [["groceries", 500]]);
  await edit(owner, shared.id, { amount_cents: 1500 });
  await assertSpend(member, query, { Groceries: 2500, Other: 0 });

  const ids = field(memberView, "id");
  const plan = (revision, groceriesCents) => ({
    month, householdId, revision, snapshot: { totalBudgetCents: groceriesCents + 5000, pockets: [
      { id: ids.Groceries, name: "Groceries", budgetAmountCents: groceriesCents, categories: ["groceries"] },
      { id: ids.Other, name: "Other", budgetAmountCents: 5000, categories: ["uncategorized"] },
    ] },
  });
  assert.equal((await save(member, plan(1, 25000))).revision, 2);
  const outcomes = await Promise.all([
    rpc(owner, "save_pockets_month_v1", saveArgs(owner, plan(2, 30000))),
    rpc(member, "save_pockets_month_v1", saveArgs(member, plan(2, 35000))),
  ]);
  assert.deepEqual(outcomes.map(({ success }) => success).sort(), [false, true], "one concurrent save wins");
  const loser = outcomes.find(({ success }) => !success);
  assert.deepEqual([loser.code, loser.currentRevision], ["REVISION_CONFLICT", 3]);
  const winner = outcomes.indexOf(outcomes.find(({ success }) => success));
  ownerView = await mobileMonth(owner, query);
  assert.equal(ownerView.server_revision, 3);
  assert.equal(pocketNamed(ownerView, "Groceries").base_budget_amount_cents, winner === 0 ? 30000 : 35000);
  assert.equal(ownerView.budget.total_budget_cents, winner === 0 ? 35000 : 40000);

  for (const request of [
    outsider.client.rpc("get_pockets_month_v4", monthArgs(outsider, query)),
    outsider.client.rpc("save_pockets_month_v1", saveArgs(outsider, plan(3, 1000))),
    outsider.client.rpc("pocket_period_rows_v1", {
      p_user_id: outsider.id, p_scope: "household", p_household_id: householdId,
      p_range_start: "2026-06-01", p_range_end: "2026-07-01", p_currencies: ["EUR"], p_include_projected: false,
    }),
  ]) {
    assert.equal((await request).error?.code, "42501");
  }
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  assert.equal((await member.client.rpc("get_pockets_month_v4", monthArgs(member, query))).error?.code, "42501");
  assert.equal((await mobileMonth(owner, query)).server_revision, 3);
});

test("contracts: generate-pocket-month-review and pockets-month-review-notifications refuse before any model call", { timeout: 180_000 }, async () => {
  const free = await actor();
  const plus = await actor();
  const spaceOwner = await actor();
  await grantPlus(plus.id);
  const householdId = await sharedSpace(spaceOwner);
  const current = await rpc(plus, "pocket_current_anchor_month_v1", { p_user_id: plus.id });
  const request = { scope: "personal", currency: "EUR", cycleStart: current };

  await refused(null, "generate-pocket-month-review", request, 401);
  await refused(plus, "generate-pocket-month-review", { scope: "personal", currency: "EUR" }, 400);
  await refused(plus, "generate-pocket-month-review", { ...request, householdId }, 400);
  assert.equal((await refused(free, "generate-pocket-month-review", request, 403)).code, "SUBSCRIPTION_REQUIRED");
  assert.equal((await refused(plus, "generate-pocket-month-review", { ...request, cycleStart: `${current.slice(0, 8)}15` }, 400)).code,
    "POCKET_REVIEW_CYCLE_START_MISMATCH");
  // Another Space's review is an authorization refusal, not a retryable error.
  assert.equal((await refused(plus, "generate-pocket-month-review", { ...request, scope: "household", householdId }, 403)).code,
    "POCKET_SCOPE_FORBIDDEN");
  // No Pockets and no spending: nothing to send to a model.
  assert.equal((await refused(plus, "generate-pocket-month-review", request, 409)).code, "POCKETS_REQUIRED");

  const before = await sqlJson(`select count(*)::int as count from public.notification_events where event_type = 'pockets_month_review'`);
  await refused(plus, "pockets-month-review-notifications", {}, 401);
  assert.deepEqual(await sqlJson(`select count(*)::int as count from public.notification_events where event_type = 'pockets_month_review'`), before);
});

const assignmentRows = (expenseId) => sqlJson(`select pocket_id, state from public.pocket_transaction_assignments
  where expense_id = ${literal(expenseId)} order by pocket_id`);
const policyRows = (expenseId) => sqlJson(`select mode from public.pocket_transaction_policies where expense_id = ${literal(expenseId)}`);
const includedIn = async (expenseId) => (await assignmentRows(expenseId)).filter(({ state }) => state === "include").map(({ pocket_id }) => pocket_id);

test("regression: two devices choosing, switching and restoring one expense's Pocket at the same moment leave one consistent state", { timeout: 300_000 }, async () => {
  const phone = await actor();
  const laptop = await secondDevice(phone);
  const month = "2026-05-01";
  const [food, home, gifts] = [randomUUID(), randomUUID(), randomUUID()];
  const pocket = (name, rolloverGroupId, categories) => ({ name, rolloverGroupId, budgetAmountCents: 10000, categories });
  await save(phone, { month, revision: 0, snapshot: { totalBudgetCents: 30000, pockets: [
    pocket("Food", food, ["groceries"]), pocket("Home", home, ["household"]), pocket("Gifts", gifts, ["shopping"]),
  ] } });
  const chosen = await spend(phone, { amount: 10, category: "groceries", date: "2026-05-04" });
  await assertSpend(phone, { month }, { Food: 1000, Gifts: 0, Home: 0 });
  const policyLock = advisoryKey(`'pocket-policy:' || :'fixture_id'`);

  // Device 1 picks Home while device 2 picks Gifts: one explicit Pocket survives.
  const picks = await overlapWrites(policyLock, chosen.id, [
    () => assign(phone, [{ expenseId: chosen.id, pocketId: home, state: "include" }]),
    () => assign(laptop, [{ expenseId: chosen.id, pocketId: gifts, state: "include" }]),
  ]);
  assert.deepEqual(picks.map(({ success }) => success), [true, true]);
  const [winner, ...extra] = await includedIn(chosen.id);
  assert.deepEqual(extra, [], "an expense is explicitly in exactly one Pocket");
  assert([home, gifts].includes(winner));
  const loser = winner === home ? gifts : home;
  assert.deepEqual((await assignmentRows(chosen.id)).filter(({ pocket_id }) => pocket_id === loser)
    .every(({ state }) => state === "automatic"), true, "the other device's choice was moved off, not kept");
  assert.deepEqual(await policyRows(chosen.id), [{ mode: "explicit" }]);
  await assertSpend(phone, { month }, { Food: 0, Gifts: winner === gifts ? 1000 : 0, Home: winner === home ? 1000 : 0 });
  assert.deepEqual(await assertSpend(laptop, { month }, { Food: 0, Gifts: winner === gifts ? 1000 : 0, Home: winner === home ? 1000 : 0 })
    .then(({ pocket_membership_policies }) => pocket_membership_policies.map(({ expense_id }) => expense_id)), [chosen.id]);

  // "Track automatically" on one device while the other picks the free Pocket.
  const restoreAndPick = await overlapWrites(policyLock, chosen.id, [
    () => assign(phone, [{ expenseId: chosen.id, membershipPolicy: "automatic" }]),
    () => assign(laptop, [{ expenseId: chosen.id, pocketId: loser, state: "include" }]),
  ]);
  assert.deepEqual(restoreAndPick.map(({ success }) => success), [true, true]);
  const included = await includedIn(chosen.id);
  const policy = await policyRows(chosen.id);
  if (policy.length) {
    // The restore ran first: the later pick is the only explicit Pocket.
    assert.deepEqual([included, policy], [[loser], [{ mode: "explicit" }]]);
    await assertSpend(phone, { month }, { Food: 0, Gifts: loser === gifts ? 1000 : 0, Home: loser === home ? 1000 : 0 });
  } else {
    // The pick ran first and the restore cleared it: category rules only.
    assert.deepEqual(included, [], "no explicit Pocket survives without its policy");
    assert.deepEqual((await assignmentRows(chosen.id)).filter(({ state }) => state !== "automatic"), []);
    await assertSpend(phone, { month }, { Food: 1000, Gifts: 0, Home: 0 });
  }
});

test("regression: a Pocket month read that continues the month and a concurrent month save never duplicate or mix the month", { timeout: 300_000 }, async (t) => {
  const phone = await actor();
  const laptop = await secondDevice(phone);
  const current = await rpc(phone, "pocket_current_anchor_month_v1", { p_user_id: phone.id });
  const persistentFrom = await rpc(phone, "pocket_feature_from_month_v1", {
    p_feature: "persistent_pockets", p_scope_kind: "personal", p_scope_id: phone.id,
  });
  if (persistentFrom > current) {
    t.skip(`persistence starts ${persistentFrom}, after the current cycle ${current}`);
    return;
  }
  const [year, monthNumber] = current.split("-").map(Number);
  const previous = new Date(Date.UTC(year, monthNumber - 2, 1)).toISOString().slice(0, 10);
  const lineage = randomUUID();
  const source = await save(phone, { month: previous, revision: 0, snapshot: { totalBudgetCents: 5000, pockets: [
    { name: "Groceries", budgetAmountCents: 5000, rolloverGroupId: lineage, categories: ["groceries"] },
  ] } });
  const monthLock = advisoryKey(`'personal:' || :'fixture_id' || ':EUR:${current}'`);
  const currentBudgets = () => sqlJson(`select id, continued_from_budget_id from public.budgets
    where user_id = ${literal(phone.id)} and household_id is null and upper(currency) = 'EUR' and period_month = ${literal(current)}`);
  assert.deepEqual(await currentBudgets(), []);

  // Device 1 opens the missing month (continuation) while device 2 saves it from scratch.
  const customSnapshot = { totalBudgetCents: 7000, pockets: [{ name: "Custom", budgetAmountCents: 7000, categories: ["dining"] }] };
  const [read, firstSave] = await overlapWrites(monthLock, phone.id, [
    () => mobileMonth(phone, { month: current }),
    () => trySave(laptop, { month: current, revision: 0, snapshot: customSnapshot }),
  ]);
  const budgets = await currentBudgets();
  assert.equal(budgets.length, 1, "one budget row for the month, whoever got the lock first");
  const stored = await sqlJson(`select e.name from public.budget_envelopes e where e.budget_id = ${literal(budgets[0].id)} order by e.name`);
  if (firstSave.data?.success) {
    assert.deepEqual([stored.map(({ name }) => name), budgets[0].continued_from_budget_id], [["Custom"], null]);
    assert.deepEqual(read.envelopes.map(({ name }) => name), ["Custom"]);
    assert.equal(read.server_revision, 1);
  } else {
    assert.equal(firstSave.error, null);
    assert.deepEqual([firstSave.data.code, firstSave.data.currentRevision], ["REVISION_CONFLICT", 1]);
    assert.deepEqual([stored.map(({ name }) => name), budgets[0].continued_from_budget_id], [["Groceries"], source.budgetId]);
    assert.deepEqual(read.envelopes.map(({ name }) => name), ["Groceries"]);
  }

  // Two devices edit the same revision at once: one applies, the other is told to refresh.
  const plan = await mobileMonth(phone, { month: current });
  assert.equal(plan.server_revision, 1);
  const [only] = plan.envelopes;
  const categories = firstSave.data?.success ? ["dining"] : ["groceries"];
  const edit = (amountCents) => ({
    month: current, revision: 1, snapshot: { totalBudgetCents: amountCents, pockets: [{
      id: only.id, name: only.name, budgetAmountCents: amountCents, rolloverGroupId: only.pocket_id, categories,
    }] },
  });
  const outcomes = await overlapWrites(monthLock, phone.id, [
    () => rpc(phone, "save_pockets_month_v1", saveArgs(phone, edit(6100))),
    () => rpc(laptop, "save_pockets_month_v1", saveArgs(laptop, edit(6200))),
  ]);
  assert.deepEqual(outcomes.map(({ success }) => success).sort(), [false, true]);
  const rejected = outcomes.find(({ success }) => !success);
  assert.deepEqual([rejected.code, rejected.currentRevision], ["REVISION_CONFLICT", 2]);
  const winning = outcomes[0].success ? 6100 : 6200;
  const after = await mobileMonth(phone, { month: current });
  assert.equal(after.server_revision, 2);
  assert.deepEqual([after.budget.total_budget_cents, after.envelopes.map(({ base_budget_amount_cents }) => base_budget_amount_cents)],
    [winning, [winning]], "the stored month is exactly the winner's, never a mix");
  assert.equal((await currentBudgets()).length, 1);
  assert.deepEqual(unwrap(await laptop.client.from("budget_envelopes").select("id").eq("budget_id", budgets[0].id)).length, 1);
});

test("regression: deleting the Pocket an expense was explicitly added to leaves it unassigned, never in another Pocket by category, until the Pocket returns or tracking is restored", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const [may, june] = ["2026-05-01", "2026-06-01"];
  const [food, home] = [randomUUID(), randomUUID()];
  const pocket = (name, rolloverGroupId, categories, extra = {}) => ({ name, rolloverGroupId, budgetAmountCents: 10000, categories, ...extra });
  for (const month of [may, june]) {
    await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 20000, pockets: [pocket("Food", food, ["groceries"]), pocket("Home", home, ["household"])] } });
  }
  await spend(owner, { amount: 10, category: "groceries", date: "2026-05-04" });
  const chosenReply = await ok(owner, "save-expense", {
    amount: 20, category: "groceries", currency: "EUR", date: "2026-05-06", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), pocketId: home,
  });
  const chosen = chosenReply.data;
  let plan = await assertSpend(owner, { month: may }, { Food: 1000, Home: 2000 });
  const ids = field(plan, "id");

  // The Pocket is removed from May only.
  await save(owner, { month: may, revision: plan.server_revision, snapshot: {
    totalBudgetCents: 10000, pockets: [pocket("Food", food, ["groceries"], { id: ids.Food })], deletedPocketIds: [ids.Home],
  } });
  plan = await assertSpend(owner, { month: may }, { Food: 1000 });
  assert.deepEqual(unassigned(plan), [["groceries", 2000]], "the explicitly chosen expense is unassigned, not moved to Food by its category");
  assert.deepEqual(await includedIn(chosen.id), [home], "the decision is kept for the Pocket's lineage");
  assert.deepEqual((await mobileMonth(owner, { month: june })).envelopes.map(({ name }) => name).sort(), ["Food", "Home"]);

  // The same Pocket lineage returning makes the expense a member again.
  await save(owner, { month: may, revision: plan.server_revision, snapshot: {
    totalBudgetCents: 20000, pockets: [pocket("Food", food, ["groceries"], { id: ids.Food }), pocket("Home again", home, ["household"])],
  } });
  plan = await assertSpend(owner, { month: may }, { Food: 1000, "Home again": 2000 });
  assert.deepEqual(unassigned(plan), []);

  // Track automatically after the Pocket is gone again: the category rule decides.
  await save(owner, { month: may, revision: plan.server_revision, snapshot: {
    totalBudgetCents: 10000, pockets: [pocket("Food", food, ["groceries"], { id: ids.Food })], deletedPocketIds: [field(plan, "id")["Home again"]],
  } });
  await assertSpend(owner, { month: may }, { Food: 1000 });
  assert.equal((await assign(owner, [{ expenseId: chosen.id, membershipPolicy: "automatic" }])).success, true);
  plan = await assertSpend(owner, { month: may }, { Food: 3000 });
  assert.deepEqual(unassigned(plan), []);
  assert.deepEqual(await policyRows(chosen.id), []);
  assert.deepEqual((await assignmentRows(chosen.id)).filter(({ state }) => state !== "automatic"), []);
});

test("regression: an expense a Pocket held explicitly in several Pockets before single selection keeps counting in each until the next explicit choice", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const month = "2026-05-01";
  const [food, home, gifts] = [randomUUID(), randomUUID(), randomUUID()];
  const pocket = (name, rolloverGroupId, categories, extra = {}) => ({ name, rolloverGroupId, budgetAmountCents: 10000, categories, ...extra });
  await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 30000, pockets: [
    pocket("Food", food, ["groceries"]), pocket("Home", home, ["household"]), pocket("Gifts", gifts, ["shopping"]),
  ] } });
  const legacy = await spend(owner, { amount: 10, category: "groceries", date: "2026-05-04" });
  const other = await spend(owner, { amount: 5, category: "groceries", date: "2026-05-05" });
  // The state single selection (20261217120100) found in production: no policy,
  // two explicit inclusions. Written as the earlier migration's function wrote it.
  await sql(`insert into public.pocket_transaction_assignments (expense_id, pocket_id, owner_user_id, state, last_mutation_id, updated_by)
    values (${literal(legacy.id)}, ${literal(home)}, ${literal(owner.id)}, 'include', 'legacy-multi', ${literal(owner.id)}),
           (${literal(legacy.id)}, ${literal(gifts)}, ${literal(owner.id)}, 'include', 'legacy-multi', ${literal(owner.id)})`);
  const legacyState = () => sqlJson(`select pocket_id, state, revision::int, last_mutation_id from public.pocket_transaction_assignments
    where expense_id = ${literal(legacy.id)} order by pocket_id`);
  const kept = await legacyState();
  assert.equal(kept.length, 2);

  let plan = await assertSpend(owner, { month }, { Food: 1500, Gifts: 1000, Home: 1000 });
  assert.deepEqual(plan.pocket_membership_policies, []);
  assert.deepEqual(unassigned(plan), []);
  for (const [pocketId, membership] of [[food, "category"], [home, "manual"], [gifts, "manual"]]) {
    assert.deepEqual((await pocketDetails(owner, { month, pocketId })).members.filter(({ expense_id }) => expense_id === legacy.id)
      .map((row) => row.membership), [membership]);
  }

  // Editing the plan and choosing a Pocket for another expense never touches it.
  await save(owner, { month, revision: plan.server_revision, snapshot: { totalBudgetCents: 31000, pockets: [
    pocket("Groceries", food, ["groceries"], { id: field(plan, "id").Food, budgetAmountCents: 11000 }),
    pocket("Home", home, ["household"], { id: field(plan, "id").Home }), pocket("Gifts", gifts, ["shopping"], { id: field(plan, "id").Gifts }),
  ] } });
  await assertSpend(owner, { month }, { Gifts: 1000, Groceries: 1500, Home: 1000 });
  assert.equal((await assign(owner, [{ expenseId: other.id, pocketId: home, state: "include" }])).success, true);
  await assertSpend(owner, { month }, { Gifts: 1000, Groceries: 1000, Home: 1500 });
  assert.deepEqual(await legacyState(), kept, "the legacy decisions are byte-for-byte unchanged");
  await edit(owner, legacy.id, { amount_cents: 1200 });
  await assertSpend(owner, { month }, { Gifts: 1200, Groceries: 1200, Home: 1700 });
  assert.deepEqual(await legacyState(), kept);
  assert.deepEqual(await policyRows(legacy.id), []);

  // The user's next explicit choice for this expense makes it one Pocket.
  const next = await assign(owner, [{ expenseId: legacy.id, pocketId: home, state: "include" }]);
  assert.deepEqual(next.policies, [{ expenseId: legacy.id, membershipPolicy: "explicit" }]);
  plan = await assertSpend(owner, { month }, { Gifts: 0, Groceries: 0, Home: 1700 });
  assert.deepEqual(await includedIn(legacy.id), [home]);
  assert.deepEqual(plan.pocket_membership_policies.map(({ expense_id }) => expense_id).sort(), [legacy.id, other.id].sort());
  assert.deepEqual((await legacyState()).map(({ pocket_id, state }) => [pocket_id, state]).sort(),
    [[home, "include"], [gifts, "automatic"]].sort());
});

test("regression: bank-origin rows count by their posted classification, wait while pending, and follow replacement, Pocket choices and removal", { timeout: 300_000 }, async () => {
  // Rows are seeded as the bank sync writes them (the provider boundary); no
  // provider call is made. Every Pocket and transaction action is a user's.
  const owner = await actor();
  const month = "2026-02-01";
  const [food, home, fees] = [randomUUID(), randomUUID(), randomUUID()];
  const pocket = (name, rolloverGroupId, categories) => ({ name, rolloverGroupId, budgetAmountCents: 100000, categories });
  await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 300000, pockets: [
    pocket("Food", food, ["groceries"]), pocket("Home", home, ["household"]), pocket("Fees", fees, ["bank fees"]),
  ] } });
  const connectionId = randomUUID();
  const bankAccountId = randomUUID();
  await sql(`
    insert into public.bank_connections (id, user_id, plaid_item_id, status, item_status, item_health_state)
    values (${literal(connectionId)}, ${literal(owner.id)}, ${literal(`item-${connectionId}`)}, 'active', 'active', 'healthy');
    insert into public.bank_accounts (id, user_id, bank_connection_id, plaid_account_id, name, currency, type)
    values (${literal(bankAccountId)}, ${literal(owner.id)}, ${literal(connectionId)}, ${literal(`acct-${bankAccountId}`)},
      'Synthetic checking', 'EUR', 'depository');
  `);
  const bank = { posted: randomUUID(), pending: randomUUID(), refund: randomUUID(), transfer: randomUUID(), fee: randomUUID() };
  // The database classifies a provider row from its payload (signed amount in
  // units, pending flag, transaction code), exactly as for a synced row.
  const bankRow = (id, key, date, category, cents, { code = "purchase", pending = false, refund = false } = {}) => {
    const payload = { amount: (refund ? -cents : cents) / 100, pending, transaction_code: code };
    return `(${literal(id)}, ${literal(owner.id)}, 'expense', ${literal(date)}, ${cents}, 'EUR', ${literal(category)}, 'plaid',
      ${literal(`txn-${key}`)}, ${literal(bankAccountId)}, ${literal(JSON.stringify(payload))}::jsonb)`;
  };
  const insertBank = (...rows) => sql(`insert into public.expenses (id, user_id, type, date, amount_cents, currency, category, provider,
    provider_transaction_id, bank_account_id, raw_provider_payload) values ${rows.join(", ")}`);
  await insertBank(
    bankRow(bank.posted, "posted", "2026-02-03", "groceries", 4500),
    bankRow(bank.pending, "pending", "2026-02-04", "groceries", 3000, { pending: true }),
    bankRow(bank.refund, "refund", "2026-02-05", "groceries", 500, { refund: true }),
    bankRow(bank.transfer, "transfer", "2026-02-06", "groceries", 7000, { code: "transfer" }),
    bankRow(bank.fee, "fee", "2026-02-07", "bank fees", 250, { code: "bank charge" }),
  );
  assert.deepEqual(await sqlJson(`select id, analytics_class, analytics_is_final, analytics_spending_multiplier::int as multiplier
    from public.expenses where bank_account_id = ${literal(bankAccountId)} order by provider_transaction_id`).then((rows) =>
    rows.map(({ id, ...rest }) => [Object.keys(bank).find((key) => bank[key] === id), rest])), [
    ["fee", { analytics_class: "bank_fee", analytics_is_final: true, multiplier: 0 }],
    ["pending", { analytics_class: "consumer_spend", analytics_is_final: false, multiplier: 0 }],
    ["posted", { analytics_class: "consumer_spend", analytics_is_final: true, multiplier: 1 }],
    ["refund", { analytics_class: "refund_or_reversal", analytics_is_final: true, multiplier: -1 }],
    ["transfer", { analytics_class: "transfer_out", analytics_is_final: true, multiplier: 0 }],
  ], "the provider classification the Pockets rely on");
  // 4500 posted - 500 refund. The pending purchase, the transfer and the
  // bank's own fee (class bank_fee, multiplier 0) are not Pocket spending.
  let plan = await assertSpend(owner, { month }, { Fees: 0, Food: 4000, Home: 0 });
  assert.deepEqual(unassigned(plan), [], "a pending purchase, a transfer or a bank fee is not unassigned spending");

  // Only final rows with a spending effect take part in Pocket decisions.
  for (const id of [bank.pending, bank.transfer]) {
    assert.equal((await assign(owner, [{ expenseId: id, pocketId: home, state: "include" }])).code, "INELIGIBLE");
  }
  assert.deepEqual(await assignmentRows(bank.pending), []);

  // The bank replaces the pending purchase by its posted version.
  const replacement = randomUUID();
  await sql(`update public.expenses set deleted_at = now(), deleted_reason = 'provider_removed', provider_deleted_at = now()
    where id = ${literal(bank.pending)}`);
  await insertBank(bankRow(replacement, "replacement", "2026-02-04", "groceries", 3100));
  await assertSpend(owner, { month }, { Fees: 0, Food: 7100, Home: 0 });

  // The user adds the posted purchase and the refund to Home.
  assert.equal((await assign(owner, [
    { expenseId: bank.posted, pocketId: home, state: "include" }, { expenseId: bank.refund, pocketId: home, state: "include" },
  ])).success, true);
  await assertSpend(owner, { month }, { Fees: 0, Food: 3100, Home: 4000 });

  // The user recategorises, then deletes, the replacement purchase.
  await edit(owner, replacement, { category: "household" });
  await assertSpend(owner, { month }, { Fees: 0, Food: 0, Home: 7100 });
  assert.equal((await ok(owner, "delete-expense", { expenseId: replacement })).deletedCount, 1);
  await assertSpend(owner, { month }, { Fees: 0, Food: 0, Home: 4000 });

  // The bank removes the refund; Track automatically returns the purchase to Food.
  await sql(`update public.expenses set deleted_at = now(), deleted_reason = 'provider_removed', provider_deleted_at = now()
    where id = ${literal(bank.refund)}`);
  await assertSpend(owner, { month }, { Fees: 0, Food: 0, Home: 4500 });
  assert.equal((await assign(owner, [{ expenseId: bank.posted, membershipPolicy: "automatic" }])).success, true);
  plan = await assertSpend(owner, { month }, { Fees: 0, Food: 4500, Home: 0 });
  assert.deepEqual(unassigned(plan), []);
});

test("regression: renaming or deleting a custom category moves automatic Pocket membership in every month and invalidates stale Pocket plans", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await ok(owner, "manage-user-categories", { action: "upsert", name: "Synthetic Gym", transactionType: "expense", iconKey: "tag" });
  const [march, april] = ["2026-03-01", "2026-04-01"];
  const [fitness, wellbeing] = [randomUUID(), randomUUID()];
  const pockets = (extra = {}) => [
    { name: "Fitness", rolloverGroupId: fitness, budgetAmountCents: 10000, categories: ["synthetic gym"], ...extra.Fitness },
    { name: "Wellbeing", rolloverGroupId: wellbeing, budgetAmountCents: 10000, categories: ["synthetic gym", "health"], ...extra.Wellbeing },
  ];
  for (const month of [march, april]) await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 20000, pockets: pockets() } });
  await spend(owner, { amount: 20, category: "synthetic gym", date: "2026-03-05" });
  await spend(owner, { amount: 5, category: "health", date: "2026-03-06" });
  await spend(owner, { amount: 30, category: "synthetic gym", date: "2026-04-10" });
  const links = async (month) => Object.fromEntries((await sqlJson(`select e.name, array_agg(l.category order by l.category) as categories
    from public.budget_envelopes e join public.budgets b on b.id = e.budget_id join public.envelope_category_links l on l.envelope_id = e.id
    where b.user_id = ${literal(owner.id)} and b.period_month = ${literal(month)} group by e.name`)).map(({ name, categories }) => [name, categories]));
  const expected = { March: { Fitness: 2000, Wellbeing: 2500 }, April: { Fitness: 3000, Wellbeing: 3000 } };
  const march0 = await assertSpend(owner, { month: march }, expected.March);
  const april0 = await assertSpend(owner, { month: april }, expected.April);

  await ok(owner, "manage-user-categories", {
    action: "rename", oldName: "Synthetic Gym", oldTransactionType: "expense", newName: "Synthetic Fitness", newTransactionType: "expense",
  });
  const march1 = await assertSpend(owner, { month: march }, expected.March);
  const april1 = await assertSpend(owner, { month: april }, expected.April);
  assert.deepEqual(await links(march), { Fitness: ["synthetic fitness"], Wellbeing: ["health", "synthetic fitness"] });
  assert.deepEqual(await links(april), { Fitness: ["synthetic fitness"], Wellbeing: ["health", "synthetic fitness"] });
  assert(march1.server_revision > march0.server_revision && april1.server_revision > april0.server_revision,
    "the relabel is a Pocket change another device must refresh");
  // A device still holding the old categories cannot write them back.
  const staleRename = await rpc(owner, "save_pockets_month_v1", saveArgs(owner, {
    month: march, revision: march0.server_revision,
    snapshot: { totalBudgetCents: 20000, pockets: pockets({ Fitness: { id: field(march0, "id").Fitness }, Wellbeing: { id: field(march0, "id").Wellbeing } }) },
  }));
  assert.equal(staleRename.code, "REVISION_CONFLICT");
  assert.deepEqual(await links(march), { Fitness: ["synthetic fitness"], Wellbeing: ["health", "synthetic fitness"] });

  // Deleting it re-points the Pockets to the fallback; a Pocket that already
  // tracks the fallback keeps one link and counts each expense once.
  await ok(owner, "manage-user-categories", { action: "delete", name: "synthetic fitness", transactionType: "expense", fallbackCategory: "health" });
  await assertSpend(owner, { month: march }, { Fitness: 2500, Wellbeing: 2500 });
  await assertSpend(owner, { month: april }, { Fitness: 3000, Wellbeing: 3000 });
  assert.deepEqual(await links(march), { Fitness: ["health"], Wellbeing: ["health"] });
  assert.deepEqual(await links(april), { Fitness: ["health"], Wellbeing: ["health"] });
  assert.deepEqual(unassigned(await mobileMonth(owner, { month: march })), []);
});

test("regression: Space Pockets follow shared, split and settled expenses through roles, category edits, deletes and a move to Personal", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const third = await actor();
  const householdId = await sharedSpace(owner, [member, third]);
  const month = "2026-06-01";
  const space = { month, householdId };
  const personal = { month };
  const [spaceFood, mine] = [randomUUID(), randomUUID()];
  await save(owner, { month, householdId, revision: 0, snapshot: { totalBudgetCents: 20000, pockets: [
    { name: "Food", rolloverGroupId: spaceFood, budgetAmountCents: 20000, categories: ["groceries"] },
  ] } });
  await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 10000, pockets: [
    { name: "Mine", rolloverGroupId: mine, budgetAmountCents: 10000, categories: ["groceries"] },
  ] } });
  const shared = (who, amount, date, extra = {}) => spend(who, { amount, category: "groceries", date, householdId, ...extra });
  const everyoneSees = async (expected, personalExpected = { Mine: 0 }) => {
    for (const viewer of [owner, member, third]) await assertSpend(viewer, space, expected);
    await assertSpend(owner, personal, personalExpected);
  };
  const stored = async (id) => (await sqlJson(`select amount_cents::int as cents, category, household_id, deleted_at is null as active
    from public.expenses where id = ${literal(id)}`))[0];

  // A member's split expense counts once, in full, for every member; the Space's rows are not Personal.
  const paid = await shared(member, 25, "2026-06-10");
  await everyoneSees({ Food: 2500 });

  // A recorded payment changes who owes whom, never Pocket spending.
  const calculation = unwrap(await owner.client.rpc("households_get_settlement_calculation_v3", {
    p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR",
  }));
  const settlement = unwrap(await owner.client.rpc("households_settle_amount_and_notify_v2", {
    p_household_id: householdId, p_member_user_id: member.id, p_currency: "EUR", p_mode: "to_member",
    p_amount_cents: 200, p_expected_snapshot_token: calculation.snapshot_token, p_client_mutation_id: randomUUID(),
  }));
  assert.equal(settlement.status, "applied");
  await everyoneSees({ Food: 2500 });

  // The settled expense is locked: deletion and amount changes are refused, nothing moves.
  assert.equal((await refused(member, "delete-expense", { expenseId: paid.id }, 422)).code, "SETTLED_EXPENSE_LOCKED");
  assert.equal((await refused(owner, "update-expense", { expenseId: paid.id, updates: { amount_cents: 9900 } }, 400)).code, "VALIDATION_ERROR");
  assert.deepEqual(await stored(paid.id), { cents: 2500, category: "groceries", household_id: householdId, active: true });
  await everyoneSees({ Food: 2500 });
  // It still follows its category, which owes nothing to anyone.
  await edit(owner, paid.id, { category: "dining" });
  const recategorised = await mobileMonth(third, space);
  assert.deepEqual(spentByName(recategorised), { Food: 0 });
  assert.deepEqual(unassigned(recategorised), [["dining", 2500]]);
  await edit(owner, paid.id, { category: "groceries" });
  await everyoneSees({ Food: 2500 });

  // Roles: another ordinary member cannot change a member's expense; the Space owner can.
  const later = await shared(member, 10, "2026-06-11");
  await everyoneSees({ Food: 3500 });
  assert.equal((await refused(third, "update-expense", { expenseId: later.id, updates: { amount_cents: 1 } }, 403)).code, "SPACE_ROLE_REQUIRED");
  assert.equal((await refused(third, "delete-expense", { expenseId: later.id }, 403)).code, "SPACE_ROLE_REQUIRED");
  await everyoneSees({ Food: 3500 });
  await edit(owner, later.id, { amount_cents: 1500 });
  await everyoneSees({ Food: 4000 });
  assert.equal((await ok(owner, "delete-expense", { expenseId: later.id })).deletedCount, 1);
  await everyoneSees({ Food: 2500 });

  // An explicit Space Pocket, then a move to Personal: the choice is cleared and Personal tracks by category.
  const explicit = await shared(owner, 8, "2026-06-12", { pocketId: spaceFood });
  await everyoneSees({ Food: 3300 });
  assert.deepEqual(await policyRows(explicit.id), [{ mode: "explicit" }]);
  assert.deepEqual(await includedIn(explicit.id), [spaceFood]);
  await ok(owner, "update-expense", { expenseId: explicit.id, updates: { household_id: null, account_id: null } });
  assert.deepEqual(await stored(explicit.id), { cents: 800, category: "groceries", household_id: null, active: true });
  assert.deepEqual(await policyRows(explicit.id), [], "a move to another Space clears the explicit choice");
  assert.deepEqual(await assignmentRows(explicit.id), []);
  await everyoneSees({ Food: 2500 }, { Mine: 800 });
  assert.deepEqual(unwrap(await member.client.from("expenses").select("id").eq("id", explicit.id)), [], "the moved expense is private to its owner");
});

test("regression: with a start day other than 1 the current cycle continues the previous cycle's Pockets, counts its own dates and carries only the previous cycle's balance", { timeout: 300_000 }, async (t) => {
  const owner = await actor();
  // Cycle arithmetic worked out here, not asked of the database. The start day
  // is three days before today (UTC, at least 2, at most 28) so today's cycle
  // starts this month and persistence already covers it.
  const now = new Date();
  const cycleDayNumber = Math.min(Math.max(now.getUTCDate() - 3, 2), 28);
  await startDay(owner, cycleDayNumber);
  const monthStart = (offset) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const anchorOffset = now.getUTCDate() >= cycleDayNumber ? 0 : -1;
  const anchor = monthStart(anchorOffset);
  const previousAnchor = monthStart(anchorOffset - 1);
  const iso = (date) => date.toISOString().slice(0, 10);
  const cycleDay = (month, day) => iso(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), day)));
  const reported = await rpc(owner, "pocket_current_anchor_month_v1", { p_user_id: owner.id });
  assert.equal(reported, iso(anchor), "the start day begins the cycle that holds today");
  const persistentFrom = await rpc(owner, "pocket_feature_from_month_v1", {
    p_feature: "persistent_pockets", p_scope_kind: "personal", p_scope_id: owner.id,
  });
  if (persistentFrom > reported) {
    t.skip(`persistence starts ${persistentFrom}, after the current cycle ${reported}`);
    return;
  }

  const lineage = randomUUID();
  const source = await save(owner, { month: iso(previousAnchor), revision: 0, snapshot: { totalBudgetCents: 5000, pockets: [
    { name: "Groceries", budgetAmountCents: 5000, rolloverGroupId: lineage, rolloverEnabled: true, categories: ["groceries"] },
  ] } });
  const nextCycleStart = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), cycleDayNumber));
  const lastDayOfPrevious = iso(new Date(nextCycleStart.getTime() - 86_400_000));
  await spend(owner, { amount: 10, category: "groceries", date: lastDayOfPrevious });
  await spend(owner, { amount: 4, category: "groceries", date: iso(nextCycleStart) });
  await spend(owner, { amount: 2, category: "groceries", date: iso(now) });

  const previous = await assertSpend(owner, { month: iso(previousAnchor) }, { Groceries: 1000 });
  assert.equal(previous.period_month, cycleDay(previousAnchor, cycleDayNumber));
  const current = await assertSpend(owner, { month: iso(anchor) }, { Groceries: 600 });
  assert.equal(current.period_month, iso(nextCycleStart));
  assert.equal(current.budget.is_continuation, true);
  assert.equal(current.budget.continued_from_budget_id, source.budgetId);
  const continued = pocketNamed(current, "Groceries");
  assert.deepEqual([continued.pocket_id, continued.base_budget_amount_cents, continued.automatic_incoming_cents, continued.available_budget_cents,
    continued.remaining_cents], [lineage, 5000, 4000, 9000, 8400],
  "5000 allocated - 1000 spent in the previous cycle carries; the start day itself belongs to the new cycle");
});

test("regression: renaming or deleting a custom category with years of saved Pocket months relabels every month's Pocket links", { timeout: 600_000 }, async () => {
  const owner = await actor();
  await ok(owner, "manage-user-categories", { action: "upsert", name: "Synthetic Gym", transactionType: "expense", iconKey: "tag" });
  const lineages = Array.from({ length: 8 }, () => randomUUID());
  const months = Array.from({ length: 46 }, (_, index) => new Date(Date.UTC(2022, index, 1)).toISOString().slice(0, 10));
  for (const month of months) {
    await save(owner, { month, revision: 0, snapshot: { totalBudgetCents: 80000, pockets: lineages.map((rolloverGroupId, index) => ({
      name: `Pocket ${index}`, rolloverGroupId, budgetAmountCents: 10000,
      categories: index === 0 ? ["synthetic gym"] : [["groceries", "dining", "transportation", "shopping", "household", "health", "travel"][index - 1]],
    })) } });
  }
  await spend(owner, { amount: 12.34, category: "synthetic gym", date: "2025-06-10" });
  const linkCount = async (category) => (await sqlJson(`select count(*)::int as count from public.envelope_category_links l
    join public.budget_envelopes e on e.id = l.envelope_id where e.user_id = ${literal(owner.id)} and l.category = ${literal(category)}`))[0].count;
  assert.equal(await linkCount("synthetic gym"), 46);
  assert.equal(spentByName(await mobileMonth(owner, { month: "2025-06-01" }))["Pocket 0"], 1234);

  await ok(owner, "manage-user-categories", {
    action: "rename", oldName: "Synthetic Gym", oldTransactionType: "expense", newName: "Synthetic Fitness", newTransactionType: "expense",
  });
  assert.equal(await linkCount("synthetic gym"), 0, "no month keeps the old name");
  assert.equal(await linkCount("synthetic fitness"), 46);
  assert.equal(spentByName(await mobileMonth(owner, { month: "2025-06-01" }))["Pocket 0"], 1234);
});
