import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "00000000-0000-0000-0000-0000000000a1";
const member = "00000000-0000-0000-0000-0000000000a2";
const stranger = "00000000-0000-0000-0000-0000000000a3";
const household = "00000000-0000-0000-0000-0000000000b1";
const personalExpense = "00000000-0000-0000-0000-0000000000c1";
const sharedExpense = "00000000-0000-0000-0000-0000000000c2";
const deletedExpense = "00000000-0000-0000-0000-0000000000c3";

async function database() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create table public.households (id uuid primary key);
    create table public.household_members (household_id uuid, user_id uuid);
    -- The real column is this enum; a text column would hide type errors.
    create type public.transaction_type as enum ('expense', 'income');
    create table public.expenses (
      id uuid primary key, user_id uuid, household_id uuid, category text,
      type public.transaction_type, merchant_id uuid, deleted_at timestamptz
    );
    insert into auth.users values ('${owner}'), ('${member}'), ('${stranger}');
    insert into public.households values ('${household}');
    insert into public.household_members values ('${household}', '${owner}'), ('${household}', '${member}');
    insert into public.expenses values
      ('${personalExpense}', '${owner}', null, 'groceries', 'expense', null, null),
      ('${sharedExpense}', '${owner}', '${household}', 'salary', 'income', '00000000-0000-0000-0000-0000000000d1', null),
      ('${deletedExpense}', '${owner}', null, 'rent', 'expense', null, now());
  `);
  await db.exec(
    await readFile(
      new URL(
        "../supabase/migrations/20261209120000_user_category_choices.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  return db;
}

// By default the actor's chosen category is whatever the row currently holds.
const record = async (db, user, expense, previous = "other", merchant = "佐藤商店", description = "牛乳と卵", category) =>
  db.query(
    "select public.record_user_category_choice($1, $2, coalesce($6, (select category from public.expenses where id = $2), 'missing'), $3, $4, $5, 'correction')",
    [user, expense, previous, merchant, description, category ?? null],
  );
const rows = async (db) =>
  (await db.query("select * from public.user_category_choices order by created_at, id")).rows;

test("a choice is recorded from the transaction row, in the transaction's own space", async () => {
  const db = await database();
  try {
    await record(db, owner, personalExpense);
    await record(db, member, sharedExpense, "income", null, null);
    const [personal, shared] = await rows(db);
    assert.equal(personal.user_id, owner);
    assert.equal(personal.household_id, null);
    assert.equal(personal.category_name, "groceries");
    assert.equal(personal.transaction_type, "expense");
    assert.equal(personal.previous_category, "other");
    assert.equal(personal.merchant_key, "佐藤商店");
    assert.equal(personal.description_key, "牛乳と卵");
    // A household member's choice on another member's transaction is theirs,
    // scoped to that household, with type and merchant read from the row.
    assert.equal(shared.user_id, member);
    assert.equal(shared.household_id, household);
    assert.equal(shared.transaction_type, "income");
    assert.equal(shared.merchant_id, "00000000-0000-0000-0000-0000000000d1");
    assert.equal(shared.merchant_key, null);
  } finally {
    await db.close();
  }
});

test("recording is idempotent under retries, replays and concurrent requests", async () => {
  const db = await database();
  try {
    await Promise.all([
      record(db, owner, personalExpense),
      record(db, owner, personalExpense),
      record(db, owner, personalExpense),
    ]);
    assert.equal((await rows(db)).length, 1);

    // A later correction replaces the choice but keeps what the system first
    // assigned; a stale replay then records the row's current value, not its own.
    await db.query("update public.expenses set category = 'snacks' where id = $1", [personalExpense]);
    await record(db, owner, personalExpense, "groceries");
    // A stale replay of the earlier choice no longer matches the row.
    await record(db, owner, personalExpense, "stale replay", "m", "d", "groceries");
    const [row] = await rows(db);
    assert.equal((await rows(db)).length, 1);
    assert.equal(row.category_name, "snacks");
    assert.equal(row.previous_category, "other");
    assert.equal(row.merchant_key, "佐藤商店");
  } finally {
    await db.close();
  }
});

test("a choice overtaken by another member's edit is not attributed to the first actor", async () => {
  const db = await database();
  try {
    // The owner chose "bonus", but the member's edit to "salary" landed last.
    await record(db, owner, sharedExpense, "income", null, null, "bonus");
    assert.deepEqual(await rows(db), []);
    await record(db, member, sharedExpense, "income", null, null, " Salary ");
    assert.deepEqual((await rows(db)).map((row) => [row.user_id, row.category_name]), [[member, "salary"]]);
  } finally {
    await db.close();
  }
});

test("evidence of a transaction the user later deleted is cleaned up", async () => {
  const db = await database();
  try {
    await record(db, owner, personalExpense);
    await db.query("update public.expenses set deleted_at = now() where id = $1", [personalExpense]);
    await db.query("insert into public.expenses (id, user_id, category, type) values ('00000000-0000-0000-0000-0000000000c5', $1, 'rent', 'expense')", [owner]);
    await record(db, owner, "00000000-0000-0000-0000-0000000000c5");
    assert.deepEqual((await rows(db)).map((row) => row.category_name), ["rent"]);
  } finally {
    await db.close();
  }
});

test("nothing is recorded for an unauthorised actor, a deleted or missing transaction", async () => {
  const db = await database();
  try {
    await record(db, stranger, personalExpense);
    await record(db, stranger, sharedExpense);
    await record(db, member, personalExpense);
    await record(db, owner, deletedExpense);
    await record(db, owner, "00000000-0000-0000-0000-0000000000ff");
    assert.deepEqual(await rows(db), []);
  } finally {
    await db.close();
  }
});

test("choices follow the lifecycle of their transaction, space and account", async () => {
  const db = await database();
  try {
    await record(db, owner, personalExpense);
    await record(db, owner, sharedExpense);
    await record(db, member, sharedExpense);
    await db.query("delete from public.expenses where id = $1", [personalExpense]);
    assert.equal((await rows(db)).length, 2);
    await db.query("delete from auth.users where id = $1", [member]);
    assert.deepEqual((await rows(db)).map((row) => row.user_id), [owner]);
    await db.query("delete from public.households where id = $1", [household]);
    assert.deepEqual(await rows(db), []);
  } finally {
    await db.close();
  }
});

test("storage is bounded per user and space by age and row count", async () => {
  const db = await database();
  try {
    await db.exec(`
      insert into public.expenses (id, user_id, category, type)
      select ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, '${owner}', 'groceries', 'expense'
      from generate_series(1, 1001) n;
      insert into public.user_category_choices
        (user_id, expense_id, transaction_type, category_name, source, chosen_at)
      select '${owner}', ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid,
        'expense', 'groceries', 'correction', now() - make_interval(mins => n)
      from generate_series(1, 1001) n;
      insert into public.user_category_choices
        (user_id, expense_id, household_id, transaction_type, category_name, source, chosen_at)
      values ('${owner}', '${sharedExpense}', '${household}', 'income', 'salary', 'correction', now() - interval '30 months');
    `);
    // A new personal choice trims the personal space only: 1002 rows become
    // the newest 1000, and the other space keeps even its expired row.
    await record(db, owner, personalExpense);
    const count = async (where) =>
      Number((await db.query(`select count(*) from public.user_category_choices where ${where}`)).rows[0].count);
    assert.equal(await count("household_id is null"), 1000);
    assert.equal(await count(`expense_id = '${personalExpense}'`), 1);
    assert.equal(await count("household_id is not null"), 1);

    // Recording in that space then removes its row older than the limit.
    const newShared = "00000000-0000-0000-0000-0000000000c4";
    await db.query(
      "insert into public.expenses (id, user_id, household_id, category, type) values ($1, $2, $3, 'bonus', 'income')",
      [newShared, owner, household],
    );
    await record(db, owner, newShared);
    assert.equal(await count("household_id is not null"), 1);
    assert.equal(await count(`expense_id = '${newShared}'`), 1);
  } finally {
    await db.close();
  }
});

test("client roles can neither read the table nor call the recorder", async () => {
  const db = await database();
  try {
    await record(db, owner, personalExpense);
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(
        db.query("select * from public.user_category_choices"),
        /permission denied/,
      );
      await assert.rejects(record(db, owner, personalExpense), /permission denied/);
      await db.exec("reset role");
    }
    await db.exec("grant usage on schema public, auth to service_role; grant select on public.expenses, public.household_members to service_role; set role service_role");
    await record(db, owner, personalExpense);
    await db.exec("reset role");
    assert.equal((await rows(db)).length, 1);
  } finally {
    await db.close();
  }
});

test("the idempotency and recency lookups are index-backed", async () => {
  const db = await database();
  try {
    await db.exec("set enable_seqscan = off");
    const plan = async (sql) =>
      (await db.query(`explain ${sql}`)).rows.map((row) => row["QUERY PLAN"]).join("\n");
    assert.match(
      await plan(`select 1 from public.user_category_choices where household_id = '${household}'`),
      /user_category_choices_household_idx/,
    );
    assert.match(
      await plan(`select id from public.user_category_choices where user_id = '${owner}' order by chosen_at desc`),
      /user_category_choices_recent_idx/,
    );
    assert.match(
      await plan(`delete from public.user_category_choices where expense_id = '${personalExpense}'`),
      /user_category_choices_one_per_transaction/,
    );
  } finally {
    await db.close();
  }
});
