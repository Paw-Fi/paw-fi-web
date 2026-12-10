// Mobile sync v7 (delta, manifest, id listing, by-id read), run as production
// SQL against real PostgreSQL (PGlite).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  as,
  database,
  delta,
  ids,
  migration,
  row,
} from "./support/mobile-sync-postgres.mjs";

const privacy = await migration("20261211120000_mobile_read_privacy_parity.sql");
const syncV7 = await migration("20261211130000_mobile_sync_v7.sql");

const idsOf = (items) => items.map((item) => item.id).sort();

function comparable(payload) {
  // v7 names the owner of a contact-saved row; v6 leaves it empty.
  const normalize = (item) => {
    const copy = { ...item };
    delete copy.user_id;
    return Object.fromEntries(Object.entries(copy).sort(([a], [b]) => a.localeCompare(b)));
  };
  return {
    transactions: payload.transactions.map(normalize),
    deletedTransactionIds: payload.deletedTransactionIds,
    nextCursor: payload.nextCursor,
    nextCursorId: payload.nextCursorId,
    hasMore: payload.hasMore,
  };
}

async function fixedDatabase(t) {
  const db = await database(t);
  await db.exec(privacy);
  await db.exec(syncV7);
  return db;
}

test("v7 returns what v6 returns, page by page, for every caller", async (t) => {
  const db = await fixedDatabase(t);
  // A row with no resolvable owner cannot be filed on a device; v7 reports it
  // as removed. Take it out so the remaining stream must match exactly.
  await db.exec(`delete from public.expenses where id = '${row.orphanShared}'`);

  for (const userId of [ids.alice, ids.bob, ids.carol]) {
    for (const limit of [500, 3, 1]) {
      let cursor = { since: null, sinceId: null };
      for (let step = 0; step < 40; step++) {
        const expected = await delta(db, "v6", userId, { ...cursor, limit });
        const actual = await delta(db, "v7", userId, { ...cursor, limit });
        assert.deepEqual(comparable(actual), comparable(expected), `${userId} limit ${limit} step ${step}`);
        if (!expected.hasMore) break;
        cursor = { since: expected.nextCursor, sinceId: expected.nextCursorId };
      }
    }
    // A cursor without an id means strictly after that instant.
    const since = "2026-11-01T00:07:00Z";
    assert.deepEqual(
      comparable(await delta(db, "v7", userId, { since })),
      comparable(await delta(db, "v6", userId, { since })),
    );
  }
});

test("v7 names the owner of contact-saved rows and removes unowned ones", async (t) => {
  const db = await fixedDatabase(t);

  const alice = await delta(db, "v7", ids.alice);
  assert.equal(
    alice.transactions.find((item) => item.id === row.aliceContactPersonal).user_id,
    ids.alice,
  );
  assert.equal(
    alice.transactions.find((item) => item.id === row.bobContactShared).user_id,
    ids.bob,
  );
  assert.ok(alice.deletedTransactionIds.includes(row.orphanShared));
  assert.ok(alice.transactions.every((item) => item.user_id));

  const plaid = alice.transactions.find((item) => item.id === row.alicePlaid);
  assert.equal(plaid.provider_recurring, true);
  assert.equal(plaid.parent_recurring_id, row.aliceTemplate);
  const personal = alice.transactions.find((item) => item.id === row.alicePersonal);
  assert.equal(personal.idempotency_key, "mobile:optimistic_1");
  assert.equal(personal.merchant_domain, "cafe.example");
  assert.equal(personal.category_icon_key, "coffee");
});

test("v7 rejects another caller", async (t) => {
  const db = await fixedDatabase(t);
  for (const call of [
    "select public.get_mobile_delta_v7($1)",
    "select public.get_mobile_sync_manifest_v1($1)",
    "select public.get_mobile_sync_scope_ids_v1($1)",
    "select public.get_mobile_sync_transactions_by_ids_v1($1, '{}')",
  ]) {
    await assert.rejects(as(db, ids.bob, call, [ids.alice]), /Unauthorized/);
  }
});

const checksum = (list) =>
  list.reduce((sum, id) => sum + Number.parseInt(id.slice(0, 8), 16), 0);

