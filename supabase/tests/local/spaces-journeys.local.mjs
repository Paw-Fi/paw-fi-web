import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, ok, refused, sqlJson, unwrap } from "./edge-http.mjs";

// Multi-member Shared Space journeys: membership and roles, split types,
// settlements, edits after payment, privacy and member removal. Every
// financial write goes through the same Edge Functions and RPCs the apps use;
// `sqlJson` only reads rows no single member may see.

const today = new Date().toISOString().slice(0, 10);
const currency = "EUR";

async function space(owner, joiners, name = "Synthetic journey Space") {
  const household = unwrap(await owner.client.from("households").insert({
    name, owner_id: owner.id, currency,
  }).select("id").single());
  for (const { who, role = "member" } of joiners) {
    const invite = await ok(owner, "households-create-invite", { household_id: household.id, invited_role: role });
    assert.equal((await ok(who, "households-accept-invite", { token: invite.token })).success, true);
  }
  return household.id;
}

async function spaceWallet(owner, householdId, openingBalanceCents = 10_000) {
  return (await ok(owner, "save-wallet", {
    name: "Synthetic Space wallet", currency, openingBalanceCents, householdId,
  })).data;
}

async function walletBalance(viewer, householdId, walletId) {
  const { data } = await ok(viewer, "list-wallets", { householdId, currency });
  const row = data.find(({ id }) => id === walletId);
  assert(row, "the Space wallet is listed");
  return row.current_balance_cents;
}

async function saveShared(who, householdId, cents, extra = {}) {
  const { data } = await ok(who, "save-expense", {
    amount: cents / 100, category: "groceries", currency, date: today, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId, ...extra,
  });
  assert.equal(data.amount_cents, cents);
  return data;
}

// The first split of an expense stored without one, equal among `people`.
const firstSplit = (expense, householdId, payer, people) => ({
  expenseId: expense.id, householdId, updates: {}, payerUserId: payer.id,
  customSplits: { splitType: "equal", memberSplits: people.map(({ id }) => ({ userId: id })) },
});

const calculation = async (viewer, householdId, other) => unwrap(await viewer.client.rpc(
  "households_get_settlement_calculation_v3",
  { p_household_id: householdId, p_member_user_id: other.id, p_currency: currency },
));

async function settle(viewer, householdId, other, mode, cents, { token, mutationId = randomUUID() } = {}) {
  const snapshotToken = token ?? (await calculation(viewer, householdId, other)).snapshot_token;
  const request = {
    p_household_id: householdId, p_member_user_id: other.id, p_currency: currency, p_mode: mode,
    p_amount_cents: cents, p_expected_snapshot_token: snapshotToken, p_client_mutation_id: mutationId,
  };
  return { request, result: await viewer.client.rpc("households_settle_amount_and_notify_v2", request) };
}

const splitLines = (expenseId) => sqlJson(`select l.user_id, l.amount_cents::int as cents, g.payer_user_id, g.split_type::text as split_type
  from public.expense_split_lines l join public.expense_split_groups g on g.id = l.split_group_id
  where g.expense_id = ${literal(expenseId)} order by l.user_id`);

const settlementHistory = (householdId) => sqlJson(`select e.id, e.actor_user_id, e.payer_user_id, e.participant_user_id,
  e.amount_cents::int as cents, coalesce(sum(a.allocated_amount_cents), 0)::int as allocated
  from public.household_settlement_events e
  left join public.household_settlement_event_allocations_v2 a on a.settlement_event_id = e.id
  where e.household_id = ${literal(householdId)} group by e.id order by e.created_at, e.id`);

const pairEvents = async (viewer, householdId) => unwrap(await viewer.client.from("household_settlement_events")
  .select("id,amount_cents,payer_user_id,participant_user_id").eq("household_id", householdId).order("created_at"));

const summary = (viewer, householdId) => ok(viewer, "households-summary", {
  household_id: householdId, currency, start_date: today, end_date: today,
});

// Net from `viewer`'s side: positive means `viewer` owes `other`.
function expectedNet(lines, viewer, other) {
  return lines.reduce((sum, { user_id, cents, payer_user_id }) => {
    if (payer_user_id === other.id && user_id === viewer.id) return sum + cents;
    if (payer_user_id === viewer.id && user_id === other.id) return sum - cents;
    return sum;
  }, 0);
}

async function assertPairAgreement(householdId, left, right, expected, message) {
  const [fromLeft, fromRight] = await Promise.all([
    calculation(left, householdId, right), calculation(right, householdId, left),
  ]);
  assert.equal(fromLeft.net_cents, expected, `${message}: left side`);
  assert.equal(fromRight.net_cents, 0 - expected || 0, `${message}: right side`);
}

const memberIds = async (viewer, householdId) =>
  unwrap(await viewer.client.from("household_members").select("user_id,role").eq("household_id", householdId))
    .map(({ user_id, role }) => `${user_id}:${role}`).sort();

