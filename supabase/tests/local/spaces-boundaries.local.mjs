import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { client, localPsqlArgs } from "./actors.mjs";
import { actor, call, literal, ok, refused, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Boundary attacks on Shared Spaces: who may invite, how an invitation is
// consumed under contention, what a settlement can race against, and which
// database entry points a stranger or a removed member can reach. Independent
// of the journeys in spaces-journeys.local.mjs: every expected balance is
// derived by hand from the split amounts used here.

const today = new Date().toISOString().slice(0, 10);
const currency = "EUR";

async function space(owner, joiners, name = "Synthetic boundary Space") {
  const household = unwrap(await owner.client.from("households").insert({
    name, owner_id: owner.id, currency,
  }).select("id").single());
  for (const { who, role = "member" } of joiners) {
    const invite = await ok(owner, "households-create-invite", { household_id: household.id, invited_role: role });
    assert.equal((await ok(who, "households-accept-invite", { token: invite.token })).success, true);
  }
  return household.id;
}

async function saveShared(who, householdId, cents, extra = {}) {
  const { data } = await ok(who, "save-expense", {
    amount: cents / 100, category: "groceries", currency, date: today, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId, ...extra,
  });
  assert.equal(data.amount_cents, cents);
  return data;
}

const calculation = async (viewer, householdId, other) => unwrap(await viewer.client.rpc(
  "households_get_settlement_calculation_v3",
  { p_household_id: householdId, p_member_user_id: other.id, p_currency: currency },
));

const settleRequest = (householdId, other, mode, cents, token, mutationId = randomUUID()) => ({
  p_household_id: householdId, p_member_user_id: other.id, p_currency: currency, p_mode: mode,
  p_amount_cents: cents, p_expected_snapshot_token: token, p_client_mutation_id: mutationId,
});

const settlementEvents = (householdId) => sqlJson(`select id, amount_cents::int as cents
  from public.household_settlement_events where household_id = ${literal(householdId)} order by created_at, id`);
const allocationTotal = async (householdId) => (await sqlJson(`select coalesce(sum(allocated_amount_cents), 0)::int as cents
  from public.household_settlement_event_allocations_v2 where household_id = ${literal(householdId)}`))[0].cents;
const splitLines = (expenseId) => sqlJson(`select l.user_id, l.amount_cents::int as cents
  from public.expense_split_lines l join public.expense_split_groups g on g.id = l.split_group_id
  where g.expense_id = ${literal(expenseId)} order by l.user_id`);
const roster = async (householdId) => (await sqlJson(`select user_id, role::text as role from public.household_members
  where household_id = ${literal(householdId)} order by user_id`)).map(({ user_id, role }) => `${user_id}:${role}`);
const inviteState = async (token) => (await sqlJson(`select status::text as status, invited_role::text as role
  from public.invites where token = ${literal(token)}`))[0];
const refusedWrite = (reply) => Boolean(reply.error) || (Array.isArray(reply.data) && reply.data.length === 0);

// An open transaction holding one lock, so requests that need it pile up
// behind it and are released together (the pattern of transactions.local.mjs).
async function withOpenFixtureTransaction(lockSql, fixtureId, check) {
  const lock = spawn("psql", [...localPsqlArgs(), "-v", `fixture_id=${fixtureId}`], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '10s';
      set local idle_in_transaction_session_timeout = '30s';
      set local application_name = 'moneko-local-write-lock';
      ${lockSql}
    `);
    assert.equal((await lines.next()).value, fixtureId);
    return await check(async (action) => {
      assert(action === "commit" || action === "rollback");
      lock.stdin.end(`${action};\n`);
      assert.equal((await closed)[0], 0);
    });
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
  }
}

async function overlapWrites(lockSql, fixtureId, requests, { blocked = requests.length } = {}) {
  let pending;
  try {
    return await withOpenFixtureTransaction(lockSql, fixtureId, async (finish) => {
      pending = Promise.allSettled(requests.map((request) => request()));
      const probe = `
        with recursive waiting(pid) as (
          select pid from pg_stat_activity where application_name = 'moneko-local-write-lock'
          union
          select a.pid from pg_stat_activity a join waiting b on b.pid = any(pg_blocking_pids(a.pid))
        )
        select count(*) - 1 from waiting;`;
      let count = 0;
      const deadline = Date.now() + 15_000;
      while (count < blocked && Date.now() < deadline) {
        const { stdout } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", probe], { timeout: 3000 });
        count = Number(stdout.trim());
        if (count < blocked) await delay(50);
      }
      assert(count >= blocked, `at least ${blocked} request(s) must queue behind the fixture's lock (saw ${count})`);
      // Requests that need no lock may finish before release; the rest are held.
      console.log(`overlapWrites: ${count} of ${requests.length} requests were held by the lock`);
      await finish("commit");
      return (await pending).map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    });
  } finally {
    await pending;
  }
}

// Starts the requests in order against an open lock, each only after the previous one is
// verifiably waiting on it, then releases the lock: the lock queue fixes the order they run in.
async function queueBehindLock(lockSql, fixtureId, requests) {
  const pending = [];
  try {
    return await withOpenFixtureTransaction(lockSql, fixtureId, async (finish) => {
      const probe = `
        with recursive waiting(pid) as (
          select pid from pg_stat_activity where application_name = 'moneko-local-write-lock'
          union
          select a.pid from pg_stat_activity a join waiting b on b.pid = any(pg_blocking_pids(a.pid))
        )
        select count(*) - 1 from waiting;`;
      for (const [index, request] of requests.entries()) {
        pending.push(request());
        let count = 0;
        const deadline = Date.now() + 15_000;
        while (count <= index && Date.now() < deadline) {
          const { stdout } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", probe], { timeout: 3000 });
          count = Number(stdout.trim());
          if (count <= index) await delay(50);
        }
        assert(count > index, `request ${index + 1} must be waiting on the fixture's lock (saw ${count})`);
      }
      await finish("commit");
      return await Promise.all(pending);
    });
  } finally {
    await Promise.allSettled(pending);
  }
}

