// A confirmed payment of a shared income series carries no split: only the
// series does. So its amount can be edited, and a new future amount re-splits
// the series. Both apps rely on this. The real edit, authorization and split
// functions and the split guard run in PGlite; tables are fixtures.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const folder = new URL("../supabase/migrations/", import.meta.url);
const migrations = await Promise.all(
  (await readdir(folder))
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .reverse()
    .map((name) => readFile(new URL(name, folder), "utf8")),
);

/** The newest definition of a function. */
function latest(name) {
  const pattern = new RegExp(
    `create (or replace )?function public\\.${name}\\(`,
    "gi",
  );
  for (const sql of migrations) {
    const start = [...sql.matchAll(pattern)].at(-1)?.index;
    if (start === undefined) continue;
    const rest = sql.slice(start);
    const quote = /\bas (\$\w*\$)/i.exec(rest);
    const body = quote.index + quote[0].length;
    return `${rest.slice(0, rest.indexOf(quote[1], body))}${quote[1]};`;
  }
  assert.fail(name);
}

const id = (n) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [creator, partner, space, series, group, payment, occurrence, ownGroup] =
  [1, 2, 3, 4, 5, 6, 7, 8].map(id);

async function database(t, { type = "income", paymentGroup = null } = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.jwt() returns jsonb language sql as $$ select '{"role":"service_role"}'::jsonb $$;
    create type public.split_type as enum ('equal', 'amount', 'percentage', 'shares');
    create table public.household_members (household_id uuid, user_id uuid);
    create function public.is_member_of_household(h uuid, u uuid) returns boolean language sql as $$
      select exists (select 1 from public.household_members where household_id = h and user_id = u) $$;
    create function public.is_admin_or_owner_of_household(uuid, uuid) returns boolean language sql as 'select false';
    create function public.recurring_user_wall_now_v1(uuid) returns timestamp language sql as $$ select timestamp '2026-12-23 12:00' $$;
    create function public.households_apply_expense_patch_v3(uuid, jsonb) returns void language sql as '';
    create table public.accounts (id uuid primary key, user_id uuid, household_id uuid, currency text, is_archived boolean default false);
    create table public.expenses (
      id uuid primary key, user_id uuid, household_id uuid, type text, amount_cents bigint, currency text default 'EUR',
      date date, merchant text, raw_text text, account_id uuid, split_group_id uuid, privacy_scope text default 'full',
      is_recurring boolean default false, recurrence_rule jsonb, parent_recurring_id uuid, deleted_at timestamptz);
    create table public.recurring_occurrences (
      id uuid primary key, recurring_id uuid, scheduled_occurrence_date date, status text, actual_transaction_id uuid,
      paid_date date, amount_cents bigint, split_group_id uuid);
    create table public.recurring_series_terms (series_id uuid, through_date date);
    create table public.expense_split_groups (
      id uuid primary key, household_id uuid, expense_id uuid, payer_user_id uuid, split_type public.split_type,
      currency text, total_amount_cents bigint, description text, is_recurring_template boolean default false);
    create table public.expense_split_lines (
      id uuid primary key default gen_random_uuid(), split_group_id uuid, user_id uuid, amount_cents bigint,
      percentage numeric, shares integer, is_settled boolean default false, settled_at timestamptz,
      created_at timestamptz default now(), unique (split_group_id, user_id));
    create table public.household_settlement_finalized_split_groups (
      split_group_id uuid primary key, completed_at timestamptz, validation_profile text,
      legacy_parent_household_mismatch boolean, legacy_parent_currency_mismatch boolean,
      legacy_parent_amount_mismatch boolean, legacy_rounding_delta_cents bigint);
    create table public.household_settlement_event_allocations_v2 (expense_id uuid, split_group_id uuid, split_line_id uuid);
    create table public.household_settlement_cycle_baseline_lines (expense_id uuid, split_group_id uuid, split_line_id uuid);
    create table public.household_settlement_legacy_cutover_lines_v3 (expense_id uuid, split_group_id uuid, split_line_id uuid);
  `);
  for (const name of [
    "recurring_occurrence_authorize_v1",
    "recurring_series_manage_authorize_v1",
    "recurring_slot_is_historical_v1",
    "recurring_occurrence_has_settlement_activity_v1",
    "households_commit_recurring_template_split_v1",
    "recurring_template_split_future_amount_v1",
    "update_recurring_occurrence_v1",
    "households_guard_expense_split_parent_v3",
  ])
    await db.exec(latest(name));
  await db.exec(`
    insert into public.household_members values ('${space}', '${creator}'), ('${space}', '${partner}');
    insert into public.expenses (id, user_id, household_id, type, amount_cents, date, split_group_id, is_recurring, recurrence_rule)
      values ('${series}', '${creator}', '${space}', '${type}', 3000, '2026-11-20', '${group}', true, '{"frequency":"monthly"}');
    insert into public.expense_split_groups values
      ('${group}', '${space}', '${series}', '${creator}', 'equal', 'EUR', 3000, '', true);
    insert into public.expense_split_lines (split_group_id, user_id, amount_cents)
      values ('${group}', '${creator}', 1500), ('${group}', '${partner}', 1500);
    insert into public.expenses (id, user_id, household_id, type, amount_cents, date, split_group_id, parent_recurring_id)
      values ('${payment}', '${creator}', '${space}', '${type}', 3000, '2026-12-20', ${paymentGroup ? `'${paymentGroup}'` : "null"}, '${series}');
    insert into public.recurring_occurrences values
      ('${occurrence}', '${series}', '2026-12-20', 'confirmed', '${payment}', '2026-12-20', 3000, ${paymentGroup ? `'${paymentGroup}'` : "null"});
    create trigger guard before update of household_id, amount_cents, currency, split_group_id, account_id
      on public.expenses for each row execute function public.households_guard_expense_split_parent_v3();
  `);
  return {
    edit: (cents, { future = false, by = creator } = {}) =>
      db.query(
        `select public.update_recurring_occurrence_v1(p_actor_user_id => $1, p_recurring_id => $2,
          p_scheduled_occurrence_date => '2026-12-20', p_amount_cents => $3, p_update_future_amount => $4)`,
        [by, series, cents, future],
      ),
    amounts: async () => {
      const { rows } = await db.query(`
        select (select amount_cents from public.expenses where id = '${payment}') as payment,
          (select amount_cents from public.recurring_occurrences) as occurrence,
          (select amount_cents from public.expenses where id = '${series}') as series,
          (select total_amount_cents from public.expense_split_groups where id = '${group}') as split,
          (select array_agg(amount_cents::int order by user_id) from public.expense_split_lines) as lines`);
      const { lines, ...rest } = rows[0];
      return [...Object.values(rest).map(Number), lines];
    },
  };
}

test("a shared income payment takes a new amount; the series keeps its split", async (t) => {
  const { edit, amounts } = await database(t);
  await edit(3500, { by: partner });
  assert.deepEqual(await amounts(), [3500, 3500, 3000, 3000, [1500, 1500]]);
});

test("a new future amount of a shared income re-splits the series", async (t) => {
  const { edit, amounts } = await database(t);
  await edit(3501, { future: true });
  assert.deepEqual(await amounts(), [3501, 3501, 3501, 3501, [1751, 1750]]);
});

test("a payment with its own split still keeps its amount", async (t) => {
  const { edit, amounts } = await database(t, {
    type: "expense",
    paymentGroup: ownGroup,
  });
  await assert.rejects(edit(3500), /OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED/);
  assert.deepEqual(await amounts(), [3000, 3000, 3000, 3000, [1500, 1500]]);
});
