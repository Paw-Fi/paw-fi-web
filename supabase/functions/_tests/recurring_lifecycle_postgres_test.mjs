// Isolated PostgreSQL (PGlite) regression tests for
// 20261210120000_recurring_lifecycle.sql. Production scheduling and occurrence
// functions are loaded from their latest pre-branch migrations; Supabase
// infrastructure (auth, households, clocks, splits) is represented by fixtures.
// No database connection or Supabase service is used.
import { migrationFixtureNames, migrationFixtureURL } from "../../tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, describe, test } from "node:test";

const { PGlite } = await import(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const LIFECYCLE_MIGRATION = "20261210120000_recurring_lifecycle.sql";
// Later fixes to functions the lifecycle migration defines, applied after it.
const FOLLOW_UP_MIGRATIONS = [
  "20261212160000_recurring_confirmation_drops_series_import_key.sql",
  "20261212161000_recurring_occurrence_edit_can_unassign_wallet.sql",
];
const BASE_CUTOFF = "20261204000000";

const owner = "11111111-1111-4111-8111-111111111111";
const member = "22222222-2222-4222-8222-222222222222";
const outsider = "33333333-3333-4333-8333-333333333333";
const household = "44444444-4444-4444-8444-444444444444";
const walletEur = "55555555-5555-4555-8555-555555555555";
const walletUsd = "66666666-6666-4666-8666-666666666666";

const BASE_FUNCTIONS = [
  "make_clamped_calendar_date_v1",
  "calculate_next_occurrence_on_or_after",
  "project_recurring_occurrence_dates_v1",
  "recurring_occurrence_is_scheduled_v1",
  "recurring_previous_occurrence_on_or_before_v1",
  "recurring_next_available_occurrence_v1",
  "recurring_latest_actionable_occurrence_v1",
  "recurring_occurrence_confirmation_opens_at_v1",
  "recurring_occurrence_authorize_v1",
  "recurring_read_template_v1",
  "unconfirm_recurring_occurrence_v1",
  "recurring_occurrence_preserve_skip_v1",
  "recurring_actionable_occurrence_count_v1",
];

function splitStatements(sql) {
  const out = [];
  let i = 0;
  let start = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const e = sql.indexOf("\n", i);
      i = e < 0 ? sql.length : e + 1;
      continue;
    }
    if (c === "'") {
      i++;
      while (i < sql.length && !(sql[i] === "'" && sql[i + 1] !== "'")) i += sql[i] === "'" ? 2 : 1;
      i++;
      continue;
    }
    if (c === "$") {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (m) {
        const e = sql.indexOf(m[0], i + m[0].length);
        i = e < 0 ? sql.length : e + m[0].length;
        continue;
      }
    }
    if (c === ";") {
      out.push(sql.slice(start, i + 1).trim());
      start = i + 1;
    }
    i++;
  }
  return out;
}

