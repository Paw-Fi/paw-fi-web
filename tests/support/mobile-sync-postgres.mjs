// Production SQL for the mobile sync and transaction reads, loaded into
// PostgreSQL (PGlite, or a real server for the concurrency tests) with
// minimal relational fixtures.
import { migrationFixtureURL } from "../../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

export const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");
// The cleanup that becomes a migration only after the forced update.
export const dropLegacyMobileReads = () =>
  readFile(new URL("../../supabase/scripts/after_forced_update/drop_legacy_mobile_reads.sql", import.meta.url), "utf8");

export const sources = {
  deltaV2: await migration("20260719104623_mobile_delta_v2_classification_fields.sql"),
  badges: await migration("20260719151000_plaid_recurring_transaction_badges.sql"),
  parentId: await migration("20260722122000_surface_parent_recurring_id_in_mobile_feeds.sql"),
  occurrence: await migration("20260726140000_recurring_occurrence_transaction_feed_v5.sql"),
  pageV2: await migration("20260716230000_plaid_analytics_classification.sql"),
  logo: await migration("20260918120000_plaid_merchant_identity_enrichment.sql"),
  merchant: await migration("20261201120000_transaction_category_icon.sql"),
  transferTime: await migration("20261001121000_account_transfer_time_read_sync.sql"),
  saveKey: await migration("20261210130000_transaction_save_key_read_payloads.sql"),
};

export function productionFunction(source, name) {
  const match = new RegExp(
    `create or replace function public\\.${name}\\(`,
    "i",
  ).exec(source);
  assert.ok(match, `production function ${name}`);
  const end = source.indexOf("\n$$;", match.index);
  assert.ok(end > match.index, `end of production function ${name}`);
  return source.slice(match.index, end + 4);
}

export const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ids = {
  alice: uuid(1),
  bob: uuid(2),
  carol: uuid(3),
  shared: uuid(10),
  otherSpace: uuid(11),
  aliceContact: uuid(20),
  bobContact: uuid(21),
  orphanContact: uuid(22),
  merchant: uuid(30),
  wallet: uuid(40),
  wallet2: uuid(41),
  bankAccount: uuid(42),
  transferPersonal: uuid(50),
  transferShared: uuid(51),
};
export const row = {
  alicePersonal: uuid(100),
  aliceContactPersonal: uuid(101),
  aliceSharedFull: uuid(102),
  aliceSharedPrivate: uuid(103),
  aliceSharedBalances: uuid(104),
  aliceDeleted: uuid(105),
  bobPersonal: uuid(106),
  bobSharedFull: uuid(107),
  bobSharedPrivate: uuid(108),
  bobContactShared: uuid(109),
  aliceTemplate: uuid(110),
  alicePlaid: uuid(111),
  carolOtherSpace: uuid(112),
  orphanShared: uuid(113),
  bobSharedDeleted: uuid(114),
};

export async function database(t) {
  const db = new PGlite();
  t?.after(() => db.close());
  return prepare(db);
}

