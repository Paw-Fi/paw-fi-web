// The release's migrations as one deployment, on a real PostgreSQL server:
// in order, again (a retry after an interruption), with writes in flight,
// and with every total checked before and after. Opt-in like the concurrency
// tests:
//
//   MONEKO_TEST_POSTGRES_BIN=<dir with initdb, pg_ctl, postgres> \
//   MONEKO_TEST_PG_MODULE=<path to the `pg` package directory> \
//   node --test tests/mobile-release-migrations.postgres.test.mjs
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { as, delta, dropLegacyMobileReads, ids, migration, page, prepare } from "./support/mobile-sync-postgres.mjs";
import { filterCases, readSummary, seedHistory } from "./support/transaction-read-cases.mjs";

const binDir = process.env.MONEKO_TEST_POSTGRES_BIN;
const pgModule = process.env.MONEKO_TEST_PG_MODULE;
const skip = !binDir || !pgModule ? "set MONEKO_TEST_POSTGRES_BIN and MONEKO_TEST_PG_MODULE" : false;

// The release, in deployment order. Files that do not exist yet are skipped.
const release = [
  "20261212120000_mobile_read_privacy_parity.sql",
  "20261212121000_normalize_contact_owned_expenses.sql",
  // 20261212122000_settlement_privacy.sql comes here; it needs the
  // settlement schema, so tests/settlement-privacy-postgres.test.mjs applies
  // it (twice) on the real settlement functions instead.
  // 20261212123000_notification_privacy.sql and
  // 20261212123500_authorization_hardening.sql come here; they need the
  // notification, binding, category, chat and subscription objects this schema
  // leaves out, so tests/notification-privacy-postgres.test.mjs and
  // tests/authorization-hardening-postgres.test.mjs apply them (twice) on the
  // real definitions instead.
  "20261212124000_transaction_edit_baselines.sql",
  "20261212130000_mobile_sync_revisions.sql",
  "20261212131000_transaction_read_contract.sql",
];

let pg;
let server;

