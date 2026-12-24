// Removing a member turns off the Space's reusable invite links, so the removed
// person cannot come back through one (first audit A-16, owner decision).
// The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228060300_removing_a_member_turns_off_reusable_invites.sql";
const BEFORE = {
  "admin-link": "pending", "expired-link": "expired", joined: "accepted",
  "other-space-link": "pending", "owner-link": "pending", personal: "pending",
};
const JOINED = { success: true, member_created: true };
const TURNED_OFF = { success: false, error_code: "REVOKED" };

/** An invitation as households-create-invite stores it; a reusable link for members unless `columns` say otherwise. */
const invite = (db, token, space, inviter, columns = {}) => {
  const row = { token, household_id: space, inviter_id: inviter, is_reusable: true, invited_role: "member", ...columns };
  const names = Object.keys(row);
  return db.query(`insert into public.invites(${names.join(", ")}) values (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(row));
};

const statuses = async (db) => Object.fromEntries((await db.query(
  "select token, status from public.invites order by token")).rows.map(({ token, status }) => [token, status]));

/** households-accept-invite calls the function with the signed-in user's id. */
const accept = async (db, token, user) => {
  const { reply } = (await db.query("select public.households_accept_invite_v1($1, $2) reply", [token, user])).rows[0];
  return reply.success ? { success: true, member_created: reply.member_created } : reply;
};

/** The apps delete the membership row themselves, as the signed-in user; answers how many rows went. */
const endMembership = async (db, actor, space, member) => (await asUser(db, actor,
  "delete from public.household_members where household_id = $1 and user_id = $2 returning user_id", [space, member])).length;

const members = async (db, space) => (await db.query(
  "select user_id from public.household_members where household_id = $1 order by user_id", [space])).rows.map((row) => row.user_id);

/** Ana's Space with Ben (member) and Cleo (admin), and every kind of invitation; Dan owns another Space with a link. */
async function world(t, options) {
  const db = await fullSchema(t, options);
  const [ana, ben, cleo, dan] = [await createUser(db), await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben, cleo]);
  await db.query("update public.household_members set role = 'admin' where household_id = $1 and user_id = $2", [space, cleo]);
  const other = await createSpace(db, dan, [], "Other");
  const day = 24 * 60 * 60 * 1000;
  const at = (days) => new Date(Date.now() + days * day).toISOString();
  await invite(db, "owner-link", space, ana);
  await invite(db, "admin-link", space, cleo, { invited_role: "admin", expires_at: at(7) });
  await invite(db, "expired-link", space, ana, { status: "expired", created_at: at(-9), expires_at: at(-2) });
  await invite(db, "personal", space, ana, { is_reusable: false, invited_email: "friend@example.test", expires_at: at(7) });
  await invite(db, "joined", space, ana, { is_reusable: false, status: "accepted", invited_user_id: ben, accepted_at: at(-1) });
  await invite(db, "other-space-link", other, dan);
  assert.deepEqual(await statuses(db), BEFORE);
  return { db, ana, ben, cleo, dan, space, other };
}

test("a removed member came back through a reusable link of the Space, and the links are off after the migration", async (t) => {
  const { db, ana, ben, cleo, dan, space } = await world(t, { until: MIGRATION });
  assert.equal(await endMembership(db, ana, space, ben), 1);
  assert.deepEqual(await statuses(db), BEFORE, "the cause: the links stay on");
  assert.deepEqual(await accept(db, "admin-link", ben), JOINED, "the cause: Ben is a member again, now as admin");
  await db.query("update public.household_members set role = 'member' where household_id = $1 and user_id = $2", [space, ben]);
  await applyMigration(db, MIGRATION);

  assert.equal(await endMembership(db, ana, space, ben), 1, "the owner removes Ben, as the apps do");
  assert.deepEqual(await statuses(db), { ...BEFORE, "admin-link": "revoked", "owner-link": "revoked" },
    "every reusable link of this Space that still worked is off; nothing else changed, nothing was deleted");
  for (const token of ["owner-link", "admin-link"]) {
    for (const who of [ben, dan]) assert.deepEqual(await accept(db, token, who), TURNED_OFF, token);
  }
  assert.deepEqual(await members(db, space), [ana, cleo].sort());
  assert.deepEqual(await asUser(db, ana,
    "select token, status::text from public.invites where household_id = $1 and is_reusable order by token", [space]),
  [{ token: "admin-link", status: "revoked" }, { token: "expired-link", status: "expired" }, { token: "owner-link", status: "revoked" }],
  "what the owner's app reads: the links are listed as revoked");

  // The owner makes a new link, and an invitation sent to one person still works.
  await invite(db, "new-link", space, ana);
  assert.deepEqual(await accept(db, "new-link", dan), JOINED);
  assert.deepEqual(await accept(db, "personal", await createUser(db)), JOINED);

  await applyMigration(db, MIGRATION);
  assert.equal((await db.query(`select count(*)::int as n from pg_trigger
    where tgrelid = 'public.household_members'::regclass and tgname = 'turn_off_reusable_invites_after_member_removed'`)).rows[0].n, 1,
  "applying it again adds no second trigger");
});

test("with every migration: a member who leaves or deletes their account is not removed, so the links stay on", async (t) => {
  const { db, ana, ben, cleo, space } = await world(t);
  assert.equal(await endMembership(db, ben, space, ben), 1, "Ben leaves");
  assert.deepEqual(await statuses(db), BEFORE);
  assert.deepEqual(await accept(db, "owner-link", ben), JOINED, "someone who left may join again through the link");

  assert.equal(await endMembership(db, ben, space, cleo), 0, "a member cannot remove anyone");
  assert.equal(await endMembership(db, cleo, space, ben), 0, "nor can an admin");
  assert.deepEqual(await statuses(db), BEFORE, "a refused removal changes no link");

  const [{ reply }] = await asUser(db, cleo, "select public.delete_user_account() reply");
  assert.equal(reply.success, true, JSON.stringify(reply));
  const { "admin-link": ofTheDeletedAccount, ...kept } = BEFORE;
  assert.deepEqual(await statuses(db), kept, "her own link goes with her account, as before; the owner's stays on");
  assert.deepEqual(await members(db, space), [ana, ben].sort());
});

test("with every migration: a removal by the server counts, and deleting the Space still deletes its links", async (t) => {
  const { db, ana, ben, cleo, dan, space, other } = await world(t);
  // No signed-in user: support removing someone by hand.
  await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, ben]);
  assert.deepEqual(await statuses(db), { ...BEFORE, "admin-link": "revoked", "owner-link": "revoked" });

  await invite(db, "second-link", space, ana);
  await asUser(db, ana, "select public.delete_household($1)", [space]);
  assert.deepEqual(await statuses(db), { "other-space-link": "pending" }, "the other Space keeps its link");
  assert.deepEqual(await members(db, other), [dan]);
  assert.equal((await db.query("select count(*)::int as n from auth.users where id = any($1::uuid[])", [[ana, ben, cleo]])).rows[0].n, 3);
});