async function latestBaseDefinitions(names) {
  const latest = new Map();
  const files = migrationFixtureNames()
    .filter((file) => /^\d{14}_/.test(file) && file < BASE_CUTOFF)
    .sort();
  const nameRe = /^create\s+(?:or\s+replace\s+)?function\s+public\.([a-z0-9_]+)\s*\(/i;
  for (const file of files) {
    const sql = await readFile(migrationFixtureURL(file), "utf8");
    for (const statement of splitStatements(sql)) {
      const body = statement.replace(/^(\s*--[^\n]*\n)+/, "");
      const match = nameRe.exec(body);
      if (match && names.includes(match[1])) latest.set(match[1], body);
    }
  }
  for (const name of names) assert.ok(latest.has(name), `missing base definition ${name}`);
  return names.map((name) => latest.get(name));
}

const db = new PGlite();

before(async () => {
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users (id uuid primary key);
    insert into auth.users values ('${owner}'), ('${member}'), ('${outsider}');
    create function auth.jwt() returns jsonb language sql as $$
      select jsonb_build_object('role', coalesce(nullif(current_setting('fixture.role', true), ''), 'service_role'))
    $$;
    create function auth.uid() returns uuid language sql as $$
      select nullif(current_setting('fixture.uid', true), '')::uuid
    $$;

    create table public.accounts (
      id uuid primary key, user_id uuid, household_id uuid, currency text not null,
      is_archived boolean not null default false);
    insert into public.accounts values ('${walletEur}', '${owner}', null, 'EUR', false),
      ('${walletUsd}', '${owner}', null, 'USD', false);

    create table public.expenses (
      id uuid primary key default gen_random_uuid(), user_id uuid not null, household_id uuid,
      contact_id uuid, date date not null default date '2026-01-15', type text not null default 'expense',
      amount_cents bigint not null default 10000, currency text not null default 'EUR',
      category text, category_icon_key text, raw_text text, merchant text, merchant_id uuid,
      merchant_structured_name text, source text, owner_type text, privacy_scope text not null default 'full',
      account_id uuid, is_recurring boolean not null default false, recurrence_rule jsonb,
      parent_recurring_id uuid references public.expenses(id), scheduled_occurrence_date date,
      recurring_confirmed_at timestamptz, recurring_confirmation_source text, split_group_id uuid,
      idempotency_key text, wallet_capture_idempotency_key text, wallet_capture_id uuid,
      import_request_key text, deleted_at timestamptz, deleted_reason text,
      created_at timestamptz not null default clock_timestamp(),
      updated_at timestamptz not null default clock_timestamp(),
      provider text, bank_account_id uuid, provider_transaction_id text,
      provider_pending_transaction_id text, provider_posted_from_pending_transaction_id text,
      provider_pending boolean not null default false, provider_fields jsonb not null default '{}'::jsonb,
      raw_provider_payload jsonb, user_overrides jsonb not null default '{}'::jsonb,
      analytics_class text, analytics_is_final boolean, analytics_spending_multiplier integer,
      analytics_counts_toward_income boolean, breakdown jsonb, receipt_image_url text);
    -- Production (20260411_import_dedupe_keys.sql).
    create unique index idx_expenses_import_request_key on public.expenses (import_request_key)
      where import_request_key is not null;

    create table public.recurring_occurrences (
      id uuid primary key default gen_random_uuid(),
      recurring_id uuid not null references public.expenses(id) on delete restrict,
      scheduled_occurrence_date date not null,
      status text not null default 'pending',
      confirmation_source text,
      actual_transaction_id uuid references public.expenses(id) on delete set null,
      split_group_id uuid, paid_date date, amount_cents bigint, currency text, confirmed_at timestamptz,
      confirmed_by_user_id uuid references auth.users(id) on delete set null,
      created_at timestamptz not null default clock_timestamp(),
      updated_at timestamptz not null default clock_timestamp(),
      idempotency_key text, request_fingerprint text,
      was_skipped_before_confirmation boolean not null default false,
      constraint recurring_occurrences_recurring_scheduled_key unique (recurring_id, scheduled_occurrence_date),
      constraint recurring_occurrences_status_check check (status in ('pending', 'confirmed', 'skipped')),
      constraint recurring_occurrences_amount_check check (amount_cents is null or amount_cents > 0),
      constraint recurring_occurrences_confirmed_shape_check check (status <> 'confirmed' or (
        actual_transaction_id is not null and paid_date is not null and amount_cents is not null
        and currency is not null and confirmed_at is not null)),
      constraint recurring_occurrences_skipped_shape_check check (status <> 'skipped' or actual_transaction_id is null));
    create table public.recurring_transaction_reminders_sent (expense_id uuid, occurrence_date date);
    create table public.notification_events (
      id uuid primary key default gen_random_uuid(), user_id uuid, event_type text not null,
      is_sent boolean not null default false, payload jsonb not null default '{}'::jsonb);
    create table public.expense_split_groups (id uuid primary key, recurring_occurrence_id uuid);

    create function public.is_member_of_household(uuid, uuid) returns boolean language sql as $$
      select $1 = '${household}'::uuid and $2 in ('${owner}'::uuid, '${member}'::uuid)
    $$;
    create function public.recurring_user_wall_now_v1(uuid) returns timestamp language sql as $$
      select current_setting('fixture.wall_now')::timestamp
    $$;
    create function public.recurring_recipient_wall_now_v1(uuid, timestamptz) returns timestamp language sql as $$
      select current_setting('fixture.wall_now')::timestamp
    $$;
    create function public.build_projected_recurring_expense_id_v1(text, date) returns text language sql as $$
      select 'recurring_' || $1 || '_' || to_char($2, 'YYYYMMDD')
    $$;
    create function public.recurring_occurrence_has_settlement_activity_v1(uuid, uuid) returns boolean
      language sql as $$ select false $$;
    create function public.reconcile_bank_recurring_occurrences_v1(uuid, uuid[], uuid) returns void
      language sql as $$ select $$;
    -- Production definition (20250626_dashboard_schema.sql).
    create function public.update_updated_at_column() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end $$;
    create function public.households_commit_expense_split_write_v3(
      uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid) returns void
      language sql as $$ select $$;
  `);
  for (const definition of await latestBaseDefinitions(BASE_FUNCTIONS)) await db.exec(definition);
  await db.exec(`
    create trigger recurring_occurrences_updated_at before update on public.recurring_occurrences
      for each row execute function public.update_updated_at_column();
    create trigger recurring_occurrence_preserve_skip before update on public.recurring_occurrences
      for each row execute function public.recurring_occurrence_preserve_skip_v1();
  `);
  // Production also has these functions; the migration redefines them.
  const replaced = await latestBaseDefinitions([
    "confirm_recurring_occurrence_v1",
    "suppress_resolved_recurring_reminder_event_v1",
    "has_actionable_recurring_occurrences_v1",
  ]);
  for (const definition of replaced) await db.exec(definition);
  await db.exec(await readFile(migrationFixtureURL(LIFECYCLE_MIGRATION), "utf8"));
  for (const file of FOLLOW_UP_MIGRATIONS) {
    await db.exec(await readFile(migrationFixtureURL(file), "utf8"));
  }
  await db.exec(`
    create trigger suppress_resolved_recurring_reminder_event before insert on public.notification_events
      for each row execute function public.suppress_resolved_recurring_reminder_event_v1();
  `);
});

after(() => db.close());

beforeEach(async () => {
  await db.exec(`
    reset fixture.role; reset fixture.uid;
    truncate public.recurring_reminder_receipts, public.recurring_series_terms, public.recurring_occurrences,
      public.recurring_transaction_reminders_sent, public.notification_events cascade;
    delete from public.expenses where parent_recurring_id is not null;
    delete from public.expenses;
  `);
  await clock("2026-02-20 10:00");
});

async function clock(wallNow) {
  await db.exec(`set fixture.wall_now = '${wallNow}'`);
}

async function rows(sql, params = []) {
  return (await db.query(sql, params)).rows;
}

async function one(sql, params = []) {
  return (await rows(sql, params))[0];
}

async function rejects(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.match(String(error.message), new RegExp(`^${code}$`), `expected ${code}, got ${error.message}`);
    return true;
  });
}

const monthlyRule = (extra = {}) => ({ frequency: "monthly", anchor_date: "2026-01-15", interval: 1, ...extra });

async function createSeries({ rule = monthlyRule(), amount = 10000, account = walletEur, user = owner,
  householdId = null, privacy = "full", currency = "EUR", category = "rent", rawText = "Rent" } = {}) {
  return (await one(
    `insert into public.expenses (user_id, household_id, privacy_scope, is_recurring, recurrence_rule,
       amount_cents, account_id, currency, category, raw_text, date)
     values ($1, $2, $3, true, $4, $5, $6, $7, $8, $9, ($4::jsonb ->> 'anchor_date')::date)
     returning id`,
    [user, householdId, privacy, JSON.stringify(rule), amount, account, currency, category, rawText],
  )).id;
}

async function rule(id) {
  return (await one("select recurrence_rule from public.expenses where id = $1", [id])).recurrence_rule;
}

async function confirm(id, date, { amount = 10000, account = walletEur, expected = null, actor = owner } = {}) {
  return (await one(
    `select public.confirm_recurring_occurrence_v1($1, $2, $3::date, $3::date, $4, $5, null, 'paid',
       null, null, false, null, null, $6) as result`,
    [actor, id, date, amount, account, expected],
  )).result;
}

async function completeReminder(id, date, requestId, { actor = owner, notes = "done", completion = date } = {}) {
  return (await one(
    "select public.complete_recurring_reminder_v1($1, $2, $3::date, $4::date, $5, $6) as result",
    [actor, id, date, completion, notes, requestId],
  )).result;
}

async function history(id, actor = owner) {
  return (await one("select public.list_recurring_occurrences_v2($1, $2, null, 50) as result", [actor, id]))
    .result.items;
}

async function convertToReminder(id) {
  await db.query(
    `update public.expenses set amount_cents = 0, account_id = null,
       recurrence_rule = recurrence_rule || '{"is_reminder": true}'::jsonb where id = $1`,
    [id],
  );
}

describe("calendar helpers match the production enumerator", () => {
  test("final slot and ordinal agree with project_recurring_occurrence_dates_v1", async () => {
    const anchors = ["2024-01-31", "2024-02-29", "2025-03-31", "2026-01-15", "2026-08-30", "2025-12-31"];
    // semi_monthly is not expanded by production: one slot on the anchor date.
    const frequencies = ["daily", "weekly", "biweekly", "monthly", "yearly", "semi_monthly"];
    let compared = 0;
    for (const anchor of anchors) {
      for (const frequency of frequencies) {
        for (const interval of [1, 2, 3]) {
          const projected = (await rows(
            `select day::text from public.project_recurring_occurrence_dates_v1(
               $1::date, $2, $3, $1::date, date '2300-01-01', null, '{}'::date[]) day
             limit 40`,
            [anchor, frequency, interval],
          )).map((row) => row.day);
          const computed = (await rows(
            `select public.recurring_final_slot_date_v1($1::date, $2, $3, n)::text as day
             from generate_series(1, 40) n order by n`,
            [anchor, frequency, interval],
          )).map((row) => row.day).filter((day) => day !== null);
          assert.deepEqual(computed, projected, `${anchor} ${frequency}/${interval}`);
          for (const [index, day] of projected.entries()) {
            const ordinals = await one(
              `select public.recurring_calendar_ordinal_v1($1::date, $2, $3, $4::date) as at_slot,
                      public.recurring_calendar_ordinal_v1($1::date, $2, $3, $4::date - 1) as before_slot`,
              [anchor, frequency, interval, day],
            );
            assert.equal(ordinals.at_slot, index + 1);
            assert.equal(ordinals.before_slot, index);
            compared++;
          }
        }
      }
    }
    assert.ok(compared > 3000);
  });
});

describe("occurrence-count limits", () => {
  test("limits, reminders and replacement need a frequency production expands", async () => {
    const semiMonthly = monthlyRule({ frequency: "semi_monthly" });
    await rejects(createSeries({ rule: { ...semiMonthly, occurrence_count: 4 } }), "RECURRING_FREQUENCY_UNSUPPORTED");
    await rejects(createSeries({ rule: { ...semiMonthly, is_reminder: true }, amount: 0, account: null }),
      "RECURRING_FREQUENCY_UNSUPPORTED");
    const id = await createSeries({ rule: semiMonthly });
    await rejects(db.query(
      `update public.expenses set recurrence_rule = recurrence_rule || '{"occurrence_count": 3}'::jsonb
       where id = $1`, [id]), "RECURRING_FREQUENCY_UNSUPPORTED");
    // Existing semi-monthly series keep working for ordinary edits.
    await db.query("update public.expenses set raw_text = 'Rent (semi)' where id = $1", [id]);
    await rejects(db.query(
      `select public.replace_recurring_schedule_v1($1, $2, gen_random_uuid(), '2026-03-01', 'semi_monthly', 1)`,
      [owner, id]), "OCCURRENCE_INVALID_INPUT");
  });

  test("the server derives the inclusive end date from the limit", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 6, end_date: "2099-01-01" }) });
    assert.equal((await rule(id)).end_date, "2026-06-15");
    const scheduled = await rows(
      `select day::text from public.project_recurring_occurrence_dates_v1(
         '2026-01-15', 'monthly', 1, '2026-01-01', '2027-12-31', '2026-06-15', '{}') day`,
    );
    assert.equal(scheduled.length, 6);
  });

  test("an older client that omits the limit keeps it and cannot move the end date", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 6 }) });
    await db.query(
      `update public.expenses set amount_cents = 12000,
         recurrence_rule = '{"frequency":"monthly","anchor_date":"2026-01-15","interval":1,"end_date":"2026-06-15"}'
       where id = $1`, [id]);
    assert.equal((await rule(id)).occurrence_count, 6);
    await rejects(db.query(
      `update public.expenses set recurrence_rule =
         '{"frequency":"monthly","anchor_date":"2026-01-15","interval":1,"end_date":"2026-09-15"}' where id = $1`,
      [id]), "OCCURRENCE_COUNT_RULE_CHANGE");
  });

  test("a limit cannot drop a due or recorded slot, but can grow or be cleared", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 6 }) });
    await rejects(db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{occurrence_count}', '1')
       where id = $1`, [id]), "OCCURRENCE_LIMIT_BELOW_HISTORY");
    await db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{occurrence_count}', '2')
       where id = $1`, [id]);
    assert.equal((await rule(id)).end_date, "2026-02-15");
    await db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{occurrence_count}', '9')
       where id = $1`, [id]);
    assert.equal((await rule(id)).end_date, "2026-09-15");
    await db.query(
      `update public.expenses set recurrence_rule =
         (recurrence_rule - 'end_date') || '{"occurrence_count": null}' where id = $1`, [id]);
    const cleared = await rule(id);
    assert.equal(cleared.occurrence_count, undefined);
    assert.equal(cleared.end_date, undefined);
  });

  test("an early-confirmed future slot is protected from a lower limit", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 6 }) });
    await confirm(id, "2026-03-15");
    await rejects(db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{occurrence_count}', '2')
       where id = $1`, [id]), "OCCURRENCE_LIMIT_BELOW_HISTORY");
  });

  test("invalid limits are rejected", async () => {
    for (const count of ["0", "1.5", "10001", '"3"']) {
      await rejects(createSeries({ rule: monthlyRule({ occurrence_count: JSON.parse(count) }) }),
        "OCCURRENCE_INVALID_INPUT");
    }
  });
});

describe("schedule protection", () => {
  test("cadence changes are locked once a slot is due, free before", async () => {
    const established = await createSeries();
    await rejects(db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{frequency}', '"weekly"')
       where id = $1`, [established]), "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED");
    await rejects(db.query("update public.expenses set date = '2026-01-20' where id = $1", [established]),
      "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED");
    // A reformatted date or interval is not a schedule change.
    await db.query(
      `update public.expenses set raw_text = 'Rent (flat 2)', recurrence_rule = recurrence_rule
         || '{"anchor_date": "2026-01-15T00:00:00Z", "interval": "1"}'::jsonb where id = $1`, [established]);
    const fresh = await createSeries({ rule: monthlyRule({ anchor_date: "2026-05-01" }) });
    await db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{frequency}', '"weekly"')
       where id = $1`, [fresh]);
    assert.equal((await rule(fresh)).frequency, "weekly");
  });

  test("clients cannot write server-owned keys", async () => {
    await rejects(createSeries({ rule: monthlyRule({ stopped_at: "2026-01-01T00:00:00Z" }) }),
      "RECURRING_SERVER_FIELD_CHANGE");
    const id = await createSeries();
    await rejects(db.query(
      `update public.expenses set recurrence_rule = recurrence_rule || '{"has_dated_terms": true}' where id = $1`,
      [id]), "RECURRING_SERVER_FIELD_CHANGE");
  });

  test("bank-generated series keep their provider authority", async () => {
    const id = await createSeries();
    await db.query(
      `update public.expenses set provider_fields = '{"source":"plaid_recurring_template"}' where id = $1`, [id]);
    await db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{anchor_date}', '"2026-01-16"')
       where id = $1`, [id]);
    assert.equal((await rule(id)).anchor_date, "2026-01-16");
  });
});