const householdLock = "select :'fixture_id' from pg_advisory_xact_lock(hashtextextended('household:' || :'fixture_id', 0));";
const inviteRowLock = (token) => `select :'fixture_id' from public.invites where token = ${literal(token)} for update;`;

test("regression: only owners and admins create invitations and read their tokens; no direct write forges, upgrades or reopens one", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await space(owner, [{ who: admin, role: "admin" }, { who: member }]);
  const invite = (who, body = {}) => call(who, "households-create-invite", { household_id: householdId, invited_role: "member", ...body });

  assert.equal((await invite(member)).status, 403);
  assert.equal((await invite(member, { invited_role: "admin" })).status, 403);
  assert.equal((await invite(outsider)).status, 403);
  assert.equal((await invite(null)).status, 401);
  const owned = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "member" });
  assert.equal((await invite(admin, { invited_role: "owner" })).status, 400, "an owner role cannot be invited");
  const adminMade = await ok(admin, "households-create-invite", { household_id: householdId, invited_role: "admin" });
  assert.deepEqual(await inviteState(adminMade.token), { status: "pending", role: "admin" });

  // Tokens are bearer secrets: only the inviter and Space owners/admins read them.
  const tokens = async (who) => unwrap(await who.client.from("invites").select("token").eq("household_id", householdId).eq("status", "pending"))
    .map(({ token }) => token).sort();
  assert.deepEqual(await tokens(owner), [owned.token, adminMade.token].sort());
  assert.deepEqual(await tokens(admin), [owned.token, adminMade.token].sort());
  assert.deepEqual(await tokens(member), []);
  assert.deepEqual(await tokens(outsider), []);
  const anonymous = client();
  assert.deepEqual(unwrap(await anonymous.from("invites").select("token").eq("household_id", householdId)), []);
  // The accepted invitations used to seat the admin and the member stay readable only to the same people.
  assert.equal(unwrap(await member.client.from("invites").select("id").eq("household_id", householdId)).length, 0);

  // Direct writes: no forged invite, no role upgrade, no status reopening.
  const forged = await member.client.from("invites").insert({
    household_id: householdId, inviter_id: member.id, token: `forged-${randomUUID()}`, invited_role: "admin", status: "pending",
  });
  assert(forged.error, "a member cannot insert an invitation");
  const forgedByAdmin = await admin.client.from("invites").insert({
    household_id: householdId, inviter_id: admin.id, token: `forged-${randomUUID()}`, invited_role: "admin", status: "pending",
  });
  assert(forgedByAdmin.error, "even an admin creates invitations only through the Edge Function");
  const upgrade = await owner.client.from("invites").update({ invited_role: "admin" }).eq("token", owned.token).select("token");
  assert(refusedWrite(upgrade));
  assert(refusedWrite(await owner.client.from("invites").delete().eq("token", owned.token).select("token")));
  assert.deepEqual(await inviteState(owned.token), { status: "pending", role: "member" });

  await ok(owner, "households-revoke-invite", { token: owned.token });
  assert(refusedWrite(await owner.client.from("invites").update({ status: "pending" }).eq("token", owned.token).select("token")));
  assert.deepEqual(await inviteState(owned.token), { status: "revoked", role: "member" });
  await refused(outsider, "households-accept-invite", { token: owned.token }, 410);
  assert.deepEqual(await roster(householdId), [`${owner.id}:owner`, `${admin.id}:admin`, `${member.id}:member`].sort());
});