test("regression: Space roles: only owners and admins change roles, and nobody mints an owner, rewrites a membership or takes over the Space", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await space(owner, [{ who: admin, role: "admin" }, { who: member }]);
  const roster = [`${owner.id}:owner`, `${admin.id}:admin`, `${member.id}:member`].sort();
  assert.deepEqual(await memberIds(member, householdId), roster);
  assert.deepEqual(await memberIds(outsider, householdId), [], "an outsider sees no membership");
  const membership = async (userId) => unwrap(await owner.client.from("household_members").select("id")
    .eq("household_id", householdId).eq("user_id", userId).single()).id;
  const memberRow = await membership(member.id);
  const ownerRow = await membership(owner.id);
  const setRole = (who, rowId, role) => who.client.from("household_members").update({ role }).eq("id", rowId).select("role");

  // A plain member changes nobody's role, including their own.
  assert.deepEqual(unwrap(await setRole(member, memberRow, "admin")), []);
  assert.deepEqual(unwrap(await setRole(member, await membership(admin.id), "member")), []);
  // An admin manages plain members but never the owner's membership; a member
  // promoted to admin is demoted only by the owner (20261222164000).
  assert.deepEqual(unwrap(await setRole(admin, memberRow, "admin")), [{ role: "admin" }]);
  assert.equal((await setRole(admin, memberRow, "member")).error?.code, "42501");
  assert.deepEqual(unwrap(await setRole(owner, memberRow, "member")), [{ role: "member" }]);
  assert.deepEqual(unwrap(await setRole(admin, ownerRow, "member")), []);
  assert.deepEqual(await memberIds(owner, householdId), roster);

  // Ownership is households.owner_id; no admin can mint a second owner role,
  // hand a membership to someone who never accepted an invite, or take the Space.
  const minted = await setRole(admin, memberRow, "owner");
  const reassigned = await admin.client.from("household_members").update({ user_id: outsider.id }).eq("id", memberRow).select("user_id");
  const moved = await admin.client.from("household_members").update({ household_id: randomUUID() }).eq("id", memberRow).select("household_id");
  const takeover = await admin.client.from("households").update({ owner_id: admin.id }).eq("id", householdId).select("owner_id");
  const handedOver = await owner.client.from("households").update({ owner_id: outsider.id }).eq("id", householdId).select("owner_id");
  assert.deepEqual({
    mintedOwnerRole: minted.data, reassignedMembership: reassigned.data, movedMembership: moved.data,
    adminTookOwnership: takeover.data, ownerHandedToOutsider: handedOver.data,
  }, {
    mintedOwnerRole: null, reassignedMembership: null, movedMembership: null,
    adminTookOwnership: null, ownerHandedToOutsider: null,
  }, "each escalation is refused with an error");
  assert.equal(minted.error?.code, "42501");
  assert.equal(reassigned.error?.code, "42501");
  assert.equal(takeover.error?.code, "42501");
  assert.deepEqual(await memberIds(owner, householdId), roster);
  assert.deepEqual(unwrap(await owner.client.from("households").select("owner_id").eq("id", householdId)), [{ owner_id: owner.id }]);
  await refused(outsider, "households-summary", { household_id: householdId, currency }, 403);

  // Space settings stay editable by admins; nobody else changes them.
  assert.deepEqual(unwrap(await admin.client.from("households").update({ name: "Synthetic renamed Space" })
    .eq("id", householdId).select("name")), [{ name: "Synthetic renamed Space" }]);
  assert.deepEqual(unwrap(await member.client.from("households").update({ name: "Hijacked" }).eq("id", householdId).select("name")), []);
  assert.deepEqual(unwrap(await outsider.client.from("households").update({ name: "Hijacked" }).eq("id", householdId).select("name")), []);

  // Only the owner removes members and deletes the Space; the owner cannot leave.
  assert.deepEqual(unwrap(await admin.client.from("household_members").delete().eq("id", memberRow).select("user_id")), []);
  const adminDelete = await admin.client.rpc("delete_household", { p_household_id: householdId });
  assert.equal(adminDelete.error?.code, "42501");
  assert.deepEqual(unwrap(await owner.client.from("household_members").delete().eq("id", ownerRow).select("user_id")), []);
  assert.deepEqual(unwrap(await owner.client.from("household_members").delete().eq("id", memberRow).select("user_id")),
    [{ user_id: member.id }]);
  // An admin may leave on their own.
  assert.deepEqual(unwrap(await admin.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", admin.id).select("user_id")), [{ user_id: admin.id }]);
  assert.deepEqual(await memberIds(owner, householdId), [`${owner.id}:owner`]);
  assert.deepEqual(await memberIds(member, householdId), []);
});

test("regression: Space roles: an admin promotes and demotes plain members only; changing an admin, including oneself, is for the owner, and leaving still works", { timeout: 240_000 }, async () => {
  // Owner decision 2026-12-22 (20261222164000).
  const owner = await actor();
  const adminA = await actor();
  const adminB = await actor();
  const member = await actor();
  const other = await actor();
  const householdId = await space(owner, [
    { who: adminA }, { who: adminB, role: "admin" }, { who: member }, { who: other },
  ]);
  // Exactly the update both apps send, by membership; the stored role is read separately.
  const roleOf = async (who) => (await sqlJson(`select role from public.household_members
    where household_id = ${literal(householdId)} and user_id = ${literal(who.id)}`))[0]?.role;
  const setRole = async (who, target, role) => {
    const reply = await who.client.from("household_members").update({ role })
      .eq("household_id", householdId).eq("user_id", target.id).select("role");
    return { rows: reply.data?.map((row) => row.role) ?? null, code: reply.error?.code, message: reply.error?.message, stored: await roleOf(target) };
  };
  const changed = (role) => ({ rows: [role], code: undefined, message: undefined, stored: role });
  const unseen = (stored) => ({ rows: [], code: undefined, message: undefined, stored });
  const denied = (stored, message = "household_admin_role_change_requires_owner") =>
    ({ rows: null, code: "42501", message, stored });

  // (a) The owner promotes, demotes and promotes again.
  assert.deepEqual(await setRole(owner, adminA, "admin"), changed("admin"));
  assert.deepEqual(await setRole(owner, adminB, "member"), changed("member"));
  assert.deepEqual(await setRole(owner, adminB, "admin"), changed("admin"));
  // (b) An admin promotes a plain member; from then on only the owner demotes them.
  assert.deepEqual(await setRole(adminA, other, "admin"), changed("admin"));
  assert.deepEqual(await setRole(adminA, other, "member"), denied("admin"));
  assert.deepEqual(await setRole(owner, other, "member"), changed("member"));
  assert.deepEqual(await setRole(adminA, other, "member"), changed("member"), "a plain member stays manageable");
  // (c) An admin changes no admin, not themselves, not the owner, and grants no ownership.
  assert.deepEqual(await setRole(adminA, adminB, "member"), denied("admin"));
  assert.deepEqual(await setRole(adminA, adminA, "member"), denied("admin"));
  assert.deepEqual(await setRole(adminA, owner, "member"), unseen("owner"));
  assert.deepEqual(await setRole(adminA, other, "owner"), denied("member", "household_owner_role_is_reserved"));
  // One request over several memberships is refused as a whole.
  const bulk = await adminA.client.from("household_members").update({ role: "member" })
    .eq("household_id", householdId).neq("user_id", owner.id).select("role");
  assert.equal(bulk.error?.code, "42501");
  assert.deepEqual([await roleOf(adminA), await roleOf(adminB)], ["admin", "admin"]);
  // (d) A plain member changes nobody.
  for (const [target, role] of [[other, "admin"], [adminB, "member"], [owner, "member"], [member, "admin"]]) {
    assert.deepEqual(await setRole(member, target, role), unseen(await roleOf(target)));
  }
  // (e) The owner may repeat a role.
  assert.deepEqual(await setRole(owner, adminB, "admin"), changed("admin"));

  // An admin still leaves on their own; the owner still removes an admin.
  const removed = (who, target) => who.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", target.id).select("user_id");
  assert.deepEqual(unwrap(await removed(adminA, adminB)), [], "an admin removes nobody else");
  assert.deepEqual(unwrap(await removed(adminA, adminA)), [{ user_id: adminA.id }]);
  assert.deepEqual(unwrap(await removed(owner, adminB)), [{ user_id: adminB.id }]);
  assert.deepEqual(await memberIds(owner, householdId),
    [`${owner.id}:owner`, `${member.id}:member`, `${other.id}:member`].sort());
});

test("regression: equal, amount, percentage and shares splits assign every cent and three members agree on every pair balance", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const first = await actor();
  const second = await actor();
  const people = [owner, first, second];
  const householdId = await space(owner, [{ who: first }, { who: second }]);
  const sortedIds = people.map(({ id }) => id).sort();

  const equal = await saveShared(owner, householdId, 1000, {
    customSplits: { splitType: "equal", memberSplits: people.map(({ id }) => ({ userId: id })) },
  });
  const amount = await saveShared(first, householdId, 1001, {
    customSplits: { splitType: "amount", memberSplits: [
      { userId: owner.id, amount: 2 }, { userId: first.id, amount: 5.01 }, { userId: second.id, amount: 3 },
    ] },
  });
  // Recorded by the owner but paid by the second member.
  const percentage = await saveShared(owner, householdId, 1001, {
    payerUserId: second.id,
    customSplits: { splitType: "percentage", memberSplits: [
      { userId: owner.id, percentage: 50 }, { userId: first.id, percentage: 30 }, { userId: second.id, percentage: 20 },
    ] },
  });
  const shares = await saveShared(second, householdId, 1000, {
    customSplits: { splitType: "shares", memberSplits: [
      { userId: owner.id, shares: 1 }, { userId: first.id, shares: 2 }, { userId: second.id, shares: 3 },
    ] },
  });

  const expected = [
    // The cent left over by an equal split goes to the first participant by id.
    [equal, "equal", owner, Object.fromEntries(sortedIds.map((id, index) => [id, index === 0 ? 334 : 333]))],
    [amount, "amount", first, { [owner.id]: 200, [first.id]: 501, [second.id]: 300 }],
    // Largest fractional remainder wins the cent: 500.5 -> 501, 300.3 -> 300, 200.2 -> 200.
    [percentage, "percentage", second, { [owner.id]: 501, [first.id]: 300, [second.id]: 200 }],
    // 166.67 -> 167, 333.33 -> 333, 500.
    [shares, "shares", second, { [owner.id]: 167, [first.id]: 333, [second.id]: 500 }],
  ];
  const allLines = [];
  for (const [expense, splitType, payer, cents] of expected) {
    const lines = await splitLines(expense.id);
    assert.deepEqual(lines.map(({ user_id, cents: share }) => [user_id, share]),
      Object.entries(cents).sort(([a], [b]) => a.localeCompare(b)), `${splitType} shares`);
    assert(lines.every((line) => line.payer_user_id === payer.id && line.split_type === splitType), `${splitType} payer and type`);
    assert.equal(lines.reduce((sum, line) => sum + line.cents, 0), expense.amount_cents, `${splitType} assigns every cent`);
    allLines.push(...lines);
  }

  // Every member reads the same four full transactions and the same shares.
  for (const viewer of people) {
    const visible = unwrap(await viewer.client.from("expenses").select("id,amount_cents").eq("household_id", householdId));
    assert.equal(visible.length, 4);
    const groups = unwrap(await viewer.client.from("expense_split_groups").select("id").eq("household_id", householdId));
    assert.equal(groups.length, 4);
    const visibleLines = unwrap(await viewer.client.from("expense_split_lines").select("user_id,amount_cents")
      .in("split_group_id", groups.map(({ id }) => id)));
    assert.equal(visibleLines.reduce((sum, { amount_cents }) => sum + Number(amount_cents), 0), 4002,
      "members of a full split see every line");
  }

  for (const [left, right] of [[owner, first], [owner, second], [first, second]]) {
    await assertPairAgreement(householdId, left, right, expectedNet(allLines, left, right), "pair before settling");
  }
  const pairwise = unwrap(await first.client.rpc("households_get_pairwise_settlement_balances_v2", {
    p_household_id: householdId, p_currency: currency,
  }));
  assert.deepEqual(pairwise.map(({ other_user_id, net_cents }) => [other_user_id, Number(net_cents)]).sort(),
    [[owner.id, expectedNet(allLines, first, owner)], [second.id, expectedNet(allLines, first, second)]].sort());

  const expectedBalances = Object.fromEntries(people.map((person) => [person.id,
    -people.filter((other) => other !== person).reduce((sum, other) => sum + expectedNet(allLines, person, other), 0)]));
  for (const viewer of people) {
    const view = await summary(viewer, householdId);
    assert.equal(view.totals.total_expenses_cents, 4002);
    assert.equal(view.totals.split_count, 4);
    assert.deepEqual(view.balances, expectedBalances, "households-summary agrees with the pair calculations");
  }

  // Express netting between two members clears only their pair.
  const firstToSecond = expectedNet(allLines, first, second);
  assert.notEqual(firstToSecond, 0);
  const { result } = await settle(first, householdId, second, "both", Math.abs(firstToSecond));
  assert.equal(unwrap(result).status, "applied");
  assert.equal(unwrap(result).cleared_pair_balance, true);
  await assertPairAgreement(householdId, first, second, 0, "netted pair");
  await assertPairAgreement(householdId, owner, first, expectedNet(allLines, owner, first), "other pair unchanged");
  await assertPairAgreement(householdId, owner, second, expectedNet(allLines, owner, second), "other pair unchanged");
});

