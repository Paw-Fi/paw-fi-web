// Mobile sync by server revision (pull, digest, index, rows by id), run as
// production SQL against real PostgreSQL (PGlite).
import assert from "node:assert/strict";
import { test } from "node:test";
import { as, database, ids, migration, row, uuid } from "./support/mobile-sync-postgres.mjs";

const privacy = await migration("20261212120000_mobile_read_privacy_parity.sql");
const sync = await migration("20261212130000_mobile_sync_revisions.sql");
const contract = await migration("20261212131000_transaction_read_contract.sql");
const zero = "00000000-0000-0000-0000-000000000000";

async function fixture(t) {
  const db = await database(t);
  await db.exec(privacy);
  await db.exec(sync);
  await db.exec(contract);
  return db;
}

async function pullPage(db, userId, { cursor = 0, after = null, limit = 500, verify = false } = {}) {
  const [{ payload }] = await as(
    db,
    userId,
    "select public.mobile_sync_pull_v1($1, $2, $3, $4, $5, $6) as payload",
    [userId, cursor, after?.revision ?? null, after?.id ?? null, limit, verify],
  );
  return payload;
}

// What a device does: read every page from its cursor, apply it, and move the
// cursor to the horizon reported by the first page.
async function pull(db, userId, device, { limit = 500, verify = false } = {}) {
  let after = null;
  let horizon = null;
  let last;
  const delivered = [];
  for (let pages = 0; pages < 200; pages++) {
    // A first sync names its first page's horizon: removals from there on are needed.
    last = await pullPage(db, userId, { cursor: device.cursor || horizon || 0, after, limit, verify });
    assert.equal(last.resync, undefined);
    horizon ??= Number(last.horizon);
    for (const item of last.transactions) device.transactions.set(item.id, item);
    for (const id of last.removedTransactionIds) device.transactions.delete(id);
    for (const item of last.transfers) device.transfers.set(item.id, item);
    for (const id of last.removedTransferIds) {
      device.transfers.delete(`transfer:${id}:in`);
      device.transfers.delete(`transfer:${id}:out`);
    }
    delivered.push(...last.transactions.map((item) => item.id), ...last.removedTransactionIds);
    if (!last.hasMore) break;
    after = last.next;
  }
  assert.equal(last.hasMore, false);
  device.cursor = horizon;
  device.households = last.households;
  return { delivered, manifest: last.manifest };
}

const newDevice = () => ({ cursor: 0, transactions: new Map(), transfers: new Map(), households: [] });
const sorted = (values) => [...values].sort();

async function visibleIds(db, userId) {
  const { rows } = await db.query(
    "select id from public.mobile_sync_visible_expenses($1)",
    [userId],
  );
  return sorted(rows.map((item) => item.id));
}

function digest(items, householdId, idOf = (item) => item.id) {
  const scope = [...items.values()].filter((item) => (item.household_id ?? null) === householdId);
  const idsInScope = new Map(scope.map((item) => [idOf(item), Number(item.sync_revision)]));
  let idChecksum = 0;
  let revisionChecksum = 0;
  for (const [id, revision] of idsInScope) {
    idChecksum += Number.parseInt(id.slice(0, 8), 16);
    revisionChecksum += revision % 2147483647;
  }
  return { count: idsInScope.size, idChecksum, revisionChecksum };
}

test("a first sync delivers exactly what the caller may hold, at any page size", async (t) => {
  const db = await fixture(t);
  for (const userId of [ids.alice, ids.bob, ids.carol]) {
    const expected = await visibleIds(db, userId);
    for (const limit of [500, 4, 1]) {
      const device = newDevice();
      await pull(db, userId, device, { limit });
      assert.deepEqual(sorted(device.transactions.keys()), expected, `${userId} limit ${limit}`);
    }
  }
  const bob = newDevice();
  const { delivered } = await pull(db, ids.bob, bob);
  // Alice's restricted rows are named as removed, never sent.
  for (const hidden of [row.aliceSharedPrivate, row.aliceSharedBalances]) {
    assert.ok(delivered.includes(hidden));
    assert.ok(!bob.transactions.has(hidden));
  }
  assert.ok(!JSON.stringify([...bob.transactions.values()]).includes("private gift"));
  assert.deepEqual(bob.households, [ids.shared]);
});