/// Loads the fixture schema, the production functions and the seed rows into
/// any client with `exec(sql)` and `query(sql, params)`: PGlite, or a
/// connection to a real PostgreSQL server.
export async function prepare(db) {
  await db.exec(`
    -- Roles belong to the whole server: a second database on the same
    -- server finds them already there.
    do $roles$
    declare v_role text;
    begin
      foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
        if not exists (select 1 from pg_roles where rolname = v_role) then
          execute format('create role %I', v_role);
        end if;
      end loop;
    end
    $roles$;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('test.uid', true), '')::uuid $$;
    create type public.privacy_scope as enum ('private', 'balances_only', 'full');
    create schema cron;
    create function cron.schedule(text, text, text) returns bigint
      language sql as 'select 1::bigint';
    create table auth.users(id uuid primary key);
    create table public.households(id uuid primary key);
    create table public.user_contacts(id uuid primary key, user_id uuid);
    create table public.household_members(household_id uuid, user_id uuid);
    create table public.merchants(id uuid primary key, domain text, logo_identifier text);
    create table public.accounts(id uuid primary key, name text, icon text, color text);
    create table public.account_transfer_sync_tombstones(
      id uuid primary key, created_by_user_id uuid, household_id uuid,
      deleted_at timestamptz not null default now());
    create table public.account_transfers(
      id uuid primary key, household_id uuid, created_by_user_id uuid,
      from_account_id uuid, to_account_id uuid, date date, time time,
      amount_cents bigint, currency text, note text,
      created_at timestamptz default now(), updated_at timestamptz default now());
    create table public.expenses(
      id uuid primary key, contact_id uuid, user_id uuid, household_id uuid,
      date date not null, amount_cents bigint not null, currency text,
      category text, created_at timestamptz not null, updated_at timestamptz,
      deleted_at timestamptz, raw_text text, merchant text, breakdown jsonb,
      receipt_image_url text, split_group_id uuid, bank_account_id uuid,
      account_id uuid, type text default 'expense',
      analytics_class text default 'consumer_spend',
      analytics_is_final boolean default true,
      analytics_spending_multiplier smallint default 1,
      analytics_counts_toward_income boolean default false,
      is_recurring boolean default false,
      privacy_scope public.privacy_scope default 'full',
      provider text, provider_transaction_id text, provider_fields jsonb,
      parent_recurring_id uuid, scheduled_occurrence_date date,
      recurring_confirmed_at timestamptz, recurring_confirmation_source text,
      merchant_id uuid, merchant_structured_name text, category_icon_key text,
      idempotency_key text);
    alter table public.expenses enable row level security;
    create policy "Users can view expenses and income with privacy" on public.expenses
      for select using (
        user_id = (select auth.uid())
        or (household_id is not null and privacy_scope = 'full' and exists (
          select 1 from public.household_members membership
          where membership.household_id = expenses.household_id
            and membership.user_id = (select auth.uid()))));
    create policy "Users can view contact-owned expenses" on public.expenses
      for select to authenticated using (
        deleted_at is null and exists (
          select 1 from public.user_contacts uc
          where uc.id = expenses.contact_id and uc.user_id = (select auth.uid())));
    create policy "Deleted transactions are hidden" on public.expenses
      as restrictive for select using (deleted_at is null);
    grant usage on schema public, auth to authenticated;
    grant select on all tables in schema public to authenticated;
  `);
  for (const [source, name] of [
    [sources.deltaV2, "get_mobile_delta_v2"],
    [sources.badges, "get_mobile_delta_v3"],
    [sources.parentId, "get_mobile_delta_v4"],
    [sources.occurrence, "get_mobile_delta_v5"],
    [sources.logo, "expense_merchant_logo_url"],
    [sources.merchant, "enrich_merchant_identity_items"],
    [sources.transferTime, "enrich_wallet_transfer_time_items"],
    [sources.saveKey, "enrich_transaction_save_key_items"],
    [sources.saveKey, "get_mobile_delta_v6"],
    [sources.pageV2, "get_user_transactions_page_v2"],
    [sources.badges, "get_user_transactions_page_v3"],
    [sources.parentId, "get_user_transactions_page_v4"],
    [sources.occurrence, "get_user_transactions_page_v5"],
    [sources.saveKey, "get_user_transactions_page_v6"],
    [sources.transferTime, "get_mobile_transfer_delta_v1"],
  ]) {
    await db.exec(productionFunction(source, name));
  }
  await db.exec(
    "grant execute on all functions in schema public to authenticated;",
  );
  await seed(db);
  return db;
}

