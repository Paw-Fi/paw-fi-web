-- Preview for 20261220091000_recurring_excluded_dates_ledger.sql. READ ONLY.
--
-- Lists the recurring templates whose recurrence_rule.excluded_dates misses a
-- slot the occurrence ledger records as confirmed, skipped or
-- completed_no_transaction, with the dates the repair would append. The
-- predicate is the repair's own. Before the migration it shows what the repair
-- will change; after it, an empty §2 means the repair (and any rerun) has
-- nothing left to add. Output contains series, user and Space identifiers:
-- run it with an authorised operator role and do not share the output.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f recurring_excluded_dates_ledger_preview_readonly.sql
begin transaction read only;
set local statement_timeout = '120s';

-- §1 Counts: templates and dates the repair will add, by scope and status.
with missing as (
  select series.id, series.household_id, occurrence.status
  from public.expenses series
  join public.recurring_occurrences occurrence on occurrence.recurring_id = series.id
  where series.is_recurring is true and series.deleted_at is null
    and jsonb_typeof(series.recurrence_rule) = 'object'
    and coalesce(jsonb_typeof(series.recurrence_rule -> 'excluded_dates'), 'array') = 'array'
    and not public.recurring_series_is_provider_managed_v1(series)
    and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
    and not coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
      ? to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD')
)
select case when household_id is null then 'personal' else 'space' end as scope, status,
  count(distinct id) as templates, count(*) as dates_to_add
from missing
group by 1, 2
order by 1, 2;

-- §2 Detail: one row per template the repair will change.
select series.id, series.user_id, series.household_id,
  series.recurrence_rule -> 'excluded_dates' as current_excluded_dates,
  jsonb_agg(to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD')
    order by occurrence.scheduled_occurrence_date) as dates_to_add,
  jsonb_agg(occurrence.status order by occurrence.scheduled_occurrence_date) as ledger_statuses
from public.expenses series
join public.recurring_occurrences occurrence on occurrence.recurring_id = series.id
where series.is_recurring is true and series.deleted_at is null
  and jsonb_typeof(series.recurrence_rule) = 'object'
  and coalesce(jsonb_typeof(series.recurrence_rule -> 'excluded_dates'), 'array') = 'array'
  and not public.recurring_series_is_provider_managed_v1(series)
  and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
  and not coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
    ? to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD')
group by series.id, series.user_id, series.household_id, series.recurrence_rule
order by series.household_id nulls first, series.user_id, series.id;

-- §3 Not repaired (for information): live templates that miss such a date but
-- are provider-managed or carry a non-array excluded_dates. Their Pocket
-- projection is still corrected by the ledger predicate.
select series.id, series.user_id, series.household_id,
  public.recurring_series_is_provider_managed_v1(series) as provider_managed,
  jsonb_typeof(series.recurrence_rule -> 'excluded_dates') as excluded_dates_type,
  count(*) as dates_missing
from public.expenses series
join public.recurring_occurrences occurrence on occurrence.recurring_id = series.id
where series.is_recurring is true and series.deleted_at is null
  and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
  and (public.recurring_series_is_provider_managed_v1(series)
    or jsonb_typeof(series.recurrence_rule) is distinct from 'object'
    or coalesce(jsonb_typeof(series.recurrence_rule -> 'excluded_dates'), 'array') <> 'array')
  and not (case when jsonb_typeof(series.recurrence_rule -> 'excluded_dates') = 'array'
    then series.recurrence_rule -> 'excluded_dates' else '[]'::jsonb end)
    ? to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD')
group by series.id, series.user_id, series.household_id
order by series.id;

rollback;
