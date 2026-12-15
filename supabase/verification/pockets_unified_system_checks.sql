-- Checks for 20261215120000_pockets_unified_system.sql.
--
-- Run every block as the database owner (SQL editor). Nothing here persists:
-- blocks that call Pocket functions run inside BEGIN ... ROLLBACK.
--
--   §1  Preflight (before): data shapes the migration has to live with.
--   §2  Snapshot: run BEFORE and AFTER the migration and compare the output.
--   §3  After: the gates are gone, the safety switches and grants are right.
--   §4  The continuation job: preview and dry run.
--
-- In §2 keep the window literals identical in both runs.

-- ===========================================================================
-- §1 Preflight (before the migration). Expected values are in the comments;
-- anything else is a question to answer before production, not a blocker
-- the migration silently resolves.
-- ===========================================================================

-- 1.1 Rollout state. Expect: three controls, writes_enabled true; activations
-- empty (non-empty rows move the persistence start earlier for their scope).
select feature, writes_enabled from public.pocket_feature_controls order by 1;
select feature, scope_kind, count(*), min(activated_from_month)
from public.pocket_feature_activations group by 1, 2 order by 1, 2;

-- 1.2 Two instances of one Pocket in the same month. Continuation copies the
-- source month as it is, so duplicates would be continued too. Expect 0.
select count(*) as duplicate_lineages
from (
  select e.budget_id, e.rollover_group_id
  from public.budget_envelopes e
  group by 1, 2 having count(*) > 1
) d;

-- 1.3 Case/space variants of one category on a Pocket. Pockets without V2
-- state keep the pre-V2 calculation for these (decision D8); a Pocket that
-- gains V2 state counts such a row once. Informational.
select count(*) as envelopes_with_duplicate_links
from (
  select l.envelope_id
  from public.envelope_category_links l
  group by l.envelope_id, lower(trim(coalesce(l.category, '')))
  having count(*) > 1
) d;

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

-- 1.5 Latest saved month without Pockets (an explicit "remove all"). These
-- scopes are never continued. Informational.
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

-- 1.6 Months saved ahead of the current calendar month with a missing month
-- between now and them. Continuation fills that gap, which changes the
-- carry-over into the saved future month: the only existing months whose
-- values can move. Expect 0; otherwise decide before production.
select count(*) as future_months_behind_a_gap
from public.budgets b
where date_trunc('month', b.period_month) > date_trunc('month', now())
  and exists (select 1 from public.budget_envelopes e where e.budget_id = b.id)
  and exists (
    select 1
    from generate_series(
      date_trunc('month', now()),
      date_trunc('month', b.period_month) - interval '1 month',
      interval '1 month'
    ) gap(month)
    where not exists (
      select 1 from public.budgets o
      where ((b.household_id is null and o.household_id is null and o.user_id = b.user_id)
          or (b.household_id is not null and o.household_id = b.household_id))
        and upper(o.currency) = upper(b.currency)
        and date_trunc('month', o.period_month) = gap.month
    )
  );

-- ===========================================================================
-- §2 Snapshot (run BEFORE and AFTER; the output must be identical).
-- Rows created by continuation after the migration are excluded through the
-- cutoff, so only pre-existing data is compared.
-- BEFORE: cutoff = now().
-- AFTER:  cutoff = (select created_at from public.pocket_system_rollout).
-- In a live database, user edits between the two runs also show up here.
-- ===========================================================================

-- 2.1 Stored configuration: counts and a digest per table.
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
select 'expenses (non-deleted)', count(*), md5(string_agg(concat_ws(',',
    x.id, x.amount_cents, x.currency, x.date, x.category, x.user_id,
    x.household_id, x.privacy_scope, x.deleted_at), '|' order by x.id))
from public.expenses x, params p where x.created_at < p.cutoff
order by 1;

-- 2.2 Permissions on the Pocket tables (policies are not touched).
select md5(string_agg(concat_ws(',', tablename, policyname, cmd, roles::text,
    qual, with_check), '|' order by tablename, policyname)) as policy_digest,
  count(*) as policies
from pg_policies
where schemaname = 'public'
  and tablename in ('budgets', 'budget_envelopes', 'envelope_allocations',
    'envelope_category_links', 'pocket_transaction_assignments',
    'pocket_transaction_policies', 'expenses', 'households', 'household_members');

