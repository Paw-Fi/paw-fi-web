// Notification privacy, checked against the production SQL.
//
// The fixture loads, verbatim from the migrations: the notification event
// type, the notification_events table, its row policy and
// is_member_of_household (20251021); notify_household_members_expense
// (20251021, its latest definition) with its grant to authenticated
// (20250124); create_member_reminder_event (20260716170000);
// acknowledge_transaction (20260623120000); the daily-nudge helpers (20260118,
// 20260329); and the two delivery tables (20251112, 20260329). Every object
// gets Supabase's default grants (all tables and functions in public to anon,
// authenticated and service_role). One Shared Space is seeded with the rows
// production holds, every exploit is reproduced on those definitions, then
// 20261212123000_notification_privacy.sql is applied verbatim.
//
// The other tables keep only the columns these functions use. Nothing is
// pushed here: the insert trigger only forwards the new row's id to
// households-send-push-notification, which accepts the service role alone and
// rereads the row, so what a row says is what gets pushed.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");
const src = {
  joint: await migration("20251021_households_joint_accounts.sql"),
  autoAccept: await migration("20250124_auto_accept_splits.sql"),
  softDelete: await migration("20260623120000_enforce_expenses_soft_delete_visibility.sql"),
  reminderQueue: await migration("20260716170000_restore_notification_fallback_processing.sql"),
  lastExpense: await migration("20260118_get_last_expense_per_user.sql"),
  nudgeQueries: await migration("20260329_expense_daily_nudges_rpc_queries.sql"),
  recurringReminders: await migration("20251112_recurring_reminders.sql"),
  emailQueue: await migration("20260329_subscription_followup_email_queue.sql"),
  privacy: await migration("20261212123000_notification_privacy.sql"),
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

function statement(source, text) {
  assert.ok(source.includes(text), `production statement: ${text}`);
  return text;
}

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const H = id(100);
// A, B and C share the Space H; X is signed in but belongs to another Space.
const [A, B, C, X] = [1, 2, 3, 4].map(id);
const E = {
  full: id(201),
  priv: id(202),
  balances: id(203),
  unscoped: id(204),
  series: id(205), // A's private recurring template
  incomeFull: id(211),
  incomePriv: id(212),
  personal: id(213), // A's Personal income
  gone: id(299), // a transaction that no longer exists
};

async function loadProductionSchema(db) {
  await db.exec(`
    set timezone = 'UTC';
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on functions to anon, authenticated, service_role;
    create schema auth;
    grant usage on schema auth to anon, authenticated, service_role;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create type privacy_scope as enum ('private', 'balances_only', 'full');
    create table households(id uuid primary key, name text);
    create table household_members(household_id uuid references households(id),
      user_id uuid references auth.users(id), role text default 'member',
      primary key (household_id, user_id));
    create table expenses(id uuid primary key, user_id uuid, household_id uuid,
      type text not null default 'expense', amount_cents bigint not null, currency text,
      category text, raw_text text, source text, privacy_scope privacy_scope default 'full',
      is_recurring boolean default false, acknowledged_by uuid[] default '{}',
      created_at timestamptz default now(), deleted_at timestamptz);
    create table subscriptions(id uuid primary key);
  `);
  await db.exec(between(src.joint, "CREATE TYPE notification_event_type AS ENUM (",
    "-- ====================\n-- HOUSEHOLDS TABLE"));
  // Values added by later migrations (20251104, 20251112, the log reminders).
  for (const value of ["income_acknowledged", "recurring_reminder", "log_expense_reminder"])
    await db.exec(`alter type notification_event_type add value if not exists '${value}'`);
  await db.exec(between(src.joint, "CREATE TABLE IF NOT EXISTS public.notification_events (",
    "-- ====================\n-- PERFORMANCE INDEXES"));
  await db.exec(productionFunction(src.joint, "is_member_of_household", "CREATE OR REPLACE FUNCTION"));
  await db.exec(statement(src.joint, "ALTER TABLE public.notification_events ENABLE ROW LEVEL SECURITY;"));
  await db.exec(between(src.joint, 'CREATE POLICY "Users can view their notifications" ON public.notification_events',
    "-- ====================\n-- UPDATED EXPENSES RLS"));
  await db.exec(productionFunction(src.joint, "notify_household_members_expense", "CREATE OR REPLACE FUNCTION"));
  await db.exec(statement(src.autoAccept,
    "GRANT EXECUTE ON FUNCTION public.notify_household_members_expense TO authenticated;"));
  await db.exec(productionFunction(src.reminderQueue, "create_member_reminder_event"));
  await db.exec(between(src.reminderQueue,
    "revoke execute on function public.create_member_reminder_event(", "\ndo $$"));
  await db.exec(productionFunction(src.softDelete, "acknowledge_transaction", "CREATE OR REPLACE FUNCTION"));
  await db.exec(productionFunction(src.lastExpense, "get_last_expense_per_user", "CREATE OR REPLACE FUNCTION"));
  await db.exec(productionFunction(src.nudgeQueries, "get_recent_log_expense_reminder_users",
    "CREATE OR REPLACE FUNCTION"));
  await db.exec(productionFunction(src.nudgeQueries, "get_log_expense_reminder_stats",
    "CREATE OR REPLACE FUNCTION"));
  await db.exec(between(src.recurringReminders,
    "CREATE TABLE IF NOT EXISTS public.recurring_transaction_reminders_sent (", "-- Performance indexes"));
  await db.exec(between(src.emailQueue,
    "CREATE TABLE IF NOT EXISTS public.subscription_followup_email_queue (",
    "CREATE INDEX IF NOT EXISTS idx_subscription_followup_queue_due"));
}

// Rows written before this release, as production's writers wrote them.
const NOTIFICATIONS = [
  ["b:full-expense", B, H, "expense_added", { expense_id: E.full, actor_user_id: A,
    expense_data: { actor_name: "Ana", amount_cents: 9000, currency: "EUR", note: "Weekly groceries" } }],
  ["b:private-expense", B, H, "expense_added", { expense_id: E.priv, actor_user_id: A,
    expense_data: { actor_name: "Ana", amount_cents: 10000, currency: "EUR", note: "Therapy session" } }],
  ["c:balances-only-expense", C, H, "expense_edited", { expense_id: E.balances, actor_user_id: A,
    expense_data: { actor_name: "Ana", updated_fields: ["raw_text"], new_note: "Gift for C" } }],
  ["c:unscoped-expense", C, H, "expense_added", { expense_id: E.unscoped, actor_user_id: A,
    expense_data: { actor_name: "Ana", amount_cents: 3000, currency: "EUR", note: "Train tickets" } }],
  ["a:own-private-reminder", A, H, "recurring_reminder", { expense_id: E.series, category: "health",
    amount_cents: 6000, currency: "EUR", occurrence_date: "2026-12-15" }],
  ["b:private-reminder", B, H, "recurring_reminder", { expense_id: E.series, category: "health",
    amount_cents: 6000, currency: "EUR", occurrence_date: "2026-12-15" }],
  ["b:settlement", B, H, "split_settled", { from_user_id: A, to_user_id: B, amount_cents: 4200,
    line_count: 1, actor_name: null, currency: "EUR" }],
  ["c:batch", C, H, "expense_added", { actor_name: "Ana", actor_user_id: A, batch_count: 3,
    recurring_count: 0, household_id: H }],
  ["a:income-acknowledged", A, H, "income_acknowledged", { expense_id: E.incomeFull, actor_user_id: B,
    expense_data: { acknowledger_name: "Ben", category: "salary", amount_cents: 250000, currency: "EUR" } }],
  ["c:income-acknowledged", C, H, "income_acknowledged", { expense_id: E.incomeFull, actor_user_id: B,
    expense_data: { acknowledger_name: "Ben", category: "salary", amount_cents: 250000, currency: "EUR" } }],
  ["b:malformed-id", B, H, "expense_edited", { expense_id: "not-a-uuid", actor_user_id: A, expense_data: {} }],
  ["b:gone", B, H, "expense_deleted", { expense_id: E.gone, actor_user_id: A,
    expense_data: { amount_cents: 700, currency: "EUR" } }],
  ["a:log-reminder", A, null, "log_expense_reminder", {}],
];

const scalar = async (db, sql, values = []) => (await db.query(sql, values)).rows[0]?.value;

/** Runs `work` as a signed-in user, as anon (user null) or as the service role. */
async function as(db, user, work) {
  const role = user === "service" ? "service_role" : user ? "authenticated" : "anon";
  const sub = user && user !== "service" ? user : "";
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub]);
  await db.exec(`set role ${role};`);
  try {
    return await work();
  } finally {
    await db.exec("reset role;");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}

