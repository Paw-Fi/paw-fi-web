-- Checks for 20261215120000_pockets_unified_system.sql,
-- 20261215120100_pockets_unified_continuation_guard.sql and
-- 20261215123000_pockets_unified_followup.sql.
--
-- Run every block as the database owner (SQL editor). Nothing persists:
-- blocks that call Pocket functions run inside BEGIN ... ROLLBACK. Output is
-- counts and digests only, never amounts per user, names or identifiers.
--
--   §1  Preflight: data shapes the migrations live with.
--   §2  Snapshot: run BEFORE and AFTER; the output must be identical.
--   §3  After: gates retired, job removed, grants, boundaries.
--   §4  Impact (BEFORE 20261215123000 only): Pockets whose month-view
--       spending the one calculation corrects (same category linked twice).
--   §5  Interim continuation (AFTER): what continuation under the rules of
--       20261215120000 (job or reads, before 20261215120100) left behind.
--
-- Keep the window literals of §2 and §4 identical between runs.

-- ===========================================================================
-- §1 Preflight
-- ===========================================================================

-- 1.1 Controls and retired activation rows. Expect three controls with
-- writes_enabled true. Activation rows no longer have any effect.
select feature, writes_enabled from public.pocket_feature_controls order by 1;
select count(*) as retired_activation_rows from public.pocket_feature_activations;

-- 1.2 Two instances of one Pocket in the same month. Continuation copies the
-- source month as it is. Expect 0.
select count(*) as duplicate_lineages
from (
  select e.budget_id, e.rollover_group_id
  from public.budget_envelopes e
  group by 1, 2 having count(*) > 1
) d;

-- 1.3 Pockets with the same category linked twice (case or spaces). Today's
-- month view counts their spending twice; carry-over and the core count it
-- once. These are the Pockets whose month view changes when the unified
-- calculation is switched on (§4 quantifies it).
select count(distinct l.envelope_id) as envelopes_with_duplicate_links
from (
  select l.envelope_id
  from public.envelope_category_links l
  group by l.envelope_id, lower(trim(coalesce(l.category, '')))
  having count(*) > 1
) l;

-- 1.4 Legacy custom-date keyed months and two rows for one anchor month.
-- Continuation never writes over either. Informational.
select
  count(*) filter (where b.period_month <> date_trunc('month', b.period_month)::date)
    as custom_date_rows,
  (select count(*) from (
     select coalesce(b2.household_id, b2.user_id), upper(b2.currency),
       date_trunc('month', b2.period_month)
     from public.budgets b2
     group by 1, 2, 3 having count(*) > 1
   ) x) as anchors_with_two_rows
from public.budgets b;

-- 1.5 Latest saved month without Pockets (an explicit "remove all"). Never
-- continued. Informational.
with latest as (
  select distinct on (coalesce(b.household_id, b.user_id), upper(b.currency))
    b.id
  from public.budgets b
  order by coalesce(b.household_id, b.user_id), upper(b.currency),
    date_trunc('month', b.period_month) desc, b.updated_at desc nulls last
)
select count(*) as scopes_ending_without_pockets
from latest l
where not exists (select 1 from public.budget_envelopes e where e.budget_id = l.id);

-- 1.6 Months saved ahead of the current month. Saved before the rollout,
-- they keep their carry-over: the missing months before them are not filled
-- in automatically, and those users see the existing month setup until the
-- saved month arrives. Informational.
select count(*) as saved_future_months,
  count(distinct (coalesce(b.household_id, b.user_id), upper(b.currency)))
    as scopes_with_saved_future_months
from public.budgets b
where date_trunc('month', b.period_month) > date_trunc('month', now())
  and b.continued_from_budget_id is null
  and exists (select 1 from public.budget_envelopes e where e.budget_id = b.id);

-- ===========================================================================
-- §2 Snapshot (BEFORE and AFTER; identical output expected)
-- Rows created by continuation after the migrations are excluded through the
-- cutoff. BEFORE: cutoff = now(). AFTER: cutoff = the BEFORE run's time.
-- In a live database, user edits between the runs also show up here.
-- ===========================================================================

-- 2.1 Stored configuration and transactions.
with params as (select now() as cutoff)
select 'budgets' as item, count(*) as rows, md5(string_agg(concat_ws(',',
    b.id, b.user_id, b.household_id, b.period_month, b.currency,
    b.total_budget_cents, b.continued_from_budget_id), '|' order by b.id)) as digest