test("regression: only the people in a split hear about a shared expense, with their stored share, also when it is deleted right after the answer", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const third = await actor();
  const householdId = await space(owner, [{ who: member }, { who: third }]);
  const names = new Map([[member.id, "member"], [third.id, "third"], [owner.id, "owner"]]);
  // As the apps send it: everyone in the Space, the others with nothing.
  const paidFor = (who, cents) => ({ splitType: "amount",
    memberSplits: [owner, member, third].map(({ id }) => ({ userId: id, amount: id === who.id ? cents / 100 : 0 })) });
  // Told in the background: poll until as many messages are there.
  const messages = async (count) => {
    let rows = [];
    for (let attempt = 0; attempt < 60 && rows.length < count; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 250));
      rows = await sqlJson(`select user_id, event_type, payload from public.notification_events
        where household_id = ${literal(householdId)} and event_type in ('expense_added', 'expense_edited', 'expense_deleted')`);
    }
    return rows.map(({ user_id, event_type, payload }) =>
      [event_type, titles.get(payload.expense_id), names.get(user_id), payload.recipient_split?.share_cents ?? null].join(" ")).sort();
  };

  const dinner = await saveShared(owner, householdId, 1000, { customSplits: paidFor(member, 1000) });
  const titles = new Map([[dinner.id, "dinner"]]);
  const saved = await ok(owner, "save-transactions-batch", {
    householdId,
    transactions: [[member, 700], [third, 900]].map(([who, cents]) => ({
      type: "expense", amount: cents / 100, currency, category: "groceries", categoryAlreadyResolved: true, date: today,
      description: "Synthetic item", accountId: null, customSplits: paidFor(who, cents),
    })),
  });
  for (const { id, index } of saved.results) titles.set(id, ["lunch", "taxi"][index]);
  const added = ["expense_added dinner member 1000", "expense_added lunch member 700", "expense_added taxi third 900"];
  assert.deepEqual(await messages(3), added);

  // The third member takes over the dinner: both hear about that change.
  await ok(owner, "update-expense", {
    expenseId: dinner.id, updates: {}, reSplitRequested: true, splitUpdate: paidFor(third, 1000),
  });
  const edited = ["expense_edited dinner member ", "expense_edited dinner third "];
  assert.deepEqual(await messages(5), [...added, ...edited]);

  const mistake = await saveShared(owner, householdId, 500, { customSplits: paidFor(member, 500) });
  titles.set(mistake.id, "mistake");
  await ok(owner, "delete-expense", { expenseId: mistake.id });
  assert.deepEqual(await messages(7), [...added, "expense_added mistake member 500", "expense_deleted mistake member ", ...edited].sort());
});