test("regression: an invitation grants exactly its role once, never after expiry, and a reusable one keeps admitting until revoked", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const [adminJoiner, memberJoiner, late, reusableOne, reusableTwo, reusableThree] = await Promise.all(Array.from({ length: 6 }, actor));
  const householdId = await space(owner, []);
  const accept = (who, token) => call(who, "households-accept-invite", { token });
  const create = (body) => ok(owner, "households-create-invite", { household_id: householdId, ...body });

  const adminInvite = await create({ invited_role: "admin" });
  assert.equal((await accept(adminJoiner, adminInvite.token)).status, 200);
  assert.deepEqual(await inviteState(adminInvite.token), { status: "accepted", role: "admin" });
  const memberInvite = await create({ invited_role: "member" });
  assert.equal((await accept(memberJoiner, memberInvite.token)).status, 200);

  // A consumed single-use link admits nobody else, and an accepted joiner repeating it adds nothing.
  const reuse = await accept(late, adminInvite.token);
  assert.equal(reuse.status, 409);
  assert.equal(reuse.body.error_code, "ACCEPTED");
  const repeated = await accept(adminJoiner, adminInvite.token);
  assert.equal(repeated.status, 200, "the invited user retrying their own link is idempotent");
  assert.deepEqual(await roster(householdId), [`${owner.id}:owner`, `${adminJoiner.id}:admin`, `${memberJoiner.id}:member`].sort());

  // Expiry is decided by the clock when the link is used, not by the status column.
  const lapsing = await create({ invited_role: "admin" });
  await sql(`update public.invites set created_at = now() - interval '8 days', expires_at = now() - interval '1 second'
    where token = ${literal(lapsing.token)}`);
  const expired = await accept(late, lapsing.token);
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error_code, "EXPIRED");
  assert.deepEqual(await roster(householdId), [`${owner.id}:owner`, `${adminJoiner.id}:admin`, `${memberJoiner.id}:member`].sort());

  // A reusable link admits many, stays pending, and stops on revoke without touching those who joined.
  const reusable = await create({ invited_role: "member", is_reusable: true, expires_in_days: 7 });
  assert.equal((await accept(reusableOne, reusable.token)).status, 200);
  assert.equal((await accept(reusableTwo, reusable.token)).status, 200);
  assert.deepEqual(await inviteState(reusable.token), { status: "pending", role: "member" });
  await ok(owner, "households-revoke-invite", { token: reusable.token });
  assert.equal((await accept(reusableThree, reusable.token)).status, 410);
  assert.deepEqual(await roster(householdId), [
    `${owner.id}:owner`, `${adminJoiner.id}:admin`, `${memberJoiner.id}:member`,
    `${reusableOne.id}:member`, `${reusableTwo.id}:member`,
  ].sort());
  // Joining through a link never changes the role of someone already inside.
  const downgrade = await create({ invited_role: "member", is_reusable: true, expires_in_days: 1 });
  assert.equal((await accept(adminJoiner, downgrade.token)).status, 200);
  assert.deepEqual((await roster(householdId)).filter((row) => row.startsWith(adminJoiner.id)), [`${adminJoiner.id}:admin`]);
  const upgradeAttempt = await create({ invited_role: "admin", is_reusable: true, expires_in_days: 1 });
  assert.equal((await accept(memberJoiner, upgradeAttempt.token)).status, 200);
  assert.deepEqual((await roster(householdId)).filter((row) => row.startsWith(memberJoiner.id)), [`${memberJoiner.id}:member`],
    "an existing member is not promoted by an admin link");
});

test("regression: a single-use invitation racing two joiners, or a revoke, admits at most one and leaves one consistent state", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const [first, second, third] = await Promise.all([actor(), actor(), actor()]);
  const householdId = await space(owner, []);

  const race = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "admin" });
  const replies = await overlapWrites(inviteRowLock(race.token), race.token, [
    () => call(first, "households-accept-invite", { token: race.token }),
    () => call(second, "households-accept-invite", { token: race.token }),
  ]);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409], replies.map(({ text }) => text).join(" | "));
  const winner = replies.findIndex(({ status }) => status === 200) === 0 ? first : second;
  assert.deepEqual(await roster(householdId), [`${owner.id}:owner`, `${winner.id}:admin`].sort());
  assert.deepEqual(await inviteState(race.token), { status: "accepted", role: "admin" });
  assert.equal((await sqlJson(`select invited_user_id from public.invites where token = ${literal(race.token)}`))[0].invited_user_id, winner.id);

  // Accept against revoke: whichever commits first wins, and the other is refused.
  const contested = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "member" });
  const [accepted, revoked] = await overlapWrites(inviteRowLock(contested.token), contested.token, [
    () => call(third, "households-accept-invite", { token: contested.token }),
    () => call(owner, "households-revoke-invite", { token: contested.token }),
  ]);
  const members = await roster(householdId);
  if (accepted.status === 200) {
    assert.equal(revoked.status, 409, "a consumed invitation cannot be revoked afterwards");
    assert.equal((await inviteState(contested.token)).status, "accepted");
    assert(members.includes(`${third.id}:member`));
  } else {
    assert.equal(accepted.status, 410);
    assert.equal(revoked.status, 200);
    assert.equal((await inviteState(contested.token)).status, "revoked");
    assert(!members.some((row) => row.startsWith(`${third.id}:`)), "a revoked link added nobody");
  }
});