test("the manifest equals the set a full delta pull leaves on a device", async (t) => {
  const db = await fixedDatabase(t);

  for (const userId of [ids.alice, ids.bob, ids.carol]) {
    const pulled = await delta(db, "v7", userId);
    const byScope = new Map();
    for (const item of pulled.transactions) {
      const key = item.household_id ?? null;
      byScope.set(key, [...(byScope.get(key) ?? []), item.id]);
    }
    const [{ manifest }] = await as(
      db,
      userId,
      "select public.get_mobile_sync_manifest_v1($1) as manifest",
      [userId],
    );
    assert.equal(manifest.transactions.length, byScope.size, userId);
    for (const scope of manifest.transactions) {
      const local = byScope.get(scope.householdId ?? null);
      assert.equal(scope.count, local.length, `${userId} ${scope.householdId}`);
      assert.equal(Number(scope.checksum), checksum(local), `${userId} ${scope.householdId}`);

      const listed = [];
      let after = null;
      for (;;) {
        const [{ listing }] = await as(
          db,
          userId,
          "select public.get_mobile_sync_scope_ids_v1($1, $2, $3, 2) as listing",
          [userId, scope.householdId, after],
        );
        listed.push(...listing.ids);
        if (!listing.hasMore) break;
        after = listing.ids.at(-1);
      }
      assert.deepEqual(listed, [...local].sort());
    }
  }

  const [{ manifest }] = await as(
    db,
    ids.alice,
    "select public.get_mobile_sync_manifest_v1($1) as manifest",
    [ids.alice],
  );
  assert.deepEqual(manifest.households, [ids.shared]);
  assert.deepEqual(
    manifest.transfers.map((scope) => [scope.householdId, scope.count]),
    [[null, 1], [ids.shared, 1]],
  );
});

test("transactions by id never return a restricted or foreign row", async (t) => {
  const db = await fixedDatabase(t);
  const [{ payload }] = await as(
    db,
    ids.bob,
    "select public.get_mobile_sync_transactions_by_ids_v1($1, $2) as payload",
    [
      ids.bob,
      [row.aliceSharedFull, row.aliceSharedPrivate, row.aliceSharedBalances, row.alicePersonal, row.carolOtherSpace, row.bobSharedDeleted, row.bobSharedPrivate],
    ],
  );
  assert.deepEqual(idsOf(payload.transactions), [row.aliceSharedFull, row.bobSharedPrivate].sort());
});

test("a privacy change reaches a device that already holds the row", async (t) => {
  const db = await fixedDatabase(t);
  const first = await delta(db, "v7", ids.bob);
  await db.exec(`
    update public.expenses
    set privacy_scope = 'private', updated_at = '2026-11-01T01:00:00Z'
    where id = '${row.aliceSharedFull}'`);
  const next = await delta(db, "v7", ids.bob, {
    since: first.nextCursor,
    sinceId: first.nextCursorId,
  });
  assert.deepEqual(next.deletedTransactionIds, [row.aliceSharedFull]);
  assert.deepEqual(next.transactions, []);
});

test("a no-change pull reads the index, not the caller's history", async (t) => {
  const db = await fixedDatabase(t);
  await db.exec(`
    insert into public.expenses(id, user_id, date, amount_cents, currency, created_at, updated_at)
    select
      ('10000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
      '${ids.alice}', '2025-01-01', n, 'EUR',
      timestamptz '2025-01-01' + (n || ' seconds')::interval,
      timestamptz '2025-01-01' + (n || ' seconds')::interval
    from generate_series(1, 20000) n;
    analyze public.expenses;
  `);
  const changed = `greatest(
      coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz))`;
  const plan = await db.query(`
    explain (analyze, costs off, timing off, summary off)
    select e.id from public.expenses e
    where e.user_id = '${ids.alice}'
      and (${changed}, e.id) > ('2026-11-01T00:12:00Z'::timestamptz, '${row.alicePlaid}'::uuid)
    order by ${changed}, e.id
    limit 501`);
  const text = plan.rows.map((line) => line["QUERY PLAN"]).join("\n");
  assert.match(text, /expenses_mobile_sync_user_changed_idx/, text);
  assert.doesNotMatch(text, /Seq Scan|Sort/, text);
  assert.match(text, /rows=0 loops=1/, text);

  const head = await delta(db, "v7", ids.alice, {
    since: "2026-11-01T00:12:00Z",
    sinceId: row.alicePlaid,
  });
  assert.deepEqual(head.transactions, []);
  assert.deepEqual(head.deletedTransactionIds, [row.orphanShared, row.bobSharedDeleted]);
  assert.equal(head.hasMore, false);
});
