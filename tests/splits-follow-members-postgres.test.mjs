// Leaving a Space, being removed and deleting an account divide the member's
// share of future recurring payments, and of the Space's default split, among
// the members who stay. The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createSpace, createUser, fullSchema, grantPlus, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261226032000_splits_follow_space_members.sql";
const REPAIR = "20261226032500_fit_existing_splits_to_members.sql";
const EVERY_15_DAYS = "20261226070000_recurring_every_15_days_is_daily.sql";
const RELINK = "20261226033000_relink_series_whose_payer_left.sql";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const DUE = day(-5);

/** A monthly series of `cents`, paid by `payer`; `lines` is [[user, cents, percentage | shares]]. */
async function series(db, space, owner, payer, type, lines, { link = true, frequency = "monthly", from = DUE } = {}) {
  const [id, group] = [newId(), newId()];
  const total = lines.reduce((sum, [, cents]) => sum + cents, 0);
  await db.query(`insert into public.expenses(id, user_id, household_id, date, amount_cents, currency, category, raw_text, is_recurring, recurrence_rule)
    values ($1, $2, $3, $4, $5, 'EUR', 'housing', 'Rent', true, $6)`,
  [id, owner, space, from, total, { frequency, interval: 1, anchor_date: from }]);
  await db.query(`insert into public.expense_split_groups(id, household_id, expense_id, payer_user_id, split_type, currency, total_amount_cents, is_recurring_template)
    values ($1, $2, $3, $4, $5, 'EUR', $6, true)`, [group, space, id, payer, type, total]);
  for (const [index, [user, cents, value]] of lines.entries()) {
    await db.query(`insert into public.expense_split_lines(split_group_id, user_id, amount_cents, percentage, shares, is_settled, settled_at, created_at)
      values ($1, $2, $3, $4, $5, false, null, now() + $6 * interval '1 second')`,
    [group, user, cents, type === "percentage" ? value : null, type === "shares" ? value : null, index]);
  }
  // As the split write functions link it; a later member has no line.
  const marker = (value) => db.query("select set_config('moneko.settlement_split_write_expense_id', $1, false)", [value]);
  await marker(id);
  if (link) await db.query("update public.expenses set split_group_id = $1 where id = $2", [group, id]);
  await marker("");
  return { id, group, total };
}

/** The payer, and each participant's [cents, percentage | shares]. */
async function splitOf(db, group) {
  const [{ payer_user_id: payer, split_type: type }] = await rows(db, "select payer_user_id, split_type from public.expense_split_groups where id = $1", [group]);
  const lines = await rows(db, "select user_id, amount_cents, percentage, shares from public.expense_split_lines where split_group_id = $1", [group]);
  return { payer, type, lines: Object.fromEntries(lines.map((line) => [line.user_id,
    type === "percentage" ? [line.amount_cents, Number(line.percentage)] : type === "shares" ? [line.amount_cents, line.shares] : [line.amount_cents]])) };
}

const defaultSplit = async (db, space, config) => {
  if (config !== undefined) await db.query("update public.households set ai_default_split_config = $1 where id = $2", [config, space]);
  return (await rows(db, "select ai_default_split_config config from public.households where id = $1", [space]))[0].config;
};

async function confirm(db, actor, recurring, { amount = recurring.total, customSplits = null, payer = null, future = false, date = DUE } = {}) {
  const [{ reply }] = await rows(db, `select public.confirm_recurring_occurrence_v1($1, $2, $3, $4, $5, null, null, null, $6, $7, $8) reply`,
    [actor, recurring.id, date, date, amount, customSplits, payer, future]);
  return splitOf(db, reply.split_group_id);
}

const end = {
  leaves: (db, space, user) => asUser(db, user, "delete from public.household_members where household_id = $1 and user_id = $2", [space, user]),
  removed: (db, space, user, owner) => asUser(db, owner, "delete from public.household_members where household_id = $1 and user_id = $2", [space, user]),
  "deletes the account": async (db, space, user) => {
    const [{ reply }] = await asUser(db, user, "select public.delete_user_account() reply");
    assert.equal(reply.success, true, reply.message);
  },
};

async function world(t, options) {
  const db = await fullSchema(t, options);
  const [ana, ben, cat, dan] = [await createUser(db), await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben, cat, dan]);
  return { db, ana, ben, cat, dan, space };
}

