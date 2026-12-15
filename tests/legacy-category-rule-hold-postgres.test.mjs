import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "00000000-0000-0000-0000-0000000000a1";
const other = "00000000-0000-0000-0000-0000000000a2";
const activeRule = "00000000-0000-0000-0000-0000000000e1";
const otherRule = "00000000-0000-0000-0000-0000000000e2";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const migration = (name) => readFile(migrationFixtureURL(name), "utf8");
const holdMigration = "20261209140000_hold_legacy_category_rules.sql";

/** The rollback statements a migration documents in its header comment. */
function rollbackStatements(sql) {
  const lines = sql.split("\n");
  const header = lines.slice(0, lines.findIndex((line) => !line.startsWith("--")));
  return header
    .filter((line) => line.startsWith("--   "))
    .map((line) => line.slice(5))
    .join("\n");
}

/** The real rules table with its row-level policies, then both new migrations. */
async function database({ hold = true } = {}) {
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
      id uuid primary key, user_id uuid, household_id uuid, category text,
      type public.transaction_type not null default 'expense', merchant_id uuid,
      merchant text, raw_text text, amount_cents bigint, currency text, date date,
      deleted_at timestamptz
    );
    insert into auth.users values ('${owner}'), ('${other}');
  `);
  await db.exec(await migration("20260302_user_category_remaps.sql"));
  await db.exec(`
    grant usage on schema public, auth to anon, authenticated, service_role;
    grant select, insert, update, delete on public.user_category_remaps to authenticated, service_role;
    insert into public.user_category_remaps
      (id, user_id, transaction_type, from_category_name, to_category_name, use_count)
    values
      ('${activeRule}', '${owner}', 'expense', 'shopping', 'groceries', 3),
      ('${otherRule}', '${other}', 'expense', 'shopping', 'gifts', 1);
  `);
  await db.exec(await migration("20261209120000_user_category_choices.sql"));
  await db.exec(await migration("20261209130000_category_learning.sql"));
  if (hold) await db.exec(await migration(holdMigration));
  return db;
}

async function withDatabase(run, options) {
  const db = await database(options);
  try {
    await run(db);
  } finally {
    await db.close();
  }
}

/** Runs statements the way a request arrives through the data API. */
async function request(db, { role, user = null, headers }, run) {
  const setting = (name, value) =>
    db.query("select set_config($1, $2, false)", [name, value ?? ""]);
  await setting("request.jwt.claim.sub", user);
  await setting("request.jwt.claim.role", role);
  await setting(
    "request.headers",
    typeof headers === "string" ? headers : JSON.stringify(headers ?? {}),
  );
  await db.exec(`set role ${role}`);
  try {
    return await run();
  } finally {
    await db.exec("reset role");
    for (const name of ["request.jwt.claim.sub", "request.jwt.claim.role", "request.headers"])
      await setting(name, "");
  }
}

const legacyApp = (user = owner) => ({
  role: "authenticated",
  user,
  headers: { "x-client-info": "supabase-flutter/2.9.1", "user-agent": "Dart/3.6" },
});
const edgeFunction = (name) => ({
  role: "service_role",
  headers: { "x-client-info": name },
});

/** The upsert older app versions send when the user answers their prompt. */
const legacyUpsert = (db, user, from, to, useCount = 1) =>
  db.query(
    `insert into public.user_category_remaps
       (user_id, transaction_type, from_category_name, to_category_name, use_count, last_used_at)
     values ($1, 'expense', $2, $3, $4, now())
     on conflict (user_id, transaction_type, from_category_name) do update set
       to_category_name = excluded.to_category_name,
       use_count = excluded.use_count,
       last_used_at = excluded.last_used_at
     returning from_category_name, to_category_name, held`,
    [user, from, to, useCount],
  );

const rules = async (db, user = owner) =>
  (
    await db.query(
      `select from_category_name, to_category_name, held, use_count
       from public.user_category_remaps where user_id = $1 order by from_category_name`,
      [user],
    )
  ).rows.map((row) => Object.values(row).join("|"));

test("a new rule written directly by a client is stored held", () =>
  withDatabase(async (db) => {
    await request(db, legacyApp(), async () => {
      const { rows } = await legacyUpsert(db, owner, "dining", "coffee");
      assert.deepEqual(rows, [{ from_category_name: "dining", to_category_name: "coffee", held: true }]);
      // A client cannot ask for the rule to be active.
      await db.query(
        `insert into public.user_category_remaps
           (user_id, transaction_type, from_category_name, to_category_name, held)
         values ($1, 'income', 'gift', 'bonus', false)`,
        [owner],
      );
    });
    assert.deepEqual(await rules(db), [
      "dining|coffee|true|1",
      "gift|bonus|true|1",
      "shopping|groceries|false|3",
    ]);
  }));

test("a direct client update keeps the stored target and state", () =>
  withDatabase(async (db) => {
    await request(db, legacyApp(), async () => {
      // The older app's upsert on a rule that already exists and is active.
      const { rows } = await legacyUpsert(db, owner, "shopping", "electronics", 4);
      assert.deepEqual(rows, [{ from_category_name: "shopping", to_category_name: "groceries", held: false }]);
      // The same on a rule that is held.
      await legacyUpsert(db, owner, "dining", "coffee");
      await legacyUpsert(db, owner, "dining", "snacks", 2);
      // A plain update cannot retarget or activate either.
      const updated = await db.query(
        `update public.user_category_remaps set to_category_name = 'rent', held = not held, use_count = 9
         where user_id = $1 returning from_category_name`,
        [owner],
      );
      assert.equal(updated.rows.length, 2);
    });
    assert.deepEqual(await rules(db), ["dining|coffee|true|9", "shopping|groceries|false|9"]);
  }));

test("a direct client delete is allowed", () =>
  withDatabase(async (db) => {
    await request(db, legacyApp(), async () => {
      await legacyUpsert(db, owner, "dining", "coffee");
      await db.query(
        "delete from public.user_category_remaps where user_id = $1 and from_category_name in ('dining', 'shopping')",
        [owner],
      );
    });
    assert.deepEqual(await rules(db), []);
  }));

test("a direct client write never fails, whatever the request headers hold", () =>
  withDatabase(async (db) => {
    const headers = [
      undefined,
      {},
      { "x-client-info": null },
      { "x-client-info": 42 },
      { "x-client-info": "Moneko-Manage-User-Categories " },
      "",
      "not json",
      "[1, 2]",
      '"moneko-manage-user-categories"',
    ];
    for (const [index, value] of headers.entries())
      await request(db, { ...legacyApp(), headers: value }, async () => {
        const { rows } = await legacyUpsert(db, owner, `from-${index}`, "coffee");
        assert.equal(rows[0].held, true, String(value));
        await legacyUpsert(db, owner, "shopping", "electronics");
      });
    assert.equal((await rules(db)).length, headers.length + 1);
    assert.ok((await rules(db)).includes("shopping|groceries|false|1"));
    // The role is not what the trigger keys on: with no request at all, as in
    // a SQL console, a write is treated the same way.
    await db.query(
      `insert into public.user_category_remaps (user_id, transaction_type, from_category_name, to_category_name)
       values ($1, 'income', 'gift', 'bonus')`,
      [owner],
    );
    assert.ok((await rules(db)).includes("gift|bonus|true|1"));
  }));

test("writes from the Moneko edge functions are not held", async () => {
  // The name the function really sends is the one the trigger must know.
  const source = await read("../supabase/functions/manage-user-categories/index.ts");
  assert.ok(source.includes('"X-Client-Info": "moneko-manage-user-categories"'));
  const trigger = await migration(holdMigration);
  for (const name of ["moneko-manage-user-categories", "moneko-update-expense"]) {
    assert.ok(trigger.includes(`'${name}'`));
    await withDatabase(async (db) => {
      await request(db, legacyApp(), () => legacyUpsert(db, owner, "dining", "coffee"));
      await request(db, edgeFunction(name), async () => {
        // save a new rule, retarget an existing one, activate a held one
        await db.query(
          `insert into public.user_category_remaps
             (user_id, transaction_type, from_category_name, to_category_name, held)
           values ($1, 'expense', 'travel', 'transport', false)`,
          [owner],
        );
        await legacyUpsert(db, owner, "shopping", "electronics", 4);
        await db.query(
          "update public.user_category_remaps set held = false where user_id = $1 and from_category_name = 'dining'",
          [owner],
        );
      });
      assert.deepEqual(await rules(db), [
        "dining|coffee|false|1",
        "shopping|electronics|false|4",
        "travel|transport|false|1",
      ]);
    });
  }
});

test("clients still only reach their own rules", () =>
  withDatabase(async (db) => {
    await request(db, legacyApp(), async () => {
      const visible = await db.query("select user_id from public.user_category_remaps");
      assert.deepEqual(visible.rows, [{ user_id: owner }]);
      await db.query("update public.user_category_remaps set use_count = 50");
      await db.query("delete from public.user_category_remaps where id = $1", [otherRule]);
      await assert.rejects(legacyUpsert(db, other, "dining", "coffee"), /row-level security/);
    });
    assert.deepEqual(await rules(db, other), ["shopping|gifts|false|1"]);
  }));

test("applying the migration leaves existing rules as they were", () =>
  withDatabase(async (db) => {
    const snapshot = async () =>
      (await db.query("select * from public.user_category_remaps order by id")).rows;
    const before = await snapshot();
    assert.deepEqual(before.map((row) => row.held), [false, false]);
    await db.exec(await migration(holdMigration));
    assert.deepEqual(await snapshot(), before);
  }, { hold: false }));

test("the documented rollback restores direct writes and keeps held rules", () =>
  withDatabase(async (db) => {
    await request(db, legacyApp(), () => legacyUpsert(db, owner, "dining", "coffee"));
    const sql = await migration(holdMigration);
    const rollback = rollbackStatements(sql);
    assert.equal(rollback.split("\n").length, 2);
    await db.exec(rollback);
    assert.equal(
      (
        await db.query(`
          select 1 from pg_trigger where tgname = 'hold_legacy_category_rule'
          union all select 1 from pg_proc where proname = 'hold_legacy_category_rule'`)
      ).rows.length,
      0,
    );
    await request(db, legacyApp(), async () => {
      await legacyUpsert(db, owner, "travel", "transport");
      await legacyUpsert(db, owner, "shopping", "electronics", 4);
    });
    assert.deepEqual(await rules(db), [
      "dining|coffee|true|1",
      "shopping|electronics|false|4",
      "travel|transport|false|1",
    ]);
    // Rolling back twice is harmless, and the migration applies again.
    await db.exec(rollback);
    await db.exec(sql);
    await request(db, legacyApp(), () => legacyUpsert(db, owner, "gym", "health"));
    assert.ok((await rules(db)).includes("gym|health|true|1"));
  }));
