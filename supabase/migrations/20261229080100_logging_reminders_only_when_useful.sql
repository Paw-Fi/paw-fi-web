-- The reminder to log an expense goes out only when it is of use, and what is
-- waiting to be sent is checked again right before it is sent.
--
-- Until now the Edge Function expense-daily-nudges decided this. It
-- - could not be switched off: the setting it read has no switch in any app;
-- - kept reminding people who opened Moneko every day, people without a phone to
--   remind, and whoever had stopped logging for good, every week;
-- - measured silence from expenses.created_at, which clients set to the time of
--   the payment, and only from expenses: a week of income, or a purchase entered
--   late, still counted as silence;
-- - sent what it had queued even if the person logged something in between;
-- - put the last amount, merchant and note into every push.
--
-- Now the database decides, in one place:
-- - log_expense_reminder_need_v1 says whether somebody still needs one. The job
--   asks it before queueing and claim_notification_event before sending.
-- - At most three per lapse, then nothing until the person logs again.
-- - One reminder per person, whatever Spaces they are in.
--
-- Also here, because they share the job and the check before sending:
-- - a bank that needs a new sign-in, and an email import about to expire;
-- - a push about a Space no longer reaches somebody who has left it, and each
--   member can switch off those about what the others enter there;
-- - a push about recurring payments names those that are still open when it is
--   sent (recurring_reminder_payments_v1). The two stages of a late payment, each
--   with its own clock, are gone: 20261229080200 makes one push a day of them.
--
-- Deploy order: this migration, both senders right after it, then
-- expense-daily-nudges: the old senders do not know the two new kinds and do not
-- note what they have sent (went_out), so it would not count. In between, the old
-- function goes on queueing by its old rules, and what is not needed is withdrawn
-- before it is sent.
--
-- Without a caller once the functions are deployed, and here until the next
-- cleanup: get_last_expense_per_user, get_recent_log_expense_reminder_users,
-- get_log_expense_reminder_stats and is_recurring_reminder_deliverable_v1.
--
-- Rollback: deploy the previous expense-daily-nudges and both previous senders,
-- re-create claim_notification_event from 20261226070000 and merge_user_contacts
-- from 20261205000000, then drop the functions below. The columns can stay.

-- 1. New columns -----------------------------------------------------------

-- Each table in a transaction of its own: a request that has written one of them
-- may be waiting for another. They can run again if a later one fails.

-- The switch for a Shared Space. Members read and write their own rows.
begin;
set local lock_timeout = '10s';

alter table public.sharing_prefs
  add column if not exists notify_transactions boolean not null default true;

comment on column public.sharing_prefs.notify_transactions is
  'Whether this member is told when somebody else adds, changes or deletes a transaction in this Space.';

commit;

-- Which notifications count as sent. The senders close one also when there is no
-- device or nothing left to say, and explain that in free text only.
begin;
set local lock_timeout = '10s';

alter table public.notification_events
  add column if not exists went_out boolean not null default true;
alter table public.notification_events
  alter column went_out set default false;

comment on column public.notification_events.went_out is
  'Whether Firebase accepted the push for at least one device. True for rows from before this column.';

commit;

begin;
set local lock_timeout = '10s';

alter table public.user_contacts
  add column logging_reminders_enabled boolean not null default true;

comment on column public.user_contacts.logging_reminders_enabled is
  'Whether this person wants reminders to log their spending. Written by set_logging_reminders_enabled_v1.';

-- Clients read their own row but cannot write it.
create function public.set_logging_reminders_enabled_v1(p_enabled boolean)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_enabled is null then
    raise exception 'A choice is required' using errcode = '22004';
  end if;
  insert into public.user_contacts (user_id, logging_reminders_enabled)
  values (v_user_id, p_enabled)
  on conflict (user_id) do update
    set logging_reminders_enabled = excluded.logging_reminders_enabled, updated_at = now();
  return p_enabled;
end;
$$;

