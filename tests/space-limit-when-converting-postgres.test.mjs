// Free includes one private and one shared Space. The database checked that only
// when a Space was created: a private Space turned into a shared one was never
// counted, so Free could own any number of shared Spaces.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema, grantPlus, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261231110000_space_limit_also_when_converting.sql";
const SHARED_LIMIT = "Moneko Plus is required to create more than one shared space.";

async function createPrivateSpace(db, owner) {
  const id = newId();
  await db.query("insert into public.households(id, name, owner_id, currency, is_portfolio) values ($1, 'Mine', $2, 'EUR', true)", [id, owner]);
  return id;
}

/** What Desktop and Mobile send when the owner saves the Space's settings. */
async function save(db, owner, space, isPortfolio, name = "家") {
  try {
    const rows = await asUser(db, owner,
      "update public.households set name = $2, is_portfolio = $3 where id = $1 returning is_portfolio", [space, name, isPortfolio]);
    return rows.map((row) => row.is_portfolio);
  } catch (error) {
    return error.message;
  }
}

test("a Free owner of a shared Space cannot turn a private one into a second", async (t) => {
  const db = await fullSchema(t);
  const owner = await createUser(db);
  const shared = await createSpace(db, owner);
  const own = await createPrivateSpace(db, owner);

  assert.equal(await save(db, owner, own, false), SHARED_LIMIT);
  const { rows } = await db.query("select name, is_portfolio from public.households where id = $1", [own]);
  assert.deepEqual(rows, [{ name: "Mine", is_portfolio: true }], "nothing of the refused save stays");

  // Saves that do not change the kind are not checked.
  assert.deepEqual(await save(db, owner, own, true), [true]);
  assert.deepEqual(await save(db, owner, shared, false), [false]);
});

test("a Free owner's only Space may become shared, and Plus converts any number", async (t) => {
  const db = await fullSchema(t);
  const free = await createUser(db);
  assert.deepEqual(await save(db, free, await createPrivateSpace(db, free), false), [false]);

  const plus = await createUser(db);
  await grantPlus(db, plus);
  await createSpace(db, plus);
  assert.deepEqual(await save(db, plus, await createPrivateSpace(db, plus), false), [false]);
});

test("creating and converting wait for each other, per owner", async (t) => {
  const db = await fullSchema(t);
  const owner = await createUser(db);
  const own = await createPrivateSpace(db, owner);
  /** The locks a statement holds until its transaction ends. */
  const locksOf = async (sql, values) => {
    await db.query("begin");
    try {
      await db.query(sql, values);
      const { rows } = await db.query("select classid, objid from pg_locks where locktype = 'advisory' order by 1, 2");
      return rows;
    } finally {
      await db.query("rollback");
    }
  };
  const convert = await locksOf("update public.households set is_portfolio = false where id = $1", [own]);
  const create = await locksOf("insert into public.households(id, name, owner_id, currency, is_portfolio) values ($1, 'Ours', $2, 'EUR', false)", [newId(), owner]);
  assert.equal(convert.length, 1);
  assert.deepEqual(create, convert);
  assert.deepEqual(await locksOf("update public.households set name = 'Renamed' where id = $1", [own]), []);
});

test("Spaces a Free owner already has stay and can still be edited; the migration can run twice", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const owner = await createUser(db);
  const first = await createSpace(db, owner);
  const second = await createPrivateSpace(db, owner);
  assert.deepEqual(await save(db, owner, second, false), [false], "how it was before");

  await applyMigration(db, MIGRATION);
  await applyMigration(db, MIGRATION);
  assert.deepEqual(await save(db, owner, first, false, "Eins"), [false]);
  assert.deepEqual(await save(db, owner, second, false, "Zwei"), [false]);

  const { rows: [rights] } = await db.query(
    `select has_function_privilege('authenticated', f, 'execute') as signed_in, has_function_privilege('anon', f, 'execute') as anyone
       from (select 'public.enforce_free_plan_owned_space_limit()'::regprocedure as f) as rule`,
  );
  assert.deepEqual(rights, { signed_in: false, anyone: false });
});
