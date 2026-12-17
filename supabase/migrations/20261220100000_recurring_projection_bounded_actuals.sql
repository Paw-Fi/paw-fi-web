-- Pocket reads timed out after the 2026-12-16 release (incident 2026-12-17).
--
-- 1. get_projected_scoped_recurring_expenses_v1 drops a projected occurrence
--    when a live payment with the same terms exists. That anti-join only
--    compared expressions (coalesce(...::text), lower(trim(...))), so nothing
--    tied it to the caller's rows. Since 20261210120000 added the dated-terms
--    UNION ALL, the generic plan PostgreSQL 15 builds for this SQL function
--    estimates twice as many occurrences and hashes the whole expenses table
--    on every call (Production EXPLAIN: Hash Anti Join over Seq Scan on
--    expenses, ~140k live rows). Pocket month reads call it several times;
--    get_pockets_month_v4 then exceeded the 8 s authenticated
--    statement_timeout for users with recurring series.
--
--    The payments it can match are first collected from the caller's own
--    scope and the projected date span (materialized), then compared with
--    exactly the same expressions as before. The scope and date predicates
--    are implied by the existing equalities (a projected row carries its
--    series' user and Space, and its date), so results are unchanged; the
--    work is bounded by the scope's own rows under any join strategy.
--
--    The body is otherwise identical to 20261220091000_recurring_excluded_
--    dates_ledger.sql (dated terms, excluded_dates, occurrence ledger). A later
--    redefinition of this function must keep the bounded candidate set; the
--    local suite pockets-performance.local.mjs fails if a projection plan
--    scans expenses outside the caller's scope.
--
-- 2. ensure_pocket_months_safe_v1 no longer catches query_canceled. Catching
--    it disarmed the statement timeout: the read kept running after the
--    cancel (Production responses up to 46 s) and reported the continuation as
--    skipped. A cancelled read now fails as cancelled, including a read whose
--    continuation waited on another device's month lock (advisory locks wait
--    until the statement timeout cancels them); the apps back off and read
--    again. lock_not_available (an explicit lock_timeout), deadlock,
--    serialization and read-only errors are still skipped, and the statement
--    timeout stays armed for them.
--
-- Rollback: re-run the projection from 20261220091000 and the wrapper from
-- 20261215120000.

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
  -- Live payments that can match a projected row: the caller's scope (a
  -- projected row has its series' user and Space) within the projected dates.
  -- The keys are the expressions the match below has always compared.
  payment_candidates as materialized (
    select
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
  )
  select p.id, p.recurring_id, p.date, p.amount_cents, p.currency, p.category,
    p.household_id, p.user_id, p.split_group_id, p.raw_text, p.created_at,
    p.updated_at, p.type, p.is_recurring, p.account_id
  from projected p
  where not exists (
    select 1 from payment_candidates actual
    where actual.date = p.date
      and actual.currency = p.currency
      and actual.category_key = lower(trim(coalesce(p.category, '')))
      and actual.amount_cents = p.amount_cents
      and actual.household_key = coalesce(p.household_id::text, '')
      and actual.user_key = coalesce(p.user_id::text, '')
      and actual.split_group_key = coalesce(p.split_group_id::text, '')
      and actual.account_key = coalesce(p.account_id::text, '')
      and actual.raw_text_key = lower(trim(coalesce(p.raw_text, '')))
      and actual.type = p.type
  )
  -- A slot the occurrence ledger records as paid, skipped or completed is never
  -- projected, whatever the series' excluded_dates and its payment's terms.
  and not exists (
    select 1 from public.recurring_occurrences occurrence
    where occurrence.recurring_id = p.recurring_id
      and occurrence.scheduled_occurrence_date = p.date
      and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
  );
$$;

-- Read paths call this wrapper. Identical to 20261215120000 except that a
-- cancelled statement (statement_timeout, cancel request) is no longer caught.
create or replace function public.ensure_pocket_months_safe_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_through_month date
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.ensure_pocket_months_v1(p_user_id, p_scope, p_household_id, p_through_month);
exception
  when read_only_sql_transaction or lock_not_available or deadlock_detected
    or serialization_failure then
    raise log 'pocket continuation skipped: %', sqlstate;
    return 0;
  when others then
    raise warning 'pocket continuation failed: %', sqlstate;
    return 0;
end;
$$;