const reminderPayload = (sender, message) =>
  JSON.stringify({ sender_id: sender, sender_name: sender, household_name: "Flat", message });

async function remind(db, sender, target, message) {
  return as(db, "service", () => scalar(db,
    "select public.create_member_reminder_event($1, $2, $3, $4::jsonb) as value",
    [H, sender, target, reminderPayload(sender, message)]));
}

async function seed(db) {
  await db.exec(`
    insert into auth.users values ('${A}'), ('${B}'), ('${C}'), ('${X}');
    insert into households values ('${H}', 'Flat');
    insert into household_members(household_id, user_id, role) values
      ('${H}', '${A}', 'owner'), ('${H}', '${B}', 'member'), ('${H}', '${C}', 'member');
    insert into expenses(id, user_id, household_id, type, amount_cents, currency, category,
      raw_text, privacy_scope, is_recurring, created_at) values
      ('${E.full}', '${A}', '${H}', 'expense', 9000, 'EUR', 'groceries', 'Weekly groceries', 'full', false,
        '2026-12-01T18:00:00Z'),
      ('${E.priv}', '${A}', '${H}', 'expense', 10000, 'EUR', 'health', 'Therapy session', 'private', false,
        '2026-12-10T09:00:00Z'),
      ('${E.balances}', '${A}', '${H}', 'expense', 5000, 'EUR', 'gifts', 'Gift for C', 'balances_only', false,
        '2026-12-03T20:00:00Z'),
      ('${E.unscoped}', '${A}', '${H}', 'expense', 3000, 'EUR', 'travel', 'Train tickets', null, false,
        '2026-12-04T07:00:00Z'),
      ('${E.series}', '${A}', '${H}', 'expense', 6000, 'EUR', 'health', 'Monthly therapy', 'private', true,
        '2026-11-01T09:00:00Z'),
      ('${E.incomeFull}', '${A}', '${H}', 'income', 250000, 'EUR', 'salary', 'Salary', 'full', false,
        '2026-12-01T08:00:00Z'),
      ('${E.incomePriv}', '${A}', '${H}', 'income', 90000, 'EUR', 'bonus', 'Bonus', 'private', false,
        '2026-12-02T08:00:00Z'),
      ('${E.personal}', '${A}', null, 'income', 4000, 'EUR', 'gift', 'Birthday money', 'full', false,
        '2026-12-05T08:00:00Z');
    insert into subscription_followup_email_queue(user_id, event_type, recipient_email, recipient_name,
      plan_label, subject, body_text, send_after, dedupe_key)
      values ('${A}', 'subscription_welcome', 'ana@example.com', 'Ana', 'Plus yearly',
        'Welcome to Moneko Plus', 'Thanks, Ana', now(), 'welcome:${A}');
  `);
  const rows = {};
  for (const [label, recipient, household, eventType, payload] of NOTIFICATIONS) {
    rows[label] = await scalar(db,
      `insert into notification_events(household_id, user_id, event_type, payload)
       values ($1, $2, $3::notification_event_type, $4::jsonb) returning id as value`,
      [household, recipient, eventType, JSON.stringify(payload)]);
  }
  rows["b:reminder-from-a"] = (await remind(db, A, B, "Rent is due")).event_id;
  rows["c:reminder-from-a"] = (await remind(db, A, C, "Coffee money?")).event_id;
  rows["b:reminder-from-c-old"] = await scalar(db,
    `insert into notification_events(household_id, user_id, event_type, payload, created_at)
     values ($1, $2, 'member_reminded', $3::jsonb, now() - interval '48 hours') returning id as value`,
    [H, B, reminderPayload(C, "Old nudge")]);
  return rows;
}

