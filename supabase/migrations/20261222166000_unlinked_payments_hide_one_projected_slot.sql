-- Two identical recurring series (the same allowance for two children) hid each
-- other's unpaid slot: get_projected_scoped_recurring_expenses_v1 drops a
-- projected slot when a live payment with the same terms exists, and did not
-- ask whether that payment already pays a slot of another series. Paying one
-- series made the other one disappear from every forecast.
--
-- Only a payment that is linked to no series now hides a projected slot: it has
-- no parent_recurring_id and no occurrence names it. Each such payment hides
-- one slot; before, it hid the slots of every identical series.
--
-- Pocket forecasts, wallets, month reviews and chat all read projections
-- through this function; calendar and summary reads only count real rows, and
-- the occurrence list and badge read the ledger. Nothing else changes: unpaid
-- slots still count nowhere as spent (20261220110000).
--
-- The body is otherwise identical to 20261220100000_recurring_projection_bounded_actuals.sql. A later redefinition must keep its bounded candidate set
-- (pockets-performance.local.mjs).
--
-- Rollback: re-run the function from 20261220100000.

set lock_timeout = '10s';

create or replace function public.get_projected_scoped_recurring_expenses_v1(
  p_user_id uuid, p_scope text, p_household_id uuid default null, p_currency text default null,
  p_range_start date default null, p_range_end date default null
) returns table (
  id text, recurring_id uuid, date date, amount_cents bigint, currency text, category text,
  household_id uuid, user_id uuid, split_group_id uuid, raw_text text, created_at timestamptz,
  updated_at timestamptz, type text, is_recurring boolean, account_id uuid
)
language sql stable set search_path to 'public'
as $$
  with scoped as (
    select e as series
    from public.expenses e
    where coalesce(e.is_recurring, false) = true
      and e.deleted_at is null
      and e.provider is null
      and e.bank_account_id is null
      and (
        (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'personal'
          and e.user_id = p_user_id and e.household_id is null)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'portfolio'
          and e.user_id = p_user_id and e.household_id = p_household_id)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'household'
          and e.household_id = p_household_id)
      )
  ),
  segments as (
    select sc.series, sc.series as terms_row, (
        select max(boundary.through_date) from public.recurring_series_terms boundary
        where boundary.series_id = (sc.series).id
          and (sc.series).recurrence_rule -> 'has_dated_terms' = 'true'::jsonb
      ) as after_date, null::date as through_date
    from scoped sc
    union all
    select sc.series, jsonb_populate_record(sc.series, boundary.terms), (
        select max(previous.through_date) from public.recurring_series_terms previous
        where previous.series_id = boundary.series_id and previous.through_date < boundary.through_date
      ), boundary.through_date
    from scoped sc
    join public.recurring_series_terms boundary on boundary.series_id = (sc.series).id
    where (sc.series).recurrence_rule -> 'has_dated_terms' = 'true'::jsonb
  ),
  recurring_scope as (
    select
      (seg.series).id as recurring_id,
      greatest(coalesce(nullif((seg.terms_row).recurrence_rule ->> 'anchor_date', '')::date,
        (seg.series).date), (seg.series).date) as anchor_date,
      lower(coalesce((seg.terms_row).recurrence_rule ->> 'frequency', 'monthly')) as frequency,
      greatest(coalesce(nullif((seg.terms_row).recurrence_rule ->> 'interval', '')::integer, 1), 1) as interval_value,
      case when jsonb_typeof((seg.series).recurrence_rule -> 'excluded_dates') = 'array' then
        array(select value::date from jsonb_array_elements_text((seg.series).recurrence_rule -> 'excluded_dates') value)
        else '{}'::date[] end as excluded_dates,
      case when seg.through_date is null then nullif((seg.series).recurrence_rule ->> 'end_date', '')::date
        else least(seg.through_date, nullif((seg.series).recurrence_rule ->> 'end_date', '')::date) end as end_date,
      case when p_range_start is null or seg.after_date is null then p_range_start
        else greatest(p_range_start, seg.after_date + 1) end as range_start,
      abs((seg.terms_row).amount_cents)::bigint as amount_cents,
      upper(coalesce((seg.terms_row).currency, '')) as currency,
      (seg.terms_row).category,
      (seg.series).household_id,
      (seg.series).user_id,
      (seg.series).split_group_id,
      (seg.terms_row).raw_text,
      (seg.series).created_at,
      (seg.series).updated_at,
      lower(coalesce((seg.terms_row).type::text, 'expense')) as type,
      (seg.terms_row).account_id
    from segments seg
    where lower(coalesce((seg.terms_row).recurrence_rule ->> 'projection_enabled', 'true')) <> 'false'
      and coalesce((seg.terms_row).recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) = false
      and (p_currency is null or upper(coalesce((seg.terms_row).currency, '')) = upper(p_currency))
  ),
  projected as materialized (
    select
      public.build_projected_recurring_expense_id_v1(rs.recurring_id::text, occurrence_date) as id,
      rs.recurring_id, occurrence_date as date, rs.amount_cents, rs.currency, rs.category,
      rs.household_id, rs.user_id, rs.split_group_id, rs.raw_text, rs.created_at, rs.updated_at,
      rs.type, false as is_recurring, rs.account_id
    from recurring_scope rs
    cross join lateral public.project_recurring_occurrence_dates_v1(
      p_anchor_date => rs.anchor_date, p_frequency => rs.frequency, p_interval => rs.interval_value,
      p_range_start => rs.range_start, p_range_end => p_range_end, p_end_date => rs.end_date,
      p_excluded_dates => rs.excluded_dates
    ) occurrence_date
  ),
  -- Slots still open. One the occurrence ledger records as paid, skipped or
  -- completed is never projected, whatever the series' excluded_dates and its
  -- payment's terms. Identical slots are numbered, so that each payment below
  -- hides one of them.
  open_slots as materialized (
    select p.*, row_number() over (
        partition by p.date, p.currency, lower(trim(coalesce(p.category, ''))), p.amount_cents,
          p.household_id, p.user_id, p.split_group_id, p.account_id, lower(trim(coalesce(p.raw_text, ''))), p.type
        order by p.recurring_id) as slot_number
    from projected p
    where not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p.recurring_id
        and occurrence.scheduled_occurrence_date = p.date
        and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
    )
  ),
  -- Live payments that can match a projected row: the caller's scope (a
  -- projected row has its series' user and Space) within the projected dates,
  -- and not linked to a series: a linked payment pays its own slot only.
  -- The keys are the expressions the match below has always compared.
  payment_candidates as materialized (
    select
      actual.id,
      actual.date,
      upper(coalesce(actual.currency, '')) as currency,
      lower(trim(coalesce(actual.category, ''))) as category_key,
      abs(actual.amount_cents)::bigint as amount_cents,
      coalesce(actual.household_id::text, '') as household_key,
      coalesce(actual.user_id::text, '') as user_key,
      coalesce(actual.split_group_id::text, '') as split_group_key,
      coalesce(actual.account_id::text, '') as account_key,
      lower(trim(coalesce(actual.raw_text, ''))) as raw_text_key,
      lower(coalesce(actual.type::text, 'expense')) as type
    from public.expenses actual
    where coalesce(actual.is_recurring, false) = false
      and actual.deleted_at is null
      and actual.parent_recurring_id is null
      and (
        (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'personal'
          and actual.user_id = p_user_id and actual.household_id is null)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'portfolio'
          and actual.user_id = p_user_id and actual.household_id = p_household_id)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'household'
          and actual.household_id = p_household_id)
      )
      and actual.date >= (select min(span.date) from projected span)
      and actual.date <= (select max(span.date) from projected span)
  ),
  -- An unlinked payment with a slot's terms hides one such slot. The ledger is
  -- probed per matching payment (a scalar subquery keeps the index lookup under
  -- every plan), not joined for the whole scope.
  hidden_slots as materialized (
    select p.id
    from open_slots p
    join payment_candidates actual on actual.date = p.date
      and actual.currency = p.currency
      and actual.category_key = lower(trim(coalesce(p.category, '')))
      and actual.amount_cents = p.amount_cents
      and actual.household_key = coalesce(p.household_id::text, '')
      and actual.user_key = coalesce(p.user_id::text, '')
      and actual.split_group_key = coalesce(p.split_group_id::text, '')
      and actual.account_key = coalesce(p.account_id::text, '')
      and actual.raw_text_key = lower(trim(coalesce(p.raw_text, '')))
      and actual.type = p.type
    group by p.id, p.slot_number
    having count(*) filter (where (
      select linked.id from public.recurring_occurrences linked
      where linked.actual_transaction_id = actual.id) is null) >= p.slot_number
  )
  select p.id, p.recurring_id, p.date, p.amount_cents, p.currency, p.category,
    p.household_id, p.user_id, p.split_group_id, p.raw_text, p.created_at,
    p.updated_at, p.type, p.is_recurring, p.account_id
  from open_slots p
  where not exists (select 1 from hidden_slots hidden where hidden.id = p.id);
$$;

reset lock_timeout;
