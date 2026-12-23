// Settlement and split privacy, checked against the production SQL.
//
// The fixture loads the actual settlement tables, triggers and functions from
// the migrations, in the order production applied them (20260312, 20260413,
// 20260716143000, the 20260417 allocation trigger, 20260717100500,
// 20260724153000 and 20261012160000, the last three verbatim). It seeds one
// Shared Space, records what every member can read with those definitions,
// then applies 20261212122000_settlement_privacy.sql verbatim and reads again.
//
// Not loaded: the split write guards (households_guard_split_group_write_v3,
// households_guard_expense_split_parent_v3 and the deleted-expense guards).
// They only accept or reject writes to groups and parents; the fixture writes
// valid groups directly, and no read or settlement tested here calls them.
// extensions.digest is PostgreSQL's built-in sha256(), which is exactly what
// pgcrypto's digest(data, 'sha256') returns.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");
const src = {
  joint: await migration("20251021_households_joint_accounts.sql"),
  partial: await migration("20260312_partial_settlements.sql"),
  allocations: await migration("20260413_settlement_v2_allocations.sql"),
  hotfix: await migration("20260417_settlement_v2_breakdown_adjustments_hotfix.sql"),
  cycles: await migration("20260716143000_harden_settlement_cycles_and_breakdown.sql"),
  parentMetadata: await migration("20260717100500_fix_settlement_breakdown_parent_metadata.sql"),
  recurringTemplates: await migration(
    "20260724153000_exclude_recurring_split_templates_from_settlement_reads.sql",
  ),
  mobileReads: await migration("20261012160000_complete_mobile_settlement_reads.sql"),
  privacy: await migration("20261212122000_settlement_privacy.sql"),
};