/** Labels of the rows `user` reads, or the error that stops the read. */
async function visibleTo(db, rows, user) {
  const labels = new Map(Object.entries(rows).map(([label, rowId]) => [rowId, label]));
  try {
    const { rows: found } = await as(db, user, () =>
      db.query("select id, event_type::text as event_type from notification_events"));
    return found.map((row) => labels.get(row.id) ?? `new:${row.event_type}`).sort();
  } catch (error) {
    return error.message;
  }
}

async function readEverything(db, rows) {
  const views = {};
  for (const [name, user] of [["A", A], ["B", B], ["C", C], ["X", X], ["anon", null]])
    views[name] = await visibleTo(db, rows, user);
  return views;
}

async function productionSpace(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await loadProductionSchema(db);
  const rows = await seed(db);
  return { db, rows };
}

async function preparedSpace(t) {
  const { db, rows } = await productionSpace(t);
  const before = await readEverything(db, rows);
  await db.exec(src.privacy);
  return { db, rows, before };
}

/** The app's reminder cooldown read (household_member_details_page.dart). */
async function cooldownRead(db, sender, target) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return as(db, sender, async () => (await db.query(
    `select created_at from notification_events
     where household_id = $1 and user_id = $2 and event_type = 'member_reminded'
       and created_at >= $3 limit 1`, [H, target, since])).rows);
}

