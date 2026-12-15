// Verification workstream: the three classification migrations, applied and
// rolled back on one database shaped like production where they touch it.
//
// Unlike the per-migration tests, the prerequisite tables here carry their
// real column types and foreign keys, the category tables come from their own
// migration files, and the API roles start with the table and function rights
// Supabase gives them by default. A revoke that a migration forgets is
// therefore visible instead of being hidden by an empty grant list.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const alice = "00000000-0000-0000-0000-0000000000a1";
const bob = "00000000-0000-0000-0000-0000000000a2";
const carol = "00000000-0000-0000-0000-0000000000a3";
const home = "00000000-0000-0000-0000-0000000000b1";
const merchantId = "00000000-0000-0000-0000-0000000000d1";
const personalExpense = "00000000-0000-0000-0000-0000000000c1";
const sharedExpense = "00000000-0000-0000-0000-0000000000c2";
const bobExpense = "00000000-0000-0000-0000-0000000000c3";
const describedExpense = "00000000-0000-0000-0000-0000000000c4";

const CHOICES = "20261209120000_user_category_choices.sql";
const LEARNING = "20261209130000_category_learning.sql";
const HOLD = "20261209140000_hold_legacy_category_rules.sql";

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");

/** The rollback statements a migration documents in its header comment. */
function rollbackStatements(sql) {
  const lines = sql.split("\n");
  const header = lines.slice(0, lines.findIndex((line) => !line.startsWith("--")));
  return header
    .filter((line) => line.startsWith("--   "))
    .map((line) => line.slice(5))
    .join("\n");
}

/**
 * Everything the migrations depend on, before any of the three is applied.
 * Column types, defaults and foreign keys are copied from the migrations that
 * created them (20251007_whatsapp_budgeting, 20251021_households_joint_accounts,
 * 20251104_income_support, 20260120_bank_sync_resilience,
 * 20260417190000_add_expenses_merchant_column,
 * 20260915130000_merchant_identity_resolution).
 */
