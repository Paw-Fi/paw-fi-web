// The worker that cancels the Stripe subscription of a deleted account (release
// audit H-1). The real function runs against the whole shipped schema
// in-process: it claims the jobs the deletion queued through the real database
// functions. Only Stripe and the error reporter are stand-ins.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { asUser, createUser, fullSchema } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const STRIPE_JS = "https://esm.sh/stripe@13.10.0";
const INTERNAL = { "X-Moneko-Internal-Key": "internal" };
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const stripeError = (message, fields) => Object.assign(new Error(message), fields);
const gone = (id) => stripeError(`No such subscription: '${id}'`,
  { type: "StripeInvalidRequestError", code: "resource_missing", statusCode: 404 });
const unreachable = () => stripeError("An error occurred with our connection to Stripe.", { type: "StripeConnectionError" });

/** A Supabase client that runs the function's queries on the test database, as PostgREST would. */
function clientOn(db, trouble) {
  const answer = async (run) => {
    try {
      return { data: JSON.parse(JSON.stringify(await run())), error: null };
    } catch (error) {
      return { data: null, error: { message: error.message } };
    }
  };
  const from = (table) => {
    const where = [];
    const values = [];
    let patch = null;
    let columns = "*";
    let limit = "";
    const condition = (sql, value) => (values.push(value), where.push(sql.replace("?", `$${values.length}`)), query);
    const run = () => {
      if (trouble.failing?.(table, patch)) throw new Error("The database did not answer");
      const filter = where.length ? `where ${where.join(" and ")}` : "";
      if (!patch) return rows(db, `select ${columns} from public.${table} ${filter} ${limit}`, values);
      const names = Object.keys(patch);
      const sets = names.map((name, index) => `${name} = $${values.length + index + 1}`).join(", ");
      return rows(db, `update public.${table} set ${sets} ${filter} returning ${columns}`, [...values, ...Object.values(patch)]);
    };
    const query = {
      select: (list = "*") => ((columns = list), query),
      update: (changes) => ((patch = changes), query),
      eq: (column, value) => condition(`${column}::text = ?`, String(value)),
      is: (column, value) => (assert.equal(value, null), where.push(`${column} is null`), query),
      order: () => query,
      limit: (count) => ((limit = `limit ${Number(count)}`), query),
      then: (resolve, reject) => answer(run).then(resolve, reject),
    };
    return query;
  };
  const rpc = (name, args) => answer(() => {
    assert.equal(name, "claim_pending_stripe_offboarding_jobs");
    trouble.claims += 1;
    return rows(db, `select * from public.${name}($1)`, [args.p_batch_size]);
  });
  return { from, rpc };
}