from public.budgets b, params p where b.created_at < p.cutoff
union all
select 'budget_envelopes', count(*), md5(string_agg(concat_ws(',',
    e.id, e.budget_id, e.name, e.icon, e.color, e.logo_url, e.currency,
    e.budget_percentage, e.budget_amount_cents, e.rollover_group_id,
    e.rollover_enabled, e.rollover_negative, e.rollover_cap_cents,
    e.opening_rollover_cents, e.carry_override_cents, e.currency_tracking),
    '|' order by e.id))
from public.budget_envelopes e, params p where e.created_at < p.cutoff
union all
select 'envelope_allocations', count(*), md5(string_agg(concat_ws(',',
    a.envelope_id, a.period_month, a.amount_cents, a.carryover_policy),
    '|' order by a.envelope_id, a.period_month))
from public.envelope_allocations a
join public.budget_envelopes e on e.id = a.envelope_id, params p
where e.created_at < p.cutoff
union all
select 'envelope_category_links', count(*), md5(string_agg(concat_ws(',',
    l.envelope_id, l.category), '|' order by l.envelope_id, l.category))
from public.envelope_category_links l
join public.budget_envelopes e on e.id = l.envelope_id, params p
where e.created_at < p.cutoff
union all
select 'pocket_transaction_assignments', count(*), md5(string_agg(concat_ws(',',
    t.expense_id, t.pocket_id, t.state, t.revision), '|' order by t.expense_id, t.pocket_id))
from public.pocket_transaction_assignments t
union all
select 'pocket_transaction_policies', count(*), md5(string_agg(concat_ws(',',
    t.expense_id, t.mode), '|' order by t.expense_id))
from public.pocket_transaction_policies t
union all
select 'expenses', count(*), md5(string_agg(concat_ws(',',
    x.id, x.amount_cents, x.currency, x.date, x.category, x.user_id,
    x.household_id, x.privacy_scope, x.deleted_at), '|' order by x.id))
from public.expenses x, params p where x.created_at < p.cutoff
order by 1;

-- 2.2 Permissions on the Pocket tables (not touched by the migrations).
select count(*) as policies,
  md5(string_agg(concat_ws(',', tablename, policyname, cmd, roles::text,
    qual, with_check), '|' order by tablename, policyname)) as policy_digest
from pg_policies
where schemaname = 'public'
  and tablename in ('budgets', 'budget_envelopes', 'envelope_allocations',
    'envelope_category_links', 'pocket_transaction_assignments',
    'pocket_transaction_policies', 'expenses', 'households', 'household_members');

-- 2.3 What the apps show: spending, remaining and carry of every
-- pre-existing Pocket in a window of months. Read-only months only: months
-- before the current one, so no read here can continue anything.
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
with params as (
  select now() as cutoff, date '2026-09-01' as window_from,
    date '2026-11-01' as window_to, 500 as scope_limit
),
scopes as (
  select distinct b.user_id,
    case when b.household_id is null then 'personal'
      when h.is_portfolio then 'portfolio' else 'household' end as scope,
    b.household_id, upper(b.currency) as currency,
    date_trunc('month', b.period_month)::date as month
  from public.budgets b
  left join public.households h on h.id = b.household_id
  cross join params p
  where b.created_at < p.cutoff
    and date_trunc('month', b.period_month) between p.window_from and p.window_to
    and (b.household_id is null or exists (
      select 1 from public.household_members m
      where m.household_id = b.household_id and m.user_id = b.user_id))
  order by 1, 2, 3, 4, 5
  limit (select scope_limit from params)
),
reads as (
  select s.*, public.get_pockets_month_v3(
    s.user_id, s.scope, s.month, s.household_id, s.currency, true, false
  ) as payload
  from scopes s
),
values_read as (
  select r.user_id, r.scope, r.household_id, r.currency, r.month,
    env ->> 'id' as envelope_id,
    concat_ws(',', env ->> 'spent_cents', env ->> 'remaining_cents',
      env ->> 'automatic_incoming_cents', env ->> 'base_budget_amount_cents') as v
  from reads r
  cross join lateral jsonb_array_elements(coalesce(r.payload -> 'envelopes', '[]'::jsonb)) env
)
select count(distinct (user_id, scope, household_id, currency, month)) as months_read,
  count(*) as pockets_read,
  md5(string_agg(concat_ws(',', user_id, scope, household_id, currency, month,
    envelope_id, v), '|' order by user_id, scope, household_id, currency, month,
    envelope_id)) as computed_digest
from values_read;
rollback;

-- ===========================================================================
-- §3 After the migrations
-- ===========================================================================

