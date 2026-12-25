import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, createUser, fullSchema, grantPlus } from "./full-schema-postgres.mjs";

// Release audit C-2: nothing in the database sends an old Supabase key. The
// three dashboard webhooks carried the old service key as plain text and the
// three jobs read it from the Vault. Each test builds the state a live
// database is in before the migration, applies it, and looks at what the
// database then sends.

const MIGRATION = "20261228220000_database_callers_use_new_keys.sql";
// Stands for the old key. Nothing here reads its shape, only that it is not a secret key of the new kind.
const OLD_KEY = "synthetic-old-service-key";
const SECRET_KEY = "sb_secret_synthetic";
const INTERNAL_KEY = "synthetic-internal-key";
const BASE = "https://project.example.test";

// What the Supabase platform's own webhook trigger does with its arguments.
const platformWebhook = `
  create schema if not exists supabase_functions;
  create function supabase_functions.http_request() returns trigger language plpgsql as $$
  begin
    perform net.http_post(tg_argv[0], jsonb_build_object('old_record', old, 'record', new, 'type', tg_op,
      'table', tg_table_name, 'schema', tg_table_schema), '{}'::jsonb, tg_argv[2]::jsonb, tg_argv[4]::integer);
    return new;
  end $$;`;
const webhook = (name, events, table, target) => `
  create trigger "${name}" after ${events} on public.${table} for each row
    execute function supabase_functions.http_request('${BASE}/functions/v1/${target}', 'POST',
      '{"Content-type":"application/json","Authorization":"Bearer ${OLD_KEY}"}', '{}', '5000');`;

const oldBearer = `'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key' limit 1)`;
const oldJobs = {
  "edge-error-digest": ["* * * * *", `select net.http_post(url := 'x/functions/v1/edge-error-digest',
    headers := jsonb_build_object('X-Moneko-Internal-Key', 'k', ${oldBearer}), body := '{}'::jsonb)`],
  "plaid-offboarding-cleanup": ["*/15 * * * *", `select net.http_post(url := 'x/functions/v1/plaid-user-offboarding-cleanup',
    headers := jsonb_build_object('X-Moneko-Internal-Key', 'k', ${oldBearer}), body := '{}'::jsonb)`],
  "process-invite-reminders": ["0 */6 * * *", `select net.http_post(url := 'x/functions/v1/households-process-invite-reminders',
    headers := jsonb_build_object(${oldBearer}), body := '{}'::jsonb)`],
};

// Production's bank job sends the internal key alone; Dev's adds the old Vault entry.
const internalHeaders = `'X-Moneko-Internal-Key', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1)`;
const bankJob = {
  production: ["*/2 * * * *", `select net.http_post(url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1)
    || '/functions/v1/bank-sync-processor', headers := jsonb_build_object(${internalHeaders}), body := '{}'::jsonb);`],
  dev: ["*/5 * * * *", `SELECT net.http_post(url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'supabase_url' LIMIT 1)
    || '/functions/v1/bank-sync-processor', headers := jsonb_build_object(${internalHeaders}) || jsonb_build_object(
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1),
      'apikey', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1)), body := '{}'::jsonb);`],
};

async function vault(db, secrets) {
  for (const [name, value] of Object.entries(secrets)) {
    await db.query("insert into vault.decrypted_secrets(name, decrypted_secret) values ($1, $2)", [name, value]);
  }
}

const fullVault = {
  supabase_url: BASE, internal_service_secret: INTERNAL_KEY, notification_internal_secret_key: SECRET_KEY,
  service_role_key: OLD_KEY,
};

/** The chain before the migration, with what Production has outside it. */
async function production(t, secrets = fullVault) {
  const db = await fullSchema(t, { until: MIGRATION });
  await db.exec(platformWebhook
    + webhook("user-welcome-email", "insert", "users", "send-email")
    + webhook("Subscription follow up", "insert or update", "subscriptions", "subscription-founder-followup")
    + webhook("early-access-trigger", "insert", "early_access_claims", "send-email"));
  for (const [name, [schedule, command]] of [...Object.entries(oldJobs), ["bank-sync-processor", bankJob.production]]) {
    await db.query("select cron.schedule($1, $2, $3)", [name, schedule, command]);
  }
  await vault(db, secrets);
  return db;
}