test("regression: partial, full, replayed, reused and stale settlements keep both members' balances, history and notifications in step", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const third = await actor();
  const householdId = await space(owner, [{ who: member }, { who: third }]);
  const wallet = await spaceWallet(owner, householdId);
  const expense = await saveShared(owner, householdId, 1200, {
    accountId: wallet.id,
    customSplits: { splitType: "amount", memberSplits: [
      { userId: owner.id, amount: 4 }, { userId: member.id, amount: 5 }, { userId: third.id, amount: 3 },
    ] },
  });
  for (const viewer of [owner, member, third]) {
    assert.equal(await walletBalance(viewer, householdId, wallet.id), 8800, "every member sees the shared wallet effect");
  }
  const opening = await calculation(member, householdId, owner);
  assert.equal(opening.net_cents, 500);
  assert.deepEqual(opening.rows.map(({ expense_id, total_amount_cents, remaining_amount_cents }) =>
    [expense_id, Number(total_amount_cents), Number(remaining_amount_cents)]), [[expense.id, 1200, 500]]);
  await assertPairAgreement(householdId, member, owner, 500, "opening");

  // A partial payment by the member.
  const firstKey = randomUUID();
  const partial = await settle(member, householdId, owner, "to_member", 200, { token: opening.snapshot_token, mutationId: firstKey });
  const applied = unwrap(partial.result);
  assert.equal(applied.status, "applied");
  assert.equal(applied.applied_amount_cents, 200);
  assert.equal(applied.pair_balance_after_cents, 300);
  assert.equal(applied.result_snapshot_token, (await calculation(member, householdId, owner)).snapshot_token);
  await assertPairAgreement(householdId, member, owner, 300, "after the partial payment");

  // The same request replays its stored result; changing it under the same key is refused.
  assert.deepEqual(unwrap(await member.client.rpc("households_settle_amount_and_notify_v2", partial.request)), { ...applied, replayed: true });
  const reused = await member.client.rpc("households_settle_amount_and_notify_v2", { ...partial.request, p_amount_cents: 100 });
  assert.match(reused.error?.message ?? "", /settlement_idempotency_key_reused/);
  // A token read before the payment, too much, the wrong direction or nothing are all no-ops.
  const stale = unwrap((await settle(member, householdId, owner, "to_member", 100, { token: opening.snapshot_token })).result);
  assert.deepEqual([stale.status, stale.reason, stale.applied_amount_cents, stale.current_net_cents], ["snapshot_conflict", "snapshot_changed", 0, 300]);
  const tooMuch = unwrap((await settle(member, householdId, owner, "to_member", 301)).result);
  assert.deepEqual([tooMuch.status, tooMuch.reason, tooMuch.applied_amount_cents], ["snapshot_conflict", "amount_exceeds_balance", 0]);
  const wrongWay = unwrap((await settle(member, householdId, owner, "from_member", 100)).result);
  assert.deepEqual([wrongWay.status, wrongWay.applied_amount_cents], ["nothing_to_settle", 0]);
  const nothing = (await settle(member, householdId, owner, "to_member", 0)).result;
  assert.match(nothing.error?.message ?? "", /p_amount_cents must be > 0/);
  assert.equal((await settlementHistory(householdId)).length, 1, "only the applied payment was recorded");
  await assertPairAgreement(householdId, member, owner, 300, "after refused attempts");

  // The owner records the member's remaining payment from their side.
  const rest = unwrap((await settle(owner, householdId, member, "from_member", 300)).result);
  assert.deepEqual([rest.status, rest.applied_amount_cents, rest.cleared_pair_balance], ["applied", 300, true]);
  await assertPairAgreement(householdId, member, owner, 0, "after the full payment");
  await assertPairAgreement(householdId, third, owner, 300, "the third member's pair is untouched");

  const history = await settlementHistory(householdId);
  assert.deepEqual(history.map(({ actor_user_id, payer_user_id, participant_user_id, cents, allocated }) =>
    [actor_user_id, payer_user_id, participant_user_id, cents, allocated]),
  [[member.id, owner.id, member.id, 200, 200], [owner.id, owner.id, member.id, 300, 300]]);
  const allocations = await sqlJson(`select expense_id, sum(allocated_amount_cents)::int as cents
    from public.household_settlement_event_allocations_v2 where household_id = ${literal(householdId)} group by expense_id`);
  assert.deepEqual(allocations, [{ expense_id: expense.id, cents: 500 }]);
  // The pair reads its history; the third member reads none of it.
  assert.deepEqual((await pairEvents(owner, householdId)).map(({ id }) => id), history.map(({ id }) => id));
  assert.deepEqual((await pairEvents(member, householdId)).map(({ id }) => id), history.map(({ id }) => id));
  assert.deepEqual(await pairEvents(third, householdId), []);
  const settledNotices = async (viewer) => unwrap(await viewer.client.from("notification_events").select("user_id,payload")
    .eq("household_id", householdId).eq("event_type", "split_settled"))
    .map(({ user_id, payload }) => [user_id, payload.from_user_id, payload.amount_cents]);
  assert.deepEqual(await settledNotices(owner), [[owner.id, member.id, 200]]);
  assert.deepEqual(await settledNotices(member), [[member.id, owner.id, 300]]);
  assert.deepEqual(await settledNotices(third), []);

  // Payments never move wallet money, and every member's summary reflects them.
  assert.equal(await walletBalance(member, householdId, wallet.id), 8800);
  for (const viewer of [owner, member, third]) {
    assert.deepEqual((await summary(viewer, householdId)).balances, { [owner.id]: 300, [member.id]: 0, [third.id]: -300 });
  }

  // A new expense after a cleared pair starts a fresh balance in the other direction.
  await saveShared(member, householdId, 600, {
    customSplits: { splitType: "amount", memberSplits: [
      { userId: owner.id, amount: 3 }, { userId: member.id, amount: 3 }, { userId: third.id, amount: 0 },
    ] },
  });
  await assertPairAgreement(householdId, member, owner, -300, "new cycle");
  await assertPairAgreement(householdId, third, member, 0, "a zero share owes nothing");
});