async function seed(db) {
  await db.exec(`
    insert into auth.users values ('${ids.alice}'), ('${ids.bob}'), ('${ids.carol}');
    insert into public.households values ('${ids.shared}'), ('${ids.otherSpace}');
    insert into public.user_contacts values
      ('${ids.aliceContact}', '${ids.alice}'),
      ('${ids.bobContact}', '${ids.bob}'),
      ('${ids.orphanContact}', null);
    insert into public.household_members values
      ('${ids.shared}', '${ids.alice}'), ('${ids.shared}', '${ids.bob}'),
      ('${ids.otherSpace}', '${ids.carol}');
    insert into public.merchants values
      ('${ids.merchant}', 'cafe.example', 'https://plaid-merchant-logos.plaid.com/cafe.png');
    insert into public.accounts values
      ('${ids.wallet}', 'Cash', 'cash', 'blue'), ('${ids.wallet2}', 'Bank', 'bank', 'red');
    insert into public.account_transfers(
      id, household_id, created_by_user_id, from_account_id, to_account_id,
      date, amount_cents, currency)
    values
      ('${ids.transferPersonal}', null, '${ids.alice}', '${ids.wallet}', '${ids.wallet2}', '2026-11-01', 500, 'EUR'),
      ('${ids.transferShared}', '${ids.shared}', '${ids.bob}', '${ids.wallet}', '${ids.wallet2}', '2026-11-02', 700, 'EUR');
  `);
  const rows = [
    // id, contact, user, household, privacy, minute, extra columns
    [row.alicePersonal, null, ids.alice, null, "full", 1, { merchant_id: ids.merchant, idempotency_key: "mobile:optimistic_1", category_icon_key: "coffee" }],
    [row.aliceContactPersonal, ids.aliceContact, null, null, "full", 2, {}],
    [row.aliceSharedFull, null, ids.alice, ids.shared, "full", 3, { split_group_id: uuid(900) }],
    [row.aliceSharedPrivate, null, ids.alice, ids.shared, "private", 4, { raw_text: "private gift" }],
    [row.aliceSharedBalances, null, ids.alice, ids.shared, "balances_only", 5, { raw_text: "salary detail" }],
    [row.aliceDeleted, null, ids.alice, null, "full", 6, { deleted_at: "2026-11-01T00:06:30Z" }],
    [row.bobPersonal, null, ids.bob, null, "full", 7, {}],
    [row.bobSharedFull, null, ids.bob, ids.shared, "full", 8, {}],
    [row.bobSharedPrivate, null, ids.bob, ids.shared, "private", 9, { raw_text: "bob secret" }],
    [row.bobContactShared, ids.bobContact, null, ids.shared, "full", 10, {}],
    [row.aliceTemplate, null, ids.alice, null, "full", 11, { is_recurring: true, provider_fields: JSON.stringify({ source: "plaid_recurring_template", bank_account_id: ids.bankAccount, transaction_ids: ["plaid-tx-1"] }) }],
    [row.alicePlaid, null, ids.alice, null, "full", 12, { provider: "plaid", bank_account_id: ids.bankAccount, provider_transaction_id: "plaid-tx-1", parent_recurring_id: row.aliceTemplate, scheduled_occurrence_date: "2026-11-01" }],
    [row.carolOtherSpace, null, ids.carol, ids.otherSpace, "full", 13, {}],
    [row.orphanShared, ids.orphanContact, null, ids.shared, "full", 14, {}],
    [row.bobSharedDeleted, null, ids.bob, ids.shared, "full", 15, { deleted_at: "2026-11-01T00:15:30Z" }],
  ];
  for (const [id, contact, user, household, privacy, minute, extra] of rows) {
    const columns = {
      id,
      contact_id: contact,
      user_id: user,
      household_id: household,
      privacy_scope: privacy,
      date: "2026-11-01",
      amount_cents: 1000 + minute,
      currency: "EUR",
      category: "food",
      raw_text: `row ${minute}`,
      created_at: `2026-11-01T00:${String(minute).padStart(2, "0")}:00Z`,
      updated_at: `2026-11-01T00:${String(minute).padStart(2, "0")}:00Z`,
      ...extra,
    };
    const names = Object.keys(columns);
    await db.query(
      `insert into public.expenses(${names.join(", ")})
       values (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
      Object.values(columns),
    );
  }
}

export async function as(db, userId, sql, params = []) {
  await db.exec(`set test.uid = '${userId}'; set role authenticated;`);
  try {
    const result = await db.query(sql, params);
    return result.rows;
  } finally {
    await db.exec("reset role;");
  }
}

export async function delta(db, version, userId, { since = null, sinceId = null, limit = 500 } = {}) {
  const [{ payload }] = await as(
    db,
    userId,
    `select public.get_mobile_delta_${version}($1, $2, $3, $4) as payload`,
    [userId, since, sinceId, limit],
  );
  return payload;
}

export async function page(db, userId, householdId) {
  const [{ payload }] = await as(
    db,
    userId,
    "select public.get_user_transactions_page_v6($1, $2) as payload",
    [userId, householdId],
  );
  return payload.items;
}