for (const [how, endMembership] of Object.entries(end)) {
  test(`a member ${how}: their share goes to the others in their proportions`, async (t) => {
    const { db, ana, ben, cat, dan, space } = await world(t);
    const uneven = await series(db, space, ana, ana, "amount", [[ana, 400], [ben, 200], [cat, 200], [dan, 200]]);
    const equal = await series(db, space, ana, ana, "equal", [[ana, 251], [ben, 250], [cat, 250], [dan, 250]]);
    const percent = await series(db, space, ana, ana, "percentage", [[ana, 2500, 25], [ben, 2500, 25], [cat, 2500, 25], [dan, 2500, 25]]);
    const shares = await series(db, space, ana, ana, "shares", [[ana, 400, 2], [ben, 200, 1], [cat, 200, 1], [dan, 200, 1]]);
    const onlyDan = await series(db, space, ana, ana, "percentage", [[ana, 0, 0], [ben, 0, 0], [cat, 0, 0], [dan, 1000, 100]]);
    const paidByDan = await series(db, space, ana, dan, "amount", [[ana, 500], [ben, 500], [cat, 0], [dan, 0]]);
    await defaultSplit(db, space, { splitType: "percentage", templateTotalAmount: 100, memberSplits: [
      { userId: ana, percentage: 40, includedInPercentage: true }, { userId: ben, percentage: 20, includedInPercentage: true },
      { userId: cat, percentage: 20, includedInPercentage: true }, { userId: dan, percentage: 20, includedInPercentage: true }] });
    // Already paid with Dan taking part.
    const paid = await confirm(db, ana, uneven, { payer: ana, customSplits: { splitType: "amount", memberSplits: [
      { userId: ana, amount: 4 }, { userId: ben, amount: 2 }, { userId: cat, amount: 2 }, { userId: dan, amount: 2 }] } });
    const [{ horizon }] = await asUser(db, ben, "select (public.mobile_sync_pull_v1($1, 0, null, null, 500, true) ->> 'horizon')::bigint horizon", [ben]);

    await endMembership(db, space, dan, ana);

    assert.deepEqual(await splitOf(db, uneven.group), { payer: ana, type: "amount", lines: { [ana]: [500], [ben]: [250], [cat]: [250] } });
    assert.deepEqual(await splitOf(db, equal.group), { payer: ana, type: "equal", lines: { [ana]: [334], [ben]: [334], [cat]: [333] } });
    const third = await splitOf(db, percent.group);
    assert.deepEqual(third.lines, { [ana]: [3334, 33.34], [ben]: [3333, 33.33], [cat]: [3333, 33.33] });
    assert.deepEqual((await splitOf(db, shares.group)).lines, { [ana]: [500, 2], [ben]: [250, 1], [cat]: [250, 1] });
    const all = await splitOf(db, onlyDan.group);
    assert.deepEqual(Object.values(all.lines).map(([cents]) => cents).sort(), [333, 333, 334], "nobody else had a share: equal parts");
    assert.equal(Object.values(all.lines).reduce((sum, [, value]) => sum + Math.round(value * 100), 0), 10_000);
    assert.deepEqual(await splitOf(db, paidByDan.group), { payer: null, type: "amount", lines: { [ana]: [500], [ben]: [500], [cat]: [0] } });
    assert.deepEqual(await defaultSplit(db, space), { splitType: "percentage", templateTotalAmount: 100, memberSplits: [
      { userId: ana, percentage: 50, includedInPercentage: true }, { userId: ben, percentage: 25, includedInPercentage: true },
      { userId: cat, percentage: 25, includedInPercentage: true }] });

    // What was paid before stays as it was (a deleted account's own part goes with it).
    const kept = await rows(db, `select line.user_id, line.amount_cents from public.expense_split_lines line
      join public.expense_split_groups split_group on split_group.id = line.split_group_id
      where split_group.household_id = $1 and not split_group.is_recurring_template`, [space]);
    const expected = { ...paid.lines };
    if (how === "deletes the account") delete expected[dan];
    assert.deepEqual(Object.fromEntries(kept.map((line) => [line.user_id, [line.amount_cents]])), expected);

    // The other members' devices receive the series again.
    const [{ reply }] = await asUser(db, ben, "select public.mobile_sync_pull_v1($1, $2, null, null, 500, true) reply", [ben, horizon]);
    const received = reply.transactions.map((row) => row.id);
    for (const changed of [uneven, equal, percent, shares, onlyDan, paidByDan]) assert.ok(received.includes(changed.id));
  });
}

