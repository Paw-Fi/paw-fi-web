import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = name => readFile(new URL("../supabase/migrations/" + name, import.meta.url), "utf8");

async function loadFunctions(db, name, functions) {
  const source = await migration(name);
  for (const fn of functions) {
    const start = source.indexOf("create or replace function public." + fn + "(");
    const end = source.indexOf("$$;", source.indexOf("as $$", start) + 5);
    assert.ok(start >= 0 && end > start, fn);
    await db.exec(source.slice(start, end + 3));
  }
}

test("zero-priced subscriptions pause scheduling and resume on the same series", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const scalar = async (sql, args = []) => (await db.query(sql, args)).rows[0].value;
  await db.exec(`
    create role anon; create role authenticated; create role service_role; create schema auth;
    create function auth.jwt() returns jsonb language sql as $$ select '{"role":"service_role"}'::jsonb $$;
    create type split_type as enum ('equal','amount','shares','percentage');
    create table households(id uuid primary key, is_portfolio bool default false);
    create table household_members(household_id uuid, user_id uuid);
    create function is_member_of_household(h uuid,u uuid) returns boolean language sql as $$
      select exists(select 1 from public.household_members where household_id=h and user_id=u) $$;
    create table accounts(id uuid, household_id uuid, user_id uuid, currency text, is_archived bool);
    create table user_contacts(id uuid, user_id uuid, preferred_timezone text, updated_at timestamptz);
    create table expenses(id uuid primary key default gen_random_uuid(), user_id uuid, contact_id uuid,
      household_id uuid, category text, raw_text text, date date default current_date,
      amount_cents bigint, currency text default 'USD', type text default 'expense',
      is_recurring bool default true, recurrence_rule jsonb, provider text, bank_account_id uuid,
      provider_fields jsonb, split_group_id uuid, account_id uuid, created_at timestamptz,
      updated_at timestamptz, deleted_at timestamptz, merchant text, merchant_id uuid,
      merchant_structured_name text, receipt_image_url text, source text, user_overrides jsonb);
    create table recurring_occurrences(recurring_id uuid, scheduled_occurrence_date date, status text);
    create table expense_split_groups(id uuid primary key, household_id uuid, expense_id uuid,
      payer_user_id uuid, currency text, split_type split_type, total_amount_cents bigint,
      description text, is_recurring_template boolean default false, updated_at timestamptz);
    create table expense_split_lines(split_group_id uuid references expense_split_groups on delete cascade,
      user_id uuid, amount_cents bigint, percentage numeric, shares integer, is_settled boolean,
      settled_at timestamptz, settled_by_user_id uuid, settlement_note text, updated_at timestamptz,
      primary key(split_group_id,user_id));
    create table household_settlement_event_allocations_v2(split_group_id uuid, expense_id uuid);
    create table household_settlement_finalized_split_groups(split_group_id uuid primary key,
      completed_at timestamptz, validation_profile text, legacy_parent_household_mismatch boolean,
      legacy_parent_currency_mismatch boolean, legacy_parent_amount_mismatch boolean, legacy_rounding_delta_cents bigint);
    create table cron_job_logs(job_name text, executed_at timestamptz, rows_affected int);
  `);
  await loadFunctions(db, "20260408170000_add_recurring_aware_wallets_and_pockets_rpcs.sql",
    ["make_clamped_calendar_date_v1","build_projected_recurring_expense_id_v1","project_recurring_occurrence_dates_v1"]);
  await loadFunctions(db, "20260718160000_plaid_lifecycle_atomicity_followup.sql", ["get_projected_scoped_recurring_expenses_v1"]);
  await loadFunctions(db, "20260716150000_fix_recurring_reminder_occurrence_selection.sql",
    ["calculate_next_occurrence_on_or_after","check_recurring_reminders"]);
  await loadFunctions(db, "20260726120000_recurring_occurrence_rpcs.sql", ["recurring_occurrence_is_scheduled_v1"]);
  await loadFunctions(db, "20260726150000_allow_recurring_confirmation_from_reminder.sql", ["recurring_user_wall_now_v1"]);
  await loadFunctions(db, "20260923140000_allow_all_recurring_occurrence_confirmation.sql",
    ["recurring_next_available_occurrence_v1","recurring_latest_actionable_occurrence_v1","recurring_actionable_occurrence_count_v1"]);
  await loadFunctions(db, "20260716143000_harden_settlement_cycles_and_breakdown.sql",
    ["households_remove_expense_split_v3","households_commit_expense_split_write_v3"]);
  await loadFunctions(db, "20260924130000_allow_merchant_identity_in_atomic_expense_patch.sql", ["households_apply_expense_patch_v3"]);
  await loadFunctions(db, "20260716143000_harden_settlement_cycles_and_breakdown.sql",
    ["households_guard_split_group_write_v3","households_guard_expense_split_parent_v3","households_cleanup_replaced_split_group_v3"]);
  await db.exec(`
    create trigger trg_guard_split_group_write_v3 before insert or update or delete on expense_split_groups
      for each row execute function households_guard_split_group_write_v3();
    create trigger trg_guard_expense_split_parent_v3 before update of household_id, amount_cents, currency, split_group_id, account_id
      on expenses for each row execute function households_guard_expense_split_parent_v3();
    create trigger trg_cleanup_replaced_split_group_v3 after update of split_group_id
      on expenses for each row execute function households_cleanup_replaced_split_group_v3();
  `);
  await db.exec(await migration("20260724170000_commit_recurring_template_split.sql"));
  await db.exec(await migration("20260726160000_skip_resolved_recurring_reminders.sql"));
  await db.exec(await migration("20261024120000_fix_split_space_move_wallet_fallback.sql"));
  await db.exec(await migration("20261129120000_zero_priced_recurring_expenses.sql"));

  const actor = await scalar("select gen_random_uuid() as value");
  const household = await scalar("insert into households(id) values(gen_random_uuid()) returning id as value");
  await db.query("insert into household_members values($1,$2)", [household, actor]);
  const rule = { frequency: "monthly", anchor_date: "2020-01-01", reminder: { enabled: true, unit: "days", value: 1 } };
  const id = await scalar("insert into expenses(user_id,amount_cents,recurrence_rule) values($1,0,$2) returning id as value", [actor, rule]);
  const state = () => scalar("select to_jsonb(e) as value from expenses e where id=$1",[id]);
  assert.equal((await state()).recurrence_rule.tracking_only, true);
  assert.equal(await scalar("select recurring_occurrence_is_scheduled_v1(recurrence_rule,'2020-01-01') as value from expenses where id=$1",[id]), false);
  assert.equal(await scalar("select recurring_actionable_occurrence_count_v1(user_id,id,recurrence_rule) as value from expenses where id=$1",[id]), 0);
  assert.equal(await scalar("select recurring_latest_actionable_occurrence_v1(user_id,id,recurrence_rule) as value from expenses where id=$1",[id]), null);
  assert.equal(await scalar("select recurring_next_available_occurrence_v1(id,recurrence_rule,current_date) as value from expenses where id=$1",[id]), null);
  assert.equal(await scalar("select count(*)::int as value from get_projected_scoped_recurring_expenses_v1($1,'personal',null,null,'2020-01-01','2020-04-01')",[actor]), 0);
  assert.equal(await scalar("select check_recurring_reminders(now()) as value"), 0);
  await db.query("insert into recurring_occurrences values($1,'2019-12-01','confirmed')", [id]);

  // Use the production shared split writer to resume and its atomic removal RPC to pause again.
  const group = await scalar("select gen_random_uuid() as value");
  const snapshot = e => ({ amount_cents:e.amount_cents, currency:e.currency, household_id:e.household_id,
    split_group_id:e.split_group_id, account_id:e.account_id });
  const resume = async cents => {
    const e = await state();
    return db.query("select households_commit_recurring_template_split_v1($1,$2,$3,$4,$1,'equal','USD',$5,null,$6,$7,null,$8)", [
      actor,id,group,household,cents,JSON.stringify([{user_id:actor,amount_cents:cents}]),snapshot(e),{recurrence_rule:rule}]);
  };
  await resume(999);
  const paid = await state();
  assert.equal(paid.amount_cents,999);
  assert.equal(paid.recurrence_rule.tracking_only, undefined);
  assert.equal(paid.recurrence_rule.anchor_date, await scalar("select current_date::text as value"));
  assert.equal(paid.recurrence_rule.reminder.enabled,true);
  assert.equal(await scalar("select is_recurring_template as value from expense_split_groups where id=$1", [group]), true);
  const pause = () => db.query("select households_remove_expense_split_v3($1,$2,$3,$4,'USD',0,null,$5)",
    [actor,id,group,household,snapshot(paid)]);
  await db.query("update expense_split_lines set is_settled=true where split_group_id=$1",[group]);
  await assert.rejects(pause,/settled_lines_is_immutable/);
  assert.equal((await state()).amount_cents,999);
  await db.query("update expense_split_lines set is_settled=false where split_group_id=$1",[group]);
  await db.query("update expense_split_groups set is_recurring_template=false where id=$1",[group]);
  await assert.rejects(pause,/Zero is only valid for a manual recurring expense/);
  await db.query("update expense_split_groups set is_recurring_template=true where id=$1",[group]);
  await pause();
  assert.equal((await state()).split_group_id,null);
  assert.equal((await state()).recurrence_rule.tracking_only,true);
  assert.equal(await scalar("select count(*)::int as value from expense_split_lines where split_group_id=$1",[group]),0);
  assert.equal(await scalar("select count(*)::int as value from recurring_occurrences where recurring_id=$1 and status='confirmed'", [id]),1);
});