function between(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `start marker: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `end marker: ${end}`);
  return source.slice(from, to);
}

function productionFunction(source, name, prefix = "create or replace function") {
  const start = `${prefix} public.${name}(`;
  const from = source.indexOf(start);
  assert.ok(from >= 0, `production function ${name}`);
  assert.equal(source.indexOf(start, from + 1), -1, `one definition of ${name}`);
  const to = source.indexOf("\n$$;", from);
  assert.ok(to > from, `end of ${name}`);
  return source.slice(from, to + 4);
}

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const H = id(100);
const [A, B, C, D] = [1, 2, 3, 4].map(id); // owner, participant, zero line, payer
const E = { full: id(201), priv: id(202), balances: id(203), other: id(204), unscoped: id(205) };
const G = { full: id(301), priv: id(302), balances: id(303), unscoped: id(305) };

async function loadProductionSchema(db) {
  await db.exec(`
    set timezone = 'UTC';
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create schema extensions;
    create function extensions.digest(data bytea, type text) returns bytea
      language sql immutable strict as $$
      select case when type = 'sha256' then sha256(data) end;
    $$;
    create type privacy_scope as enum ('private', 'balances_only', 'full');
    create type split_type as enum ('equal', 'percentage', 'amount', 'shares');
    create table households(id uuid primary key, currency text);
    create table household_members(household_id uuid references households(id),
      user_id uuid references auth.users(id), role text default 'member',
      primary key (household_id, user_id));
    create table expenses(id uuid primary key, user_id uuid, household_id uuid,
      date date not null, amount_cents bigint not null, currency text,
      category text, raw_text text, merchant text, type text default 'expense',
      privacy_scope privacy_scope default 'full', split_group_id uuid,
      created_at timestamptz default now(), deleted_at timestamptz);
    create table expense_split_groups(id uuid primary key default gen_random_uuid(),
      household_id uuid not null references households(id) on delete cascade,
      expense_id uuid not null references expenses(id) on delete cascade,
      payer_user_id uuid not null references auth.users(id),
      split_type split_type not null, currency varchar(3) not null,
      total_amount_cents bigint not null, description text,
      created_at timestamptz default now(), updated_at timestamptz default now(),
      is_recurring_template boolean not null default false,
      recurring_occurrence_id uuid,
      constraint unique_expense_split unique (expense_id));
    create table expense_split_lines(id uuid primary key default gen_random_uuid(),
      split_group_id uuid not null references expense_split_groups(id) on delete cascade,
      user_id uuid not null references auth.users(id),
      amount_cents bigint, percentage numeric(5,2), shares integer,
      is_settled boolean default false, settled_at timestamptz,
      settled_by_user_id uuid, settlement_note text,
      created_at timestamptz default now(), updated_at timestamptz default now(),
      constraint unique_split_user unique (split_group_id, user_id));
    create table notification_events(id uuid primary key default gen_random_uuid(),
      household_id uuid, user_id uuid, event_type text not null,
      payload jsonb default '{}', created_at timestamptz default now());
  `);
  await db.exec(productionFunction(src.joint, "is_member_of_household", "CREATE OR REPLACE FUNCTION"));
  await db.exec(between(src.partial,
    "CREATE TABLE IF NOT EXISTS public.household_settlement_events (", "DO $$"));
  await db.exec(between(src.partial,
    "ALTER TABLE public.household_settlement_events ENABLE ROW LEVEL SECURITY;",
    "DROP TABLE IF EXISTS public.household_settlement_event_lines;"));
  await db.exec(between(src.allocations,
    "CREATE TABLE IF NOT EXISTS public.household_settlement_event_allocation_status_v2 (",
    "CREATE OR REPLACE FUNCTION public.households_allocate_settlement_event_v2("));
  await db.exec(between(src.cycles,
    "create sequence if not exists public.household_settlement_ledger_seq;",
    "create or replace function public.households_latest_full_settlement_boundary_v3("));
  await db.exec(productionFunction(src.cycles, "households_latest_full_settlement_boundary_v3"));
  await db.exec(between(src.cycles,
    "alter table public.household_settlement_event_allocations_v2\n  drop constraint if exists",
    "with actual as ("));
  await db.exec(between(src.cycles,
    "create or replace function public.households_prepare_settlement_event_v3()",
    "-- Allocation remains an audit/detail aid"));
  for (const name of [
    "households_allocate_settlement_event_v2",
    "households_get_pairwise_settlement_balances_v2",
    "households_settle_amount_and_notify_v3_internal",
    "households_settle_amount_and_notify_v2",
    "households_build_settlement_snapshot_v3",
    "households_get_settlement_calculation_v3",
  ]) await db.exec(productionFunction(src.cycles, name));
  await db.exec(productionFunction(src.cycles, "households_get_settlement_breakdown_v2", "create function"));
  await db.exec(between(src.hotfix,
    "CREATE OR REPLACE FUNCTION public.trg_allocate_settlement_event_v2()",
    "REVOKE EXECUTE ON FUNCTION public.households_backfill_settlement_allocations_v2"));
  await db.exec(src.parentMetadata);
  await db.exec(src.recurringTemplates);
  await db.exec(src.mobileReads);
  await db.exec(`
    alter table expense_split_groups enable row level security;
    ${between(src.joint, 'CREATE POLICY "Members can create split groups"',
      "-- Payer or admins can update split groups")}
    grant usage on schema public, auth to authenticated;
    grant select on household_settlement_events, household_settlement_event_allocations_v2,
      household_settlement_event_allocation_status_v2 to authenticated;
    grant insert on expense_split_groups to authenticated;
    grant select on household_members to authenticated;
  `);
}

async function seed(db) {
  await db.exec(`
    insert into auth.users values ('${A}'),('${B}'),('${C}'),('${D}');
    insert into households values ('${H}', 'EUR');
    insert into household_members(household_id, user_id) select '${H}', id from auth.users;
    insert into expenses(id, user_id, household_id, date, amount_cents, currency,
      category, raw_text, merchant, privacy_scope, created_at) values
      ('${E.full}', '${A}', '${H}', '2026-12-01', 9000, 'EUR', 'groceries',
        'Weekly groceries', 'Market', 'full', '2026-12-01T18:30:00Z'),
      ('${E.priv}', '${A}', '${H}', '2026-12-02', 10000, 'EUR', 'health',
        'Therapy session', 'Clinic', 'private', '2026-12-02T09:15:00Z'),
      ('${E.balances}', '${A}', '${H}', '2026-12-03', 5000, 'EUR', 'gifts',
        'Gift for D', 'Jeweller', 'balances_only', '2026-12-03T21:40:00Z'),
      ('${E.other}', '${C}', '${H}', '2026-12-04', 1200, 'EUR', 'coffee',
        'Coffee', null, 'full', '2026-12-04T08:00:00Z'),
      -- No privacy_scope: the expenses row policy hides it from other members.
      ('${E.unscoped}', '${A}', '${H}', '2026-12-05', 3000, 'EUR', 'travel',
        'Train tickets', 'Rail', null, '2026-12-05T07:05:00Z');
    insert into expense_split_groups(id, household_id, expense_id, payer_user_id,
      split_type, currency, total_amount_cents, description, created_at, updated_at) values
      ('${G.full}', '${H}', '${E.full}', '${A}', 'amount', 'EUR', 9000,
        'Weekly groceries', '2026-12-01T18:30:01Z', '2026-12-01T18:30:01Z'),
      ('${G.priv}', '${H}', '${E.priv}', '${A}', 'percentage', 'EUR', 10000,
        'Therapy session', '2026-12-02T09:15:01Z', '2026-12-02T09:15:01Z'),
      ('${G.balances}', '${H}', '${E.balances}', '${D}', 'amount', 'EUR', 5000,
        'Gift for D', '2026-12-03T21:40:01Z', '2026-12-03T21:40:01Z'),
      ('${G.unscoped}', '${H}', '${E.unscoped}', '${A}', 'equal', 'EUR', 3000,
        'Train tickets', '2026-12-05T07:05:01Z', '2026-12-05T07:05:01Z');
    insert into expense_split_lines(split_group_id, user_id, amount_cents, percentage,
      is_settled, created_at, updated_at) values
      ('${G.full}', '${A}', 3000, null, false, '2026-12-01T18:30:01Z', '2026-12-01T18:30:01Z'),
      ('${G.full}', '${B}', 3000, null, false, '2026-12-01T18:30:01Z', '2026-12-01T18:30:01Z'),
      ('${G.full}', '${C}', 3000, null, false, '2026-12-01T18:30:01Z', '2026-12-01T18:30:01Z'),
      ('${G.full}', '${D}', 0, null, false, '2026-12-01T18:30:01Z', '2026-12-01T18:30:01Z'),
      ('${G.priv}', '${A}', 6000, 60, false, '2026-12-02T09:15:01Z', '2026-12-02T09:15:01Z'),
      ('${G.priv}', '${B}', 4000, 40, false, '2026-12-02T09:15:01Z', '2026-12-02T09:15:01Z'),
      ('${G.priv}', '${C}', 0, 0, false, '2026-12-02T09:15:01Z', '2026-12-02T09:15:01Z'),
      ('${G.priv}', '${D}', 0, 0, false, '2026-12-02T09:15:01Z', '2026-12-02T09:15:01Z'),
      ('${G.balances}', '${A}', 2500, null, false, '2026-12-03T21:40:01Z', '2026-12-03T21:40:01Z'),
      ('${G.balances}', '${B}', 2500, null, false, '2026-12-03T21:40:01Z', '2026-12-03T21:40:01Z'),
      ('${G.balances}', '${C}', 0, null, false, '2026-12-03T21:40:01Z', '2026-12-03T21:40:01Z'),
      ('${G.balances}', '${D}', 0, null, false, '2026-12-03T21:40:01Z', '2026-12-03T21:40:01Z'),
      ('${G.unscoped}', '${A}', 1500, null, false, '2026-12-05T07:05:01Z', '2026-12-05T07:05:01Z'),
      ('${G.unscoped}', '${B}', 1500, null, false, '2026-12-05T07:05:01Z', '2026-12-05T07:05:01Z'),
      ('${G.unscoped}', '${C}', 0, null, false, '2026-12-05T07:05:01Z', '2026-12-05T07:05:01Z'),
      ('${G.unscoped}', '${D}', 0, null, false, '2026-12-05T07:05:01Z', '2026-12-05T07:05:01Z');
    insert into household_settlement_finalized_split_groups(split_group_id)
      values ('${G.full}'), ('${G.priv}'), ('${G.balances}'), ('${G.unscoped}');
  `);
}

const scalar = async (db, sql, values = []) => (await db.query(sql, values)).rows[0].value;
const actAs = (db, user) => db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
async function breakdown(db, user, other) {
  await actAs(db, user);
  const { rows } = await db.query(
    "select to_jsonb(b) as row from public.households_get_settlement_breakdown_v2($1, $2, 'EUR') b",
    [H, other],
  );
  return rows.map((r) => r.row);
}
async function calculation(db, user, member) {
  await actAs(db, user);
  return scalar(db, "select public.households_get_settlement_calculation_v3($1, $2, 'EUR') as value", [H, member]);
}
async function splits(db, user) {
  await actAs(db, user);
  return scalar(db, "select public.households_get_split_groups_snapshot_v1($1) as value", [H]);
}
async function settle(db, user, member, cents, mutationId, token) {
  await actAs(db, user);
  return scalar(db,
    "select public.households_settle_amount_and_notify_v2($1, $2, 'both', $3, 'EUR', $4, $5, null) as value",
    [H, member, cents, token, mutationId]);
}
async function asAuthenticated(db, user, sql) {
  await actAs(db, user);
  await db.exec("set role authenticated;");
  try {
    return (await db.query(sql)).rows;
  } finally {
    await db.exec("reset role;");
  }
}
const historyCounts = async (db, user) => ({
  events: (await asAuthenticated(db, user, "select id from household_settlement_events")).length,
  allocations: (await asAuthenticated(db, user, "select id from household_settlement_event_allocations_v2")).length,
  statuses: (await asAuthenticated(db, user,
    "select settlement_event_id from household_settlement_event_allocation_status_v2")).length,
});
const PAIRS = [[A, B], [B, A], [A, C], [C, A], [A, D], [D, A], [B, D], [D, B]];

async function readEverything(db) {
  const views = { breakdown: {}, calculation: {}, splits: {}, history: {} };
  for (const [user, other] of PAIRS) {
    views.breakdown[`${user}:${other}`] = await breakdown(db, user, other);
    views.calculation[`${user}:${other}`] = await calculation(db, user, other);
  }
  for (const user of [A, B, C, D]) {
    views.splits[user] = await splits(db, user);
    views.history[user] = await historyCounts(db, user);
  }
  return views;
}

// Builds the Space with the pre-migration definitions, records every read,
// then applies the privacy migration.
async function preparedSpace(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await loadProductionSchema(db);
  await seed(db);

  // A settlement in the B->A pair, so its history exists before the policies change.
  const opening = await calculation(db, B, A);
  const paid = await settle(db, B, A, 1000, "b-pays-a-before", opening.snapshot_token);
  assert.equal(paid.status, "applied");

  const before = await readEverything(db);

  // Any member could insert a split group directly, which blocks settlement reads.
  await actAs(db, C);
  await db.exec("set role authenticated;");
  try {
    await db.query(
      `insert into expense_split_groups(household_id, expense_id, payer_user_id, split_type, currency, total_amount_cents)
       values ($1, $2, $3, 'amount', 'EUR', 1200)`, [H, E.other, C]);
  } finally {
    await db.exec("reset role;");
  }
  await assert.rejects(() => splits(db, A), /settlement_data_incomplete_split_group/);
  await db.query("delete from expense_split_groups where expense_id = $1", [E.other]);

  await db.exec(src.privacy);
  return { db, before };
}

const rowOf = (rows, splitGroupId) => rows.find((row) => row.split_group_id === splitGroupId);
const groupOf = (snapshot, groupId) => snapshot.splits.find((group) => group.id === groupId);
function assertRedactedRow(row, shareCents, day) {
  assert.ok(row, "the participant still sees the row");
  assert.equal(row.expense_id, null);
  assert.equal(row.expense_description, null);
  assert.equal(row.expense_category, null);
  assert.equal(row.expense_raw_text, null);
  assert.equal(row.expense_type, null);
  assert.equal(row.total_amount_cents, shareCents);
  assert.equal(row.remaining_amount_cents, shareCents);
  assert.equal(row.expense_date, `${day}T00:00:00+00:00`);
}
const linesTotal = (group) => group.expense_split_lines.reduce((sum, line) => sum + line.amount_cents, 0);

test("before the migration every disclosure is reproducible", async (t) => {
  const { before } = await preparedSpace(t);
  // 1. The breakdown gave B the private transaction's metadata, total and id.
  const leaked = rowOf(before.breakdown[`${B}:${A}`], G.priv);
  assert.equal(leaked.expense_raw_text, "Therapy session");
  assert.equal(leaked.expense_description, "Therapy session");
  assert.equal(leaked.expense_category, "health");
  assert.equal(leaked.expense_type, "expense");
  assert.equal(leaked.total_amount_cents, 10000);
  assert.equal(leaked.expense_id, E.priv);
  assert.equal(leaked.expense_date, "2026-12-02T09:15:00+00:00");
  // 1b. The settlement snapshot returned the same rows.
  assert.deepEqual(before.calculation[`${B}:${A}`].rows, before.breakdown[`${B}:${A}`]);
  // 2. C, who owes nothing on either private transaction, read both groups.
  const cPrivate = groupOf(before.splits[C], G.priv);
  assert.equal(cPrivate.description, "Therapy session");
  assert.equal(cPrivate.total_amount_cents, 10000);
  assert.equal(cPrivate.expense_split_lines.length, 4);
  assert.equal(groupOf(before.splits[C], G.balances).description, "Gift for D");
  assert.equal(groupOf(before.splits[C], G.unscoped).description, "Train tickets");
  assert.equal(rowOf(before.breakdown[`${B}:${A}`], G.unscoped).expense_raw_text, "Train tickets");
  // 3. C and D read the B->A settlement history.
  assert.deepEqual(before.history[C], { events: 1, allocations: 1, statuses: 1 });
  assert.deepEqual(before.history[D], { events: 1, allocations: 1, statuses: 1 });
});

test("the migration can be applied again without changing any answer", async (t) => {
  const { db } = await preparedSpace(t);
  const once = await readEverything(db);
  await db.exec(src.privacy);
  assert.deepEqual(await readEverything(db), once);
});

test("full transactions and the owner's view are unchanged for every member", async (t) => {
  const { db, before } = await preparedSpace(t);
  const after = await readEverything(db);
  for (const user of [A, B, C, D]) {
    assert.deepEqual(groupOf(after.splits[user], G.full), groupOf(before.splits[user], G.full));
  }
  assert.deepEqual(after.splits[A], before.splits[A]);
  for (const [user, other] of PAIRS) {
    const key = `${user}:${other}`;
    assert.deepEqual(rowOf(after.breakdown[key], G.full), rowOf(before.breakdown[key], G.full));
  }
  for (const key of [`${A}:${B}`, `${A}:${C}`, `${C}:${A}`, `${A}:${D}`]) {
    assert.deepEqual(after.breakdown[key], before.breakdown[key]);
    assert.deepEqual(after.calculation[key], before.calculation[key]);
  }
});

test("the breakdown shows a participant only their share and the day", async (t) => {
  const { db } = await preparedSpace(t);
  // B owes A on A's private transaction.
  assertRedactedRow(rowOf(await breakdown(db, B, A), G.priv), 4000, "2026-12-02");
  // A transaction without a privacy_scope is not 'full' either.
  assertRedactedRow(rowOf(await breakdown(db, B, A), G.unscoped), 1500, "2026-12-05");
  assert.equal(rowOf(await breakdown(db, A, B), G.unscoped).expense_raw_text, "Train tickets");
  // D paid for A's balances-only transaction: D sees what A and B owe, nothing more.
  assertRedactedRow(rowOf(await breakdown(db, D, A), G.balances), 2500, "2026-12-03");
  assertRedactedRow(rowOf(await breakdown(db, D, B), G.balances), 2500, "2026-12-03");
  assertRedactedRow(rowOf(await breakdown(db, B, D), G.balances), 2500, "2026-12-03");
  // The owner still sees everything.
  const owner = rowOf(await breakdown(db, A, B), G.priv);
  assert.equal(owner.expense_raw_text, "Therapy session");
  assert.equal(owner.total_amount_cents, 10000);
  assert.equal(owner.expense_id, E.priv);
  // C owes nothing on either private transaction.
  const cRows = await breakdown(db, C, A);
  assert.deepEqual(cRows.map((row) => row.split_group_id), [G.full]);
});

test("the settlement snapshot is redacted and settling still verifies its token", async (t) => {
  const { db, before } = await preparedSpace(t);
  assert.doesNotMatch(src.privacy,
    /function public\.(households_build_settlement_snapshot_v3|households_get_settlement_calculation_v3|households_settle_amount_and_notify_v3_internal)\b/);

  const bView = await calculation(db, B, A);
  assert.deepEqual(bView.rows, await breakdown(db, B, A));
  assertRedactedRow(rowOf(bView.rows, G.priv), 4000, "2026-12-02");
  assert.equal(bView.net_cents, before.calculation[`${B}:${A}`].net_cents);
  // The owner's token is unchanged; B's changes once because B's rows changed.
  assert.equal((await calculation(db, A, B)).snapshot_token, before.calculation[`${A}:${B}`].snapshot_token);
  assert.notEqual(bView.snapshot_token, before.calculation[`${B}:${A}`].snapshot_token);

  // A token read before the deploy is refused once, without any effect.
  const stale = await settle(db, B, A, 500, "b-stale", before.calculation[`${B}:${A}`].snapshot_token);
  assert.equal(stale.status, "snapshot_conflict");
  assert.equal(stale.applied_amount_cents, 0);
  assert.equal(stale.result_snapshot_token, bView.snapshot_token);

  // The token the redacted read returns is the one the settle RPC rebuilds.
  const applied = await settle(db, B, A, 2000, "b-pays-a", bView.snapshot_token);
  assert.equal(applied.status, "applied");
  assert.equal(applied.applied_amount_cents, 2000);
  assert.equal(applied.pair_balance_after_cents, bView.net_cents - 2000);
  const afterPayment = await calculation(db, B, A);
  assert.equal(applied.result_snapshot_token, afterPayment.snapshot_token);
  const replay = await settle(db, B, A, 2000, "b-pays-a", bView.snapshot_token);
  assert.equal(replay.replayed, true);
  assert.equal(replay.settlement_event_id, applied.settlement_event_id);

  // The payer who is not the owner settles the whole pair with a redacted read.
  const dView = await calculation(db, D, A);
  assert.equal(dView.net_cents, -2500);
  assertRedactedRow(rowOf(dView.rows, G.balances), 2500, "2026-12-03");
  const cleared = await settle(db, D, A, 2500, "d-settles-a", dView.snapshot_token);
  assert.equal(cleared.status, "applied");
  assert.equal(cleared.cleared_pair_balance, true);
  assert.equal((await calculation(db, A, D)).net_cents, 0);
});

test("split groups go only to the owner and the participants, redacted", async (t) => {
  const { db } = await preparedSpace(t);
  const owner = await splits(db, A);
  assert.equal(groupOf(owner, G.priv).description, "Therapy session");
  assert.equal(groupOf(owner, G.priv).expense_split_lines.length, 4);

  const c = await splits(db, C);
  assert.deepEqual(c.splits.map((group) => group.id), [G.full]);
  assert.equal(c.split_count, 1);

  const b = await splits(db, B);
  assert.deepEqual(b.splits.map((group) => group.id).sort(),
    [G.full, G.priv, G.balances, G.unscoped].sort());
  for (const [groupId, day, share] of [
    [G.priv, "2026-12-02", 4000], [G.balances, "2026-12-03", 2500], [G.unscoped, "2026-12-05", 1500],
  ]) {
    const group = groupOf(b, groupId);
    assert.equal(group.description, null);
    assert.equal(group.split_type, "amount");
    assert.equal(group.recurring_occurrence_id, null);
    assert.equal(group.created_at, `${day}T00:00:00+00:00`);
    assert.equal(group.updated_at, `${day}T00:00:00+00:00`);
    assert.equal(group.total_amount_cents, share);
    assert.deepEqual(group.expense_split_lines.map((line) => [line.user_id, line.amount_cents]), [[B, share]]);
    const [line] = group.expense_split_lines;
    assert.equal(line.percentage, null);
    assert.equal(line.shares, null);
    assert.equal(line.created_at, `${day}T00:00:00+00:00`);
    assert.equal(line.is_settled, false);
  }
  // The expense id stays: Edge Functions refuse it to anyone but the owner.
  assert.equal(groupOf(b, G.priv).expense_id, E.priv);
  assert.equal(groupOf(b, G.priv).payer_user_id, A);

  const d = await splits(db, D);
  assert.deepEqual(d.splits.map((group) => group.id).sort(), [G.full, G.balances].sort());
  const paidByD = groupOf(d, G.balances);
  assert.equal(paidByD.description, null);
  assert.deepEqual(paidByD.expense_split_lines.map((line) => [line.user_id, line.amount_cents]),
    [[A, 2500], [B, 2500], [C, 0], [D, 0]]);
  assert.equal(paidByD.total_amount_cents, 5000);

  // Every returned group keeps the invariant Desktop checks: lines sum to the total.
  for (const snapshot of [owner, b, c, d]) {
    assert.equal(snapshot.split_count, snapshot.splits.length);
    for (const group of snapshot.splits) assert.equal(linesTotal(group), group.total_amount_cents);
  }
});

test("settlement history is readable only by the two members of a pair", async (t) => {
  const { db } = await preparedSpace(t);
  assert.deepEqual(await historyCounts(db, A), { events: 1, allocations: 1, statuses: 1 });
  assert.deepEqual(await historyCounts(db, B), { events: 1, allocations: 1, statuses: 1 });
  assert.deepEqual(await historyCounts(db, C), { events: 0, allocations: 0, statuses: 0 });
  assert.deepEqual(await historyCounts(db, D), { events: 0, allocations: 0, statuses: 0 });
  // The members' own snapshot read (SECURITY DEFINER) is unaffected.
  await actAs(db, A);
  const events = await scalar(db, "select public.households_get_settlement_events_snapshot_v1($1) as value", [H]);
  assert.equal(events.event_count, 1);
});

test("members can no longer insert split groups directly", async (t) => {
  const { db } = await preparedSpace(t);
  await actAs(db, C);
  await db.exec("set role authenticated;");
  try {
    await assert.rejects(() => db.query(
      `insert into expense_split_groups(household_id, expense_id, payer_user_id, split_type, currency, total_amount_cents)
       values ($1, $2, $3, 'amount', 'EUR', 1200)`, [H, E.other, C]), /row-level security/);
  } finally {
    await db.exec("reset role;");
  }
  assert.equal((await splits(db, A)).split_count, 4);
});

// A payment whose reply was lost waits on the device, sometimes for days, and
// is then sent again under its key (Mobile and Desktop outbox, B-28).
test("a payment sent again later is recorded once, whatever changed since", async (t) => {
  const { db } = await preparedSpace(t);
  await db.exec(await migration("20261217102000_former_member_settlement_pair.sql"));
  const recorded = () => scalar(db, "select count(*)::int as value from household_settlement_events");
  const leave = (user) => db.query("delete from household_members where user_id = $1", [user]);
  const { snapshot_token: token } = await calculation(db, B, A);
  const count = await recorded();

  // Another account on the same device can't record it, nor use up its key.
  const asOther = await settle(db, C, A, 1000, "lost-reply", token);
  assert.equal(asOther.status, "snapshot_conflict");
  assert.equal(await recorded(), count);

  const first = await settle(db, B, A, 1000, "lost-reply", token);
  assert.equal(first.status, "applied");
  const again = async (label) => {
    const answer = await settle(db, B, A, 1000, "lost-reply", token);
    assert.equal(answer.replayed, true, label);
    assert.equal(answer.status, "applied", label);
    assert.equal(answer.settlement_event_id, first.settlement_event_id, label);
  };
  await again("at once");

  // A new expense, then everything paid: nothing is owed any more.
  await db.exec(`
    insert into expense_split_groups(id, household_id, expense_id, payer_user_id,
      split_type, currency, total_amount_cents) values
      ('${id(304)}', '${H}', '${E.other}', '${A}', 'amount', 'EUR', 1200);
    insert into expense_split_lines(split_group_id, user_id, amount_cents)
      values ('${id(304)}', '${B}', 1200);
    insert into household_settlement_finalized_split_groups values ('${id(304)}');
  `);
  await again("after a new expense");
  const open = await calculation(db, B, A);
  assert.equal(open.net_cents, 7700);
  assert.equal((await settle(db, B, A, 7700, "rest", open.snapshot_token)).status, "applied");
  await again("with nothing owed");
  // A payment that never arrived is not recorded on the changed balance.
  assert.equal((await settle(db, B, A, 500, "never-arrived", open.snapshot_token)).status, "snapshot_conflict");

  await leave(B);
  await again("after the payer left");
  await leave(A);
  await again("after both left");
  assert.equal(await recorded(), count + 2);

  // The other person's account is gone, and with it everything between the
  // two; then the Space. The clients recognize these two messages.
  await db.exec(`
    insert into household_members(household_id, user_id) values ('${H}', '${B}');
    delete from household_settlement_requests_v2;
    delete from household_settlement_events;
    delete from expense_split_groups;
  `);
  await assert.rejects(() => settle(db, B, A, 1000, "lost-reply", token),
    { code: "P0001", message: /: member not member of household$/ });
  await db.exec("delete from household_members");
  await assert.rejects(() => settle(db, B, A, 1000, "lost-reply", token),
    { code: "P0001", message: /: actor not member of household$/ });
});

test("a payment that first arrives after its sender left is still recorded", async (t) => {
  const { db } = await preparedSpace(t);
  await db.exec(await migration("20261217102000_former_member_settlement_pair.sql"));
  const { snapshot_token: token, net_cents: owed } = await calculation(db, B, A);
  await db.query("delete from household_members where user_id = $1", [B]);
  const paid = await settle(db, B, A, 1000, "sent-after-leaving", token);
  assert.equal(paid.status, "applied");
  assert.equal(paid.pair_balance_after_cents, owed - 1000);
});