test("regression: an invitation is valid only while its creator is still a Space owner or admin; demoting, removing or losing the creator refuses it in the preview and on accept, and removing a member turns off every reusable link of the Space", { timeout: 300_000 }, async () => {
  // Owner decision 2026-12-22 (20261222164500): owners and admins create member
  // and admin invitations, so a creator who is neither any more admits nobody.
  // Owner decision A-16 (20261228060300): removing a member turns off the
  // Space's reusable links, whoever made them. A member who leaves is not removed.
  const owner = await actor();
  const [demoted, removed, left, steady] = await Promise.all(Array.from({ length: 4 }, actor));
  const [joiner, viaAdmin, viaAdminTwo, viaOwner, viaOwnerTwo, viaNew] = await Promise.all(Array.from({ length: 6 }, actor));
  const householdId = await space(owner, [demoted, removed, left, steady].map((who) => ({ who, role: "admin" })));
  const create = (who, invited_role) => ok(who, "households-create-invite", {
    household_id: householdId, invited_role, is_reusable: true, expires_in_days: 0,
  }).then(({ token }) => token);
  const links = async (who) => [await create(who, "member"), await create(who, "admin")];
  const membership = (target) => (query) => query.eq("household_id", householdId).eq("user_id", target.id).select("user_id");
  const setRole = async (target, role) => assert.equal(unwrap(await membership(target)(
    owner.client.from("household_members").update({ role }))).length, 1);
  const remove = async (who, target) => assert.equal(unwrap(await membership(target)(
    who.client.from("household_members").delete())).length, 1);
  const usable = async (who, token) => {
    assert.equal((await ok(null, "households-validate-invite", { token })).valid, true);
    assert.equal((await ok(who, "households-validate-invite", { token })).valid, true);
  };
  const noLongerValid = async (who, token) => {
    for (const reply of [
      await refused(null, "households-validate-invite", { token }, 409),
      await refused(who, "households-validate-invite", { token }, 409),
      await refused(who, "households-accept-invite", { token }, 409),
    ]) {
      assert.deepEqual([reply.error_code, reply.error], ["INVALID_STATUS", "This invitation is no longer valid"]);
      assert.equal(reply.household, undefined, "a refused invitation reveals nothing about the Space");
    }
    assert(!(await roster(householdId)).some((row) => row.startsWith(`${who.id}:`)), "nobody joined");
    assert.equal((await inviteState(token)).status, "pending");
  };
  const turnedOff = async (who, token) => {
    for (const reply of [
      await refused(null, "households-validate-invite", { token }, 410),
      await refused(who, "households-validate-invite", { token }, 410),
      await refused(who, "households-accept-invite", { token }, 410),
    ]) {
      assert.deepEqual([reply.error_code, reply.error], ["REVOKED", "This invitation has been revoked"]);
      assert.equal(reply.household, undefined, "a refused invitation reveals nothing about the Space");
    }
    assert(!(await roster(householdId)).some((row) => row.startsWith(`${who.id}:`)), "nobody joined");
    assert.equal((await inviteState(token)).status, "revoked", "turned off, not deleted");
  };

  const [demotedLinks, removedLinks, leftLinks, steadyLinks, ownerLinks] =
    [await links(demoted), await links(removed), await links(left), await links(steady), await links(owner)];
  // For one person, not reusable: a removal leaves it to the creator rule.
  const { token: removedPersonal } = await ok(removed, "households-create-invite", { household_id: householdId, invited_role: "member" });
  for (const token of [...demotedLinks, ...removedLinks, ...leftLinks, removedPersonal]) await usable(joiner, token);

  // A demotion and a leave turn no link off: only the creator's own links stop.
  await setRole(demoted, "member");
  await remove(left, left);
  for (const token of [...demotedLinks, ...leftLinks]) await noLongerValid(joiner, token);
  // Their own link no longer brings a former admin back, as admin or otherwise.
  for (const token of leftLinks) await noLongerValid(left, token);
  for (const token of [...removedLinks, removedPersonal]) await usable(joiner, token);

  // Someone already inside keeps the ALREADY_MEMBER answer, whoever made the link.
  for (const who of [demoted, steady, owner]) {
    const [, adminLink] = demotedLinks;
    assert.equal((await refused(who, "households-validate-invite", { token: adminLink }, 409)).error_code, "ALREADY_MEMBER");
    const before = await roster(householdId);
    assert.equal((await ok(who, "households-accept-invite", { token: adminLink })).success, true);
    assert.deepEqual(await roster(householdId), before, "accepting again changes no role");
  }

  // Invitations from a current admin and from the owner still work, with their role.
  for (const [who, token, role] of [
    [viaAdmin, steadyLinks[0], "member"], [viaAdminTwo, steadyLinks[1], "admin"],
    [viaOwner, ownerLinks[0], "member"], [viaOwnerTwo, ownerLinks[1], "admin"],
  ]) {
    await usable(who, token);
    assert.equal((await ok(who, "households-accept-invite", { token })).success, true);
    assert((await roster(householdId)).includes(`${who.id}:${role}`));
  }

  // The rule reads the creator's current role: made admin again, their link works again.
  await setRole(demoted, "admin");
  await usable(joiner, demotedLinks[0]);
  assert.equal((await ok(joiner, "households-accept-invite", { token: demotedLinks[0] })).success, true);
  assert((await roster(householdId)).includes(`${joiner.id}:member`));

  // The owner removes a member: every reusable link of the Space is off, for the
  // removed admin (their own links included) and for anyone else who has one.
  await remove(owner, removed);
  for (const token of [...demotedLinks, ...removedLinks, ...leftLinks, ...steadyLinks, ...ownerLinks]) await turnedOff(removed, token);
  await turnedOff(viaNew, ownerLinks[0]);
  // The invitation for one person is not turned off; its creator is gone, so it admits nobody.
  await noLongerValid(viaNew, removedPersonal);
  // The owner makes a new link, and it works.
  const fresh = await create(owner, "member");
  await usable(viaNew, fresh);
  assert.equal((await ok(viaNew, "households-accept-invite", { token: fresh })).success, true);
  assert((await roster(householdId)).includes(`${viaNew.id}:member`));
});

test("regression: an accept racing its creator's demotion or removal waits for it and admits nobody", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const [demoted, removed, first, second] = await Promise.all(Array.from({ length: 4 }, actor));
  const householdId = await space(owner, [{ who: demoted, role: "admin" }, { who: removed, role: "admin" }]);
  const membershipId = async (who) => (await sqlJson(`select id from public.household_members
    where household_id = ${literal(householdId)} and user_id = ${literal(who.id)}`))[0].id;
  // The change is made but not committed while the accept arrives, so the accept
  // starts from a snapshot in which the creator is still an admin.
  for (const [creator, joiner, change] of [
    [demoted, first, "update public.household_members set role = 'member' where id = :'fixture_id' returning id;"],
    [removed, second, "delete from public.household_members where id = :'fixture_id' returning id;"],
  ]) {
    const { token } = await ok(creator, "households-create-invite", { household_id: householdId, invited_role: "admin" });
    const [reply] = await overlapWrites(change, await membershipId(creator), [
      () => call(joiner, "households-accept-invite", { token }),
    ]);
    assert.deepEqual([reply.status, reply.body.error_code], [409, "INVALID_STATUS"], reply.text);
    assert.deepEqual(await inviteState(token), { status: "pending", role: "admin" });
  }
  assert.deepEqual(await roster(householdId), [`${owner.id}:owner`, `${demoted.id}:member`].sort());

  // The other order: an accept that has not committed yet holds the creator's
  // role, so the demotion waits and applies after the new member is in.
  const [creator, third] = await Promise.all([actor(), actor()]);
  const seat = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "admin" });
  await ok(creator, "households-accept-invite", { token: seat.token });
  const { token } = await ok(creator, "households-create-invite", { household_id: householdId, invited_role: "member" });
  const creatorRow = await membershipId(creator);
  const [demotion] = await overlapWrites(`select :'fixture_id'
    where (public.households_accept_invite_v1(${literal(token)}, ${literal(third.id)}) ->> 'member_created')::boolean;`, creatorRow, [
    async () => owner.client.from("household_members").update({ role: "member" }).eq("id", creatorRow).select("role"),
  ]);
  assert.deepEqual(unwrap(demotion), [{ role: "member" }]);
  assert.deepEqual(await roster(householdId), [
    `${owner.id}:owner`, `${demoted.id}:member`, `${creator.id}:member`, `${third.id}:member`,
  ].sort());
});

