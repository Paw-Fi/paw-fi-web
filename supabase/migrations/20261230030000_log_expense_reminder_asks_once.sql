-- The reminder to log an expense asks the database one question per run.
--
-- expense-daily-nudges (every 15 minutes) read 5,000 contacts and then asked
-- three questions for every 120 of them, 126 per run: who was reminded lately,
-- what everybody logged last, and how many reminders they got. That took 2 s in
-- the database each time, although two in three people were reminded this week
-- and cannot be due.
--
-- This function answers all of it for the people who can be due: 0.16 s. The
-- rules (hour, weekly rhythm, pause after ignored reminders) stay in the Edge
-- Function.
--
-- Deploy the function after this migration. get_last_expense_per_user,
-- get_recent_log_expense_reminder_users and get_log_expense_reminder_stats stay
-- for the version that is live until then.
--
-- Rollback: deploy the previous expense-daily-nudges, then
--   drop function public.get_log_expense_reminder_people_v1(integer, timestamptz, timestamptz);

create or replace function public.get_log_expense_reminder_people_v1(
  p_people integer,
  p_quiet_since timestamptz,
  p_stats_since timestamptz
)
returns table (
  user_id uuid,
  preferred_timezone text,
  last_created_at timestamptz,
  last_amount_cents bigint,
  last_currency text,
  last_category text,
  last_source text,
  last_raw_text text,
  reminder_count bigint,
  last_reminder_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  with newest as materialized (
    select contact.user_id, contact.preferred_timezone
    from public.user_contacts contact
    where contact.user_id is not null
    order by contact.created_at desc
    limit p_people
  ), not_reminded as materialized (
    select newest.user_id, newest.preferred_timezone
    from newest
    where not exists (
      select 1
      from public.notification_events event
      where event.user_id = newest.user_id
        and event.event_type = 'log_expense_reminder'
        and event.created_at >= p_quiet_since
    )
  )
  select person.user_id, person.preferred_timezone,
    last_expense.created_at, last_expense.amount_cents, last_expense.currency,
    last_expense.category, last_expense.source, last_expense.raw_text,
    reminders.count, reminders.last_at
  from not_reminded person
  left join lateral (
    select expense.created_at, expense.amount_cents, expense.currency,
      expense.category, expense.source, expense.raw_text
    from public.expenses expense
    where expense.user_id = person.user_id
      and expense.type = 'expense'
    order by expense.created_at desc
    limit 1
  ) last_expense on true
  cross join lateral (
    select count(*) as count, max(event.created_at) as last_at
    from public.notification_events event
    where event.user_id = person.user_id
      and event.event_type = 'log_expense_reminder'
      and event.created_at >= p_stats_since
  ) reminders
  where last_expense.created_at is null
    or last_expense.created_at <= p_quiet_since;
$$;

revoke all on function public.get_log_expense_reminder_people_v1(integer, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.get_log_expense_reminder_people_v1(integer, timestamptz, timestamptz)
  to service_role;