describe("recurring reminders", () => {
  test("reminders carry no money, wallet or forecast", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    assert.equal((await rule(id)).projection_enabled, false);
    await rejects(createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 500, account: null }),
      "OCCURRENCE_INVALID_REMINDER");
    await rejects(createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0 }),
      "OCCURRENCE_INVALID_REMINDER");
    // An older client sends a positive amount and omits is_reminder.
    await rejects(db.query(
      `update public.expenses set amount_cents = 2500,
         recurrence_rule = '{"frequency":"monthly","anchor_date":"2026-01-15","interval":1}' where id = $1`,
      [id]), "OCCURRENCE_INVALID_REMINDER");
    const projected = await rows(
      `select * from public.get_projected_scoped_recurring_expenses_v1($1, 'personal', null, null,
         '2026-01-01', '2026-12-31')`, [owner]);
    assert.equal(projected.length, 0);
  });

  test("completion records metadata without a transaction and is never financial", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    await rejects(confirm(id, "2026-01-15"), "OCCURRENCE_NOT_FINANCIAL");
    const result = await completeReminder(id, "2026-01-15", "req-1", { completion: "2026-01-16" });
    assert.equal(result.occurrence.status, "completed_no_transaction");
    assert.equal(result.occurrence.completion_date, "2026-01-16");
    assert.equal(result.occurrence.completion_notes, "done");
    const actuals = await rows("select id from public.expenses where parent_recurring_id = $1", [id]);
    assert.equal(actuals.length, 0);
    assert.deepEqual((await rule(id)).excluded_dates, ["2026-01-15"]);
    await rejects(db.query("select public.skip_recurring_occurrence_v1($1, $2, '2026-01-15')", [owner, id]),
      "OCCURRENCE_CONFLICT");
    const items = await history(id);
    const completed = items.find((item) => item.scheduled_occurrence_date === "2026-01-15");
    assert.equal(completed.is_reminder, true);
    assert.equal(completed.amount_cents, null);
    const pending = items.find((item) => item.scheduled_occurrence_date === "2026-02-15");
    assert.equal(pending.is_reminder, true);
    assert.equal(pending.amount_cents, null);
  });

  test("a due reminder is actionable only for clients that can complete it", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    const badge = async (...include) => (await one(
      `select public.has_actionable_recurring_occurrences_v1($1, null, null${include.length ? ", $2" : ""})
         as result`, [owner, ...include])).result;
    assert.equal(await badge(), true);
    assert.equal(await badge(true), true);
    assert.equal(await badge(false), false);
    await completeReminder(id, "2026-01-15", "badge-1");
    await completeReminder(id, "2026-02-15", "badge-2");
    assert.equal(await badge(), false);
  });

  test("a delayed completion retry after an undo does not complete again", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    const completed = await completeReminder(id, "2026-02-15", "complete-1");
    const revision = (await one(
      "select updated_at from public.recurring_occurrences where recurring_id = $1", [id])).updated_at;
    await one(
      `select public.revise_recurring_reminder_completion_v1($1, $2, '2026-02-15', $3, true, null, null, 'undo-1')`,
      [owner, id, revision.toISOString()]);
    const replay = await completeReminder(id, "2026-02-15", "complete-1");
    assert.equal(replay.duplicate, true);
    assert.equal(replay.occurrence.id, completed.occurrence.id);
    const state = await one("select status from public.recurring_occurrences where recurring_id = $1", [id]);
    assert.equal(state.status, "pending");
    assert.deepEqual((await rule(id)).excluded_dates, []);
    // A request ID cannot be reused by another actor or with other content.
    await rejects(completeReminder(id, "2026-02-15", "complete-1", { notes: "changed" }), "OCCURRENCE_CONFLICT");
  });

  test("edits require the current revision and keep the completion", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    await completeReminder(id, "2026-02-15", "complete-1");
    await rejects(one(
      `select public.revise_recurring_reminder_completion_v1($1, $2, '2026-02-15', '2020-01-01T00:00:00Z',
         false, '2026-02-14', 'later', 'edit-1')`, [owner, id]), "OCCURRENCE_CONFLICT");
    const revision = (await one(
      "select updated_at from public.recurring_occurrences where recurring_id = $1", [id])).updated_at;
    // Millisecond precision is enough, as sent by browsers.
    const edited = (await one(
      `select public.revise_recurring_reminder_completion_v1($1, $2, '2026-02-15', $3, false, '2026-02-14',
         'later', 'edit-2') as result`, [owner, id, revision.toISOString()])).result;
    assert.equal(edited.occurrence.completion_notes, "later");
    assert.equal(edited.occurrence.status, "completed_no_transaction");
  });

  test("future reminders follow the financial confirmation window", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    await completeReminder(id, "2026-03-15", "next", { completion: "2026-02-20" });
    await rejects(completeReminder(id, "2026-04-15", "later", { completion: "2026-02-20" }), "OCCURRENCE_NOT_DUE");
    await rejects(completeReminder(id, "2026-02-15", "future-date", { completion: "2026-02-21" }),
      "OCCURRENCE_PAID_DATE_IN_FUTURE");
  });
});