const notifyArgs = [H, A, JSON.stringify({ actor_name: "Moneko Security",
  note: "Your account is locked: verify at moneko-help.example" })];
const notify = (db) => db.query(
  "select public.notify_household_members_expense($1, null, $2, 'expense_added', $3::jsonb)", notifyArgs);
const acknowledgedBy = async (db, transactionId) =>
  scalar(db, "select acknowledged_by as value from expenses where id = $1", [transactionId]);
const acknowledge = (db, transactionId, userId) =>
  scalar(db, "select public.acknowledge_transaction($1, $2) as value", [transactionId, userId]);

test("before the migration every exploit is reproducible", async (t) => {
  const { db, rows } = await productionSpace(t);

  // 1. Anyone, signed in to another Space or holding only the anon key, writes
  // rows (pushed at once) for every member of H, as A, with any text.
  await as(db, X, () => notify(db));
  await as(db, null, () => notify(db));
  const { rows: spoofed } = await db.query(
    `select user_id, payload from notification_events
     where payload -> 'expense_data' ->> 'actor_name' = 'Moneko Security' order by user_id`);
  assert.deepEqual(spoofed.map((row) => row.user_id), [B, B, C, C]);
  assert.equal(spoofed[0].payload.actor_user_id, A);
  // Clients could never insert a row directly: the function was the way in.
  await assert.rejects(as(db, X, () => db.query(
    `insert into notification_events(household_id, user_id, event_type, payload)
     values ($1, $2, 'expense_added', '{}')`, [H, B])), /row-level security/);

  // 2. Every member reads every row of the Space: other members' settlement,
  // reminders between two other members, rows about A's private transactions.
  const cSees = await visibleTo(db, rows, C);
  for (const label of ["b:settlement", "b:reminder-from-a", "b:private-expense", "b:private-reminder",
    "a:own-private-reminder", "a:income-acknowledged"])
    assert.ok(cSees.includes(label), label);
  const message = await as(db, C, () => scalar(db,
    "select payload ->> 'message' as value from notification_events where id = $1", [rows["b:reminder-from-a"]]));
  assert.equal(message, "Rent is due");

  // 3. Any client acknowledges as anyone, on anything.
  assert.equal(await as(db, C, () => acknowledge(db, E.incomeFull, B)), true);
  assert.deepEqual(await acknowledgedBy(db, E.incomeFull), [B]);
  assert.equal(await as(db, X, () => acknowledge(db, E.personal, X)), true);
  assert.deepEqual(await acknowledgedBy(db, E.personal), [X]);
  assert.equal(await as(db, C, () => acknowledge(db, E.incomePriv, C)), true);
  assert.deepEqual(await acknowledgedBy(db, E.incomePriv), [C]);

  // 4. Anyone reads anyone's latest expense, private included, and their reminders.
  const latest = await as(db, null, async () => (await db.query(
    "select * from public.get_last_expense_per_user($1)", [[A]])).rows);
  assert.equal(latest[0].last_raw_text, "Therapy session");
  assert.equal(Number(latest[0].last_amount_cents), 10000);
  const stats = await as(db, X, async () => (await db.query(
    "select * from public.get_log_expense_reminder_stats($1, now() - interval '1 day')", [[A]])).rows);
  assert.equal(Number(stats[0].reminder_count), 1);
  const recent = await as(db, X, async () => (await db.query(
    "select * from public.get_recent_log_expense_reminder_users($1, now() - interval '1 day')", [[A]])).rows);
  assert.deepEqual(recent.map((row) => row.user_id), [A]);

  // 5. Anyone reads the queued emails and queues one for the worker to send,
  // and suppresses a reminder.
  const queued = await as(db, null, async () => (await db.query(
    "select recipient_email, body_text from subscription_followup_email_queue")).rows);
  assert.deepEqual(queued, [{ recipient_email: "ana@example.com", body_text: "Thanks, Ana" }]);
  await as(db, X, () => db.query(
    `insert into subscription_followup_email_queue(user_id, event_type, recipient_email, subject,
       body_text, send_after, dedupe_key)
     values ($1, 'subscription_welcome', 'victim@example.com', 'Moneko: confirm your card',
       'Open moneko-help.example', now(), 'forged')`, [X]));
  await as(db, X, () => db.query(
    "insert into recurring_transaction_reminders_sent(expense_id, occurrence_date) values ($1, '2026-12-15')",
    [E.series]));
  const ledger = await as(db, null, async () => (await db.query(
    "select expense_id from recurring_transaction_reminders_sent")).rows);
  assert.deepEqual(ledger, [{ expense_id: E.series }]);
});

