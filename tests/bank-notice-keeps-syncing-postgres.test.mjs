// A bank link whose bank will end the connection in seven days keeps syncing
// (tests/bank-notice-keeps-syncing.test.mjs). Every good sync cleared the
// request to sign in again, so it would have been gone after a few hours.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

/** A bank link in this state after one more good sync. */
async function afterGoodSync(db, fields) {
  const id = newId();
  const user = await createUser(db);
  const token = newId();
  const columns = {
    id, user_id: user, provider: "plaid", plaid_item_id: `item-${id}`, status: "active", item_status: "active",
    item_health_state: "healthy", ...fields,
  };
  const names = Object.keys(columns);
  await db.query(
    `insert into public.bank_connections(${names}) values (${names.map((_, index) => `$${index + 1}`)})`,
    Object.values(columns),
  );
  await db.query(
    "insert into public.bank_sync_locks(bank_connection_id, locked_until, lock_token) values ($1, now() + interval '5 minutes', $2)",
    [id, token],
  );
  await db.query(
    `select public.apply_plaid_sync_batch_v2($1, $2, 0, 'next', '[]', '[]', '{}', '{}', '{}',
      '[]', '{}', '[]', '{}', true, false, $3)`,
    [user, id, token],
  );
  const { rows: [row] } = await db.query(
    "select status, item_status, item_health_state, relink_state, error_code, error_message from public.bank_connections where id = $1",
    [id],
  );
  return row;
}

const healthy = { status: "active", item_status: "active", item_health_state: "healthy", error_message: null };

test("a good sync keeps the bank's seven-day notice and clears every other request to sign in", async (t) => {
  const db = await fullSchema(t);
  for (const error_code of ["PENDING_EXPIRATION", "PENDING_DISCONNECT"])
    assert.deepEqual(await afterGoodSync(db, { relink_state: "required", error_code }),
      { ...healthy, relink_state: "required", error_code });
  // Repaired without the app: the bank answers again, nothing is left to do.
  assert.deepEqual(
    await afterGoodSync(db, {
      status: "needs_reauth", item_status: "pending_relink", item_health_state: "unhealthy",
      relink_state: "required", error_code: "ITEM_LOGIN_REQUIRED", error_message: "Bank re-authentication is required",
    }),
    { ...healthy, relink_state: null, error_code: null },
  );
  // Another state with the same code is no notice, and new accounts stay offered.
  assert.deepEqual(await afterGoodSync(db, { relink_state: null, error_code: "PENDING_EXPIRATION" }),
    { ...healthy, relink_state: null, error_code: null });
  assert.deepEqual(await afterGoodSync(db, { relink_state: "new_accounts_available", error_code: "NEW_ACCOUNTS_AVAILABLE" }),
    { ...healthy, relink_state: "new_accounts_available", error_code: null });
});