describe("financial and reminder conversion", () => {
  test("due slots stay financial obligations after conversion to a reminder", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 6 }) });
    await convertToReminder(id);
    const converted = await rule(id);
    assert.equal(converted.is_reminder, true);
    assert.equal(converted.has_dated_terms, true);
    assert.equal(converted.occurrence_count, 6);
    assert.equal(converted.end_date, "2026-06-15");
    const boundary = await one("select through_date::text, terms from public.recurring_series_terms");
    assert.equal(boundary.through_date, "2026-02-15");
    assert.equal(boundary.terms.amount_cents, 10000);
    assert.equal(boundary.terms.account_id, walletEur);

    const items = await history(id);
    const due = items.filter((item) => item.scheduled_occurrence_date <= "2026-02-15");
    assert.equal(due.length, 2);
    for (const item of due) {
      assert.equal(item.is_reminder, false);
      assert.equal(item.amount_cents, 10000);
      assert.equal(item.currency, "EUR");
      assert.equal(item.effective_account_id, walletEur);
    }
    const projected = await rows(
      `select date::text, amount_cents from public.get_projected_scoped_recurring_expenses_v1(
         $1, 'personal', null, null, '2026-01-01', '2026-12-31') order by date`, [owner]);
    assert.deepEqual(projected.map((row) => [row.date, Number(row.amount_cents)]),
      [["2026-01-15", 10000], ["2026-02-15", 10000]]);

    // Historical financial slots confirm with their own terms.
    await rejects(confirm(id, "2026-01-15", { amount: 9000 }), "OCCURRENCE_HISTORICAL_TERMS_REQUIRED");
    await rejects(completeReminder(id, "2026-01-15", "wrong-type"), "OCCURRENCE_NOT_A_REMINDER");
    const confirmed = await confirm(id, "2026-01-15");
    assert.equal(confirmed.transaction.currency, "EUR");
    assert.equal(confirmed.transaction.category, "rent");
    assert.equal(confirmed.transaction.account_id, walletEur);
    await rejects(confirm(id, "2026-02-15", { amount: 9000, expected: { amount_cents: 9000, currency: "EUR",
      account_id: walletEur } }), "OCCURRENCE_HISTORICAL_TERMS_CHANGED");
    const adjusted = await confirm(id, "2026-02-15", { amount: 9000, expected: { amount_cents: 10000,
      currency: "EUR", account_id: walletEur } });
    assert.equal(Number(adjusted.transaction.amount_cents), 9000);
    await clock("2026-03-20 10:00");
    await rejects(confirm(id, "2026-03-15"), "OCCURRENCE_NOT_FINANCIAL");
    await completeReminder(id, "2026-03-15", "march");
  });

  test("successive conversions keep each slot's own terms", async () => {
    const id = await createSeries();
    await convertToReminder(id);
    await clock("2026-04-20 10:00");
    await db.query(
      `update public.expenses set amount_cents = 4200, account_id = $2, currency = 'USD', category = 'gym',
         recurrence_rule = recurrence_rule || '{"is_reminder": false}'::jsonb where id = $1`, [id, walletUsd]);
    assert.equal((await rule(id)).is_reminder, undefined);
    const boundaries = await rows(
      "select through_date::text, terms ->> 'amount_cents' amount, terms -> 'recurrence_rule' ->> 'is_reminder' reminder from public.recurring_series_terms order by through_date");
    assert.deepEqual(boundaries.map((row) => [row.through_date, row.amount, row.reminder]),
      [["2026-02-15", "10000", null], ["2026-04-15", "0", "true"]]);
    await clock("2026-05-20 10:00");
    const items = await history(id);
    const byDate = Object.fromEntries(items.map((item) => [item.scheduled_occurrence_date, item]));
    assert.equal(byDate["2026-02-15"].is_reminder, false);
    assert.equal(byDate["2026-02-15"].currency, "EUR");
    assert.equal(byDate["2026-03-15"].is_reminder, true);
    assert.equal(byDate["2026-05-15"].is_reminder, false);
    assert.equal(byDate["2026-05-15"].amount_cents, 4200);
    assert.equal(byDate["2026-05-15"].currency, "USD");
    const eurOnly = await rows(
      `select date::text from public.get_projected_scoped_recurring_expenses_v1(
         $1, 'personal', null, 'EUR', '2026-01-01', '2026-06-30') order by date`, [owner]);
    assert.deepEqual(eurOnly.map((row) => row.date), ["2026-01-15", "2026-02-15"]);
    const usdOnly = await rows(
      `select date::text from public.get_projected_scoped_recurring_expenses_v1(
         $1, 'personal', null, 'USD', '2026-01-01', '2026-06-30') order by date`, [owner]);
    assert.deepEqual(usdOnly.map((row) => row.date), ["2026-05-15", "2026-06-15"]);
  });

  test("conversion back to financial requires a positive amount and is unavailable for split series", async () => {
    const id = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null });
    await rejects(db.query(
      `update public.expenses set recurrence_rule = recurrence_rule || '{"is_reminder": false}' where id = $1`,
      [id]), "OCCURRENCE_INVALID_INPUT");
    const split = await createSeries();
    await db.query("update public.expenses set split_group_id = gen_random_uuid() where id = $1", [split]);
    await rejects(convertToReminder(split), "OCCURRENCE_CONVERSION_NOT_ELIGIBLE");
  });
});