-- 2.3 Computed values: spending, remaining and carry of every pre-existing
-- Pocket in a window of months, read exactly as the apps read them.
-- Rolled back: a read after the migration may continue months, which must
-- not persist here. Edit the window and the scope limit, keep them identical
-- in both runs. Months at or after the rollout month can differ only where
-- §1.6 listed a saved future month behind a gap.
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
with params as (
  select now() as cutoff,
    date '2026-09-01' as window_from,
    date '2026-12-01' as window_to,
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
  join public.budget_envelopes e on e.id = (env ->> 'id')::uuid
  cross join params p
  where e.created_at < p.cutoff
)
select count(distinct (user_id, scope, household_id, currency, month)) as months_read,
  count(*) as pockets_read,
  md5(string_agg(concat_ws(',', user_id, scope, household_id, currency, month,
    envelope_id, v), '|' order by user_id, scope, household_id, currency, month,
    envelope_id)) as computed_digest
from values_read;
rollback;

-- ===========================================================================
-- §3 After the migration
-- ===========================================================================

-- 3.1 Rollout month: the calendar month of UTC+14 when the migration ran.
select persistent_from_month, created_at from public.pocket_system_rollout;

-- 3.2 Availability without activation rows. Expect '-infinity',
-- '-infinity', the rollout month, and true.
select
  public.pocket_feature_from_month_v1('transaction_assignments', 'personal', gen_random_uuid()),
  public.pocket_feature_from_month_v1('multi_currency_pockets', 'household', gen_random_uuid()),
  public.pocket_feature_from_month_v1('persistent_pockets', 'personal', gen_random_uuid()),
  public.pocket_household_members_capable_v1(gen_random_uuid(), 2);

-- 3.3 What the apps receive for one real user. Replace the uuid. Expect
-- persistent_pockets true for the current month, transaction_assignments,
-- multi_currency_pockets and members_capable true, required 2.
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.get_pockets_month_v3(
  '00000000-0000-0000-0000-000000000000'::uuid, 'personal',
  date_trunc('month', now())::date, null, 'EUR', true, false
) -> 'pocket_features' as pocket_features;
rollback;

-- 3.4 Grants. Expect false everywhere.
select
  has_function_privilege('authenticated', 'public.continue_due_pocket_months_v1(integer)', 'execute') as job_by_clients,
  has_function_privilege('anon', 'public.continue_due_pocket_months_v1(integer)', 'execute') as job_by_anon,
  has_function_privilege('authenticated', 'public.ensure_pocket_months_unchecked_v1(uuid,text,uuid,date)', 'execute') as unchecked_by_clients,
  has_table_privilege('authenticated', 'public.pocket_system_rollout', 'select') as rollout_by_clients;

-- 3.5 The scheduled job (needs pg_cron). Expect one row, hourly at :23.
select jobname, schedule, command, active from cron.job
where jobname = 'continue-pocket-months';

-- ===========================================================================
-- §4 The continuation job
-- ===========================================================================

-- 4.1 Preview: an upper bound of the scopes the next run would continue (no
-- writes). It leaves out the job's "nearest earlier month has Pockets" rule;
-- 4.2 gives the exact numbers.
with readers as (
  select b.user_id, 'personal'::text as scope, null::uuid as household_id,
    upper(b.currency) as currency
  from public.budgets b where b.household_id is null
  union
  select b.user_id, 'portfolio', b.household_id, upper(b.currency)
  from public.budgets b
  join public.households h on h.id = b.household_id and h.is_portfolio
  join public.household_members m on m.household_id = b.household_id and m.user_id = b.user_id
  union
  select m.user_id, 'household', b.household_id, upper(b.currency)
  from public.budgets b
  join public.households h on h.id = b.household_id and not h.is_portfolio
  join public.household_members m on m.household_id = b.household_id
),
anchors as (
  select u.user_id, public.pocket_current_anchor_month_v1(u.user_id) as anchor
  from (select distinct user_id from readers) u
)
select r.scope, count(*) as due_readers, min(a.anchor), max(a.anchor)
from readers r
join anchors a on a.user_id = r.user_id
where a.anchor >= public.pocket_feature_from_month_v1('persistent_pockets',
    case when r.scope = 'personal' then 'personal' else 'household' end,
    coalesce(r.household_id, r.user_id))
  and not exists (
    select 1 from public.budgets t
    where ((r.scope = 'personal' and t.household_id is null and t.user_id = r.user_id)
        or (r.scope <> 'personal' and t.household_id = r.household_id))
      and upper(t.currency) = r.currency
      and date_trunc('month', t.period_month)::date = a.anchor)
group by 1 order by 1;

-- 4.2 Dry run: what one run does, rolled back. Expect failed = 0.
begin;
select public.continue_due_pocket_months_v1(200);
rollback;

-- 4.3 After real runs: continued rows by month.
select date_trunc('month', period_month)::date as month, count(*) as continued_months
from public.budgets
where continued_from_budget_id is not null
group by 1 order by 1;