async function productionLikeDatabase() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    -- auth.uid() and auth.role() as Supabase defines them: the legacy
    -- per-claim setting first, then the JSON claims object.
    create function auth.uid() returns uuid language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid $$;
    create function auth.role() returns text language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
      )::text $$;
    grant usage on schema public, auth to anon, authenticated, service_role;
    -- Supabase's default privileges: every new table and function in public
    -- is open to the API roles unless a migration revokes it.
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

    create function public.update_updated_at_column() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end $$;
    create type public.transaction_type as enum ('expense', 'income');
    create type public.household_role as enum ('owner', 'admin', 'member');
    create table public.households (
      id uuid primary key default gen_random_uuid(),
      name varchar(255) not null,
      owner_id uuid not null references auth.users(id) on delete cascade,
      cover_image_url text,
      theme_color varchar(7),
      currency varchar(3) not null,
      created_at timestamptz default now(),
      updated_at timestamptz default now(),
      constraint name_not_empty check (length(trim(name)) > 0),
      constraint households_currency_format check (currency ~ '^[A-Z]{3}$')
    );
    create table public.household_members (
      id uuid primary key default gen_random_uuid(),
      household_id uuid not null references public.households(id) on delete cascade,
      user_id uuid not null references auth.users(id) on delete cascade,
      role public.household_role not null default 'member',
      joined_at timestamptz default now(),
      created_at timestamptz default now(),
      updated_at timestamptz default now(),
      constraint unique_household_member unique (household_id, user_id)
    );
    create table public.merchants (id uuid primary key default gen_random_uuid());
    create table public.expenses (
      id uuid primary key default gen_random_uuid(),
      contact_id uuid,
      date date not null,
      amount_cents bigint not null,
      currency text default 'USD',
      category text,
      raw_text text,
      breakdown jsonb,
      receipt_image_url text,
      created_at timestamptz default now(),
      updated_at timestamptz default now(),
      user_id uuid references auth.users(id) on delete cascade,
      household_id uuid references public.households(id) on delete set null,
      type public.transaction_type default 'expense' not null,
      source text,
      deleted_at timestamptz,
      deleted_reason text,
      merchant text,
      merchant_id uuid references public.merchants(id) on delete set null,
      merchant_structured_name text
    );
  `);
  for (const name of [
    "20260302_user_category_remaps.sql",
    "20260302_user_custom_categories.sql",
    "20260302_user_hidden_transaction_categories.sql",
    "20260304_relax_user_category_name_constraints.sql",
    "20260927110000_confirmed_category_preferences.sql",
  ])
    await db.exec(await migration(name));
  await db.exec(`
    insert into auth.users values ('${alice}'), ('${bob}'), ('${carol}');
    insert into public.households (id, name, owner_id, currency) values ('${home}', 'Home', '${alice}', 'JPY');
    insert into public.household_members (household_id, user_id, role) values
      ('${home}', '${alice}', 'owner'), ('${home}', '${bob}', 'member');
    insert into public.merchants values ('${merchantId}');
    insert into public.expenses
      (id, user_id, household_id, date, amount_cents, currency, category, type, merchant, merchant_id, raw_text)
    values
      ('${personalExpense}', '${alice}', null, '2026-11-01', 1200, 'JPY', 'groceries', 'expense', '佐藤商店', '${merchantId}', '牛乳と卵'),
      ('${sharedExpense}', '${alice}', '${home}', '2026-11-02', 98000, 'JPY', 'rent', 'expense', 'مالك العقار', null, 'إيجار نوفمبر'),
      ('${bobExpense}', '${bob}', null, '2026-11-03', 4500, 'EUR', 'salary', 'income', 'Études SARL', null, 'salaire'),
      ('${describedExpense}', '${alice}', null, '2026-11-04', 700, 'JPY', 'transport', 'expense', null, null, 'バス 定期');
    insert into public.user_category_remaps
      (user_id, transaction_type, from_category_name, to_category_name, use_count, last_used_at) values
      ('${alice}', 'expense', 'shopping', 'groceries', 3, '2026-10-01T00:00:00Z'),
      ('${bob}', 'income', 'gift', 'salary', 1, '2026-10-02T00:00:00Z');
    insert into public.user_category_preferences
      (user_id, transaction_type, match_key, category_name, is_user_confirmed) values
      ('${alice}', 'expense', '佐藤商店', 'groceries', true),
      ('${bob}', 'income', 'etudes sarl', 'salary', false);
    insert into public.user_transaction_categories (user_id, name, transaction_type) values
      ('${alice}', 'groceries', 'expense'), ('${bob}', 'salary', 'income');
  `);
  return db;
}

async function withDatabase(run) {
  const db = await productionLikeDatabase();
  try {
    await run(db);
  } finally {
    await db.close();
  }
}

/** Every catalog fact in the public schema a migration could add or change. */
async function catalog(db) {
  const list = async (sql) => (await db.query(sql)).rows.map((row) => Object.values(row).join(" | "));
  return {
    relations: await list(`
      select c.relname, c.relkind, c.relrowsecurity, coalesce(c.relacl::text, '')
      from pg_class c where c.relnamespace = 'public'::regnamespace order by 1`),
    columns: await list(`
      select c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
        coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid and c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attnum > 0 and not a.attisdropped order by 1, 2`),
    constraints: await list(`
      select conrelid::regclass::text, conname, pg_get_constraintdef(oid)
      from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2`),
    indexes: await list(`
      select indexname, indexdef from pg_indexes where schemaname = 'public' order by 1`),
    functions: await list(`
      select p.proname, pg_get_function_identity_arguments(p.oid), coalesce(p.proacl::text, '')
      from pg_proc p where p.pronamespace = 'public'::regnamespace order by 1, 2`),
    triggers: await list(`
      select tgrelid::regclass::text, tgname from pg_trigger where not tgisinternal order by 1, 2`),
    policies: await list(`
      select polrelid::regclass::text, polname, polcmd from pg_policy order by 1, 2`),
  };
}

const tableRows = async (db, table, order = "id") =>
  (await db.query(`select * from public.${table} order by ${order}`)).rows;

const PREEXISTING = [
  "expenses",
  "households",
  "household_members",
  "merchants",
  "user_category_remaps",
  "user_category_preferences",
  "user_transaction_categories",
  "user_hidden_transaction_categories",
];
async function dataSnapshot(db) {
  const snapshot = {};
  for (const table of PREEXISTING) snapshot[table] = await tableRows(db, table);
  snapshot.users = (await db.query("select * from auth.users order by id")).rows;
  return snapshot;
}
const without = (rows, ...columns) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !columns.includes(name))));

/** Runs statements the way a request arrives through the data API. */
async function request(db, { role, user = null, headers, claims = "legacy" }, run) {
  const setting = (name, value) => db.query("select set_config($1, $2, false)", [name, value ?? ""]);
  if (claims === "legacy") {
    await setting("request.jwt.claim.sub", user);
    await setting("request.jwt.claim.role", role);
  } else {
    await setting("request.jwt.claims", JSON.stringify({ sub: user, role }));
  }
  await setting("request.headers", JSON.stringify(headers ?? {}));
  await db.exec(`set role ${role}`);
  try {
    return await run();
  } finally {
    await db.exec("reset role");
    for (const name of [
      "request.jwt.claim.sub",
      "request.jwt.claim.role",
      "request.jwt.claims",
      "request.headers",
    ])
      await setting(name, "");
  }
}
const legacyApp = (user) => ({
  role: "authenticated",
  user,
  headers: { "x-client-info": "supabase-flutter/2.9.1" },
});
const edgeFunction = (name = "moneko-manage-user-categories") => ({
  role: "service_role",
  headers: { "x-client-info": name },
});

/** The upsert older app versions send when the user answers their prompt. */
const legacyUpsert = (db, user, type, from, to, useCount = 1) =>
  db.query(
    `insert into public.user_category_remaps
       (user_id, transaction_type, from_category_name, to_category_name, use_count, last_used_at)
     values ($1, $2, $3, $4, $5, '2026-12-01T00:00:00Z')
     on conflict (user_id, transaction_type, from_category_name) do update set
       to_category_name = excluded.to_category_name,
       use_count = excluded.use_count,
       last_used_at = excluded.last_used_at
     returning from_category_name, to_category_name, use_count`,
    [user, type, from, to, useCount],
  );

const rules = async (db) =>
  (
    await db.query(`
      select user_id, transaction_type, from_category_name, to_category_name, use_count,
        to_jsonb(r) ->> 'held' as held
      from public.user_category_remaps r order by user_id, transaction_type, from_category_name`)
  ).rows.map((row) => Object.values(row).join("|"));

const NEW_TABLES = ["user_category_choices", "user_classification_preferences"];
const NEW_FUNCTIONS = [
  "record_user_category_choice",
  "set_user_classification_preference",
  "match_user_category_choices",
  "rename_user_category_learning",
  "delete_user_category_learning",
  "hold_legacy_category_rule",
];
const exists = async (db, sql, params) => (await db.query(sql, params)).rows.length > 0;
const tableExists = (db, name) =>
  exists(db, "select 1 from pg_class where relnamespace = 'public'::regnamespace and relname = $1", [name]);
const functionExists = (db, name) =>
  exists(db, "select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = $1", [name]);
const columnExists = (db, table, column) =>
  exists(
    db,
    "select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2",
    [table, column],
  );
const triggerExists = (db, name) => exists(db, "select 1 from pg_trigger where tgname = $1", [name]);

/** The server-side calls, made as the edge functions make them. */
const asService = (db, run) => request(db, edgeFunction(), run);
const recordChoice = (db, user, expense, category, merchantKey, descriptionKey) =>
  asService(db, () =>
    db.query("select public.record_user_category_choice($1, $2, $3, 'other', $4, $5, 'correction')", [
      user,
      expense,
      category,
      merchantKey,
      descriptionKey,
    ]),
  );
const setPreference = async (db, user, expense, category, merchantKey, descriptionKey) =>
  (
    await asService(db, () =>
      db.query("select * from public.set_user_classification_preference($1, $2, $3, $4, $5)", [
        user,
        expense,
        category,
        merchantKey,
        descriptionKey,
      ]),
    )
  ).rows[0];

/** Exercises every object the three migrations create. */
async function exerciseEverything(db) {
  // 20261209120000: the recorder reads space, type and merchant from the row.
  await recordChoice(db, alice, personalExpense, "groceries", "佐藤商店", "牛乳と卵");
  await recordChoice(db, bob, sharedExpense, "rent", "مالك العقار", "إيجار نوفمبر");
  await recordChoice(db, bob, bobExpense, "salary", "études sarl", "salaire");
  const choices = await tableRows(db, "user_category_choices", "user_id, expense_id");
  assert.deepEqual(
    choices.map((row) => [row.user_id, row.household_id, row.transaction_type, row.category_name, row.merchant_id]),
    [
      [alice, null, "expense", "groceries", merchantId],
      [bob, home, "expense", "rent", null],
      [bob, null, "income", "salary", null],
    ],
  );

  // 20261209130000: preference anchored on the merchant, then on a description.
  const merchantPreference = await setPreference(db, alice, personalExpense, "groceries", "佐藤商店", "牛乳と卵");
  assert.equal(merchantPreference.anchor_kind, "merchant");
  assert.equal(merchantPreference.anchor_key, "佐藤商店");
  assert.equal(merchantPreference.household_id, null);
  assert.equal(merchantPreference.merchant_id, merchantId);
  const describedPreference = await setPreference(db, alice, describedExpense, "transport", null, "バス 定期");
  assert.equal(describedPreference.anchor_kind, "description");
  assert.equal(describedPreference.label, "バス 定期");
  const sharedPreference = await setPreference(db, bob, sharedExpense, "rent", "مالك العقار", null);
  assert.equal(sharedPreference.household_id, home);
  assert.equal(sharedPreference.user_id, bob);
  // The same anchor again replaces, never duplicates.
  await setPreference(db, alice, personalExpense, "groceries", "佐藤商店", null);
  assert.equal((await tableRows(db, "user_classification_preferences")).length, 3);
  // A category the row does not hold, and an outsider, store nothing.
  assert.equal((await setPreference(db, alice, personalExpense, "dining", "佐藤商店", null)).id, null);
  assert.equal((await setPreference(db, carol, sharedExpense, "rent", "مالك العقار", null)).id, null);

  // The relevance lookup: same merchant id is the strongest signal, the
  // result is scoped to the caller's own space and carries the row's text.
  const matched = (
    await asService(db, () =>
      db.query(
        "select * from public.match_user_category_choices($1, null, 'expense', $2, null, null, 6)",
        [alice, merchantId],
      ),
    )
  ).rows;
  assert.deepEqual(
    matched.map((row) => [row.category_name, row.signal, row.merchant, row.raw_text, row.currency]),
    [["groceries", 1, "佐藤商店", "牛乳と卵", "JPY"]],
  );
  assert.equal(typeof matched[0].amount_cents === "bigint" ? Number(matched[0].amount_cents) : matched[0].amount_cents, 1200);
  const none = await asService(db, () =>
    db.query("select * from public.match_user_category_choices($1, $2, 'expense', $3, '佐藤商店', null, 6)", [
      alice,
      home,
      merchantId,
    ]),
  );
  assert.equal(none.rows.length, 0, "a personal choice is never evidence in another space");

  // The lifecycle functions cover both new tables, for one user and type.
  await asService(db, () =>
    db.query("select public.rename_user_category_learning($1, 'expense', 'groceries', 'food')", [alice]),
  );
  assert.deepEqual(
    (
      await db.query(
        `select category_name from public.user_category_choices where user_id = $1
         union all
         select category_name from public.user_classification_preferences
         where user_id = $1 and anchor_kind = 'merchant'`,
        [alice],
      )
    ).rows.map((row) => row.category_name),
    ["food", "food"],
  );
  await asService(db, () =>
    db.query("select public.delete_user_category_learning($1, 'expense', 'transport')", [alice]),
  );
  assert.equal(
    (await db.query("select 1 from public.user_classification_preferences where category_name = 'transport'")).rows
      .length,
    0,
  );
  // Bob's learning was not touched by either call.
  assert.equal(
    (await db.query("select 1 from public.user_category_choices where user_id = $1", [bob])).rows.length,
    2,
  );

  // 20261209140000: a direct client write is held; an edge function's is not.
  await request(db, legacyApp(alice), async () => {
    const created = await legacyUpsert(db, alice, "expense", "dining", "coffee");
    assert.deepEqual(created.rows, [{ from_category_name: "dining", to_category_name: "coffee", use_count: 1 }]);
    // The older app retargets a rule that existed before the migrations.
    const retargeted = await legacyUpsert(db, alice, "expense", "shopping", "electronics", 4);
    assert.deepEqual(retargeted.rows, [
      { from_category_name: "shopping", to_category_name: "groceries", use_count: 4 },
    ]);
  });
  await request(db, edgeFunction(), () =>
    db.query(
      `insert into public.user_category_remaps
         (user_id, transaction_type, from_category_name, to_category_name, held)
       values ($1, 'expense', 'travel', 'transport', false)`,
      [alice],
    ),
  );
  assert.deepEqual(await rules(db), [
    `${alice}|expense|dining|coffee|1|true`,
    `${alice}|expense|shopping|groceries|4|false`,
    `${alice}|expense|travel|transport|1|false`,
    `${bob}|income|gift|salary|1|false`,
  ]);
}

test("the three migrations apply, behave, roll back in the documented order and apply again", () =>
  withDatabase(async (db) => {
    const baseline = await catalog(db);
    const dataBefore = await dataSnapshot(db);
    const sql = {
      choices: await migration(CHOICES),
      learning: await migration(LEARNING),
      hold: await migration(HOLD),
    };

    await db.exec(sql.choices);
    await db.exec(sql.learning);
    await db.exec(sql.hold);

    // Every object each migration promises is there.
    for (const name of NEW_TABLES) assert.ok(await tableExists(db, name), name);
    for (const name of NEW_FUNCTIONS) assert.ok(await functionExists(db, name), name);
    assert.ok(await columnExists(db, "user_category_remaps", "held"));
    assert.ok(await triggerExists(db, "hold_legacy_category_rule"));
    const applied = await catalog(db);
    for (const index of [
      "user_category_choices_one_per_transaction",
      "user_category_choices_recent_idx",
      "user_category_choices_household_idx",
      "user_category_choices_match_idx",
      "user_classification_preferences_personal_key",
      "user_classification_preferences_space_key",
      "user_classification_preferences_household_idx",
    ])
      assert.ok(applied.indexes.some((line) => line.startsWith(`${index} |`)), index);
    assert.ok(
      applied.policies.some((line) => line.includes("user_classification_preferences_owner_select")),
    );
    for (const name of NEW_TABLES)
      assert.ok(applied.relations.some((line) => line.startsWith(`${name} | r | true`)), `${name} has RLS on`);

    // Applying changed no existing row, apart from the new column's default.
    const dataApplied = await dataSnapshot(db);
    assert.deepEqual(without(dataApplied.user_category_remaps, "held"), dataBefore.user_category_remaps);
    assert.ok(dataApplied.user_category_remaps.every((row) => row.held === false));
    for (const table of PREEXISTING.filter((name) => name !== "user_category_remaps"))
      assert.deepEqual(dataApplied[table], dataBefore[table], table);

    await exerciseEverything(db);
    const rulesWhileApplied = await rules(db);
    const dataWhileApplied = await dataSnapshot(db);

    // Roll back in the documented reverse order: 140000, 130000, 120000.
    const rollbacks = [sql.hold, sql.learning, sql.choices].map(rollbackStatements);
    assert.deepEqual(
      rollbacks.map((text) => text.split("\n").length),
      [2, 7, 2],
      "each header lists its complete rollback",
    );
    for (const rollback of rollbacks) await db.exec(rollback);

    // Every object is gone: the catalog is the one we started from.
    assert.deepEqual(await catalog(db), baseline);
    for (const name of NEW_TABLES) assert.equal(await tableExists(db, name), false, name);
    for (const name of NEW_FUNCTIONS) assert.equal(await functionExists(db, name), false, name);
    assert.equal(await columnExists(db, "user_category_remaps", "held"), false);
    assert.equal(await triggerExists(db, "hold_legacy_category_rule"), false);

    // Pre-existing rows are intact, and so are the rules created while the
    // migrations were applied; only the held marker went with its column.
    const dataAfter = await dataSnapshot(db);
    for (const table of PREEXISTING.filter((name) => name !== "user_category_remaps"))
      assert.deepEqual(dataAfter[table], dataBefore[table], table);
    assert.deepEqual(dataAfter.users, dataBefore.users);
    assert.deepEqual(dataAfter.user_category_remaps, without(dataWhileApplied.user_category_remaps, "held"));
    assert.deepEqual(
      await rules(db),
      rulesWhileApplied.map((line) => line.replace(/\|(true|false)$/, "|")),
    );
    const before = new Map(dataBefore.user_category_remaps.map((row) => [row.id, row]));
    for (const row of dataAfter.user_category_remaps.filter((entry) => before.has(entry.id))) {
      const original = before.get(row.id);
      assert.equal(row.to_category_name, original.to_category_name);
      assert.equal(row.from_category_name, original.from_category_name);
      assert.deepEqual(row.created_at, original.created_at);
    }
    // After the rollback a client writes rules directly again, as before.
    await request(db, legacyApp(alice), async () => {
      const retargeted = await legacyUpsert(db, alice, "expense", "shopping", "electronics", 5);
      assert.equal(retargeted.rows[0].to_category_name, "electronics");
    });
    // Rolling back a second time is harmless.
    for (const rollback of rollbacks) await db.exec(rollback);
    assert.deepEqual(await catalog(db), baseline);

    // The three migrations apply again on the rolled-back database and work.
    await db.exec(sql.choices);
    await db.exec(sql.learning);
    await db.exec(sql.hold);
    assert.deepEqual(await catalog(db), applied);
    assert.equal((await tableRows(db, "user_category_choices")).length, 0);
    assert.equal((await tableRows(db, "user_classification_preferences")).length, 0);
    assert.ok((await tableRows(db, "user_category_remaps")).every((row) => row.held === false));
    await recordChoice(db, alice, personalExpense, "groceries", "佐藤商店", "牛乳と卵");
    assert.equal(
      (await setPreference(db, alice, personalExpense, "groceries", "佐藤商店", null)).category_name,
      "groceries",
    );
    await request(db, legacyApp(alice), async () => {
      await legacyUpsert(db, alice, "expense", "gym", "health");
    });
    assert.ok((await rules(db)).includes(`${alice}|expense|gym|health|1|true`));
  }));

test("each migration refuses to apply twice and leaves nothing half-applied", () =>
  withDatabase(async (db) => {
    await db.exec(await migration(CHOICES));
    await db.exec(await migration(LEARNING));
    await db.exec(await migration(HOLD));
    const applied = await catalog(db);
    for (const name of [CHOICES, LEARNING, HOLD]) {
      await assert.rejects(db.exec(await migration(name)), /already exists/, name);
      // The two transactional files end their transaction on failure.
      await db.exec("rollback");
      assert.deepEqual(await catalog(db), applied, `${name} left the catalog unchanged`);
    }
  }));

/** The statements an older app sends, with their results, for comparison. */
async function legacyClientSession(db) {
  const results = [];
  const capture = async (label, run) => {
    try {
      const { rows, affectedRows } = await run();
      results.push([label, without(rows, "id", "created_at", "updated_at", "held"), affectedRows ?? null]);
    } catch (error) {
      results.push([label, `error: ${error.message}`]);
    }
  };
  await request(db, legacyApp(alice), async () => {
    await capture("insert new", () => legacyUpsert(db, alice, "expense", "dining", "coffee"));
    await capture("retarget existing", () => legacyUpsert(db, alice, "expense", "shopping", "electronics", 4));
    await capture("retarget own new", () => legacyUpsert(db, alice, "expense", "dining", "snacks", 2));
    await capture("plain update", () =>
      db.query(
        `update public.user_category_remaps set to_category_name = 'rent', use_count = 9
         where user_id = $1 and from_category_name = 'dining'
         returning from_category_name, to_category_name, use_count`,
        [alice],
      ),
    );
    await capture("insert for another user", () => legacyUpsert(db, bob, "expense", "dining", "coffee"));
    await capture("update another user's rule", () =>
      db.query(
        "update public.user_category_remaps set to_category_name = 'rent' where user_id = $1 returning from_category_name",
        [bob],
      ),
    );
    await capture("list", () =>
      db.query(
        `select user_id, transaction_type, from_category_name, to_category_name, use_count
         from public.user_category_remaps order by from_category_name`,
      ),
    );
    await capture("delete", () =>
      db.query(
        "delete from public.user_category_remaps where user_id = $1 and from_category_name = 'dining' returning from_category_name",
        [alice],
      ),
    );
    await capture("backtick is still rejected", () => legacyUpsert(db, alice, "expense", "a`b", "coffee"));
  });
  await request(db, { role: "anon", headers: {} }, async () => {
    await capture("anon list", () => db.query("select from_category_name from public.user_category_remaps"));
  });
  return results;
}