before(() => {
  if (skip) return;
  pg = createRequire(import.meta.url)(pgModule);
  const root = mkdtempSync(join(tmpdir(), "moneko-pg-"));
  const data = join(root, "data");
  const port = 20000 + Math.floor(Math.random() * 20000);
  execFileSync(join(binDir, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { stdio: "ignore" });
  execFileSync(join(binDir, "pg_ctl"), [
    "-D", data, "-l", join(root, "log"), "-w", "start",
    "-o", `-p ${port} -k ${root} -c listen_addresses=''`,
  ], { stdio: "ignore" });
  server = { root, data, port };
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
  const client = new pg.Client({ host: server.root, port: server.port, user: "postgres", database });
  await client.connect();
  return client;
}

/// Totals that must not move: per Space and currency, how many live
/// transactions and their sums, plus what the summary read answers.
async function totals(client) {
  const { rows } = await client.query(`
    select coalesce(household_id::text, 'personal:' || coalesce(user_id::text, contact_id::text)) as scope,
      upper(currency) as currency, count(*)::int as rows,
      sum(amount_cents)::text as amount,
      sum(amount_cents * analytics_spending_multiplier)::text as spending
    from public.expenses where deleted_at is null
    group by 1, 2 order by 1, 2`);
  const { rows: [{ transfers }] } = await client.query(
    "select count(*)::int as transfers from public.account_transfers",
  );
  return { rows, transfers };
}

async function summaries(client) {
  const db = { exec: (sql) => client.query(sql), query: (sql, params) => client.query(sql, params) };
  const result = {};
  for (const userId of [ids.alice, ids.bob]) {
    for (const name of ["personal, all time", "shared space, all time", "personal, two currencies"]) {
      await client.query(`set test.uid = '${userId}'`);
      result[`${userId} ${name}`] = await readSummary(db, userId, filterCases[name]);
    }
  }
  await client.query("reset test.uid");
  return result;
}

/// What production has before the release: the schema, a seeded history, the
/// summary read and the transfer removal notes as they were.
async function productionBaseline(client) {
  const db = { exec: (sql) => client.query(sql), query: (sql, params) => client.query(sql, params) };
  await prepare(db);
  await seedHistory(db);
  // Production has these before the release.
  const summarySource = await migration("20260815120000_fix_sync_job_enqueue_and_summary_analytics.sql");
  const start = summarySource.indexOf("create or replace function public.get_user_transactions_summary_v2(");
  await client.query(summarySource.slice(start, summarySource.indexOf("\n$$;", start) + 4));
  await client.query(`
    alter table public.account_transfer_sync_tombstones
      alter column created_by_user_id set not null,
      add constraint account_transfer_sync_tombstones_created_by_user_id_fkey
      foreign key (created_by_user_id) references auth.users(id) on delete cascade;
    create function public.record_account_transfer_sync_delete() returns trigger
    language plpgsql as $$ begin
      insert into public.account_transfer_sync_tombstones(id, created_by_user_id, household_id)
      values (old.id, old.created_by_user_id, old.household_id)
      on conflict (id) do update set deleted_at = now();
      return old;
    end $$;
    create trigger account_transfer_sync_delete after delete on public.account_transfers
    for each row execute function public.record_account_transfer_sync_delete();
    grant execute on all functions in schema public to authenticated;
  `);
  // A removal note from before the release, under the old one-per-id key.
  await client.query(`delete from public.account_transfers where id = '${ids.transferPersonal}'`);
  return db;
}

test("the release applies in order, applies again, and keeps every total", { skip }, async () => {
  const client = await connect();
  try {
    await productionBaseline(client);

    const before = await totals(client);
    const summariesBefore = await summaries(client);

    const files = release.filter((name) => existsSync(migrationFixtureURL(name)));
    // The release, then (after the forced update) the cleanup.
    const deploy = async () => {
      for (const name of files) await client.query(await migration(name));
      await client.query(await dropLegacyMobileReads());
    };
    await deploy();
    // A retry of the whole deployment (as after an interruption) succeeds and
    // changes nothing further.
    const afterFirst = await totals(client);
    await deploy();
    const afterRetry = await totals(client);
    assert.deepEqual(afterRetry, afterFirst);

    // Owner normalization moves contact rows to their account's Personal
    // Space; per-Space numbers otherwise never change, and the summaries the
    // apps read are identical.
    const byCurrency = (snapshot) => {
      const sums = {};
      for (const row of snapshot.rows) {
        const key = `${row.scope.startsWith("personal:") ? "personal" : row.scope}|${row.currency}`;
        const entry = sums[key] ??= { rows: 0, amount: 0n, spending: 0n };
        entry.rows += row.rows;
        entry.amount += BigInt(row.amount);
        entry.spending += BigInt(row.spending);
      }
      return sums;
    };
    assert.deepEqual(byCurrency(afterFirst), byCurrency(before));
    assert.equal(afterFirst.transfers, before.transfers);
    assert.deepEqual(await summaries(client), summariesBefore);

    // Every row has a valid revision, and every later write is stamped.
    const { rows: [{ invalid }] } = await client.query(
      "select count(*)::int as invalid from public.expenses where sync_revision is null or sync_revision < 0",
    );
    assert.equal(invalid, 0);
    await client.query(`update public.expenses set amount_cents = amount_cents where user_id = '${ids.alice}'`);
    const { rows: [{ unstamped }] } = await client.query(
      `select count(*)::int as unstamped from public.expenses where user_id = '${ids.alice}' and sync_revision = 0`,
    );
    assert.equal(unstamped, 0);

    // Grants: devices may call the new reads; nobody reaches the internals.
    const { rows: grants } = await client.query(`
      select p.proname, has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
        has_function_privilege('anon', p.oid, 'execute') as anon, p.prosecdef as definer,
        coalesce(array_to_string(p.proconfig, ','), '') as config
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like any (array['mobile_sync_%', 'prune_mobile_sync_%',
        'record_%_sync_%', 'get_user_transactions_page_v6', 'get_user_profile_snapshot_v1',
        'normalize_%', 'set_contact_owned_expense_owner', 'transaction_matches_search',
        'bulk_update_transactions', 'transaction_edit_%'])
      order by 1`);
    const byName = Object.fromEntries(grants.map((row) => [row.proname, row]));
    for (const name of ["mobile_sync_pull_v1", "mobile_sync_index_v1", "mobile_sync_rows_v1",
      "get_user_transactions_page_v6", "get_user_profile_snapshot_v1"]) {
      assert.equal(byName[name].authenticated, true, name);
      assert.equal(byName[name].anon, false, name);
    }
    for (const name of ["mobile_sync_visible_expenses", "mobile_sync_transaction_json", "mobile_sync_epoch",
      "prune_mobile_sync_tombstones", "record_expense_sync_scope_exit", "normalize_contact_owned_expenses",
      "set_contact_owned_expense_owner", "bulk_update_transactions", "transaction_edit_group_stale",
      "transaction_edit_value_same"]) {
      assert.equal(byName[name].authenticated, false, name);
    }
    const definers = grants.filter((row) => row.definer);
    assert.ok(definers.length >= 8);
    for (const row of definers) {
      assert.equal(row.config, 'search_path=""', `${row.proname} pins an empty search_path`);
    }
    // Tables the sync added are closed to clients.
    const { rows: tables } = await client.query(`
      select c.relname, c.relrowsecurity as rls,
        has_table_privilege('authenticated', c.oid, 'select') as readable
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in
        ('expense_sync_tombstones', 'mobile_sync_retention', 'expense_owner_normalization_issues')`);
    assert.equal(tables.length, 3);
    for (const table of tables) {
      assert.equal(table.rls, true, table.relname);
      assert.equal(table.readable, false, table.relname);
    }
  } finally {
    await client.end();
  }
});

/// The SQL statements a rollback block gives as comments ("-- drop ...;").
function commentedStatements(block) {
  const statements = [];
  let current = null;
  for (const line of block.split("\n")) {
    if (current === null && line.startsWith("-- drop ")) current = [];
    if (current === null) continue;
    current.push(line.slice(3));
    if (line.trimEnd().endsWith(";")) {
      statements.push(current.join("\n"));
      current = null;
    }
  }
  return statements;
}

test("rolling back the read contract and the sync revisions keeps older apps' reads", { skip }, async () => {
  const admin = await connect();
  await admin.query("create database rollback_check");
  await admin.end();
  const client = await connect("rollback_check");
  try {
    const db = await productionBaseline(client);
    // Rollback happens before the final drop migration, which runs only
    // after the forced update.
    const applied = release.filter((name) => existsSync(migrationFixtureURL(name)));
    for (const name of applied) await client.query(await migration(name));

    // What an app from before the release reads, with its own calls.
    const oldReads = async () => {
      const result = {};
      for (const userId of [ids.alice, ids.bob]) {
        result[`${userId} page personal`] = (await page(db, userId, null)).map((item) => item.id).sort();
        result[`${userId} page shared`] = (await page(db, userId, ids.shared)).map((item) => item.id).sort();
        result[`${userId} delta`] = (await delta(db, "v6", userId)).transactions.map((item) => item.id).sort();
        const [{ payload }] = await as(db, userId,
          "select public.get_mobile_transfer_delta_v1($1) as payload", [userId]);
        result[`${userId} transfers`] = JSON.stringify(payload.items ?? payload);
      }
      return result;
    };
    const readsBefore = await oldReads();
    const summariesBefore = await summaries(client);

    const script = readFileSync(new URL("../supabase/scripts/mobile_sync_rollback.sql", import.meta.url), "utf8");
    const block = (n) => script.slice(script.indexOf(`\n-- ${n}. `), script.indexOf(`\n-- ${n + 1}. `));

    // Block 3, steps a, b and c as written.
    const [dropPage, ...dropHelpers] = commentedStatements(block(3));
    assert.match(dropPage, /get_user_transactions_page_v6\([^)]*text, boolean\)/);
    await client.query(dropPage);
    const saveKey = (await migration("20261210130000_transaction_save_key_read_payloads.sql")).split("\n");
    assert.match(saveKey[57], /^create or replace function public\.get_user_transactions_page_v6\(/);
    assert.match(saveKey[92], /to authenticated;$/);
    await client.query(saveKey.slice(57, 93).join("\n"));
    const summarySource = await migration("20260815120000_fix_sync_job_enqueue_and_summary_analytics.sql");
    const start = summarySource.indexOf("create or replace function public.get_user_transactions_summary_v2(");
    await client.query(summarySource.slice(start, summarySource.indexOf("\n$$;", start) + 4));
    assert.equal(dropHelpers.length, 2);
    for (const statement of dropHelpers) await client.query(statement);

    // Block 4 as written, with pg_cron's unschedule.
    await client.query("create function cron.unschedule(text) returns boolean language sql as 'select true'");
    const four = block(4);
    await client.query(four.slice(four.indexOf("\nbegin;"), four.indexOf("\ncommit;") + "\ncommit;".length));

    assert.deepEqual(await oldReads(), readsBefore);
    assert.deepEqual(await summaries(client), summariesBefore);
    const { rows: leftovers } = await client.query(`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and column_name = 'sync_revision'`);
    assert.deepEqual(leftovers, []);

    // Writes keep working, transfer removal notes included.
    await client.query(`update public.expenses set amount_cents = amount_cents + 1 where user_id = '${ids.alice}'`);
    await client.query("delete from public.expenses where id = (select id from public.expenses limit 1)");
    await client.query("delete from public.account_transfers where id = (select id from public.account_transfers limit 1)");
  } finally {
    await client.end();
  }
});
