// A recurring rule that can never work (every 1.5 months, an end before the
// start) is refused where it is stored, and one stored before the check no
// longer breaks the reads of everyone who can see it. The whole shipped schema
// runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261231111000_recurring_rule_is_checked.sql";
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

async function series(db, user, { household = null, date = day(-40), rule = {}, ...row } = {}) {
  const id = newId();
  const values = {
    id, user_id: user, household_id: household, date, amount_cents: 3000, currency: "EUR", category: "rent",
    raw_text: "Rent", is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: date, ...rule },
    ...row,
  };
  const names = Object.keys(values);
  await db.query(`insert into public.expenses(${names}) values (${names.map((_, n) => `$${n + 1}`)})`, Object.values(values));
  return id;
}
const stored = async (db, id) =>
  (await rows(db, "select raw_text, amount_cents::int as cents, recurrence_rule as rule from public.expenses where id = $1", [id]))[0];
const edit = (db, id, rule, title = "Rent") =>
  db.query("update public.expenses set recurrence_rule = $2, raw_text = $3 where id = $1", [id, rule, title]);
const refused = (write) => assert.rejects(write, { code: "P0001", message: "OCCURRENCE_INVALID_INPUT" });
const projected = async (db, user, scope, space = null) => [...new Set((await rows(db,
  "select recurring_id from public.get_projected_scoped_recurring_expenses_v1($1, $2, $3, null, $4, $5)",
  [user, scope, space, day(-60), day(60)])).map((row) => row.recurring_id))].sort();

test("a new series needs a whole interval from 1 to 1000 and an end on or after its start", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const start = day(10);
  for (const interval of [1.5, 0.5, 0, -1, 1001, "1.5", "often"]) {
    await refused(series(db, ana, { date: start, rule: { interval } }));
  }
  await refused(series(db, ana, { date: start, rule: { end_date: day(9) } }));
  await refused(series(db, ana, { date: start, rule: { anchor_date: null, end_date: day(9) } }));
  await refused(series(db, ana, { date: start, rule: { end_date: "soon" } }));
  for (const rule of [{ interval: 1000 }, { interval: "2" }, { interval: null }, { end_date: start }, { end_date: day(400) }]) {
    assert.ok(await series(db, ana, { date: start, rule }));
  }

  // An expense that becomes a series is a new one.
  const id = newId();
  await db.query("insert into public.expenses(id, user_id, date, amount_cents, currency, category) values ($1, $2, $3, 100, 'EUR', 'rent')",
    [id, ana, start]);
  const convert = (rule) => db.query("update public.expenses set is_recurring = true, recurrence_rule = $2 where id = $1",
    [id, { frequency: "monthly", anchor_date: start, ...rule }]);
  await refused(convert({ interval: 1.5 }));
  await refused(convert({ end_date: day(9) }));
  await convert({ interval: 2 });
});

test("an edit is refused for the part it changes, and a series that has not started can still be stopped", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const start = day(10);
  const id = await series(db, ana, { date: start, rule: { end_date: day(400) } });
  const { rule } = await stored(db, id);
  await refused(edit(db, id, { ...rule, interval: 2.5 }));
  await refused(edit(db, id, { ...rule, end_date: day(5) }));
  // The start moves past the end.
  await refused(edit(db, id, { ...rule, anchor_date: day(401) }));
  assert.deepEqual((await stored(db, id)).rule, rule, "nothing was saved");

  await db.query("select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', false)");
  await db.query("select public.stop_recurring_series_v1($1, $2)", [ana, id]);
  const stopped = await stored(db, id);
  assert.equal(stopped.rule.end_date, day(9), "Stop ends it on the day before its start");
  await edit(db, id, stopped.rule, "Old rent");
  assert.equal((await stored(db, id)).raw_text, "Old rent");
});