describe("stop, delete and replacement", () => {
  test("stop keeps due, recorded and early-confirmed slots and is idempotent", async () => {
    const id = await createSeries();
    await confirm(id, "2026-03-15");
    const stopped = (await one("select public.stop_recurring_series_v1($1, $2) as result", [owner, id])).result;
    assert.equal(stopped.recurrence_rule.end_date, "2026-03-15");
    assert.ok(stopped.recurrence_rule.stopped_at);
    const again = (await one("select public.stop_recurring_series_v1($1, $2) as result", [owner, id])).result;
    assert.equal(again.recurrence_rule.stopped_at, stopped.recurrence_rule.stopped_at);
    await rejects(db.query(
      `update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{end_date}', '"2026-12-15"')
       where id = $1`, [id]), "RECURRING_STOPPED_RULE_CHANGE");
    // Older clients can still edit notes of a stopped series.
    await db.query(
      `update public.expenses set raw_text = 'Old rent',
         recurrence_rule = (recurrence_rule - 'stopped_at') where id = $1`, [id]);
    assert.ok((await rule(id)).stopped_at);
    const items = await history(id);
    assert.deepEqual(items.map((item) => item.scheduled_occurrence_date),
      ["2026-03-15", "2026-02-15", "2026-01-15"]);
  });

  test("delete is refused once history exists and never removes payments", async () => {
    const established = await createSeries();
    const result = (await one("select public.delete_recurring_series_v1($1, $2) as result", [owner, established]))
      .result;
    assert.equal(result.code, "RECURRING_HAS_HISTORY");
    await rejects(db.query(
      "update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = $1",
      [established]), "RECURRING_HAS_HISTORY");
    const fresh = await createSeries({ rule: monthlyRule({ anchor_date: "2026-05-01" }) });
    const deleted = (await one("select public.delete_recurring_series_v1($1, $2) as result", [owner, fresh])).result;
    assert.equal(deleted.success, true);
    // Hard wallet deletion (delete_wallet_hard) still removes the wallet's rows.
    await db.query(
      `update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted', account_id = null
       where account_id = $1`, [walletEur]);
    assert.ok((await one("select deleted_at from public.expenses where id = $1", [established])).deleted_at);
  });

  test("count-limited replacement hands over unused slots exactly once", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 6 }) });
    await confirm(id, "2026-03-15");
    const budget = (await one("select public.get_recurring_replacement_budget_v1($1, $2) as result", [owner, id]))
      .result;
    assert.deepEqual(budget, { first_start_date: "2026-03-16", remaining_count: 3, occurrence_limited: true });
    const replacementId = "77777777-7777-4777-8777-777777777777";
    const replace = (start, expected) => one(
      `select public.replace_recurring_schedule_v1($1, $2, $3, $4::date, 'weekly', 2, null, $5) as result`,
      [owner, id, replacementId, start, expected]);
    await rejects(replace("2026-03-15", 3), "OCCURRENCE_REPLACEMENT_START_CONFLICT");
    await rejects(replace("2026-04-01", 4), "OCCURRENCE_REPLACEMENT_COUNT_CHANGED");
    const replaced = (await replace("2026-04-01", 3)).result;
    assert.equal(replaced.replacement_occurrence_count, 3);
    assert.equal(replaced.replaced_end_date, "2026-03-15");
    const newRule = await rule(replacementId);
    assert.equal(newRule.end_date, "2026-04-29");
    assert.equal(newRule.replaces_series_id, id);
    assert.equal(newRule.excluded_dates, undefined);
    const oldRule = await rule(id);
    assert.equal(oldRule.end_date, "2026-03-15");
    assert.ok(oldRule.stopped_at);
    assert.equal(oldRule.occurrence_count, 6);
    const retry = (await replace("2026-04-01", 3)).result;
    assert.equal(retry.duplicate, true);
    assert.equal((await rows("select id from public.expenses where is_recurring")).length, 2);
  });

  test("a new positive limit is required when no slots remain", async () => {
    const id = await createSeries({ rule: monthlyRule({ occurrence_count: 2 }) });
    const replace = (count) => one(
      `select public.replace_recurring_schedule_v1($1, $2, gen_random_uuid(), '2026-03-01', 'monthly', 1, $3)
       as result`, [owner, id, count]);
    await rejects(replace(null), "OCCURRENCE_REPLACEMENT_COUNT_REQUIRED");
    assert.equal((await replace(4)).result.replacement_occurrence_count, 4);
  });

  test("an uncounted replacement keeps the date limit", async () => {
    const id = await createSeries({ rule: monthlyRule({ end_date: "2026-12-31" }) });
    const result = (await one(
      `select public.replace_recurring_schedule_v1($1, $2, gen_random_uuid(), '2026-03-01', 'weekly', 1) as result`,
      [owner, id])).result;
    assert.equal(result.replacement_end_date, "2026-12-31");
    await rejects(one(
      `select public.replace_recurring_schedule_v1($1, $2, gen_random_uuid(), '2026-03-01', 'weekly', 1)`,
      [owner, id]), "OCCURRENCE_REPLACEMENT_NOT_ELIGIBLE");
  });
});

