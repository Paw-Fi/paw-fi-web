// Mobile sync under real concurrency: several connections to a real
// PostgreSQL server writing while devices pull. PGlite has one connection and
// cannot interleave transactions, so these tests need a server:
//
//   MONEKO_TEST_POSTGRES_BIN=<dir with initdb, pg_ctl, postgres> \
//   MONEKO_TEST_PG_MODULE=<path to the `pg` package directory> \
//   node --test tests/mobile-sync-concurrency.postgres.test.mjs
//
// Without both variables the tests are skipped. A throwaway cluster is
// created in a temporary directory and removed afterwards.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ids, migration, prepare, row, uuid } from "./support/mobile-sync-postgres.mjs";

const binDir = process.env.MONEKO_TEST_POSTGRES_BIN;
const pgModule = process.env.MONEKO_TEST_PG_MODULE;
const skip = !binDir || !pgModule ? "set MONEKO_TEST_POSTGRES_BIN and MONEKO_TEST_PG_MODULE" : false;

const privacy = await migration("20261211120000_mobile_read_privacy_parity.sql");
const sync = await migration("20261211130000_mobile_sync_revisions.sql");
const prebuild = await (await import("node:fs/promises")).readFile(
  new URL("../supabase/scripts/mobile_sync_prebuild_indexes.sql", import.meta.url),
  "utf8",
);

let pg;
let server;
let databases = 0;

before(async () => {
  if (skip) return;
  pg = createRequire(import.meta.url)(pgModule);
  const root = mkdtempSync(join(tmpdir(), "moneko-pg-"));
  const data = join(root, "data");
  const port = 20000 + Math.floor(Math.random() * 20000);
  execFileSync(join(binDir, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8"], {
    stdio: "ignore",
  });
  execFileSync(join(binDir, "pg_ctl"), [
    "-D", data, "-l", join(root, "log"), "-w", "start",
    "-o", `-p ${port} -k ${root} -c listen_addresses='' -c max_connections=60`,
  ], { stdio: "ignore" });
  server = { root, data, port, host: root };
});

after(() => {
  if (!server) return;
  try {
    execFileSync(join(binDir, "pg_ctl"), ["-D", server.data, "-m", "immediate", "stop"], { stdio: "ignore" });
  } finally {
    rmSync(server.root, { recursive: true, force: true });
  }
});

async function connect(database = "postgres") {
  const client = new pg.Client({ host: server.host, port: server.port, user: "postgres", database });
  await client.connect();
  return client;
}

const adapter = (client) => ({
  exec: (sql) => client.query(sql),
  query: (sql, params) => client.query(sql, params),
});

