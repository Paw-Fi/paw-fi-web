// Batch edits (bulk_update_transactions): a late edit never undoes a newer
// confirmed change, and a batch never reaches another member's private
// transaction. Runs the previous production definition first, then
// 20261212124000_transaction_edit_baselines.sql, on PGlite.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (name) => readFile(migrationFixtureURL(name), "utf8");
const previousAsWritten = await read("20260923150000_fix_bulk_transaction_update_scope.sql");
// The previous scope rules with only the broken return corrected, to show
// what the new scope changes.
const previous = previousAsWritten.replace(
  "return query select unnest(v_updated_rows);",
  "return query select * from unnest(v_updated_rows);",
);
assert.notEqual(previous, previousAsWritten);
const release = await read("20261212124000_transaction_edit_baselines.sql");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ALICE, BOB] = [id(1), id(2)];
const HOME = id(100);
const MERCHANT = id(200);
const [ALICE_FULL, ALICE_PRIVATE, BOB_FULL, BOB_PRIVATE, BOB_UNSCOPED] = [11, 12, 13, 14, 15].map(id);

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create type public.privacy_scope as enum ('private', 'balances_only', 'full');
    create table public.households(id uuid primary key, is_portfolio boolean not null default false);
    create table public.household_members(household_id uuid, user_id uuid);
    create table public.expenses(
      id uuid primary key, user_id uuid, contact_id uuid, household_id uuid,
      date date not null, amount_cents bigint not null, currency text, category text,
      raw_text text, merchant text, merchant_id uuid, merchant_structured_name text,
      receipt_image_url text, is_recurring boolean default false, recurrence_rule jsonb,
      source text, account_id uuid, type text default 'expense',
      privacy_scope public.privacy_scope default 'full',
      created_at timestamptz not null default now(), updated_at timestamptz, deleted_at timestamptz);
    create table public.descriptor_calls(merchant_id uuid, descriptor text);
    create function public.record_confirmed_merchant_descriptor(uuid, uuid, text, boolean)
    returns void language sql as $$ insert into public.descriptor_calls values ($2, $3) $$;
    insert into public.households values ('${HOME}', false);
    insert into public.household_members values ('${HOME}', '${ALICE}'), ('${HOME}', '${BOB}');
    insert into public.expenses
      (id, user_id, household_id, date, amount_cents, currency, category, merchant, raw_text, privacy_scope)
    values
      ('${ALICE_FULL}', '${ALICE}', '${HOME}', '2026-11-02', 1200, 'MYR', 'snacks', 'Kedai Runcit', 'keropok', 'full'),
      ('${ALICE_PRIVATE}', '${ALICE}', '${HOME}', '2026-11-03', 3000, 'MYR', 'health', 'Klinik', 'private visit', 'private'),
      ('${BOB_FULL}', '${BOB}', '${HOME}', '2026-11-04', 800, 'MYR', 'snacks', 'Kedai Runcit', null, 'full'),
      ('${BOB_PRIVATE}', '${BOB}', '${HOME}', '2026-11-05', 5000, 'MYR', 'gifts', 'Florist', 'secret', 'private'),
      ('${BOB_UNSCOPED}', '${BOB}', '${HOME}', '2026-11-06', 700, 'MYR', 'snacks', null, null, null);
  `);
  return db;
}

const batch = (db, actor, ids, updates, extra = {}) =>
  db.query(
    `select * from public.bulk_update_transactions(
       p_actor_user_id => $1, p_transaction_ids => $2::uuid[], p_household_id => $3,
       p_currencies => null, p_updates => $4::jsonb
       ${extra.descriptors ? ", p_descriptors_by_id => $5::jsonb" : ""}
       ${extra.baselines ? `, p_baselines_by_id => $${extra.descriptors ? 6 : 5}::jsonb` : ""})`,
    [
      actor,
      ids,
      HOME,
      JSON.stringify(updates),
      ...(extra.descriptors ? [JSON.stringify(extra.descriptors)] : []),
      ...(extra.baselines ? [JSON.stringify(extra.baselines)] : []),
    ],
  );

const rowOf = async (db, rowId) =>
  (await db.query("select * from public.expenses where id = $1", [rowId])).rows[0];

test("before: the production definition fails on every call", async (t) => {
  const db = await database(t);
  await db.exec(previousAsWritten);
  await assert.rejects(
    batch(db, ALICE, [ALICE_FULL], { category: "groceries" }),
    /structure of query does not match function result type/,
  );
  assert.equal((await rowOf(db, ALICE_FULL)).category, "snacks");
});

test("before: a member can batch-edit another member's private transaction", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  const { rows } = await batch(db, ALICE, [BOB_PRIVATE], { category: "groceries" });
  assert.equal(rows.length, 1);
  assert.equal((await rowOf(db, BOB_PRIVATE)).category, "groceries");
});

test("after: another member's private transaction is out of scope and nothing is written", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  for (const ids of [[BOB_PRIVATE], [BOB_FULL, BOB_PRIVATE], [BOB_UNSCOPED]]) {
    await assert.rejects(
      batch(db, ALICE, ids, { category: "groceries" }),
      /outside the requested scope/,
    );
  }
  assert.equal((await rowOf(db, BOB_PRIVATE)).category, "gifts");
  assert.equal((await rowOf(db, BOB_FULL)).category, "snacks");
  // Full rows of any member and the actor's own private rows stay editable.
  const { rows } = await batch(db, ALICE, [ALICE_FULL, ALICE_PRIVATE, BOB_FULL], { category: "groceries" });
  assert.deepEqual(rows.map((row) => row.category), ["groceries", "groceries", "groceries"]);
});

test("after: without baselines the batch behaves as before, including the old call shape", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  await db.query("update public.expenses set category = 'drinks' where id = $1", [BOB_FULL]);
  const { rows } = await batch(db, ALICE, [ALICE_FULL, BOB_FULL], { category: "groceries" });
  assert.deepEqual(rows.map((row) => row.category).sort(), ["groceries", "groceries"]);
});

test("after: a group someone changed after the baseline keeps its stored value", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  // Another device recategorized Bob's row and changed Alice's amount after
  // this device queued its batch.
  await db.query("update public.expenses set category = 'drinks' where id = $1", [BOB_FULL]);
  await db.query("update public.expenses set amount_cents = 1500 where id = $1", [ALICE_FULL]);
  const { rows } = await batch(
    db,
    ALICE,
    [ALICE_FULL, BOB_FULL],
    { category: "groceries", merchant: "Pasar Malam", merchant_id: MERCHANT },
    {
      descriptors: { [ALICE_FULL]: "KEDAI RUNCIT 01", [BOB_FULL]: "KEDAI RUNCIT 02" },
      baselines: {
        [ALICE_FULL]: { category: "snacks", merchant: "Kedai Runcit", merchant_id: null },
        [BOB_FULL]: { category: "snacks", merchant: "Pasar Malam", merchant_id: MERCHANT },
      },
    },
  );
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.equal(byId[ALICE_FULL].category, "groceries", "nobody else changed Alice's category");
  assert.equal(byId[ALICE_FULL].merchant, "Pasar Malam");
  assert.equal(Number(byId[ALICE_FULL].amount_cents), 1500, "a group the batch does not touch is never written");
  assert.equal(byId[BOB_FULL].category, "drinks", "the newer category stays");
  // Bob's baseline already names the new merchant, which the row does not
  // hold: someone changed it since, so it stays as stored too.
  assert.equal(byId[BOB_FULL].merchant, "Kedai Runcit");
  // Only the row that took the merchant teaches its descriptor.
  assert.deepEqual((await db.query("select * from public.descriptor_calls")).rows, [
    { merchant_id: MERCHANT, descriptor: "KEDAI RUNCIT 01" },
  ]);
});

test("after: a replay of a batch that already applied changes nothing and is not a conflict", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  const updates = { category: "groceries", date: "2026-11-20" };
  const baselines = {
    [ALICE_FULL]: { category: "snacks", date: "2026-11-02" },
    [BOB_FULL]: { category: "snacks", date: "2026-11-04" },
  };
  await batch(db, ALICE, [ALICE_FULL, BOB_FULL], updates, { baselines });
  const again = await batch(db, ALICE, [ALICE_FULL, BOB_FULL], updates, { baselines });
  for (const row of again.rows) {
    assert.equal(row.category, "groceries");
    assert.equal(row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10), "2026-11-20");
  }
});

test("after: formatting differences are not changes", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  const { rows } = await batch(
    db,
    ALICE,
    [ALICE_FULL],
    { category: "groceries", raw_text: "new note", currency: "MYR", amount_cents: 999 },
    { baselines: { [ALICE_FULL]: { category: " Snacks ", raw_text: " keropok ", currency: "myr", amount_cents: "1200" } } },
  );
  assert.equal(rows[0].category, "groceries");
  assert.equal(rows[0].raw_text, "new note");
  assert.equal(Number(rows[0].amount_cents), 999);
});

test("after: a batch never moves transactions into a space the actor does not belong to", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  const [AWAY, OTHER] = [id(101), id(102)];
  await db.exec(`
    insert into public.households values ('${AWAY}', false), ('${OTHER}', false);
    insert into public.household_members values ('${AWAY}', '${BOB}'), ('${OTHER}', '${ALICE}');
  `);
  const before = await rowOf(db, ALICE_FULL);
  await assert.rejects(
    batch(db, ALICE, [ALICE_FULL], { household_id: AWAY, account_id: null }),
    /permission to move transactions to this space/,
  );
  assert.deepEqual(await rowOf(db, ALICE_FULL), before);
  // A Space the actor belongs to, or personal, is still a valid target.
  await batch(db, ALICE, [ALICE_FULL], { household_id: OTHER, account_id: null });
  assert.equal((await rowOf(db, ALICE_FULL)).household_id, OTHER);
});

test("the migration can be applied again", async (t) => {
  const db = await database(t);
  await db.exec(previous);
  await db.exec(release);
  await db.exec(release);
  const { rows } = await db.query(
    "select count(*)::int as n from pg_proc where proname = 'bulk_update_transactions'",
  );
  assert.equal(rows[0].n, 1, "one signature, so named calls are never ambiguous");
  const { rows: [{ service }] } = await db.query(`
    select has_function_privilege('service_role', p.oid, 'execute') as service
    from pg_proc p where p.proname = 'bulk_update_transactions'`);
  assert.equal(service, true, "update-transactions-batch calls it with the service role");
  const { rows: grants } = await db.query(`
    select has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
           has_function_privilege('anon', p.oid, 'execute') as anon,
           coalesce(array_to_string(p.proconfig, ','), '') as config
    from pg_proc p where p.proname in
      ('bulk_update_transactions', 'transaction_edit_group_stale', 'transaction_edit_value_same')`);
  assert.equal(grants.length, 3);
  for (const grant of grants) {
    assert.equal(grant.authenticated, false);
    assert.equal(grant.anon, false);
    assert.equal(grant.config, 'search_path=""');
  }
});
