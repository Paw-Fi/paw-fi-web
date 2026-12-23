// Someone who left or was removed from a Space no longer receives the rows
// they recorded there (B-45). The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261226031000_former_members_do_not_sync_space_rows.sql";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

async function entry(db, user, household, { amount = 3000, rule = null, contact = null } = {}) {
  const id = newId();
  await db.query(`insert into public.expenses(id, user_id, contact_id, household_id, date, amount_cents, currency, category,
      raw_text, is_recurring, recurrence_rule)
    values ($1, $2, $3, $4, '2026-12-10', $5, 'EUR', 'groceries', 'Market', $6, $7)`,
  [id, user, contact, household, amount, rule !== null, rule]);
  return id;
}

/** `payer` paid; each member owes the given cents. */
async function split(db, household, expense, payer, shares) {
  const group = newId();
  await db.query(`insert into public.expense_split_groups(id, household_id, expense_id, payer_user_id, split_type, currency, total_amount_cents)
    values ($1, $2, $3, $4, 'amount', 'EUR', $5)`,
  [group, household, expense, payer, Object.values(shares).reduce((sum, cents) => sum + cents, 0)]);
  for (const [user, cents] of Object.entries(shares)) {
    await db.query(`insert into public.expense_split_lines(split_group_id, user_id, amount_cents, is_settled, settled_at)
      values ($1, $2, $3, false, null)`, [group, user, cents]);
  }
  await db.query("update public.expenses set split_group_id = $1 where id = $2", [group, expense]);
}

const leave = (db, household, user) => asUser(db, user,
  "delete from public.household_members where household_id = $1 and user_id = $2", [household, user]);
const join = (db, household, user) =>
  db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [household, user]);

async function pull(db, user, cursor = 0) {
  const [{ reply }] = await asUser(db, user,
    "select public.mobile_sync_pull_v1($1, $2, null, null, 500, true) reply", [user, cursor]);
  return {
    reply,
    ids: reply.transactions.map((row) => row.id).sort(),
    removed: [...reply.removedTransactionIds].sort(),
    scopes: Object.fromEntries(reply.manifest.transactions.map((scope) => [scope.householdId ?? "personal", scope.count])),
  };
}

const index = async (db, user, household) => (await asUser(db, user,
  "select public.mobile_sync_index_v1($1, 'transactions', $2) reply", [user, household]))[0].reply.entries.map(([id]) => id).sort();
const byId = async (db, user, ids) => (await asUser(db, user,
  "select public.mobile_sync_rows_v1($1, 'transactions', $2) reply", [user, ids]))[0].reply.rows.map((row) => row.id).sort();

async function world(t, options) {
  const db = await fullSchema(t, options);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const personal = await entry(db, ben, null);
  const old = await entry(db, ben, space);
  await split(db, space, old, ben, { [ana]: 1500, [ben]: 1500 });
  // Saved through Ben's contact, before entries named their owner.
  const [{ id: contact }] = await rows(db,
    "insert into public.user_contacts(user_id, phone_e164) values ($1, '+390000000001') returning id", [ben]);
  const legacy = await entry(db, null, space, { contact });
  const series = await entry(db, ben, space, { rule: { frequency: "monthly", interval: 1, anchor_date: "2026-12-10" } });
  return { db, ana, ben, space, personal, old, legacy, series, inSpace: [old, legacy, series].sort() };
}

