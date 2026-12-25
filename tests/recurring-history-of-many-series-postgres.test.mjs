// The history of several recurring series comes with one database call
// (list_recurring_occurrences_batch_v1). It has to be what a call per series
// gives: the same rows, order and limit, and the same refusal for a series the
// person may not see. The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

async function series(db, user, { household = null, start = 100, rule = {}, ...row } = {}) {
  const id = newId();
  const date = daysAgo(start);
  const values = {
    id, user_id: user, household_id: household, date, amount_cents: 3000, currency: "EUR", category: "rent",
    raw_text: "Rent", is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: date, ...rule },
    ...row,
  };
  const names = Object.keys(values);
  await db.query(`insert into public.expenses(${names}) values (${names.map((_, n) => `$${n + 1}`)})`, Object.values(values));
  return id;
}
async function one(db, actor, id, limit) {
  try {
    const [{ data }] = await rows(db, "select public.list_recurring_occurrences_v2($1, $2, null, $3) data", [actor, id, limit]);
    return { data };
  } catch (error) {
    return { error: { code: error.code, message: error.message, details: error.detail ?? null, hint: error.hint ?? null } };
  }
}
const many = async (db, actor, ids, limit) =>
  (await rows(db, "select public.list_recurring_occurrences_batch_v1($1, $2, $3) data", [actor, ids, limit]))[0].data;

test("many series together are what one call per series gives", async (t) => {
  const db = await fullSchema(t);
  const [ana, ben, eve] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const paid = await series(db, ana);
  await db.query(
    "select public.confirm_recurring_occurrence_v1($1, $2, $3, $3, 3100, null, null, null, null, null, false)",
    [ana, paid, daysAgo(100)]);
  const deleted = await series(db, ana);
  await db.query("update public.expenses set deleted_at = now() where id = $1", [deleted]);
  const ids = [
    paid,
    await series(db, ana, { start: 400, rule: { frequency: "weekly" }, currency: "USD" }),
    await series(db, ana, { start: 30, rule: { frequency: "daily" } }),
    await series(db, ana, { rule: { end_date: daysAgo(40) } }),
    await series(db, ana, { start: -20 }),
    await series(db, ana, { rule: { is_reminder: true }, amount_cents: 0 }),
    await series(db, ana, { rule: { anchor_date: "not a date" } }),
    await series(db, ana, { household: space }),
    await series(db, ben, { household: space, privacy_scope: "full" }),
    await series(db, ben, { household: space, privacy_scope: "private" }),
    await series(db, eve),
    deleted,
    newId(),
  ];

  for (const actor of [ana, ben, eve]) {
    for (const limit of [1, 5, 100]) {
      const expected = [];
      for (const id of ids) expected.push(await one(db, actor, id, limit));
      assert.deepEqual(await many(db, actor, ids, limit), expected, `limit ${limit}`);
    }
  }
  const replies = await many(db, ana, ids, 5);
  assert.ok(replies.some((reply) => reply.data?.has_more), "a page that is not the last one");
  assert.deepEqual(new Set(replies.flatMap((reply) => reply.error?.message ?? [])),
    new Set(["OCCURRENCE_UNAUTHORIZED", "OCCURRENCE_NOT_FOUND"]));
  // Another order, and one series alone.
  assert.deepEqual(await many(db, ana, [...ids].reverse(), 5), [...replies].reverse());
  assert.deepEqual(await many(db, ana, [ids[1]], 5), [replies[1]]);
});

test("only the server's own functions may call it, for 1 to 50 series", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const id = await series(db, ana);
  await assert.rejects(many(db, ana, [], 5), /OCCURRENCE_INVALID_INPUT/);
  await assert.rejects(many(db, ana, Array.from({ length: 51 }, newId), 5), /OCCURRENCE_INVALID_INPUT/);
  const [{ allowed }] = await rows(db, `select array_agg(role order by role) allowed
    from unnest(array['anon', 'authenticated', 'service_role']) role
    where has_function_privilege(role, 'public.list_recurring_occurrences_batch_v1(uuid, uuid[], integer)', 'execute')`);
  assert.deepEqual(allowed, ["service_role"]);
  assert.equal((await many(db, ana, [id], 5)).length, 1);
});