test("regression: same payment key sent twice at once records one payment; a settlement racing a re-split or a delete never leaves a paid expense changed or removed", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await space(owner, [{ who: member }]);
  const amountSplit = (ownerAmount, memberAmount) => ({ splitType: "amount", memberSplits: [
    { userId: owner.id, amount: ownerAmount }, { userId: member.id, amount: memberAmount },
  ] });

  // Duplicate delivery: one expense of 10.00 (owner 4.00, member 6.00); the member pays 6.00 twice with one key.
  const bill = await saveShared(owner, householdId, 1000, { customSplits: amountSplit(4, 6) });
  const opening = await calculation(member, householdId, owner);
  assert.equal(opening.net_cents, 600);
  const duplicate = settleRequest(householdId, owner, "to_member", 600, opening.snapshot_token);
  const copies = await overlapWrites(householdLock, householdId, [
    () => member.client.rpc("households_settle_amount_and_notify_v2", duplicate),
    () => member.client.rpc("households_settle_amount_and_notify_v2", duplicate),
  ]);
  const results = copies.map((reply) => unwrap(reply));
  assert.deepEqual(results.map(({ status }) => status), ["applied", "applied"], JSON.stringify(results));
  assert.deepEqual(results.map(({ replayed }) => Boolean(replayed)).sort(), [false, true], "one applied, one replayed");
  assert.equal(results[0].settlement_event_id, results[1].settlement_event_id);
  assert.deepEqual((await settlementEvents(householdId)).map(({ id, cents }) => [id, cents]), [[results[0].settlement_event_id, 600]]);
  assert.equal(await allocationTotal(householdId), 600);
  assert.equal((await calculation(member, householdId, owner)).net_cents, 0);
  assert.equal((await calculation(owner, householdId, member)).net_cents, 0);
  const notices = await sqlJson(`select user_id from public.notification_events where household_id = ${literal(householdId)}
    and event_type = 'split_settled'`);
  assert.equal(notices.length, 1, "a replayed payment notifies once");

  // Queue order is decided by arrival at the Space's lock: each request below is released
  // only after the one before it is verifiably waiting, so both orders are exercised for real.
  const pay = (expenseCents, token) => async () => member.client.rpc("households_settle_amount_and_notify_v2",
    settleRequest(householdId, owner, "to_member", expenseCents, token));
  const resplitOf = (expense) => () => call(owner, "update-expense", {
    expenseId: expense.id, updates: {}, reSplitRequested: true, splitUpdate: amountSplit(2, 8),
  });

  // Payment queued first, re-split second: the payment lands, the waiting re-split is refused.
  const paidFirst = await saveShared(owner, householdId, 1000, { customSplits: amountSplit(5, 5) });
  const paidFirstLines = await splitLines(paidFirst.id);
  const token = (await calculation(member, householdId, owner)).snapshot_token;
  const allocatedBefore = await allocationTotal(householdId);
  const [payment, lateResplit] = await queueBehindLock(householdLock, householdId, [pay(500, token), resplitOf(paidFirst)]);
  assert.equal(unwrap(payment).status, "applied");
  assert.equal(lateResplit.status, 400, `the late re-split must be refused: ${lateResplit.text}`);
  assert.equal(lateResplit.body.code, "VALIDATION_ERROR");
  assert.deepEqual(await splitLines(paidFirst.id), paidFirstLines, "the paid split is unchanged");
  assert.equal(await allocationTotal(householdId), allocatedBefore + 500);
  assert.equal((await calculation(member, householdId, owner)).net_cents, 0);

  // Re-split queued first, payment second with the token read before it: the payment conflicts and records nothing.
  const resplitFirst = await saveShared(owner, householdId, 1000, { customSplits: amountSplit(5, 5) });
  const staleToken = (await calculation(member, householdId, owner)).snapshot_token;
  const [reSplit, stalePayment] = await queueBehindLock(householdLock, householdId, [resplitOf(resplitFirst), pay(500, staleToken)]);
  assert.equal(reSplit.status, 200, reSplit.text);
  assert.deepEqual((await splitLines(resplitFirst.id)).map(({ cents }) => cents).sort(), [200, 800]);
  assert.equal(unwrap(stalePayment).status, "snapshot_conflict");
  assert.equal(await allocationTotal(householdId), allocatedBefore + 500, "the conflicting payment recorded nothing");
  assert.equal((await calculation(member, householdId, owner)).net_cents, 800);

  // Payment queued first, deletion second: the paid expense survives with a final 422.
  const doomed = await saveShared(owner, householdId, 400, { customSplits: amountSplit(0, 4) });
  const doomedLines = await splitLines(doomed.id);
  const owed = await calculation(member, householdId, owner);
  assert.equal(owed.net_cents, 800 + 400);
  const [paidDoomed, lateDelete] = await queueBehindLock(householdLock, householdId, [pay(1200, owed.snapshot_token),
    () => call(owner, "delete-expense", { expenseId: doomed.id })]);
  assert.equal(unwrap(paidDoomed).status, "applied");
  assert.equal(lateDelete.status, 422, lateDelete.text);
  assert.equal(lateDelete.body.code, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual(await sqlJson(`select deleted_at is null as active from public.expenses where id = ${literal(doomed.id)}`), [{ active: true }]);
  assert.deepEqual(await splitLines(doomed.id), doomedLines);
  assert.equal((await calculation(member, householdId, owner)).net_cents, 0);

  // Deletion queued first, payment second: the expense goes and the stale payment pays for nothing.
  const gone = await saveShared(owner, householdId, 400, { customSplits: amountSplit(0, 4) });
  const goneToken = (await calculation(member, householdId, owner)).snapshot_token;
  const allocatedNow = await allocationTotal(householdId);
  const [deletion, orphanPayment] = await queueBehindLock(householdLock, householdId, [
    () => call(owner, "delete-expense", { expenseId: gone.id }), pay(400, goneToken)]);
  assert.equal(deletion.status, 200, deletion.text);
  assert.notEqual(unwrap(orphanPayment).status, "applied");
  assert.equal(await allocationTotal(householdId), allocatedNow, "nothing is allocated to a deleted expense");
  assert.equal((await calculation(member, householdId, owner)).net_cents, 0);
  assert.deepEqual((await splitLines(bill.id)).map(({ cents }) => cents).sort(), [400, 600]);
});