test("regression: a shared personal expense can be re-split before payment; after payment it is frozen, still editable in non-financial fields, and cannot be deleted by any path", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await space(owner, [{ who: member }]);
  const wallet = await spaceWallet(owner, householdId);
  const { data: personal } = await ok(owner, "save-expense", {
    amount: 10, category: "groceries", currency, date: today, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  });
  assert.equal(personal.household_id, null);
  assert.deepEqual(unwrap(await member.client.from("expenses").select("id").eq("id", personal.id)), []);

  // Sharing it into the Space applies the Space's default equal split.
  await ok(owner, "update-expense", { expenseId: personal.id, updates: { household_id: householdId, account_id: wallet.id } });
  const shared = () => sqlJson(`select household_id, account_id, amount_cents::int as cents, category, deleted_at is not null as deleted
    from public.expenses where id = ${literal(personal.id)}`);
  assert.deepEqual(await shared(), [{ household_id: householdId, account_id: wallet.id, cents: 1000, category: "groceries", deleted: false }]);
  assert.deepEqual((await splitLines(personal.id)).map(({ cents }) => cents), [500, 500]);
  assert.deepEqual(unwrap(await member.client.from("expenses").select("id").eq("id", personal.id)), [{ id: personal.id }]);
  assert.equal(await walletBalance(member, householdId, wallet.id), 9000);
  await assertPairAgreement(householdId, member, owner, 500, "shared");

  // Before any payment the split can change, and both members follow it.
  await ok(owner, "update-expense", {
    expenseId: personal.id, updates: {}, reSplitRequested: true,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 3 }, { userId: member.id, amount: 7 }] },
  });
  const resplit = await splitLines(personal.id);
  assert.deepEqual(resplit.map(({ user_id, cents }) => [user_id, cents]).sort(), [[owner.id, 300], [member.id, 700]].sort());
  await assertPairAgreement(householdId, member, owner, 700, "re-split");
  await ok(owner, "update-expense", { expenseId: personal.id, updates: { amount_cents: 1200 } });
  const resized = await splitLines(personal.id);
  assert.equal(resized.reduce((sum, { cents }) => sum + cents, 0), 1200, "a new amount is fully re-allocated");
  const memberShare = resized.find(({ user_id }) => user_id === member.id).cents;
  await assertPairAgreement(householdId, member, owner, memberShare, "resized");
  assert.equal(await walletBalance(owner, householdId, wallet.id), 8800);

  // A partial payment freezes the split.
  assert.equal(unwrap((await settle(member, householdId, owner, "to_member", 100)).result).status, "applied");
  const frozen = await splitLines(personal.id);
  const attempts = [
    ["amount change", { expenseId: personal.id, updates: { amount_cents: 1500 } }],
    ["re-split", { expenseId: personal.id, updates: {}, reSplitRequested: true,
      splitUpdate: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 6 }, { userId: member.id, amount: 6 }] } }],
    ["move to Personal", { expenseId: personal.id, updates: { household_id: null, account_id: null } }],
  ];
  for (const [label, body] of attempts) {
    const reply = await call(owner, "update-expense", body);
    // Only a 400 VALIDATION_ERROR stops Mobile and Desktop outbox retries.
    assert.equal(reply.status, 400, `${label}: ${reply.text}`);
    assert.equal(reply.body?.code, "VALIDATION_ERROR", label);
  }
  assert.deepEqual(await splitLines(personal.id), frozen);
  assert.deepEqual((await shared())[0], { household_id: householdId, account_id: wallet.id, cents: 1200, category: "groceries", deleted: false });
  await assertPairAgreement(householdId, member, owner, memberShare - 100, "frozen");

  // Fields that do not change who owes what still save.
  await ok(owner, "update-expense", { expenseId: personal.id, updates: { category: "dining" } });
  assert.deepEqual(unwrap(await member.client.from("expenses").select("category").eq("id", personal.id)), [{ category: "dining" }]);
  assert.deepEqual(await splitLines(personal.id), frozen);
  await assertPairAgreement(householdId, member, owner, memberShare - 100, "after a category edit");

  // A settled expense cannot be deleted (owner decision 2026-12-15): every
  // deletion path is refused with a final 422 and nothing changes anywhere.
  const paid = await settlementHistory(householdId);
  const summaryBefore = (await summary(member, householdId)).totals.total_expenses_cents;
  const syncPull = async (viewer, cursor = 0) => unwrap(await viewer.client.rpc("mobile_sync_pull_v1", {
    p_user_id: viewer.id, p_cursor: cursor, p_verify: true,
  }));
  const { horizon } = await syncPull(member);
  const unsettled = await saveShared(owner, householdId, 400, { accountId: wallet.id });
  for (const body of [{ expenseId: personal.id }, { expenseIds: `${unsettled.id},${personal.id}` }]) {
    const reply = await refused(owner, "delete-expense", body, 422);
    assert.equal(reply.code, "SETTLED_EXPENSE_LOCKED");
    assert.deepEqual(reply.settledExpenseIds, [personal.id]);
    assert.match(reply.error, /settlement/);
  }
  // Direct client writes hit the database guard.
  const hardDelete = await owner.client.from("expenses").delete().eq("id", personal.id).select("id");
  assert.equal(hardDelete.error?.message, "SETTLED_EXPENSE_LOCKED");
  const softDelete = await owner.client.from("expenses").update({ deleted_at: new Date().toISOString(), deleted_reason: "user_deleted" })
    .eq("id", personal.id).select("id");
  assert.equal(softDelete.error?.message, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual(await shared(), [{ household_id: householdId, account_id: wallet.id, cents: 1200, category: "dining", deleted: false }]);
  assert.deepEqual(await sqlJson(`select deleted_at is null as active from public.expenses where id = ${literal(unsettled.id)}`),
    [{ active: true }], "a batch naming a settled expense deletes nothing");
  assert.deepEqual(await settlementHistory(householdId), paid);
  assert.deepEqual(await splitLines(personal.id), frozen);
  assert.equal(await walletBalance(member, householdId, wallet.id), 8800 - 400);
  assert.equal((await summary(member, householdId)).totals.total_expenses_cents, summaryBefore + 400);
  await assertPairAgreement(householdId, member, owner, memberShare - 100 + 200, "unchanged by refused deletions");
  assert.equal((await syncPull(member, horizon)).removedTransactionIds.includes(personal.id), false, "no tombstone is synced");

  // An unsettled expense in the same Space still deletes.
  assert.equal((await ok(owner, "delete-expense", { expenseId: unsettled.id })).deletedCount, 1);
  await assertPairAgreement(householdId, member, owner, memberShare - 100, "after deleting the unsettled expense");
});

test("regression: a Space wallet holding a settled shared expense cannot be deleted; an unsettled wallet still can", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await space(owner, [{ who: member }]);
  const settledWallet = await spaceWallet(owner, householdId);
  // The Space default: deleting a default wallet is allowed, so only the
  // settlement lock refuses this one.
  assert.equal(settledWallet.is_default, true);
  const plainWallet = await spaceWallet(owner, householdId, 5_000);
  const settled = await saveShared(owner, householdId, 1000, { accountId: settledWallet.id });
  assert.equal(unwrap((await settle(member, householdId, owner, "to_member", 200)).result).status, "applied");
  // Saved after the payment, so no payment is allocated to it.
  const unsettled = await saveShared(owner, householdId, 400, { accountId: plainWallet.id });

  const lines = await splitLines(settled.id);
  const history = await settlementHistory(householdId);
  const pairBefore = (await calculation(member, householdId, owner)).net_cents;
  const before = {
    settled: await walletBalance(owner, householdId, settledWallet.id),
    plain: await walletBalance(owner, householdId, plainWallet.id),
  };
  const stored = (id) => sqlJson(`select account_id, deleted_at is null as active from public.expenses where id = ${literal(id)}`);

  // Refused before any write, as a final 422 with the wallet's reason.
  const reply = await refused(owner, "delete-wallet", { accountId: settledWallet.id, confirmDestructiveDelete: true }, 422);
  assert.equal(reply.code, "SETTLED_EXPENSE_LOCKED");
  assert.match(reply.error, /recorded settlement/);
  assert.equal(await walletBalance(owner, householdId, settledWallet.id), before.settled, "the wallet is intact");
  assert.deepEqual(await stored(settled.id), [{ account_id: settledWallet.id, active: true }]);
  assert.deepEqual(await splitLines(settled.id), lines);
  assert.deepEqual(await settlementHistory(householdId), history, "settlement records are untouched");
  assert.equal((await calculation(member, householdId, owner)).net_cents, pairBefore);
  assert.equal((await calculation(owner, householdId, member)).net_cents, 0 - pairBefore || 0);

  // A wallet whose expenses carry no settlement still deletes with them.
  await ok(owner, "delete-wallet", { accountId: plainWallet.id, confirmDestructiveDelete: true });
  const { data: remaining } = await ok(owner, "list-wallets", { householdId, currency });
  assert.deepEqual(remaining.map(({ id }) => id), [settledWallet.id]);
  assert.deepEqual(await stored(unsettled.id), [{ account_id: null, active: false }]);
  assert.equal(await walletBalance(owner, householdId, settledWallet.id), before.settled);
  assert.deepEqual(await settlementHistory(householdId), history);
  assert(before.plain === 5_000 - 400, "the unsettled wallet held its expense");
});

