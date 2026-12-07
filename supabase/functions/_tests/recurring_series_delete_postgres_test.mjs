import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { recurringLifecycleRequest } from "../shared/recurring-lifecycle-request.ts";

const { PGlite } = await import(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const migrations = new URL("../../migrations/", import.meta.url);
const owner = "11111111-1111-4111-8111-111111111111";
const member = "22222222-2222-4222-8222-222222222222";
const series = "33333333-3333-4333-8333-333333333333";
const household = "44444444-4444-4444-8444-444444444444";
const db = new PGlite();

before(async () => {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users (id uuid primary key);
    insert into auth.users values ('${owner}'), ('${member}');
    create function auth.jwt() returns jsonb language sql as
      $$select '{"role":"service_role"}'::jsonb$$;
    create function auth.uid() returns uuid language sql as $$select null::uuid$$;
    create table expenses (
      id uuid primary key default gen_random_uuid(), user_id uuid, household_id uuid,
      privacy_scope text not null default 'full', is_recurring boolean default false,
      amount_cents bigint not null default 100,
      currency text not null default 'USD',
      category text,
      account_id uuid, split_group_id uuid,
      provider_fields jsonb,
      recurrence_rule jsonb, parent_recurring_id uuid, deleted_at timestamptz,
      deleted_reason text, updated_at timestamptz, created_at timestamptz,
      date date not null default date '2020-01-01', type text default 'expense', raw_text text,
      provider text, bank_account_id uuid, scheduled_occurrence_date date, idempotency_key text
    );
    create table recurring_occurrences (
      recurring_id uuid, actual_transaction_id uuid, scheduled_occurrence_date date,
      status text not null default 'pending', split_group_id uuid, amount_cents bigint,
      currency text, paid_date date, confirmation_source text, confirmed_at timestamptz,
      confirmed_by_user_id uuid references auth.users(id) on delete set null,
      idempotency_key text, request_fingerprint text,
      updated_at timestamptz not null default clock_timestamp(),
      was_skipped_before_confirmation boolean not null default false,
      unique(recurring_id, scheduled_occurrence_date), unique(recurring_id, idempotency_key),
      constraint recurring_occurrences_status_check check (status in ('pending','confirmed','skipped'))
    );
    create table recurring_transaction_reminders_sent (expense_id uuid, occurrence_date date);
    create table notification_events (event_type text, is_sent boolean, payload jsonb, id uuid default gen_random_uuid());
    create table expense_split_groups (id uuid primary key default gen_random_uuid());
    create table accounts (id uuid primary key, user_id uuid, household_id uuid,
      currency text not null, is_archived boolean not null default false);
    create function recurring_recipient_wall_now_v1(uuid,timestamptz) returns timestamp language sql as
      $$select coalesce(nullif(current_setting('fixture.wall_now', true), '')::timestamp,
        $2 at time zone 'America/Los_Angeles')$$;
    create function is_member_of_household(uuid,uuid) returns boolean language sql as
      $$select $1 = '${household}'::uuid and $2 = '${member}'::uuid$$;
    create function recurring_read_template_v1(uuid,uuid) returns public.expenses language sql as
      $$select e from public.expenses e where e.id = $2 and e.user_id = $1$$;
    create function recurring_latest_actionable_occurrence_v1(uuid,uuid,jsonb) returns date language sql as
      $$select date '2020-01-03'$$;
    create function build_projected_recurring_expense_id_v1(text,date) returns text language sql as
      $$select 'recurring_' || $1 || '_' || to_char($2, 'YYYYMMDD')$$;
  `);
  for (const [migration, name] of [
    ["20260408170000_add_recurring_aware_wallets_and_pockets_rpcs.sql", "make_clamped_calendar_date_v1"],
    ["20260408170000_add_recurring_aware_wallets_and_pockets_rpcs.sql", "project_recurring_occurrence_dates_v1"],
    ["20260716150000_fix_recurring_reminder_occurrence_selection.sql", "calculate_next_occurrence_on_or_after"],
    ["20260726120000_recurring_occurrence_rpcs.sql", "recurring_occurrence_is_scheduled_v1"],
    ["20260729130000_recurring_lazy_read_rpcs.sql", "recurring_previous_occurrence_on_or_before_v1"],
    ["20260726120000_recurring_occurrence_rpcs.sql", "confirm_recurring_occurrence_v1"],
    ["20260726200000_task14_recurring_lifecycle_fixes.sql", "skip_recurring_occurrence_v1"],
    ["20260726200000_task14_recurring_lifecycle_fixes.sql", "update_recurring_occurrence_v1"],
    ["20260730140000_include_pending_recurring_occurrence_history.sql", "list_recurring_occurrences_v2"],
  ]) {
    const source = await readFile(new URL(migration, migrations), "utf8");
    const start = source.indexOf(`create or replace function public.${name}(`);
    const end = source.indexOf("\n$$;", start);
    assert.ok(start >= 0 && end > start);
    await db.exec(source.slice(start, end + 4));
  }
  for (const migration of [
    "20260908180000_delete_recurring_series_and_occurrences.sql",
    "20261204120000_protect_recurring_series_history.sql",
    "20261204121000_stop_recurring_series.sql",
    "20261204122000_recurring_count_calendar.sql",
    "20261204123000_guard_recurring_count_rules.sql",
    "20261204124000_recurring_reminder_completion.sql",
    "20261204125000_recurring_confirmation_fingerprint.sql",
    "20261204126000_recurring_lifecycle_admission.sql",
    "20261204127000_recurring_reminder_template_guard.sql",
    "20261206120000_effective_recurring_reminder_terms.sql",
  ]) {
    await db.exec(await readFile(new URL(migration, migrations), "utf8"));
  }
});

  beforeEach(async () => {
  await db.exec(`truncate recurring_occurrences, recurring_reminder_receipts, recurring_reminder_term_boundaries, expenses,
    recurring_transaction_reminders_sent, notification_events`);
  await db.query(`insert into expenses (id,user_id,is_recurring,recurrence_rule)
    values ($1,$2,true,'{}')`, [series, owner]);
  await db.query("insert into recurring_transaction_reminders_sent (expense_id) values ($1)", [series]);
  await db.query(`insert into notification_events values
    ('recurring_reminder',false,jsonb_build_object('expense_id',$1::text)),
    ('recurring_reminder',true,jsonb_build_object('expense_id',$1::text))`, [series]);
});

after(() => db.close());

async function remove(actor = owner) {
  return (await db.query("select delete_recurring_series_v1($1,$2) as result", [actor, series])).rows[0].result;
}

test("rejects deletion when a cycle has history but no actual", async () => {
  await db.query("insert into recurring_occurrences values ($1,null)", [series]);
  assert.equal((await remove()).code, "RECURRING_HAS_HISTORY");
  assert.equal((await db.query("select * from recurring_occurrences")).rows.length, 1);
  assert.equal((await db.query("select deleted_at from expenses")).rows[0].deleted_at, null);
  assert.equal((await db.query("select * from notification_events")).rows.length, 2);
});

test("rejects deletion when legacy actuals exist without a ledger entry", async () => {
  await db.query("insert into expenses (user_id,parent_recurring_id) values ($1,$2)", [owner, series]);
  await db.query("update expenses set household_id = $1", [household]);
  assert.equal((await remove(member)).code, "RECURRING_HAS_HISTORY");
  assert.equal((await db.query("select deleted_at from expenses")).rows.filter((row) => row.deleted_at).length, 0);
});

test("keeps unauthorized callers out and permits deletion of an empty series", async () => {
  assert.equal((await remove(member)).code, "UNAUTHORIZED");
  assert.equal((await remove()).success, true);
  assert.equal((await remove()).success, true);
  assert.equal((await db.query("select deleted_reason from expenses")).rows[0].deleted_reason, "user_deleted");
  assert.equal((await db.query("select is_sent from notification_events")).rows[0].is_sent, true);
  assert.equal((await db.query("select * from recurring_transaction_reminders_sent")).rows.length, 0);
});

test("the generic user soft-delete cannot hide a recurring series with history", async () => {
  await db.query("insert into recurring_occurrences values ($1,null)", [series]);
  await assert.rejects(db.query(`update expenses set deleted_at = now(),
    deleted_reason = 'user_deleted' where id = $1`, [series]), /RECURRING_HAS_HISTORY/);
  assert.equal((await db.query("select deleted_at from expenses")).rows[0].deleted_at, null);
});

test("stop preserves history, uses the owner's due clock, and cannot be extended by a stale edit", async () => {
  await db.query(`update expenses set recurrence_rule =
    '{"anchor_date":"2020-01-01","frequency":"daily","due_time":"23:59:59"}' where id = $1`, [series]);
  await db.query("insert into recurring_occurrences values ($1,null)", [series]);
  const { rows: [{ cutoff }] } = await db.query(`select (wall_now::date -
    case when wall_now::time < time '23:59:59' then 1 else 0 end)::text as cutoff
    from (select recurring_recipient_wall_now_v1($1, clock_timestamp()) as wall_now) t`, [owner]);
  await db.query(`insert into expenses (user_id,parent_recurring_id) values ($1,$2)`, [owner, series]);
  const actuals = () => db.query("select * from expenses where parent_recurring_id = $1", [series]);
  const beforeStop = await actuals();
  await db.query(`insert into notification_events values
    ('recurring_reminder',false,jsonb_build_object('expense_id',$1::text,'occurrence_date',$2::date)),
    ('recurring_reminder',false,jsonb_build_object('expense_id',$1::text,'occurrence_date',$2::date + 1)),
    ('recurring_reminder',true,jsonb_build_object('expense_id',$1::text,'occurrence_date',$2::date + 1))`, [series, cutoff]);
  const stop = async () => (await db.query("select stop_recurring_series_v1($1,$2) as result", [owner, series])).rows[0].result;
  const stopped = await stop();
  assert.equal(stopped.recurrence_rule.end_date, cutoff);
  assert.deepEqual(await stop(), stopped);
  assert.equal((await db.query("select * from recurring_occurrences")).rows.length, 1);
  assert.equal((await db.query("select deleted_at from expenses where id = $1", [series])).rows[0].deleted_at, null);
  assert.deepEqual((await actuals()).rows, beforeStop.rows);
  assert.deepEqual((await db.query(`select is_sent from notification_events
    where payload ->> 'occurrence_date' > $1`, [cutoff])).rows, [{ is_sent: true }]);
  await assert.rejects(db.query("update expenses set recurrence_rule = '{}' where id = $1", [series]), /RECURRING_STOPPED_RULE_CHANGE/);
});

test("the backend stop foundation is not callable by deployed app roles", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    const { rows } = await db.query("select has_function_privilege($1, 'stop_recurring_series_v1(uuid,uuid)', 'EXECUTE') as allowed", [role]);
    assert.equal(rows[0].allowed, false);
  }
});

test("lifecycle dispatch requires explicit database enablement", async () => {
  await db.query(`update expenses set recurrence_rule =
    '{"anchor_date":"2020-01-01","frequency":"daily"}' where id = $1`, [series]);
  const stop = () => db.query(`select dispatch_recurring_lifecycle_v1('stop_recurring_series_v1',
    jsonb_build_object('p_actor_user_id',$1::uuid,'p_recurring_id',$2::uuid)) as result`, [owner, series]);
  await assert.rejects(stop(), /RECURRING_WRITES_DISABLED/);
  await db.exec("set moneko.recurring_lifecycle_writes = 'on'");
  try {
    assert.ok((await stop()).rows[0].result.recurrence_rule.stopped_at);
  } finally {
    await db.exec("reset moneko.recurring_lifecycle_writes");
  }
});

test("the final slot counts from the anchor across all supported cadences", async () => {
  for (const [anchor, frequency, interval, count, end] of [
    ["2024-01-31", "monthly", 1, 1, "2024-01-31"],
    ["2024-01-31", "monthly", 1, 2, "2024-02-29"],
    ["2024-01-31", "monthly", 1, 3, "2024-03-31"],
    ["2024-01-31", "monthly", 2, 4, "2024-07-31"],
    ["2024-02-29", "yearly", 1, 2, "2025-02-28"],
    ["2024-02-29", "yearly", 2, 3, "2028-02-29"],
    ["2026-03-07", "daily", 2, 3, "2026-03-11"],
    ["2026-03-07", "weekly", 2, 3, "2026-04-04"],
    ["2026-03-07", "biweekly", 1, 3, "2026-04-04"],
  ]) {
    const { rows } = await db.query(`select recurring_final_slot_date_v1($1,$2,$3,$4)::text as end`, [anchor, frequency, interval, count]);
    assert.equal(rows[0].end, end);
  }
  await assert.rejects(db.query("select recurring_final_slot_date_v1('2024-01-01', 'monthly', 1, 0)"), /OCCURRENCE_INVALID_INPUT/);
  await assert.rejects(db.query("select recurring_final_slot_date_v1('2024-01-01', 'weekly', 2147483647, 2147483647)"), /OCCURRENCE_INVALID_INPUT/);
});

test("enforces persisted count bounds and rejects legacy cadence edits", async () => {
  const rule = { anchor_date: "2096-01-31", frequency: "monthly" };
  const updateRule = (value) => db.query("update expenses set recurrence_rule = $2::jsonb where id = $1", [series, value]);
  await assert.rejects(updateRule(JSON.stringify({ ...rule, occurrence_count: 2 })), /OCCURRENCE_COUNT_WRITES_DISABLED/);
  await updateRule(JSON.stringify(rule));
  const setCount = async (count) => (await db.query("select set_recurring_count_v1($1,$2,$3,null) as rule", [owner, series, count])).rows[0].rule;
  const counted = await setCount(2);
  assert.equal(counted.end_date, "2096-02-29");
  assert.deepEqual(await setCount(2), counted);
  await assert.rejects(setCount(3), /OCCURRENCE_CONFLICT/);
  await updateRule(JSON.stringify({ ...counted, end_date: "2097-01-01" }));
  assert.equal((await db.query("select recurrence_rule from expenses")).rows[0].recurrence_rule.end_date, "2096-02-29");
  await assert.rejects(updateRule("{}"), /OCCURRENCE_COUNT_RULE_CHANGE/);
  await assert.rejects(updateRule(JSON.stringify({ ...counted, interval: 2 })), /OCCURRENCE_COUNT_RULE_CHANGE/);
});

test("count creation is disabled by default and derives an inclusive limit in a local enabled session", async () => {
  const insert = () => db.query(`insert into expenses (user_id,is_recurring,recurrence_rule)
    values ($1,true,'{"anchor_date":"2028-01-31","frequency":"monthly","occurrence_count":2}')
    returning recurrence_rule`, [owner]);
  await assert.rejects(insert(), /OCCURRENCE_COUNT_WRITES_DISABLED/);
  await db.exec("set moneko.recurring_count_create = 'on'");
  try {
    const { rows } = await insert();
    assert.equal(rows[0].recurrence_rule.end_date, "2028-02-29");
  } finally {
    await db.exec("reset moneko.recurring_count_create");
  }
});

test("rejects a count change that would remove already-due unmaterialized slots", async () => {
  await db.query(`update expenses set recurrence_rule =
    '{"anchor_date":"2020-01-01","frequency":"monthly","end_date":"2020-03-01"}' where id = $1`, [series]);
  await assert.rejects(db.query("select set_recurring_count_v1($1,$2,2,null)", [owner, series]),
    /OCCURRENCE_COUNT_WOULD_REMOVE_DUE_SLOT/);
  const { rows } = await db.query("select recurrence_rule from expenses");
  assert.equal(rows[0].recurrence_rule.end_date, "2020-03-01");
  assert.equal(rows[0].recurrence_rule.occurrence_count, undefined);
});

test("completion cannot change a financial series or an out-of-range occurrence", async () => {
  const complete = () => db.query(`select complete_recurring_reminder_v1(
    $1,$2,'2020-03-01','2020-03-02',null,'request-1')`, [owner, series]);
  await assert.rejects(complete(), /OCCURRENCE_NOT_A_REMINDER/);
  await createReminder();
  await assert.rejects(complete(), /OCCURRENCE_NOT_SCHEDULED/);
  assert.equal((await db.query("select * from recurring_occurrences")).rows.length, 0);
});

test("financial confirmation replay checks the versioned future-amount intent", async () => {
  await db.query(`update expenses set recurrence_rule =
    '{"anchor_date":"2020-01-01","frequency":"daily"}' where id = $1`, [series]);
  const { rows: [{ id }] } = await db.query(`insert into expenses (user_id,parent_recurring_id)
    values ($1,$2) returning id`, [owner, series]);
  await db.query(`insert into recurring_occurrences (recurring_id,actual_transaction_id,scheduled_occurrence_date,status,
      confirmed_by_user_id, request_fingerprint)
    values ($1,$2,'2020-01-01','confirmed',$3::uuid,'v2:' || md5(jsonb_build_array(
      md5(jsonb_build_object('paid_date',date '2020-01-01','amount_cents',100,'account_id',null,
      'merchant',null,'description','','payer_user_id',null,'custom_splits','null'::jsonb)::text),$3::uuid,false)::text))`,
    [series, id, owner]);
  const confirm = (update) => db.query(`select confirm_recurring_occurrence_v1(
    $1,$2,'2020-01-01','2020-01-01',100,null,null,null,null,null,$3) as result`, [owner, series, update]);
  assert.equal((await confirm(false)).rows[0].result.duplicate, true);
  await assert.rejects(confirm(true), /OCCURRENCE_CONFLICT/);
});

test("reminder completion is atomic, retryable, and leaves actuals and splits untouched", async () => {
  await createReminder(household);
  await db.query(`insert into expenses (user_id,parent_recurring_id) values ($1,$2)`, [owner, series]);
  await db.exec("insert into expense_split_groups default values");
  const before = await db.query("select * from expenses where not is_recurring");
  const splits = await db.query("select * from expense_split_groups");
  await db.query(`insert into notification_events values
    ('recurring_reminder',false,jsonb_build_object('expense_id',$1::text,'occurrence_date','2020-01-01')),
    ('recurring_reminder',false,jsonb_build_object('expense_id',$1::text,'occurrence_date','2020-01-02'))`, [series]);
  const complete = async (notes = "Recorded note") => (await db.query(`select
    complete_recurring_reminder_v1($1,$2,'2020-01-01','2020-01-02',$3,'request-1') as result`, [member, series, notes])).rows[0].result;
  const occurrence = await complete();
  assert.equal(occurrence.status, "completed_no_transaction");
  assert.equal(occurrence.confirmed_by_user_id, member);
  assert.equal(occurrence.completion_notes, "Recorded note");
  assert.equal(occurrence.completion_date, "2020-01-02");
  assert.equal(occurrence.actual_transaction_id, null);
  assert.deepEqual(await complete(), occurrence);
  await assert.rejects(complete("Different note"), /OCCURRENCE_CONFLICT/);
  await assert.rejects(db.query(`update recurring_occurrences set status = 'skipped'
    where recurring_id = $1 and scheduled_occurrence_date = '2020-01-01'`, [series]), /OCCURRENCE_CONFLICT/);
  assert.deepEqual((await db.query("select * from expenses where not is_recurring")).rows, before.rows);
  assert.deepEqual((await db.query("select * from expense_split_groups")).rows, splits.rows);
  assert.deepEqual((await db.query(`select payload ->> 'occurrence_date' as slot from notification_events
    where payload ? 'occurrence_date'`)).rows, [{ slot: "2020-01-02" }]);
  assert.equal((await db.query("select has_function_privilege('service_role', 'complete_recurring_reminder_v1(uuid,uuid,date,date,text,text)', 'EXECUTE') as allowed")).rows[0].allowed, false);
  const revise = async (undo, revision, request) => (await db.query(`select revise_recurring_reminder_completion_v1(
    $1,$2,'2020-01-01','2020-01-02','Edited note',$3,$4,$5) as result`, [member,series,request,revision,undo])).rows[0].result;
  const edited = await revise(false, occurrence.updated_at, 'edit-1');
  assert.equal(edited.completion_notes, 'Edited note');
  assert.equal(edited.confirmed_at, occurrence.confirmed_at);
  await assert.rejects(revise(true, occurrence.updated_at, 'undo-stale'), /OCCURRENCE_CONFLICT/);
  const undone = await revise(true, edited.updated_at, 'undo-1');
  assert.equal(undone.status, 'pending');
  assert.deepEqual(await revise(true, edited.updated_at, 'undo-1'), undone);
  assert.deepEqual((await db.query('select recurrence_rule from expenses where id = $1', [series])).rows[0].recurrence_rule.excluded_dates, []);
});

test("the actual request parser and gated dispatcher agree on the reminder lifecycle contract", async () => {
  await createReminder();
  const send = async (operation, fields) => {
    const request = recurringLifecycleRequest({ operation, recurringId: series,
      scheduledOccurrenceDate: "2020-01-01", ...fields }, owner);
    assert.ok(request);
    return (await db.query("select dispatch_recurring_lifecycle_v1($1,$2) as result",
      [request.name, JSON.stringify(request.args)])).rows[0].result;
  };
  const completion = { completionDate: "2020-01-02", notes: "Checked", idempotencyKey: "complete-local" };
  await assert.rejects(send("completeReminder", completion), /RECURRING_WRITES_DISABLED/);
  await db.exec("set moneko.recurring_lifecycle_writes = 'on'");
  try {
    const original = await send("completeReminder", completion);
    assert.equal(original.completion_notes, "Checked");
    assert.deepEqual(await send("completeReminder", completion), original);
    await assert.rejects(db.query("select skip_recurring_occurrence_v1($1,$2,'2020-01-01')", [owner, series]), /OCCURRENCE_CONFLICT/);
    const edited = await send("editReminder", { ...completion, notes: "Corrected",
      expectedUpdatedAt: original.updated_at, idempotencyKey: "edit-local" });
    assert.equal(edited.completion_notes, "Corrected");
    const undone = await send("undoReminder", { expectedUpdatedAt: edited.updated_at, idempotencyKey: "undo-local" });
    assert.equal(undone.status, "pending");
    assert.equal((await db.query("select skip_recurring_occurrence_v1($1,$2,'2020-01-01') as result", [owner, series])).rows[0].result.skipped, true);
    assert.equal((await db.query("select * from expenses where not is_recurring")).rows.length, 0);
  } finally {
    await db.exec("reset moneko.recurring_lifecycle_writes");
  }
});

test("delayed completion and edit retries cannot reverse a newer undo", async () => {
  await createReminder();
  const command = async (operation, fields) => {
    const request = recurringLifecycleRequest({ operation, recurringId: series,
      scheduledOccurrenceDate: "2020-01-01", ...fields }, owner);
    assert.ok(request);
    return (await db.query("select dispatch_recurring_lifecycle_v1($1,$2) as result",
      [request.name, JSON.stringify(request.args)])).rows[0].result;
  };
  await db.exec("set moneko.recurring_lifecycle_writes = 'on'");
  try {
    const completeArgs = { completionDate: "2020-01-02", notes: "Original", idempotencyKey: "complete" };
    const completed = await command("completeReminder", completeArgs);
    const editArgs = { ...completeArgs, notes: "Edited", idempotencyKey: "edit", expectedUpdatedAt: completed.updated_at };
    const edited = await command("editReminder", editArgs);
    await command("undoReminder", { expectedUpdatedAt: edited.updated_at, idempotencyKey: "undo" });
    assert.deepEqual(await command("completeReminder", completeArgs), completed);
    assert.deepEqual(await command("editReminder", editArgs), edited);
    await assert.rejects(command("completeReminder", { ...completeArgs, notes: "Different" }), /OCCURRENCE_CONFLICT/);
    assert.deepEqual((await db.query("select status, completion_notes from recurring_occurrences")).rows,
      [{ status: "pending", completion_notes: null }]);
    assert.deepEqual((await db.query("select recurrence_rule->'excluded_dates' as dates from expenses")).rows,
      [{ dates: [] }]);
  } finally {
    await db.exec("reset moneko.recurring_lifecycle_writes");
  }
});

test("identity erasure preserves another owner's reminder, but ordinary actor edits fail", async () => {
  await createReminder(household);
  await db.query(`select complete_recurring_reminder_v1($1,$2,'2020-01-01','2020-01-02','Kept','erasure')`, [member, series]);
  await assert.rejects(db.query("update recurring_occurrences set confirmed_by_user_id = null"), /OCCURRENCE_CONFLICT/);
  await db.query("delete from auth.users where id = $1", [member]);
  assert.deepEqual((await db.query("select status, completion_notes, confirmed_by_user_id from recurring_occurrences")).rows,
    [{ status: "completed_no_transaction", completion_notes: "Kept", confirmed_by_user_id: null }]);
  await db.query("insert into auth.users(id) values ($1)", [member]);
});

test("skip applies the same privacy policy as completion", async () => {
  await createReminder(household);
  for (const privacy of ["balances_only", "private"]) {
    await db.query("update expenses set privacy_scope = $2 where id = $1", [series, privacy]);
    await assert.rejects(db.query("select skip_recurring_occurrence_v1($1,$2,'2020-01-01')", [member, series]), /OCCURRENCE_UNAUTHORIZED/);
  }
  assert.equal((await db.query("select * from recurring_occurrences")).rows.length, 0);
  await db.query("update expenses set privacy_scope = 'full' where id = $1", [series]);
  const { rows } = await db.query("select skip_recurring_occurrence_v1($1,$2,'2020-01-01') as result", [member, series]);
  assert.equal(rows[0].result.skipped, true);
});

test("projected and persisted pending reminders carry the same terms through keyset history", async () => {
  await createReminder();
  await db.query(`select complete_recurring_reminder_v1($1,$2,'2020-01-01','2020-01-02','Kept','history')`, [owner, series]);
  const { rows: [{ updated_at }] } = await db.query("select updated_at::text from recurring_occurrences");
  await db.query(`select revise_recurring_reminder_completion_v1($1,$2,'2020-01-01',null,null,'undo-history',$3,true)`, [owner, series, updated_at]);
  const page = async (before) => (await db.query("select list_recurring_occurrences_v2($1,$2,$3,1) as page", [owner, series, before])).rows[0].page;
  const first = await page(null);
  assert.equal(first.has_more, true);
  assert.equal(first.next_cursor, "2020-01-02");
  const second = await page(first.next_cursor);
  assert.equal(second.has_more, false);
  for (const row of [first.items[0], second.items[0]]) {
    assert.equal(row.status, "pending");
    assert.equal(row.is_reminder, true);
    assert.equal(row.amount_cents, null);
    assert.equal(row.currency, "USD");
  }
});

test("a claimed reminder becomes undeliverable when completion wins before send", async () => {
  await createReminder();
  const { rows: [{ id }] } = await db.query(`insert into notification_events(event_type,is_sent,payload) values
    ('recurring_reminder',false,jsonb_build_object('expense_id',$1::uuid,'occurrence_date','2020-01-01')) returning id`, [series]);
  const deliverable = async () => (await db.query("select is_recurring_reminder_deliverable_v1($1) as allowed", [id])).rows[0].allowed;
  assert.equal(await deliverable(), true);
  await db.query(`select complete_recurring_reminder_v1($1,$2,'2020-01-01','2020-01-02','Done','delivery')`, [owner, series]);
  assert.equal(await deliverable(), false);
});

async function createReminder(scope = null) {
  await db.query('delete from expenses where id = $1', [series]);
  await db.exec("set moneko.recurring_reminder_writes = 'on'");
  try {
    await db.query(`insert into expenses (id,user_id,household_id,amount_cents,is_recurring,recurrence_rule)
      values ($1,$2,$3,0,true,'{"is_reminder":true,"projection_enabled":false,"frequency":"daily","anchor_date":"2020-01-01","end_date":"2020-01-02"}')`, [series,owner,scope]);
  } finally {
    await db.exec('reset moneko.recurring_reminder_writes');
  }
}

test("conversion freezes due slots without creating occurrence rows and preserves the count boundary", async () => {
  await db.query(`update expenses set recurrence_rule =
    '{"frequency":"daily","anchor_date":"2020-01-01","end_date":"2099-01-01"}' where id = $1`, [series]);
  const convert = () => db.query(`select convert_recurring_reminder_v1($1,$2,true,0,null,'convert-1') as result`, [owner, series]);
  await assert.rejects(convert(), /RECURRING_WRITES_DISABLED/);
  await db.exec("set moneko.recurring_reminder_conversion = 'on'");
  try {
    const first = (await convert()).rows[0].result;
    assert.deepEqual((await convert()).rows[0].result, first);
    const { rows: [terms] } = await db.query(`select
      (recurring_template_for_slot_v1(e, '2020-01-01')).amount_cents as historical_amount,
      (recurring_template_for_slot_v1(e, '2090-01-01')).amount_cents as future_amount,
      e.recurrence_rule ->> 'end_date' as last_date from expenses e where e.id = $1`, [series]);
    assert.deepEqual(terms, { historical_amount: 100, future_amount: 0, last_date: '2099-01-01' });
    const { rows: alerts } = await db.query(`insert into notification_events values
      ('recurring_reminder',false,jsonb_build_object('expense_id',$1::uuid,'occurrence_date','2020-01-01')),
      ('recurring_reminder',false,jsonb_build_object('expense_id',$1::uuid,'occurrence_date','2090-01-01'))
      returning payload`, [series]);
    assert.deepEqual(alerts.map(({ payload }) => [payload.is_reminder, payload.amount_cents]),
      [[false, 100], [true, 0]]);
    assert.equal((await db.query('select * from recurring_occurrences')).rows.length, 0);
    await assert.rejects(db.query(`update expenses set recurrence_rule = recurrence_rule ||
      '{"anchor_date":"2020-01-02"}' where id = $1`, [series]), /OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED/);
    await assert.rejects(db.query(`update expenses set recurrence_rule = recurrence_rule ||
      '{"due_time":"13:00:00"}' where id = $1`, [series]), /OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED/);
  } finally {
    await db.exec('reset moneko.recurring_reminder_conversion');
  }
});

test("a Shared Space reminder remains completable for its original date after conversion to a payment", async () => {
  await createReminder(household);
  await db.exec("set moneko.recurring_reminder_conversion = 'on'");
  try {
    const convert = (actor) => db.query(`select convert_recurring_reminder_v1($1,$2,false,450,null,'to-payment',
      '{"category":"housing","currency":"EUR","account_id":null}') as result`, [actor,series]);
    await assert.rejects(convert('99999999-9999-4999-8999-999999999999'), /OCCURRENCE_UNAUTHORIZED/);
    const converted = (await convert(member)).rows[0].result;
    assert.equal(converted.amount_cents, 450);
    assert.equal(converted.category, 'housing');
    assert.equal(converted.currency, 'EUR');
    const { rows: [completed] } = await db.query(`select complete_recurring_reminder_v1(
      $1,$2,'2020-01-01','2020-01-02','Old reminder','old-slot') as result`, [member,series]);
    assert.equal(completed.result.status, 'completed_no_transaction');
    assert.equal((await db.query('select count(*)::int as count from expenses where not is_recurring')).rows[0].count, 0);
    assert.equal((await db.query(`select has_table_privilege('authenticated',
      'recurring_reminder_term_boundaries','UPDATE') as allowed`)).rows[0].allowed, false);
  } finally {
    await db.exec('reset moneko.recurring_reminder_conversion');
  }
});

test("successive conversions keep each past date's terms and reject mismatched wallets", async () => {
  await db.query(`update expenses set household_id = $2, category = 'rent', recurrence_rule =
    '{"frequency":"daily","anchor_date":"2020-01-01","end_date":"2020-01-04","due_time":"09:00:00"}' where id = $1`, [series, household]);
  await db.query(`insert into accounts(id,user_id,household_id,currency) values ($1,$2,$3,'EUR')`, [owner,member,household]);
  await db.exec("set moneko.recurring_reminder_conversion = 'on'");
  try {
    await db.exec("set fixture.wall_now = '2020-01-02 08:59:59'");
    const first = (await db.query(`select convert_recurring_reminder_v1($1,$2,true,0,null,'first') as result`, [member,series])).rows[0].result;
    await db.exec("set fixture.wall_now = '2020-01-02 09:00:00'");
    const reverse = (currency) => db.query(`select convert_recurring_reminder_v1($1,$2,false,450,$3,'second',
      jsonb_build_object('category','utilities','currency',$4::text,'account_id',$5::uuid)) as result`,
      [member,series,first.updated_at,currency,owner]);
    await assert.rejects(reverse('USD'), /OCCURRENCE_ACCOUNT_SCOPE_MISMATCH/);
    const second = (await reverse('EUR')).rows[0].result;
    assert.deepEqual((await reverse('EUR')).rows[0].result, second);
    const { rows } = await db.query(`select terms.amount_cents, terms.currency, terms.category, terms.account_id
      from expenses e cross join (values (date '2020-01-01'), (date '2020-01-02'), (date '2020-01-03')) d(slot)
      cross join lateral recurring_template_for_slot_v1(e, d.slot) terms where e.id = $1 order by d.slot`, [series]);
    assert.deepEqual(rows, [
      { amount_cents: 100, currency: 'USD', category: 'rent', account_id: null },
      { amount_cents: 0, currency: 'USD', category: 'rent', account_id: null },
      { amount_cents: 450, currency: 'EUR', category: 'utilities', account_id: owner },
    ]);
    assert.equal(second.recurrence_rule.end_date, '2020-01-04');
    const projection = async (currency) => (await db.query(`select date::text, amount_cents, account_id
      from get_projected_scoped_recurring_expenses_v1($1,'household',$2,$3,'2020-01-01','2020-01-04') order by date`,
      [member, household, currency])).rows;
    assert.deepEqual(await projection('USD'), [{ date: '2020-01-01', amount_cents: 100, account_id: null }]);
    assert.deepEqual(await projection('EUR'), [
      { date: '2020-01-03', amount_cents: 450, account_id: owner },
      { date: '2020-01-04', amount_cents: 450, account_id: owner },
    ]);
  } finally {
    await db.exec('reset moneko.recurring_reminder_conversion; reset fixture.wall_now');
  }
});

test("historical posting rejects a same-currency wrong wallet and accepts a deliberate override", async () => {
  const walletA = "55555555-5555-4555-8555-555555555555";
  const walletB = "66666666-6666-4666-8666-666666666666";
  await db.query(`insert into accounts(id,user_id,currency) values ($1,$3,'USD'), ($2,$3,'USD') on conflict do nothing`, [walletA, walletB, owner]);
  await db.query(`update expenses set account_id = $2, category = 'rent', recurrence_rule =
    '{"frequency":"daily","anchor_date":"2020-01-01"}' where id = $1`, [series, walletA]);
  await db.exec("set moneko.recurring_reminder_conversion = 'on'");
  try {
    const { rows: [{ result }] } = await db.query(`select convert_recurring_reminder_v1($1,$2,true,0,null,'to-reminder') as result`, [owner, series]);
    await db.query(`select convert_recurring_reminder_v1($1,$2,false,450,$3,'to-payment',
      jsonb_build_object('currency','USD','category','rent','account_id',$4::uuid))`, [owner, series, result.updated_at, walletB]);
    await assert.rejects(db.query(`select confirm_recurring_occurrence_v1($1,$2,'2020-01-01','2020-01-02',450,$3,null,null)`, [owner, series, walletB]), /OCCURRENCE_HISTORICAL_TERMS_REQUIRED/);
    assert.equal((await db.query('select * from expenses where not is_recurring')).rows.length, 0);
    const recorded = (await db.query(`select confirm_recurring_occurrence_with_terms_v1(
      $1,$2,'2020-01-01','2020-01-02',150,$3,null,null,null,null,false,null,'explicit',
      jsonb_build_object('currency','USD','category','rent','amount_cents',100,'account_id',$4::uuid)) as result`, [owner, series, walletB, walletA])).rows[0].result;
    assert.equal(recorded.transaction.account_id, walletB);
    assert.equal(recorded.transaction.amount_cents, 150);
  } finally {
    await db.exec("reset moneko.recurring_reminder_conversion");
  }
});