test("with 120000 and 130000 but not 140000, direct client rule writes behave exactly as before", async () => {
  const untouched = await productionLikeDatabase();
  const migrated = await productionLikeDatabase();
  try {
    await migrated.exec(await migration(CHOICES));
    await migrated.exec(await migration(LEARNING));
    assert.equal(await triggerExists(migrated, "hold_legacy_category_rule"), false);

    const expected = await legacyClientSession(untouched);
    const actual = await legacyClientSession(migrated);
    assert.deepEqual(actual, expected);
    // The comparison is not vacuous: the session really wrote and retargeted.
    assert.deepEqual(expected[1], [
      "retarget existing",
      [{ from_category_name: "shopping", to_category_name: "electronics", use_count: 4 }],
      1,
    ]);
    assert.match(expected[4][1], /row-level security/);

    // The stored rows are the same too; the new column is false on every one,
    // so no rule written by an older app is held without the third migration.
    assert.deepEqual(
      without(await tableRows(migrated, "user_category_remaps", "user_id, from_category_name"), "id", "created_at", "updated_at", "held"),
      without(await tableRows(untouched, "user_category_remaps", "user_id, from_category_name"), "id", "created_at", "updated_at"),
    );
    assert.deepEqual(
      (await tableRows(migrated, "user_category_remaps")).map((row) => row.held),
      [false, false],
    );
    // The one client-visible difference: "select *" now carries the column.
    await request(migrated, legacyApp(alice), async () => {
      const { rows } = await migrated.query("select * from public.user_category_remaps");
      const columnsBefore = Object.keys((await tableRows(untouched, "user_category_remaps"))[0]);
      assert.deepEqual(Object.keys(rows[0]).filter((name) => !columnsBefore.includes(name)), ["held"]);
    });
  } finally {
    await untouched.close();
    await migrated.close();
  }
});