test("regression: a paid shared expense refuses every direct write that would move, reprice or hide it, for its creator, an admin and the owner alike", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const creator = await actor();
  const householdId = await space(owner, [{ who: admin, role: "admin" }, { who: creator }]);
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic Space wallet", currency, openingBalanceCents: 10_000, householdId })).data;
  const paid = await saveShared(creator, householdId, 900, {
    accountId: wallet.id,
    customSplits: { splitType: "amount", memberSplits: [
      { userId: owner.id, amount: 2 }, { userId: admin.id, amount: 3 }, { userId: creator.id, amount: 4 },
    ] },
  });
  const settled = await calculation(owner, householdId, creator);
  assert.equal(settled.net_cents, 200, "the creator paid 9.00; the owner owes their 2.00 share");
  const payment = await owner.client.rpc("households_settle_amount_and_notify_v2",
    settleRequest(householdId, creator, "to_member", 100, settled.snapshot_token));
  assert.equal(unwrap(payment).status, "applied");
  const read = async () => (await sqlJson(`select household_id, user_id, account_id, amount_cents::int as cents, currency, category, type::text as type,
    privacy_scope::text as privacy, split_group_id is not null as split, deleted_at is not null as deleted
    from public.expenses where id = ${literal(paid.id)}`))[0];
  const original = await read();
  const lines = await splitLines(paid.id);
  const history = await settlementEvents(householdId);

  const writers = [creator, admin, owner];
  const patches = {
    reprice: { amount_cents: 1 },
    currency: { currency: "USD" },
    "move to Personal": { household_id: null },
    "detach the split": { split_group_id: null },
    "soft delete": { deleted_at: new Date().toISOString(), deleted_reason: "user_deleted" },
    "soft delete as a system reason": { deleted_at: new Date().toISOString(), deleted_reason: "bank_account_inactive" },
  };
  const outcomes = {};
  for (const who of writers) {
    for (const [label, patch] of Object.entries(patches)) {
      const reply = await who.client.from("expenses").update(patch).eq("id", paid.id).select("id");
      outcomes[`${label} by ${who === creator ? "creator" : who === admin ? "admin" : "owner"}`] = reply.error?.message ?? `rows:${reply.data?.length}`;
      assert.deepEqual(await read(), original, `${label} changed the paid expense`);
    }
    const hard = await who.client.from("expenses").delete().eq("id", paid.id).select("id");
    assert(refusedWrite(hard), `a hard delete by ${who.id} was accepted`);
  }
  console.log("Direct writes against a paid expense:", JSON.stringify(outcomes, null, 2));
  assert.deepEqual(await splitLines(paid.id), lines);
  assert.deepEqual(await settlementEvents(householdId), history);
  // Visibility is not financial: hiding a paid bill leaves every obligation and payment as it was.
  unwrap(await creator.client.from("expenses").update({ privacy_scope: "balances_only" }).eq("id", paid.id).select("id"));
  assert.deepEqual(await splitLines(paid.id), lines);
  assert.equal((await calculation(owner, householdId, creator)).net_cents, 100);
  assert.equal((await calculation(creator, householdId, owner)).net_cents, -100);
  assert.deepEqual(await settlementEvents(householdId), history);
  unwrap(await creator.client.from("expenses").update({ privacy_scope: "full" }).eq("id", paid.id).select("id"));
  assert.deepEqual(await read(), original);
  assert.equal((await calculation(owner, householdId, creator)).net_cents, 100);

  // The wallet that holds it: no path removes it.
  const direct = await owner.client.from("accounts").delete().eq("id", wallet.id).select("id");
  assert(refusedWrite(direct), "a direct wallet delete was accepted");
  // A replacement default exists, so the refusal below is the settlement lock and not the default-wallet rule.
  await ok(owner, "save-wallet", { name: "Synthetic second Space wallet", currency, openingBalanceCents: 0, householdId });
  const edge = await call(owner, "delete-wallet", { accountId: wallet.id, confirmDestructiveDelete: true });
  assert.equal(edge.status, 422);
  assert.equal(edge.body.code, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual(await read(), original);
  const listed = (await ok(creator, "list-wallets", { householdId, currency })).data.find(({ id }) => id === wallet.id);
  assert.equal(listed.current_balance_cents, 10_000 - 900, "the wallet still carries the expense");
});

