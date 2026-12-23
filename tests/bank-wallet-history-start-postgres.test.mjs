// From which day a bank wallet's past balance is known (20261226010300).
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("a bank wallet's history starts with its first imported entry", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table public.bank_accounts(id uuid primary key, bank_connection_id uuid);
    create table public.accounts(id uuid primary key, linked_bank_account_id uuid);
    create table public.expenses(account_id uuid, bank_account_id uuid, provider text, date date,
      is_recurring boolean, deleted_at timestamptz);
  `);
  await db.exec(await readFile(migrationFixtureURL("20261226010300_bank_wallet_history_start.sql"), "utf8"));
  const [checking, unusedCard, otherBank, manual, reconnected] = [1, 2, 3, 4, 5].map(uuid);
  const bank = (n) => uuid(100 + n);
  await db.query(
    `insert into public.bank_accounts values ($1, $4), ($2, $4), ($3, $5), ($6, $7)`,
    [bank(1), bank(2), bank(3), uuid(900), uuid(901), bank(5), uuid(902)],
  );
  await db.query(
    `insert into public.accounts values ($1, $5), ($2, $6), ($3, $7), ($4, null), ($8, $9)`,
    [checking, unusedCard, otherBank, manual, bank(1), bank(2), bank(3), reconnected, bank(5)],
  );
  const row = (account, account_bank, provider, date, { recurring = false, deleted = null } = {}) =>
    db.query("insert into public.expenses values ($1, $2, $3, $4, $5, $6)", [
      account, account_bank, provider, date, recurring, deleted,
    ]);
  await row(checking, null, null, "2026-01-01"); // added by hand
  await row(checking, bank(1), "plaid", "2026-08-15", { deleted: "2026-09-01T00:00:00Z" });
  await row(checking, bank(1), "plaid", "2026-08-20", { recurring: true });
  await row(checking, bank(1), "plaid", "2026-09-04");
  await row(checking, bank(1), "plaid", "2026-10-04");
  await row(manual, null, null, "2026-02-01");
  // Imported before the bank was reconnected: no bank account any more.
  await row(reconnected, null, "plaid", "2026-05-06");
  await row(reconnected, bank(5), "plaid", "2026-11-06");

  const { rows } = await db.query(
    `select account_id, first_date::text from public.get_bank_wallet_history_starts_v1($1) order by account_id`,
    [[checking, unusedCard, otherBank, manual, reconnected]],
  );
  assert.deepEqual(rows.map((item) => [item.account_id, item.first_date]), [
    [checking, "2026-09-04"],
    // Never used, but the same connection was imported from that day.
    [unusedCard, "2026-09-04"],
    [otherBank, null],
    [reconnected, "2026-05-06"],
  ]);
  const { rows: [grants] } = await db.query(
    `select has_function_privilege('authenticated', 'public.get_bank_wallet_history_starts_v1(uuid[])', 'execute') as client,
       has_function_privilege('service_role', 'public.get_bank_wallet_history_starts_v1(uuid[])', 'execute') as server`,
  );
  assert.deepEqual([grants.client, grants.server], [false, true]);
});
