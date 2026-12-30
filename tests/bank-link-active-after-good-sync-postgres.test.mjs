// "Sync now" is offered for a bank link whose item_status is 'active'. One sync
// that failed with an unknown error set 'degraded_unhealthy', and the next good
// sync never set it back, so the button stayed away for good.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canRequestPlaidManualRefresh } from "../supabase/functions/shared/plaid-lifecycle.ts";
import {
  applyMigration,
  createUser,
  fullSchema,
  newId,
} from "./full-schema-postgres.mjs";

const MIGRATION = "20261228130000_bank_link_active_after_good_sync.sql";

/** A connected bank. `fields` are columns of public.bank_connections. */
async function link(db, fields) {
  const id = newId();
  const columns = {
    id,
    user_id: await createUser(db),
    provider: "plaid",
    plaid_item_id: `item-${id}`,
    status: "active",
    item_status: "active",
    item_health_state: "healthy",
    ...fields,
  };
  const names = Object.keys(columns);
  await db.query(
    `insert into public.bank_connections(${names}) values (${names.map((_, index) => `$${index + 1}`)})`,
    Object.values(columns),
  );
  return columns;
}

const stored = async (db, id) =>
  (await db.query("select * from public.bank_connections where id = $1", [id]))
    .rows[0];

/** One sync that worked and found nothing new, stored as the sync function does. */
async function goodSync(db, { id, user_id }) {
  const token = newId();
  await db.query(
    "insert into public.bank_sync_locks(bank_connection_id, locked_until, lock_token) values ($1, now() + interval '5 minutes', $2)",
    [id, token],
  );
  await db.query(
    `select public.apply_plaid_sync_batch_v2($1, $2, 0, 'next', '[]', '[]', '{}', '{}', '{}',
      '[]', '{}', '[]', '{}', true, false, $3)`,
    [user_id, id, token],
  );
}

const syncNow = (row) =>
  canRequestPlaidManualRefresh({
    isConvertedPaidUser: true,
    isTrialingUser: false,
    itemStatus: row.item_status,
    itemHealthState: row.item_health_state,
    syncInProgress: false,
    lastSuccessfulSyncAt: null,
    nextManualRefreshEligibleAt: null,
  }).reason;

test("a good sync after a failed one brings Sync now back", async (t) => {
  const db = await fullSchema(t);
  for (const fields of [
    {
      // What plaid-sync-transactions stores for an error it does not know.
      status: "error",
      item_status: "degraded_unhealthy",
      item_health_state: "unhealthy",
      error_code: "SOMETHING_NEW",
      error_message: "Plaid transaction sync failed",
    },
    // What plaid-maintenance stores before it asks for a sync.
    { item_status: "stale_but_healthy" },
  ]) {
    const bank = await link(db, fields);
    assert.notEqual(syncNow(await stored(db, bank.id)), "allowed");
    await goodSync(db, bank);
    const row = await stored(db, bank.id);
    assert.deepEqual(
      [row.status, row.item_status, row.item_health_state, row.error_code],
      ["active", "active", "healthy", null],
      fields.item_status,
    );
    assert.equal(syncNow(row), "allowed", fields.item_status);
  }
});

test("a good sync does not end what the user or a disconnect has to finish", async (t) => {
  const db = await fullSchema(t);
  const revoked = await link(db, {
    item_status: "account_revoked",
    item_health_state: "degraded",
    relink_state: "new_accounts_available",
  });
  await goodSync(db, revoked);
  const row = await stored(db, revoked.id);
  assert.deepEqual(
    [row.item_status, row.relink_state],
    ["account_revoked", "new_accounts_available"],
  );

  const leaving = await link(db, {
    item_status: "pending_removal",
    item_health_state: "removal_pending",
  });
  await assert.rejects(goodSync(db, leaving), /Plaid connection not found/);
  assert.equal((await stored(db, leaving.id)).item_status, "pending_removal");
});

test("links that sync well but are still marked as failed are set right, no other link changes", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const stuck = await link(db, { item_status: "degraded_unhealthy" });
  const others = [];
  for (const fields of [
    {},
    // The last sync did fail: the next good one sets it back.
    {
      status: "error",
      item_status: "degraded_unhealthy",
      item_health_state: "unhealthy",
      error_code: "SOMETHING_NEW",
    },
    {
      status: "needs_reauth",
      item_status: "pending_relink",
      item_health_state: "unhealthy",
      relink_state: "required",
    },
    { item_status: "account_revoked", item_health_state: "degraded" },
    {
      status: "disabled",
      item_status: "removed",
      item_health_state: "removed",
      removed_at: "2026-12-01T00:00:00Z",
    },
  ]) {
    others.push((await link(db, fields)).id);
  }
  const all = async () =>
    (
      await db.query(
        "select to_jsonb(connection) as row from public.bank_connections connection where id = any($1) order by id",
        [others],
      )
    ).rows;
  const before = await all();

  await applyMigration(db, MIGRATION);
  assert.equal(syncNow(await stored(db, stuck.id)), "allowed");
  assert.deepEqual(await all(), before);

  const first = await stored(db, stuck.id);
  await applyMigration(db, MIGRATION);
  assert.deepEqual(
    await stored(db, stuck.id),
    first,
    "a second run changes nothing",
  );
});

test("only the server can apply a sync", async (t) => {
  const db = await fullSchema(t);
  const {
    rows: [rights],
  } = await db.query(`select
      has_function_privilege('anon', oid, 'execute') as anon,
      has_function_privilege('authenticated', oid, 'execute') as authenticated,
      prosecdef as definer, proconfig as settings
    from pg_proc where oid = to_regproc('public.apply_plaid_sync_batch_v2')`);
  assert.deepEqual(rights, {
    anon: false,
    authenticated: false,
    definer: true,
    settings: ['search_path=""', "statement_timeout=60s"],
  });
});
