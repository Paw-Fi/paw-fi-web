// Runs the real bank-sync-processor on scripted database answers. Only the
// database, the sync call and the removal of a link are stand-ins.
import assert from "node:assert/strict";
import { loadModule, scriptedSupabase, SUPABASE_JS } from "../verify-harness.mjs";

export const USER = "11111111-1111-4111-8111-111111111111";
export const JOB = "22222222-2222-4222-8222-222222222222";
export const LINK = "77777777-7777-4777-8777-777777777777";
const plain = (value) => JSON.parse(JSON.stringify(value));

export async function processor(backend, { reply } = {}) {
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
          JSON.stringify(reply ?? { status: "succeeded", connections: [{ connectionId, status: "succeeded" }] }),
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

/**
 * One claimed sync job of a user with this subscription; `link` changes the bank
 * link, `reply` what the sync answers, `enqueue` what the queue answers.
 */
export async function syncJobWith(
  subscription,
  { link = {}, member = true, reply, enqueue = { data: { enqueued: true }, error: null } } = {},
) {
  const run = await processor((request) => {
    if (request.name === "claim_pending_sync_jobs")
      return {
        data: [{ id: JOB, bank_connection_id: LINK, provider: "plaid", trigger_source: "webhook", job_type: "transactions_sync", payload: {}, attempt_count: 2 }],
        error: null,
      };
    if (request.name === "bank_connections")
      return { data: { id: LINK, user_id: USER, provider: "plaid", status: "active", item_status: "active", removed_at: null, needs_resync: false, household_id: null, ...link }, error: null };
    if (request.name === "household_members") {
      if (member instanceof Error) return { data: null, error: member };
      return { data: member ? { id: "member" } : null, error: null };
    }
    if (request.name === "subscriptions") return { data: subscription, error: null };
    if (request.name === "bank_sync_jobs" && request.operation === "update")
      return { data: [{ id: JOB }], error: null };
    if (request.name === "enqueue_bank_sync_job_v1") return enqueue;
  }, { reply });
  const job = run.db.requests
    .filter((request) => request.name === "bank_sync_jobs" && request.operation === "update")
    .map((request) => plain(request.value));
  return { ...run, job };
}