test("rows that still carry the same starting revision are paged without gaps", async (t) => {
  const db = await fixture(t);
  // Every row that existed before the migration has revision 0.
  await db.exec(`
    alter table public.expenses disable trigger mobile_sync_stamp_revision;
    update public.expenses set sync_revision = 0;
    alter table public.expenses enable trigger mobile_sync_stamp_revision;
  `);
  const expected = await visibleIds(db, ids.alice);
  const device = newDevice();
  await pull(db, ids.alice, device, { limit: 2 });
  assert.deepEqual(sorted(device.transactions.keys()), expected);
});

test("a pull with nothing new returns nothing and keeps the cursor moving", async (t) => {
  const db = await fixture(t);
  const device = newDevice();
  await pull(db, ids.alice, device);
  const before = device.cursor;
  const page = await pullPage(db, ids.alice, { cursor: device.cursor });
  assert.deepEqual(page.transactions, []);
  assert.deepEqual(page.removedTransactionIds, []);
  assert.deepEqual(page.transfers, []);
  assert.equal(page.hasMore, false);
  assert.ok(Number(page.horizon) >= before);
});

test("a write that lands at or after the cursor is delivered by the next pull", async (t) => {
  const db = await fixture(t);
  const device = newDevice();
  await pull(db, ids.alice, device);
  await db.exec(`update public.expenses set amount_cents = 4242 where id = '${row.alicePersonal}'`);
  // A write whose transaction was still open during the previous pull carries
  // a revision at the old horizon, however late it commits.
  await db.exec(`
    alter table public.expenses disable trigger mobile_sync_stamp_revision;
    update public.expenses set raw_text = 'late commit', sync_revision = ${device.cursor}
    where id = '${row.aliceSharedFull}';
    alter table public.expenses enable trigger mobile_sync_stamp_revision;
  `);
  const { delivered } = await pull(db, ids.alice, device);
  assert.deepEqual(sorted(delivered), sorted([row.alicePersonal, row.aliceSharedFull]));
  assert.equal(device.transactions.get(row.alicePersonal).amount_cents, 4242);
  assert.equal(device.transactions.get(row.aliceSharedFull).raw_text, "late commit");
});

test("a row's revision only grows, and the reply names what the caller may access", async (t) => {
  const db = await fixture(t);
  const revision = async () => Number((await db.query(
    `select sync_revision from public.expenses where id = '${row.alicePersonal}'`,
  )).rows[0].sync_revision);
  const first = await revision();
  // A transaction that started earlier writes the row later: its own id is
  // lower than the revision the row already carries.
  await db.exec(`
    alter table public.expenses disable trigger mobile_sync_stamp_revision;
    update public.expenses set sync_revision = ${first + 1000} where id = '${row.alicePersonal}';
    alter table public.expenses enable trigger mobile_sync_stamp_revision;
    update public.expenses set amount_cents = 7 where id = '${row.alicePersonal}';
  `);
  assert.equal(await revision(), first + 1001);

  const before = await pullPage(db, ids.carol);
  assert.equal(before.epoch, 1);
  await db.exec(`insert into public.household_members values ('${ids.shared}', '${ids.carol}')`);
  const joined = await pullPage(db, ids.carol);
  assert.notEqual(joined.access, before.access);
  assert.ok(joined.households.includes(ids.shared));
  await db.exec(`insert into public.user_contacts values ('40000000-0000-4000-8000-000000000001', '${ids.carol}')`);
  assert.notEqual((await pullPage(db, ids.carol)).access, joined.access);
});

