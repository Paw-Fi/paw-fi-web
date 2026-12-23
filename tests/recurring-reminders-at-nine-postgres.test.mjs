// Recurring reminders at 09:00 on each recipient's own clock
// (20261226073000). The real reminder, schedule and time zone functions and
// both migrations run in PGlite; tables are fixtures.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (file) =>
  readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8");
const baseline = await read("20261205000000_production_schema_baseline.sql");
const timezones = await read("20261217140000_recurring_timezone_interpretation.sql");
const midnight = await read("20261219105000_recurring_reminders_owner_local_day.sql");
const migration = await read("20261226073000_recurring_reminders_at_nine.sql");

function definition(source, name) {
  const start = source.search(
    new RegExp(`create (or replace )?function public\\.${name}\\(`, "i"),
  );
  assert(start >= 0, name);
  const end = /\n\$(_)?\$;/.exec(source.slice(start));
  return source.slice(start, start + end.index + end[0].length);
}

const id = (n) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const users = {
  berlin: [id(101), "Europe/Berlin"],
  auckland: [id(102), "Pacific/Auckland"],
  losAngeles: [id(103), "America/Los_Angeles"],
  offset: [id(104), "UTC+05:30"],
  none: [id(105), null],
};
const space = id(201);
const portfolio = id(202);