-- 3.1 Rollout instant and the start month of Spaces without a recorded one.
select created_at as rolled_out_at, persistent_from_month as default_from_month
from public.pocket_system_rollout;
-- Every Pocket uses one calculation. Expect true.
select public.pocket_envelope_is_v2_v1(gen_random_uuid()) as one_calculation;

-- 3.2 The hourly job is gone (20261215120100). Expect no row and a null
-- function. Its runs: Production expects no row (or 'failed' only: a run
-- ended by 20261215120100 is rolled back); Dev lists the runs since it
-- applied 20261215120000.
select to_regprocedure('public.continue_due_pocket_months_v1(integer)') as job_function;
select jobname from cron.job where jobname = 'continue-pocket-months';
select d.status, count(*) as runs, min(d.start_time) as first_run, max(d.start_time) as last_run
from cron.job_run_details d
where d.command = 'select public.continue_due_pocket_months_v1(200);'
group by 1 order by 1;

-- 3.3 Availability without activation rows: '-infinity' for decisions and
-- multi-currency; persistence starts per Space (personal: the user's cycle
-- at the rollout; shared: the latest member's). Distribution only.
select
  public.pocket_feature_from_month_v1('transaction_assignments', 'personal', gen_random_uuid()) as decisions_from,
  public.pocket_feature_from_month_v1('multi_currency_pockets', 'household', gen_random_uuid()) as multi_currency_from,
  public.pocket_household_members_capable_v1(gen_random_uuid(), 2) as members_capable;
select scope_kind, from_month, count(*) as spaces
from public.pocket_persistence_boundaries
group by 1, 2 order by 1, 2;
-- Right after the migration every Space with budgets has a recorded
-- boundary: expect 0. Later, Spaces created afterwards appear here and use
-- the rollout's UTC+14 month.
select count(*) as spaces_without_boundary
from (
  select distinct 'personal' as kind, b.user_id as id from public.budgets b where b.household_id is null
  union
  select distinct 'household', b.household_id from public.budgets b
  where b.household_id is not null
    and exists (select 1 from public.household_members m where m.household_id = b.household_id)
) s
where not exists (
  select 1 from public.pocket_persistence_boundaries pb
  where pb.scope_kind = s.kind and pb.scope_id = s.id
);

-- 3.4 Grants. Expect: false, false, false, true, true, false, true.
select
  has_function_privilege('authenticated', 'public.ensure_pocket_months_unchecked_v1(uuid,text,uuid,date)', 'execute') as unchecked_by_clients,
  has_function_privilege('anon', 'public.ensure_pocket_months_for_space_v1(uuid,uuid)', 'execute') as continue_by_anon,
  has_table_privilege('authenticated', 'public.pocket_system_rollout', 'select') as rollout_by_clients,
  has_function_privilege('authenticated', 'public.ensure_pocket_months_for_space_v1(uuid,uuid)', 'execute') as continue_by_clients,
  has_function_privilege('service_role', 'public.ensure_pocket_months_for_space_v1(uuid,uuid)', 'execute') as continue_by_service,
  has_function_privilege('authenticated', 'public.get_pocket_month_for_actor_v1(uuid,text,date,uuid,text)', 'execute') as month_for_actor_by_clients,
  has_function_privilege('service_role', 'public.get_pocket_month_for_actor_v1(uuid,text,date,uuid,text)', 'execute') as month_for_actor_by_service;

-- 3.5 Continued months so far, by month (continuation on read).
select date_trunc('month', period_month)::date as month, count(*) as continued_months
from public.budgets
where continued_from_budget_id is not null
group by 1 order by 1;

-- ===========================================================================
-- §4 Impact, run BEFORE applying 20261215123000 (afterwards every Pocket
-- already uses the core and the two columns agree). Per Pocket of the
-- window: today's month-view spending versus the membership core. Every
-- difference is expected to come from a category linked twice. Rolled back;
-- past months only.
-- ===========================================================================
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
with params as (
  select date '2026-09-01' as window_from, date '2026-11-01' as window_to,
    500 as scope_limit
),
scopes as (
  select distinct b.user_id,
    case when b.household_id is null then 'personal'
      when h.is_portfolio then 'portfolio' else 'household' end as scope,
    b.household_id, upper(b.currency) as currency,
    date_trunc('month', b.period_month)::date as month
  from public.budgets b
  left join public.households h on h.id = b.household_id
  cross join params p
  where date_trunc('month', b.period_month) between p.window_from and p.window_to
    and (b.household_id is null or exists (
      select 1 from public.household_members m
      where m.household_id = b.household_id and m.user_id = b.user_id))
  order by 1, 2, 3, 4, 5
  limit (select scope_limit from params)
),
reads as (
  select s.*, public.get_pockets_month_v3(
    s.user_id, s.scope, s.month, s.household_id, s.currency, true, false
  ) as payload
  from scopes s
),
current_values as (
  select r.user_id, r.scope, r.household_id,
    (r.payload ->> 'period_month')::date as period_start,
    (env ->> 'id')::uuid as envelope_id,
    (env ->> 'spent_cents')::bigint as current_spent,
    coalesce(env ->> 'calculation_mode', 'legacy') as mode
  from reads r
  cross join lateral jsonb_array_elements(coalesce(r.payload -> 'envelopes', '[]'::jsonb)) env
),
core_values as (
  select c.*, coalesce((
    select sum(m.contribution_cents)
    from public.pocket_envelope_members_v1(
      c.user_id, c.scope, c.household_id, array[c.envelope_id], c.period_start,
      public.next_financial_cycle_start(
        c.period_start, public.user_financial_month_start_day(c.user_id)),
      true
    ) m
  ), 0)::bigint as core_spent,
  exists (
    select 1 from public.envelope_category_links l
    where l.envelope_id = c.envelope_id
    group by lower(trim(coalesce(l.category, ''))) having count(*) > 1
  ) as has_duplicate_links
  from current_values c
)
select mode,
  count(*) as pockets_compared,
  count(*) filter (where current_spent <> core_spent) as pockets_different,
  count(*) filter (where current_spent <> core_spent and has_duplicate_links)
    as different_with_duplicate_links,
  coalesce(sum(abs(current_spent - core_spent)), 0) as total_abs_difference_cents
from core_values
group by mode order by mode;
rollback;

-- ===========================================================================
-- §5 Interim continuation (AFTER all three migrations; read-only)
-- ===========================================================================
-- Between 20261215120000 and 20261215120100, months were continued by the
-- hourly job and by reads with that migration's rules (Dev: since it applied
-- 20261215120000; Production: at most the moment between the two commits).
-- Expect 0 everywhere in Production.