test("regression: a balances_only split shows each participant only their own share and stays out of every other read", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const third = await actor();
  const outsider = await actor();
  const householdId = await space(owner, [{ who: member }, { who: third }]);
  const wallet = await spaceWallet(owner, householdId);
  const [restricted, privateRow, unsplit] = unwrap(await owner.client.from("expenses").insert([
    { user_id: owner.id, household_id: householdId, account_id: wallet.id, date: today, amount_cents: 900, currency,
      privacy_scope: "balances_only", category: "health", type: "expense", raw_text: "Synthetic clinic visit" },
    { user_id: owner.id, household_id: householdId, date: today, amount_cents: 700, currency,
      privacy_scope: "private", category: "gifts", type: "expense", raw_text: "Synthetic surprise" },
    { user_id: owner.id, household_id: householdId, account_id: wallet.id, date: today, amount_cents: 400, currency,
      privacy_scope: "balances_only", category: "health", type: "expense" },
  ]).select("id"));
  const people = [owner, member, third];
  await ok(owner, "update-expense", firstSplit(restricted, householdId, owner, people));
  const [{ id: splitGroupId }] = await sqlJson(`select id from public.expense_split_groups where expense_id = ${literal(restricted.id)}`);

  for (const viewer of [member, third]) {
    assert.deepEqual(unwrap(await viewer.client.from("expenses").select("id").in("id", [restricted.id, privateRow.id, unsplit.id])), []);
    assert.deepEqual(unwrap(await viewer.client.from("expense_split_groups").select("id").eq("expense_id", restricted.id)), []);
    assert.deepEqual(unwrap(await viewer.client.from("expense_split_lines").select("id").eq("split_group_id", splitGroupId)), []);
    const calc = await calculation(viewer, householdId, owner);
    assert.equal(calc.net_cents, 300);
    assert.deepEqual(calc.rows.map((row) => [row.expense_id, row.expense_description, row.expense_category, row.expense_raw_text,
      row.expense_type, Number(row.total_amount_cents), Number(row.remaining_amount_cents)]),
    [[null, null, null, null, null, 300, 300]], "only the viewer's own share is described");
    const groups = unwrap(await viewer.client.rpc("households_get_split_groups_snapshot_v1", { p_household_id: householdId })).splits;
    assert.equal(groups.length, 1);
    assert.deepEqual([groups[0].description, groups[0].split_type, groups[0].total_amount_cents], [null, "amount", 300]);
    assert.deepEqual(groups[0].expense_split_lines.map(({ user_id, amount_cents }) => [user_id, Number(amount_cents)]), [[viewer.id, 300]]);
    assert.deepEqual(unwrap(await viewer.client.from("notification_events").select("event_type")
      .eq("household_id", householdId).in("event_type", ["split_created", "expense_added", "expense_edited"])), [],
    "no member is told that a restricted transaction or its split exists");
    // balances_only counts toward totals and balances but never shows its category; private stays out.
    const view = await summary(viewer, householdId);
    assert.equal(view.totals.total_expenses_cents, 1300);
    assert.equal(view.category_breakdown.length, 0);
    assert.equal(JSON.stringify(view).includes("health") || JSON.stringify(view).includes("Synthetic"), false);
    // It cannot be edited, deleted or split by anyone but its owner.
    await refused(viewer, "update-expense", { expenseId: restricted.id, updates: { category: "dining" } }, 404);
    await refused(viewer, "delete-expense", { expenseId: restricted.id }, 404);
    await refused(viewer, "update-expense", firstSplit(unsplit, householdId, viewer, people), 404);
  }
  const ownerView = await calculation(owner, householdId, member);
  assert.deepEqual(ownerView.rows.map(({ expense_id, expense_category, total_amount_cents }) =>
    [expense_id, expense_category, Number(total_amount_cents)]), [[restricted.id, "health", 900]]);
  const ownerSummary = await summary(owner, householdId);
  assert.equal(ownerSummary.totals.total_expenses_cents, 2000);
  assert.equal((await splitLines(restricted.id)).length, 3, "the owner's split is stored whole");
  assert.equal(await walletBalance(member, householdId, wallet.id), 8700);

  // A participant settles the share they can see.
  assert.equal(unwrap((await settle(member, householdId, owner, "to_member", 300)).result).status, "applied");
  await assertPairAgreement(householdId, member, owner, 0, "restricted share paid");
  await assertPairAgreement(householdId, third, owner, 300, "other participant unchanged");
  assert.equal((await calculation(member, householdId, third)).net_cents, 0);
  assert.deepEqual(await pairEvents(third, householdId), []);
  const outsiderRead = await outsider.client.rpc("households_get_settlement_calculation_v3", {
    p_household_id: householdId, p_member_user_id: owner.id, p_currency: currency,
  });
  assert.match(outsiderRead.error?.message ?? "", /actor not member of household/);
  assert.deepEqual(unwrap(await owner.client.from("expenses").select("id").eq("id", privateRow.id)), [{ id: privateRow.id }]);
});