async function database(t, { migrated = true } = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    set timezone = 'UTC';
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users (id uuid primary key);
    create table public.user_contacts (
      id uuid primary key default gen_random_uuid(), user_id uuid, preferred_timezone text,
      created_at timestamptz not null default now(), updated_at timestamptz);
    create table public.expenses (
      id uuid primary key, user_id uuid not null, household_id uuid, category text default 'rent',
      amount_cents bigint not null default 1000, currency text not null default 'EUR',
      type text not null default 'expense', privacy_scope text default 'full',
      is_recurring boolean not null default true, recurrence_rule jsonb);
    create table public.recurring_occurrences (
      recurring_id uuid, scheduled_occurrence_date date, status text);
    create table public.recurring_transaction_reminders_sent (
      id uuid default gen_random_uuid() primary key, expense_id uuid not null, occurrence_date date not null,
      reminded_at timestamptz default now(), created_at timestamptz default now(),
      constraint recurring_transaction_reminders__expense_id_occurrence_date_key unique (expense_id, occurrence_date));
    create table public.households (id uuid primary key, is_portfolio boolean default false);
    create table public.household_members (household_id uuid, user_id uuid);
    create table public.notification_events (
      id uuid primary key default gen_random_uuid(), household_id uuid, user_id uuid, event_type text,
      payload jsonb, is_sent boolean default false, created_at timestamptz);
    create table public.cron_job_logs (job_name text, executed_at timestamptz, rows_affected integer);
    insert into public.households values ('${space}', false), ('${portfolio}', true);
  `);
  for (const [user, zone] of Object.values(users)) {
    await db.query("insert into auth.users values ($1)", [user]);
    if (zone) {
      await db.query(
        "insert into public.user_contacts (user_id, preferred_timezone) values ($1, $2)",
        [user, zone],
      );
    }
  }
  for (const name of ["make_clamped_calendar_date_v1", "calculate_next_occurrence_on_or_after"]) {
    await db.exec(definition(baseline, name));
  }
  await db.exec(timezones);
  await db.exec(midnight);
  if (migrated) await db.exec(migration);
  return db;
}

const addSeries = (db, n, user, reminder, { rule = {}, ...columns } = {}) =>
  db.query(
    `insert into public.expenses (id, user_id, household_id, privacy_scope, recurrence_rule)
     values ($1, $2, $3, $4, $5)`,
    [
      id(n),
      users[user][0],
      columns.householdId ?? null,
      columns.privacy ?? "full",
      JSON.stringify({
        frequency: "monthly",
        anchor_date: "2026-01-25",
        reminder: { enabled: true, ...reminder },
        ...rule,
      }),
    ],
  );

const clock = (user, instant) => {
  const [, zone] = users[user];
  if (zone === "UTC+05:30") {
    return new Date(Date.parse(instant) + 330 * 60_000).toISOString().slice(0, 16).replace("T", " ");
  }
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone ?? "UTC", dateStyle: "short", timeStyle: "short",
  }).format(new Date(instant));
};

/** Runs the job every 10 minutes; returns "series>user@due | sent at (local)". */
async function runJob(db, from, to) {
  const names = Object.fromEntries(Object.entries(users).map(([name, [user]]) => [user, name]));
  await db.exec("truncate public.notification_events");
  await db.exec(`
    do $$ declare v_at timestamptz := '${from}'; begin
      while v_at <= '${to}'::timestamptz loop
        perform public.check_recurring_reminders(v_at);
        v_at := v_at + interval '10 minutes';
      end loop;
    end $$;`);
  const { rows } = await db.query(
    `select payload ->> 'expense_id' as series, user_id, payload ->> 'occurrence_date' as due, created_at
     from public.notification_events order by created_at, series, user_id`,
  );
  return rows.map(({ series, user_id: user, due, created_at: at }) =>
    `${Number(series.slice(-12))}>${names[user]}@${due} | ${clock(names[user], at.toISOString())}`
  );
}

test("a reminder is sent once, at 09:00 of the day it was set for, in the recipient's zone", async (t) => {
  const db = await database(t);
  const day = { value: 1, unit: "days" };
  for (const [index, user] of Object.keys(users).entries()) {
    await addSeries(db, index + 1, user, day);
  }
  await addSeries(db, 6, "berlin", { value: 0, unit: "days" });
  await addSeries(db, 7, "berlin", { value: 3, unit: "days" });
  assert.deepEqual((await runJob(db, "2026-12-20T00:00:00Z", "2026-12-28T00:00:00Z")).sort(), [
    "1>berlin@2026-12-25 | 2026-12-24 09:00",
    "2>auckland@2026-12-25 | 2026-12-24 09:00",
    "3>losAngeles@2026-12-25 | 2026-12-24 09:00",
    "4>offset@2026-12-25 | 2026-12-24 09:00",
    "5>none@2026-12-25 | 2026-12-24 09:00",
    "6>berlin@2026-12-25 | 2026-12-25 09:00",
    "7>berlin@2026-12-25 | 2026-12-22 09:00",
  ]);
});

test("a series with its own time keeps it, also just before midnight", async (t) => {
  const db = await database(t);
  const daily = (due_time) => ({ rule: { frequency: "daily", interval: 10, anchor_date: "2026-12-25", due_time } });
  await addSeries(db, 1, "berlin", { value: 1, unit: "days" }, daily("18:00:00"));
  await addSeries(db, 2, "berlin", { value: 2, unit: "hours" }, daily("18:00:00"));
  await addSeries(db, 3, "berlin", { value: 0, unit: "days" }, daily("23:55:00"));
  await addSeries(db, 4, "berlin", { value: 3, unit: "hours" }, daily("01:00:00"));
  assert.deepEqual((await runJob(db, "2026-12-20T00:00:00Z", "2026-12-28T00:00:00Z")).sort(), [
    "1>berlin@2026-12-25 | 2026-12-24 18:00",
    "2>berlin@2026-12-25 | 2026-12-25 16:00",
    "3>berlin@2026-12-25 | 2026-12-26 00:00",
    "4>berlin@2026-12-25 | 2026-12-24 22:00",
  ]);
});

test("hours before a due date without a time keep their day, at 09:00", async (t) => {
  const db = await database(t);
  for (const [n, value] of [[1, 2], [2, 24], [3, 30], [4, 48]]) {
    await addSeries(db, n, "losAngeles", { value, unit: "hours" });
  }
  assert.deepEqual((await runJob(db, "2026-12-20T00:00:00Z", "2026-12-28T00:00:00Z")).sort(), [
    "1>losAngeles@2026-12-25 | 2026-12-24 09:00",
    "2>losAngeles@2026-12-25 | 2026-12-24 09:00",
    "3>losAngeles@2026-12-25 | 2026-12-23 09:00",
    "4>losAngeles@2026-12-25 | 2026-12-23 09:00",
  ]);
});

test("each member of a Space is reminded on their own clock; a private series only its owner", async (t) => {
  const db = await database(t);
  for (const user of ["berlin", "auckland", "losAngeles"]) {
    for (const household of [space, portfolio]) {
      await db.query("insert into public.household_members values ($1, $2)", [household, users[user][0]]);
    }
  }
  const day = { value: 1, unit: "days" };
  await addSeries(db, 1, "berlin", day, { householdId: space });
  await addSeries(db, 2, "berlin", day, { householdId: space, privacy: "private" });
  await addSeries(db, 3, "berlin", day, { householdId: portfolio });
  assert.deepEqual((await runJob(db, "2026-12-20T00:00:00Z", "2026-12-28T00:00:00Z")).sort(), [
    "1>auckland@2026-12-25 | 2026-12-24 09:00",
    "1>berlin@2026-12-25 | 2026-12-24 09:00",
    "1>losAngeles@2026-12-25 | 2026-12-24 09:00",
    "2>berlin@2026-12-25 | 2026-12-24 09:00",
    "3>berlin@2026-12-25 | 2026-12-24 09:00",
  ]);
});

test("clock changes neither skip nor repeat a reminder", async (t) => {
  const db = await database(t);
  const daily = (due_time) => ({ rule: { frequency: "daily", anchor_date: "2026-01-01", ...(due_time ? { due_time } : {}) } });
  await addSeries(db, 1, "berlin", { value: 1, unit: "days" }, daily());
  // 02:30 does not exist on 28 March and comes twice on 25 October.
  await addSeries(db, 2, "berlin", { value: 0, unit: "days" }, daily("02:30:00"));
  assert.deepEqual((await runJob(db, "2027-03-26T23:00:00Z", "2027-03-29T21:50:00Z")).sort(), [
    "1>berlin@2027-03-28 | 2027-03-27 09:00",
    "1>berlin@2027-03-29 | 2027-03-28 09:00",
    "1>berlin@2027-03-30 | 2027-03-29 09:00",
    "2>berlin@2027-03-27 | 2027-03-27 02:30",
    "2>berlin@2027-03-28 | 2027-03-28 03:00",
    "2>berlin@2027-03-29 | 2027-03-29 02:30",
  ]);
  assert.deepEqual((await runJob(db, "2026-10-23T22:00:00Z", "2026-10-25T22:50:00Z")).sort(), [
    "1>berlin@2026-10-25 | 2026-10-24 09:00",
    "1>berlin@2026-10-26 | 2026-10-25 09:00",
    "2>berlin@2026-10-24 | 2026-10-24 02:30",
    "2>berlin@2026-10-25 | 2026-10-25 02:30",
  ]);
});

test("a late run still reminds that day; resolved slots, ended series and past days do not", async (t) => {
  const db = await database(t);
  const day = { value: 1, unit: "days" };
  await addSeries(db, 1, "berlin", day);
  await addSeries(db, 2, "berlin", day);
  await addSeries(db, 3, "berlin", day);
  await addSeries(db, 4, "berlin", day, { rule: { end_date: "2026-12-24" } });
  await db.exec(`insert into public.recurring_occurrences values
    ('${id(2)}', '2026-12-25', 'confirmed'), ('${id(3)}', '2026-12-25', 'skipped')`);
  assert.deepEqual(await runJob(db, "2026-12-24T22:30:00Z", "2026-12-24T22:50:00Z"), [
    "1>berlin@2026-12-25 | 2026-12-24 23:30",
  ]);
  // Added on the due date itself: its reminder was for the day before.
  await addSeries(db, 5, "berlin", day);
  assert.deepEqual(await runJob(db, "2026-12-25T00:00:00Z", "2026-12-26T00:00:00Z"), []);
});

test("on the day of the release nothing is missed or sent twice", async (t) => {
  const db = await database(t, { migrated: false });
  for (const user of ["berlin", "losAngeles"]) {
    await db.query("insert into public.household_members values ($1, $2)", [space, users[user][0]]);
  }
  const day = { value: 1, unit: "days" };
  await addSeries(db, 1, "berlin", day);
  await addSeries(db, 2, "losAngeles", day);
  await addSeries(db, 3, "berlin", day, { householdId: space });
  // Released at 06:00 in Berlin on the 24th, 21:00 on the 23rd in Los Angeles.
  const before = await runJob(db, "2026-12-20T00:00:00Z", "2026-12-24T04:50:00Z");
  assert.deepEqual(before.sort(), [
    "1>berlin@2026-12-25 | 2026-12-24 00:00",
    "3>berlin@2026-12-25 | 2026-12-24 00:00",
    "3>losAngeles@2026-12-25 | 2026-12-23 15:00",
  ]);
  await db.exec(migration);
  assert.deepEqual(await runJob(db, "2026-12-24T05:00:00Z", "2027-01-20T00:00:00Z"), [
    "2>losAngeles@2026-12-25 | 2026-12-24 09:00",
  ]);
  // Undoing a payment clears the slot's rows, which arms the reminder again.
  await db.exec(`delete from public.recurring_transaction_reminders_sent
    where expense_id = '${id(3)}' and occurrence_date = '2026-12-25'`);
  assert.deepEqual((await runJob(db, "2026-12-24T17:00:00Z", "2026-12-24T17:20:00Z")).sort(), [
    "3>berlin@2026-12-25 | 2026-12-24 18:00",
    "3>losAngeles@2026-12-25 | 2026-12-24 09:00",
  ]);
});
