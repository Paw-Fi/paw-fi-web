-- Pockets V2 production preflight. READ ONLY.
--
-- Run in a read-only transaction with an authorised read role. Nothing here
-- calls a Pocket RPC: get_pockets_month_v1/v3/v4 can write (legacy envelope
-- repair), so they are deliberately not executed. Every query reports counts
-- or definitions only, never financial amounts, names or user identifiers.
--
--   psql "$READ_ONLY_URL" -v ON_ERROR_STOP=1 -f pockets_v2_preflight_readonly.sql
begin transaction read only;
set local statement_timeout = '120s';

-- 1. Deployed definitions and volatility. Compare md5 against the repository
--    definitions (20261203141500, 20261004143000, 20261008113500,
--    20260910103000, 20260709123000, 20260712143000). A mismatch blocks rollout.
select p.proname, pg_get_function_identity_arguments(p.oid) as args,
  case p.provolatile when 'v' then 'volatile' when 's' then 'stable' else 'immutable' end as volatility,
  p.prosecdef as security_definer,
  md5(pg_get_functiondef(p.oid)) as definition_md5
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
where p.proname in (
  'get_pockets_month_v1', 'get_pockets_month_v2', 'get_pockets_month_v2_legacy_impl',
  'get_pockets_month_v2_financial_impl', 'get_pockets_month_v2_financial_with_forecasts',
  'get_pockets_month_v3', 'get_pockets_month_v4', 'save_pockets_month_v1',
  'get_pocket_rollover_cycles_v2', 'calculate_pocket_rollover_carry_v2',
  'get_pocket_rollover_history_v2', 'get_pocket_rollover_breakdown_v2',
  'delete_pocket_envelope_with_allocations', 'track_pocket_table_revision_v1',
  'bump_pocket_month_revision_v1', 'get_projected_scoped_recurring_expenses_v1',
  'user_financial_month_start_day', 'financial_cycle_start_for_month',
  'next_financial_cycle_start', 'recurring_recipient_wall_now_v1',
  'enqueue_pockets_month_review_notifications_v1', 'read_chat_finance_v1',
  'get_user_transactions_page_v6', 'is_member_of_household'
)
order by 1, 2;

-- 2. Column drift on the Pocket tables (materialisation copies explicit columns).
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name in ('budgets', 'budget_envelopes', 'envelope_allocations', 'envelope_category_links',
    'pocket_month_revisions', 'currency_rate_snapshots')
order by table_name, ordinal_position;

-- 3. Triggers on the Pocket tables and expenses (unexpected triggers can reject
--    server-side continuation writes).
select event_object_table as table_name, trigger_name, action_timing, event_manipulation
from information_schema.triggers
where event_object_schema = 'public'
  and event_object_table in ('budgets', 'budget_envelopes', 'envelope_allocations',
    'envelope_category_links', 'expenses', 'currency_rate_snapshots')
order by 1, 2, 4;

-- 4. Objects from the reverted 2026-09-08 lifecycle attempt.
select name, to_regclass('public.' || name) is not null as exists
from unnest(array['pocket_lineages', 'pocket_lineage_category_assignments', 'pocket_month_reviews',
  'pocket_lineage_balance_adjustments', 'pocket_lineage_retirements',
  'pocket_lineage_lifecycle_operations']) name;
select indexname, indexdef from pg_indexes
where schemaname = 'public' and tablename = 'budget_envelopes'
order by 1;

-- 5. Stable identity: lineage must be present and unique within one period.
select
  count(*) filter (where rollover_group_id is null) as envelopes_without_lineage,
  count(*) as envelopes_total
from public.budget_envelopes;
select count(*) as periods_with_duplicate_lineage, coalesce(sum(n - 1), 0) as extra_rows
from (
  select budget_id, rollover_group_id, count(*) n
  from public.budget_envelopes group by 1, 2 having count(*) > 1
) d;
-- A lineage must stay inside one persisted scope and currency.
select count(*) as lineages_spanning_scopes
from (
  select e.rollover_group_id
  from public.budget_envelopes e join public.budgets b on b.id = e.budget_id
  group by 1
  having count(distinct coalesce(b.household_id::text, 'personal:' || b.user_id::text)) > 1
     or count(distinct upper(e.currency)) > 1
) x;