test("regression: no database entry point reads or changes a Space for a stranger or a removed member", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const stranger = await actor();
  const removed = await actor();
  const marker = 76_543;
  const secret = `Synthetic secret ${randomUUID()}`;
  const householdId = await space(owner, [{ who: member }, { who: removed }], `Synthetic ${secret}`);
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic Space wallet", currency, openingBalanceCents: 10_000, householdId })).data;
  const shared = await saveShared(owner, householdId, marker, {
    accountId: wallet.id,
    customSplits: { splitType: "equal", memberSplits: [owner, member, removed].map(({ id }) => ({ userId: id })) },
  });
  const privateRow = unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, household_id: householdId, date: today, amount_cents: marker + 1, currency, privacy_scope: "private",
    category: "gifts", type: "expense", raw_text: secret,
  }).select("id").single());
  const invite = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "admin" });
  const opening = await calculation(member, householdId, owner);
  assert.equal(unwrap(await member.client.rpc("households_settle_amount_and_notify_v2",
    settleRequest(householdId, owner, "to_member", 100, opening.snapshot_token))).status, "applied");
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", removed.id));

  const state = async () => JSON.stringify(await sqlJson(`
    select
      (select coalesce(jsonb_agg(to_jsonb(e) order by e.id), '[]') from public.expenses e where e.household_id = ${literal(householdId)}) as expenses,
      (select coalesce(jsonb_agg(to_jsonb(m) - 'updated_at' order by m.id), '[]') from public.household_members m where m.household_id = ${literal(householdId)}) as members,
      (select coalesce(jsonb_agg(to_jsonb(i) - 'updated_at' order by i.id), '[]') from public.invites i where i.household_id = ${literal(householdId)}) as invites,
      (select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]') from public.expense_split_groups g where g.household_id = ${literal(householdId)}) as groups,
      (select coalesce(jsonb_agg(to_jsonb(l) order by l.id), '[]') from public.expense_split_lines l join public.expense_split_groups g on g.id = l.split_group_id where g.household_id = ${literal(householdId)}) as lines,
      (select coalesce(jsonb_agg(to_jsonb(s) order by s.id), '[]') from public.household_settlement_events s where s.household_id = ${literal(householdId)}) as settlements,
      (select to_jsonb(h) - 'updated_at' from public.households h where h.id = ${literal(householdId)}) as household,
      (select to_jsonb(a) - 'updated_at' from public.accounts a where a.id = ${literal(wallet.id)}) as wallet`));
  const baseline = await state();

  const exposed = await sqlJson(`
    select p.proname as name, p.oid::regprocedure::text as signature, p.proargnames as names,
      array(select format_type(t, null) from unnest(p.proargtypes) t) as types, p.prosecdef as definer
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and has_function_privilege('authenticated', p.oid, 'execute')
      and p.pronargs = coalesce(array_length(p.proargnames, 1), 0)
      and exists (select 1 from unnest(coalesce(p.proargnames, '{}'::text[])) arg
        where arg in ('p_household_id', 'household_id', 'hh_id', 'p_space_id', 'p_expense_id', 'p_split_group_id'))
    order by 2`);
  assert(exposed.length > 0, "the catalog query found functions that take a Space or expense id");
  const argumentsFor = (names, types, attacker) => Object.fromEntries(names.map((name, index) => {
    const type = types[index];
    if (["p_household_id", "household_id", "hh_id", "p_space_id"].includes(name)) return [name, householdId];
    if (["p_expense_id", "expense_id"].includes(name)) return [name, shared.id];
    if (name === "p_split_group_id") return [name, null];
    if (["p_user_id", "p_actor", "p_actor_user_id", "p_actor_id"].includes(name)) return [name, attacker.id];
    if (/(member|target|other|participant|payer)_?user_id|p_member_user_id/.test(name)) return [name, owner.id];
    if (type === "uuid" && name.includes("account")) return [name, wallet.id];
    if (type === "uuid") return [name, owner.id];
    if (type === "date") return [name, today];
    if (type === "integer" || type === "bigint") return [name, 100];
    if (type === "boolean") return [name, true];
    if (name.includes("currenc")) return [name, currency];
    if (type === "text" && name.includes("token")) return [name, `v1:${"0".repeat(64)}`];
    if (type === "text") return [name, "x"];
    return [name, null];
  }));
  const outcomes = [];
  for (const [label, attacker] of [["stranger", stranger], ["removed member", removed]]) {
    for (const { name, signature, names, types } of exposed) {
      const { data, error } = await attacker.client.rpc(name, argumentsFor(names, types, attacker));
      const text = JSON.stringify(data ?? null);
      // Owner decision 2026-12-15: a former member keeps their own pair's history with the owner (the shared bill
      // they owed a share of), so that pair read may name the bill; nothing else of the Space may appear in it.
      const pairHistory = attacker === removed && signature.startsWith("households_get_settlement_calculation_v3");
      const secrets = pairHistory ? [privateRow.id, secret, invite.token] : [shared.id, privateRow.id, secret, String(marker), invite.token];
      const leaked = secrets.some((value) => text.includes(value));
      outcomes.push({ attacker: label, signature, refused: Boolean(error), leaked });
      assert(!leaked, `${label} read the Space through ${signature}: ${text.slice(0, 300)}`);
    }
  }
  console.log("Space-taking functions executable by authenticated, attacked as stranger and removed member:",
    JSON.stringify(outcomes.filter(({ refused }) => !refused), null, 2));
  assert.equal(await state(), baseline, "no entry point changed the Space");

  // The same strangers through the tables: nothing of the Space is readable.
  for (const attacker of [stranger, removed]) {
    for (const table of ["households", "household_members", "invites", "expense_split_groups", "household_settlement_events",
      "household_settlement_event_allocations_v2", "notification_events", "accounts"]) {
      const rows = unwrap(await attacker.client.from(table).select("*").eq(table === "households" || table === "accounts" ? "id" : "household_id",
        table === "accounts" ? wallet.id : householdId).limit(5).then((reply) => reply.error ? { data: [], error: null } : reply));
      assert.deepEqual(rows, [], `${table} is readable by someone outside the Space`);
    }
    const expenses = unwrap(await attacker.client.from("expenses").select("id,raw_text").eq("household_id", householdId));
    assert.deepEqual(expenses.filter(({ id }) => id !== shared.id), [], "no other row of the Space is visible");
  }
  // Wallet effects of the Space stay invisible to them, including through the Edge reads.
  await refused(stranger, "list-wallets", { householdId, currency }, 403);
  await refused(removed, "households-summary", { household_id: householdId, currency }, 403);
  await refused(stranger, "households-summary", { household_id: householdId, currency }, 403);
});