test("rolling back 140000 alone leaves held rules held and restores direct writes", () =>
  withDatabase(async (db) => {
    await db.exec(await migration(CHOICES));
    await db.exec(await migration(LEARNING));
    const hold = await migration(HOLD);
    await db.exec(hold);
    await request(db, legacyApp(alice), () => legacyUpsert(db, alice, "expense", "dining", "coffee"));
    await request(db, legacyApp(bob), () => legacyUpsert(db, bob, "income", "bonus", "salary"));
    const held = (await rules(db)).filter((line) => line.endsWith("|true"));
    assert.equal(held.length, 2);

    await db.exec(rollbackStatements(hold));

    assert.equal(await triggerExists(db, "hold_legacy_category_rule"), false);
    assert.equal(await functionExists(db, "hold_legacy_category_rule"), false);
    // The other two migrations are untouched.
    assert.ok(await columnExists(db, "user_category_remaps", "held"));
    for (const name of NEW_TABLES) assert.ok(await tableExists(db, name));
    assert.deepEqual((await rules(db)).filter((line) => line.endsWith("|true")), held);
    // A later direct write is stored as sent and does not release a held rule
    // unless the client names the column, which older apps never do.
    await request(db, legacyApp(alice), async () => {
      await legacyUpsert(db, alice, "expense", "dining", "snacks", 2);
      await legacyUpsert(db, alice, "expense", "travel", "transport");
    });
    assert.deepEqual(
      (await rules(db)).filter((line) => line.startsWith(alice)),
      [
        `${alice}|expense|dining|snacks|2|true`,
        `${alice}|expense|shopping|groceries|3|false`,
        `${alice}|expense|travel|transport|1|false`,
      ],
    );
  }));

