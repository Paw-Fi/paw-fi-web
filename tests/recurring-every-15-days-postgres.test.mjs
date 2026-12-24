// "Every 15 days" (semi_monthly) becomes daily with an interval of 15
// (20261226070000). The real schedule functions, series guard, nudge functions
// and migration run in PGlite; tables and clocks are fixtures.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (file) =>
  readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8");
const baseline = await read("20261205000000_production_schema_baseline.sql");
const lifecycle = await read("20261210120000_recurring_lifecycle.sql");
const guard = await read("20261220091000_recurring_excluded_dates_ledger.sql");
const migration = await read(
  "20261226070000_recurring_every_15_days_is_daily.sql",
);

function definition(source, name) {
  const start = source.search(
    new RegExp(`create (or replace )?function public\\.${name}\\(`, "i"),
  );
  assert(start >= 0, name);
  const end = /\n\$(_)?\$;/.exec(source.slice(start));
  return source.slice(start, start + end.index + end[0].length);
}

const owner = "20000000-0000-4000-8000-000000000001";
const wallet = "20000000-0000-4000-8000-000000000002";
const id = (n) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function database(t, { migrated = false } = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    set timezone = 'UTC';
    create role anon; create role authenticated; create role service_role;
    create table public.expenses (
      id uuid primary key default gen_random_uuid(), user_id uuid not null default '${owner}',
      household_id uuid, date date not null, type text not null default 'expense',
      amount_cents bigint not null default 1000, currency text not null default 'EUR',
      category text default 'rent', raw_text text, account_id uuid default '${wallet}',
      privacy_scope text default 'full', is_recurring boolean not null default false,
      recurrence_rule jsonb, parent_recurring_id uuid, scheduled_occurrence_date date,
      split_group_id uuid, provider text, bank_account_id uuid, idempotency_key text,
      provider_fields jsonb default '{}', deleted_at timestamptz, deleted_reason text,
      updated_at timestamptz not null default '2026-01-01', sync_revision integer not null default 0);
    create table public.recurring_occurrences (
      id uuid primary key default gen_random_uuid(), recurring_id uuid not null,
      scheduled_occurrence_date date not null, status text not null, actual_transaction_id uuid);
    create table public.recurring_series_terms (
      series_id uuid, through_date date, terms jsonb, primary key (series_id, through_date));
    create table public.recurring_transaction_reminders_sent (expense_id uuid, occurrence_date date);
    create table public.recurring_overdue_nudges_sent (
      expense_id uuid, occurrence_date date, recipient_user_id uuid, stage smallint,
      unique (expense_id, occurrence_date, recipient_user_id, stage));
    create table public.households (id uuid primary key, is_portfolio boolean default false);
    create table public.household_members (household_id uuid, user_id uuid);
    create table public.notification_events (
      id uuid primary key default gen_random_uuid(), household_id uuid, user_id uuid, event_type text,
      payload jsonb, is_sent boolean default false, sent_at timestamptz,
      created_at timestamptz default now(), processing_started_at timestamptz, delivery_error text);
    create function public.recurring_recipient_wall_now_v1(uuid, timestamptz) returns timestamp
      language sql as $$ select coalesce(nullif(current_setting('fixture.today', true), '')::timestamp,
        $2 at time zone 'UTC') $$;
    create function public.recurring_wall_timestamp_to_utc_v1(timestamp, uuid) returns timestamptz
      language sql as $$ select $1 at time zone 'UTC' $$;
    create function public.stamp() returns trigger language plpgsql as $$
      begin new.sync_revision := old.sync_revision + 1; return new; end $$;
    create trigger mobile_sync_stamp_revision before update on public.expenses
      for each row execute function public.stamp();
  `);
  for (const name of [
    "make_clamped_calendar_date_v1",
    "calculate_next_occurrence_on_or_after",
    "project_recurring_occurrence_dates_v1",
    "recurring_occurrence_is_scheduled_v1",
    "recurring_previous_occurrence_on_or_before_v1",
    "bank_recurring_cycle_date_v1",
    "claim_notification_event",
    "enqueue_recurring_overdue_confirmation_nudges_v1",
  ]) {
    await db.exec(definition(baseline, name));
  }
  for (const name of [
    "recurring_final_slot_date_v1",
    "recurring_series_is_provider_managed_v1",
    "recurring_owner_due_cutoff_v1",
    "recurring_series_recorded_through_v1",
    "recurring_series_has_history_v1",
  ]) {
    await db.exec(definition(lifecycle, name));
  }
  await db.exec(definition(guard, "guard_recurring_series_v1"));
  await db.exec(`
    create trigger guard_recurring_series_insert before insert on public.expenses
      for each row when (new.is_recurring is true) execute function public.guard_recurring_series_v1();
    create trigger guard_recurring_series_update before update on public.expenses
      for each row when (old.is_recurring is true or new.is_recurring is true)
      execute function public.guard_recurring_series_v1();
  `);
  if (migrated) await db.exec(migration);
  return db;
}

const addSeries = (db, n, rule, extra = {}) =>
  db.query(
    `insert into public.expenses (id, date, is_recurring, recurrence_rule, provider_fields, idempotency_key, deleted_at, deleted_reason)
     values ($1, ($2::jsonb ->> 'anchor_date')::date, true, $2, $3, $4, $5, $6)`,
    [
      id(n),
      JSON.stringify(rule),
      JSON.stringify(extra.providerFields ?? {}),
      extra.key ?? null,
      extra.deletedAt ?? null,
      extra.deletedReason ?? null,
    ],
  );
const series = async (db, n) =>
  (await db.query("select * from public.expenses where id = $1", [id(n)]))
    .rows[0];

test("stored series become daily x 15 with the same dates, payments and history", async (t) => {
  const db = await database(t);
  await db.exec("set fixture.today = '2026-12-23 10:00'");
  // A manual series with a paid and a skipped date, an end date, a reminder and
  // an amount change; it is stopped, which locks its schedule for every edit.
  const manual = {
    frequency: "semi_monthly",
    anchor_date: "2026-10-01",
    end_date: "2027-03-01",
    excluded_dates: ["2026-10-01", "2026-10-16"],
    reminder: { enabled: true, value: 1, unit: "days" },
    projection_enabled: true,
  };
  await addSeries(db, 1, manual);
  await addSeries(db, 2, { ...manual, interval: 2 });
  await db.query(
    "insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status) values ($1, '2026-10-01', 'confirmed'), ($1, '2026-10-16', 'skipped')",
    [id(1)],
  );
  await db.query(
    "update public.expenses set amount_cents = 1500 where id = $1",
    [id(1)],
  );
  await db.query(
    "select set_config('moneko.recurring_series_writer', $1, false)",
    [id(2)],
  );
  await db.query(
    `update public.expenses set recurrence_rule = recurrence_rule || '{"stopped_at":"2026-12-01T00:00:00Z"}' where id = $1`,
    [id(2)],
  );
  await db.query(
    "select set_config('moneko.recurring_series_writer', '', false)",
  );
  // A bank series: the sync recognises its own rule by the copy it keeps.
  const bankRule = {
    frequency: "semi_monthly",
    anchor_date: "2026-11-02",
    projection_enabled: false,
    provider_hint: { source: "pattern" },
  };
  const key = "bank-recurring:v1:pattern:salary:semi_monthly";
  await addSeries(db, 3, bankRule, {
    key,
    providerFields: {
      source: "plaid_recurring_template",
      template_fields: { amount_cents: 1000, recurrence_rule: bankRule },
    },
  });
  // A bank series that was retired and may return; an ordinary series.
  await addSeries(db, 4, bankRule, {
    deletedAt: "2026-12-01",
    deletedReason: "provider_recurring_retired",
  });
  const monthly = { frequency: "monthly", anchor_date: "2026-10-01" };
  await addSeries(db, 5, monthly);

  const before = [];
  for (const n of [1, 2, 3, 4, 5]) before.push(await series(db, n));
  const ledger = (
    await db.query("select * from public.recurring_occurrences order by 1")
  ).rows;
  // Bank matching stepped the old type by 15 days.
  const cycles = async (n) =>
    (
      await db.query(
        `select public.bank_recurring_cycle_date_v1(recurrence_rule - 'end_date', recurrence_rule_day::date)::text as day
         from public.expenses, generate_series('2026-10-03'::date, '2028-01-01', interval '10 days') recurrence_rule_day
         where id = $1`,
        [id(n)],
      )
    ).rows.map((row) => row.day);
  const oldCycles = [await cycles(1), await cycles(2), await cycles(3)];

  await db.exec(migration);

  for (const [index, interval] of [
    [0, 15],
    [1, 30],
    [2, 15],
    [3, 15],
  ]) {
    const row = await series(db, index + 1);
    assert.deepEqual(
      row,
      {
        ...before[index],
        recurrence_rule: {
          ...before[index].recurrence_rule,
          frequency: "daily",
          interval,
        },
        provider_fields: row.provider_fields,
        sync_revision: before[index].sync_revision + 1,
      },
      "only the frequency, the interval and the sync revision change",
    );
  }
  assert.deepEqual(await series(db, 5), before[4]);
  assert.deepEqual(
    (await db.query("select * from public.recurring_occurrences order by 1"))
      .rows,
    ledger,
  );
  assert.deepEqual(
    [await cycles(1), await cycles(2), await cycles(3)],
    oldCycles,
  );
  const bank = await series(db, 3);
  assert.equal(bank.idempotency_key, key);
  assert.deepEqual(bank.provider_fields.template_fields, {
    amount_cents: 1000,
    recurrence_rule: bank.recurrence_rule,
  });
  const terms = (
    await db.query(
      "select through_date::text, terms from public.recurring_series_terms",
    )
  ).rows;
  assert.deepEqual(
    terms.map((row) => [
      row.through_date,
      row.terms.amount_cents,
      row.terms.recurrence_rule.frequency,
      row.terms.recurrence_rule.interval,
    ]),
    [["2026-10-01", 1000, "daily", 15]],
  );

  // start date + n x 15 days, and nothing paid or skipped is due again.
  const open = (
    await db.query(
      `select day::text from public.project_recurring_occurrence_dates_v1('2026-10-01', 'daily', 15,
         '2026-10-01', '2026-12-31', '2027-03-01', array['2026-10-01', '2026-10-16']::date[]) day`,
    )
  ).rows.map((row) => row.day);
  assert.deepEqual(open, [
    "2026-10-31",
    "2026-11-15",
    "2026-11-30",
    "2026-12-15",
    "2026-12-30",
  ]);
  const scheduled = async (day) =>
    (
      await db.query(
        "select public.recurring_occurrence_is_scheduled_v1(recurrence_rule, $2) as yes from public.expenses where id = $1",
        [id(1), day],
      )
    ).rows[0].yes;
  assert.equal(
    await scheduled("2026-12-15"),
    true,
    "a later date can be confirmed",
  );
  assert.equal(await scheduled("2026-12-16"), false);
});

test("a request queued with semi_monthly is saved as daily x 15", async (t) => {
  const db = await database(t, { migrated: true });
  await db.exec("set fixture.today = '2026-12-23 10:00'");
  const queued = {
    frequency: "semi_monthly",
    anchor_date: "2026-10-01",
    reminder: { enabled: false },
  };
  await addSeries(db, 1, queued);
  assert.deepEqual((await series(db, 1)).recurrence_rule, {
    ...queued,
    frequency: "daily",
    interval: 15,
  });
  // The series has due dates, so a schedule change would be refused.
  await db.query(
    "update public.expenses set amount_cents = 2000, recurrence_rule = $2 where id = $1",
    [id(1), JSON.stringify({ ...queued, interval: null })],
  );
  const edited = await series(db, 1);
  assert.equal(edited.amount_cents, 2000);
  assert.equal(edited.recurrence_rule.frequency, "daily");
  assert.equal(edited.recurrence_rule.interval, 15);
  await assert.rejects(
    db.query("update public.expenses set recurrence_rule = $2 where id = $1", [
      id(1),
      JSON.stringify({ ...queued, interval: 2 }),
    ]),
    /OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED/,
  );
});

const enqueue = async (db, now) =>
  Number(
    (
      await db.query(
        "select public.enqueue_recurring_overdue_confirmation_nudges_v1($1) as n",
        [now],
      )
    ).rows[0].n,
  );

test("a 15-day series is nudged after 1 and 3 days, a daily one after 1 and 3 hours", async (t) => {
  const db = await database(t, { migrated: true });
  await addSeries(db, 1, {
    frequency: "semi_monthly",
    anchor_date: "2026-12-01",
  });
  assert.equal(
    await enqueue(db, "2026-12-16T10:00:00Z"),
    0,
    "not an hour after 09:00 on the day",
  );
  assert.equal(await enqueue(db, "2026-12-16T12:00:00Z"), 0);
  assert.equal(await enqueue(db, "2026-12-17T09:00:00Z"), 1);
  assert.equal(await enqueue(db, "2026-12-19T09:00:00Z"), 1);

  for (const rule of [
    { frequency: "daily", anchor_date: "2026-12-16" },
    { frequency: "daily", anchor_date: "2026-12-16", interval: 14 },
    {
      frequency: "daily",
      anchor_date: "2026-12-16",
      interval: 15,
      due_time: "09:00:00",
    },
  ]) {
    await db.exec("delete from public.expenses");
    await addSeries(db, 2, rule);
    await db.exec("delete from public.recurring_overdue_nudges_sent");
    assert.equal(
      await enqueue(db, "2026-12-16T10:00:00Z"),
      1,
      JSON.stringify(rule),
    );
    assert.equal(
      await enqueue(db, "2026-12-16T12:00:00Z"),
      1,
      JSON.stringify(rule),
    );
  }
});

test("a 15-day nudge is delivered on its day, not dropped as hours late", async (t) => {
  const db = await database(t, { migrated: true });
  // Due yesterday at local 09:00 or earlier: stage 1 is deliverable for a day.
  const { day, late } = (
    await db.query(
      "select (now() - interval '1 day')::date::text as day, now()::time < time '09:00' as late",
    )
  ).rows[0];
  await addSeries(db, 1, { frequency: "semi_monthly", anchor_date: day });
  const event = (
    await db.query(
      `insert into public.notification_events (user_id, event_type, payload)
       values ($1, 'recurring_reminder', jsonb_build_object('expense_id', $2::text, 'occurrence_date', $3::text,
         'phase', 'overdue', 'stage', 1, 'expires_at', now() + interval '1 day')) returning id`,
      [owner, id(1), day],
    )
  ).rows[0].id;
  const claimed = (
    await db.query("select public.claim_notification_event($1) as yes", [event])
  ).rows[0].yes;
  assert.equal(claimed, !late, "before 09:00 it waits");
  const stored = (
    await db.query(
      "select is_sent, delivery_error from public.notification_events",
    )
  ).rows[0];
  assert.deepEqual(stored, { is_sent: false, delivery_error: null });
});
