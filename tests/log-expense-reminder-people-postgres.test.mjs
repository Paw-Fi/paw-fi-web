// expense-daily-nudges asks one question per run (20261230030000): who can be
// due, and everything the rules need to know about them. The three questions it
// replaced still exist and must find the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hybridSupabase, runOnPostgres } from "./e2e-harness.mjs";
import { createUser, fullSchema } from "./full-schema-postgres.mjs";
import { numbers } from "./support/previous-definition.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const KEY = "test-server-key";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 21, 9, 40);
const iso = (time) => new Date(time).toISOString();
const QUIET_SINCE = iso(NOW - 7 * DAY);
const STATS_SINCE = iso(NOW - 30 * DAY);

const addExpense = (db, user, time, type = "expense", deletedAt = null) =>
  db.query(
    `insert into public.expenses(user_id, amount_cents, currency, category, date, created_at, type, source,
      raw_text, deleted_at)
    values ($1, 1200, 'EUR', 'groceries', $2::timestamptz::date, $2, $3, 'text', $4, $5)`,
    [user, iso(time), type, `entry of ${iso(time)}`, deletedAt],
  );
const addReminder = (db, user, time) =>
  db.query(
    `insert into public.notification_events(user_id, event_type, local_date, payload, created_at)
    values ($1, 'log_expense_reminder', $2::timestamptz::date, '{}', $2) on conflict do nothing`,
    [user, iso(time)],
  );

test("one question finds what the three questions found", async (t) => {
  const db = await fullSchema(t);
  const random = numbers(5);
  const anyTime = (days) => NOW - random((days * DAY) / 1000) * 1000;
  await db.exec("set session_replication_role = replica");
  const people = [];
  for (let index = 0; index < 120; index += 1) {
    const user = await createUser(db);
    people.push(user);
    await db.query(
      "insert into public.user_contacts(user_id, preferred_timezone, created_at) values ($1, $2, $3)",
      [user, index % 3 ? "Asia/Kolkata" : null, iso(NOW - (200 - index) * DAY)],
    );
    for (let left = random(5); left > 0; left -= 1)
      await addExpense(db, user, anyTime(60));
    if (!random(4)) await addExpense(db, user, anyTime(5), "income");
    if (!random(4))
      await addExpense(db, user, anyTime(20), "expense", iso(NOW));
    for (let left = random(7); left > 0; left -= 1)
      await addReminder(db, user, anyTime(45));
  }
  // Exactly at the limits.
  await addExpense(db, people[118], NOW - 7 * DAY);
  await addReminder(db, people[119], NOW - 7 * DAY);
  // A contact nobody signed up with yet.
  await db.query(
    "insert into public.user_contacts(phone_e164) values ('+15550001111')",
  );

  const rows = async (query, values) => (await db.query(query, values)).rows;
  // The 20 oldest accounts are not looked at.
  const newest = people.slice(20);
  const by = (list) => new Map(list.map((row) => [row.user_id, row]));
  const reminded = by(
    await rows(
      "select * from public.get_recent_log_expense_reminder_users($1, $2)",
      [`{${newest}}`, QUIET_SINCE],
    ),
  );
  const last = by(
    await rows("select * from public.get_last_expense_per_user($1)", [
      `{${newest}}`,
    ]),
  );
  const stats = by(
    await rows("select * from public.get_log_expense_reminder_stats($1, $2)", [
      `{${newest}}`,
      STATS_SINCE,
    ]),
  );
  const expected = newest
    .filter((user) => !reminded.has(user))
    .filter(
      (user) =>
        !(last.get(user)?.last_created_at.getTime() > Date.parse(QUIET_SINCE)),
    )
    .map((user) => ({
      user_id: user,
      preferred_timezone: people.indexOf(user) % 3 ? "Asia/Kolkata" : null,
      last_created_at: last.get(user)?.last_created_at ?? null,
      last_amount_cents: last.get(user)?.last_amount_cents ?? null,
      last_currency: last.get(user)?.last_currency ?? null,
      last_category: last.get(user)?.last_category ?? null,
      last_source: last.get(user)?.last_source ?? null,
      last_raw_text: last.get(user)?.last_raw_text ?? null,
      reminder_count: stats.get(user)?.reminder_count ?? 0,
      last_reminder_at: stats.get(user)?.last_at ?? null,
    }));
  const actual = await rows(
    "select * from public.get_log_expense_reminder_people_v1(100, $1, $2)",
    [QUIET_SINCE, STATS_SINCE],
  );
  const sorted = (list) =>
    list.toSorted((a, b) => (a.user_id < b.user_id ? -1 : 1));
  assert.deepEqual(sorted(actual), sorted(expected));
  assert.ok(actual.length > 15 && actual.length < 60, `${actual.length}`);
  assert.ok(actual.some((row) => row.last_created_at === null));
  assert.ok(actual.some((row) => Number(row.reminder_count) >= 4));

  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`);
    await assert.rejects(
      db.query(
        "select * from public.get_log_expense_reminder_people_v1(1, now(), now())",
      ),
      /permission denied for function get_log_expense_reminder_people_v1/,
    );
    await db.exec("reset role");
  }
});

test("a run asks once, and reminds nobody when the answer is missing", async (t) => {
  const db = await fullSchema(t);
  // 09:40 in UTC, last entry two weeks ago at the same time of day.
  const user = await createUser(db);
  await db.query(
    "insert into public.user_contacts(user_id, preferred_timezone) values ($1, 'UTC')",
    [user],
  );
  await addExpense(db, user, NOW - 14 * DAY);

  let fails = null;
  const asked = [];
  const reports = [];
  const loaded = await loadModule("expense-daily-nudges/index.ts", {
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      INTERNAL_SERVICE_SECRET: KEY,
    },
    stubs: {
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionError: async (report) => reports.push(report),
      },
      [SUPABASE_JS]: hybridSupabase(db, {
        sessions: {},
        script: (request) => {
          const name = request.name ?? request.table;
          asked.push(name);
          return fails && name === "get_log_expense_reminder_people_v1"
            ? { data: null, error: { message: fails } }
            : runOnPostgres(db, request);
        },
      }),
    },
  });
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const run = async () => {
    asked.length = 0;
    const response = await loaded.handler(
      new Request("https://example.invalid/expense-daily-nudges", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${KEY}`,
          apikey: KEY,
          "X-Moneko-Internal-Key": KEY,
          "X-Internal-Service-Secret": KEY,
        },
        body: "{}",
      }),
    );
    const { rows } = await db.query(
      "select user_id from public.notification_events where event_type = 'log_expense_reminder'",
    );
    return { status: response.status, reminded: rows.length };
  };

  fails = "canceling statement due to statement timeout";
  assert.deepEqual(await run(), { status: 500, reminded: 0 });
  assert.deepEqual(
    reports.map(({ code }) => code),
    ["NUDGE_PEOPLE_LOAD_FAILED"],
  );

  fails = null;
  assert.deepEqual(await run(), { status: 200, reminded: 1 });
  assert.deepEqual(asked, [
    "try_advisory_lock",
    "get_log_expense_reminder_people_v1",
    "notification_events",
    "advisory_unlock",
  ]);
  assert.equal(reports.length, 1);
});
