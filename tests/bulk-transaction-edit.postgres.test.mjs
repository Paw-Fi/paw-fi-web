// Batch edits racing another writer, on a real PostgreSQL server: a change
// committed while the batch waits for its row is compared, not overwritten.
// Opt-in like the other real-PostgreSQL tests:
//
//   MONEKO_TEST_POSTGRES_BIN=<dir with initdb, pg_ctl, postgres> \
//   MONEKO_TEST_PG_MODULE=<path to the `pg` package directory> \
//   node --test tests/bulk-transaction-edit.postgres.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ids, migration, prepare } from "./support/mobile-sync-postgres.mjs";
import { nativePostgresFixture } from "./support/native-postgres-fixture.mjs";

const { skip, start, stop, connect } = nativePostgresFixture();
before(start);
after(stop);

test("a batch waiting for a row compares the change committed meanwhile", { skip }, async () => {
  const setup = await connect();
  const other = await connect();
  const batch = await connect();
  let pending;
  try {
    const db = { exec: (sql) => setup.query(sql), query: (sql, params) => setup.query(sql, params) };
    await prepare(db);
    // Columns production has that the shared schema leaves out.
    await setup.query(`alter table public.expenses
      add column if not exists recurrence_rule jsonb,
      add column if not exists source text`);
    await setup.query(`create function public.record_confirmed_merchant_descriptor(uuid, uuid, text, boolean)
      returns void language sql as 'select'`);
    await setup.query(await migration("20261212124000_transaction_edit_baselines.sql"));
    const { rows: [row] } = await setup.query(
      "select id, category from public.expenses where user_id = $1 and household_id is null and deleted_at is null order by id limit 1",
      [ids.alice],
    );
    assert.ok(row, "a personal row of the seeded history");

    // Another writer changes the category and holds the row.
    await other.query("begin");
    await other.query("update public.expenses set category = 'drinks' where id = $1", [row.id]);

    // The batch was made from the category before that change.
    pending = batch.query(
      `select id, category from public.bulk_update_transactions(
         p_actor_user_id => $1, p_transaction_ids => array[$2::uuid], p_household_id => null,
         p_currencies => null, p_updates => '{"category":"groceries"}'::jsonb,
         p_baselines_by_id => jsonb_build_object($2::text, jsonb_build_object('category', $3::text)))`,
      [ids.alice, row.id, row.category],
    );
    // The batch is waiting for the row lock.
    let waiting = false;
    for (let i = 0; i < 50 && !waiting; i++) {
      const { rows: [{ count }] } = await setup.query(
        "select count(*)::int as count from pg_stat_activity where wait_event_type = 'Lock' and query like '%bulk_update_transactions%'",
      );
      waiting = count > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(waiting, "the batch waits for the other writer");
    await other.query("commit");

    const { rows } = await pending;
    assert.equal(rows[0].category, "drinks", "the change committed meanwhile is kept");
    const { rows: [stored] } = await setup.query("select category from public.expenses where id = $1", [row.id]);
    assert.equal(stored.category, "drinks");
  } finally {
    await other.query("rollback").catch(() => {});
    await pending?.catch(() => {});
    await Promise.allSettled([setup.end(), other.end(), batch.end()]);
  }
});