const requests = async (db) => (await db.query("select url, headers, body from net.requests order by id")).rows;
const clear = (db) => db.exec("delete from net.requests");
const triggerDefinitions = async (db) => (await db.query(`select pg_get_triggerdef(oid) as def from pg_trigger
  where not tgisinternal`)).rows.map(({ def }) => def);

test("after the migration no trigger carries a key or uses the dashboard webhook function", async (t) => {
  const db = await production(t);
  assert((await triggerDefinitions(db)).some((def) => def.includes(OLD_KEY)), "the state before has the key in plain text");
  await applyMigration(db, MIGRATION);
  for (const def of await triggerDefinitions(db)) {
    assert(!def.includes(OLD_KEY), def);
    assert(!def.includes("supabase_functions.http_request"), def);
  }
});

test("a new user still triggers the welcome email request, now with the secret key from the Vault as apikey", async (t) => {
  const db = await production(t);
  await applyMigration(db, MIGRATION);
  await clear(db);
  const id = await createUser(db, "new-user@example.test");

  const sent = (await requests(db)).filter(({ url }) => url.endsWith("/functions/v1/send-email"));
  assert.equal(sent.length, 1, "exactly one request, as the dashboard webhook made");
  const [{ url, headers, body }] = sent;
  assert.equal(url, `${BASE}/functions/v1/send-email`);
  assert.deepEqual(headers, { "Content-Type": "application/json", apikey: SECRET_KEY });
  // The body of a Supabase database webhook, which send-email reads.
  assert.deepEqual(Object.keys(body).sort(), ["old_record", "record", "schema", "table", "type"]);
  assert.deepEqual([body.type, body.table, body.schema, body.old_record], ["INSERT", "users", "public", null]);
  assert.equal(body.record.id, id);
  assert.equal(body.record.email, "new-user@example.test");
});

test("a new and a changed subscription each send one follow-up request with the old and the new row", async (t) => {
  const db = await production(t);
  await applyMigration(db, MIGRATION);
  const user = await createUser(db);
  await clear(db);

  await grantPlus(db, user);
  await db.query("update public.subscriptions set status = 'canceled' where user_id = $1", [user]);

  const sent = (await requests(db)).filter(({ url }) => url.endsWith("/functions/v1/subscription-founder-followup"));
  assert.deepEqual(sent.map(({ body }) => body.type), ["INSERT", "UPDATE"]);
  for (const { headers, body } of sent) {
    assert.deepEqual(headers, { "Content-Type": "application/json", apikey: SECRET_KEY });
    assert.deepEqual([body.table, body.schema, body.record.user_id], ["subscriptions", "public", user]);
  }
  assert.equal(sent[0].body.old_record, null);
  assert.deepEqual([sent[1].body.old_record.status, sent[1].body.record.status], ["active", "canceled"]);
});

test("an early-access claim no longer sends anything", async (t) => {
  const db = await production(t);
  await applyMigration(db, MIGRATION);
  await clear(db);
  await db.query("insert into public.early_access_claims(email) values ('claim@example.test')");
  assert.deepEqual(await requests(db), []);
});

for (const [missing, secrets] of [
  ["the secret key", { supabase_url: BASE }],
  ["the project address", { notification_internal_secret_key: SECRET_KEY }],
  ["a secret key of the new kind (an old key sits in its place)", { supabase_url: BASE, notification_internal_secret_key: OLD_KEY }],
]) {
  test(`without ${missing} in the Vault a sign-up and a subscription are saved and nothing is sent`, async (t) => {
    const db = await production(t, secrets);
    await applyMigration(db, MIGRATION);
    await clear(db);
    const user = await createUser(db);
    await grantPlus(db, user);
    assert.equal((await db.query("select count(*)::int as n from public.subscriptions where user_id = $1", [user])).rows[0].n, 1);
    assert.deepEqual(await requests(db), []);
  });
}

test("a failing request never stops the sign-up", async (t) => {
  const db = await production(t);
  await applyMigration(db, MIGRATION);
  // The request queue refuses everything, as it would with pg_net broken.
  await db.exec("alter table net.requests add constraint refuse_all check (false) not valid");
  const user = await createUser(db);
  assert.equal((await db.query("select count(*)::int as n from public.users where id = $1", [user])).rows[0].n, 1);
});

