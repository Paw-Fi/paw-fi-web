// 20261230080000: what takes back a reminder that was not sent yet finds it by
// index and does not read the reminders sent before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createUser, fullSchema } from "./full-schema-postgres.mjs";

const INDEX = "idx_notification_events_open_recurring_reminders";

test("reminders that wait are found without reading the ones that were sent", async (t) => {
  const db = await fullSchema(t);
  const user = await createUser(db);
  await db.query(
    `insert into public.notification_events(user_id, event_type, is_sent, sent_at, payload)
    select $1, 'recurring_reminder', true, now(),
      jsonb_build_object('expense_id', gen_random_uuid(), 'occurrence_date', '2026-12-01')
    from generate_series(1, 3000)`,
    [user],
  );
  await db.exec("analyze public.notification_events");

  // Every place that takes back waiting reminders, whatever else it asks for.
  const { rows } = await db.query(
    "select proname, prosrc from pg_proc where prosrc ~ 'notification_events' order by 1",
  );
  const places = rows.flatMap(({ proname, prosrc }) =>
    prosrc
      .split(";")
      .filter((statement) =>
        /delete from public\.notification_events\s+where event_type = 'recurring_reminder' and is_sent is false\s+and payload ->> 'expense_id' = /.test(
          statement,
        ),
      )
      .map(() => proname),
  );
  assert.ok(places.length >= 11, `found only ${places.join(", ")}`);

  for (const day of ["= '2026-12-01'", "> '2026-12-01'", "is not null"]) {
    const plan = await db.query(`explain (analyze, format json)
      delete from public.notification_events
      where event_type = 'recurring_reminder' and is_sent is false
        and payload ->> 'expense_id' = '${user}'
        and payload ->> 'occurrence_date' ${day}`);
    const text = JSON.stringify(plan.rows[0]);
    assert.ok(text.includes(INDEX), text);
    assert.ok(!text.includes('"Rows Removed by Filter":3000'), text);
  }
});
