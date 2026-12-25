// Home and Insights find a person's entries by index. The whole shipped schema
// runs in-process; the old and the new functions read the same varied entries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { pocketWorld } from "./pocket-month-world.mjs";

const MIGRATION = "20261230113000_dashboard_reads_find_entries_by_index.sql";
const READS = [
  "get_dashboard_currency_summaries_v1", "get_dashboard_user_activity_v1",
  "get_dashboard_recent_transactions_v1", "get_dashboard_calendar_transactions_v1",
];

async function store(db, rows) {
  const columns = Object.keys(rows[0]);
  await db.exec("set session_replication_role = replica");
  await db.query(`insert into public.expenses(${columns.join(", ")})
    select ${columns.map((column) => `r.${column}`).join(", ")} from jsonb_populate_recordset(null::public.expenses, $1::jsonb) r`,
  [JSON.stringify(rows)]);
  await db.exec("set session_replication_role = origin; analyze");
}

const contactOf = async (db, user) =>
  (await db.query("select id from public.user_contacts where user_id = $1", [user])).rows[0]?.id;

/** The Pocket world, plus every other kind of owner an entry can have. */
async function people(db) {
  const world = await pocketWorld(db);
  const { ana, ben, cleo, home, trip, solo } = world;
  const [left, fresh, planner, deleter, texter, guest, bystander] = [];
  const others = { left, fresh, planner, deleter, texter, guest, bystander };
  for (const name of Object.keys(others)) others[name] = await createUser(db);
  // Nobody linked a phone or a chat for this one.
  others.noContact = await createUser(db);
  await db.query("delete from public.user_contacts where user_id = $1", [others.noContact]);
  for (const user of [ana, others.texter, others.fresh]) {
    if (!await contactOf(db, user)) await db.query("insert into public.user_contacts(user_id) values ($1)", [user]);
  }
  const [anas, texters] = [await contactOf(db, ana), await contactOf(db, others.texter)];
  const shared = await createSpace(db, ben, [others.guest], "Shared");
  const silent = await createSpace(db, ben, [others.bystander], "Silent");

  const row = (index, change) => ({ ...world.expenses[index % world.expenses.length], id: newId(), contact_id: null, ...change });
  const some = (count, change) => Array.from({ length: count }, (_, index) => row(index * 7, change(index)));
  const privacy = ["full", "balances_only", "private", null];
  await store(db, [
    // Entries only a contact owns, and one a contact shares with somebody else.
    ...some(40, () => ({ user_id: null, contact_id: anas, household_id: null })),
    ...some(12, () => ({ user_id: ben, contact_id: anas, household_id: null })),
    ...some(12, () => ({ user_id: ana, contact_id: anas, household_id: null })),
    ...some(12, (n) => ({ user_id: null, contact_id: anas, household_id: home, privacy_scope: privacy[n % 4] })),
    ...some(6, () => ({ user_id: null, contact_id: texters, household_id: null, is_recurring: false, deleted_at: null })),
    // Left the Space, the entries stayed.
    ...some(24, (n) => ({ user_id: others.left, household_id: home, privacy_scope: privacy[n % 4] })),
    // Many entries of the same moment: the id decides.
    ...some(15, () => ({ user_id: ana, household_id: null, date: "2027-01-02", created_at: "2027-01-02T10:00:00Z", deleted_at: null, is_recurring: false })),
    ...some(20, () => ({ user_id: others.noContact, household_id: null })),
    ...some(4, () => ({ user_id: others.planner, household_id: null, is_recurring: true, deleted_at: null })),
    ...some(4, () => ({ user_id: others.deleter, household_id: null, is_recurring: false, deleted_at: "2026-12-01T00:00:00Z" })),
    ...some(3, () => ({ user_id: ben, household_id: shared, privacy_scope: "full", is_recurring: false, deleted_at: null })),
    ...some(3, () => ({ user_id: ben, household_id: silent, privacy_scope: "private", is_recurring: false, deleted_at: null })),
  ]);
  const everyone = [ana, ben, cleo, ...Object.values(others)];
  return { ...world, ...others, everyone, places: [null, home, trip, solo, shared, silent] };
}

const answer = async (read) => {
  try {
    return (await read())[0].reply;
  } catch (error) {
    return { error: error.code, message: error.message };
  }
};