-- Linking WhatsApp or Telegram merges two rows of one person. Whoever had
-- switched the reminders off keeps them off.
do $migration$
declare
  fn regprocedure := 'public.merge_user_contacts(uuid, uuid)'::regprocedure;
  anchor constant text := $old$    updated_at = now()
  where id = p_primary_contact_id;$old$;
  kept constant text := $new$    logging_reminders_enabled = primary_row.logging_reminders_enabled
      and secondary_row.logging_reminders_enabled,
    updated_at = now()
  where id = p_primary_contact_id;$new$;
  ddl text := pg_get_functiondef(fn);
begin
  if position('logging_reminders_enabled' in ddl) > 0 then return; end if;
  if cardinality(string_to_array(ddl, anchor)) <> 2 then
    raise exception 'Unexpected definition of %', fn;
  end if;
  execute replace(ddl, anchor, kept);
end;
$migration$;

-- 2. Who still needs a reminder to log ----------------------------------------

-- What somebody recorded themselves since p_since. Income and transfers count
-- like expenses, in every Space. inserted_at is the server's own clock, so an
-- entry made offline counts when it arrives; the condition before it is there
-- for idx_expenses_mobile_delta_user_changed. A confirmed recurring payment
-- keeps the author and the age of its series, so who confirmed it, and when,
-- comes from the occurrence.
create function public.recorded_entries_v1(p_user_id uuid, p_since timestamptz)
returns table (recorded_at timestamptz, space_id uuid, is_private boolean)
language sql stable set search_path = ''
as $$
  select entry.inserted_at, entry.household_id, entry.privacy_scope is distinct from 'full'
  from public.expenses entry
  where entry.user_id = p_user_id and entry.deleted_at is null
    and coalesce(entry.updated_at, entry.created_at, '1970-01-01 00:00:00+00'::timestamptz) > p_since
    and entry.inserted_at > p_since
  union all
  select occurrence.confirmed_at, entry.household_id, entry.privacy_scope is distinct from 'full'
  from public.recurring_occurrences occurrence
  join public.expenses entry on entry.id = occurrence.actual_transaction_id and entry.deleted_at is null
  where occurrence.confirmed_by_user_id = p_user_id and occurrence.status = 'confirmed'
    and occurrence.confirmed_at > p_since;
$$;

-- kind is null while no reminder is needed. Otherwise
--   'first'  a new account that has not logged anything yet, step 1 or 2;
--   'lapsed' somebody who used to log and stopped, step 1 to 3.
-- The time of day is not decided here: the job picks it, and a queued reminder
-- is checked again with the same function.
create function public.log_expense_reminder_need_v1(
  p_user_id uuid, p_now timestamptz, out kind text, out step integer
)
language plpgsql stable set search_path = ''
as $$
declare
  v_silent_since timestamptz;
  v_last_space uuid;
  v_longest_pause integer;
  v_kind text := 'lapsed';
  v_sent integer;
  v_last_sent timestamptz;