test("deletes, moves and privacy changes reach every device that held the row", async (t) => {
  const db = await fixture(t);
  const alice = newDevice();
  const bob = newDevice();
  await pull(db, ids.alice, alice);
  await pull(db, ids.bob, bob);
  assert.ok(bob.transactions.has(row.aliceSharedFull));

  // Hard delete.
  await db.exec(`delete from public.expenses where id = '${row.bobSharedFull}'`);
  // Soft delete.
  await db.exec(`update public.expenses set deleted_at = now() where id = '${row.bobContactShared}'`);
  // Alice moves her shared row to her Personal Space.
  await db.exec(`update public.expenses set household_id = null where id = '${row.aliceSharedFull}'`);
  await pull(db, ids.alice, alice);
  await pull(db, ids.bob, bob);
  for (const gone of [row.bobSharedFull, row.bobContactShared]) {
    assert.ok(!alice.transactions.has(gone));
    assert.ok(!bob.transactions.has(gone));
  }
  assert.ok(!bob.transactions.has(row.aliceSharedFull));
  assert.equal(alice.transactions.get(row.aliceSharedFull).household_id, null);

  // Alice shares it again, then restricts it, then opens it up again.
  await db.exec(`update public.expenses set household_id = '${ids.shared}' where id = '${row.aliceSharedFull}'`);
  await pull(db, ids.bob, bob);
  assert.ok(bob.transactions.has(row.aliceSharedFull));
  await db.exec(`update public.expenses set privacy_scope = 'private' where id = '${row.aliceSharedFull}'`);
  await pull(db, ids.bob, bob);
  await pull(db, ids.alice, alice);
  assert.ok(!bob.transactions.has(row.aliceSharedFull));
  assert.ok(alice.transactions.has(row.aliceSharedFull));
  await db.exec(`update public.expenses set privacy_scope = 'full' where id = '${row.aliceSharedFull}'`);
  await pull(db, ids.bob, bob);
  assert.ok(bob.transactions.has(row.aliceSharedFull));

  assert.deepEqual(sorted(alice.transactions.keys()), await visibleIds(db, ids.alice));
  assert.deepEqual(sorted(bob.transactions.keys()), await visibleIds(db, ids.bob));
});

test("an owner change reaches the previous owner", async (t) => {
  const db = await fixture(t);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  await db.exec(`update public.expenses set user_id = '${ids.carol}' where id = '${row.alicePersonal}'`);
  await pull(db, ids.alice, alice);
  assert.ok(!alice.transactions.has(row.alicePersonal));
  const carol = newDevice();
  await pull(db, ids.carol, carol);
  assert.ok(carol.transactions.has(row.alicePersonal));
});

test("a deleted account's rows leave the Space it shared; old notes are pruned", async (t) => {
  const db = await fixture(t);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  assert.ok(alice.transactions.has(row.bobSharedFull));
  // The account row goes first, as in a cascade.
  await db.exec(`
    delete from auth.users where id = '${ids.bob}';
    delete from public.expenses where user_id = '${ids.bob}';
  `);
  await pull(db, ids.alice, alice);
  assert.ok(!alice.transactions.has(row.bobSharedFull));
  const { rows: notes } = await db.query(
    "select user_id, household_id from public.expense_sync_tombstones",
  );
  // Bob's personal rows leave no note: nobody is left to read it.
  assert.ok(notes.length > 0);
  assert.ok(notes.every((note) => note.user_id === null && note.household_id === ids.shared));

  await db.exec("update public.expense_sync_tombstones set recorded_at = now() - interval '91 days'");
  const { rows: [{ pruned }] } = await db.query(
    "select public.prune_mobile_sync_tombstones() as pruned",
  );
  assert.equal(Number(pruned), notes.length);
});

test("a row that names another owner is not the caller's, whatever contact saved it", async (t) => {
  const db = await fixture(t);
  await db.exec(`update public.expenses set user_id = '${ids.carol}' where id = '${row.aliceContactPersonal}'`);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  assert.ok(!alice.transactions.has(row.aliceContactPersonal));
  const carol = newDevice();
  await pull(db, ids.carol, carol);
  assert.ok(carol.transactions.has(row.aliceContactPersonal));
});

test("transfers travel in the same pull, two rows each, and deletes remove both", async (t) => {
  const db = await fixture(t);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  assert.deepEqual(sorted(alice.transfers.keys()), sorted([
    `transfer:${ids.transferPersonal}:in`,
    `transfer:${ids.transferPersonal}:out`,
    `transfer:${ids.transferShared}:in`,
    `transfer:${ids.transferShared}:out`,
  ]));
  const incoming = alice.transfers.get(`transfer:${ids.transferPersonal}:in`);
  assert.equal(incoming.account_id, ids.wallet2);
  assert.equal(incoming.type, "income");
  assert.equal(incoming.analytics_spending_multiplier, 0);

  await db.exec(`
    create or replace function public.record_account_transfer_sync_delete() returns trigger
    language plpgsql as $$ begin
      insert into public.account_transfer_sync_tombstones(id, created_by_user_id, household_id)
      values (old.id, old.created_by_user_id, old.household_id);
      return old;
    end $$;
    create trigger account_transfer_sync_delete after delete on public.account_transfers
    for each row execute function public.record_account_transfer_sync_delete();
    delete from public.account_transfers where id = '${ids.transferPersonal}';
    update public.account_transfers set amount_cents = 999 where id = '${ids.transferShared}';
  `);
  await pull(db, ids.alice, alice);
  assert.deepEqual(sorted(alice.transfers.keys()), sorted([
    `transfer:${ids.transferShared}:in`,
    `transfer:${ids.transferShared}:out`,
  ]));
  assert.equal(alice.transfers.get(`transfer:${ids.transferShared}:in`).amount_cents, 999);
});

