// 20261230010000 made the two reminder jobs for recurring payments cheaper. The
// definitions before it run here on the same data at the same moments: the same
// people must get the same notifications in the same run.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSpace,
  createUser,
  fullSchema,
} from "./full-schema-postgres.mjs";
import { numbers, previousDefinition } from "./support/previous-definition.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ZONES = [
  "Europe/Berlin",
  "Europe/Dublin",
  "America/New_York",
  "America/St_Johns",
  "America/Los_Angeles",
  "Africa/Casablanca",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Australia/Lord_Howe",
  "Antarctica/Troll",
  "Pacific/Auckland",
  "Pacific/Kiritimati",
  "Pacific/Pago_Pago",
  "UTC+02:00",
  "UTC-03:30",
  "Mars/Olympus",
  null,
];

const JOBS = {
  nudges: {
    name: "public.enqueue_recurring_overdue_confirmation_nudges_v1",
    file: "20261226070000_recurring_every_15_days_is_daily.sql",
    signature: "public.enqueue_recurring_overdue_confirmation_nudges_v1(",
    ledger:
      "select expense_id, occurrence_date, recipient_user_id, stage from public.recurring_overdue_nudges_sent",
  },
  reminders: {
    name: "public.check_recurring_reminders",
    file: "20261226073000_recurring_reminders_at_nine.sql",
    signature: "public.check_recurring_reminders(p_now",
    ledger:
      "select expense_id, occurrence_date, recipient_user_id, reminded_at from public.recurring_transaction_reminders_sent",
  },
};

const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
const pick = (random, values) => values[random(values.length)];