test("the Space's default split keeps its kind, and becomes equal when nobody who stays had a part", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t);
  const config = (splitType, values) => ({ splitType, memberSplits: [ana, ben, cat, dan].map((userId, index) => ({ userId, [splitType]: values[index] })) });
  const values = async (field) => (await defaultSplit(db, space))?.memberSplits.map((entry) => entry[field]) ?? null;
  const rejoin = () => db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [space, dan]);

  await defaultSplit(db, space, config("amount", [10, 10, 10, 5]));
  await end.leaves(db, space, dan);
  assert.deepEqual(await values("amount"), [11.67, 11.67, 11.66], "the total stays 35.00");
  await rejoin();

  await defaultSplit(db, space, config("shares", [2, 1, null, 4]));
  await end.leaves(db, space, dan);
  assert.deepEqual(await values("shares"), [2, 1, null]);
  await rejoin();

  await defaultSplit(db, space, config("percentage", [0, 0, 0, 100]));
  await end.leaves(db, space, dan);
  assert.equal(await defaultSplit(db, space), null);
  await rejoin();

  const untouched = config("percentage", [70, 10, 10, 10]);
  await defaultSplit(db, space, untouched);
  const other = await createUser(db);
  await db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [space, other]);
  await end.leaves(db, space, other);
  assert.deepEqual(await defaultSplit(db, space), untouched, "someone without a part leaves");
});

test("saving a Space whose settings were opened earlier does not bring a former member back", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t);
  const opened = { splitType: "percentage", memberSplits: [[ana, 40], [ben, 20], [cat, 20], [dan, 20]].map(([userId, percentage]) => ({ userId, percentage })) };
  await defaultSplit(db, space, opened);
  await end.leaves(db, space, dan);
  // Both apps send the default split they loaded along with a new name.
  await asUser(db, ana, "update public.households set name = 'Our home', ai_default_split_config = $1 where id = $2", [opened, space]);
  assert.deepEqual((await defaultSplit(db, space)).memberSplits, [
    { userId: ana, percentage: 50 }, { userId: ben, percentage: 25 }, { userId: cat, percentage: 25 }]);
  assert.equal((await rows(db, "select name from public.households where id = $1", [space]))[0].name, "Our home");
});

test("a payment confirmed with the old split is saved among the members who stay", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t);
  const rent = () => series(db, space, ana, dan, "amount", [[ana, 400], [ben, 200], [cat, 200], [dan, 200]]);
  const [byAmount, equally, onlyDan, mismatched, spare] = [await rent(), await rent(), await rent(), await rent(), await rent()];
  await end.leaves(db, space, dan);
  const amounts = (list) => ({ splitType: "amount", memberSplits: list.map(([userId, amount]) => ({ userId, amount })) });

  // Queued offline by Ben while Dan was a member and the payer.
  assert.deepEqual(await confirm(db, ben, byAmount, { payer: dan, customSplits: amounts([[ana, 4], [ben, 2], [cat, 2], [dan, 2]]) }),
    { payer: ben, type: "amount", lines: { [ana]: [500], [ben]: [250], [cat]: [250] } });
  assert.deepEqual(await confirm(db, cat, equally, { amount: 1001, payer: ana, customSplits: { splitType: "equal", memberSplits: [ana, ben, cat, dan].map((userId) => ({ userId })) } }),
    { payer: ana, type: "equal", lines: { [ana]: [334], [ben]: [334], [cat]: [333] } });
  const equal = await confirm(db, ana, onlyDan, { payer: dan, customSplits: amounts([[dan, 10]]) });
  assert.equal(equal.payer, ana);
  assert.deepEqual(Object.values(equal.lines).flat().sort(), [333, 333, 334]);
  await assert.rejects(confirm(db, ana, mismatched, { customSplits: amounts([[ana, 4], [ben, 2], [cat, 2], [dan, 1]]) }), /OCCURRENCE_SPLIT_TOTAL_MISMATCH/);

  // One member is left: their payment, their cost.
  await end.leaves(db, space, ben);
  await end.leaves(db, space, cat);
  assert.deepEqual(await splitOf(db, spare.group), { payer: null, type: "amount", lines: { [ana]: [1000] } });
  assert.deepEqual(await confirm(db, ana, spare, { payer: dan, customSplits: amounts([[ana, 4], [ben, 2], [cat, 2], [dan, 2]]) }),
    { payer: ana, type: "amount", lines: { [ana]: [1000] } });
});