test("the three jobs stop reading the old key; two keep their schedule, invite reminders run every hour", async (t) => {
  const db = await production(t);
  // Also where somebody had switched it off.
  await db.exec("update cron.job set active = false where jobname = 'process-invite-reminders'");
  const commandsBefore = (await db.query("select jobname, schedule, active, command from cron.job order by jobname")).rows;
  await applyMigration(db, MIGRATION);

  const after = (await db.query("select jobname, schedule, active, command from cron.job order by jobname")).rows;
  // A reminder leaves only when it is between 8:00 and 22:00 for both sides: two far time zones may
  // share two hours a day, which a run every six hours would miss.
  assert.deepEqual(after.map(({ jobname, schedule }) => [jobname, schedule]), commandsBefore.map(({ jobname, schedule }) =>
    [jobname, jobname === "process-invite-reminders" ? "0 * * * *" : schedule]));
  for (const { jobname, command, active } of after) {
    if (!(jobname in oldJobs)) continue;
    assert(!command.includes("service_role_key"), `${jobname} still reads the old key`);
    assert(!command.includes("Authorization"), `${jobname} still sends a Bearer`);
    assert(command.includes("'internal_service_secret'"), `${jobname} sends the internal key`);
    assert(command.includes("X-Moneko-Internal-Key"), jobname);
    assert.equal(active, true, jobname);
  }
  // Every other job is untouched, also the bank job, which already sends the internal key alone.
  const others = async (list) => list.filter(({ jobname }) => !(jobname in oldJobs));
  assert.deepEqual(await others(after), await others(commandsBefore));
  assert.equal(after.find(({ jobname }) => jobname === "bank-sync-processor").command, bankJob.production[1]);
});

test("each job's new command runs and calls its function with the internal key only", async (t) => {
  const db = await production(t);
  await applyMigration(db, MIGRATION);
  for (const [jobname, target] of [
    ["edge-error-digest", "edge-error-digest"],
    ["plaid-offboarding-cleanup", "plaid-user-offboarding-cleanup"],
    ["process-invite-reminders", "households-process-invite-reminders"],
  ]) {
    await clear(db);
    const { rows: [{ command }] } = await db.query("select command from cron.job where jobname = $1", [jobname]);
    await db.exec(command);
    const sent = await requests(db);
    assert.equal(sent.length, 1, jobname);
    assert.equal(sent[0].url, `${BASE}/functions/v1/${target}`);
    assert.equal(sent[0].headers["X-Moneko-Internal-Key"], INTERNAL_KEY, jobname);
    assert.deepEqual(Object.keys(sent[0].headers).filter((name) => ["authorization", "apikey"].includes(name.toLowerCase())), [], jobname);
  }
});