begin
  -- Whoever has no settings yet has not switched them off.
  if exists (
      select 1 from public.user_contacts contact
      where contact.user_id = p_user_id and not contact.logging_reminders_enabled)
    or not exists (
      select 1 from public.devices device
      where device.user_id = p_user_id and device.is_active is not false)
    -- An older app could switch reminders off per Space.
    or exists (
      select 1 from public.sharing_prefs preference
      join public.household_members member
        on member.household_id = preference.household_id and member.user_id = preference.user_id
      where preference.user_id = p_user_id and preference.enable_nudges is false)
    -- They have just been in the app and saw for themselves what is there.
    or exists (
      select 1 from public.daily_app_activity activity
      where activity.user_id = p_user_id
        and activity.activity_day > (p_now at time zone 'UTC')::date - 3)
    -- Their bank brings in what they spend: with Plus, and as long as it
    -- delivers (a working one does so every day). If it waits for a new sign-in,
    -- bank_sign_in_required says so: logging by hand is not what they need.
    or exists (
      select 1 from public.bank_connections bank
      where bank.user_id = p_user_id
        and (public.bank_sign_in_needed_v1(bank.id)
          or (bank.removed_at is null and bank.status not in ('disabled', 'disconnected')
            and coalesce(bank.last_successful_sync_at, bank.created_at) > p_now - interval '7 days'
            and public.user_has_plus_entitlement(p_user_id))))
    -- Anything else Moneko has to say, or has just said, comes first.
    or exists (
      select 1 from public.notification_events other
      where other.user_id = p_user_id and other.event_type <> 'log_expense_reminder'
        and other.created_at > p_now - interval '3 days'
        and (other.went_out or not other.is_sent))
    -- They have already sent transactions by email, and know that they wait.
    or exists (
      select 1 from public.email_import_reviews review
      where review.user_id = p_user_id and review.status = 'pending' and review.expires_at > p_now)
  then
    return;
  end if;

  select recorded.recorded_at, recorded.space_id into v_silent_since, v_last_space
  from public.recorded_entries_v1(p_user_id, p_now - interval '60 days') recorded
  order by recorded.recorded_at desc
  limit 1;

  if v_silent_since is null then
    if exists (select 1 from public.expenses entry where entry.user_id = p_user_id) then
      return; -- Stopped more than 60 days ago: they have left it.
    end if;
    v_kind := 'first';
    select account.created_at into v_silent_since from auth.users account where account.id = p_user_id;
    if v_silent_since is null
      or p_now < v_silent_since + interval '3 days'
      or p_now > v_silent_since + interval '21 days' then
      return;
    end if;
  else
    -- Not before a week, and not before the longest pause between their last
    -- six logging days: who logs once a month is on time after four weeks. After
    -- a month at the latest, however long they have once been away.
    select coalesce(max(gap.days), 0) into v_longest_pause
    from (
      select day.logged_on - lag(day.logged_on) over (order by day.logged_on) as days
      from (
        select distinct (recorded.recorded_at at time zone 'UTC')::date as logged_on
        from public.recorded_entries_v1(p_user_id, p_now - interval '180 days') recorded
        order by 1 desc
        limit 6
      ) day
    ) gap;
    if p_now < v_silent_since + make_interval(days => greatest(7, least(v_longest_pause, 30) + 1)) then
      return;
    end if;
  end if;

  -- Somebody else keeps the Shared Space up to date in which they logged last
  -- (any Space of theirs, for who has never logged). Entries kept private do not
  -- count: they are not part of the shared record.
  if exists (
    select 1 from public.household_members member
    join public.household_members other
      on other.household_id = member.household_id and other.user_id <> member.user_id
    cross join lateral public.recorded_entries_v1(other.user_id, p_now - interval '7 days') recorded
    where member.user_id = p_user_id
      and (v_kind = 'first' or member.household_id = v_last_space)
      and recorded.space_id = member.household_id and not recorded.is_private
  ) then
    return;
  end if;

  -- Reminders that went out in this lapse, those of the old job included.
  -- A week after the first, two weeks after the second; half a day less here,
  -- because the job picks the time of day.
  select count(*), max(reminder.created_at) into v_sent, v_last_sent
  from public.notification_events reminder
  where reminder.user_id = p_user_id and reminder.event_type = 'log_expense_reminder'
    and reminder.created_at > v_silent_since and reminder.is_sent and reminder.went_out;
  if v_sent >= (case v_kind when 'first' then 2 else 3 end)
    or v_last_sent > p_now - (case v_sent when 1 then interval '156 hours' else interval '324 hours' end) then
    return;
  end if;

  kind := v_kind;
  step := v_sent + 1;
end;
$$;