test("rolling back 130000 before 140000 breaks direct rule writes, as its header warns", () =>
  withDatabase(async (db) => {
    await db.exec(await migration(CHOICES));
    const learning = await migration(LEARNING);
    await db.exec(learning);
    await db.exec(await migration(HOLD));
    assert.match(learning.split("begin;")[0], /first roll back 20261209140000_hold_legacy_category_rules\.sql/);

    // The wrong order is accepted by Postgres: nothing tracks that the trigger
    // function writes the column. This is why the order is documented.
    await db.exec(rollbackStatements(learning));
    await assert.rejects(
      request(db, legacyApp(alice), () => legacyUpsert(db, alice, "expense", "dining", "coffee")),
      /held/,
    );
    // Rolling back 140000 afterwards repairs it.
    await db.exec(rollbackStatements(await migration(HOLD)));
    await request(db, legacyApp(alice), () => legacyUpsert(db, alice, "expense", "dining", "coffee"));
    assert.ok((await rules(db)).includes(`${alice}|expense|dining|coffee|1|`));
  }));

const FUNCTION_CALLS = {
  record_user_category_choice: [
    "select public.record_user_category_choice($1, $2, 'groceries', 'other', 'k', 'd', 'correction')",
    [alice, personalExpense],
  ],
  set_user_classification_preference: [
    "select * from public.set_user_classification_preference($1, $2, 'groceries', '佐藤商店', null)",
    [alice, personalExpense],
  ],
  match_user_category_choices: [
    "select * from public.match_user_category_choices($1, null, 'expense', $2, null, null, 6)",
    [alice, merchantId],
  ],
  rename_user_category_learning: [
    "select public.rename_user_category_learning($1, 'expense', 'groceries', 'food')",
    [alice],
  ],
  delete_user_category_learning: [
    "select public.delete_user_category_learning($1, 'expense', 'groceries')",
    [alice],
  ],
  hold_legacy_category_rule: ["select public.hold_legacy_category_rule()", []],
};