describe("Space authorization and account erasure", () => {
  test("members cannot manage another member's private schedule", async () => {
    const id = await createSeries({ householdId: household, privacy: "private", account: null,
      rule: monthlyRule({ is_reminder: true }), amount: 0 });
    await rejects(completeReminder(id, "2026-01-15", "member", { actor: member }), "OCCURRENCE_UNAUTHORIZED");
    await rejects(db.query("select public.skip_recurring_occurrence_v1($1, $2, '2026-01-15')", [member, id]),
      "OCCURRENCE_UNAUTHORIZED");
    await rejects(db.query("select public.stop_recurring_series_v1($1, $2)", [member, id]),
      "OCCURRENCE_UNAUTHORIZED");
    await rejects(db.query("select public.skip_recurring_occurrence_v1($1, $2, '2026-01-15')", [outsider, id]),
      "OCCURRENCE_UNAUTHORIZED");
    const context = (await one(
      "select public.list_recurring_series_lifecycle_context_v1($1, array[$2::uuid]) as result", [member, id])).result;
    assert.deepEqual(context, {});
  });

  test("account deletion succeeds after completing another member's shared reminder", async () => {
    const id = await createSeries({ householdId: household, account: null,
      rule: monthlyRule({ is_reminder: true }), amount: 0 });
    await completeReminder(id, "2026-01-15", "member-done", { actor: member });
    await db.query("delete from auth.users where id = $1", [member]);
    const occurrence = await one("select status, confirmed_by_user_id from public.recurring_occurrences");
    assert.equal(occurrence.status, "completed_no_transaction");
    assert.equal(occurrence.confirmed_by_user_id, null);
    const receipt = await one("select actor_id from public.recurring_reminder_receipts");
    assert.equal(receipt.actor_id, null);
    await db.query("insert into auth.users values ($1)", [member]);
  });
});

