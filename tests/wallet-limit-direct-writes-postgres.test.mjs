// A signed-in client no longer creates a wallet, or makes an archived one
// active again, by writing the accounts table itself, past the free plan's
// two-wallet limit that save-wallet and restore-wallet apply (release audit,
// part 2.6, S-B12). The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228060400_wallets_are_created_by_the_server.sql";
const INSERT = `insert into public.accounts(id, user_id, household_id, name, icon, color, currency, is_archived)
  values ($1, $2, $3, $4, 'wallet', '#000000', 'EUR', $5) returning id`;

/** As the Edge Functions do, with the service role. */
async function asServer(db, sql, params = []) {
  await db.exec("set role service_role");
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role");
  }
}
/** Without signing in. */
async function asVisitor(db, sql, params = []) {
  await db.exec("set role anon");
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role");
  }
}

/** A wallet as save-wallet stores it. */
const wallet = async (db, user, space, name, archived = false) =>
  (await asServer(db, INSERT, [newId(), user, space, name, archived]))[0].id;
/** The direct API call no app makes: PostgREST offered it to every signed-in user. */
const insertDirectly = (db, user, space, name) => asUser(db, user, INSERT, [newId(), user, space, name, false]);
const setArchived = (db, user, id, archived) => asUser(db, user,
  "update public.accounts set is_archived = $2 where id = $1 returning id", [id, archived]);

const wallets = async (db) => Object.fromEntries((await db.query(
  "select name, is_archived from public.accounts order by name")).rows.map((row) => [row.name, row.is_archived ? "archived" : "active"]));

const guard = async (db) => (await db.query(
  `select prosecdef, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner
   from pg_proc where oid = 'public.guard_client_account_write()'::regprocedure`)).rows[0];
const tableRights = async (db) => Object.fromEntries((await db.query(
  `select r.role, array_to_string(array(select p from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p
     where has_table_privilege(r.role, 'public.accounts', p)), ',') as held
   from unnest(array['anon', 'authenticated', 'service_role']) as r(role)`)).rows.map(({ role, held }) => [role, held]));

/** Ana is on the free plan with two wallets and an archived one; so is her Space, which Ben joined. */
async function world(t, options) {
  const db = await fullSchema(t, options);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const ids = {};
  for (const [name, user, scope, archived] of [
    ["Cash", ana, null, false], ["Bank", ana, null, false], ["Old", ana, null, true],
    ["Joint", ana, space, false], ["Trips", ben, space, false], ["Closed", ben, space, true],
  ]) ids[name] = await wallet(db, user, scope, name, archived);
  return { db, ana, ben, space, ids };
}
const START = { Bank: "active", Cash: "active", Closed: "archived", Joint: "active", Old: "archived", Trips: "active" };

test("a free user got more than two wallets by writing the table, and is refused after the migration", async (t) => {
  const { db, ana, ben, space, ids } = await world(t, { until: MIGRATION });
  assert.equal((await insertDirectly(db, ana, null, "Third")).length, 1, "the cause: a third Personal wallet");
  assert.equal((await insertDirectly(db, ben, space, "Extra")).length, 1, "the cause: a third wallet in the Space");
  assert.equal((await setArchived(db, ana, ids.Old, false)).length, 1, "the cause: an archived wallet is active again");
  const before = { ...START, Extra: "active", Old: "active", Third: "active" };
  assert.deepEqual(await wallets(db), before);
  const guardBefore = await guard(db);
  await applyMigration(db, MIGRATION);

  await assert.rejects(insertDirectly(db, ana, null, "Fourth"), /permission denied for table accounts/);
  await assert.rejects(insertDirectly(db, ben, space, "Fifth"), /permission denied for table accounts/);
  await assert.rejects(asVisitor(db, INSERT, [newId(), ana, null, "Sixth", false]), /permission denied for table accounts/);
  await assert.rejects(setArchived(db, ben, ids.Closed, false), /WALLET_RESTORE_GOES_THROUGH_SERVER/);
  // Also for a wallet the user archives now, and when the same request changes more.
  assert.equal((await setArchived(db, ana, ids.Old, true)).length, 1, "archiving stays a direct write");
  await assert.rejects(asUser(db, ana, "update public.accounts set is_archived = false, name = 'Old again' where id = $1", [ids.Old]),
    (error) => error.code === "42501" && /WALLET_RESTORE_GOES_THROUGH_SERVER/.test(error.message));
  assert.deepEqual(await wallets(db), { ...before, Old: "archived" },
    "nothing was created or re-activated; the wallets above the limit are all still there");

  await applyMigration(db, MIGRATION);
  assert.deepEqual(await tableRights(db), {
    anon: "SELECT,UPDATE,DELETE", authenticated: "SELECT,UPDATE,DELETE", service_role: "SELECT,INSERT,UPDATE,DELETE",
  });
  assert.deepEqual(await guard(db), guardBefore, "the guard keeps its owner, rights and settings");
});

test("with every migration: the server creates and restores wallets, and the apps' own writes work as before", async (t) => {
  const { db, ana, ben, space, ids } = await world(t);
  // save-wallet and restore-wallet, after they applied the limit.
  await wallet(db, ana, null, "Savings");
  await wallet(db, ben, space, "Holiday");
  assert.equal((await asServer(db, "update public.accounts set is_archived = false where id = $1 returning id", [ids.Old])).length, 1);
  assert.deepEqual(await wallets(db), { ...START, Holiday: "active", Old: "active", Savings: "active" });

  // A signed-in client: reads, renames, archives and deletes; the Space rules of the guard are unchanged.
  assert.equal((await asUser(db, ana, "select id from public.accounts where household_id is null")).length, 4);
  assert.equal((await asUser(db, ana, "update public.accounts set name = 'Notes' where id = $1 returning id", [ids.Cash])).length, 1);
  assert.equal((await setArchived(db, ana, ids.Bank, true)).length, 1);
  await assert.rejects(setArchived(db, ben, ids.Joint, true), /SPACE_ROLE_REQUIRED/);
  await assert.rejects(asUser(db, ana, "update public.accounts set household_id = $2 where id = $1", [ids.Cash, space]), /ACCOUNT_SCOPE_IMMUTABLE/);
  assert.equal((await asUser(db, ana, "delete from public.accounts where id = $1 returning id", [ids.Old])).length, 1);
  assert.deepEqual(await wallets(db), {
    Bank: "archived", Closed: "archived", Holiday: "active", Joint: "active", Notes: "active", Savings: "active", Trips: "active",
  });
});