async function world(t, { env = {} } = {}) {
  const db = await fullSchema(t);
  const stripe = { calls: [], cancel: null, retrieve: null };
  const reports = [];
  const trouble = { claims: 0, failing: null };
  const clients = [];
  class Stripe {
    static createFetchHttpClient() {
      return {};
    }
    constructor(key) {
      stripe.key = key;
    }
    subscriptions = {
      cancel: async (id, params) => {
        // Copied out of the function's realm, to compare it as plain data.
        stripe.calls.push(["cancel", id, JSON.parse(JSON.stringify(params))]);
        return (await stripe.cancel?.(id)) ?? { id, status: "canceled" };
      },
      retrieve: async (id) => {
        stripe.calls.push(["retrieve", id]);
        return (await stripe.retrieve?.(id)) ?? { id, status: "active" };
      },
    };
  }
  const { handler } = await loadModule("stripe-user-offboarding-cleanup/index.ts", {
    env: {
      SUPABASE_URL: "http://local",
      SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_test" }),
      STRIPE_SECRET_KEY: "sk_test_synthetic",
      INTERNAL_SERVICE_SECRET: "internal",
      ...env,
    },
    stubs: {
      "node:async_hooks": { AsyncLocalStorage },
      [SUPABASE_JS]: { createClient: (url, key) => (clients.push({ url, key }), clientOn(db, trouble)) },
      [STRIPE_JS]: { default: Stripe },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async (report) => (reports.push(report), true) },
    },
  });
  const run = async (headers = INTERNAL, method = "POST") => {
    const response = await handler(new Request("http://local/functions/v1/stripe-user-offboarding-cleanup",
      { method, headers, body: method === "POST" ? "{}" : undefined }));
    return { status: response.status, body: await response.json() };
  };
  let serial = 0;
  /** An account with a Stripe subscription that is then deleted. Returns its subscription id. */
  const deleted = async (id = `sub_${++serial}`, status = "active") => {
    const user = await createUser(db);
    await db.query(`insert into public.subscriptions (user_id, provider, plan, status, stripe_subscription_id, stripe_customer_id)
      values ($1, 'stripe', 'plus', $2, $3, $4)`, [user, status, id, `cus_${id}`]);
    const [{ reply }] = await asUser(db, user, "select public.delete_user_account() reply");
    assert.equal(reply.success, true, reply.message);
    return id;
  };
  const job = async (id) => (await rows(db, `select status, outcome, attempt_count, last_error, alerted_at is not null as alerted,
      processed_at is not null as ended, processing_started_at is not null as claimed,
      round(extract(epoch from next_attempt_at - now()) / 60) as retry_in_minutes
    from public.stripe_offboarding_jobs where stripe_subscription_id = $1`, [id]))[0];
  const set = (id, changes) => db.query(`update public.stripe_offboarding_jobs set ${changes} where stripe_subscription_id = $1`, [id]);
  return { db, stripe, reports, trouble, clients, run, deleted, job, set };
}

const untouched = { status: "pending", outcome: null, attempt_count: 0, last_error: null, alerted: false, ended: false, claimed: false, retry_in_minutes: null };

test("a request without the internal secret is refused before anything is read", async (t) => {
  const w = await world(t);
  const id = await w.deleted();
  for (const headers of [{}, { "X-Moneko-Internal-Key": "wrong" }, { Authorization: "Bearer sb_secret_test", apikey: "sb_secret_test" }]) {
    const { status, body } = await w.run(headers);
    assert.equal(status, 401, JSON.stringify(headers));
    assert.deepEqual(body, { error: "Unauthorized" });
  }
  assert.equal(w.trouble.claims, 0);
  assert.deepEqual(w.clients, []);
  assert.deepEqual(w.stripe.calls, []);
  assert.deepEqual(await w.job(id), untouched);
  assert.equal((await w.run(INTERNAL, "GET")).status, 405);
  assert.deepEqual(w.stripe.calls, []);
});

test("the subscription of a deleted account is cancelled once, at once, without refund, credit or final invoice", async (t) => {
  const w = await world(t);
  const ids = [await w.deleted(), await w.deleted(undefined, "paused"), await w.deleted(undefined, "past_due")];

  assert.deepEqual(await w.run(), { status: 200, body: { success: true, canceled: 3, alreadyEnded: 0, failed: 0 } });
  // The fake has nothing but cancel and retrieve: a refund or an invoice would throw.
  assert.deepEqual(w.stripe.calls, ids.map((id) => ["cancel", id, { prorate: false, invoice_now: false }]));
  for (const id of ids) {
    assert.deepEqual(await w.job(id), { ...untouched, status: "completed", outcome: "canceled", attempt_count: 1, ended: true });
  }
  assert.deepEqual(w.clients, [{ url: "http://local", key: "sb_secret_test" }], "the server key comes from the shared helper");
  assert.equal(w.stripe.key, "sk_test_synthetic");
  assert.deepEqual(w.reports, []);

  // Called again, by the schedule or a second wake-up: nothing is left to do.
  assert.deepEqual((await w.run()).body, { success: true, canceled: 0, alreadyEnded: 0, failed: 0 });
  assert.equal(w.stripe.calls.length, 3);
});

