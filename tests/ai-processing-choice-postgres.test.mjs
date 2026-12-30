// Whether somebody lets Moneko send their data to AI (20261229110500): one
// choice for the account, which only they can make and which the server dates.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { asUser, createSpace, createUser, fullSchema } from "./full-schema-postgres.mjs";

let db;
before(async () => { db = await fullSchema(); });

const VERSION = "2026-12-30.v1";
const choose = (user, allowed, version = VERSION) =>
  asUser(db, user, "select * from public.set_ai_processing_choice_v1($1, $2)", [allowed, version]);
const seen = (user) =>
  asUser(db, user, "select user_id, is_allowed, disclosure_version from public.ai_processing_choices");

test("nobody has decided until they say so, and the last word counts", async () => {
  const user = await createUser(db);
  assert.deepEqual(await seen(user), [], "never asked");
  const [first] = await choose(user, true);
  assert.deepEqual([first.user_id, first.is_allowed, first.disclosure_version], [user, true, VERSION]);
  assert.ok(Math.abs(Date.now() - new Date(first.decided_at)) < 60_000, "dated by the server");
  const [second] = await choose(user, false, "2027-01-15.v1");
  assert.ok(new Date(second.decided_at) >= new Date(first.decided_at));
  assert.deepEqual(await seen(user), [{ user_id: user, is_allowed: false, disclosure_version: "2027-01-15.v1" }]);
});

test("a choice says what was decided and which text was shown", async () => {
  const user = await createUser(db);
  for (const [allowed, version] of [[null, VERSION], [true, null], [true, ""]]) {
    await assert.rejects(choose(user, allowed, version), /A choice is required/);
  }
  assert.deepEqual(await seen(user), []);
});

test("nobody reads or makes the choice of somebody else, not even in a shared Space", async () => {
  const [owner, member] = [await createUser(db), await createUser(db)];
  await createSpace(db, owner, [member]);
  await choose(owner, false);
  assert.deepEqual(await seen(member), []);
  await choose(member, true);
  assert.deepEqual((await seen(owner)).map((row) => row.is_allowed), [false]);

  // Only the function writes: it takes the user from the session.
  for (const sql of [
    `insert into public.ai_processing_choices(user_id, is_allowed, disclosure_version) values ('${member}', true, 'x')`,
    "update public.ai_processing_choices set is_allowed = true",
    "delete from public.ai_processing_choices",
  ]) await assert.rejects(asUser(db, owner, sql), /permission denied/);

  await db.exec("set role anon");
  try {
    await assert.rejects(db.query("select * from public.ai_processing_choices"), /permission denied/);
    await assert.rejects(db.query("select public.set_ai_processing_choice_v1(true, 'x')"), /permission denied/);
  } finally {
    await db.exec("reset role");
  }
  // Edge Functions read it for the user they work for.
  await db.exec("set role service_role");
  try {
    assert.equal((await db.query("select is_allowed from public.ai_processing_choices where user_id = $1", [owner])).rows[0].is_allowed, false);
    await assert.rejects(db.query("update public.ai_processing_choices set is_allowed = true"), /permission denied/);
  } finally {
    await db.exec("reset role");
  }
});

test("the choice goes with the account", async () => {
  const user = await createUser(db);
  await choose(user, true);
  await db.query("delete from auth.users where id = $1", [user]);
  assert.deepEqual((await db.query("select 1 from public.ai_processing_choices where user_id = $1", [user])).rows, []);
});
