-- Late recurring payments are asked about once a day, all in one push.
--
-- Until now every late payment had two pushes of its own, one and three days
-- after its due date (a daily series one and three hours after its time): up to
-- 25 a day for one person, and none of them said which payment it was about.
--
-- Now, at 09:00 on the recipient's clock (no time zone: UTC, as for every
-- recurring push):
-- - one push per person and Space (Personal is one) names all payments that are
--   one or three days late and still open;
-- - after three without an answer there are no more until that person confirms or
--   skips something in that Space. The badge in the app stays;
-- - a series found by a bank waits until the third day: the bank's transaction
--   usually confirms it by then.
-- The event keeps only which payments it is about. Which of them are still open
-- when it is sent, and what they are called, the senders ask
-- recurring_reminder_payments_v1 (20261229080100). It has no expense_id of its
-- own: whatever settles that payment would delete the event for all of them, and
-- suppress_resolved_recurring_reminder_event_v1 would store its name.
--
-- Deploy order: after 20261229080100, then both senders at once. The senders of
-- before find no payment in these events and close them without a push.
--
-- recurring_overdue_nudges_sent is no longer written: the event says itself which
-- payments it is about. The table stays until the next cleanup.
--
-- Rollback: re-create recurring_nudges_same_day_v1, claim_notification_event and
-- enqueue_recurring_overdue_confirmation_nudges_v1 from 20261226070000.

begin;
set local lock_timeout = '10s';

create or replace function public.enqueue_recurring_overdue_confirmation_nudges_v1(p_now timestamptz default now())
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_created integer;
begin
  -- Two runs at once would each miss what the other one queues.
  perform pg_advisory_xact_lock(hashtextextended('enqueue_recurring_overdue_confirmation_nudges_v1', 0));

  with people as materialized (
    select phone.user_id, public.user_preferred_timezone_v1(phone.user_id) as zone
    from (select distinct device.user_id from public.devices device where device.is_active is not false) phone
  ), clocks as materialized (
    -- Reading a zone is slow, and most people share a few.
    select zones.zone, public.user_wall_time_v1(zones.zone, p_now) as wall_now
    from (select distinct people.zone from people) zones
  ), late as (
    select people.user_id, series.household_id, series.id, due.day, series.amount_cents
    from people
    join clocks on clocks.zone is not distinct from people.zone
      and clocks.wall_now::time >= time '09:00' and clocks.wall_now::time < time '09:30'
    cross join lateral public.recurring_series_for_v1(people.user_id) series
    cross join lateral (
      select max(clocks.wall_now::date - late_by.days) as day
      from (values (1), (3)) late_by(days)
      where (late_by.days = 3 or not public.recurring_series_is_provider_managed_v1(series))
        and public.recurring_payment_is_open_v1(series, clocks.wall_now::date - late_by.days)
    ) due
    where due.day is not null
  ), pushes as (
    select late.user_id, late.household_id,
      jsonb_agg(jsonb_build_object('expense_id', late.id, 'occurrence_date', late.day)
        order by late.day desc, late.amount_cents desc, late.id) as payments
    from late
    group by late.user_id, late.household_id
  )
  insert into public.notification_events (household_id, user_id, event_type, payload, created_at)
  select pushes.household_id, pushes.user_id, 'recurring_reminder',
    jsonb_build_object('phase', 'overdue', 'payments', pushes.payments, 'expires_at', p_now + interval '12 hours'),
    p_now
  from pushes
  cross join lateral (
    select max(coalesce(answer.confirmed_at, answer.updated_at)) as at
    from public.recurring_occurrences answer
    join public.expenses series on series.id = answer.recurring_id
    where answer.confirmed_by_user_id = pushes.user_id
      and series.household_id is not distinct from pushes.household_id
  ) answered
  cross join lateral (
    select count(*) filter (where earlier.created_at > p_now - interval '20 hours') as today,
      count(*) filter (where earlier.payload ? 'payments' and earlier.is_sent and earlier.went_out
        and (answered.at is null or earlier.created_at > answered.at)) as unanswered
    from public.notification_events earlier
    where earlier.user_id = pushes.user_id and earlier.event_type = 'recurring_reminder'
      and earlier.payload ->> 'phase' = 'overdue'
      and earlier.household_id is not distinct from pushes.household_id
  ) sent
  where sent.today = 0 and sent.unanswered < 3;
  get diagnostics v_created = row_count;
  return v_created;
end;
$$;

-- Only the two stages used it.
drop function public.recurring_nudges_same_day_v1(jsonb);

commit;