test("the digest describes exactly what the device holds after the pull", async (t) => {
  const db = await fixture(t);
  for (const userId of [ids.alice, ids.bob, ids.carol]) {
    const device = newDevice();
    await pull(db, userId, device, { limit: 3 });
    // Something changes, then the device pulls again and asks for the digest.
    await db.exec(`update public.expenses set amount_cents = amount_cents + 1 where user_id = '${userId}'`);
    const { manifest } = await pull(db, userId, device, { limit: 3, verify: true });
    assert.ok(manifest, userId);
    const scopes = new Set([...device.transactions.values()].map((item) => item.household_id ?? null));
    assert.equal(manifest.transactions.length, scopes.size);
    for (const scope of manifest.transactions) {
      assert.deepEqual(
        { count: scope.count, idChecksum: Number(scope.idChecksum), revisionChecksum: Number(scope.revisionChecksum) },
        digest(device.transactions, scope.householdId ?? null),
        `${userId} ${scope.householdId}`,
      );
    }
    for (const scope of manifest.transfers) {
      assert.deepEqual(
        { count: scope.count, idChecksum: Number(scope.idChecksum), revisionChecksum: Number(scope.revisionChecksum) },
        digest(device.transfers, scope.householdId ?? null, (item) => item.id.split(":")[1]),
        `${userId} transfers ${scope.householdId}`,
      );
    }
  }
  // No digest unless asked, and none before the last page.
  assert.equal((await pullPage(db, ids.alice)).manifest, null);
  assert.equal((await pullPage(db, ids.alice, { limit: 1, verify: true })).manifest, null);
});

test("a stale copy with the right ids does not match the digest", async (t) => {
  const db = await fixture(t);
  const device = newDevice();
  await pull(db, ids.alice, device);
  const stale = structuredClone(device);
  stale.transactions = new Map(device.transactions);
  await db.exec(`update public.expenses set amount_cents = 1 where id = '${row.alicePersonal}'`);
  const { manifest } = await pull(db, ids.alice, device, { verify: true });
  const personal = manifest.transactions.find((scope) => scope.householdId == null);
  assert.equal(personal.count, digest(stale.transactions, null).count);
  assert.equal(Number(personal.idChecksum), digest(stale.transactions, null).idChecksum);
  assert.notEqual(Number(personal.revisionChecksum), digest(stale.transactions, null).revisionChecksum);
});

test("the index and rows-by-id reads serve repair and never widen access", async (t) => {
  const db = await fixture(t);
  const device = newDevice();
  await pull(db, ids.bob, device);

  const listed = [];
  let after = null;
  for (;;) {
    const [{ payload }] = await as(
      db,
      ids.bob,
      "select public.mobile_sync_index_v1($1, 'transactions', $2, $3, 2) as payload",
      [ids.bob, ids.shared, after],
    );
    listed.push(...payload.entries);
    if (!payload.hasMore) break;
    after = payload.entries.at(-1)[0];
  }
  const shared = [...device.transactions.values()].filter((item) => item.household_id === ids.shared);
  assert.deepEqual(
    listed.map(([id, revision]) => [id, Number(revision)]),
    shared.map((item) => [item.id, Number(item.sync_revision)]).sort(([a], [b]) => a.localeCompare(b)),
  );

  const [{ payload }] = await as(
    db,
    ids.bob,
    "select public.mobile_sync_rows_v1($1, 'transactions', $2) as payload",
    [ids.bob, [row.aliceSharedFull, row.aliceSharedPrivate, row.alicePersonal, row.carolOtherSpace, row.bobSharedPrivate]],
  );
  assert.deepEqual(sorted(payload.rows.map((item) => item.id)), sorted([row.aliceSharedFull, row.bobSharedPrivate]));

  const [{ transfers }] = await as(
    db,
    ids.carol,
    "select public.mobile_sync_rows_v1($1, 'transfers', $2) as transfers",
    [ids.carol, [ids.transferPersonal, ids.transferShared]],
  );
  assert.deepEqual(transfers.rows, []);

  for (const call of [
    "select public.mobile_sync_pull_v1($1)",
    "select public.mobile_sync_index_v1($1)",
    "select public.mobile_sync_rows_v1($1, 'transactions', '{}')",
  ]) {
    await assert.rejects(as(db, ids.bob, call, [ids.alice]), /Unauthorized/);
  }
});