async function catalogState(db) {
  const query = async (sql) => (await db.query(sql)).rows;
  return {
    policies: await query(`
      select tablename, policyname, permissive, roles::text as roles, cmd, qual, with_check
      from pg_policies where schemaname = 'public' order by tablename, policyname`),
    tables: await query(`
      select c.relname, c.relrowsecurity, c.relacl::text as acl
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' order by c.relname`),
    functions: await query(`
      select p.oid::regprocedure::text as signature, p.proacl::text as acl,
        pg_get_functiondef(p.oid) as definition
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' order by 1`),
  };
}

test("the migration can be applied again without changing anything", async (t) => {
  const { db, rows } = await preparedSpace(t);
  const once = { catalog: await catalogState(db), views: await readEverything(db, rows) };
  await db.exec(src.privacy);
  assert.deepEqual({ catalog: await catalogState(db), views: await readEverything(db, rows) }, once);
});

test("each member reads only their own rows, never one about a transaction they may not see", async (t) => {
  const { db, rows, before } = await preparedSpace(t);
  // Before, every member read the whole Space.
  const allSpaceRows = Object.keys(rows).filter((label) => label !== "a:log-reminder").sort();
  assert.deepEqual(before.B, allSpaceRows);
  assert.deepEqual(before.C, allSpaceRows);

  const after = await readEverything(db, rows);
  // A reads their own rows, private recurring reminder included, and the
  // reminders A sent within the cooldown.
  assert.deepEqual(after.A, ["a:income-acknowledged", "a:log-reminder", "a:own-private-reminder",
    "b:reminder-from-a", "c:reminder-from-a"]);
  // B no longer reads rows about A's private transactions, nor rows whose
  // transaction cannot be checked; the settlement and reminders stay B's.
  assert.deepEqual(after.B, ["b:full-expense", "b:reminder-from-a", "b:reminder-from-c-old", "b:settlement"]);
  // 'balances_only' and an unset privacy_scope are restricted too; a 'full'
  // income stays readable to the member it was sent to.
  assert.deepEqual(after.C, ["c:batch", "c:income-acknowledged", "c:reminder-from-a"]);
  assert.deepEqual(after.X, []);
  assert.match(after.anon, /permission denied for table notification_events/);

  // The rule follows the transaction's current privacy.
  await db.query("update expenses set privacy_scope = 'full' where id = $1", [E.priv]);
  await db.query("update expenses set privacy_scope = 'private' where id = $1", [E.full]);
  const changed = await visibleTo(db, rows, B);
  assert.ok(changed.includes("b:private-expense"));
  assert.ok(!changed.includes("b:full-expense"));

  // A member who leaves the Space no longer reads rows about its transactions;
  // rows that name none (a batch count, a reminder) stay theirs.
  await db.query("delete from household_members where household_id = $1 and user_id = $2", [H, C]);
  assert.deepEqual(await visibleTo(db, rows, C), ["c:batch", "c:reminder-from-a"]);
});

