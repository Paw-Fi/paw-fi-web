// The balance a wallet keeps when its bank is disconnected (20261226010200).
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (name) => readFile(migrationFixtureURL(name), "utf8");
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("a disconnected wallet keeps the bank balance, also of an overpaid card or loan", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated;
    create table public.bank_connections(id uuid primary key, metadata jsonb, household_id uuid);
    create table public.bank_accounts(id uuid primary key, user_id uuid, bank_connection_id uuid,
      provider text, provider_persistent_account_id text, name text, mask text, type text, subtype text,
      currency text, status text, provider_balance_current_cents bigint);
    create table public.accounts(id uuid primary key, user_id uuid, household_id uuid, currency text,
      opening_balance_cents bigint not null, linked_bank_account_id uuid, is_archived boolean);
    create table public.expenses(user_id uuid, provider text, provider_fields jsonb, date date);
    -- What the wallet's own rows add up to: 30.00 spent.
    create function public.recurring_user_wall_now_v1(uuid) returns timestamp
      language sql as $$ select timestamp '2026-12-10 09:00' $$;
    create function public.get_wallet_ledger_totals_v1(uuid, uuid, uuid[], text, date)
      returns table(income_in_cents bigint, expense_out_cents bigint, transfer_in_cents bigint, transfer_out_cents bigint)
      language sql as $$ select 0::bigint, 3000::bigint, 0::bigint, 0::bigint $$;
  `);
  await db.exec(await read("20261224103000_bank_reconnect_keeps_wallet.sql"));
  await db.exec(await read("20261226010200_overpaid_card_balance_at_disconnect.sql"));

  let id = 100;
  for (const [type, bankCents, walletCents] of [
    ["credit", 32010, -32010],
    ["credit", -5000, 5000],
    [" Loan ", -100, 100],
    ["loan", 900000, -900000],
    ["credit", 0, 0],
    ["depository", 4000, 4000],
    ["depository", -4000, -4000],
    ["credit", null, 700 - 3000],
  ]) {
    const [bank, wallet, connection] = [uuid(id++), uuid(id++), uuid(id++)];
    await db.query("insert into public.bank_connections values ($1)", [connection]);
    await db.query(
      `insert into public.bank_accounts(id, user_id, bank_connection_id, provider, name, type, currency, status,
         provider_balance_current_cents) values ($1, $2, $3, 'plaid', 'Card', $4, 'EUR', 'active', $5)`,
      [bank, uuid(1), connection, type, bankCents],
    );
    await db.query("insert into public.accounts values ($1, $2, null, 'EUR', 700, $3, false)", [wallet, uuid(1), bank]);
    await db.query("delete from public.bank_accounts where id = $1", [bank]);
    const { rows: [row] } = await db.query(
      "select opening_balance_cents::int as opening, linked_bank_account_id as linked from public.accounts where id = $1",
      [wallet],
    );
    assert.deepEqual([row.opening - 3000, row.linked], [walletCents, null], `${type} ${bankCents}`);
  }
  // Nobody can call the trigger function directly.
  const { rows: [grants] } = await db.query(
    "select has_function_privilege('authenticated', 'public.bank_account_removal_keeps_wallet_v1()', 'execute') as allowed",
  );
  assert.equal(grants.allowed, false);
});