/// A new database with the fixture and, unless told otherwise, the sync
/// migrations. Returns a connection factory for it.
async function fresh(t, { withSync = true } = {}) {
  const name = `sync_${process.pid}_${++databases}`;
  const admin = await connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const clients = [];
  const open = async () => {
    const client = await connect(name);
    clients.push(client);
    return client;
  };
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.end()));
  });
  const setup = await open();
  // Roles are cluster-wide; create them once.
  await setup.query(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role anon; create role authenticated; create role service_role;
      end if;
    end $$;
  `);
  const db = adapter(setup);
  const original = db.exec;
  db.exec = (sql) => original(sql.replace("create role anon; create role authenticated; create role service_role;", ""));
  await prepare(db);
  await setup.query(privacy);
  // As in production since 20261001121000.
  await setup.query(`
    create or replace function public.record_account_transfer_sync_delete() returns trigger
    language plpgsql as $$ begin
      insert into public.account_transfer_sync_tombstones(id, created_by_user_id, household_id)
      values (old.id, old.created_by_user_id, old.household_id)
      on conflict (id) do update set deleted_at = now();
      return old;
    end $$;
    create trigger account_transfer_sync_delete after delete on public.account_transfers
    for each row execute function public.record_account_transfer_sync_delete();
  `);
  if (withSync) await setup.query(sync);
  return { open, admin: setup };
}

/// A device: a connection acting as one account, and what it stores.
async function device(open, userId) {
  const client = await open();
  await client.query(`set test.uid = '${userId}'; set role authenticated;`);
  return { client, userId, cursor: 0, resume: null, transactions: new Map(), transfers: new Map() };
}

async function pullPage(dev, { after = null, limit = 500, verify = false } = {}) {
  const { rows: [{ payload }] } = await dev.client.query(
    "select public.mobile_sync_pull_v1($1, $2, $3, $4, $5, $6) as payload",
    [dev.userId, dev.cursor, after?.revision ?? null, after?.id ?? null, limit, verify],
  );
  return payload;
}

/// What the app does: page from the cursor (or where it stopped), apply each
/// page, and move the cursor to the first page's horizon at the end. With
/// [stopAfter] the pull is interrupted and resumes on the next call.
async function pull(dev, { limit = 500, verify = false, stopAfter = Infinity } = {}) {
  let after = dev.resume ? { revision: dev.resume.revision, id: dev.resume.id } : null;
  let horizon = dev.resume?.horizon ?? null;
  let last;
  for (let pages = 0; ; pages++) {
    if (pages >= stopAfter) return { finished: false };
    last = await pullPage(dev, { after, limit, verify });
    if (last.resync) return { resync: true };
    horizon ??= Number(last.horizon);
    for (const item of last.transactions) dev.transactions.set(item.id, item);
    for (const id of last.removedTransactionIds) dev.transactions.delete(id);
    for (const item of last.transfers) dev.transfers.set(item.id, item);
    for (const id of last.removedTransferIds) {
      dev.transfers.delete(`transfer:${id}:in`);
      dev.transfers.delete(`transfer:${id}:out`);
    }
    if (!last.hasMore) break;
    after = last.next;
    dev.resume = { horizon, revision: after.revision, id: after.id };
  }
  dev.resume = null;
  dev.cursor = Math.max(dev.cursor, horizon);
  return { finished: true, manifest: last.manifest, delivered: last.transactions.length };
}

/// What the database says the account may hold right now.
async function truth(admin, userId) {
  const { rows: expenses } = await admin.query(
    `select e.id::text as id, e.sync_revision::text as revision, e.amount_cents::text as amount,
       e.household_id::text as household
     from public.expenses e
     where e.id in (select id from public.mobile_sync_visible_expenses($1))`,
    [userId],
  );
  const { rows: transfers } = await admin.query(
    `select t.id::text as id, t.sync_revision::text as revision, t.amount_cents::text as amount
     from public.account_transfers t
     where t.id in (select id from public.mobile_sync_visible_transfers($1))`,
    [userId],
  );
  return {
    transactions: Object.fromEntries(expenses.map((e) => [e.id, `${e.revision}/${e.amount}/${e.household}`])),
    transfers: Object.fromEntries(transfers.map((t) => [t.id, `${t.revision}/${t.amount}`])),
  };
}

function held(dev) {
  const transfers = {};
  for (const item of dev.transfers.values()) {
    transfers[item.id.split(":")[1]] = `${item.sync_revision}/${item.amount_cents}`;
  }
  return {
    transactions: Object.fromEntries([...dev.transactions.values()].map(
      (item) => [item.id, `${item.sync_revision}/${item.amount_cents}/${item.household_id}`],
    )),
    transfers,
  };
}

const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));

async function amountOf(dev, id) {
  return dev.transactions.get(id)?.amount_cents;
}

test("a write that commits after a later write is still delivered", { skip }, async (t) => {
  const { open, admin } = await fresh(t);
  const alice = await device(open, ids.alice);
  await pull(alice);

  const early = await open();
  const late = await open();
  // The early transaction takes the lower id but commits last.
  await early.query("begin");
  await early.query(`update public.expenses set amount_cents = 1111 where id = '${row.alicePersonal}'`);
  await late.query("begin");
  await late.query(`update public.expenses set amount_cents = 2222 where id = '${row.aliceSharedFull}'`);
  const [{ x: earlyId }] = (await early.query("select pg_current_xact_id()::text as x")).rows;
  const [{ x: lateId }] = (await late.query("select pg_current_xact_id()::text as x")).rows;
  assert.ok(BigInt(earlyId) < BigInt(lateId));
  await late.query("commit");

  await pull(alice);
  assert.equal(await amountOf(alice, row.aliceSharedFull), 2222);
  assert.notEqual(await amountOf(alice, row.alicePersonal), 1111);
  // The cursor stopped at the transaction still in progress.
  assert.ok(alice.cursor <= Number(earlyId));

  await early.query("commit");
  await pull(alice);
  assert.equal(await amountOf(alice, row.alicePersonal), 1111);
  assert.deepEqual(sorted(held(alice).transactions), sorted((await truth(admin, ids.alice)).transactions));
});

test("a rolled-back write leaves nothing behind and the cursor moves on", { skip }, async (t) => {
  const { open, admin } = await fresh(t);
  const alice = await device(open, ids.alice);
  await pull(alice);
  const writer = await open();
  await writer.query("begin");
  await writer.query(`update public.expenses set amount_cents = 9 where id = '${row.alicePersonal}'`);
  await writer.query(`delete from public.expenses where id = '${row.aliceSharedFull}'`);
  const held_back = (await pull(alice), alice.cursor);
  await writer.query("rollback");
  await admin.query(`update public.expenses set amount_cents = 10 where id = '${row.bobSharedFull}'`);
  await pull(alice);
  assert.ok(alice.cursor > held_back);
  assert.notEqual(await amountOf(alice, row.alicePersonal), 9);
  assert.ok(alice.transactions.has(row.aliceSharedFull));
  assert.deepEqual(sorted(held(alice).transactions), sorted((await truth(admin, ids.alice)).transactions));
});

test("a long-running transaction holds the cursor back without losing anything", { skip }, async (t) => {
  const { open, admin } = await fresh(t);
  const alice = await device(open, ids.alice);
  await pull(alice);
  const long = await open();
  await long.query("begin");
  const [{ x: longId }] = (await long.query("select pg_current_xact_id()::text as x")).rows;
  for (let n = 1; n <= 5; n++) {
    await admin.query(`update public.expenses set amount_cents = ${n} where id = '${row.alicePersonal}'`);
    await pull(alice);
    assert.equal(await amountOf(alice, row.alicePersonal), n);
    assert.ok(alice.cursor <= Number(longId));
  }
  // Pulls repeat what is above the held-back cursor instead of skipping it.
  const repeat = await pullPage(alice);
  assert.ok(repeat.transactions.some((item) => item.id === row.alicePersonal));
  await long.query("commit");
  await pull(alice);
  assert.ok(alice.cursor > Number(longId));
  const quiet = await pullPage(alice);
  assert.deepEqual(quiet.transactions, []);
  assert.deepEqual(sorted(held(alice).transactions), sorted((await truth(admin, ids.alice)).transactions));
});

test("changes between the pages of one pull are never lost", { skip }, async (t) => {
  const { open, admin } = await fresh(t);
  const alice = await device(open, ids.alice);
  const writer = await open();
  // Page by page, with writes in between that touch rows already delivered,
  // rows not yet delivered, deletes and moves.
  let after = null;
  let horizon = null;
  const changes = [
    `update public.expenses set amount_cents = 501 where id = '${row.alicePersonal}'`,
    `delete from public.expenses where id = '${row.aliceSharedFull}'`,
    `update public.expenses set household_id = '${ids.shared}' where id = '${row.alicePlaid}'`,
    `update public.expenses set privacy_scope = 'private' where id = '${row.bobSharedFull}'`,
    `insert into public.expenses(id, user_id, date, amount_cents, currency, created_at)
       values ('${uuid(800)}', '${ids.alice}', '2026-11-05', 77, 'EUR', now())`,
    `delete from public.account_transfers where id = '${ids.transferShared}'`,
  ];
  for (let page = 0; ; page++) {
    const reply = await pullPage(alice, { after, limit: 2 });
    horizon ??= Number(reply.horizon);
    for (const item of reply.transactions) alice.transactions.set(item.id, item);
    for (const id of reply.removedTransactionIds) alice.transactions.delete(id);
    for (const item of reply.transfers) alice.transfers.set(item.id, item);
    for (const id of reply.removedTransferIds) {
      alice.transfers.delete(`transfer:${id}:in`);
      alice.transfers.delete(`transfer:${id}:out`);
    }
    if (changes[page]) await writer.query(changes[page]);
    if (!reply.hasMore) break;
    after = reply.next;
  }
  alice.cursor = horizon;
  await pull(alice);
  assert.deepEqual(sorted(held(alice).transactions), sorted((await truth(admin, ids.alice)).transactions));
  assert.deepEqual(sorted(held(alice).transfers), sorted((await truth(admin, ids.alice)).transfers));
});

test("activating the sync while writes are in flight leaves no row behind", { skip }, async (t) => {
  const { open, admin } = await fresh(t, { withSync: false });
  const writer = await open();
  const migrator = await open();
  const later = await open();
  await writer.query("begin");
  await writer.query(`update public.expenses set amount_cents = 4321 where id = '${row.alicePersonal}'`);
  // A transaction that starts now and writes only after the migration.
  await later.query("begin");
  await later.query("select 1");
  const migrating = migrator.query(sync);
  // The migration waits for the open write.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const { rows: waiting } = await admin.query(
    "select count(*)::int as n from pg_locks where not granted",
  );
  assert.ok(waiting[0].n > 0);
  await writer.query("commit");
  await migrating;
  await later.query(`update public.expenses set amount_cents = 8765 where id = '${row.aliceSharedFull}'`);
  await later.query("commit");

  const { rows: [{ n: unstamped }] } = await admin.query(
    `select count(*)::int as n from public.expenses where id = '${row.aliceSharedFull}' and sync_revision = 0`,
  );
  assert.equal(unstamped, 0);
  const alice = await device(open, ids.alice);
  await pull(alice, { limit: 3 });
  assert.equal(await amountOf(alice, row.alicePersonal), 4321);
  assert.equal(await amountOf(alice, row.aliceSharedFull), 8765);
  assert.deepEqual(sorted(held(alice).transactions), sorted((await truth(admin, ids.alice)).transactions));
});

test("indexes can be prebuilt online while writes continue", { skip }, async (t) => {
  const { open, admin } = await fresh(t, { withSync: false });
  const writer = await open();
  let writing = true;
  let writes = 0;
  const load = (async () => {
    while (writing) {
      await writer.query(`update public.expenses set amount_cents = amount_cents + 1 where id = '${row.alicePersonal}'`);
      writes++;
    }
  })();
  // Each statement on its own, outside a transaction, as the script says.
  const statements = prebuild
    .split(/;\s*\n/)
    .map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
  for (const statement of statements) await admin.query(statement);
  await admin.query(sync);
  writing = false;
  await load;
  assert.ok(writes > 0);
  const { rows } = await admin.query(`
    select c.relname, i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relname like '%sync%idx'`);
  assert.ok(rows.length >= 9);
  assert.ok(rows.every((index) => index.indisvalid), JSON.stringify(rows));
  const alice = await device(open, ids.alice);
  await pull(alice);
  assert.deepEqual(sorted(held(alice).transactions), sorted((await truth(admin, ids.alice)).transactions));
});

test("pruning during a paged pull makes the next page ask for recovery", { skip }, async (t) => {
  const { open, admin } = await fresh(t);
  const alice = await device(open, ids.alice);
  await pull(alice);
  await admin.query(`
    delete from public.expenses where id = '${row.aliceSharedFull}';
    update public.expenses set amount_cents = amount_cents + 1 where user_id = '${ids.alice}';
    update public.expense_sync_tombstones set recorded_at = now() - interval '91 days';
  `);
  const first = await pullPage(alice, { limit: 1 });
  assert.equal(first.resync, undefined);
  assert.equal(first.hasMore, true);
  await admin.query("select public.prune_mobile_sync_tombstones()");
  const second = await pullPage(alice, { after: first.next, limit: 1 });
  assert.equal(second.resync, true);
});

test("random concurrent writes and interrupted pulls end exactly equal to the database", { skip }, async (t) => {
  const { open, admin } = await fresh(t);
  const owners = [ids.alice, ids.bob, ids.carol];
  const pool = Array.from({ length: 40 }, (_, n) => uuid(1000 + n));
  const transferPool = Array.from({ length: 8 }, (_, n) => uuid(2000 + n));
  let seed = 7;
  const random = (modulus) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor(seed / 65536) % modulus;
  };
  const pick = (values) => values[random(values.length)];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const operations = [
    () => `insert into public.expenses(id, user_id, household_id, privacy_scope, date, amount_cents, currency, created_at)
           values ('${pick(pool)}', '${pick(owners)}', ${pick(["null", `'${ids.shared}'`])},
             '${pick(["full", "full", "private", "balances_only"])}', '2026-11-01', ${random(9999)}, 'EUR', now())
           on conflict (id) do nothing`,
    () => `update public.expenses set amount_cents = ${random(9999)} where id = '${pick(pool)}'`,
    () => `update public.expenses set deleted_at = case when deleted_at is null then now() end where id = '${pick(pool)}'`,
    () => `delete from public.expenses where id = '${pick(pool)}'`,
    () => `update public.expenses set household_id = ${pick(["null", `'${ids.shared}'`, `'${ids.otherSpace}'`])} where id = '${pick(pool)}'`,
    () => `update public.expenses set privacy_scope = '${pick(["full", "private", "balances_only"])}' where id = '${pick(pool)}'`,
    () => `update public.expenses set user_id = '${pick(owners)}' where id = '${pick(pool)}'`,
    () => `insert into public.account_transfers(id, household_id, created_by_user_id, from_account_id, to_account_id, date, amount_cents, currency)
           values ('${pick(transferPool)}', ${pick(["null", `'${ids.shared}'`])}, '${pick(owners)}', '${ids.wallet}', '${ids.wallet2}', '2026-11-01', ${random(999)}, 'EUR')
           on conflict (id) do nothing`,
    () => `update public.account_transfers set amount_cents = ${random(999)} where id = '${pick(transferPool)}'`,
    () => `delete from public.account_transfers where id = '${pick(transferPool)}'`,
    () => `update public.account_transfers set household_id = ${pick(["null", `'${ids.shared}'`])},
             created_by_user_id = '${pick(owners)}' where id = '${pick(transferPool)}'`,
  ];
  const writers = await Promise.all([open(), open(), open(), open(), open()]);
  let running = true;
  let committed = 0;
  let rolledBack = 0;
  const work = writers.map(async (writer) => {
    while (running) {
      try {
        await writer.query("begin");
        for (let n = 1 + random(3); n > 0; n--) {
          await writer.query(pick(operations)());
          // Hold the transaction open so others commit around it.
          if (random(3) === 0) await sleep(random(8));
        }
        if (random(7) === 0) {
          await writer.query("rollback");
          rolledBack++;
        } else {
          await writer.query("commit");
          committed++;
        }
      } catch {
        // Deadlocks between random writers are expected; start again.
        await writer.query("rollback").catch(() => {});
      }
    }
  });

  const devices = [await device(open, ids.alice), await device(open, ids.bob), await device(open, ids.carol)];
  const started = Date.now();
  let pulls = 0;
  while (Date.now() - started < 6000) {
    for (const dev of devices) {
      const interrupted = random(4) === 0;
      await pull(dev, { limit: 1 + random(5), verify: random(3) === 0, stopAfter: interrupted ? 1 + random(3) : Infinity });
      pulls++;
    }
  }
  running = false;
  await Promise.all(work);
  assert.ok(committed > 100, `only ${committed} commits`);
  assert.ok(rolledBack > 0);

  for (const dev of devices) {
    // Settle: finish any interrupted pull, then pull until nothing changes.
    for (let n = 0; n < 3; n++) await pull(dev, { limit: 7 });
    const expected = await truth(admin, dev.userId);
    assert.deepEqual(sorted(held(dev).transactions), sorted(expected.transactions), dev.userId);
    assert.deepEqual(sorted(held(dev).transfers), sorted(expected.transfers), dev.userId);
    // The digest the device would compare against agrees.
    const { manifest } = await pull(dev, { verify: true });
    const personal = manifest.transactions.find((scope) => scope.householdId == null);
    const personalHeld = [...dev.transactions.values()].filter((item) => item.household_id == null);
    assert.equal(personal?.count ?? 0, personalHeld.length, dev.userId);
  }
  t.diagnostic(`${committed} commits, ${rolledBack} rollbacks, ${pulls} pulls`);
});