test("a contact-saved row names its owner; an unowned shared row is still delivered", async (t) => {
  const db = await fixture(t);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  assert.equal(alice.transactions.get(row.aliceContactPersonal).user_id, ids.alice);
  assert.equal(alice.transactions.get(row.bobContactShared).user_id, ids.bob);
  assert.ok(alice.transactions.has(row.orphanShared));
  assert.equal(alice.transactions.get(row.orphanShared).user_id, null);
  const plaid = alice.transactions.get(row.alicePlaid);
  assert.equal(plaid.provider_recurring, true);
  assert.equal(alice.transactions.get(row.alicePersonal).idempotency_key, "mobile:optimistic_1");
});

test("a pull reads the index from the cursor, not the caller's history", async (t) => {
  const db = await fixture(t);
  await db.exec(`
    insert into public.expenses(id, user_id, date, amount_cents, currency, created_at, updated_at)
    select ('10000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
      '${ids.alice}', '2025-01-01', n, 'EUR', now(), now()
    from generate_series(1, 20000) n;
    analyze public.expenses;
  `);
  const device = newDevice();
  await pull(db, ids.alice, device, { limit: 1000 });
  const plan = await db.query(`
    explain (analyze, costs off, timing off, summary off)
    select e.id, e.sync_revision from public.expenses e
    where e.user_id = '${ids.alice}'
      and (e.sync_revision, e.id) > (${device.cursor}::bigint, '${zero}'::uuid)
    order by e.sync_revision, e.id
    limit 501`);
  const text = plan.rows.map((line) => line["QUERY PLAN"]).join("\n");
  assert.match(text, /expenses_sync_user_idx/, text);
  assert.doesNotMatch(text, /Seq Scan|Sort/, text);
  assert.match(text, /rows=0 loops=1/, text);
});

test("a device older than the kept removal notes is told to recover; a new device is not", async (t) => {
  const db = await fixture(t);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  await db.exec(`delete from public.expenses where id = '${row.alicePersonal}'`);
  // Nothing pruned yet: the removal arrives normally.
  const stillKept = await pullPage(db, ids.alice, { cursor: alice.cursor });
  assert.equal(stillKept.resync, undefined);
  assert.ok(stillKept.removedTransactionIds.includes(row.alicePersonal));

  await db.exec("update public.expense_sync_tombstones set recorded_at = now() - interval '91 days'");
  const { rows: [{ pruned }] } = await db.query("select public.prune_mobile_sync_tombstones() as pruned");
  assert.equal(Number(pruned), 1);
  const { rows: [{ through }] } = await db.query(
    "select pruned_through_revision as through from public.mobile_sync_retention",
  );
  assert.ok(Number(through) >= alice.cursor);

  // The device's cursor predates the pruned note.
  const stale = await pullPage(db, ids.alice, { cursor: alice.cursor });
  assert.equal(stale.resync, true);
  assert.equal(stale.transactions, undefined);
  // So does a first sync that does not say when it began: it may hold rows the note named.
  const resuming = await pullPage(db, ids.alice, {
    cursor: 0,
    after: { revision: 0, id: row.alicePersonal },
  });
  assert.equal(resuming.resync, true);
  // A device starting from nothing needs no removals.
  const fresh = await pullPage(db, ids.alice, { cursor: 0 });
  assert.equal(fresh.resync, undefined);
  assert.ok(fresh.transactions.length > 0);
  // Nor does it on any later page: it says when it began.
  const paged = newDevice();
  await pull(db, ids.alice, paged, { limit: 1 });
  assert.deepEqual(sorted(paged.transactions.keys()), await visibleIds(db, ids.alice));
  // A device whose cursor is past every pruned note carries on.
  const later = await pullPage(db, ids.alice, { cursor: Number(through) + 1 });
  assert.equal(later.resync, undefined);
});

