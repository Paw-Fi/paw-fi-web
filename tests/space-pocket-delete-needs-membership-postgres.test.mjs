// Someone who left a Space no longer deletes the Space Pockets they created
// there (release audit M-6). The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228060000_space_pocket_delete_needs_membership.sql";
const MONTH = "2026-12-01";
const REFUSED = { success: false, error: "Forbidden", code: "UNAUTHORIZED" };

const budget = async (db, user, space = null) => (await db.query(
  `insert into public.budgets(user_id, household_id, period_month, currency, total_budget_cents)
   values ($1, $2, $3, 'EUR', 90000) returning id`, [user, space, MONTH])).rows[0].id;

const pocket = async (db, user, space, budgetId, name, cents) => {
  const { id } = (await db.query(
    `insert into public.budget_envelopes(budget_id, user_id, household_id, name, currency, budget_amount_cents)
     values ($1, $2, $3, $4, 'EUR', $5) returning id`, [budgetId, user, space, name, cents])).rows[0];
  await db.query(`insert into public.envelope_allocations(envelope_id, period_month, amount_cents, carryover_policy)
    values ($1, $2, $3, 'carryover')`, [id, MONTH, cents]);
  return id;
};

/** The direct API call: no app makes it, PostgREST offers it to every signed-in user. */
const remove = async (db, user, pocketId, budgetId, siblings = []) => (await asUser(db, user,
  "select public.delete_pocket_envelope_with_allocations($1, $2, $3, $4::jsonb) reply",
  [pocketId, budgetId, MONTH, JSON.stringify(siblings)]))[0].reply;

const amounts = async (db, budgetId) => Object.fromEntries((await db.query(
  `select e.name, e.budget_amount_cents, a.amount_cents from public.budget_envelopes e
   left join public.envelope_allocations a on a.envelope_id = e.id and a.period_month = $2
   where e.budget_id = $1`, [budgetId, MONTH])).rows
  .map((row) => [row.name, [Number(row.budget_amount_cents), Number(row.amount_cents)]]));

const leave = (db, space, user) =>
  db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, user]);

const functionSettings = async (db) => (await db.query(
  `select prosecdef, provolatile, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner,
     pg_get_function_identity_arguments(oid) as arguments, pg_get_function_result(oid) as result
   from pg_proc where oid = 'public.delete_pocket_envelope_with_allocations(uuid, uuid, date, jsonb)'::regprocedure`)).rows[0];

/** Ana's Space; Ben joined it and created its plan with three Pockets. */
async function world(t, options) {
  const db = await fullSchema(t, options);
  const [ana, ben, eve] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const plan = await budget(db, ben, space);
  const pockets = {};
  for (const [name, cents] of [["Groceries", 40000], ["Fun", 30000], ["Travel", 20000]]) {
    pockets[name] = await pocket(db, ben, space, plan, name, cents);
  }
  return { db, ana, ben, eve, space, plan, pockets };
}

test("a creator who left the Space deleted its Pockets, and is refused after the migration", async (t) => {
  const { db, ana, ben, space, plan, pockets } = await world(t, { until: MIGRATION });
  await leave(db, space, ben);

  const before = await remove(db, ben, pockets.Travel, plan, [{ id: pockets.Fun, amountCents: 1 }]);
  assert.equal(before.success, true, "the cause: the creator passes without a membership");
  assert.equal(before.data.deleted, true);
  assert.deepEqual(await amounts(db, plan), { Groceries: [40000, 40000], Fun: [1, 1] },
    "the cause: Travel is gone and Fun was rewritten by someone outside the Space");
  assert.equal((await remove(db, ben, newId(), plan)).success, true, "the cause: the plan answers to someone outside");
  const settings = await functionSettings(db);
  await applyMigration(db, MIGRATION);

  assert.deepEqual(await remove(db, ben, pockets.Groceries, plan, [{ id: pockets.Fun, amountCents: 2 }]), REFUSED);
  assert.deepEqual(await amounts(db, plan), { Groceries: [40000, 40000], Fun: [1, 1] }, "nothing was changed");
  assert.deepEqual(await remove(db, ben, newId(), plan), REFUSED, "an unknown Pocket of the Space's plan");
  assert.deepEqual(await functionSettings(db), settings, "same rights, owner, arguments and settings");

  const reply = await remove(db, ana, pockets.Groceries, plan, [{ id: pockets.Fun, amountCents: 70000 }]);
  assert.equal(reply.success, true, "a member still deletes a Pocket someone else created");
  assert.deepEqual([reply.data.deleted, reply.data.updatedSiblingCount], [true, 1]);
  assert.deepEqual(await amounts(db, plan), { Fun: [70000, 70000] });
});

test("with every migration: members and Personal owners delete, everyone else is refused", async (t) => {
  const { db, ana, ben, eve, space, plan, pockets } = await world(t);

  assert.deepEqual(await remove(db, eve, pockets.Travel, plan), REFUSED, "a stranger");
  assert.equal((await remove(db, ben, pockets.Travel, plan)).data.deleted, true, "the creator, while a member");
  assert.equal((await remove(db, ana, newId(), plan)).data.deleted, false, "a member: an unknown Pocket is no error");

  await leave(db, space, ben);
  assert.deepEqual(await remove(db, ben, pockets.Fun, plan), REFUSED);
  await db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [space, ben]);
  assert.equal((await remove(db, ben, pockets.Fun, plan)).data.deleted, true, "after joining again");

  const own = await budget(db, ben);
  const rent = await pocket(db, ben, null, own, "Rent", 50000);
  assert.deepEqual(await remove(db, ana, rent, own), REFUSED, "someone else's Personal Pocket");
  assert.deepEqual(await remove(db, ana, newId(), own), REFUSED, "someone else's Personal plan");
  assert.equal((await remove(db, ben, newId(), own)).data.deleted, false);
  assert.equal((await remove(db, ben, rent, own)).data.deleted, true, "one's own Personal Pocket");
  assert.deepEqual(await amounts(db, plan), { Groceries: [40000, 40000] });
});
