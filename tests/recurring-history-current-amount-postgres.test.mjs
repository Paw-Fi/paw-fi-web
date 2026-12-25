// The recurring history shows what a payment costs now (release audit L-14,
// owner decision). A confirmed payment is an ordinary transaction. Editing it
// as a transaction (update-expense, the bots) changes that row only; the
// occurrence keeps the amount recorded when it was confirmed, and the history
// (list_recurring_occurrences_v2: Mobile, Desktop, the bots) showed that old
// amount. The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228070000_recurring_history_shows_current_amount.sql";
// Due some weeks ago, whenever this runs.
const DUE = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

async function series(db, user, household = null) {
  const id = newId();
  await db.query(`insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category,
      raw_text, is_recurring, recurrence_rule)
    values ($1, $2, $3, $4, 3000, 'EUR', 'rent', 'Rent', true, $5)`,
  [id, user, household, DUE, { frequency: "monthly", interval: 1, anchor_date: DUE }]);
  return id;
}
/** Confirms the first payment; answers the transaction it created. */
async function pay(db, user, recurring, cents = 3000) {
  await db.query("select public.confirm_recurring_occurrence_v1($1, $2, $3, $3, $4, null, null, null, null, null, false)",
    [user, recurring, DUE, cents]);
  const [{ id }] = await rows(db, `select actual_transaction_id id from public.recurring_occurrences
    where recurring_id = $1 and scheduled_occurrence_date = $2`, [recurring, DUE]);
  return id;
}
const history = async (db, user, recurring) =>
  (await rows(db, "select public.list_recurring_occurrences_v2($1, $2, null, 50) reply", [user, recurring]))[0].reply.items;
const paid = async (db, user, recurring) => {
  const item = (await history(db, user, recurring)).find((row) => row.scheduled_occurrence_date === DUE);
  return [item.status, Number(item.amount_cents), item.currency];
};
/** One payment as the "edit payment" sheets read it: the occurrence and its transaction. */
const detail = async (db, user, recurring) => {
  const [{ id }] = await rows(db, `select id from public.recurring_occurrences
    where recurring_id = $1 and scheduled_occurrence_date = $2`, [recurring, DUE]);
  const { occurrence, transaction } = (await rows(db,
    "select public.get_recurring_occurrence_detail_v1($1, $2) reply", [user, id]))[0].reply;
  return [Number(occurrence.amount_cents), occurrence.currency, Number(transaction.amount_cents), transaction.currency];
};
const functionSettings = (db) => rows(db,
  `select proname, prosecdef, provolatile, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner,
     pg_get_function_identity_arguments(oid) as arguments
   from pg_proc where oid in ('public.list_recurring_occurrences_v2(uuid, uuid, date, integer)'::regprocedure,
     'public.get_recurring_occurrence_detail_v1(uuid, uuid)'::regprocedure) order by proname`);

test("the history showed the amount of the day it was confirmed, and shows the payment's amount after the migration", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const ana = await createUser(db);
  const rent = await series(db, ana);
  const payment = await pay(db, ana, rent);
  assert.deepEqual(await paid(db, ana, rent), ["confirmed", 3000, "EUR"]);

  // The payment is edited as a transaction, as update-expense and the bots do.
  await db.query("update public.expenses set amount_cents = 4500 where id = $1", [payment]);
  assert.deepEqual(await paid(db, ana, rent), ["confirmed", 3000, "EUR"], "the cause: the old amount");
  assert.deepEqual(await detail(db, ana, rent), [3000, "EUR", 4500, "EUR"], "the cause: the sheet is filled with the old amount");
  const settings = await functionSettings(db);
  await applyMigration(db, MIGRATION);

  assert.deepEqual(await paid(db, ana, rent), ["confirmed", 4500, "EUR"]);
  assert.deepEqual(await detail(db, ana, rent), [4500, "EUR", 4500, "EUR"]);
  assert.deepEqual(await functionSettings(db), settings, "same rights, owner, arguments and settings");
});

test("with every migration: amount and currency follow the payment; everything else is as recorded", async (t) => {
  const db = await fullSchema(t);
  const [ana, ben, eve] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const rent = await series(db, ana, space);
  const payment = await pay(db, ana, rent);
  const before = await history(db, ana, rent);

  await db.query("update public.expenses set amount_cents = 5200, currency = 'USD' where id = $1", [payment]);
  assert.deepEqual(await paid(db, ana, rent), ["confirmed", 5200, "USD"]);
  assert.deepEqual(await paid(db, ben, rent), ["confirmed", 5200, "USD"], "a member of the Space reads the same");
  assert.deepEqual(await detail(db, ben, rent), [5200, "USD", 5200, "USD"]);
  await assert.rejects(history(db, eve, rent), /OCCURRENCE_UNAUTHORIZED/, "and nobody else reads it");
  await assert.rejects(detail(db, eve, rent), /OCCURRENCE_UNAUTHORIZED/);
  const strip = (items) => items.map(({ amount_cents: _a, currency: _c, ...rest }) => rest);
  assert.deepEqual(strip(await history(db, ana, rent)), strip(before), "no other field changed");
  // Slots that are not paid keep the series' terms.
  const open = (await history(db, ana, rent)).filter((row) => row.status === "pending");
  assert.ok(open.length > 0 && open.every((row) => Number(row.amount_cents) === 3000 && row.currency === "EUR"),
    JSON.stringify(open));

  // Deleting the payment reopens its slot, as before: the series' terms again.
  await db.query("update public.expenses set deleted_at = now() where id = $1", [payment]);
  assert.deepEqual(await paid(db, ana, rent), ["pending", 3000, "EUR"]);
});