test("client roles cannot reach the new tables or functions, except the owner's own preferences", () =>
  withDatabase(async (db) => {
    await db.exec(await migration(CHOICES));
    await db.exec(await migration(LEARNING));
    await db.exec(await migration(HOLD));
    await recordChoice(db, alice, personalExpense, "groceries", "佐藤商店", "牛乳と卵");
    await recordChoice(db, bob, bobExpense, "salary", "études sarl", "salaire");
    const alicePreference = await setPreference(db, alice, personalExpense, "groceries", "佐藤商店", null);
    const bobPreference = await setPreference(db, bob, bobExpense, "salary", "études sarl", null);
    const bobShared = await setPreference(db, bob, sharedExpense, "rent", "مالك العقار", null);
    assert.ok(alicePreference.id && bobPreference.id && bobShared.id);

    const denied = /permission denied/;
    const writes = (table) => [
      `insert into public.${table} (user_id) values ('${alice}')`,
      `update public.${table} set category_name = 'hacked'`,
      `delete from public.${table}`,
      `truncate public.${table}`,
    ];
    for (const [role, user] of [
      ["anon", null],
      ["authenticated", alice],
      ["authenticated", bob],
    ]) {
      await request(db, { role, user }, async () => {
        // The evidence table: no read, no write, for anyone but the server.
        await assert.rejects(db.query("select * from public.user_category_choices"), denied, role);
        await assert.rejects(db.query("select count(*) from public.user_category_choices"), denied, role);
        for (const statement of writes("user_category_choices"))
          await assert.rejects(db.query(statement), denied, `${role}: ${statement}`);
        // The preferences table: no write at all.
        for (const statement of writes("user_classification_preferences"))
          await assert.rejects(db.query(statement), denied, `${role}: ${statement}`);
        if (role === "anon")
          await assert.rejects(db.query("select * from public.user_classification_preferences"), denied);
        // No function, with any argument.
        for (const [name, [statement, params]] of Object.entries(FUNCTION_CALLS))
          await assert.rejects(db.query(statement, params), denied, `${role}: ${name}`);
      });
    }

    // Row-level security: each user sees their own rows only, in every space,
    // whichever way the request carries its claims.
    for (const claims of ["legacy", "json"]) {
      const visibleTo = (user) =>
        request(db, { role: "authenticated", user, claims }, async () =>
          (await db.query("select id, user_id from public.user_classification_preferences order by id")).rows,
        );
      const toAlice = await visibleTo(alice);
      assert.deepEqual(toAlice.map((row) => row.user_id), [alice], claims);
      assert.deepEqual(toAlice.map((row) => row.id), [alicePreference.id]);
      const toBob = await visibleTo(bob);
      assert.deepEqual(new Set(toBob.map((row) => row.user_id)), new Set([bob]), claims);
      assert.equal(toBob.length, 2);
      // Alice is in the household Bob's preference belongs to; it is still his.
      assert.ok(!toAlice.some((row) => row.id === bobShared.id));
      assert.deepEqual(await visibleTo(carol), [], claims);
      // Asking for another user's rows by id or by user returns nothing.
      await request(db, { role: "authenticated", user: alice, claims }, async () => {
        for (const [filter, value] of [
          ["id", bobPreference.id],
          ["user_id", bob],
          ["household_id", home],
        ]) {
          const { rows } = await db.query(
            `select 1 from public.user_classification_preferences where ${filter} = $1`,
            [value],
          );
          assert.equal(rows.length, 0, `${claims}: ${filter}`);
        }
      });
      // A signed-in request without a subject sees nothing rather than everything.
      assert.deepEqual(await visibleTo(null), [], claims);
    }

    // The server role is not restricted, and nothing above changed any row.
    await asService(db, async () => {
      assert.equal((await db.query("select 1 from public.user_category_choices")).rows.length, 2);
      assert.equal((await db.query("select 1 from public.user_classification_preferences")).rows.length, 3);
    });
  }));

