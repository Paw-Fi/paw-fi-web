// A user gets a few wrong bot verification codes per time window (release
// audit H-4). The count is kept in the database. The whole shipped schema runs
// in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createUser, fullSchema } from "./full-schema-postgres.mjs";

/** Runs `sql` as an Edge Function does, with the service role. */
async function asService(db, sql, params = []) {
  await db.exec("set role service_role");
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role");
  }
}

/** One check of a code: takes a try, or says how long the user is refused. */
const check = async (db, user) =>
  (await asService(db, "select public.begin_bot_link_attempt_v1($1) reply", [user]))[0].reply;

/** The code was right: the function gives the try back. */
const giveBack = (db, attemptId) =>
  asService(db, "delete from public.bot_link_attempts where id = $1", [attemptId]);

const tries = async (db, user) =>
  Number((await db.query("select count(*) n from public.bot_link_attempts where user_id = $1", [user])).rows[0].n);

test("five wrong codes use up the tries, for that user only", async (t) => {
  const db = await fullSchema(t);
  const [ana, ben] = [await createUser(db), await createUser(db)];

  for (let wrong = 1; wrong <= 5; wrong++) {
    const reply = await check(db, ana);
    assert.ok(reply.attempt_id, `wrong code ${wrong} is checked`);
    assert.equal(reply.retry_after_seconds, 0);
  }
  const refused = await check(db, ana);
  assert.equal(refused.attempt_id, null);
  assert.ok(refused.retry_after_seconds > 890 && refused.retry_after_seconds <= 900,
    `refused for the rest of the 15 minutes, got ${refused.retry_after_seconds}`);
  assert.equal(await tries(db, ana), 5, "a refused check is not counted on top");

  assert.ok((await check(db, ben)).attempt_id, "another user is not refused");
});

test("a right code gives its try back", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);

  for (let right = 1; right <= 8; right++) {
    const reply = await check(db, ana);
    assert.ok(reply.attempt_id, `check ${right}`);
    await giveBack(db, reply.attempt_id);
  }
  assert.equal(await tries(db, ana), 0);
});

test("the user is refused until the oldest wrong code is 15 minutes old", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  for (let wrong = 1; wrong <= 5; wrong++) await check(db, ana);

  await db.query(
    `update public.bot_link_attempts set created_at = now() - interval '10 minutes'
     where id = (select id from public.bot_link_attempts where user_id = $1 order by created_at limit 1)`, [ana]);
  const refused = await check(db, ana);
  assert.equal(refused.attempt_id, null);
  assert.ok(refused.retry_after_seconds > 290 && refused.retry_after_seconds <= 300,
    `five minutes left, got ${refused.retry_after_seconds}`);

  await db.query("update public.bot_link_attempts set created_at = created_at - interval '6 minutes' where user_id = $1", [ana]);
  assert.ok((await check(db, ana)).attempt_id, "the oldest wrong code no longer counts");
  assert.equal(await tries(db, ana), 5, "four recent wrong codes and the new check");
});

test("only the server can count or read the tries", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  await check(db, ana);

  await assert.rejects(asUser(db, ana, "select public.begin_bot_link_attempt_v1($1)", [ana]), /permission denied/);
  await assert.rejects(asUser(db, ana, "select * from public.bot_link_attempts"), /permission denied/);
  await assert.rejects(asUser(db, ana, "delete from public.bot_link_attempts"), /permission denied/);
  await db.exec("set role anon");
  try {
    await assert.rejects(db.query("select public.begin_bot_link_attempt_v1($1)", [ana]), /permission denied/);
    await assert.rejects(db.query("select * from public.bot_link_attempts"), /permission denied/);
  } finally {
    await db.exec("reset role");
  }
  assert.equal(await tries(db, ana), 1);
});

test("an account with wrong codes can still be removed", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  await check(db, ana);
  await db.query("delete from auth.users where id = $1", [ana]);
  assert.equal(await tries(db, ana), 0);
});