test("a series stored before the check breaks no read and can be edited and corrected", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const ana = await createUser(db);
  const ben = await createUser(db);
  const space = await createSpace(db, ana, [ben]);
  const own = await series(db, ana);
  const shared = await series(db, ben, { household: space, privacy_scope: "full" });
  const broken = await series(db, ana, { rule: { interval: 1.5 } });
  const brokenShared = await series(db, ben, { household: space, privacy_scope: "full", rule: { interval: 1.5 } });
  const backwards = await series(db, ana, { date: day(20), rule: { end_date: day(5) } });
  // What Production answered: no list for Ana either.
  await assert.rejects(projected(db, ana, "personal"), { code: "22P02" });
  await assert.rejects(projected(db, ana, "household", space), { code: "22P02" });
  const before = [await stored(db, broken), await stored(db, brokenShared), await stored(db, backwards)];

  await applyMigration(db, MIGRATION);
  assert.deepEqual([await stored(db, broken), await stored(db, brokenShared), await stored(db, backwards)], before,
    "the migration rewrites no stored rule");
  // Every other series is read. The broken one is not due, as everywhere else.
  assert.deepEqual(await projected(db, ana, "personal"), [own]);
  assert.deepEqual(await projected(db, ana, "household", space), [shared]);
  assert.equal((await rows(db,
    "select public.recurring_next_available_occurrence_v1(id, recurrence_rule, current_date) as next from public.expenses where id = $1",
    [broken]))[0].next, null);

  // A title or an amount can change with the old rule in place.
  await edit(db, broken, before[0].rule, "New title");
  await db.query("update public.expenses set amount_cents = 4000 where id = $1", [broken]);
  await edit(db, backwards, before[2].rule, "New title");
  assert.deepEqual([(await stored(db, broken)).raw_text, (await stored(db, broken)).cents], ["New title", 4000]);
  assert.equal((await stored(db, backwards)).raw_text, "New title");
  // Another wrong value is refused; a right one makes the series due again.
  await refused(edit(db, broken, { ...before[0].rule, interval: 2.5 }));
  await refused(edit(db, backwards, { ...before[2].rule, end_date: day(6) }));
  await edit(db, broken, { ...before[0].rule, interval: 1 });
  await edit(db, backwards, { ...before[2].rule, end_date: day(50) });
  assert.deepEqual(await projected(db, ana, "personal"), [own, broken, backwards].sort());
  // Or it is stopped as it is.
  await db.query("select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', false)");
  await db.query("select public.stop_recurring_series_v1($1, $2)", [ben, brokenShared]);
  assert.equal((await stored(db, brokenShared)).rule.interval, 1.5);
  assert.ok((await stored(db, brokenShared)).rule.stopped_at);
});

test("a stored interval too large for the calendar has its first date only and breaks no read", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const ana = await createUser(db);
  const dates = async () => (await rows(db,
    "select date::text, amount_cents::int as cents from public.get_projected_scoped_recurring_expenses_v1($1, 'personal', null, null, $2, $3) order by 2, 1",
    [ana, day(-60), day(60)])).map((row) => [row.cents, row.date]);
  // Above what new series may have, and always read.
  await series(db, ana, { amount_cents: 1, date: day(-10), rule: { frequency: "daily", interval: 1500 } });
  await series(db, ana, { amount_cents: 2, date: day(-20), rule: { frequency: "daily", interval: 30 } });
  const before = await dates();
  assert.deepEqual(before, [[1, day(-10)], [2, day(-20)], [2, day(10)], [2, day(40)]]);
  for (const [index, [frequency, interval]] of [
    ["daily", 3000000000], ["weekly", 400000000], ["monthly", 2000000000], ["yearly", 10000000],
  ].entries()) {
    await series(db, ana, { amount_cents: 10 + index, date: day(-5), rule: { frequency, interval } });
  }
  await assert.rejects(dates());

  await applyMigration(db, MIGRATION);
  assert.deepEqual(await dates(), [...before, ...[10, 11, 12, 13].map((cents) => [cents, day(-5)])]);
});