test("the access checks above are not vacuous: without the revokes the API roles would have access", () =>
  withDatabase(async (db) => {
    // A table and a function created the same way, with no revoke.
    await db.exec(`
      create table public.verify_open_table (id uuid primary key default gen_random_uuid(), user_id uuid);
      create function public.verify_open_function() returns integer language sql as $$ select 1 $$;
    `);
    await request(db, { role: "anon" }, async () => {
      await db.query("insert into public.verify_open_table (user_id) values ($1)", [alice]);
      assert.equal((await db.query("select public.verify_open_function() as value")).rows[0].value, 1);
    });
  }));

test("the new tables follow the lifecycle of the real transaction, space and account rows", () =>
  withDatabase(async (db) => {
    await db.exec(await migration(CHOICES));
    await db.exec(await migration(LEARNING));
    await recordChoice(db, alice, personalExpense, "groceries", "佐藤商店", "牛乳と卵");
    await recordChoice(db, bob, sharedExpense, "rent", "مالك العقار", null);
    await recordChoice(db, bob, bobExpense, "salary", "études sarl", null);
    await setPreference(db, alice, personalExpense, "groceries", "佐藤商店", null);
    await setPreference(db, bob, sharedExpense, "rent", "مالك العقار", null);
    await setPreference(db, bob, bobExpense, "salary", "études sarl", null);
    const count = async (table) => (await tableRows(db, table)).length;

    // Deleting a transaction removes its evidence, never a preference.
    await db.query("delete from public.expenses where id = $1", [personalExpense]);
    assert.equal(await count("user_category_choices"), 2);
    assert.equal(await count("user_classification_preferences"), 3);
    // Deleting the canonical merchant keeps the learned rows (no foreign key).
    await db.query("delete from public.merchants where id = $1", [merchantId]);
    assert.equal(await count("user_classification_preferences"), 3);
    // Deleting a space removes what was learned in it. The transaction itself
    // survives (its space is set null), so the evidence must go by its own key.
    await db.query("delete from public.households where id = $1", [home]);
    assert.equal(
      (await db.query("select household_id from public.expenses where id = $1", [sharedExpense])).rows[0].household_id,
      null,
    );
    assert.equal(await count("user_category_choices"), 1);
    assert.equal(await count("user_classification_preferences"), 2);
    // Deleting an account removes everything it learned.
    await db.query("delete from auth.users where id = $1", [bob]);
    assert.equal(await count("user_category_choices"), 0);
    assert.deepEqual(
      (await tableRows(db, "user_classification_preferences")).map((row) => row.user_id),
      [alice],
    );
  }));