-- Queues the reminders that are due now. Each person is reminded within the hour
-- after the time of day at which they last logged something (or signed up),
-- between 09:00 and 21:00 on their clock. Without a stored time zone that time
-- of day is used as it is: they were up then.
create function public.enqueue_log_expense_reminders_v1(p_now timestamptz default now())
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_created integer;
begin
  with reachable as materialized (
    select phone.user_id, nullif(btrim(contact.preferred_timezone), '') as zone
    from (select distinct device.user_id from public.devices device where device.is_active is not false) phone
    left join public.user_contacts contact on contact.user_id = phone.user_id
    where contact.logging_reminders_enabled is not false
  ), clocks as materialized (
    -- Reading a zone is slow, and most people share a few.
    select zones.zone, public.user_wall_time_v1(zones.zone, p_now) as wall_now
    from (select distinct reachable.zone from reachable) zones
  ), due as (
    select reachable.user_id, target.at::date as local_date
    from reachable
    join clocks on clocks.zone is not distinct from reachable.zone
    join auth.users account on account.id = reachable.user_id
    cross join lateral (
      select max(recorded.recorded_at) as recorded_at
      from public.recorded_entries_v1(reachable.user_id, p_now - interval '60 days') recorded
    ) last
    cross join lateral (
      select ((coalesce(last.recorded_at, account.created_at) at time zone 'UTC')
        + (clocks.wall_now - (p_now at time zone 'UTC')))::time as usual
    ) habit
    cross join lateral (
      select case when reachable.zone is null then habit.usual
        else least(greatest(habit.usual, time '09:00'), time '20:00') end as clock
    ) wanted
    cross join lateral (
      select clocks.wall_now::date + wanted.clock
        - case when wanted.clock > clocks.wall_now::time then interval '1 day' else interval '0' end as at
    ) target
    where clocks.wall_now < target.at + interval '1 hour'
  )
  insert into public.notification_events (user_id, event_type, local_date, payload)
  select due.user_id, 'log_expense_reminder', due.local_date,
    jsonb_build_object('kind', need.kind, 'step', need.step)
  from due
  cross join lateral public.log_expense_reminder_need_v1(due.user_id, p_now) need
  where need.kind is not null
  -- uniq_notification_events_log_expense_per_local_day: one a day, also when two
  -- runs overlap.
  on conflict do nothing;
  get diagnostics v_created = row_count;
  return v_created;
end;
$$;

-- 3. A bank that needs a new sign-in, an import that is about to expire ----------

-- Whether this is a decent hour for somebody: daytime on their clock. Without a
-- stored time zone it is the hour after the time of day at which they did
-- something themselves (p_active_at): they were up then.
create function public.is_decent_hour_v1(p_user_id uuid, p_active_at timestamptz, p_now timestamptz)
returns boolean
language sql stable set search_path = ''
as $$
  select case
    when zone.name is null then extract(epoch from p_now - p_active_at)::numeric % 86400 < 3600
    else public.user_wall_time_v1(zone.name, p_now)::time between time '09:00' and time '20:00'
  end
  from (select public.user_preferred_timezone_v1(p_user_id) as name) zone;
$$;

-- The state in which both apps offer "Reconnect", for somebody who can do it:
-- only the person who linked a bank can, with Plus, and in a Space only as owner
-- or admin.
create function public.bank_sign_in_needed_v1(p_connection_id uuid)
returns boolean
language sql stable set search_path = ''
as $$
  select exists (
    select 1 from public.bank_connections bank
    where bank.id = p_connection_id
      and bank.removed_at is null and bank.status not in ('disabled', 'disconnected')
      and coalesce(bank.item_status, '') not in ('removed', 'pending_removal')
      and (bank.status = 'needs_reauth' or bank.item_status = 'pending_relink'
        or bank.relink_state = 'required')
      and public.user_has_plus_entitlement(bank.user_id)
      and (bank.household_id is null or exists (
        select 1 from public.household_members member
        where member.household_id = bank.household_id and member.user_id = bank.user_id
          and member.role in ('owner', 'admin')))
  );
$$;

-- One push per person, however many banks wait; again after a week if it is
-- still needed, then nothing for two months.
create function public.enqueue_bank_sign_in_reminders_v1(p_now timestamptz default now())
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_created integer;
begin
  -- Two runs at once would each miss what the other one queues.
  perform pg_advisory_xact_lock(hashtextextended('enqueue_bank_sign_in_reminders_v1', 0));
  insert into public.notification_events (user_id, event_type, payload)
  select distinct on (bank.user_id) bank.user_id, 'bank_sign_in_required',
    jsonb_build_object('connection_id', bank.id)
  from public.bank_connections bank
  where public.bank_sign_in_needed_v1(bank.id)
    and exists (
      select 1 from public.devices device
      where device.user_id = bank.user_id and device.is_active is not false)
    and public.is_decent_hour_v1(bank.user_id, bank.created_at, p_now)
    and (
      select count(*) < 2 and count(*) filter (where earlier.created_at > p_now - interval '156 hours') = 0
      from public.notification_events earlier
      where earlier.user_id = bank.user_id and earlier.event_type = 'bank_sign_in_required'
        and earlier.created_at > p_now - interval '60 days'
        and (earlier.went_out or not earlier.is_sent))
  order by bank.user_id, bank.created_at, bank.id;
  get diagnostics v_created = row_count;
  return v_created;
