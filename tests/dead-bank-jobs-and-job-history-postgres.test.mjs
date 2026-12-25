// Three scheduled jobs called an Edge Function that does not exist, rows that
// were to remove a bank at Plaid waited past their time limit, and the history
// of the scheduled jobs was never cleaned.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyMigration,
  createUser,
  fullSchema,
  newId,
} from "./full-schema-postgres.mjs";

const MIGRATION = "20261228131000_dead_bank_jobs_and_job_history.sql";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

/** A row that is to remove a bank at Plaid; `link` null: it names no bank link. */
async function removal(db, { link = {}, linkRow = true, job = {} } = {}) {
  const user = await createUser(db);
  const id = newId();
  const connection = link === null ? null : newId();
  if (connection && linkRow) {
    const removed = link.removed ?? true;
    await db.query(
      `insert into public.bank_connections(id, user_id, provider, plaid_item_id, provider_item_id,
         status, item_status, item_health_state, removed_at, access_token_encrypted)
       values ($1, $2, 'plaid', $3, $3, $4, $5, $6, $7, $8)`,
      [
        connection,
        user,
        `item-${id}`,
        removed ? "disabled" : "active",
        removed ? "removed" : "active",
        removed ? "removed" : "healthy",
        removed ? "2026-10-02T00:00:00Z" : null,
        removed ? null : "live-token",
      ],
    );
    if (link.account) {
      await db.query(
        `insert into public.bank_accounts(user_id, bank_connection_id, provider, plaid_account_id, provider_account_id, name, currency, status)
         values ($1, $2, 'plaid', $3, $3, 'Checking', 'EUR', 'active')`,
        [user, connection, `account-${id}`],
      );
    }
  }
  await db.query(
    `insert into public.plaid_offboarding_jobs(id, user_id, connection_id, provider_item_id, access_token_encrypted,
       reason, status, created_at, token_expires_at)
     values ($1, $2, $3, $4, 'token', $5, $6, $7, $8)`,
    [
      id,
      user,
      connection,
      connection ? null : `item-${id}`,
      job.reason ?? "user_disconnect",
      job.status ?? "pending",
      job.created_at ?? "2026-10-01T00:00:00Z",
      job.token_expires_at ?? "2026-10-31T00:00:00Z",
    ],
  );
  return id;
}

const notice = (db, id, received) =>
  db.query(
    `insert into public.bank_webhook_events(provider, event_type, event_code, provider_item_id, payload, received_at)
     values ('plaid', 'TRANSACTIONS', 'SYNC_UPDATES_AVAILABLE', $1, '{}', $2)`,
    [`item-${id}`, received],
  );

const job = async (db, id) =>
  (
    await rows(
      db,
      "select status, access_token_encrypted as token, last_error from public.plaid_offboarding_jobs where id = $1",
      [id],
    )
  )[0];

test("only the three jobs that call a function that does not exist are switched off", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const call = (name) =>
    `select net.http_post(url := 'https://example.test/functions/v1/${name}')`;
  for (const [name, command] of [
    ["plaid-lifecycle-enforcer", call("plaid-lifecycle-enforcer")],
    ["plaid-lifecycle-enforcer-month-end", call("plaid-lifecycle-enforcer")],
    ["trial-cost-guard", call("plaid-lifecycle-enforcer")],
    ["plaid-retention-cleaner", call("plaid-retention-cleaner")],
    ["bank-sync-processor", call("bank-sync-processor")],
  ]) {
    await db.query("select cron.schedule($1, '15 2 * * *', $2)", [
      name,
      command,
    ]);
  }
  const jobs = () =>
    rows(
      db,
      "select jobname, schedule, command from cron.job order by jobname",
    );
  const before = await jobs();
  await applyMigration(db, MIGRATION);
  const after = await jobs();
  assert.deepEqual(
    before
      .filter(({ jobname }) => !after.some((kept) => kept.jobname === jobname))
      .map(({ jobname }) => jobname),
    [
      "plaid-lifecycle-enforcer",
      "plaid-lifecycle-enforcer-month-end",
      "trial-cost-guard",
    ],
  );
  assert.deepEqual(
    after.filter(({ jobname }) => jobname !== "prune-job-history"),
    before.filter(
      ({ command }) => !command.includes("plaid-lifecycle-enforcer"),
    ),
  );
  // The clean-up whose rules would remove most live bank links stays unscheduled.
  assert.ok(
    !after.some(({ command }) => command.includes("plaid-maintenance")),
  );

  // Somebody gave one of the names a working command: a second run leaves it.
  await db.query(
    "select cron.schedule('trial-cost-guard', '15 2 * * *', 'select 1')",
  );
  await applyMigration(db, MIGRATION);
  assert.equal(
    (await jobs()).filter(({ jobname }) => jobname === "trial-cost-guard")
      .length,
    1,
  );
});