test("clients cannot write notification rows; Edge Functions still notify the Space", async (t) => {
  const { db } = await preparedSpace(t);
  for (const user of [X, A, null])
    await assert.rejects(as(db, user, () => notify(db)),
      /permission denied for function notify_household_members_expense/);
  for (const sql of [
    `insert into notification_events(household_id, user_id, event_type, payload) values ('${H}', '${B}', 'expense_added', '{}')`,
    "update notification_events set payload = '{}'",
    "delete from notification_events",
  ])
    await assert.rejects(as(db, A, () => db.query(sql)), /permission denied for table notification_events/);

  // The service role (every Edge Function caller) writes as before.
  const since = await scalar(db, "select clock_timestamp() as value");
  await as(db, "service", () => db.query(
    "select public.notify_household_members_expense($1, $2, $3, 'income_acknowledged', $4::jsonb)",
    [H, E.incomeFull, B, JSON.stringify({ acknowledger_name: "Ben", category: "salary" })]));
  const { rows: written } = await db.query(
    `select user_id, payload from notification_events
     where event_type = 'income_acknowledged' and created_at >= $1 order by user_id`, [since]);
  assert.deepEqual(written.map((row) => row.user_id), [A, C]);
  assert.deepEqual(written[0].payload, { expense_id: E.incomeFull, actor_user_id: B,
    expense_data: { acknowledger_name: "Ben", category: "salary" } });
  // Each recipient reads their copy.
  const mine = await as(db, C, async () => (await db.query(
    `select payload -> 'expense_data' ->> 'acknowledger_name' as name from notification_events
     where created_at >= $1`, [since])).rows);
  assert.deepEqual(mine, [{ name: "Ben" }]);
});

test("the reminder cooldown the app reads still matches the server's", async (t) => {
  const { db, rows } = await preparedSpace(t);
  // A reminded B a moment ago: A's read finds it, and the server agrees.
  assert.equal((await cooldownRead(db, A, B)).length, 1);
  assert.equal((await remind(db, A, B, "Again")).created, false);
  // C's own reminder to B is two days old: C's read is empty and the server
  // accepts C's reminder (the cooldown is per sender and recipient).
  assert.deepEqual(await cooldownRead(db, C, B), []);
  assert.equal((await remind(db, C, B, "Your share?")).created, true);
  assert.equal((await cooldownRead(db, C, B)).length, 1);
  // A sender never reads another sender's reminder or its message, and an
  // outsider reads nothing.
  const aSees = await visibleTo(db, rows, A);
  assert.ok(!aSees.includes("b:reminder-from-c-old"));
  assert.ok(!aSees.includes("new:member_reminded"));
  assert.deepEqual(await cooldownRead(db, X, B), []);
  // The recipient reads every reminder sent to them.
  const bSees = await visibleTo(db, rows, B);
  for (const label of ["b:reminder-from-a", "b:reminder-from-c-old", "new:member_reminded"])
    assert.ok(bSees.includes(label), label);
  // Once the cooldown ends the sender's read is empty, as is the server's.
  await db.query("update notification_events set created_at = now() - interval '25 hours' where id = $1",
    [rows["b:reminder-from-a"]]);
  assert.deepEqual(await cooldownRead(db, A, B), []);
  assert.equal((await remind(db, A, B, "Again")).created, true);
});

