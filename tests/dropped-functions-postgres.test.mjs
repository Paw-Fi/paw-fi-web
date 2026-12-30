// PostgreSQL doesn't look at what a function body calls when a function is
// dropped: a caller that was overlooked fails only when someone uses it.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { asUser, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const migrations = new URL("../supabase/migrations/", import.meta.url);
// PostgreSQL keeps the first 63 characters of a name.
const inDatabase = (name) => name.toLowerCase().slice(0, 63);

test("nothing in the database names a function that has been dropped", async (t) => {
  const db = await fullSchema(t);
  const texts = async (sql) => (await db.query(sql)).rows;
  const existing = new Set((await texts("select proname as name from pg_proc")).map(({ name }) => name));
  const gone = new Set();
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql"))) {
    const sql = await readFile(new URL(file, migrations), "utf8");
    for (const [, name] of sql.matchAll(/^\s*drop function (?:if exists )?(?:public|private)\.(\w+)/gim)) {
      if (!existing.has(inDatabase(name))) gone.add(inDatabase(name));
    }
  }
  assert.ok(gone.has("get_user_transactions_page_v5") && gone.has("get_wallets_month_snapshot_v3"));

  const named = [];
  for (const { name, body } of await texts(`
    select p.oid::regprocedure::text as name, p.prosrc as body
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private')
    union all select 'view ' || viewname, definition from pg_views where schemaname in ('public', 'private')
    union all select 'policy ' || policyname, concat_ws(' ', qual, with_check) from pg_policies
    union all select 'job ' || jobname, command from cron.job`)) {
    const code = body.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const word of new Set(code.match(/\w+/g))) {
      if (gone.has(inDatabase(word))) named.push(`${name} names ${word}`);
    }
  }
  assert.deepEqual(named, []);
});

// Guarded by a test of get_wallets_month_snapshot_v3 until that was dropped.
test("money to or from others in the category Transfers counts, between own accounts it doesn't", async (t) => {
  const db = await fullSchema(t);
  const user = await createUser(db);
  const save = async (type, cents, own) => (await db.query(`
    insert into public.expenses(id, user_id, date, amount_cents, currency, category, type, classification_source, analytics_class)
    values ($1, $2, '2026-10-06', $3, 'THB', 'transfers', $4, $5, $6) returning analytics_class`,
    [newId(), user, cents, type, own ? "user_override" : null, own ?? null])).rows[0].analytics_class;

  assert.equal(await save("expense", 1000), "consumer_spend");
  assert.equal(await save("income", 600), "income");
  assert.equal(await save("expense", 9000, "transfer_out"), "transfer_out");
  assert.equal(await save("income", 9000, "transfer_in"), "transfer_in");

  const [{ sums }] = await asUser(db, user, "select public.get_user_transactions_summary_v2($1) as sums", [user]);
  assert.equal(sums.expense_total_cents, 1000);
  assert.equal(sums.income_total_cents, 600);
  assert.equal(sums.transaction_count, 4);
});