test("regression: a removed member loses Space access while their expenses, splits and payments keep the remaining balances, and can settle only their own pairs' history", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const leaver = await actor();
  const stayer = await actor();
  // A member who never shared an expense or a payment with the leaver.
  const bystander = await actor();
  const householdId = await space(owner, [{ who: leaver }, { who: stayer }, { who: bystander }]);
  const wallet = await spaceWallet(owner, householdId);
  // Every split names every current member; the bystander's share is zero.
  const leaverExpense = await saveShared(leaver, householdId, 900, {
    customSplits: { splitType: "amount", memberSplits: [
      { userId: owner.id, amount: 3 }, { userId: leaver.id, amount: 3 }, { userId: stayer.id, amount: 3 },
      { userId: bystander.id, amount: 0 },
    ] },
  });
  const ownerExpense = await saveShared(owner, householdId, 600, {
    accountId: wallet.id,
    customSplits: { splitType: "amount", memberSplits: [
      { userId: owner.id, amount: 1 }, { userId: leaver.id, amount: 2 }, { userId: stayer.id, amount: 3 },
      { userId: bystander.id, amount: 0 },
    ] },
  });
  unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, household_id: householdId, date: today, amount_cents: 700, currency,
    privacy_scope: "private", category: "gifts",
  }));
  assert.equal(unwrap((await settle(stayer, householdId, leaver, "to_member", 100)).result).status, "applied");
  assert.equal((await calculation(leaver, householdId, owner)).net_cents, 200 - 300);
  const leaverNotices = async () => unwrap(await leaver.client.from("notification_events").select("event_type,payload")
    .eq("household_id", householdId)).filter(({ payload }) => payload.expense_id === ownerExpense.id);
  assert((await leaverNotices()).length > 0, "a member is told about another member's full expense");
  const lines = await splitLines(leaverExpense.id);
  const history = await settlementHistory(householdId);

  assert.deepEqual(unwrap(await owner.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", leaver.id).select("user_id")), [{ user_id: leaver.id }]);

  // The removed member reads nothing of the Space, not even their own row
  // (owner decision 2026-12-23).
  assert.deepEqual(unwrap(await leaver.client.from("expenses").select("id").eq("household_id", householdId)), []);
  // Neither through sync, which reports it as removed (20261226031000).
  const synced = unwrap(await leaver.client.rpc("mobile_sync_pull_v1", { p_user_id: leaver.id, p_cursor: 0, p_verify: true }));
  assert.deepEqual(synced.transactions.filter(({ household_id }) => household_id === householdId), []);
  assert(synced.removedTransactionIds.includes(leaverExpense.id));
  assert.deepEqual(synced.manifest.transactions.filter((scope) => scope.householdId === householdId), []);
  assert.deepEqual(await pairEvents(leaver, householdId), []);
  assert.deepEqual(await leaverNotices(), []);
  await refused(leaver, "households-summary", { household_id: householdId, currency }, 403);
  await refused(leaver, "list-wallets", { householdId, currency }, 403);
  await refused(leaver, "update-expense", { expenseId: leaverExpense.id, updates: { category: "dining" } }, 403);
  await refused(leaver, "delete-expense", { expenseId: leaverExpense.id }, 403);
  await refused(leaver, "households-remind-member", { household_id: householdId, target_user_id: owner.id }, 403);
  const leaverPairwise = await leaver.client.rpc("households_get_pairwise_settlement_balances_v2", {
    p_household_id: householdId, p_currency: currency,
  });
  assert.match(leaverPairwise.error?.message ?? "", /actor not member of household/);
  const replay = await saveShared(leaver, householdId, 100).catch((error) => error);
  assert(replay instanceof Error && /403/.test(replay.message), "a removed member cannot record Space expenses");

  // The remaining members keep the leaver's expense, split and payment.
  assert.deepEqual(unwrap(await stayer.client.from("expenses").select("id").eq("id", leaverExpense.id)), [{ id: leaverExpense.id }]);
  assert.deepEqual(await splitLines(leaverExpense.id), lines);
  assert.deepEqual(await settlementHistory(householdId), history);
  assert.deepEqual((await pairEvents(stayer, householdId)).map(({ amount_cents }) => Number(amount_cents)), [100]);
  const pairwise = async (viewer) => Object.fromEntries(unwrap(await viewer.client.rpc("households_get_pairwise_settlement_balances_v2", {
    p_household_id: householdId, p_currency: currency,
  })).map(({ other_user_id, net_cents }) => [other_user_id, Number(net_cents)]));
  assert.deepEqual(await pairwise(stayer), { [leaver.id]: 300 - 100, [owner.id]: 300 });
  assert.deepEqual(await pairwise(owner), { [leaver.id]: 300 - 200, [stayer.id]: -300 });
  for (const viewer of [owner, stayer]) {
    const view = await summary(viewer, householdId);
    assert.equal(view.totals.total_expenses_cents, viewer === owner ? 2200 : 1500);
    assert.equal(view.balances[leaver.id], 600 - 100 - 200, "the leaver's balance is preserved");
  }
  await assertPairAgreement(householdId, stayer, owner, 300, "remaining pair");

  // The former member and each counterparty still see the same historical
  // balance of their pair and can settle it (owner decision 2026-12-15).
  await assertPairAgreement(householdId, leaver, owner, -100, "former pair with the owner");
  await assertPairAgreement(householdId, leaver, stayer, -200, "former pair with the stayer");
  const byPair = (left, right) => left.join("|").localeCompare(right.join("|"));
  const formerBalances = async (viewer) => unwrap(await viewer.client.rpc("households_get_former_space_balances_v1"))
    .map((row) => [row.household_id, row.household_name, row.other_user_id, row.currency, Number(row.net_cents)]).sort(byPair);
  assert.deepEqual(await formerBalances(leaver), [
    [householdId, "Synthetic journey Space", owner.id, currency, -100],
    [householdId, "Synthetic journey Space", stayer.id, currency, -200],
  ].sort(byPair));
  for (const viewer of [owner, stayer, bystander]) assert.deepEqual(await formerBalances(viewer), []);
  // A pair without history stays refused in both directions, as do outsiders.
  const outsider = await actor();
  for (const [viewer, other] of [[leaver, bystander], [bystander, leaver], [outsider, leaver], [outsider, owner]]) {
    const read = await viewer.client.rpc("households_get_settlement_calculation_v3", {
      p_household_id: householdId, p_member_user_id: other.id, p_currency: currency,
    });
    assert.match(read.error?.message ?? "", /not member of household/);
    const pay = await viewer.client.rpc("households_settle_amount_and_notify_v2", {
      p_household_id: householdId, p_member_user_id: other.id, p_currency: currency, p_mode: "both",
      p_amount_cents: 1, p_expected_snapshot_token: `v1:${"0".repeat(64)}`, p_client_mutation_id: randomUUID(),
    });
    assert.match(pay.error?.message ?? "", /not member of household/);
  }

  // The former member records the owner's payment: same token, idempotency
  // and conflict rules as for members.
  const opening = await calculation(leaver, householdId, owner);
  const paidBack = await settle(leaver, householdId, owner, "both", 100, { token: opening.snapshot_token });
  const applied = unwrap(paidBack.result);
  assert.deepEqual([applied.status, applied.applied_amount_cents, applied.cleared_pair_balance], ["applied", 100, true]);
  assert.deepEqual(unwrap(await leaver.client.rpc("households_settle_amount_and_notify_v2", paidBack.request)), { ...applied, replayed: true });
  const reused = await leaver.client.rpc("households_settle_amount_and_notify_v2", { ...paidBack.request, p_amount_cents: 50 });
  assert.match(reused.error?.message ?? "", /settlement_idempotency_key_reused/);
  const stale = unwrap((await settle(leaver, householdId, owner, "both", 100, { token: opening.snapshot_token })).result);
  assert.equal(stale.status, "snapshot_conflict");
  // A remaining member settles with the former member from their side.
  assert.equal(unwrap((await settle(stayer, householdId, leaver, "to_member", 200)).result).status, "applied");
  await assertPairAgreement(householdId, leaver, owner, 0, "former pair with the owner settled");
  await assertPairAgreement(householdId, leaver, stayer, 0, "former pair with the stayer settled");
  assert.deepEqual(await formerBalances(leaver), []);
  assert.equal((await settlementHistory(householdId)).length, history.length + 2);
  for (const viewer of [owner, stayer]) {
    assert.equal((await pairwise(viewer))[leaver.id] ?? 0, 0);
    assert.equal((await summary(viewer, householdId)).balances[leaver.id] ?? 0, 0, "the leaver's balance is cleared");
  }
  await assertPairAgreement(householdId, stayer, owner, 300, "remaining pair untouched");
  // Settling gave the former member nothing else of the Space.
  assert.deepEqual(unwrap(await leaver.client.from("expenses").select("id").eq("household_id", householdId)), []);
  assert.deepEqual(await pairEvents(leaver, householdId), []);
  assert.deepEqual(unwrap(await leaver.client.from("household_members").select("user_id").eq("household_id", householdId)), []);
  await refused(leaver, "households-summary", { household_id: householdId, currency }, 403);
  await refused(leaver, "list-wallets", { householdId, currency }, 403);
  await refused(leaver, "update-expense", { expenseId: leaverExpense.id, updates: { category: "dining" } }, 403);

  // New Space expenses split only between current members.
  const after = await saveShared(owner, householdId, 1000);
  const afterLines = await splitLines(after.id);
  assert.deepEqual(afterLines.map(({ user_id }) => user_id).sort(), [owner.id, stayer.id, bystander.id].sort());
  assert.equal(afterLines.reduce((sum, { cents }) => sum + cents, 0), 1000);
  assert.deepEqual(unwrap(await leaver.client.from("expenses").select("id").eq("id", after.id)), []);
});

