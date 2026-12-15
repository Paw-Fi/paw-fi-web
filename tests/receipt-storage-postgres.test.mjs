// Receipt storage policies (20251107_fix_receipt_storage_policies, then
// 20261212150000_receipt_reads_own_folder) on PGlite with Supabase's
// storage.foldername.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (name) => readFile(migrationFixtureURL(name), "utf8");
const previous = await read("20251107_fix_receipt_storage_policies.sql");
const release = await read("20261212150000_receipt_reads_own_folder.sql");
const [ALICE, BOB] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role authenticated; create role service_role bypassrls;
    create schema auth; create schema storage;
    create function auth.uid() returns uuid language sql stable
      as $$ select nullif(current_setting('test.actor', true), '')::uuid $$;
    create table storage.objects(bucket_id text, name text);
    -- As in Supabase storage.
    create function storage.foldername(name text) returns text[] language plpgsql as $$
    declare _parts text[];
    begin
      select string_to_array(name, '/') into _parts;
      return _parts[1:array_length(_parts, 1) - 1];
    end $$;
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to authenticated;
    grant select, insert, delete on storage.objects to authenticated;
    insert into storage.objects values
      ('expense-receipts', 'receipts/${ALICE}/a.jpg'),
      ('expense-receipts', 'receipts/${BOB}/b.jpg'),
      ('file-imports', '${BOB}/job/source');
  `);
  await db.exec(previous);
  return db;
}

const visibleTo = async (db, user) => {
  await db.query("select set_config('test.actor', $1, false)", [user]);
  await db.exec("set role authenticated");
  try {
    const { rows } = await db.query(
      "select name from storage.objects where bucket_id = 'expense-receipts' order by name",
    );
    return rows.map((row) => row.name);
  } finally {
    await db.exec("reset role");
  }
};

test("before: any signed-in user lists every user's receipts", async (t) => {
  const db = await database(t);
  assert.deepEqual(await visibleTo(db, ALICE), [`receipts/${ALICE}/a.jpg`, `receipts/${BOB}/b.jpg`]);
});

test("after: each user lists and reads only their own receipts", async (t) => {
  const db = await database(t);
  await db.exec(release);
  assert.deepEqual(await visibleTo(db, ALICE), [`receipts/${ALICE}/a.jpg`]);
  assert.deepEqual(await visibleTo(db, BOB), [`receipts/${BOB}/b.jpg`]);
  // Uploads into one's own folder are unchanged.
  await db.query("select set_config('test.actor', $1, false)", [ALICE]);
  await db.exec("set role authenticated");
  try {
    await db.query("insert into storage.objects values ('expense-receipts', $1)", [`receipts/${ALICE}/c.jpg`]);
    await assert.rejects(
      db.query("insert into storage.objects values ('expense-receipts', $1)", [`receipts/${BOB}/x.jpg`]),
      /row-level security/,
    );
  } finally {
    await db.exec("reset role");
  }
});

test("the migration can be applied again", async (t) => {
  const db = await database(t);
  await db.exec(release);
  await db.exec(release);
  assert.deepEqual(await visibleTo(db, ALICE), [`receipts/${ALICE}/a.jpg`]);
});