test("removals of a deleted account's shared transfers reach the rest of the Space", async (t) => {
  // As in production before this release: notes and transfers cascade from
  // the account, and the old trigger skipped notes for a deleted account.
  const db = await database(t);
  await db.exec(`
    alter table public.account_transfer_sync_tombstones
      alter column created_by_user_id set not null,
      add constraint account_transfer_sync_tombstones_created_by_user_id_fkey
      foreign key (created_by_user_id) references auth.users(id) on delete cascade;
    alter table public.account_transfers
      add foreign key (created_by_user_id) references auth.users(id) on delete cascade;
    create function public.record_account_transfer_sync_delete() returns trigger
    language plpgsql as $$ begin
      if not exists (select 1 from auth.users where id = old.created_by_user_id) then
        return old;
      end if;
      insert into public.account_transfer_sync_tombstones(id, created_by_user_id, household_id)
      values (old.id, old.created_by_user_id, old.household_id);
      return old;
    end $$;
    create trigger account_transfer_sync_delete after delete on public.account_transfers
    for each row execute function public.record_account_transfer_sync_delete();
  `);
  await db.exec(privacy);
  await db.exec(sync);
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  assert.ok(alice.transfers.has(`transfer:${ids.transferShared}:in`));

  // Account deletion: the reset deletes the account's transfers, then the
  // account itself goes.
  await db.exec(`
    delete from public.account_transfers where created_by_user_id = '${ids.bob}';
    delete from auth.users where id = '${ids.bob}';
  `);
  await pull(db, ids.alice, alice);
  assert.ok(!alice.transfers.has(`transfer:${ids.transferShared}:in`));
  assert.ok(!alice.transfers.has(`transfer:${ids.transferShared}:out`));
  // The note was written while the account still existed and outlives it.
  const { rows: notes } = await db.query(
    "select id, household_id from public.account_transfer_sync_tombstones",
  );
  assert.deepEqual(notes, [{ id: ids.transferShared, household_id: ids.shared }]);
  const lateTransfer = uuid(52);
  // A transfer deleted after the account is already gone is still noted.
  await db.exec(`
    insert into public.account_transfers(id, household_id, created_by_user_id, from_account_id, to_account_id, date, amount_cents, currency)
    values ('${lateTransfer}', '${ids.shared}', '${ids.alice}', '${ids.wallet}', '${ids.wallet2}', '2026-11-03', 5, 'EUR');
  `);
  await pull(db, ids.alice, alice);
  await db.exec(`
    alter table public.account_transfers disable trigger all;
    update public.account_transfers set created_by_user_id = '${ids.bob}' where id = '${lateTransfer}';
    alter table public.account_transfers enable trigger all;
    delete from public.account_transfers where id = '${lateTransfer}';
  `);
  await pull(db, ids.alice, alice);
  assert.ok(!alice.transfers.has(`transfer:${lateTransfer}:in`));
});

test("another member's row with no privacy scope is withheld, as the row policy does", async (t) => {
  const db = await fixture(t);
  await db.exec(`update public.expenses set privacy_scope = null where id = '${row.aliceSharedFull}'`);
  const bob = newDevice();
  const { delivered } = await pull(db, ids.bob, bob);
  assert.ok(!bob.transactions.has(row.aliceSharedFull));
  assert.ok(delivered.includes(row.aliceSharedFull));
  const direct = await as(db, ids.bob, "select id from public.expenses where id = $1", [row.aliceSharedFull]);
  assert.deepEqual(direct, []);
  const [{ payload }] = await as(
    db, ids.bob,
    "select public.get_user_transactions_page_v6($1, $2) as payload",
    [ids.bob, ids.shared],
  );
  assert.ok(!payload.items.some((item) => item.id === row.aliceSharedFull));
  // The owner keeps it.
  const alice = newDevice();
  await pull(db, ids.alice, alice);
  assert.ok(alice.transactions.has(row.aliceSharedFull));
});