test("a subscription Stripe has already ended, or does not know, is done", async (t) => {
  const w = await world(t);
  const [unknown, ended] = [await w.deleted(), await w.deleted()];
  w.stripe.cancel = (id) => {
    throw id === unknown ? gone(id) : stripeError("This subscription is already canceled.", { type: "StripeInvalidRequestError", statusCode: 400 });
  };
  w.stripe.retrieve = (id) => ({ id, status: "canceled" });

  assert.deepEqual((await w.run()).body, { success: true, canceled: 0, alreadyEnded: 2, failed: 0 });
  for (const id of [unknown, ended]) {
    assert.deepEqual(await w.job(id), { ...untouched, status: "completed", outcome: "already_ended", attempt_count: 1, ended: true });
  }
  assert.deepEqual(w.stripe.calls.map(([call, id]) => `${call} ${id}`), [`cancel ${unknown}`, `cancel ${ended}`, `retrieve ${ended}`]);
  assert.deepEqual(w.reports, []);
});

test("a cancellation that failed is tried again later, until Stripe has ended the subscription", async (t) => {
  const w = await world(t);
  const id = await w.deleted();
  w.stripe.cancel = () => {
    throw unreachable();
  };
  // It cannot be told whether Stripe got the request.
  w.stripe.retrieve = () => {
    throw unreachable();
  };

  assert.deepEqual(await w.run(), { status: 200, body: { success: false, canceled: 0, alreadyEnded: 0, failed: 1 } });
  assert.deepEqual(await w.job(id), {
    ...untouched, attempt_count: 1, last_error: "An error occurred with our connection to Stripe.", retry_in_minutes: "5",
  });
  assert.equal(w.reports.length, 1);
  assert.deepEqual(
    (({ functionName, code, recovery, retryable, severity }) => ({ functionName, code, recovery, retryable, severity }))(w.reports[0]),
    { functionName: "stripe-user-offboarding-cleanup", code: "STRIPE_OFFBOARDING_CANCEL_FAILED", recovery: "retrying", retryable: true, severity: undefined },
  );

  // Not before it is due.
  const calls = w.stripe.calls.length;
  await w.run();
  assert.equal(w.stripe.calls.length, calls);
  assert.equal((await w.job(id)).attempt_count, 1);

  // Each failure waits longer.
  await w.set(id, "next_attempt_at = now()");
  await w.run();
  assert.deepEqual(await w.job(id), {
    ...untouched, attempt_count: 2, last_error: "An error occurred with our connection to Stripe.", retry_in_minutes: "15",
  });

  // Stripe is back.
  w.stripe.cancel = null;
  await w.set(id, "next_attempt_at = now()");
  assert.deepEqual((await w.run()).body, { success: true, canceled: 1, alreadyEnded: 0, failed: 0 });
  assert.deepEqual(await w.job(id), { ...untouched, status: "completed", outcome: "canceled", attempt_count: 3, ended: true });
});

test("a job that is out of attempts fails for good, stays visible and is reported once", async (t) => {
  const w = await world(t);
  const id = await w.deleted();
  await w.set(id, "max_attempts = 2");
  w.stripe.cancel = () => {
    throw stripeError("Invalid API Key provided: sk_test_***", { type: "StripeAuthenticationError", statusCode: 401 });
  };

  await w.run();
  assert.equal((await w.job(id)).status, "pending");
  await w.set(id, "next_attempt_at = now()");
  assert.deepEqual((await w.run()).body, { success: false, canceled: 0, alreadyEnded: 0, failed: 1 });
  assert.deepEqual(await w.job(id), {
    ...untouched, status: "failed", attempt_count: 2, last_error: "Invalid API Key provided: sk_test_***", alerted: true, ended: true,
  });
  const critical = w.reports.filter((report) => report.severity === "critical");
  assert.equal(critical.length, 1);
  assert.equal(critical[0].code, "STRIPE_OFFBOARDING_CANCEL_FAILED_FOR_GOOD");
  assert.equal(critical[0].recovery, "failed");
  assert.equal(critical[0].context.stripeSubscriptionId, id);

  // Later runs neither call Stripe for it nor report it again.
  const [calls, reports] = [w.stripe.calls.length, w.reports.length];
  await w.run();
  assert.deepEqual([w.stripe.calls.length, w.reports.length], [calls, reports]);
});