test("a former member's sync returns nothing of the Space, also not their own entries", async (t) => {
  const { db, ana, ben, space, personal, old, inSpace } = await world(t);
  const before = await pull(db, ben);
  assert.deepEqual(before.ids, [personal, ...inSpace].sort());
  await leave(db, space, ben);

  const first = await pull(db, ben);
  assert.deepEqual(first.ids, [personal]);
  assert.deepEqual(first.scopes, { personal: 1 });
  assert.deepEqual(await index(db, ben, space), []);
  assert.deepEqual(await byId(db, ben, [personal, old]), [personal]);

  // A later change of their entry by the owner reaches them as a removal only.
  const { reply: { horizon } } = first;
  await db.query("update public.expenses set raw_text = 'Changed later' where id = $1", [old]);
  const later = await pull(db, ben, horizon);
  assert.deepEqual(later.removed, [old]);
  assert.equal(JSON.stringify(later.reply).includes("Changed later"), false);
  assert.ok((await pull(db, ana, horizon)).ids.includes(old), "the Space's members still receive it");

  for (const version of [1, 2, 6]) {
    const [{ reply }] = await asUser(db, ben, `select public.get_mobile_delta_v${version}($1, null, null, 500) reply`, [ben]);
    assert.deepEqual(reply.transactions.map((row) => row.id), [personal], `delta v${version}`);
    assert.deepEqual([...reply.deletedTransactionIds].sort(), inSpace, `delta v${version}`);
  }
});

test("a device that received the rows again after leaving is told to drop them", async (t) => {
  const { db, ana, ben, space, personal, inSpace } = await world(t, { until: MIGRATION });
  await leave(db, space, ben);
  const device = await pull(db, ben);
  assert.deepEqual(device.ids, [personal, ...inSpace].sort(), "the cause: they came back");
  await applyMigration(db, MIGRATION);

  const next = await pull(db, ben, device.reply.horizon);
  assert.deepEqual(next.removed, inSpace);
  assert.deepEqual(next.ids.filter((id) => id !== personal), []);
  assert.deepEqual(next.scopes, { personal: 1 });
  assert.deepEqual((await pull(db, ana)).removed, [], "nobody else loses anything");

  // Joining again brings everything back, whatever was noted before.
  await join(db, space, ben);
  const back = await pull(db, ben);
  assert.deepEqual(back.ids, [personal, ...inSpace].sort());
  assert.deepEqual(back.removed, []);
  assert.deepEqual(await index(db, ben, space), inSpace);
  assert.notEqual(back.reply.access, next.reply.access, "which makes a device compare the Space at once");
});

test("a former member's recurring series in the Space can no longer be read", async (t) => {
  const { db, ana, ben, space, series } = await world(t);
  const list = async (user) => (await rows(db,
    "select public.list_recurring_series_summary_v2($1, $2) reply", [user, space]))[0].reply;
  const occurrences = (user) => rows(db, "select public.list_recurring_occurrences_v2($1, $2, null, 10) reply", [user, series]);
  const badge = async (user) => (await rows(db,
    "select public.has_actionable_recurring_occurrences_v1($1, $2) value", [user, space]))[0].value;
  assert.match(JSON.stringify(await list(ben)), new RegExp(series));
  await occurrences(ben);
  assert.equal(await badge(ben), true);

  await leave(db, space, ben);
  assert.doesNotMatch(JSON.stringify(await list(ben)), new RegExp(series));
  assert.equal(await badge(ben), false);
  await assert.rejects(occurrences(ben), /OCCURRENCE_UNAUTHORIZED/);
  assert.match(JSON.stringify(await list(ana)), new RegExp(series));
  await occurrences(ana);
});

test("a former member still sees what they are owed and can read nothing else", async (t) => {
  const { db, ana, ben, space, old } = await world(t);
  await leave(db, space, ben);
  const balances = await asUser(db, ben, "select * from public.households_get_former_space_balances_v1()");
  assert.deepEqual(balances.map(({ household_id, other_user_id, currency, net_cents }) => ({ household_id, other_user_id, currency, net_cents: Math.abs(Number(net_cents)) })),
    [{ household_id: space, other_user_id: ana, currency: "EUR", net_cents: 1500 }]);
  // The direct reads Desktop uses.
  for (const table of ["expenses", "expense_split_groups", "expense_split_lines", "recurring_occurrences", "account_transfers", "accounts"]) {
    const column = { expense_split_lines: "split_group_id", recurring_occurrences: "recurring_id" }[table] ?? "household_id";
    assert.deepEqual(await asUser(db, ben, `select ${column} from public.${table} where ${column} is not null`), [], table);
  }
  assert.deepEqual(await asUser(db, ben, "select id from public.expenses where id = $1", [old]), []);
});