test("regression: a former member no longer reads, changes or deletes the Space rows they created; their Personal rows are untouched", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const former = await actor();
  const householdId = await space(owner, [{ who: former }]);
  const shared = await saveShared(former, householdId, 4000, {
    customSplits: { splitType: "equal", memberSplits: [owner, former].map(({ id }) => ({ userId: id })) },
  });
  const personal = (await ok(former, "save-expense", {
    amount: 5, category: "groceries", currency, date: today, accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  const month = `${today.slice(0, 8)}01`;
  const plan = unwrap(await former.client.rpc("save_pockets_month_v1", {
    p_user_id: former.id, p_scope: "household", p_household_id: householdId, p_period_month: month, p_currency: currency,
    p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: { totalBudgetCents: 20_000, pockets: [{ id: "optimistic-1", name: "Food", budgetAmountCents: 20_000, categories: ["groceries"] }] },
  }));
  assert.equal(plan.success, true, JSON.stringify(plan));
  const ids = async (who, table) => unwrap(await who.client.from(table).select("id").eq("household_id", householdId)).map(({ id }) => id);
  const stored = () => sqlJson(`select
    (select jsonb_agg(to_jsonb(e) order by e.id) from public.expenses e where e.household_id = ${literal(householdId)}) as expenses,
    (select jsonb_agg(to_jsonb(b) order by b.id) from public.budgets b where b.household_id = ${literal(householdId)}) as budgets,
    (select jsonb_agg(to_jsonb(p) order by p.id) from public.budget_envelopes p where p.household_id = ${literal(householdId)}) as pockets,
    (select jsonb_agg(l.category order by l.category) from public.envelope_category_links l join public.budget_envelopes p on p.id = l.envelope_id
      where p.household_id = ${literal(householdId)}) as links`);
  const tables = ["expenses", "budgets", "budget_envelopes"];
  const visible = {};
  for (const table of tables) {
    visible[table] = await ids(former, table);
    assert(visible[table].length > 0, `${table}: a member reads their Space rows`);
  }
  const state = await stored();

  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", former.id));
  const writes = { expenses: { amount_cents: 1 }, budgets: { total_budget_cents: 1 }, budget_envelopes: { budget_amount_cents: 1 } };
  for (const table of tables) {
    assert.deepEqual(await ids(former, table), [], `${table}: nothing readable`);
    for (const id of visible[table]) {
      assert(refusedWrite(await former.client.from(table).update(writes[table]).eq("id", id).select("id")), `${table} update`);
      assert(refusedWrite(await former.client.from(table).delete().eq("id", id).select("id")), `${table} delete`);
    }
  }
  const [envelope] = visible.budget_envelopes;
  assert.deepEqual(unwrap(await former.client.from("envelope_category_links").select("category").eq("envelope_id", envelope)), []);
  assert(refusedWrite(await former.client.from("envelope_category_links").delete().eq("envelope_id", envelope).select("category")));
  // The delete function runs with owner rights, so it asks for the membership itself (`20261228060000`).
  const removal = unwrap(await former.client.rpc("delete_pocket_envelope_with_allocations", {
    p_envelope_id: envelope, p_budget_id: visible.budgets[0], p_period_month: month, p_sibling_allocations: [],
  }));
  assert.deepEqual([removal.success, removal.code], [false, "UNAUTHORIZED"], JSON.stringify(removal));
  assert.deepEqual(await stored(), state, "the Space is unchanged");

  // The debt stays readable for the pair, and Personal rows work as before.
  assert.equal((await calculation(former, householdId, owner)).net_cents, -2000);
  assert.deepEqual(unwrap(await former.client.from("expenses").select("id").eq("id", personal.id)), [{ id: personal.id }]);
  assert.equal(unwrap(await former.client.from("expenses").update({ amount_cents: 600 }).eq("id", personal.id).select("id")).length, 1);
  // The remaining member still sees and edits the Space.
  for (const table of tables) assert.deepEqual((await ids(owner, table)).sort(), [...visible[table]].sort());
  assert.equal((await ids(owner, "expenses")).includes(shared.id), true);
});