end;
$$;

-- One push per review, on its last day and while there is still time.
create function public.enqueue_email_import_review_reminders_v1(p_now timestamptz default now())
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_created integer;
begin
  -- Two runs at once would each miss what the other one queues.
  perform pg_advisory_xact_lock(hashtextextended('enqueue_email_import_review_reminders_v1', 0));
  insert into public.notification_events (user_id, event_type, payload)
  select review.user_id, 'email_import_review_expiring',
    jsonb_build_object('review_id', review.id, 'expires_at', review.expires_at)
  from public.email_import_reviews review
  where review.status = 'pending'
    and review.expires_at between p_now + interval '2 hours' and p_now + interval '24 hours'
    and exists (
      select 1 from public.devices device
      where device.user_id = review.user_id and device.is_active is not false)
    and public.is_decent_hour_v1(review.user_id, review.created_at, p_now)
    and not exists (
      select 1 from public.notification_events earlier
      where earlier.user_id = review.user_id and earlier.event_type = 'email_import_review_expiring'
        and earlier.payload ->> 'review_id' = review.id::text);
  get diagnostics v_created = row_count;
  return v_created;
end;
$$;

-- 4. The check right before sending ---------------------------------------------

-- The recurring series somebody is told about: their own, and in a Shared Space
-- also those the others share with everybody (no privacy_scope: they do not).
create function public.recurring_series_for_v1(p_user_id uuid)
returns setof public.expenses
language sql stable set search_path = ''
as $$
  select series.* from public.expenses series
  where series.user_id = p_user_id and series.household_id is null
    and series.is_recurring is true and series.deleted_at is null
  union all
  select series.* from public.household_members member
  join public.households space on space.id = member.household_id
  join public.expenses series on series.household_id = member.household_id
    and series.is_recurring is true and series.deleted_at is null
  where member.user_id = p_user_id
    and (series.user_id = p_user_id
      or (space.is_portfolio is not true and series.privacy_scope = 'full'));
$$;

-- Whether the payment of a series on this day is neither confirmed nor skipped.
create function public.recurring_payment_is_open_v1(p_series public.expenses, p_day date)
returns boolean
language sql stable set search_path = ''
as $$
  select public.recurring_occurrence_is_scheduled_v1(p_series.recurrence_rule, p_day)
    and p_series.recurrence_rule ->> 'archived' is distinct from 'true'
    and p_series.recurrence_rule ->> 'disabled' is distinct from 'true'
    and not coalesce(p_series.recurrence_rule -> 'excluded_dates', '[]'::jsonb) ? p_day::text
    and not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_series.id and occurrence.scheduled_occurrence_date = p_day
        and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction'));
$$;

-- What a push about recurring payments still has to say: those of its payments
-- that are open, and what the apps call them. The senders ask right before they
-- write the text, so it names nothing that has been settled since or that its
-- recipient may no longer see, and the event need not keep any names.
create function public.recurring_reminder_payments_v1(p_event_id uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'expense_id', series.id,
      'occurrence_date', named.payment ->> 'occurrence_date',
      'name', coalesce(nullif(btrim(series.raw_text), ''), btrim(series.merchant)),
      'category', series.category) order by named.place), '[]')
  from public.notification_events event
  -- The reminder before the due date is about one payment, and names it itself.
  cross join lateral jsonb_array_elements(
    coalesce(event.payload -> 'payments', jsonb_build_array(event.payload))) with ordinality named(payment, place)
  join lateral public.recurring_series_for_v1(event.user_id) series
    on series.id::text = named.payment ->> 'expense_id'
    and series.household_id is not distinct from event.household_id
  where event.id = p_event_id and event.event_type = 'recurring_reminder'
    and public.recurring_payment_is_open_v1(series, (named.payment ->> 'occurrence_date')::date)
    -- Before the due date the series also has to still ask for a reminder.
    and (event.payload ->> 'phase' = 'overdue' or series.recurrence_rule -> 'reminder' ->> 'enabled' = 'true');
$$;