test("regression: only a new amount keeps the stored split of someone who left the Space, paid and left, or deleted the account", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const leaver = await actor();
  const stayer = await actor();
  const householdId = await space(owner, [{ who: leaver }, { who: stayer }]);
  const thirds = (payer) => saveShared(owner, householdId, 9000, {
    payerUserId: payer.id,
    customSplits: { splitType: "equal", memberSplits: [owner, leaver, stayer].map(({ id }) => ({ userId: id })) },
  });
  const paidByOwner = await thirds(owner);
  const paidByLeaver = await thirds(leaver);
  assert.deepEqual(unwrap(await owner.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", leaver.id).select("user_id")), [{ user_id: leaver.id }]);

  const partsAre = async (expense, parts, payer) => assert.deepEqual(
    (await splitLines(expense.id)).map((line) => [line.user_id, line.cents, line.payer_user_id, line.split_type]),
    parts.map(([who, cents]) => [who.id, cents, payer.id, "equal"]).sort(([a], [b]) => a < b ? -1 : 1));
  // Desktop sends the new amount alone. The phone also sends the parts it shows
  // until then, and says that nobody changed them.
  const fromPhone = (parts) => ({ reSplitRequested: false, splitUpdate: {
    splitType: "amount", memberSplits: parts.map(([who, cents]) => ({ userId: who.id, amount: cents / 100 })),
  } });
  for (const [expense, payer] of [[paidByOwner, owner], [paidByLeaver, leaver]]) {
    const fourths = [owner, leaver, stayer].map((who) => [who, 4000]);
    await ok(owner, "update-expense", { expenseId: expense.id, updates: { amount_cents: 12000 }, ...fromPhone(fourths) });
    await partsAre(expense, fourths, payer);
    await ok(owner, "update-expense", { expenseId: expense.id, updates: { amount_cents: 15000 } });
    await partsAre(expense, [owner, leaver, stayer].map((who) => [who, 5000]), payer);
  }

  assert.equal(unwrap(await leaver.client.rpc("delete_user_account")).success, true);
  const halves = [owner, stayer].map((who) => [who, 6000]);
  await ok(owner, "update-expense", { expenseId: paidByOwner.id, updates: { amount_cents: 12000 }, ...fromPhone(halves) });
  await partsAre(paidByOwner, halves, owner);
});

test("regression: only the expense's owner or a Space owner/admin splits it, and a refused split writes nothing", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const admin = await actor();
  const recorder = await actor();
  const bystander = await actor();
  const people = [owner, admin, recorder, bystander];
  const householdId = await space(owner, [{ who: admin, role: "admin" }, { who: recorder }, { who: bystander }]);
  const wallet = await spaceWallet(owner, householdId);
  // Unsplit full Space expenses, as recorded before members joined.
  const unsplit = async (who, cents) => unwrap(await who.client.from("expenses").insert({
    user_id: who.id, household_id: householdId, account_id: wallet.id, date: today, amount_cents: cents,
    currency, privacy_scope: "full", category: "groceries", type: "expense",
  }).select("id").single());
  const split = (expense, payer) => firstSplit(expense, householdId, payer, people);
  const untouched = async (expense) => {
    assert.deepEqual(await sqlJson(`select id from public.expense_split_groups where expense_id = ${literal(expense.id)}`), []);
    assert.deepEqual(await sqlJson(`select split_group_id from public.expenses where id = ${literal(expense.id)}`), [{ split_group_id: null }]);
  };
  const notices = () => sqlJson(`select count(*)::int as count from public.notification_events where household_id = ${literal(householdId)}`);

  // A plain member cannot split another member's expense, whoever they name as payer.
  const recorded = await unsplit(recorder, 900);
  const noticesBefore = await notices();
  for (const payer of [bystander, recorder]) {
    assert.equal((await refused(bystander, "update-expense", split(recorded, payer), 403)).code, "SPACE_ROLE_REQUIRED");
  }
  await untouched(recorded);
  assert.deepEqual(await notices(), noticesBefore, "a refused split notifies nobody");
  await assertPairAgreement(householdId, recorder, bystander, 0, "no debt from a refused split");

  // The expense's owner may record that another member paid, as in save-expense.
  await ok(recorder, "update-expense", split(recorded, bystander));
  assert.deepEqual((await splitLines(recorded.id)).map(({ payer_user_id, cents }) => [payer_user_id, cents]),
    people.map(() => [bystander.id, 225]));
  await assertPairAgreement(householdId, recorder, bystander, 225, "recorder owes the member who paid");

  // A Space admin and the Space owner may split any member's full expense.
  const ownersExpense = await unsplit(owner, 600);
  await ok(admin, "update-expense", split(ownersExpense, owner));
  assert.equal((await splitLines(ownersExpense.id)).length, 4);
  const bystanders = await unsplit(bystander, 400);
  await ok(owner, "update-expense", split(bystanders, bystander));
  assert.equal((await splitLines(bystanders.id)).length, 4);

  // The authority follows the current role: a demoted admin is refused, also
  // while owning another Space.
  const adminRow = unwrap(await owner.client.from("household_members").select("id")
    .eq("household_id", householdId).eq("user_id", admin.id).single()).id;
  assert.deepEqual(unwrap(await owner.client.from("household_members").update({ role: "member" })
    .eq("id", adminRow).select("role")), [{ role: "member" }]);
  await space(admin, [], "Synthetic admin's own Space");
  const later = await unsplit(recorder, 800);
  assert.equal((await refused(admin, "update-expense", split(later, admin), 403)).code, "SPACE_ROLE_REQUIRED");
  await untouched(later);
});

test("regression: direct table writes cannot rewrite splits, payments or memberships outside the server workflows", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await space(owner, [{ who: member }]);
  const otherSpace = await space(outsider, [], "Synthetic other Space");
  const expense = await saveShared(owner, householdId, 1000);
  const lines = await splitLines(expense.id);
  const [{ id: groupId }] = await sqlJson(`select id from public.expense_split_groups where expense_id = ${literal(expense.id)}`);
  const memberLine = unwrap(await member.client.from("expense_split_lines").select("id")
    .eq("split_group_id", groupId).eq("user_id", member.id).single()).id;
  const refusedWrite = (reply) => Boolean(reply.error) || (Array.isArray(reply.data) && reply.data.length === 0);

  // The debtor cannot shrink their share and the payer cannot mark it paid.
  assert(refusedWrite(await member.client.from("expense_split_lines").update({ amount_cents: 0 }).eq("id", memberLine).select("id")));
  assert(refusedWrite(await owner.client.from("expense_split_lines").update({ is_settled: true }).eq("id", memberLine).select("id")));
  assert(refusedWrite(await owner.client.from("expense_split_groups").update({ payer_user_id: member.id })
    .eq("id", groupId).select("id")));
  assert(refusedWrite(await member.client.from("expense_split_lines").delete().eq("id", memberLine).select("id")));
  assert.deepEqual(await splitLines(expense.id), lines);
  await assertPairAgreement(householdId, member, owner, 500, "after refused split writes");

  // Payments exist only through the settlement RPC, and are never edited or removed.
  const forged = await member.client.from("household_settlement_events").insert({
    household_id: householdId, actor_user_id: member.id, payer_user_id: owner.id, participant_user_id: member.id,
    currency, amount_cents: 500, mode: "to_member",
  });
  assert.equal(forged.error?.code, "42501");
  assert.equal(unwrap((await settle(member, householdId, owner, "to_member", 200)).result).status, "applied");
  const history = await settlementHistory(householdId);
  assert(refusedWrite(await member.client.from("household_settlement_events").update({ amount_cents: 500 })
    .eq("household_id", householdId).select("id")));
  assert(refusedWrite(await owner.client.from("household_settlement_events").delete().eq("household_id", householdId).select("id")));
  assert(refusedWrite(await owner.client.from("household_settlement_event_allocations_v2").delete()
    .eq("household_id", householdId).select("settlement_event_id")));
  assert.deepEqual(await settlementHistory(householdId), history);
  await assertPairAgreement(householdId, member, owner, 300, "after refused payment writes");

  // Nobody joins a Space without an invite, and outsiders cannot touch its transactions.
  const joined = await member.client.from("household_members").insert({ household_id: otherSpace, user_id: member.id, role: "member" });
  assert.equal(joined.error?.code, "42501");
  const added = await outsider.client.from("household_members").insert({ household_id: householdId, user_id: outsider.id, role: "member" });
  assert.equal(added.error?.code, "42501");
  await refused(outsider, "update-expense", { expenseId: expense.id, updates: { amount_cents: 1 } }, 403);
  await refused(outsider, "delete-expense", { expenseId: expense.id }, 403);
  const outsiderSettle = await outsider.client.rpc("households_settle_amount_and_notify_v2", {
    p_household_id: householdId, p_member_user_id: owner.id, p_currency: currency, p_mode: "to_member",
    p_amount_cents: 1, p_expected_snapshot_token: `v1:${"0".repeat(64)}`, p_client_mutation_id: randomUUID(),
  });
  assert.match(outsiderSettle.error?.message ?? "", /actor not member of household/);
  const strangerPair = await member.client.rpc("households_get_settlement_calculation_v3", {
    p_household_id: householdId, p_member_user_id: outsider.id, p_currency: currency,
  });
  assert.match(strangerPair.error?.message ?? "", /member not member of household/);
  assert.deepEqual(await sqlJson(`select amount_cents::int as cents, deleted_at is null as active
    from public.expenses where id = ${literal(expense.id)}`), [{ cents: 1000, active: true }]);
});
