import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const user = "00000000-0000-0000-0000-0000000000a1";
const housemate = "00000000-0000-0000-0000-0000000000a2";
const household = "00000000-0000-0000-0000-0000000000b1";
const ownExpense = "00000000-0000-0000-0000-0000000000c1";
const housemateExpense = "00000000-0000-0000-0000-0000000000c2";
const housemateOwnExpense = "00000000-0000-0000-0000-0000000000c3";

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");
const RESET_MIGRATION = "20261209135000_reset_category_learning.sql";

function rollbackStatements(sql) {
  const lines = sql.split("\n");
  const header = lines.slice(0, lines.findIndex((line) => !line.startsWith("--")));
  return header
    .filter((line) => line.startsWith("--   "))
    .map((line) => line.slice(5))
    .join("\n");
}

// The installed reset, reduced to its shape: an invoker helper with an empty
// search path that ends with the remembered-description cleanup, and the
// public RPC that delegates to it as the definer, as 20261120100000 left them.
const RESET_HELPER = `
create function public.reset_user_financial_data_for_actor(p_actor uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  current_user_id uuid;
  v_phase text := 'authenticate';
begin
  current_user_id := p_actor;
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  v_phase := 'core_reset_v3';
  delete from public.expenses expense where expense.user_id = current_user_id;

  v_phase := 'category_preferences';
  delete from public.user_category_preferences preference
  where preference.user_id = current_user_id;

  return jsonb_build_object('success', true);
end;
$$;
create function public.reset_user_financial_data()
returns jsonb language plpgsql security definer set search_path = '' as $$
begin return public.reset_user_financial_data_for_actor(auth.uid()); end;
$$;
alter function public.reset_user_financial_data() set statement_timeout = '30s';
revoke all on function public.reset_user_financial_data_for_actor(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.reset_user_financial_data() from public, anon;
grant execute on function public.reset_user_financial_data() to authenticated;
`;

