// Bank sync had its own Plus rule: it accepted "trialing" and "active" only,
// so a payment that Stripe or the App Store was still collecting ("past_due")
// counted as no Plus, and the next sync job removed the bank link at once. The
// one Plus rule (shared/plus-entitlement.ts) now decides here too, and a link
// whose payment is late waits for seven days before it is removed. These run
// the real processor and the real rules; only the database, the sync call and
// the removal are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, SUPABASE_JS } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const LINK = "77777777-7777-4777-8777-777777777777";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (offset) => new Date(Date.now() + offset).toISOString();
const plain = (value) => JSON.parse(JSON.stringify(value));

const stripePlus = (status, periodEnd) => ({
  provider: "stripe",
  plan: "plus",
  status,
  current_period_end: periodEnd,
  trial_end: null,
  stripe_subscription_id: "sub_1",
  stripe_customer_id: "cus_1",
  store_product_id: null,
  bound_to_user_id: null,
  bound_to_household_id: null,
});
const storePlus = (status, periodEnd) => ({
  ...stripePlus(status, periodEnd),
  provider: "app_store",
  stripe_subscription_id: null,
  stripe_customer_id: null,
  store_product_id: "plus_monthly",
});
/** The seven days Moneko gives every new account: nobody is charged after it. */
const monekoTrial = (periodEnd) => ({
  ...stripePlus("trialing", periodEnd),
  trial_end: periodEnd,
  stripe_subscription_id: null,
  stripe_customer_id: null,
});

async function processor(backend) {
  const syncs = [];
  const removals = [];
  const db = scriptedSupabase((request) => {
    const answer = backend(request);
    if (answer !== undefined) return answer;
    if (request.name === "release_stuck_sync_jobs") return { data: 0, error: null };
    throw new Error(`Unexpected request ${request.kind} ${request.operation} ${request.name}`);
  });
  const fn = await loadModule("bank-sync-processor/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key", PLAID_CLIENT_ID: "id", PLAID_SECRET: "secret" },
    globals: {
      fetch: async (url, init) => {
        assert.match(String(url), /\/plaid-sync-transactions$/);
        const { connectionId } = JSON.parse(init.body);
        syncs.push(connectionId);
        return new Response(
          JSON.stringify({ status: "succeeded", connections: [{ connectionId, status: "succeeded" }] }),
          { status: 200 },
        );
      },
    },
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "shared/auth.ts": {
        authenticateInternalSecret: async () => ({ success: true }),
        buildInternalInvokeHeaders: () => ({}),
        resolveAnyInternalFunctionKey: () => "internal",
      },
      "shared/plaid-remove.ts": {
        removePlaidConnection: async ({ connection, removalReason }) => {
          removals.push([connection.id, removalReason]);
        },
      },
    },
  });
  const result = await fn.send({});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return { ...result, db, syncs, removals };
}

/** One claimed sync job of a user with this subscription. */
async function syncJobWith(subscription) {
  const run = await processor((request) => {
    if (request.name === "claim_pending_sync_jobs")
      return {
        data: [{ id: JOB, bank_connection_id: LINK, provider: "plaid", trigger_source: "webhook", job_type: "transactions_sync", payload: {}, attempt_count: 2 }],
        error: null,
      };
    if (request.name === "bank_connections")
      return { data: { id: LINK, user_id: USER, provider: "plaid", status: "active", item_status: "active", removed_at: null, needs_resync: false }, error: null };
    if (request.name === "subscriptions") return { data: subscription, error: null };
    if (request.name === "bank_sync_jobs" && request.operation === "update")
      return { data: [{ id: JOB }], error: null };
  });
  const job = run.db.requests
    .filter((request) => request.name === "bank_sync_jobs" && request.operation === "update")
    .map((request) => plain(request.value));
  return { ...run, job };
}

