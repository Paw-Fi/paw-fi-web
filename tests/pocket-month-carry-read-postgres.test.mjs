// A month read walks the history of a carry-over Pocket once, not once for
// every figure it shows (release audit S-B11). The whole shipped schema runs
// in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228141000_pocket_month_walks_history_once.sql";
const MONTHS = ["2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"];

/** Every Pocket has 100.00 a month; `spent` is what was spent in September, October and November. */
const POCKETS = [
  { name: "Groceries", spent: [4000, 12000, 5000], carry: 9000 },
  { name: "Travel", spent: [15000, 0, 13000], settings: { rollover_negative: true }, carry: 2000 },
  { name: "Fun", spent: [0, 0, 1000], settings: { rollover_cap_cents: 2500 }, carry: 2500 },
  { name: "Gifts", spent: [0, 3000, 11000], settings: { opening_rollover_cents: 700 }, carry: 16700 },
  { name: "Rent", spent: [2000, 2000, 2000], settings: { rollover_enabled: false }, carry: 0 },
];

async function world(t, options) {
  const db = await fullSchema(t, options);
  const ana = await createUser(db);
  const lineage = Object.fromEntries(POCKETS.map(({ name }) => [name, newId()]));
  for (const [index, month] of MONTHS.entries()) {
    const budget = (await db.query(
      `insert into public.budgets(user_id, period_month, currency, total_budget_cents)
       values ($1, $2, 'EUR', 50000) returning id`, [ana, month])).rows[0].id;
    for (const { name, spent, settings = {} } of POCKETS) {
      const { rollover_enabled = true, rollover_negative = false, rollover_cap_cents = null, opening_rollover_cents = 0 } = settings;
      const pocket = (await db.query(
        `insert into public.budget_envelopes(budget_id, user_id, currency, name, budget_amount_cents, rollover_group_id,
           rollover_enabled, rollover_negative, rollover_cap_cents, opening_rollover_cents)
         values ($1, $2, 'EUR', $3, 10000, $4, $5, $6, $7, $8) returning id`,
        [budget, ana, name, lineage[name], rollover_enabled, rollover_negative, rollover_cap_cents, index === 0 ? opening_rollover_cents : 0],
      )).rows[0].id;
      await db.query("insert into public.envelope_category_links(envelope_id, category) values ($1, lower($2))", [pocket, name]);
      if (spent[index]) await db.query(
        `insert into public.expenses(user_id, amount_cents, currency, category, date, type)
         values ($1, $2, 'EUR', lower($3), $4::date + 9, 'expense')`, [ana, spent[index], name, month]);
    }
  }
  return { db, ana };
}

/** The month as Mobile (v4) and Desktop (v3) read it. */
const monthRead = async (db, user, month, version = "v4") => (await asUser(db, user,
  `select public.get_pockets_month_${version}($1, 'personal', $2, null, 'EUR') reply`, [user, month]))[0].reply;

/** How often one month read walked a Pocket's history. */
async function walks(db, user, month) {
  await db.exec("set track_functions = 'all'; begin");
  try {
    await monthRead(db, user, month);
    return Number((await db.query(
      "select sum(calls) as calls from pg_stat_xact_user_functions where funcname = 'get_pocket_rollover_cycles_v2'",
    )).rows[0].calls);
  } finally {
    await db.exec("rollback; reset track_functions");
  }
}

const functionSettings = async (db) => (await db.query(
  `select prosecdef, provolatile, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner,
     pg_get_function_arguments(oid) as arguments
   from pg_proc where proname = 'get_pockets_month_v3' and pronamespace = 'public'::regnamespace`)).rows;

test("a month read walks each carry-over Pocket's history once", async (t) => {
  const { db, ana } = await world(t);
  assert.equal(await walks(db, ana, "2026-12-01"), POCKETS.filter(({ carry }) => carry).length);
});

test("every figure of every month stays the same", async (t) => {
  const { db, ana } = await world(t, { until: MIGRATION });
  const everyMonth = async () => {
    const replies = {};
    for (const month of MONTHS)
      for (const version of ["v3", "v4"]) replies[`${month} ${version}`] = await monthRead(db, ana, month, version);
    return replies;
  };
  const [before, settings] = [await everyMonth(), await functionSettings(db)];
  const december = Object.fromEntries(before["2026-12-01 v4"].envelopes.map((row) => [row.name, row.automatic_incoming_cents]));
  assert.deepEqual(december, Object.fromEntries(POCKETS.map(({ name, carry }) => [name, carry])), "the example's own arithmetic");

  await applyMigration(db, MIGRATION);
  assert.deepEqual(await everyMonth(), before);
  assert.deepEqual(await functionSettings(db), settings, "same rights, owner, arguments and settings");
  assert.equal(settings.length, 1);
});
