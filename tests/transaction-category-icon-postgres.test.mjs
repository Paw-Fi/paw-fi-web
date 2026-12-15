import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

test("the transaction owns its icon through snapshots, edits and authorized projections", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create table expenses (id uuid primary key, user_id uuid, category text, type text,
        amount_cents bigint, user_overrides jsonb, merchant_id uuid, merchant_structured_name text);
      create table user_transaction_categories (user_id uuid, name text, transaction_type text, icon_key text);
      create table merchants (id uuid, domain text, logo_identifier text);
      create function expense_merchant_logo_url(text) returns text language sql as 'select $1';
      insert into expenses(id, category) values ('00000000-0000-0000-0000-000000000001', 'fuel for car');
    `);
    await db.exec(await readFile(new URL("../supabase/migrations-archive/20261201120000_transaction_category_icon.sql", import.meta.url), "utf8"));
    const user = "00000000-0000-0000-0000-000000000010";
    const expense = "00000000-0000-0000-0000-000000000002";
    await db.query("insert into user_transaction_categories values ($1, 'fuel for car', 'expense', 'gas')", [user]);
    await db.query("insert into expenses(id,user_id,category,user_overrides) values ($1,$2,'fuel for car','{\"merchant_auto_resolution_blocked\":true}')", [expense, user]);
    const read = async () => (await db.query("select category, category_icon_key, user_overrides from expenses where id = $1", [expense])).rows[0];
    await db.exec("update user_transaction_categories set icon_key = 'car'");
    await db.query("update expenses set amount_cents = 600 where id = $1", [expense]);
    assert.equal((await read()).category_icon_key, "gas");
    const { rows } = await db.query("select enrich_merchant_identity_items(jsonb_build_array(jsonb_build_object('id',$1::uuid,'category','fuel for car'))) -> 0 ->> 'category_icon_key' as icon", [expense]);
    assert.equal(rows[0].icon, "gas");
    const redacted = await db.query("select enrich_merchant_identity_items(jsonb_build_array(jsonb_build_object('id',$1::uuid))) -> 0 ->> 'category_icon_key' as icon", [expense]);
    assert.equal(redacted.rows[0].icon, null);
    await db.query(`update expenses set category = 'fuel for moto',
      user_overrides = '{"transaction_category_icon_key":"gas","preserve_transaction_overrides":true}' where id = $1`, [expense]);
    assert.deepEqual(await read(), { category: "fuel for moto", category_icon_key: "gas", user_overrides: { merchant_auto_resolution_blocked: true } });
    await db.query("update expenses set category = 'groceries' where id = $1", [expense]);
    assert.equal((await read()).category_icon_key, null);
    assert.equal((await db.query("select category_icon_key from expenses where id = '00000000-0000-0000-0000-000000000001'")).rows[0].category_icon_key, null);
  } finally {
    await db.close();
  }
});