describe("notifications", () => {
  test("resolved, stopped and reminder slots are handled before delivery", async () => {
    const reminder = await createSeries({ rule: monthlyRule({ is_reminder: true }), amount: 0, account: null,
      rawText: "Water the plants" });
    await completeReminder(reminder, "2026-02-15", "done");
    const insertEvent = (id, day) => db.query(
      `insert into public.notification_events (user_id, event_type, payload)
       values ($1, 'recurring_reminder', jsonb_build_object('expense_id', $2::text, 'occurrence_date', $3::text,
         'amount_cents', 0))`, [owner, id, day]);
    await insertEvent(reminder, "2026-02-15");
    await insertEvent(reminder, "2026-03-15");
    const events = await rows("select payload from public.notification_events");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.is_reminder, true);
    assert.equal(events[0].payload.reminder_label, "Water the plants");

    const stopped = await createSeries();
    await db.query("select public.stop_recurring_series_v1($1, $2)", [owner, stopped]);
    await insertEvent(stopped, "2026-03-15");
    assert.equal((await rows("select 1 from public.notification_events")).length, 1);
  });
});

describe("a series saved by a statement import or a batch save", () => {
  // save-transactions-batch stores the request key of the save on the series.
  async function importedSeries() {
    const id = await createSeries();
    await db.query("update public.expenses set import_request_key = 'trace-1:0' where id = $1", [id]);
    return id;
  }

  test("confirming its payments leaves the series' import request key on the series", async () => {
    const id = await importedSeries();
    for (const date of ["2026-01-15", "2026-02-15"]) {
      const result = await confirm(id, date);
      assert.equal(result.duplicate, false);
      const actual = await one("select import_request_key from public.expenses where id = $1",
        [result.transaction.id]);
      assert.equal(actual.import_request_key, null);
    }
    assert.equal((await one("select import_request_key from public.expenses where id = $1", [id]))
      .import_request_key, "trace-1:0");
  });

  test("an occurrence override records its payment", async () => {
    const id = await importedSeries();
    const result = (await one(
      `select public.save_recurring_occurrence_override_v1($1, $2, '2026-01-15', '2026-01-15', 10000, $3,
         null, 'paid', null, null, false, null, 'utilities', 'EUR', null) as result`,
      [owner, id, walletEur],
    )).result;
    assert.equal(result.duplicate, false);
    assert.equal(result.transaction.category, "utilities");
    assert.equal(result.transaction.import_request_key, null);
  });
});