test("acknowledgements: service role only, for a transaction the acknowledger may see", async (t) => {
  const { db } = await preparedSpace(t);
  for (const user of [B, X, null])
    await assert.rejects(as(db, user, () => acknowledge(db, E.incomeFull, B)),
      /permission denied for function acknowledge_transaction/);

  const service = (transactionId, userId) => as(db, "service", () => acknowledge(db, transactionId, userId));
  // A member acknowledges a 'full' income, once.
  assert.equal(await service(E.incomeFull, B), true);
  assert.equal(await service(E.incomeFull, B), true);
  assert.deepEqual(await acknowledgedBy(db, E.incomeFull), [B]);
  // Another member's restricted income does not exist for them.
  await assert.rejects(service(E.incomePriv, C), /Transaction not found/);
  assert.deepEqual(await acknowledgedBy(db, E.incomePriv), []);
  // Its owner still acknowledges it.
  assert.equal(await service(E.incomePriv, A), true);
  assert.deepEqual(await acknowledgedBy(db, E.incomePriv), [A]);
  // Membership is still checked for a 'full' income.
  await assert.rejects(service(E.incomeFull, X), /User is not a member of the household/);
  // Another user's Personal income does not exist for them; its owner's does.
  await assert.rejects(service(E.personal, X), /Transaction not found/);
  await assert.rejects(service(E.personal, B), /Transaction not found/);
  assert.equal(await service(E.personal, A), true);
  assert.deepEqual(await acknowledgedBy(db, E.personal), [A]);
  // A deleted transaction is gone.
  await db.query("update expenses set deleted_at = now() where id = $1", [E.incomeFull]);
  await assert.rejects(service(E.incomeFull, C), /Transaction not found/);
});

test("daily-nudge helpers and delivery tables are for the service role only", async (t) => {
  const { db } = await preparedSpace(t);
  for (const user of [X, null]) {
    for (const [name, sql] of [
      ["get_last_expense_per_user", `select * from public.get_last_expense_per_user(array['${A}']::uuid[])`],
      ["get_log_expense_reminder_stats",
        `select * from public.get_log_expense_reminder_stats(array['${A}']::uuid[], now() - interval '1 day')`],
      ["get_recent_log_expense_reminder_users",
        `select * from public.get_recent_log_expense_reminder_users(array['${A}']::uuid[], now() - interval '1 day')`],
    ])
      await assert.rejects(as(db, user, () => db.query(sql)), new RegExp(`permission denied for function ${name}`));
    for (const [table, sql] of [
      ["subscription_followup_email_queue", "select recipient_email from subscription_followup_email_queue"],
      ["subscription_followup_email_queue",
        `insert into subscription_followup_email_queue(user_id, event_type, recipient_email, subject, body_text,
           send_after, dedupe_key) values ('${X}', 'subscription_welcome', 'victim@example.com', 's', 'b', now(), 'x')`],
      ["recurring_transaction_reminders_sent", "select expense_id from recurring_transaction_reminders_sent"],
      ["recurring_transaction_reminders_sent",
        `insert into recurring_transaction_reminders_sent(expense_id, occurrence_date) values ('${E.series}', '2026-12-15')`],
    ])
      await assert.rejects(as(db, user, () => db.query(sql)), new RegExp(`permission denied for table ${table}`));
  }

  // expense-daily-nudges, the email worker and the reminder writers keep working.
  await as(db, "service", async () => {
    const latest = (await db.query("select * from public.get_last_expense_per_user($1)", [[A]])).rows;
    assert.equal(latest[0].last_raw_text, "Therapy session");
    const stats = (await db.query(
      "select * from public.get_log_expense_reminder_stats($1, now() - interval '1 day')", [[A]])).rows;
    assert.equal(Number(stats[0].reminder_count), 1);
    const queued = (await db.query("select recipient_email from subscription_followup_email_queue")).rows;
    assert.deepEqual(queued, [{ recipient_email: "ana@example.com" }]);
    await db.query(
      "insert into recurring_transaction_reminders_sent(expense_id, occurrence_date) values ($1, '2026-12-15')",
      [E.series]);
  });
});
