// 20261230020000 switched off the job that reminded people to review their
// Pockets for a new month: since Pockets continue by themselves there is nobody
// left to remind.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createUser, fullSchema } from "./full-schema-postgres.mjs";

const migration = await readFile(
  new URL(
    "../supabase/migrations/20261230020000_pocket_month_review_job_is_off.sql",
    import.meta.url,
  ),
  "utf8",
);

test("nobody is left to remind about Pockets", async (t) => {
  const db = await fullSchema(t);
  const row = async (query, values) => (await db.query(query, values)).rows[0];

  // Somebody whose month starts today, in a zone where it is morning, with
  // Pockets last month: the person the reminder was made for.
  const user = await createUser(db);
  const { zone, today } = await row(`
    select name as zone, timezone(name, now())::date::text as today
    from pg_timezone_names
    where name like 'Etc/GMT%' and timezone(name, now())::time between '09:05' and '11:55'
    limit 1`);
  await db.query(
    `insert into public.user_contacts(user_id, preferred_timezone, financial_month_start_day)
    values ($1, $2, extract(day from $3::date)::int)`,
    [user, zone, today],
  );
  const { id: budget } = await row(
    `insert into public.budgets(user_id, currency, period_month, total_budget_cents)
    values ($1, 'EUR', (date_trunc('month', $2::date) - interval '1 month')::date, 10000) returning id`,
    [user, today],
  );
  await db.query(
    `insert into public.budget_envelopes(budget_id, user_id, name, currency)
    values ($1, $2, 'Food', 'EUR')`,
    [budget, user],
  );
  const reminded = async () =>
    (
      await row(
        "select public.enqueue_pockets_month_review_notifications_v1() ->> 'created' as created",
      )
    ).created;

  // As on Production and Dev.
  await db.exec(
    "update public.pocket_system_rollout set persistent_from_month = '2026-12-01'",
  );
  assert.equal(await reminded(), "0");
  // Only a rollout that is still to come would leave somebody to remind.
  await db.exec(`update public.pocket_system_rollout
    set persistent_from_month = (date_trunc('month', now()) + interval '2 months')::date`);
  assert.equal(await reminded(), "1");
});

test("the job is switched off and keeps its command", async (t) => {
  const db = await fullSchema(t);
  await db.exec(migration); // without the job
  await db.exec(`select cron.schedule('pockets-month-review-notifications', '*/15 * * * *', 'select 1');
    select cron.schedule('process-notification-events', '*/5 * * * *', 'select 2')`);
  for (let run = 0; run < 2; run += 1) {
    await db.exec(migration);
    const { rows } = await db.query(
      "select jobname, command, active from cron.job where command in ('select 1', 'select 2') order by command",
    );
    assert.deepEqual(rows, [
      {
        jobname: "pockets-month-review-notifications",
        command: "select 1",
        active: false,
      },
      {
        jobname: "process-notification-events",
        command: "select 2",
        active: true,
      },
    ]);
  }
});