test("a series without a payer can be edited, and keeps none until someone is named", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t);
  const rent = await series(db, space, ana, dan, "amount", [[ana, 400], [ben, 200], [cat, 200], [dan, 200]]);
  const paidByAna = await series(db, space, ana, ana, "amount", [[ana, 500], [ben, 500]]);
  await end.leaves(db, space, dan);
  await confirm(db, ana, rent, { amount: 2000, future: true, customSplits: { splitType: "amount", memberSplits: [
    { userId: ana, amount: 10 }, { userId: ben, amount: 5 }, { userId: cat, amount: 5 }] } });
  assert.deepEqual(await splitOf(db, rent.group), { payer: null, type: "amount", lines: { [ana]: [1000], [ben]: [500], [cat]: [500] } });

  const save = (recurring, payer, total) => rows(db, `select public.households_commit_recurring_template_split_v1(
      $1, $2, $3, $4, $5, 'amount', 'EUR', $6, null, $7, $8)`,
  [ana, recurring.id, recurring.group, space, payer, total, JSON.stringify([{ user_id: ana, amount_cents: total / 2 }, { user_id: ben, amount_cents: total / 2 }]),
    { amount_cents: total, currency: "EUR" }]);
  await save(rent, null, 2000);
  assert.equal((await splitOf(db, rent.group)).payer, null);
  await save(rent, ben, 2000);
  assert.equal((await splitOf(db, rent.group)).payer, ben);
  await assert.rejects(save(paidByAna, null, 1000), /recurring_template_split_payer_not_member/);
  await assert.rejects(save(rent, dan, 2000), /recurring_template_split_payer_not_member/);
  await assert.rejects(db.query("update public.expense_split_groups set payer_user_id = null, is_recurring_template = false where id = $1", [rent.group]),
    /payer_required_unless_series/);
});

test("the migration repairs splits that still name someone who left, and only those", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t, { until: MIGRATION });
  const gone = await createUser(db);
  await db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [space, gone]);
  const shared = await series(db, space, ana, dan, "amount", [[ana, 400], [ben, 200], [cat, 200], [dan, 200]]);
  const lostPart = await series(db, space, ana, ana, "percentage", [[ana, 500, 50], [ben, 250, 25], [cat, 0, 0], [gone, 250, 25]]);
  const unlinked = await series(db, space, ana, ana, "amount", [[ana, 600], [dan, 400]], { link: false });
  const settled = await series(db, space, ana, ana, "amount", [[ana, 500], [dan, 500]]);
  await db.query("update public.expense_split_lines set is_settled = true, settled_at = now() where split_group_id = $1 and user_id = $2", [settled.group, dan]);
  const [{ id: customized }] = await rows(db, "select id from public.expense_split_lines where split_group_id = $1 and user_id = $2", [shared.group, ana]);
  await defaultSplit(db, space, { splitType: "shares", memberSplits: [{ userId: ana, shares: 3 }, { userId: dan, shares: 1 }] });

  await grantPlus(db, ana);
  const elsewhere = await createSpace(db, ana, [ben]);
  const healthy = await series(db, elsewhere, ana, ben, "amount", [[ana, 700], [ben, 300]]);
  const kept = { splitType: "percentage", memberSplits: [{ userId: ana, percentage: 70 }, { userId: ben, percentage: 30 }] };
  await defaultSplit(db, elsewhere, kept);
  await end.leaves(db, space, dan);
  await end["deletes the account"](db, space, gone);
  const before = await splitOf(db, healthy.group);
  const revision = async (id) => (await rows(db, "select sync_revision, updated_at from public.expenses where id = $1", [id]))[0];
  const untouched = await revision(healthy.id);
  await assert.rejects(confirm(db, ana, shared, { payer: dan, customSplits: { splitType: "amount", memberSplits: [
    { userId: ana, amount: 4 }, { userId: ben, amount: 2 }, { userId: cat, amount: 2 }, { userId: dan, amount: 2 }] } }), /OCCURRENCE_SPLIT_MEMBER_NOT_ACTIVE/, "the cause");

  await applyMigration(db, MIGRATION);
  await applyMigration(db, REPAIR);
  assert.deepEqual(await splitOf(db, shared.group), { payer: null, type: "amount", lines: { [ana]: [500], [ben]: [250], [cat]: [250] } });
  assert.equal((await rows(db, "select id from public.expense_split_lines where split_group_id = $1 and user_id = $2", [shared.group, ana]))[0].id, customized);
  assert.deepEqual((await splitOf(db, lostPart.group)).lines, { [ana]: [667, 66.67], [ben]: [333, 33.33], [cat]: [0, 0] });
  assert.deepEqual((await splitOf(db, unlinked.group)).lines, { [ana]: [1000] });
  assert.equal((await rows(db, "select split_group_id from public.expenses where id = $1", [unlinked.id]))[0].split_group_id, unlinked.group);
  assert.deepEqual((await splitOf(db, settled.group)).lines, { [ana]: [500], [dan]: [500] }, "settlement history stays");
  assert.deepEqual(await defaultSplit(db, space), { splitType: "shares", memberSplits: [{ userId: ana, shares: 3 }] });

  assert.deepEqual(await splitOf(db, healthy.group), before);
  assert.deepEqual(await revision(healthy.id), untouched);
  assert.deepEqual(await defaultSplit(db, elsewhere), kept);
});

