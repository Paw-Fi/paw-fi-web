// Isolated PostgreSQL fixture for Pockets V2. No connection to a deployed
// database. Pocket, rollover, revision and financial-read SQL is executed from
// the repository migrations; only auth, calendar and projection
// infrastructure is stubbed (same approach as pocket_carry_audit_regression_test).
import { migrationFixtureURL } from "./migration-fixture.mjs";
import { PGlite } from "npm:@electric-sql/pglite@0.3.14";

export const actor = "00000000-0000-0000-0000-000000000001";
export const member = "00000000-0000-0000-0000-000000000002";
export const space = "00000000-0000-0000-0000-000000000003";
export const outsider = "00000000-0000-0000-0000-000000000009";
const migrations = new URL("../migrations/", import.meta.url);

export function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function definition(
  db: PGlite,
  file: string,
  startText: string,
  rename?: [string, string],
) {
  const sql = await Deno.readTextFile(migrationFixtureURL(file));
  const start = sql.indexOf(startText);
  const end = sql.indexOf("$$;", start);
  assert(start >= 0 && end > start, `${file} definition missing`);
  let body = sql.slice(start, end + 3);
  if (rename) body = body.replace(rename[0], rename[1]);
  await db.exec(body);
}

/** Pre-V2 production state: the latest Pocket readers and writers. */
export async function legacyFixture(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select current_user::text $$;
    create table public.households (id uuid primary key, owner_id uuid, is_portfolio boolean not null default false);
    create table public.household_members (household_id uuid, user_id uuid, role text not null default 'member');
    create function public.is_member_of_household(p_id uuid) returns boolean
      language sql stable as $$ select exists(select 1 from public.household_members
        where household_id = p_id and user_id = auth.uid()) $$;
    create table public.shared_budgets (
      id uuid primary key default gen_random_uuid(), household_id uuid not null,
      user_id uuid, budget_type text not null, currency text, period text,
      constraint unique_household_currency_period unique(household_id, currency, period));
    insert into auth.users values ('${actor}'), ('${member}'), ('${outsider}');
    insert into public.households values ('${space}', '${actor}', false);
    insert into public.household_members values ('${space}', '${actor}', 'owner'), ('${space}', '${member}', 'member');
    select set_config('request.jwt.claim.sub', '${actor}', false);
    create table public.test_start_days (user_id uuid primary key, start_day integer not null);
    create function public.user_financial_month_start_day(p uuid) returns integer
      language sql stable as $$ select coalesce((select start_day from public.test_start_days where user_id = p), 15) $$;
    create function public.recurring_recipient_wall_now_v1(uuid, timestamptz)
      returns timestamp language sql stable as $$
        select coalesce(nullif(current_setting('audit.wall_time', true), ''), '2026-12-17')::timestamp
      $$;
    create table public.expenses (
      id uuid primary key default gen_random_uuid(), amount_cents bigint,
      analytics_spending_multiplier smallint, analytics_is_final boolean,
      currency text, date date, deleted_at timestamptz, is_recurring boolean,
      user_id uuid, household_id uuid, category text, privacy_scope text,
      split_group_id uuid, raw_text text, created_at timestamptz default now(), updated_at timestamptz default now(),
      type text default 'expense', bank_account_id text, analytics_class text,
      analytics_counts_toward_income boolean
    );
    create table public.transaction_save_receipts (
      user_id uuid not null, save_key text not null, expense_id uuid,
      primary key (user_id, save_key)
    );
    create function public.get_projected_scoped_recurring_expenses_v1(
      p_user_id uuid, p_scope text, p_household_id uuid, p_currency text, p_range_start date, p_range_end date
    ) returns table(id uuid, recurring_id uuid, date date, amount_cents bigint, currency text, category text, household_id uuid,
      user_id uuid, raw_text text, type text) language sql stable as $$
      select e.id, e.id, e.date, e.amount_cents, e.currency, e.category, e.household_id, e.user_id, e.raw_text, e.type
      from public.expenses e where e.is_recurring and e.deleted_at is null and e.date between p_range_start and p_range_end
        and (p_currency is null or e.currency = p_currency) and e.household_id is not distinct from p_household_id
        and (p_scope = 'household' or e.user_id = p_user_id)
    $$;
  `);
  const initial = await Deno.readTextFile(
    migrationFixtureURL("20251009_envelopes.sql"),
  );
  await db.exec(initial.slice(0, initial.indexOf("-- Row Level Security:")));
  await db.exec(`alter table public.budget_envelopes
    add column budget_amount_cents bigint not null default 0,
    add column logo_url text,
    add column rollover_group_id uuid not null default gen_random_uuid(),
    add column rollover_enabled boolean not null default false,
    add column rollover_negative boolean not null default false,
    add column rollover_cap_cents bigint,
    add column opening_rollover_cents bigint not null default 0;`);
  await definition(
    db,
    "20260708093000_pocket_delete_cleanup.sql",
    "create or replace function public.delete_pocket_envelope_with_allocations(",
  );
  for (const file of [
    "20261004120000_scope_shared_budget_uniqueness.sql",
    "20261004143000_pocket_month_revision_rpc.sql",
    "20260518120000_currency_rate_snapshots.sql",
    "20261008113500_fix_pockets_month_v4_read_only_transaction.sql",
  ]) {
    await db.exec(await Deno.readTextFile(migrationFixtureURL(file)));
  }
  const calendar = await Deno.readTextFile(
    migrationFixtureURL("20260715120000_restore_financial_month_helpers.sql"),
  );
  await db.exec(
    calendar.slice(
      calendar.indexOf(
        "create or replace function public.normalize_financial_month_start_day",
      ),
      calendar.indexOf(
        "create or replace function public.previous_financial_cycle_start",
      ),
    ),
  );
  await definition(
    db,
    "20260715120000_restore_financial_month_helpers.sql",
    "create or replace function public.previous_financial_cycle_start",
  );
  await definition(
    db,
    "20260709123000_financial_month_cycle_pocket_rpcs.sql",
    "create or replace function public.get_pockets_month_v1",
  );
  await definition(
    db,
    "20260709123000_financial_month_cycle_pocket_rpcs.sql",
    "create or replace function public.get_pockets_month_v2(",
    [
      "public.get_pockets_month_v2(",
      "public.get_pockets_month_v2_legacy_impl(",
    ],
  );
  await db.exec(
    await Deno.readTextFile(
      migrationFixtureURL(
        "20260910103000_pockets_actuals_without_envelopes.sql",
      ),
    ),
  );
  await db.exec(
    await Deno.readTextFile(
      migrationFixtureURL(
        "20261203141500_pocket_carry_override_and_rollover_actuals.sql",
      ),
    ),
  );
  await definition(
    db,
    "20260712143000_stable_budget_month_pockets_v3.sql",
    "create or replace function public.get_pockets_month_v2(",
  );
  const policyFile = await Deno.readTextFile(
    migrationFixtureURL("20260716230000_plaid_analytics_classification.sql"),
  );
  const policy = policyFile.indexOf(
    'create policy "Users can view expenses and income with privacy"',
  );
  await db.exec(
    `alter table expenses enable row level security;` +
      policyFile.slice(policy, policyFile.indexOf(";", policy) + 1),
  );
  await db.exec(`
    grant usage on schema auth to authenticated;
    grant select, update on budgets, budget_envelopes to authenticated;
    grant select on household_members, expenses, envelope_allocations, envelope_category_links, households, test_start_days to authenticated;
  `);
  return db;
}

export const V2_BASE_MIGRATIONS = [
  "20261211100000_pockets_v2_foundation.sql",
  "20261211101000_pockets_v2_persistence.sql",
  "20261211102000_pockets_v2_calculations.sql",
];
export const V2_EXPLICIT_SELECTION_MIGRATION =
  "20261212090000_pockets_v2_explicit_selection.sql";
export const V2_MIGRATIONS = [
  ...V2_BASE_MIGRATIONS,
  V2_EXPLICIT_SELECTION_MIGRATION,
];
/** "Track automatically" clears the expense's explicit decisions. */
export const TRACK_AUTOMATICALLY_MIGRATION =
  "20261217120000_pocket_track_automatically_clears_decisions.sql";
/** An explicit Pocket selection is strictly one Pocket. */
export const SINGLE_POCKET_MIGRATION =
  "20261217120100_pocket_explicit_selection_single_pocket.sql";
/** One Pocket system (applied), its interim guard, the period-rows cast fix and the follow-up. */
export const UNIFIED_POCKETS_MIGRATIONS = [
  "20261215120000_pockets_unified_system.sql",
  "20261215120100_pockets_unified_continuation_guard.sql",
  "20261215122000_pocket_period_privacy_result_type.sql",
  "20261215123000_pockets_unified_followup.sql",
];

export async function applyV2(db: PGlite, files: string[] = V2_MIGRATIONS) {
  await db.exec("reset role");
  for (const file of files) {
    await db.exec(await Deno.readTextFile(migrationFixtureURL(file)));
  }
}

/** Real keyed-save receipts and their create/lookup functions (20261127120000). */
export async function withTransactionSaveReceipts(db: PGlite) {
  await db.exec(`reset role;
    drop table public.transaction_save_receipts;
    create table public.transaction_save_receipts (
      user_id uuid not null, save_key text not null, expense_id uuid,
      transaction_kind text, legacy_value_hash bytea, intent_hash bytea,
      primary key (user_id, save_key)
    );
    alter table public.expenses
      add column if not exists account_id uuid,
      add column if not exists idempotency_key text,
      alter column analytics_is_final set default true,
      alter column analytics_spending_multiplier set default 1;`);
  const sql = await Deno.readTextFile(
    migrationFixtureURL("20261127120000_transaction_save_receipts.sql"),
  );
  for (const start of [
    "create function public.lookup_transaction_save_v1(",
    "create function public.create_transaction_save_v1(",
  ]) {
    const from = sql.indexOf(start);
    const to = sql.indexOf("\n$$;", from);
    assert(from >= 0 && to > from, `${start} missing`);
    await db.exec(sql.slice(from, to + 4));
  }
  await db.exec(`grant execute on function public.lookup_transaction_save_v1(uuid,text,jsonb),
    public.create_transaction_save_v1(uuid,text,jsonb,jsonb,jsonb,jsonb) to service_role;`);
}

export async function json<T>(
  db: PGlite,
  query: string,
  params: unknown[] = [],
): Promise<T> {
  return (await db.query<{ value: T }>(query, params)).rows[0].value;
}

export async function asUser<T>(
  db: PGlite,
  user: string,
  work: () => Promise<T>,
): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [
    user,
  ]);
  await db.exec("set role authenticated");
  try {
    return await work();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [
      actor,
    ]);
  }
}

export interface PocketDraft {
  id: string;
  name: string;
  currency: string;
  budgetAmountCents: number;
  categories: string[];
  rolloverGroupId?: string;
  rolloverEnabled?: boolean;
  rolloverNegative?: boolean;
  rolloverCapCents?: number | null;
  openingRolloverCents?: number;
  currencyTracking?: string | null;
  carryOverrideCents?: number | null;
}

export async function savePlan(
  db: PGlite,
  options: {
    key: string;
    revision: number;
    pockets: PocketDraft[];
    total: number;
    month: string;
    currency?: string;
    scope?: string;
    household?: string | null;
    deleted?: string[];
  },
) {
  return await json<Record<string, unknown>>(
    db,
    `select public.save_pockets_month_v1(auth.uid(),$1,$2::uuid,$3::date,$4,$5::bigint,$6,$7::jsonb) value`,
    [
      options.scope ?? "personal",
      options.household ?? null,
      options.month,
      options.currency ?? "USD",
      options.revision,
      options.key,
      JSON.stringify({
        totalBudgetCents: options.total,
        pockets: options.pockets,
        deletedPocketIds: options.deleted ?? [],
      }),
    ],
  );
}

export async function monthRead(
  db: PGlite,
  options: {
    month: string;
    currency?: string;
    scope?: string;
    household?: string | null;
    forecast?: boolean;
  },
) {
  return await json<Record<string, unknown>>(
    db,
    "select public.get_pockets_month_v4(auth.uid(),$1,$2::date,$3::uuid,$4,$5,false) value",
    [
      options.scope ?? "personal",
      options.month,
      options.household ?? null,
      options.currency ?? "USD",
      options.forecast ?? true,
    ],
  );
}

/** Drops keys introduced by V2 so legacy outputs can be compared exactly. */
export function withoutV2Keys(payload: unknown): unknown {
  if (Array.isArray(payload)) return payload.map(withoutV2Keys);
  if (payload && typeof payload === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      payload as Record<string, unknown>,
    )) {
      if (V2_KEYS.has(key)) continue;
      out[key] = withoutV2Keys(value);
    }
    return out;
  }
  return payload;
}

const V2_KEYS = new Set([
  "pocket_features",
  "pocket_assignments",
  "pocket_membership_policies",
  "pocket_id",
  "currency_tracking",
  "calculation_mode",
  "continued_from_budget_id",
  "is_continuation",
  "fx_missing_count",
  "fx_estimated_count",
  "fx_provisional_count",
  "manual_member_count",
  "v2_actual_spent_cents",
  "v2_projected_spent_cents",
  "v2_actual_member_count",
  "v2_projected_member_count",
  "v2_largest_actual_cents",
  "v2_actual_gross_cents",
  "server_revision",
]);
