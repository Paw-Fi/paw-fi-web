// News that arrives while a bank link is syncing asks for one more sync. The
// processor asked the queue for it while its own job was still running, which
// the queue refuses, and that started an endless round of syncs. These run the
// real processor on scripted database answers; the queue itself is tested in
// bank-sync-requests-postgres.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LINK,
  processor,
  syncJobWith,
} from "./support/bank-sync-processor.mjs";
import { loadModule } from "./verify-harness.mjs";

const PLUS = { plan: "lifetime", status: "active", current_period_end: null };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** The requests of a run after its sync, without their details. */
const steps = ({ db }) =>
  db.requests
    .filter(({ name }) =>
      [
        "bank_sync_jobs",
        "bank_connections",
        "enqueue_bank_sync_job_v1",
      ].includes(name),
    )
    .map(({ name, operation }) =>
      name === "enqueue_bank_sync_job_v1"
        ? "queue a sync"
        : `${operation} ${name}`,
    );

test("a requested sync is queued after the job has ended", async () => {
  const run = await syncJobWith(PLUS, { link: { needs_resync: true } });
  assert.deepEqual(steps(run), [
    "select bank_connections",
    "update bank_sync_jobs",
    "select bank_connections",
    "queue a sync",
  ]);
  assert.equal(run.job.at(-1).status, "completed");
  const { args } = run.db.requests.find(
    ({ name }) => name === "enqueue_bank_sync_job_v1",
  );
  assert.equal(args.p_bank_connection_id, LINK);
  assert.equal(
    args.p_set_needs_resync_on_duplicate,
    false,
    "asking never sets the mark",
  );
  assert.deepEqual([run.body.succeeded, run.body.failed], [1, 0]);
});

test("without a request the link is left alone", async () => {
  const run = await syncJobWith(PLUS);
  assert.deepEqual(steps(run), [
    "select bank_connections",
    "update bank_sync_jobs",
    "select bank_connections",
  ]);
});

for (const [name, reply] of [
  [
    "needs a new sign-in",
    {
      status: "partial_error",
      status2: "error",
      errorCode: "ITEM_LOGIN_REQUIRED",
    },
  ],
  [
    "has a job of its own for a new cursor",
    { status: "partial_error", status2: "error", errorCode: "INVALID_CURSOR" },
  ],
  ["waits until Plaid is ready", { status: "pending", status2: "pending" }],
]) {
  test(`a link that ${name} gets no further sync at once`, async () => {
    const run = await syncJobWith(PLUS, {
      link: { needs_resync: true },
      reply: {
        status: reply.status,
        connections: [
          {
            connectionId: LINK,
            status: reply.status2,
            errorCode: reply.errorCode,
          },
        ],
      },
    });
    assert.deepEqual(steps(run), [
      "select bank_connections",
      "update bank_sync_jobs",
    ]);
    assert.equal(run.job.at(-1).status, "completed");
  });
}

test("a failed sync keeps its job, which then serves the request", async () => {
  const run = await syncJobWith(PLUS, {
    link: { needs_resync: true },
    reply: {
      status: "partial_error",
      connections: [
        {
          connectionId: LINK,
          status: "error",
          errorCode: "INTERNAL_SERVER_ERROR",
        },
      ],
    },
  });
  assert.deepEqual(steps(run), [
    "select bank_connections",
    "update bank_sync_jobs",
  ]);
  assert.equal(run.job.at(-1).status, "pending");
});

test("a request that cannot be queued does not undo the finished job", async () => {
  const run = await syncJobWith(PLUS, {
    link: { needs_resync: true },
    enqueue: { data: null, error: new Error("the queue is away") },
  });
  assert.deepEqual(
    run.job.map(({ status }) => status),
    ["completed"],
  );
  assert.deepEqual([run.body.succeeded, run.body.failed], [1, 0]);
});

/** One recovery scan. Returns the times it asks for, as ages in milliseconds. */
async function scan(links = []) {
  const queued = [];
  const before = Date.now();
  const run = await processor((request) => {
    if (request.name === "claim_pending_sync_jobs")
      return { data: [], error: null };
    if (request.name === "bank_sync_jobs") return { data: null, error: null };
    if (request.name === "claim_pending_bank_webhook_events_v2")
      return { data: [], error: null };
    if (request.name === "bank_webhook_events")
      return { data: [], error: null };
    if (request.name === "bank_connections")
      return { data: links, error: null };
    if (request.name === "enqueue_bank_sync_job_v1") {
      queued.push([
        request.args.p_bank_connection_id,
        request.args.p_trigger_source,
      ]);
      return {
        data: { enqueued: true, duplicate: false, needs_resync_queued: false },
        error: null,
      };
    }
  });
  const conditions = run.db.requests
    .find(({ name }) => name === "bank_connections")
    .filters.filter(([method]) => method === "or")
    .map(([, value]) => value)
    .find((value) => value.includes("needs_resync"));
  return { conditions, queued, before };
}

test("the recovery scan takes marked, new and stale links", async () => {
  const link = {
    id: LINK,
    status: "active",
    error_code: null,
    plaid_not_ready_retry_at: null,
  };
  const { conditions, queued, before } = await scan([link]);
  assert.deepEqual(queued, [[LINK, "scheduled_recovery"]]);
  const [marked, never, stale, recurring, ...rest] =
    conditions.split(/,(?![^(]*\))/);
  assert.deepEqual(
    [marked, never, rest],
    ["needs_resync.eq.true", "last_successful_sync_at.is.null", []],
  );

  const staleSince = Date.parse(
    stale.replace("last_successful_sync_at.lt.", ""),
  );
  const midnight = new Date(before).setUTCHours(0, 0, 0, 0);
  assert.ok(
    staleSince >= midnight,
    "every link syncs again right after midnight (UTC)",
  );
  assert.ok(staleSince <= Date.now(), stale);

  const [, retry] = recurring.match(
    /^and\(plaid_recurring_refresh_pending\.eq\.true,last_sync_attempt_at\.lt\.(.+)\)$/,
  );
  const pause = before - Date.parse(retry);
  assert.ok(
    pause >= 10 * MINUTE && pause <= HOUR,
    `tries again after ${pause} ms, not at once`,
  );
});

test("a link without an active account has no recurring refresh to catch up on", async () => {
  // Its refresh counted as "Plaid did not answer", so the link was synced over
  // and over to try it again.
  const { exports } = await loadModule("shared/plaid-recurring.ts");
  const result = await exports.refreshPlaidRecurringTemplates({
    supabase: null,
    accessToken: "unused",
    userId: "user",
    householdId: null,
    accounts: [],
    linkedWalletsByBankAccountId: new Map(),
  });
  assert.equal(result.providerAvailable, true);
  assert.equal(result.count, 0);
});