/** Everything the four functions answer, also to those who may not ask. */
async function everyAnswer(db, { everyone, places }) {
  const answers = {};
  for (const [number, user] of everyone.entries()) {
    const ask = async (name, args, params, as = user) => {
      answers[`${number} ${as === user ? "" : "asked by another "}${name} ${JSON.stringify(params.slice(1))}`] =
        await answer(() => asUser(db, as, `select public.${name}(${args}) reply`, params));
    };
    await ask("get_dashboard_user_activity_v1", "$1", [user]);
    await ask("get_dashboard_user_activity_v1", "$1", [user], everyone[(number + 1) % everyone.length]);
    for (const place of places) {
      await ask("get_dashboard_currency_summaries_v1", "$1, $2", [user, place]);
      for (const version of ["v1", "v2"]) {
        for (const [currency, limit] of [[null, 5], [null, 20], [null, null], ["EUR", 5], ["usd", 20], ["GBP", 3], ["XXX", 5]]) {
          await ask(`get_dashboard_recent_transactions_${version}`, "$1, $2, $3, $4", [user, place, currency, limit]);
        }
        for (const [currency, from, to] of [
          [null, null, null], [null, "2026-12-01", "2026-12-31"], ["eur", "2026-10-01", null], ["JPY", null, "2026-09-15"], [null, "2030-01-01", null],
        ]) {
          await ask(`get_dashboard_calendar_transactions_${version}`, "$1, $2, $3, $4, $5", [user, place, currency, from, to]);
        }
      }
    }
  }
  return answers;
}

const settings = async (db) => (await db.query(
  `select proname, prosecdef, provolatile, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner, pg_get_function_arguments(oid) as arguments
   from pg_proc where proname = any ($1) and pronamespace = 'public'::regnamespace order by proname`, [READS])).rows;

test("every answer stays the same", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const world = await people(db);
  const [before, rights] = [await everyAnswer(db, world), await settings(db)];

  await applyMigration(db, MIGRATION);
  const after = await everyAnswer(db, world);
  for (const [key, reply] of Object.entries(after)) assert.deepEqual(reply, before[key], key);
  assert.deepEqual(await settings(db), rights, "same rights, owner, arguments and settings");
  assert.equal(rights.length, READS.length);

  const rows = Object.values(after).filter(Array.isArray).flat();
  const count = (is) => rows.filter(is).length;
  const kinds = {
    own: count((row) => row.user_id === world.ana), contact: count((row) => row.user_id === null && row.household_id === null),
    shared: count((row) => row.contact_id && row.user_id === world.ben), former: count((row) => row.user_id === world.left),
    sums: count((row) => row.transaction_count), refused: Object.values(after).filter((reply) => reply.error === "42501").length,
  };
  assert.ok(Object.values(kinds).every((found) => found > 20), `the answers are varied: ${JSON.stringify(kinds)}`);
  const active = (user) => after[`${world.everyone.indexOf(user)} get_dashboard_user_activity_v1 []`].has_logged_transactions;
  assert.deepEqual(
    Object.fromEntries(["ana", "noContact", "texter", "guest", "fresh", "planner", "deleter", "bystander"].map((name) => [name, active(world[name])])),
    { ana: true, noContact: true, texter: true, guest: true, fresh: false, planner: false, deleter: false, bystander: false });
});

test("a read looks up this person's entries, not everybody's", async (t) => {
  const db = await fullSchema(t);
  const world = await people(db);
  const crowd = [];
  for (let n = 0; n < 20; n += 1) crowd.push(await createUser(db));
  await store(db, Array.from({ length: 12000 }, (_, n) => ({ ...world.expenses[n % world.expenses.length], id: newId(), user_id: crowd[n % 20], household_id: null })));
  const read = async () => (await db.query(`select (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as rows
    from pg_stat_xact_user_tables where relid = 'public.expenses'::regclass`)).rows[0]?.rows ?? 0;
  const own = (await db.query("select count(*)::int as rows from public.expenses where user_id = $1", [world.ana])).rows[0].rows;
  const counted = async (user, sql, params) => {
    await db.exec("begin");
    const start = await read();
    await asUser(db, user, `select ${sql}`, params);
    const rows = await read() - start;
    await db.exec("rollback");
    return rows;
  };
  const rows = {
    sums: await counted(world.ana, "public.get_dashboard_currency_summaries_v1($1)", [world.ana]),
    calendar: await counted(world.ana, "public.get_dashboard_calendar_transactions_v2($1, null, null, '2026-12-01', '2026-12-31')", [world.ana]),
    recent: await counted(world.ana, "public.get_dashboard_recent_transactions_v2($1)", [world.ana]),
    "recent, no entry": await counted(world.fresh, "public.get_dashboard_recent_transactions_v2($1)", [world.fresh]),
    activity: await counted(world.ana, "public.get_dashboard_user_activity_v1($1)", [world.ana]),
    "activity, no entry": await counted(world.fresh, "public.get_dashboard_user_activity_v1($1)", [world.fresh]),
    "activity, only in a Space": await counted(world.guest, "public.get_dashboard_user_activity_v1($1)", [world.guest]),
  };
  t.diagnostic(`${own} own entries of 13,000; read: ${JSON.stringify(rows)}`);
  assert.ok(rows.sums <= own + 100, JSON.stringify(rows));
  assert.ok(rows.calendar <= own + 100, JSON.stringify(rows));
  for (const name of ["recent", "recent, no entry", "activity", "activity, no entry", "activity, only in a Space"]) {
    assert.ok(rows[name] <= 100, `${name}: ${JSON.stringify(rows)}`);
  }
});