-- Closes a queued notification whose reason has gone and says so.
create function public.withdraw_unneeded_notification_v1(p_event public.notification_events)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_reason text;
begin
  v_reason := case
    when p_event.event_type = 'log_expense_reminder' then
      case
        -- It was meant for that hour. The next one is decided anew.
        when p_event.created_at <= now() - interval '1 hour' then 'too late'
        when (public.log_expense_reminder_need_v1(p_event.user_id, now())).kind is null then 'no longer needed'
      end
    when p_event.event_type = 'recurring_reminder' then
      case
        when (p_event.payload ->> 'expires_at')::timestamptz <= now() then 'too late'
        when public.recurring_reminder_payments_v1(p_event.id) = '[]' then 'no longer needed'
      end
    when p_event.event_type = 'bank_sign_in_required' then
      case when not public.bank_sign_in_needed_v1((p_event.payload ->> 'connection_id')::uuid)
        then 'no longer needed' end
    when p_event.event_type = 'email_import_review_expiring' then
      case when not exists (
        select 1 from public.email_import_reviews review
        where review.id = (p_event.payload ->> 'review_id')::uuid
          and review.status = 'pending' and review.expires_at > now()
      ) then 'no longer needed' end
    -- News from a Space is for its members. Not in this list: settlements, which
    -- also concern former members; invitations, which are for people outside; and
    -- being removed, which is told to the person who is no longer in it.
    when p_event.household_id is not null and p_event.user_id is not null
      and p_event.event_type in (
        'expense_added', 'expense_edited', 'expense_deleted', 'income_added', 'income_edited',
        'income_acknowledged', 'split_created', 'member_reminded', 'member_joined', 'invite_accepted') then
      case
        when not exists (
          select 1 from public.household_members member
          where member.household_id = p_event.household_id and member.user_id = p_event.user_id)
          then 'recipient left the Space'
        -- The switch is about transactions only.
        when p_event.event_type not in ('member_reminded', 'member_joined', 'invite_accepted')
          and exists (
            select 1 from public.sharing_prefs preference
            where preference.household_id = p_event.household_id and preference.user_id = p_event.user_id
              and not preference.notify_transactions)
          then 'switched off'
      end
  end;
  if v_reason is null then return false; end if;

  update public.notification_events
  set is_sent = true, went_out = false, sent_at = now(), processing_started_at = null,
    delivery_error = 'Withdrawn: ' || v_reason
  where id = p_event.id;
  return true;
end;
$$;

-- Both senders claim an event before they send it, so that only one of them does.
create or replace function public.claim_notification_event(p_event_id uuid)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_event public.notification_events%rowtype;
begin
  select * into v_event from public.notification_events where id = p_event_id for update;
  if not found or v_event.is_sent
    or v_event.processing_started_at >= now() - interval '15 minutes' then
    return false;
  end if;
  if public.withdraw_unneeded_notification_v1(v_event) then return false; end if;
  update public.notification_events set processing_started_at = now() where id = p_event_id;
  return true;
end;
$$;

-- 5. Who may call what -----------------------------------------------------------

revoke all on function public.set_logging_reminders_enabled_v1(boolean) from public, anon;
grant execute on function public.set_logging_reminders_enabled_v1(boolean) to authenticated, service_role;

revoke all on function
  public.recorded_entries_v1(uuid, timestamptz),
  public.log_expense_reminder_need_v1(uuid, timestamptz),
  public.enqueue_log_expense_reminders_v1(timestamptz),
  public.is_decent_hour_v1(uuid, timestamptz, timestamptz),
  public.bank_sign_in_needed_v1(uuid),
  public.enqueue_bank_sign_in_reminders_v1(timestamptz),
  public.enqueue_email_import_review_reminders_v1(timestamptz),
  public.recurring_series_for_v1(uuid),
  public.recurring_payment_is_open_v1(public.expenses, date),
  public.recurring_reminder_payments_v1(uuid),
  public.withdraw_unneeded_notification_v1(public.notification_events)
from public, anon, authenticated;
grant execute on function
  public.recurring_reminder_payments_v1(uuid),
  public.enqueue_log_expense_reminders_v1(timestamptz),
  public.enqueue_bank_sign_in_reminders_v1(timestamptz),
  public.enqueue_email_import_review_reminders_v1(timestamptz)
to service_role;

commit;
