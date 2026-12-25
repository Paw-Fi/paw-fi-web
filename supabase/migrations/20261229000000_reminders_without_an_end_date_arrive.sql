-- Reminders for recurring payments without an end date are delivered again.
--
-- Before a reminder is sent, this function answers whether it is still wanted.
-- It asked "not (day > end date)". Without an end date that is neither true nor
-- false, so the answer was always no: since 2026-12-17 every reminder for a
-- payment that simply goes on was dropped as "Recurring occurrence no longer
-- deliverable" (about 240 a day; before, 30 to 70 a day arrived).
--
-- Reminders that were dropped stay dropped: their row is marked as handled.
--
-- Rollback: re-create the function from 20261210120000.

create or replace function public.is_recurring_reminder_deliverable_v1(p_event_id uuid)
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_event public.notification_events%rowtype;
  v_day date;
  v_series_id uuid;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then return false; end if;
  select * into v_event from public.notification_events
  where id = p_event_id and event_type = 'recurring_reminder' and is_sent is false;
  if not found then return false; end if;
  begin
    v_day := (v_event.payload ->> 'occurrence_date')::date;
    v_series_id := (v_event.payload ->> 'expense_id')::uuid;
  exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation then
    return false;
  end;
  if v_day is null or v_series_id is null then return false; end if;
  return exists (
    select 1 from public.expenses series
    where series.id = v_series_id and series.deleted_at is null and series.is_recurring is true
      and ((series.household_id is null and series.user_id = v_event.user_id)
        or (series.household_id is not null
          and public.is_member_of_household(series.household_id, v_event.user_id)
          and (series.user_id = v_event.user_id or series.privacy_scope::text = 'full')))
      and not (coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb) ? v_day::text)
      and (v_day > nullif(series.recurrence_rule ->> 'end_date', '')::date) is not true
      and not exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = series.id and occurrence.scheduled_occurrence_date = v_day
          and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')));
end;
$$;