test("a row that waited past its limit is closed, unless its token still has something to do", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const closed = [
    await removal(db),
    await removal(db, { linkRow: false }),
    await removal(db, {
      link: null,
      job: { reason: "orphan_exchange_escrow" },
    }),
  ];
  // A notice that was on its way when the bank was removed proves nothing.
  await notice(db, closed[0], "2026-10-01T00:05:00Z");

  const connected = await removal(db, {
    job: { reason: "reset_financial_data" },
  });
  await notice(db, connected, "2026-12-24T09:00:00Z");
  const halfway = await removal(db, { link: { account: true } });
  const live = await removal(db, { link: { removed: false } });
  const later = new Date(Date.now() + 86_400_000).toISOString();
  const waiting = await removal(db, {
    job: { token_expires_at: later, created_at: new Date().toISOString() },
  });
  const done = await removal(db, { job: { status: "completed" } });

  await applyMigration(db, MIGRATION);
  for (const id of closed) {
    assert.deepEqual(await job(db, id), {
      status: "failed",
      token: null,
      last_error: "Plaid removal credential reached its retention limit.",
    });
  }
  for (const [id, status] of [
    [connected, "pending"],
    [halfway, "pending"],
    [live, "pending"],
    [waiting, "pending"],
    [done, "completed"],
  ]) {
    assert.deepEqual(await job(db, id), {
      status,
      token: "token",
      last_error: null,
    });
  }
  // Marking a row as failed also deletes the token of the bank link it names.
  assert.deepEqual(
    await rows(
      db,
      "select access_token_encrypted as token from public.bank_connections where removed_at is null",
    ),
    [{ token: "live-token" }],
  );

  const all = () =>
    rows(db, "select * from public.plaid_offboarding_jobs order by id");
  const first = await all();
  await applyMigration(db, MIGRATION);
  assert.deepEqual(await all(), first, "a second run changes nothing");

  // With a new limit the clean-up function finishes what was kept (release step).
  await db.exec(`update public.plaid_offboarding_jobs job
    set token_expires_at = now() + interval '2 days'
    from public.bank_connections connection
    where connection.id = job.connection_id and connection.removed_at is not null
      and job.status = 'pending' and job.token_expires_at <= now()`);
  assert.deepEqual(
    (
      await rows(
        db,
        "select id from public.claim_pending_plaid_offboarding_jobs(20)",
      )
    )
      .map(({ id }) => id)
      .sort(),
    [connected, halfway, waiting].sort(),
  );
});

test("the job history keeps seven days and is cleaned a few thousand rows at a time", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  // The stand-in has only the columns other tests need.
  await db.exec(
    "alter table cron.job_run_details add column start_time timestamptz",
  );
  await applyMigration(db, MIGRATION);
  const {
    rows: [scheduled],
  } = await db.query(
    "select schedule, command, active from cron.job where jobname = 'prune-job-history'",
  );
  assert.deepEqual(
    [scheduled.schedule, scheduled.active],
    ["*/10 * * * *", true],
  );

  await db.exec(`
    insert into cron.job_run_details(runid, jobid, start_time, end_time)
      select run, 1, now() - interval '30 days', now() - interval '30 days' from generate_series(1, 6990) run;
    -- A run the server lost has no times at all; one that never ended has no end.
    insert into cron.job_run_details(runid, jobid) values (6991, 1);
    insert into cron.job_run_details(runid, jobid, start_time) values (6992, 1, now() - interval '8 days');
    insert into cron.job_run_details(runid, jobid, start_time, end_time) values
      (6993, 1, now() - interval '8 days', now() - interval '6 days'),
      (6994, 1, now() - interval '8 days', now() - interval '8 days'),
      (6995, 1, now() - interval '6 days', now() - interval '6 days'),
      (6996, 1, now(), null);
    -- A run that starts right now.
    insert into cron.job_run_details(runid, jobid) values (6997, 1);`);
  const left = async () =>
    (
      await rows(
        db,
        "select runid::int as run from cron.job_run_details order by runid",
      )
    ).map(({ run }) => run);

  await db.exec(scheduled.command);
  const second = await left();
  assert.deepEqual(
    [second.length, second[0]],
    [1997, 5001],
    "one run removes 5,000 rows, the oldest first",
  );
  await db.exec(scheduled.command);
  assert.deepEqual(await left(), [6993, 6995, 6996, 6997]);
  await db.exec(scheduled.command);
  assert.deepEqual(
    await left(),
    [6993, 6995, 6996, 6997],
    "nothing younger than seven days goes",
  );
});

test("nobody but the database cleans the history, and a database without cron takes the migration", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  await db.exec("drop schema cron cascade");
  await applyMigration(db, MIGRATION);
  for (const role of ["anon", "authenticated", "service_role"]) {
    const [{ allowed }] = await rows(
      db,
      "select has_function_privilege($1, 'public.prune_job_history_v1(integer)', 'execute') as allowed",
      [role],
    );
    assert.equal(allowed, false, role);
  }
});