-- 6. Category links: duplicate normalised links inside one Pocket (legacy
--    double count in get_pockets_month_v3) and categories shared by Pockets.
select count(*) as pockets_with_duplicate_normalised_links, coalesce(sum(n - 1), 0) as extra_links
from (
  select envelope_id, lower(trim(category)), count(*) n
  from public.envelope_category_links group by 1, 2 having count(*) > 1
) d;
select count(*) as periods_with_category_in_multiple_pockets
from (
  select e.budget_id, lower(trim(l.category))
  from public.envelope_category_links l join public.budget_envelopes e on e.id = l.envelope_id
  group by 1, 2 having count(distinct e.id) > 1
) d;
select count(*) as pockets_without_categories
from public.budget_envelopes e
where not exists (select 1 from public.envelope_category_links l where l.envelope_id = e.id);

-- 7. Orphans and scope mismatches.
select
  (select count(*) from public.budget_envelopes where budget_id is null) as envelopes_without_budget,
  (select count(*) from public.budget_envelopes e join public.budgets b on b.id = e.budget_id
     where e.household_id is distinct from b.household_id) as envelope_budget_scope_mismatch,
  (select count(*) from public.budget_envelopes e join public.budgets b on b.id = e.budget_id
     where upper(e.currency) <> upper(b.currency)) as envelope_budget_currency_mismatch,
  (select count(*) from public.budgets b where b.household_id is not null
     and not exists (select 1 from public.households h where h.id = b.household_id)) as budgets_for_missing_spaces;

-- 8. Period shapes: legacy custom-date keys, future periods, gaps.
select
  count(*) filter (where period_month <> date_trunc('month', period_month)::date) as custom_date_keyed_budgets,
  count(*) filter (where period_month > date_trunc('month', now())::date) as future_budgets,
  count(*) as budgets_total
from public.budgets;
select count(*) as scopes_with_gaps
from (
  select coalesce(household_id::text, user_id::text) scope, upper(currency) cur,
    count(distinct date_trunc('month', period_month)) n,
    (extract(year from age(max(date_trunc('month', period_month)), min(date_trunc('month', period_month)))) * 12
      + extract(month from age(max(date_trunc('month', period_month)), min(date_trunc('month', period_month)))) + 1) span
  from public.budgets group by 1, 2
) s where n < span;
select count(*) as latest_periods_without_pockets
from (
  select distinct on (coalesce(b.household_id::text, b.user_id::text), upper(b.currency)) b.id
  from public.budgets b
  order by coalesce(b.household_id::text, b.user_id::text), upper(b.currency), b.period_month desc
) latest
where not exists (select 1 from public.budget_envelopes e where e.budget_id = latest.id);

-- 9. Transactions that affect membership edge cases.
select
  count(*) filter (where category is null or trim(category) = '') as null_or_empty_category,
  count(*) filter (where lower(trim(category)) = 'uncategorized') as uncategorized,
  count(*) filter (where category <> lower(trim(category))) as non_normalised_category,
  count(*) filter (where household_id is not null and privacy_scope not in ('full', 'balances_only')) as private_shared_rows
from public.expenses where deleted_at is null;
select count(*) as shared_private_recurring_templates
from public.expenses
where deleted_at is null and is_recurring and household_id is not null
  and coalesce(privacy_scope, 'full') not in ('full', 'balances_only');

-- 10. Exchange-rate availability for transaction-date conversion.
select base_currency, source, source_updated_at, fetched_at, jsonb_object_keys_count
from (
  select base_currency, source, source_updated_at, fetched_at,
    (select count(*) from jsonb_object_keys(rates)) as jsonb_object_keys_count
  from public.currency_rate_snapshots
) s;
select count(distinct upper(currency)) as distinct_expense_currencies,
  count(distinct upper(currency)) filter (where not exists (
    select 1 from public.currency_rate_snapshots s
    where s.base_currency = 'USD' and s.rates ? upper(expenses.currency)
  )) as currencies_without_rate
from public.expenses where deleted_at is null and currency is not null;

-- 11. RPC usage by version (requires track_functions = 'pl' or 'all').
select funcname, calls from pg_stat_user_functions
where schemaname = 'public' and funcname like 'get_pockets_month_v%'
order by funcname;

-- 12. Shared Space roles in use (capability admission counts members).
select role, count(*) from public.household_members group by role order by role;

rollback;