test("a database like Dev's (one job, the old push webhook, no push function) gets the same result", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  // Dev never got the function that replaced its push webhook.
  await db.exec(`drop trigger notification_event_realtime_push on public.notification_events;
    drop function public.dispatch_notification_event_v1();`);
  await db.exec(platformWebhook
    + webhook("user-welcome-email", "insert", "users", "send-email")
    + webhook("Subscription follow up", "insert or update", "subscriptions", "subscription-founder-followup")
    + webhook("early-access-trigger", "insert", "early_access_claims", "send-email")
    + webhook("notification-events-push", "insert", "notification_events", "households-send-push-notification"));
  const [schedule, command] = oldJobs["plaid-offboarding-cleanup"];
  await db.query("select cron.schedule('plaid-offboarding-cleanup', $1, $2)", [schedule, command]);
  await db.query("select cron.schedule('bank-sync-processor', $1, $2)", bankJob.dev);
  const jobs = async () => (await db.query("select jobname from cron.job order by 1")).rows.map(({ jobname }) => jobname);
  const jobsBefore = await jobs();
  // Dev's Vault today.
  await vault(db, { supabase_url: BASE, service_role_key: SECRET_KEY });

  await applyMigration(db, MIGRATION);

  for (const def of await triggerDefinitions(db)) assert(!def.includes(OLD_KEY) && !def.includes("supabase_functions.http_request"), def);
  assert.deepEqual(await jobs(), [...jobsBefore, "process-invite-reminders"].sort(), "only the invite reminders are created");
  const { rows: [job] } = await db.query("select command, active from cron.job where jobname = 'plaid-offboarding-cleanup'");
  assert(!job.command.includes("service_role_key") && job.active);
  const { rows: [invites] } = await db.query("select schedule, command, active from cron.job where jobname = 'process-invite-reminders'");
  assert.deepEqual([invites.schedule, invites.active], ["0 * * * *", true]);
  // Longer than the usual 5 seconds: several reminders in one run take longer than that.
  assert.match(invites.command, /timeout_milliseconds := 30000/);
  // Dev's bank job keeps its schedule and sends what Production's sends.
  const { rows: [bank] } = await db.query("select schedule, command, active from cron.job where jobname = 'bank-sync-processor'");
  assert.deepEqual([bank.schedule, bank.active], [bankJob.dev[0], true]);
  assert(!/service_role_key|authorization|apikey/i.test(bank.command), bank.command);
  await db.exec(bank.command);
  await db.exec(invites.command);
  assert.deepEqual(await requests(db), [], "nothing is sent while Dev's Vault has no internal key");
  await vault(db, { internal_service_secret: INTERNAL_KEY });
  await db.exec(invites.command);
  const [reminders] = await requests(db);
  assert.equal(reminders.url, `${BASE}/functions/v1/households-process-invite-reminders`);
  assert.deepEqual(reminders.headers, { "Content-Type": "application/json", "X-Moneko-Internal-Key": INTERNAL_KEY });
  await clear(db);
  await db.exec(bank.command);
  const [call] = await requests(db);
  assert.equal(call.url, `${BASE}/functions/v1/bank-sync-processor`);
  assert.deepEqual(call.headers, { "Content-Type": "application/json", "X-Moneko-Internal-Key": INTERNAL_KEY, "X-Internal-Service-Secret": INTERNAL_KEY });
  await clear(db);
  await db.exec("delete from vault.decrypted_secrets where name = 'internal_service_secret'");

  // Until the owner adds the secret key to Dev's Vault nothing is sent.
  const { rows: [{ event }] } = await db.query("select (enum_range(null::public.notification_event_type))[1]::text as event");
  await db.query("insert into public.notification_events(event_type) values ($1::public.notification_event_type)", [event]);
  await createUser(db);
  assert.deepEqual(await requests(db), []);

  // With it, a notification event is pushed the way Production pushes it.
  await vault(db, { notification_internal_secret_key: SECRET_KEY });
  const { rows: [{ id }] } = await db.query(
    "insert into public.notification_events(event_type) values ($1::public.notification_event_type) returning id", [event]);
  const sent = (await requests(db)).filter(({ url }) => url.endsWith("/functions/v1/households-send-push-notification"));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].headers, { "Content-Type": "application/json", apikey: SECRET_KEY });
  assert.deepEqual(sent[0].body, { notification_event_id: id });
});

for (const [name, prepare] of [
  ["", () => {}],
  [", also where it created the invite reminders", (db) => db.exec("select cron.unschedule('process-invite-reminders')")],
]) {
  test(`applying the migration a second time changes nothing${name}`, async (t) => {
    const db = await production(t);
    await prepare(db);
    await applyMigration(db, MIGRATION);
    const snapshot = async () => ({
      triggers: (await triggerDefinitions(db)).sort(),
      jobs: (await db.query("select jobid, jobname, schedule, command, active from cron.job order by 1")).rows,
    });
    const first = await snapshot();
    assert.equal(first.jobs.filter(({ jobname }) => jobname === "process-invite-reminders").length, 1);
    await applyMigration(db, MIGRATION);
    assert.deepEqual(await snapshot(), first);
  });
}

for (const missing of ["cron", "vault"]) {
  test(`the migration passes in a database without ${missing}`, async (t) => {
    const db = await fullSchema(t, { until: MIGRATION });
    await db.exec(`drop schema ${missing} cascade`);
    await applyMigration(db, MIGRATION);
    assert.equal((await triggerDefinitions(db)).filter((def) => def.includes("send-email")).length, 1);
  });
}