test("a failed renewal that Stripe is still collecting keeps the bank link syncing", async () => {
  const run = await syncJobWith(stripePlus("past_due", at(25 * DAY)));
  assert.deepEqual(run.removals, []);
  assert.deepEqual(run.syncs, [LINK]);
  assert.equal(run.job.at(-1).status, "completed");
});

test("the App Store's grace period keeps the bank link syncing", async () => {
  const run = await syncJobWith(storePlus("past_due", at(3 * DAY)));
  assert.deepEqual(run.removals, []);
  assert.deepEqual(run.syncs, [LINK]);
});

for (const [name, subscription] of [
  ["a renewal that has not been reported yet", stripePlus("active", at(-HOUR))],
  ["a renewal still unpaid when its period ends", stripePlus("past_due", at(-HOUR))],
  ["an App Store renewal that Apple tries again", storePlus("canceled", at(-2 * DAY))],
  ["the first payment after an App Store trial", storePlus("trialing", at(-HOUR))],
]) {
  test(`${name} makes the job wait and keeps the bank link`, async () => {
    const before = Date.now();
    const run = await syncJobWith(subscription);
    assert.deepEqual(run.removals, []);
    assert.deepEqual(run.syncs, [], "nothing is synced without Plus");
    assert.equal(run.job.length, 1);
    const [job] = run.job;
    assert.equal(job.status, "pending");
    assert.equal(job.processing_started_at, null);
    assert.equal("attempt_count" in job, false, "waiting is not a failed attempt");
    const wait = Date.parse(job.next_attempt_at) - before;
    assert.ok(wait > 0 && wait <= HOUR, `looks again after ${wait} ms`);
    assert.equal(run.body.failed, 0);
  });
}

for (const [name, subscription] of [
  ["a payment more than seven days late", stripePlus("past_due", at(-8 * DAY))],
  ["an App Store subscription that ended eight days ago", storePlus("canceled", at(-8 * DAY))],
  ["a refunded subscription, whose paid period still runs", storePlus("canceled", at(200 * DAY))],
  ["a trial that ended without a card", stripePlus("paused", at(-HOUR))],
  ["Moneko's own trial, which nobody pays for", monekoTrial(at(-HOUR))],
  ["the free plan", { ...stripePlus("canceled", null), plan: "free" }],
  ["an account without a subscription", null],
]) {
  test(`${name} removes the bank link as before`, async () => {
    const run = await syncJobWith(subscription);
    assert.deepEqual(run.removals, [[LINK, "subscription_entitlement_expired"]]);
    assert.deepEqual(run.syncs, []);
    assert.deepEqual(run.job, []);
  });
}

test("links that wait do not keep the other links from their recovery sync", async () => {
  // Three links wait for a payment: each still has its pending job, so the
  // recovery scan cannot queue one for them. They are the longest without a
  // sync, so they come first.
  const waiting = ["waiting-1", "waiting-2", "waiting-3"];
  const links = [...waiting, "other-1", "other-2"].map((id) => ({ id, status: "active", error_code: null, plaid_not_ready_retry_at: null }));
  const queued = [];
  const run = await processor((request) => {
    if (request.name === "claim_pending_sync_jobs") return { data: [], error: null };
    if (request.name === "bank_sync_jobs") return { data: null, error: null };
    if (request.name === "claim_pending_bank_webhook_events_v2") return { data: [], error: null };
    if (request.name === "bank_webhook_events") return { data: [], error: null };
    if (request.name === "bank_connections") {
      const [, limit] = request.filters.find(([method]) => method === "limit");
      return { data: links.slice(0, limit), error: null };
    }
    if (request.name === "enqueue_bank_sync_job_v1") {
      const id = request.args.p_bank_connection_id;
      const enqueued = !waiting.includes(id);
      if (enqueued) queued.push(id);
      return { data: { enqueued, duplicate: !enqueued, needs_resync_queued: false }, error: null };
    }
  });
  assert.deepEqual(queued, ["other-1", "other-2"]);
  assert.equal(run.body.recoveryQueued, 2);
});