-- 5.1 Portfolio Spaces whose budgets have more than one owner, or an owner
-- who is not a member: the only data where the job's owner-specific check (as
-- deployed) and the Space-wide check differ. Portfolio Spaces refuse
-- invitations. Production backup 2026-12-15: 0.
select count(*) as portfolio_spaces_with_other_owners
from (
  select b.household_id
  from public.budgets b
  join public.households h on h.id = b.household_id and h.is_portfolio
  group by b.household_id
  having count(distinct b.user_id) > 1
    or bool_or(not exists (
      select 1 from public.household_members m
      where m.household_id = b.household_id and m.user_id = b.user_id
    ))
) p;

-- 5.2 A continued month next to another budget for the same scope, currency
-- and month (legacy mid-month rows included). Expect 0.
select count(*) as duplicated_continued_months
from (
  select coalesce(b.household_id, b.user_id), b.household_id is null,
    upper(b.currency), date_trunc('month', b.period_month)
  from public.budgets b
  group by 1, 2, 3, 4
  having count(*) > 1 and bool_or(b.continued_from_budget_id is not null)
) d;

-- 5.3 Continued months in front of a month saved ahead before the rollout
-- (20261215120100 leaves those months empty).
select count(*) as continued_before_saved_ahead
from public.budgets c
cross join public.pocket_system_rollout r
where c.continued_from_budget_id is not null
  and exists (
    select 1 from public.budgets f
    where ((c.household_id is null and f.household_id is null and f.user_id = c.user_id)
        or (c.household_id is not null and f.household_id = c.household_id))
      and upper(f.currency) = upper(c.currency)
      and date_trunc('month', f.period_month) > date_trunc('month', c.period_month)
      and f.continued_from_budget_id is null
      and f.created_at < r.created_at
  );

-- 5.4 Spaces whose recorded boundary month is still empty while a later
-- continued month exists: a later read fills the boundary month in behind it.
select count(*) as continued_after_unfilled_boundary
from public.pocket_persistence_boundaries pb
where exists (
    select 1 from public.budgets c
    where c.continued_from_budget_id is not null
      and ((pb.scope_kind = 'personal' and c.household_id is null and c.user_id = pb.scope_id)
        or (pb.scope_kind = 'household' and c.household_id = pb.scope_id))
      and date_trunc('month', c.period_month)::date > pb.from_month
  )
  and not exists (
    select 1 from public.budgets b
    where ((pb.scope_kind = 'personal' and b.household_id is null and b.user_id = pb.scope_id)
        or (pb.scope_kind = 'household' and b.household_id = pb.scope_id))
      and date_trunc('month', b.period_month)::date = pb.from_month
  );
