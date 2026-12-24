// Deleting an account queues the end of its Stripe subscription in the same
// transaction, so a card is never charged for an account that is gone (release
// audit H-1). The whole shipped schema runs in-process; only what the platform
// provides (Vault, pg_net, pg_cron) is simulated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228020000_account_deletion_cancels_stripe.sql";
const WORKER = "http://local/functions/v1/stripe-user-offboarding-cleanup";
const CLAIM = "public.claim_pending_stripe_offboarding_jobs";
const DISPATCH = "public.dispatch_stripe_offboarding_jobs_v1";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

async function world(t, options) {
  const db = await fullSchema(t, options);
  // As pg_net does, and with the headers, which decide who may call the worker.
  await db.exec(`
    alter table net.requests add column headers jsonb;
    create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
      headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
      language sql as $$ insert into net.requests(url, body, headers) values (url, body, headers) returning id $$;
    insert into vault.decrypted_secrets values
      ('supabase_url', 'http://local'), ('internal_service_secret', 'internal'), ('service_role_key', 'service-key');
  `);
  return db;
}

let serial = 0;
/** A user with a Stripe subscription, changed by `row`; without a subscriptions row when it is null. */
async function account(db, row = {}) {
  const user = await createUser(db);
  if (!row) return { user };
  serial += 1;
  const stripe = row.stripe === false ? {} : {
    stripe_subscription_id: `sub_${serial}${newId().slice(0, 8)}`,
    stripe_customer_id: `cus_${serial}${newId().slice(0, 8)}`,
  };
  const values = { user_id: user, provider: "stripe", plan: "plus", status: "active", ...stripe, ...row };
  delete values.stripe;
  const columns = Object.keys(values);
  await db.query(`insert into public.subscriptions (${columns.join(", ")})
    values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(values));
  return { user, ...values };
}

const deletion = async (db, user) => (await asUser(db, user, "select public.delete_user_account() reply"))[0].reply;
const deleteAccount = async (db, user) => {
  const reply = await deletion(db, user);
  assert.equal(reply.success, true, reply.message);
};
const jobs = (db, user) => rows(db, `select user_id, stripe_subscription_id, stripe_customer_id, provider, plan,
    subscription_status, reason, status, attempt_count, next_attempt_at, last_error
  from public.stripe_offboarding_jobs where user_id = $1`, [user]);
const exists = async (db, user) => ({
  account: (await rows(db, "select 1 from auth.users where id = $1", [user])).length === 1,
  subscription: (await rows(db, "select 1 from public.subscriptions where user_id = $1", [user])).length === 1,
});
const workerCalls = (db) => rows(db, "select url, body, headers from net.requests where url like '%stripe-user-offboarding-cleanup'");

test("a deleted account's Stripe subscription is queued, with everything needed to cancel it", async (t) => {
  const db = await world(t);
  // Every state in which Stripe can still charge, a paused trial included.
  for (const status of ["active", "trialing", "past_due", "paused", "unpaid", "incomplete"]) {
    const owner = await account(db, { status, plan: status === "unpaid" ? "free" : "plus" });
    await deleteAccount(db, owner.user);
    assert.deepEqual(await jobs(db, owner.user), [{
      user_id: owner.user,
      stripe_subscription_id: owner.stripe_subscription_id,
      stripe_customer_id: owner.stripe_customer_id,
      provider: "stripe",
      plan: owner.plan,
      subscription_status: status,
      reason: "account_deletion",
      status: "pending",
      attempt_count: 0,
      next_attempt_at: null,
      last_error: null,
    }], status);
    // The rows that named the subscription are gone: only the job knows it.
    assert.deepEqual(await exists(db, owner.user), { account: false, subscription: false }, status);
  }
});

test("nothing is queued for a store subscription, a free account or a Plus that is not paid through Stripe", async (t) => {
  const db = await world(t);
  const accounts = {
    "no subscription row": await account(db, null),
    "App Store": await account(db, { stripe: false, provider: "app_store", store_product_id: "io.moneko.plus.monthly",
      app_store_original_transaction_id: "2000000000000001" }),
    "Play Store": await account(db, { stripe: false, provider: "play_store", store_product_id: "plus_monthly",
      play_purchase_token: "token-1" }),
    "trial without a card": await account(db, { stripe: false, status: "trialing" }),
    "Lifetime": await account(db, { stripe: false, plan: "lifetime", lifetime_source: "stripe" }),
    "ended at Stripe": await account(db, { plan: "free", status: "canceled" }),
    "never paid at Stripe": await account(db, { plan: "free", status: "incomplete_expired" }),
  };
  for (const [name, { user }] of Object.entries(accounts)) {
    await deleteAccount(db, user);
    assert.deepEqual(await jobs(db, user), [], name);
  }
  assert.deepEqual(await workerCalls(db), [], "and the worker is not woken for them");
  assert.deepEqual(await rows(db, "select 1 from public.stripe_offboarding_jobs"), []);
});

test("a store purchase that replaced a Stripe subscription still ends the one the row names", async (t) => {
  const db = await world(t);
  // The store's status says nothing about Stripe (three such rows exist).
  const replaced = await account(db, { provider: "app_store", status: "canceled", store_product_id: "io.moneko.plus.monthly",
    app_store_original_transaction_id: "2000000000000002" });
  await deleteAccount(db, replaced.user);
  assert.deepEqual((await jobs(db, replaced.user)).map((job) => job.stripe_subscription_id), [replaced.stripe_subscription_id]);
});

test("the queue entry and the deletion happen together or not at all", async (t) => {
  const db = await world(t);
  const owner = await account(db, { status: "active" });

  // The deletion fails after the entry was written.
  await db.exec(`
    create function public.test_refuse_deletion() returns trigger language plpgsql as
      $$ begin raise exception 'refused for the test'; end $$;
    create trigger test_refuse_deletion before delete on auth.users
      for each row execute function public.test_refuse_deletion();
  `);
  assert.equal((await deletion(db, owner.user)).success, false);
  assert.deepEqual(await exists(db, owner.user), { account: true, subscription: true });
  assert.deepEqual(await jobs(db, owner.user), [], "no cancellation for an account that still exists");
  assert.deepEqual(await workerCalls(db), []);
  await db.exec("drop trigger test_refuse_deletion on auth.users");

  // The caller's transaction is rolled back after the deletion succeeded.
  await db.exec("begin");
  assert.equal((await deletion(db, owner.user)).success, true);
  assert.equal((await jobs(db, owner.user)).length, 1);
  await db.exec("rollback");
  assert.deepEqual(await exists(db, owner.user), { account: true, subscription: true });
  assert.deepEqual(await jobs(db, owner.user), []);
  assert.deepEqual(await workerCalls(db), []);

  // Tried again, it is queued once.
  await deleteAccount(db, owner.user);
  assert.equal((await jobs(db, owner.user)).length, 1);
});

test("the worker is asked at once with the internal secret only, and the deletion never depends on it", async (t) => {
  const db = await world(t);
  const first = await account(db, { status: "active" });
  await deleteAccount(db, first.user);
  assert.deepEqual(await workerCalls(db), [{
    url: WORKER,
    body: {},
    // No service key: the worker authenticates the internal secret itself.
    headers: { "Content-Type": "application/json", "X-Moneko-Internal-Key": "internal", "X-Internal-Service-Secret": "internal" },
  }]);

  // Vault is not set up (Dev, local): the entry waits for the schedule.
  await db.exec("delete from net.requests; delete from vault.decrypted_secrets");
  const second = await account(db, { status: "trialing" });
  await deleteAccount(db, second.user);
  assert.equal((await jobs(db, second.user)).length, 1);
  assert.deepEqual(await workerCalls(db), []);

  // The call itself cannot be made.
  await db.exec(`
    insert into vault.decrypted_secrets values ('supabase_url', 'http://local'), ('internal_service_secret', 'internal');
    create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
      headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
      language plpgsql as $$ begin raise exception 'pg_net is not available'; end $$;
  `);
  const third = await account(db, { status: "past_due" });
  await deleteAccount(db, third.user);
  assert.equal((await jobs(db, third.user)).length, 1, "the deletion succeeded and the entry is kept");
});

test("a job is handed to one worker at a time, retried when due, and never stays in processing", async (t) => {
  const db = await world(t);
  const claim = async (batch = 20) => (await rows(db, `select user_id, status, attempt_count from ${CLAIM}($1)`, [batch]))
    .map((job) => `${job.user_id}:${job.status}:${job.attempt_count}`).sort();
  const set = (user, changes) => db.query(`update public.stripe_offboarding_jobs set ${changes} where user_id = $1`, [user]);
  const state = async (user) => (await rows(db, `select status, attempt_count, last_error, processing_started_at is null as released,
    processed_at is not null as ended from public.stripe_offboarding_jobs where user_id = $1`, [user]))[0];
  const [a, b] = [await account(db), await account(db, { status: "paused" })];
  for (const { user } of [a, b]) await deleteAccount(db, user);

  assert.deepEqual(await claim(1), [`${a.user}:processing:1`], "the oldest first");
  assert.deepEqual(await claim(), [`${b.user}:processing:1`]);
  assert.deepEqual(await claim(), [], "a claimed job is not handed out again");

  // Stripe failed: the worker puts it back with a time to try again.
  await set(a.user, "status = 'pending', processing_started_at = null, next_attempt_at = now() + interval '5 minutes'");
  assert.deepEqual(await claim(), [], "not before it is due");
  await set(a.user, "next_attempt_at = now() - interval '1 second'");
  assert.deepEqual(await claim(), [`${a.user}:processing:2`]);

  // The worker was stopped before it could record a result.
  await set(b.user, "processing_started_at = now() - interval '14 minutes'");
  assert.deepEqual(await claim(), [], "it may still be working");
  await set(b.user, "processing_started_at = now() - interval '16 minutes'");
  assert.deepEqual(await claim(), [`${b.user}:processing:2`]);
  await set(b.user, "processing_started_at = null, updated_at = now() - interval '16 minutes'");
  assert.deepEqual(await claim(), [`${b.user}:processing:3`], "also without a start time");

  // Out of attempts: failed for good and visible, never handed out again.
  await set(a.user, "status = 'pending', attempt_count = max_attempts, next_attempt_at = now(), last_error = 'Stripe said no'");
  await set(b.user, "attempt_count = max_attempts, processing_started_at = now() - interval '16 minutes'");
  assert.deepEqual(await claim(), []);
  assert.deepEqual(await state(a.user), { status: "failed", attempt_count: 8, last_error: "Stripe said no", released: true, ended: true });
  assert.deepEqual(await state(b.user), {
    status: "failed", attempt_count: 8, last_error: "Stripe cancellation retry limit exhausted", released: true, ended: true,
  });
});

test("the schedule wakes the worker only when there is something to do", async (t) => {
  const db = await world(t);
  const dispatch = async () => {
    await db.exec("delete from net.requests");
    const [{ sent }] = await rows(db, `select ${DISPATCH}() sent`);
    assert.equal((await workerCalls(db)).length, sent);
    return sent;
  };
  const set = (changes) => db.exec(`update public.stripe_offboarding_jobs set ${changes}`);
  assert.equal(await dispatch(), 0, "no jobs");

  const { user } = await account(db);
  await deleteAccount(db, user);
  assert.equal(await dispatch(), 1, "a job that is due");
  await set("next_attempt_at = now() + interval '5 minutes'");
  assert.equal(await dispatch(), 0, "waiting for its next attempt");
  await set("status = 'processing', processing_started_at = now() - interval '1 minute'");
  assert.equal(await dispatch(), 0, "a worker has it");
  await set("processing_started_at = now() - interval '16 minutes'");
  assert.equal(await dispatch(), 1, "its worker was stopped");
  await set("status = 'failed', processing_started_at = null");
  assert.equal(await dispatch(), 1, "failed for good and not reported yet");
  await set("alerted_at = now()");
  assert.equal(await dispatch(), 0);
  await set("status = 'completed'");
  assert.equal(await dispatch(), 0);

  await set("status = 'pending', next_attempt_at = null");
  await db.exec("delete from vault.decrypted_secrets where name = 'internal_service_secret'");
  assert.equal(await dispatch(), 0, "without Vault it waits quietly");

  const [scheduled] = await rows(db, "select schedule, command from cron.job where jobname = 'stripe-offboarding-cleanup'");
  assert.deepEqual(scheduled, { schedule: "*/5 * * * *", command: `select ${DISPATCH}();` });
  await db.exec(scheduled.command);
});

test("only the server can read or change the queue", async (t) => {
  const db = await world(t);
  const { user } = await account(db);
  const may = async (role, check, ...args) =>
    (await rows(db, `select ${check}($1, ${args.map((_, index) => `$${index + 2}`).join(", ")}) may`, [role, ...args]))[0].may;
  for (const role of ["anon", "authenticated"]) {
    for (const privilege of ["select", "insert", "update", "delete"])
      assert.equal(await may(role, "has_table_privilege", "public.stripe_offboarding_jobs", privilege), false, `${role} ${privilege}`);
    for (const signature of [`${CLAIM}(integer)`, `${DISPATCH}()`])
      assert.equal(await may(role, "has_function_privilege", signature, "execute"), false, `${role} ${signature}`);
  }
  for (const signature of [`${CLAIM}(integer)`, `${DISPATCH}()`])
    assert.equal(await may("service_role", "has_function_privilege", signature, "execute"), true);
  assert.equal(await may("service_role", "has_table_privilege", "public.stripe_offboarding_jobs", "update"), true);
  assert.deepEqual(await rows(db, "select relrowsecurity from pg_class where oid = 'public.stripe_offboarding_jobs'::regclass"),
    [{ relrowsecurity: true }]);
  await assert.rejects(asUser(db, user, "select 1 from public.stripe_offboarding_jobs"), /permission denied/);
  await assert.rejects(asUser(db, user, `select ${DISPATCH}()`), /permission denied/);
});

test("a Space owner's deletion ends the members' shared Plus exactly as before, and queues only the owner's subscription", async (t) => {
  async function ownerLeaves(db) {
    const owner = await account(db, { status: "active", current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      billing_interval: "monthly", payment_interval: "monthly" });
    const member = await createUser(db);
    const space = await createSpace(db, owner.user, [member]);
    const [{ bound }] = await rows(db, "select public.bind_user_to_household_subscription($1, $2) bound", [member, space]);
    assert.equal(bound, true, "the member has Plus through the owner");
    await deleteAccount(db, owner.user);
    const shared = await rows(db, `select plan, status, provider, bound_to_user_id, bound_to_household_id, stripe_subscription_id
      from public.subscriptions where user_id = $1`, [member]);
    return { owner, member, shared };
  }
  const before = await ownerLeaves(await world(t, { until: MIGRATION }));
  const db = await world(t);
  const after = await ownerLeaves(db);
  assert.deepEqual(after.shared, before.shared);
  assert.deepEqual(after.shared.map((row) => row.bound_to_user_id), [null], "the member no longer has Plus through the owner");
  assert.deepEqual((await rows(db, "select user_id, stripe_subscription_id from public.stripe_offboarding_jobs")),
    [{ user_id: after.owner.user, stripe_subscription_id: after.owner.stripe_subscription_id }]);
});