test("a job the database gave up on is reported by the next run", async (t) => {
  const w = await world(t);
  const id = await w.deleted();
  // Its worker was stopped on the last attempt; the claim turns it into failed.
  await w.set(id, "status = 'processing', attempt_count = max_attempts, processing_started_at = now() - interval '16 minutes'");
  assert.deepEqual((await w.run()).body, { success: true, canceled: 0, alreadyEnded: 0, failed: 0 });
  assert.deepEqual(w.stripe.calls, []);
  assert.deepEqual(await w.job(id), {
    ...untouched, status: "failed", attempt_count: 8, last_error: "Stripe cancellation retry limit exhausted", alerted: true, ended: true,
  });
  assert.deepEqual(w.reports.map((report) => report.code), ["STRIPE_OFFBOARDING_CANCEL_FAILED_FOR_GOOD"]);
});

test("an id that is not a Stripe subscription is never sent to Stripe: the job fails where the owner sees it", async (t) => {
  const w = await world(t);
  // Two live rows carry a subscription item id. Stripe would answer "no such
  // subscription", which must not count as cancelled.
  const id = await w.deleted("si_TsyntheticItem");
  assert.deepEqual((await w.run()).body, { success: false, canceled: 0, alreadyEnded: 0, failed: 1 });
  assert.deepEqual(w.stripe.calls, []);
  assert.deepEqual(await w.job(id), {
    ...untouched, status: "failed", attempt_count: 1, last_error: "Not a Stripe subscription ID; cancel it by hand", alerted: true, ended: true,
  });
  assert.deepEqual(w.reports.map((report) => [report.code, report.severity]), [["STRIPE_OFFBOARDING_CANCEL_FAILED_FOR_GOOD", "critical"]]);
});

test("a worker that stopped after Stripe cancelled finishes the job on a later run", async (t) => {
  const w = await world(t);
  const id = await w.deleted();
  // The result could not be recorded.
  w.trouble.failing = (table, patch) => table === "stripe_offboarding_jobs" && patch?.status === "completed";
  assert.deepEqual((await w.run()).body, { success: false, canceled: 0, alreadyEnded: 0, failed: 1 });
  assert.deepEqual(await w.job(id), { ...untouched, status: "processing", attempt_count: 1, claimed: true });
  w.trouble.failing = null;

  await w.run();
  assert.equal((await w.job(id)).status, "processing", "it may still be working");
  await w.set(id, "processing_started_at = now() - interval '16 minutes'");
  w.stripe.cancel = (subscription) => {
    throw gone(subscription);
  };
  assert.deepEqual((await w.run()).body, { success: true, canceled: 0, alreadyEnded: 1, failed: 0 });
  assert.deepEqual(await w.job(id), { ...untouched, status: "completed", outcome: "already_ended", attempt_count: 2, ended: true });
  assert.deepEqual(w.stripe.calls.map(([call]) => call), ["cancel", "cancel"]);
});

test("without its configuration the worker claims nothing", async (t) => {
  for (const missing of ["STRIPE_SECRET_KEY", "SUPABASE_SECRET_KEYS", "SUPABASE_URL"]) {
    const w = await world(t, { env: { [missing]: undefined } });
    const id = await w.deleted();
    assert.equal((await w.run()).status, 500, missing);
    assert.equal(w.trouble.claims, 0, missing);
    assert.deepEqual(await w.job(id), untouched, missing);
  }
});

test("one run ends after a fixed number of jobs; the schedule takes the rest", async (t) => {
  const w = await world(t);
  for (let count = 0; count < 22; count++) await w.deleted();
  assert.deepEqual((await w.run()).body, { success: true, canceled: 20, alreadyEnded: 0, failed: 0 });
  assert.deepEqual(await rows(w.db, "select status, count(*)::int n from public.stripe_offboarding_jobs group by 1 order by 1"),
    [{ status: "completed", n: 20 }, { status: "pending", n: 2 }], "none is left claimed");
  assert.deepEqual((await w.run()).body, { success: true, canceled: 2, alreadyEnded: 0, failed: 0 });
});
