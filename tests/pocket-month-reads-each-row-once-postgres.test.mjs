// A Pocket month reads the stored plan and the entries once, and looks up each
// Pocket by its key. The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, fullSchema } from "./full-schema-postgres.mjs";
import { MONTHS, otherSpaces, pocketWorld, readMonth } from "./pocket-month-world.mjs";

const MIGRATION = "20261230110000_pocket_month_reads_each_row_once.sql";
const READ = [...MONTHS, "2027-01-01"];

/** Every month of every scope and currency, with both versions and all switches. */
async function everyMonth(db, scopes) {
  const replies = {};
  for (const place of scopes) for (const month of READ) for (const currency of ["EUR", "USD", "JPY", "GBP"]) {
    const key = `${place.user} ${place.scope} ${place.household} ${month} ${currency}`;
    replies[key] = await readMonth(db, place, month, currency);
    if (currency === "GBP" || currency === "JPY") replies[`${key} fallback`] = await readMonth(db, place, month, currency, { fallback: true });
    if (currency === "EUR") replies[`${key} v3 with forecasts`] = await readMonth(db, place, month, currency, { version: "v3", forecasts: true });
  }
  return replies;
}

/** The amounts and categories came in the order of the query plan: compared as sets. */
const sorted = (reply) => ({ ...reply, ...Object.fromEntries(["allocations", "category_links"].map((key) =>
  [key, reply[key]?.toSorted((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)])) });

/** The refusals a client can get. */
const refused = async (db, { ana, cleo, home }) => ({
  "someone else's months": await readMonth(db, { user: ana, scope: "personal", household: null }, "2026-12-01", "EUR", { as: cleo }),
  "someone else's months, v3": await readMonth(db, { user: ana, scope: "personal", household: null }, "2026-12-01", "EUR", { as: cleo, version: "v3" }),
  "a Space without membership": await readMonth(db, { user: cleo, scope: "household", household: home }, "2026-12-01", "EUR"),
  "an unknown scope": await readMonth(db, { user: ana, scope: "company", household: null }, "2026-12-01", "EUR"),
  "a Space without its id": await readMonth(db, { user: ana, scope: "household", household: null }, "2026-12-01", "EUR", { version: "v3" }),
  "no month": await readMonth(db, { user: ana, scope: "personal", household: null }, null, "EUR"),
});

const functionSettings = async (db) => (await db.query(
  `select proname, prosecdef, provolatile, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner,
     pg_get_function_arguments(oid) as arguments
   from pg_proc where proname in ('get_pockets_month_v3', 'get_pockets_month_v2_financial_impl')
     and pronamespace = 'public'::regnamespace order by proname`)).rows;

test("every figure of every month stays the same", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const world = await pocketWorld(db);
  // Months that continue by themselves are written by the first read.
  await everyMonth(db, world.scopes);
  const [before, refusals, settings] = [await everyMonth(db, world.scopes), await refused(db, world), await functionSettings(db)];

  await applyMigration(db, MIGRATION);
  const after = await everyMonth(db, world.scopes);
  const logos = Object.fromEntries((await db.query("select id, logo_url from public.budget_envelopes")).rows.map((row) => [row.id, row.logo_url]));
  let [pockets, entries, carried, multi, pictures] = [0, 0, 0, 0, 0];
  for (const [key, reply] of Object.entries(after)) {
    assert.ok(!reply.error, `${key}: ${reply.message}`);
    for (const pocket of reply.envelopes) {
      assert.equal(pocket.logo_url, logos[pocket.id], "the picture comes with the Pocket");
      if (pocket.logo_url) pictures += 1;
      if (pocket.effective_carry_over_cents) carried += 1;
      if (pocket.currency_tracking === "all" && pocket.spent_cents) multi += 1;
      delete pocket.logo_url;
    }
    pockets += reply.envelopes.length;
    entries += reply.actual_expenses.length;
    assert.deepEqual(sorted(reply), sorted(before[key]), key);
    assert.deepEqual(reply.category_links.map((link) => link.envelope_id), reply.category_links.map((link) => link.envelope_id).toSorted());
  }
  assert.ok(pockets > 500 && entries > 1000 && carried > 50 && multi > 50 && pictures > 50,
    `the months are varied: ${JSON.stringify({ pockets, entries, carried, multi, pictures })}`);
  assert.deepEqual(await refused(db, world), refusals);
  assert.ok(Object.values(refusals).every(({ error }) => error === "42501" || error === "22023"), JSON.stringify(refusals));
  assert.deepEqual(await functionSettings(db), settings, "same rights, owner, arguments and settings");
  assert.equal(settings.length, 2);
});

test("a month read looks up its own Pockets, not those of every Space", async (t) => {
  const db = await fullSchema(t);
  const world = await pocketWorld(db);
  await otherSpaces(db, 300);
  const rowsRead = async () => Object.fromEntries((await db.query(
    "select relname, (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as rows from pg_stat_xact_user_tables")).rows
    .map((row) => [row.relname, row.rows]));
  const calls = async () => Object.fromEntries((await db.query(
    "select funcname, sum(calls)::int as calls from pg_stat_xact_user_functions group by 1")).rows.map((row) => [row.funcname, row.calls]));
  // Ben's month starts on day 25: his period is not the month his plan is stored under.
  for (const [place, plans] of [
    [{ user: world.ana, scope: "personal", household: null }, 2],
    [{ user: world.ben, scope: "household", household: world.home }, 3],
  ]) {
    await readMonth(db, place, "2026-12-01", "EUR");
    await db.exec("set track_functions = 'all'; begin");
    const [rows, called] = [await rowsRead(), await calls()];
    await readMonth(db, place, "2026-12-01", "EUR");
    const pockets = (await rowsRead()).budget_envelopes - rows.budget_envelopes;
    // 3,000 other Pockets; it was 6,500 rows for either scope.
    assert.ok(pockets < 200, `${place.scope}: read ${pockets} rows of Pockets`);
    const after = await calls();
    assert.equal(after.pocket_month_plan_v1 - (called.pocket_month_plan_v1 ?? 0), plans, "the plan of this month and of the one before");
    assert.equal(after.get_pockets_month_v1, called.get_pockets_month_v1, "the entries are read once");
    await db.exec("rollback; reset track_functions");
  }
});

test("the stored plan is only for its owner", async (t) => {
  const db = await fullSchema(t);
  const { ana, cleo, home } = await pocketWorld(db, { entries: 20 });
  const plan = (as, user, scope, household) => asUser(db, as,
    "select public.pocket_month_plan_v1($1, $2, '2026-12-01', $3, 'EUR', false)", [user, scope, household]);
  await plan(ana, ana, "personal", null);
  await assert.rejects(plan(cleo, ana, "personal", null), { code: "42501" });
  await assert.rejects(plan(cleo, cleo, "household", home), { code: "42501" });
  assert.equal((await db.query("select has_function_privilege('anon', 'public.pocket_month_plan_v1(uuid, text, date, uuid, text, boolean)', 'execute') as ok")).rows[0].ok, false);
});
