import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const actor = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const space = "33333333-3333-4333-8333-333333333333";

test("Siri SQL returns one exact, complete snapshot under the current Space's privacy rules", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table public.households (id uuid primary key, owner_id uuid, is_portfolio boolean);
    create table public.household_members (household_id uuid, user_id uuid);
    create table public.expenses (
      household_id uuid, user_id uuid, currency text, category text, date date,
      deleted_at timestamptz, analytics_is_final boolean,
      analytics_spending_multiplier smallint, amount_cents bigint, privacy_scope text
    );
  `);
  await db.exec(await readFile(new URL(
    "../supabase/migrations/20261214120000_siri_spending_snapshot.sql", import.meta.url,
  ), "utf8"));
  await db.query("insert into public.households values ($1,$2,false)", [space, other]);
  await db.query("insert into public.household_members values ($1,$2)", [space, actor]);
  await db.query(`
    insert into public.expenses
    select $1::uuid, $2::uuid, 'EUR', ' Food ', '2026-02-26'::date, null, true, 1, 100, 'private'
    from generate_series(1,1205)
  `, [space, actor]);
  await db.query(`
    insert into public.expenses values
      ($1,$2,'EUR','food','2026-02-27',null,true,-1,500,'full'),
      ($1,$2,'EUR','food','2026-02-28',null,true,1,999999,'balances_only'),
      ($1,$2,'EUR','food','2026-03-05',null,true,1,700,'full'),
      ($1,$2,'USD','food','2026-02-26',null,true,1,9007199254740991,'full'),
      ($1,$2,'USD','food','2026-02-27',null,true,1,2,'full'),
      ($1,$2,'USD','food','2026-02-28',null,true,-1,9007199254740991,'full'),
      ($1,$2,'USD','food','2026-02-28',null,true,0,500,'full')
  `, [space, other]);

  const snapshot = async () => (await db.query(`
    select public.siri_spending_snapshot_v1($1,$2,'2026-02-25','2026-02-28','2026-03-24',null) as result
  `, [actor, space])).rows[0].result;
  const rows = await snapshot();
  assert.deepEqual(rows.sort((a, b) => a.currency.localeCompare(b.currency)), [
    { currency: "EUR", category: "food", transaction_count: 1206, spending_cents: "120000", cycle_cents: "120700", valid: true },
    { currency: "USD", category: "food", transaction_count: 3, spending_cents: "2", cycle_cents: "2", valid: true },
  ]);
  assert.equal((await db.query(`
    select has_function_privilege(
      'authenticated','public.siri_spending_snapshot_v1(uuid,uuid,date,date,date,text)','execute'
    ) as allowed
  `)).rows[0].allowed, false);

  await db.query("update public.households set is_portfolio = true where id=$1", [space]);
  assert.deepEqual(await snapshot(), [
    { currency: "EUR", category: "food", transaction_count: 1205, spending_cents: "120500", cycle_cents: "120500", valid: true },
  ]);
  await db.query("delete from public.household_members where household_id=$1", [space]);
  assert.equal(await snapshot(), null);
});
