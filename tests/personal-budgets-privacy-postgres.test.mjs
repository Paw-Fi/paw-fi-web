// Personal budgets (shared_budgets): the policies of
// 20250122_add_personal_budgets and 20251021_households_joint_accounts, then
// 20261212151000_personal_budgets_stay_personal, on PGlite.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (name) => readFile(migrationFixtureURL(name), "utf8");
const between = (source, start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} … ${end}`);
  return source.slice(from, to);
};
const typeAware = between(
  await read("20250122_add_personal_budgets.sql"),
  'DROP POLICY IF EXISTS "Users can view budgets for their households" ON public.shared_budgets;',
  "-- 3. Backfill existing budgets as household type",
);
const spaceWide = between(
  await read("20251021_households_joint_accounts.sql"),
  "-- ========== SHARED BUDGETS RLS ==========",
  "-- ========== SHARING PREFERENCES RLS ==========",
);
const release = await read("20261212151000_personal_budgets_stay_personal.sql");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [OWNER, MEMBER] = [id(1), id(2)];
const SPACE = id(100);
const [SPACE_BUDGET, OWNER_PERSONAL, MEMBER_PERSONAL] = [id(11), id(12), id(13)];

async function database(t, { withTypeAware = true } = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql stable
      as $$ select nullif(current_setting('test.actor', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
    create table public.household_members(household_id uuid, user_id uuid, role text default 'member');
    create table public.shared_budgets(
      id uuid primary key, household_id uuid, user_id uuid,
      budget_type text not null, amount_cents bigint not null);
    alter table public.shared_budgets enable row level security;
    grant select, insert, update, delete on public.shared_budgets, public.household_members to authenticated;
    insert into public.household_members values ('${SPACE}', '${OWNER}', 'owner'), ('${SPACE}', '${MEMBER}', 'member');
    insert into public.shared_budgets values
      ('${SPACE_BUDGET}', '${SPACE}', null, 'household', 100000),
      ('${OWNER_PERSONAL}', '${SPACE}', '${OWNER}', 'personal', 50000),
      ('${MEMBER_PERSONAL}', '${SPACE}', '${MEMBER}', 'personal', 30000);
  `);
  if (withTypeAware) await db.exec(typeAware);
  await db.exec(spaceWide);
  return db;
}

async function as(db, user, sql, values = []) {
  await db.query("select set_config('test.actor', $1, false)", [user]);
  await db.exec("set role authenticated");
  try {
    return (await db.query(sql, values)).rows;
  } finally {
    await db.exec("reset role");
  }
}
const visible = async (db, user) =>
  (await as(db, user, "select id from public.shared_budgets order by id")).map((row) => row.id);
const amountOf = async (db, budget) =>
  Number((await db.query("select amount_cents from public.shared_budgets where id = $1", [budget])).rows[0].amount_cents);

test("before: a member reads, and the owner rewrites, another member's personal budget", async (t) => {
  const db = await database(t);
  assert.deepEqual(await visible(db, MEMBER), [SPACE_BUDGET, OWNER_PERSONAL, MEMBER_PERSONAL]);
  await as(db, OWNER, "update public.shared_budgets set amount_cents = 1 where id = $1", [MEMBER_PERSONAL]);
  assert.equal(await amountOf(db, MEMBER_PERSONAL), 1);
});

test("after: personal budgets are their owner's; the Space's budget is every member's", async (t) => {
  const db = await database(t);
  await db.exec(release);
  assert.deepEqual(await visible(db, MEMBER), [SPACE_BUDGET, MEMBER_PERSONAL]);
  assert.deepEqual(await visible(db, OWNER), [SPACE_BUDGET, OWNER_PERSONAL]);
  // The owner can no longer change or delete a member's personal budget.
  await as(db, OWNER, "update public.shared_budgets set amount_cents = 1 where id = $1", [MEMBER_PERSONAL]);
  await as(db, OWNER, "delete from public.shared_budgets where id = $1", [MEMBER_PERSONAL]);
  assert.equal(await amountOf(db, MEMBER_PERSONAL), 30000);
  // What the apps do still works: the owner manages the Space's budget,
  // and each member their own personal budget, including creating one.
  await as(db, OWNER, "update public.shared_budgets set amount_cents = 120000 where id = $1", [SPACE_BUDGET]);
  assert.equal(await amountOf(db, SPACE_BUDGET), 120000);
  await as(db, MEMBER, "update public.shared_budgets set amount_cents = 35000 where id = $1", [MEMBER_PERSONAL]);
  assert.equal(await amountOf(db, MEMBER_PERSONAL), 35000);
  await as(db, MEMBER,
    "insert into public.shared_budgets values ($1, $2, $3, 'personal', 9000)", [id(14), SPACE, MEMBER]);
  // A plain member still cannot create the Space's budget.
  await assert.rejects(
    as(db, MEMBER, "insert into public.shared_budgets values ($1, $2, null, 'household', 1)", [id(15), SPACE]),
    /row-level security/,
  );
  await db.exec(release);
  assert.deepEqual(await visible(db, OWNER), [SPACE_BUDGET, OWNER_PERSONAL]);
});

test("after, on a database that never got the type-aware rules: they are created", async (t) => {
  const db = await database(t, { withTypeAware: false });
  await db.exec(release);
  assert.deepEqual(await visible(db, MEMBER), [SPACE_BUDGET, MEMBER_PERSONAL]);
  await as(db, OWNER, "update public.shared_budgets set amount_cents = 120000 where id = $1", [SPACE_BUDGET]);
  assert.equal(await amountOf(db, SPACE_BUDGET), 120000);
  await as(db, MEMBER, "update public.shared_budgets set amount_cents = 35000 where id = $1", [MEMBER_PERSONAL]);
  assert.equal(await amountOf(db, MEMBER_PERSONAL), 35000);
  const { rows } = await db.query(
    "select count(*)::int as n from pg_policies where tablename = 'shared_budgets'");
  assert.equal(rows[0].n, 4);
});