test("a split that lost its link gets it back when its payer left the Space", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t, { until: MIGRATION });
  const lines = [[ana, 400], [ben, 200], [cat, 200], [dan, 200]];
  const paidByDan = await series(db, space, ana, dan, "amount", lines, { link: false });
  const otherAmount = await series(db, space, ana, dan, "amount", lines, { link: false });
  await db.query("update public.expenses set amount_cents = 900 where id = $1", [otherAmount.id]);
  await end.leaves(db, space, dan);
  await applyMigration(db, MIGRATION);
  await applyMigration(db, REPAIR);
  await applyMigration(db, RELINK);

  const linked = async (recurring) => (await rows(db, "select split_group_id from public.expenses where id = $1", [recurring.id]))[0].split_group_id;
  assert.equal(await linked(paidByDan), paidByDan.group);
  assert.deepEqual(await splitOf(db, paidByDan.group), { payer: null, type: "amount", lines: { [ana]: [500], [ben]: [250], [cat]: [250] } });
  assert.equal(await linked(otherAmount), null, "a split of another amount is not the series' split");
});

test("an every-15-days series whose payer left is converted, nudged and confirmed", async (t) => {
  const { db, ana, ben, cat, dan, space } = await world(t, { until: MIGRATION });
  // Due 31 and 16 days ago and yesterday, stored as Desktop used to write it.
  const [first, second, last] = [day(-31), day(-16), day(-1)];
  const rent = await series(db, space, ana, dan, "amount", [[ana, 400], [ben, 200], [cat, 200], [dan, 200]], { frequency: "semi_monthly", from: first });
  await end.leaves(db, space, dan);
  for (const file of [MIGRATION, REPAIR, RELINK, EVERY_15_DAYS]) await applyMigration(db, file);

  const [stored] = await rows(db, "select recurrence_rule rule, split_group_id from public.expenses where id = $1", [rent.id]);
  assert.deepEqual(stored, { rule: { frequency: "daily", interval: 15, anchor_date: first }, split_group_id: rent.group });
  const fitted = { type: "amount", lines: { [ana]: [500], [ben]: [250], [cat]: [250] } };
  assert.deepEqual(await splitOf(db, rent.group), { payer: null, ...fitted });

  // The day after it was due at 09:00, for everyone who is still in the Space.
  await db.query("select public.enqueue_recurring_overdue_confirmation_nudges_v1($1)", [`${day(0)}T09:05:00Z`]);
  const nudges = await rows(db, "select id, user_id from public.notification_events where event_type = 'recurring_reminder' and payload ->> 'phase' = 'overdue'");
  assert.deepEqual(nudges.map((nudge) => nudge.user_id).sort(), [ana, ben, cat].sort());
  const [{ claimed, early }] = await rows(db, "select public.claim_notification_event($1) claimed, (now() at time zone 'utc')::time < time '09:00' early", [nudges[0].id]);
  assert.equal(claimed, !early, "before 09:00 it waits");

  // Ben confirms two dates that never became due before, one of them queued with the old split.
  const old = { splitType: "amount", memberSplits: [[ana, 4], [ben, 2], [cat, 2], [dan, 2]].map(([userId, amount]) => ({ userId, amount })) };
  assert.deepEqual(await confirm(db, ben, rent, { payer: dan, customSplits: old, date: second }), { payer: ben, ...fitted });
  assert.deepEqual(await confirm(db, cat, rent, { date: last, customSplits: { ...old, memberSplits: old.memberSplits.slice(0, 3).map((line, index) => ({ ...line, amount: [5, 2.5, 2.5][index] })) } }), { payer: cat, ...fitted });

  // Someone leaves after the conversion: the same rules.
  await end.leaves(db, space, cat);
  assert.deepEqual(await splitOf(db, rent.group), { payer: null, type: "amount", lines: { [ana]: [667], [ben]: [333] } });
});