describe("editing the wallet of a recorded payment", () => {
  async function edit(id, date, args) {
    const names = Object.keys(args);
    return (await one(
      `select public.update_recurring_occurrence_v1(p_actor_user_id => $1, p_recurring_id => $2,
         p_scheduled_occurrence_date => $3::date${names.map((name, i) => `, ${name} => $${i + 4}`).join("")})
         as result`,
      [owner, id, date, ...Object.values(args)],
    )).result;
  }
  const walletOf = async (transactionId) =>
    (await one("select account_id from public.expenses where id = $1", [transactionId])).account_id;

  test("p_clear_account takes the payment out of its wallet", async () => {
    const id = await createSeries();
    const confirmed = await confirm(id, "2026-01-15");
    assert.equal(await walletOf(confirmed.transaction.id), walletEur);
    const result = await edit(id, "2026-01-15", { p_clear_account: true });
    assert.equal(result.transaction.account_id, null);
    assert.equal(await walletOf(confirmed.transaction.id), null);
  });

  test("a call that leaves the wallet out keeps it, as before", async () => {
    const id = await createSeries();
    const confirmed = await confirm(id, "2026-01-15");
    await edit(id, "2026-01-15", { p_description: "January rent" });
    await edit(id, "2026-01-15", { p_account_id: null, p_amount_cents: 12000 });
    assert.equal(await walletOf(confirmed.transaction.id), walletEur);
  });

  test("clearing the wallet while naming one is refused", async () => {
    const id = await createSeries();
    await confirm(id, "2026-01-15");
    await rejects(edit(id, "2026-01-15", { p_clear_account: true, p_account_id: walletEur }),
      "OCCURRENCE_INVALID_INPUT");
  });
});