async function database({ helper = RESET_HELPER } = {}) {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$
      select nullif(current_setting('request.jwt.claim.role', true), '') $$;
    create function public.update_updated_at_column() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end $$;
    create type public.transaction_type as enum ('expense', 'income');
    create table public.households (id uuid primary key);
    create table public.household_members (household_id uuid, user_id uuid);
    create table public.expenses (
      id uuid primary key, user_id uuid,
      household_id uuid references public.households(id) on delete set null,
      category text, type public.transaction_type not null default 'expense',
      merchant_id uuid, merchant text, raw_text text,
      amount_cents bigint not null default 0, currency text default 'USD',
      date date not null default current_date, deleted_at timestamptz
    );
    create table public.user_category_preferences (user_id uuid, match_key text, category_name text);
    create table public.user_transaction_categories (user_id uuid, name text, transaction_type text);
    insert into auth.users values ('${user}'), ('${housemate}');
    insert into public.households values ('${household}');
    insert into public.household_members values ('${household}', '${user}'), ('${household}', '${housemate}');
  `);
  await db.exec(await migration("20260302_user_category_remaps.sql"));
  await db.exec(await migration("20261209120000_user_category_choices.sql"));
  await db.exec(await migration("20261209130000_category_learning.sql"));
  await db.exec(helper);
  await db.exec(`
    grant usage on schema public, auth to anon, authenticated, service_role;
    insert into public.expenses (id, user_id, household_id, category, merchant) values
      ('${ownExpense}', '${user}', null, 'groceries', '佐藤商店'),
      ('${housemateExpense}', '${housemate}', '${household}', 'rent', 'Landlord'),
      ('${housemateOwnExpense}', '${housemate}', null, 'snacks', 'Kiosk');
    -- The user's evidence on their own and on a housemate's shared expense,
    -- and the housemate's own evidence.
    insert into public.user_category_choices
      (user_id, expense_id, household_id, transaction_type, category_name, source) values
      ('${user}', '${ownExpense}', null, 'expense', 'groceries', 'correction'),
      ('${user}', '${housemateExpense}', '${household}', 'expense', 'rent', 'correction'),
      ('${housemate}', '${housemateOwnExpense}', null, 'expense', 'snacks', 'correction');
    insert into public.user_classification_preferences
      (user_id, household_id, transaction_type, anchor_kind, anchor_key, label, category_name) values
      ('${user}', null, 'expense', 'merchant', '佐藤商店', '佐藤商店', 'groceries'),
      ('${user}', '${household}', 'expense', 'merchant', 'landlord', 'Landlord', 'rent'),
      ('${housemate}', null, 'expense', 'merchant', 'kiosk', 'Kiosk', 'snacks');
    insert into public.user_category_preferences values
      ('${user}', 'sato', 'groceries'), ('${housemate}', 'kiosk', 'snacks');
    insert into public.user_category_remaps (user_id, transaction_type, from_category_name, to_category_name)
      values ('${user}', 'expense', 'shopping', 'groceries');
    insert into public.user_transaction_categories values ('${user}', '家族の食費', 'expense');
  `);
  return db;
}

const count = async (db, table, owner) =>
  Number(
    (await db.query(`select count(*) from public.${table} where user_id = $1`, [owner]))
      .rows[0].count,
  );

async function helperDefinition(db) {
  return (
    await db.query(`
      select prosrc, prosecdef, proconfig
      from pg_proc where oid = 'public.reset_user_financial_data_for_actor(uuid)'::regprocedure`)
  ).rows[0];
}

async function resetAs(db, actor) {
  await db.exec(`set request.jwt.claim.sub = '${actor}'; set role authenticated`);
  try {
    return (await db.query("select public.reset_user_financial_data() as result")).rows[0].result;
  } finally {
    await db.exec("reset role; reset request.jwt.claim.sub");
  }
}

test("a financial reset clears the user's learned preferences and evidence, and keeps their rules and categories", async () => {
  const db = await database();
  try {
    await db.exec(await migration(RESET_MIGRATION));
    // The public RPC, called by the signed-in user as Desktop does.
    assert.deepEqual(await resetAs(db, user), { success: true });
    assert.equal(await count(db, "user_classification_preferences", user), 0);
    // Including the user's evidence on a housemate's shared expense, which
    // the reset itself does not delete.
    assert.equal(await count(db, "user_category_choices", user), 0);
    assert.equal(await count(db, "user_category_preferences", user), 0);
    // Settings stay.
    assert.equal(await count(db, "user_category_remaps", user), 1);
    assert.equal(await count(db, "user_transaction_categories", user), 1);
    // The housemate's data is untouched, and so is their expense.
    assert.equal(await count(db, "user_classification_preferences", housemate), 1);
    assert.equal(await count(db, "user_category_choices", housemate), 1);
    assert.equal(await count(db, "user_category_preferences", housemate), 1);
    assert.equal(
      (await db.query("select count(*) from public.expenses where id = $1", [housemateExpense])).rows[0].count,
      1,
    );
  } finally {
    await db.close();
  }
});

test("the job worker's entry point clears the same rows", async () => {
  const db = await database();
  try {
    await db.exec(await migration(RESET_MIGRATION));
    // The worker calls the helper directly with the job's user.
    const { rows } = await db.query(
      "select public.reset_user_financial_data_for_actor($1) as result",
      [user],
    );
    assert.deepEqual(rows[0].result, { success: true });
    assert.equal(await count(db, "user_classification_preferences", user), 0);
    assert.equal(await count(db, "user_category_choices", user), 0);
    assert.equal(await count(db, "user_classification_preferences", housemate), 1);
  } finally {
    await db.close();
  }
});

test("a rejected reset deletes nothing", async () => {
  const db = await database();
  try {
    await db.exec(await migration(RESET_MIGRATION));
    const { rows } = await db.query(
      "select public.reset_user_financial_data_for_actor(null) as result",
    );
    assert.equal(rows[0].result.success, false);
    assert.equal(await count(db, "user_classification_preferences", user), 2);
    assert.equal(await count(db, "user_category_choices", user), 2);
  } finally {
    await db.close();
  }
});

test("the edit keeps the function's security and settings, is idempotent, and rolls back exactly", async () => {
  const db = await database();
  try {
    const before = await helperDefinition(db);
    const sql = await migration(RESET_MIGRATION);
    await db.exec(sql);
    const after = await helperDefinition(db);
    assert.equal(after.prosecdef, before.prosecdef);
    assert.deepEqual(after.proconfig, before.proconfig);
    assert.notEqual(after.prosrc, before.prosrc);

    // Applying it again changes nothing.
    await db.exec(sql);
    assert.equal((await helperDefinition(db)).prosrc, after.prosrc);

    // The documented rollback restores the original body exactly.
    await db.exec(rollbackStatements(sql));
    assert.deepEqual(await helperDefinition(db), before);
    assert.deepEqual(await resetAs(db, user), { success: true });
    assert.equal(await count(db, "user_classification_preferences", user), 2);
  } finally {
    await db.close();
  }
});

test("an unexpected reset definition fails the migration instead of skipping the cleanup", async () => {
  const db = await database({
    helper: RESET_HELPER.replace(
      "delete from public.user_category_preferences preference\n  where preference.user_id = current_user_id;",
      "perform 1;",
    ),
  });
  try {
    await assert.rejects(
      db.exec(await migration(RESET_MIGRATION)),
      /Unexpected reset function definition/,
    );
  } finally {
    await db.close();
  }
});