/** Series of every kind whose dates lie around `around`. */
async function seed(db, random, around, count) {
  const people = [];
  for (const [index, zone] of ZONES.entries()) {
    const user = await createUser(db);
    people.push(user);
    await db.query(
      "insert into public.user_contacts(user_id, phone_e164, preferred_timezone, updated_at) values ($1, $2, $3, now())",
      [user, `+1555000${String(index).padStart(4, "0")}`, zone],
    );
  }
  const spaces = [
    await createSpace(db, people[0], [people[2], people[6], people[13]]),
    await createSpace(db, people[3], [people[10]]),
    await createSpace(db, people[4]),
  ];
  await db.query(
    "update public.households set is_portfolio = true where id = $1",
    [spaces[2]],
  );

  // Rules the apps never write are stored too, so the checks stay out.
  await db.exec("set session_replication_role = replica");
  for (let index = 0; index < count; index += 1) {
    // Four in five values are what the apps write, the fifth is not.
    const value = (usual, odd) => pick(random, random(5) ? usual : odd);
    const daily = random(4) === 0;
    const rule = {
      frequency: daily
        ? value(["daily"], ["Daily"])
        : value(
            ["weekly", "biweekly", "monthly", "yearly"],
            ["Monthly", "custom", "every 2 months", null, ""],
          ),
      interval: value([null, 1, 1, daily ? 15 : 2], ["3", "", "x"]),
      anchor_date: value(
        [0, 1, 2, 3, 4].map((back) => isoDay(around - back * DAY)),
        [isoDay(around + 3 * DAY), isoDay(around - 400 * DAY)],
      ),
      end_date: value(
        [null],
        ["", ...[-1, 0, 1].map((days) => isoDay(around + days * DAY))],
      ),
      due_time: value(
        [null, null, "07:45:00", "23:30:00", "01:30:00", "02:30:00"],
        ["", "25:00:00", "00:10:00"],
      ),
      reminder: value(
        [0, 1, 2, 3].map((lead) => ({
          enabled: random(4) !== 0,
          value: lead,
          unit: "days",
        })),
        [
          { enabled: true, value: random(30), unit: "hours" },
          { enabled: true, value: -1, unit: "days" },
          { enabled: true, value: "soon", unit: "days" },
          { enabled: true, value: 1, unit: "weeks" },
          null,
        ],
      ),
      ...(random(6) === 0 && { archived: true }),
      ...(random(6) === 0 && { disabled: true }),
      ...(random(6) === 0 && {
        excluded_dates: [0, 1, 2, 3].map((back) => isoDay(around - back * DAY)),
      }),
    };
    const household = random(3) ? null : pick(random, spaces);
    const { rows } = await db.query(
      `insert into public.expenses(user_id, household_id, privacy_scope, amount_cents, currency, date, type,
        category, is_recurring, recurrence_rule, deleted_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
      [
        pick(random, household ? people.slice(0, 5) : people),
        household,
        pick(random, ["full", "full", "private", "balances_only"]),
        100 * (1 + random(500)),
        pick(random, ["EUR", "USD", "JPY"]),
        rule.anchor_date,
        pick(random, ["expense", "income"]),
        pick(random, ["rent", "salary", null]),
        random(15) !== 0,
        random(20) ? JSON.stringify(rule) : null,
        random(6) ? null : new Date(around - DAY).toISOString(),
      ],
    );
    // Some dates were confirmed, skipped or reminded about before.
    for (const back of [0, 1, 3].filter(() => random(6) === 0)) {
      await db.query(
        `insert into public.recurring_occurrences(recurring_id, scheduled_occurrence_date, status, actual_transaction_id,
          paid_date, amount_cents, currency, confirmation_source, confirmed_at)
        select $1, $2::date, status, case when status = 'confirmed' then gen_random_uuid() end, $2::date, 100, 'EUR',
          'user', now()
        from (values ($3)) given(status)`,
        [
          rows[0].id,
          isoDay(around - back * DAY),
          pick(random, ["confirmed", "skipped", "pending"]),
        ],
      );
    }
    if (random(10) === 0) {
      await db.query(
        "insert into public.recurring_transaction_reminders_sent(expense_id, occurrence_date) values ($1, $2)",
        [rows[0].id, isoDay(around + random(3) * DAY)],
      );
    }
  }
  // A nudge nobody received in time, and one that still can be delivered.
  for (const hours of [-1, 5]) {
    await db.query(
      `insert into public.notification_events(user_id, event_type, payload, created_at)
      values ($1, 'recurring_reminder', $2, $3)`,
      [
        people[0],
        JSON.stringify({
          phase: "overdue",
          expires_at: new Date(around + hours * HOUR).toISOString(),
        }),
        new Date(around - DAY).toISOString(),
      ],
    );
  }
  await db.exec("set session_replication_role = default");
}

/** What a job left behind: its answer, its ledger and every notification. */
async function run(db, call, ledger, now) {
  const lines = async (query) =>
    (
      await db.query(
        `select line::text from (${query}) line order by line::text`,
      )
    ).rows.map(({ line }) => line);
  const { rows } = await db.query(`select ${call}($1::timestamptz) as sent`, [
    now,
  ]);
  return {
    sent: rows[0].sent,
    ledger: await lines(ledger),
    events: await lines(
      `select household_id, user_id, event_type, payload, is_sent, sent_at, delivery_error, created_at
      from public.notification_events`,
    ),
  };
}

for (const [title, around, zones] of [
  ["clocks go back in Europe", Date.UTC(2026, 9, 25), 1],
  ["clocks go forward in America", Date.UTC(2027, 2, 14, 6), 2],
  ["clocks go forward in Europe", Date.UTC(2027, 2, 28), 3],
]) {
  test(`the same people are reminded in the same run: ${title}`, async (t) => {
    const db = await fullSchema(t);
    for (const [job, { file, signature }] of Object.entries(JOBS)) {
      await db.exec(
        previousDefinition(file, signature).replace(
          signature,
          signature.replace(/public\.\w+/, `public.previous_${job}`),
        ),
      );
    }
    const random = numbers(zones);
    await seed(db, random, around, 300);
    const total = { nudges: 0, reminders: 0 };
    // A day of runs. Some come late: a nudge that is due waits 30 minutes for
    // the next one.
    for (
      let time = around - 11 * HOUR;
      time < around + 13 * HOUR;
      time += (1 + random(32)) * MINUTE
    ) {
      const now = new Date(time).toISOString();
      for (const [job, { name, ledger }] of Object.entries(JOBS)) {
        await db.exec("begin");
        const expected = await run(db, `public.previous_${job}`, ledger, now);
        await db.exec("rollback");
        const actual = await run(db, name, ledger, now);
        assert.deepEqual(actual, expected, `${job} at ${now}`);
        total[job] += actual.sent;
      }
    }
    assert.ok(total.nudges > 10, `${total.nudges} nudges`);
    assert.ok(total.reminders > 10, `${total.reminders} reminders`);
  });
}

test("a payment that belongs to no account stops nobody else's reminder", async (t) => {
  const db = await fullSchema(t);
  const { file, signature, ledger } = JOBS.reminders;
  await db.exec(
    previousDefinition(file, signature).replace(
      signature,
      "public.previous_reminders(p_now",
    ),
  );
  const user = await createUser(db);
  const { rows: contact } = await db.query(
    "insert into public.user_contacts(phone_e164) values ('+15559990000') returning id",
  );
  const rule = {
    frequency: "monthly",
    anchor_date: "2026-11-10",
    reminder: { enabled: true, value: 0, unit: "days" },
  };
  await db.exec("set session_replication_role = replica");
  for (const [owner, through] of [
    [null, contact[0].id],
    [user, null],
  ]) {
    await db.query(
      `insert into public.expenses(user_id, contact_id, amount_cents, currency, date, type, is_recurring, recurrence_rule)
      values ($1, $2, 900, 'EUR', '2026-11-10', 'expense', true, $3)`,
      [owner, through, rule],
    );
  }
  await db.exec("set session_replication_role = default");

  const due = "2026-11-10T09:05:00Z";
  await db.exec("begin");
  const expected = await run(db, "public.previous_reminders", ledger, due);
  await db.exec("rollback");
  assert.equal(expected.sent, 2);
  assert.deepEqual(await run(db, JOBS.reminders.name, ledger, due), expected);

  // The nudge a day later: the version before failed here, for everybody.
  const nudges = await run(
    db,
    JOBS.nudges.name,
    JOBS.nudges.ledger,
    "2026-11-11T09:05:00Z",
  );
  assert.equal(nudges.sent, 1);
});
