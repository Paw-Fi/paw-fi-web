// A month without a budget of its own never shows another user's budget
// (release audit C-1). The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createUser, fullSchema } from "./full-schema-postgres.mjs";

const MIGRATION = "20261223110000_pocket_month_reads_only_own_budget.sql";
const MONTH = "2026-11-01";

const budget = async (db, user, currency, cents) => (await db.query(
  `insert into public.budgets(user_id, period_month, currency, total_budget_cents)
   values ($1, $2, $3, $4) returning id`, [user, MONTH, currency, cents])).rows[0].id;

/** The month's budget as Mobile and Desktop read it; `anyCurrency` is their first-load fallback. */
const monthBudget = async (db, user, currency, { anyCurrency = false } = {}) => (await asUser(db, user,
  "select public.get_pockets_month_v4($1, 'personal', $2, null, $3, false, $4) reply",
  [user, MONTH, currency, anyCurrency]))[0].reply.budget;

const functionSettings = async (db) => (await db.query(
  `select prosecdef, provolatile, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner,
     pg_get_function_identity_arguments(oid) as arguments
   from pg_proc where oid = 'public.get_pockets_month_v1(uuid, text, date, uuid, text, boolean)'::regprocedure`)).rows[0];

/** Ana has no budget; Ben, a stranger to her, has a Personal one for the same month. */
async function world(t, options) {
  const db = await fullSchema(t, options);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const bens = await budget(db, ben, "USD", 345678);
  return { db, ana, ben, bens };
}

test("a user without a budget was shown a stranger's, and is not after the migration", async (t) => {
  const { db, ana, ben, bens } = await world(t, { until: MIGRATION });
  assert.equal((await monthBudget(db, ana, "USD")).id, bens, "the cause: same currency");
  assert.equal((await monthBudget(db, ana, "EUR", { anyCurrency: true })).id, bens, "the cause: any currency");
  const settings = await functionSettings(db);
  await applyMigration(db, MIGRATION);

  assert.equal(await monthBudget(db, ana, "USD"), null);
  assert.equal(await monthBudget(db, ana, "EUR", { anyCurrency: true }), null);
  assert.equal((await monthBudget(db, ben, "USD")).id, bens, "its owner still reads it");
  assert.deepEqual(await functionSettings(db), settings, "same rights, owner, arguments and settings");
});

test("with every migration: one's own budget is read, in the asked or in another currency", async (t) => {
  const { db, ana, ben, bens } = await world(t);
  assert.equal(await monthBudget(db, ana, "USD"), null);
  assert.equal(await monthBudget(db, ana, "EUR", { anyCurrency: true }), null);

  const euros = await budget(db, ana, "EUR", 11100);
  assert.equal((await monthBudget(db, ana, "USD", { anyCurrency: true })).id, euros);
  assert.equal(await monthBudget(db, ana, "USD"), null, "another currency only when the app asks for it");
  const dollars = await budget(db, ana, "USD", 22200);
  const own = await monthBudget(db, ana, "USD");
  assert.deepEqual([own.id, own.currency, Number(own.total_budget_cents)], [dollars, "USD", 22200]);
  assert.equal((await monthBudget(db, ben, "USD")).id, bens);
});
