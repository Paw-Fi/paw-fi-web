-- "Every 15 days" is daily with an interval of 15 (owner decision 10, B-19).
--
-- The frequency semi_monthly was written by Desktop and by bank detection, but
-- only the apps' forecast and bank matching stepped it by 15 days. Every other
-- schedule function (recurring_occurrence_is_scheduled_v1,
-- project_recurring_occurrence_dates_v1, calculate_next_occurrence_on_or_after)
-- knew one date, the anchor: later dates never became due and could not be
-- confirmed. Daily with an interval of 15 times the stored one has the same
-- dates (anchor + n * 15 * interval, as bank_recurring_cycle_date_v1 stepped
-- both), and every function supports it.
--
-- 1. recurring_rule_without_semi_monthly_v1 rewrites one rule: frequency and
--    interval only.
-- 2. A trigger applies it to every write of a series, before
--    guard_recurring_series_v1 compares the schedule (triggers run in name
--    order). A create, edit or import that a device queued with semi_monthly is
--    saved in the normal format, and an edit is not judged a schedule change.
-- 3. Overdue nudges: a daily series is nudged 1 and 3 hours after its time. A
--    series of 15 days or more without its own time is nudged like the other
--    long schedules, 1 and 3 days later at 09:00.
--    enqueue_recurring_overdue_confirmation_nudges_v1 and
--    claim_notification_event are the baseline definitions
--    (20261205000000_production_schema_baseline.sql) with that one test
--    replaced. CREATE OR REPLACE keeps owner and grants.
-- 4. One-time conversion of the stored series (deleted ones too: a bank series
--    can return) and of the terms recorded for their earlier dates.
--
-- Anchor, end date, paid, skipped and excluded dates, payments, splits, amounts,
-- reminders and bank keys are not touched. updated_at is left as is;
-- mobile_sync_stamp_revision makes devices pull the converted series. Past
-- 15-day dates that nobody recorded become open, as for any other series.
--
-- Creating the trigger locks expenses against writes, so it is a short
-- transaction of its own: the conversion waits for rows that live requests hold,
-- and they would wait for the table. Any step can be run again after a failure.
--
-- Rollback: drop trigger convert_semi_monthly_recurring_rule and re-run the two
-- baseline definitions. Converted series stay valid.

begin;

-- 1. One rule. -----------------------------------------------------------------

create or replace function public.recurring_rule_without_semi_monthly_v1(p_rule jsonb)
returns jsonb
language sql immutable set search_path = ''
as $$
  select case when lower(btrim(p_rule ->> 'frequency')) = 'semi_monthly' then
    p_rule || jsonb_build_object('frequency', 'daily', 'interval',
      15 * case when p_rule ->> 'interval' ~ '^[0-9]{1,6}$'
        then greatest((p_rule ->> 'interval')::integer, 1) else 1 end)
  else p_rule end;
$$;

revoke all on function public.recurring_rule_without_semi_monthly_v1(jsonb) from public, anon;
grant execute on function public.recurring_rule_without_semi_monthly_v1(jsonb) to authenticated, service_role;

-- 2. Every writer. The bank sync compares a stored series with the copy of its
-- rule in provider_fields to see whether the user edited it, so both change.

create or replace function public.convert_semi_monthly_recurring_rule_v1()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.recurrence_rule := public.recurring_rule_without_semi_monthly_v1(new.recurrence_rule);
  if new.provider_fields #>> '{template_fields,recurrence_rule,frequency}' is not null then
    new.provider_fields := jsonb_set(new.provider_fields, '{template_fields,recurrence_rule}',
      public.recurring_rule_without_semi_monthly_v1(
        new.provider_fields #> '{template_fields,recurrence_rule}'));
  end if;
  return new;
end;
$$;

revoke all on function public.convert_semi_monthly_recurring_rule_v1() from public, anon, authenticated;

commit;

begin;
set local lock_timeout = '5s';
create or replace trigger convert_semi_monthly_recurring_rule
before insert or update on public.expenses
for each row when (
  lower(btrim(new.recurrence_rule ->> 'frequency')) = 'semi_monthly'
  or lower(btrim(new.provider_fields #>> '{template_fields,recurrence_rule,frequency}')) = 'semi_monthly'
)
execute function public.convert_semi_monthly_recurring_rule_v1();
commit;

begin;

-- 3. Overdue nudges. -----------------------------------------------------------

create or replace function public.recurring_nudges_same_day_v1(p_rule jsonb)
returns boolean
language sql immutable set search_path = ''
as $$
  select coalesce(lower(p_rule ->> 'frequency') = 'daily', false)
    and (coalesce(p_rule ->> 'due_time', '') <> ''
      or case when p_rule ->> 'interval' ~ '^[0-9]{1,9}$'
        then (p_rule ->> 'interval')::integer else 1 end < 15);
$$;

revoke all on function public.recurring_nudges_same_day_v1(jsonb) from public, anon, authenticated;
grant execute on function public.recurring_nudges_same_day_v1(jsonb) to service_role;

CREATE OR REPLACE FUNCTION public.enqueue_recurring_overdue_confirmation_nudges_v1(p_now timestamp with time zone DEFAULT now()) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  v_created integer := 0;
begin
  -- Expiry is a delivery boundary, not a replay request. Old unsent rows are
  -- settled without generating a historical backlog.
  update public.notification_events event
  set is_sent = true,
      sent_at = p_now,
      processing_started_at = null,
      delivery_error = 'Recurring confirmation nudge expired before delivery'
  where event.event_type = 'recurring_reminder'
    and event.is_sent = false
    and event.payload ->> 'phase' = 'overdue'
    and coalesce(event.payload ->> 'expires_at', '') ~ '^\d{4}-\d{2}-\d{2}T'
    and (event.payload ->> 'expires_at')::timestamptz <= p_now;

  with recipient_series as (
    select expense.*, recipient.user_id as recipient_user_id,
      public.recurring_recipient_wall_now_v1(recipient.user_id, p_now) as local_now
    from public.expenses expense
    left join public.households household on household.id = expense.household_id
    cross join lateral (
      select expense.user_id as user_id
      where expense.household_id is null
        or coalesce(household.is_portfolio, false)
        or coalesce(expense.privacy_scope::text, 'full') <> 'full'
      union all
      select member.user_id
      from public.household_members member
      where member.household_id = expense.household_id
        and not coalesce(household.is_portfolio, false)
        and coalesce(expense.privacy_scope::text, 'full') = 'full'
    ) recipient
    where expense.is_recurring is true
      and expense.deleted_at is null
      and expense.recurrence_rule is not null
      and coalesce(expense.recurrence_rule ->> 'archived', 'false') <> 'true'
      and coalesce(expense.recurrence_rule ->> 'disabled', 'false') <> 'true'
  ), candidates as (
    select series.*, scheduled.occurrence_date, stage.stage,
      case
        when public.recurring_nudges_same_day_v1(series.recurrence_rule) then
          scheduled.occurrence_date + case
              when coalesce(series.recurrence_rule ->> 'due_time', '') ~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
                then (series.recurrence_rule ->> 'due_time')::time
              else time '09:00:00'
            end
          + make_interval(hours => stage.stage_hour_offset)
        else
          (scheduled.occurrence_date + stage.stage_day_offset) + time '09:00:00'
      end as target_wall_time,
      case
        when public.recurring_nudges_same_day_v1(series.recurrence_rule) then interval '12 hours'
        else interval '1 day'
      end as delivery_window
    from recipient_series series
    cross join lateral (
      select candidate_date as occurrence_date
      from (values (series.local_now::date), (series.local_now::date - 1),
                   (series.local_now::date - 3)) days(candidate_date)
      where public.recurring_occurrence_is_scheduled_v1(
        series.recurrence_rule, candidate_date
      )
    ) scheduled
    cross join (values
      (1::smallint, 1, 1),
      (3::smallint, 3, 3)
    ) stage(stage, stage_day_offset, stage_hour_offset)
  ), inserted_ledger as (
    insert into public.recurring_overdue_nudges_sent (
      expense_id, occurrence_date, recipient_user_id, stage
    )
    select candidate.id, candidate.occurrence_date, candidate.recipient_user_id, candidate.stage
    from candidates candidate
    where p_now >= public.recurring_wall_timestamp_to_utc_v1(
        candidate.target_wall_time, candidate.recipient_user_id)
      and p_now < public.recurring_wall_timestamp_to_utc_v1(
        candidate.target_wall_time, candidate.recipient_user_id) + interval '30 minutes'
      and not exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = candidate.id
          and occurrence.scheduled_occurrence_date = candidate.occurrence_date
          and occurrence.status in ('confirmed', 'skipped')
      )
      and not (coalesce(candidate.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
        ? candidate.occurrence_date::text)
    on conflict do nothing
    returning expense_id, occurrence_date, recipient_user_id, stage
  ), inserted_events as (
    insert into public.notification_events (
      household_id, user_id, event_type, payload, is_sent, created_at
    )
    select expense.household_id, ledger.recipient_user_id, 'recurring_reminder',
      jsonb_build_object(
        'expense_id', expense.id,
        'household_id', expense.household_id,
        'category', expense.category,
        'amount_cents', expense.amount_cents,
        'currency', expense.currency,
        'type', expense.type,
        'occurrence_date', ledger.occurrence_date,
        'frequency', expense.recurrence_rule ->> 'frequency',
        'phase', 'overdue',
        'stage', ledger.stage,
        'deep_link', 'moneko://recurring/' || expense.id::text
          || '?occurrence_date=' || ledger.occurrence_date::text,
        'expires_at', public.recurring_wall_timestamp_to_utc_v1(
          candidate.target_wall_time,
          ledger.recipient_user_id
        ) + candidate.delivery_window
      ), false, p_now
    from inserted_ledger ledger
    join public.expenses expense on expense.id = ledger.expense_id
    join candidates candidate on candidate.id = ledger.expense_id
      and candidate.occurrence_date = ledger.occurrence_date
      and candidate.recipient_user_id = ledger.recipient_user_id
      and candidate.stage = ledger.stage
    returning id
  )
  select count(*) into v_created from inserted_events;

  return v_created;
end;
$_$;

CREATE OR REPLACE FUNCTION public.claim_notification_event(p_event_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
declare
  v_event public.notification_events%rowtype;
  v_expense public.expenses%rowtype;
  v_occurrence_date date;
  v_stage smallint;
  v_due_time time;
  v_target_wall_time timestamp;
  v_stage_three_target timestamp;
  v_delivery_window interval;
begin
  select * into v_event from public.notification_events where id = p_event_id;
  if not found or v_event.is_sent then return false; end if;
  -- Acquire the shared occurrence lock before any event row lock. Otherwise
  -- stage 3 suppressing stage 1 can deadlock with a concurrent stage 1 claim.
  if v_event.event_type = 'recurring_reminder'
    and v_event.payload ->> 'phase' = 'overdue' then
    perform pg_advisory_xact_lock(hashtextextended(
      coalesce(v_event.payload ->> 'expense_id', '') || ':'
        || coalesce(v_event.payload ->> 'occurrence_date', '') || ':'
        || v_event.user_id::text,
      0
    ));
  end if;
  select * into v_event from public.notification_events where id = p_event_id for update;
  if not found or v_event.is_sent then return false; end if;
  if v_event.processing_started_at >= now() - interval '15 minutes' then
    return false;
  end if;

  if v_event.event_type = 'recurring_reminder' then
    if coalesce(v_event.payload ->> 'expires_at', '') ~ '^\d{4}-\d{2}-\d{2}T'
      and (v_event.payload ->> 'expires_at')::timestamptz <= now() then
      update public.notification_events set is_sent = true, sent_at = now(),
        processing_started_at = null,
        delivery_error = 'Recurring confirmation nudge expired before delivery'
      where id = p_event_id;
      return false;
    end if;

    if coalesce(v_event.payload ->> 'expense_id', '') !~
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      or coalesce(v_event.payload ->> 'occurrence_date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
      return false;
    end if;
    v_occurrence_date := (v_event.payload ->> 'occurrence_date')::date;
    select * into v_expense from public.expenses
    where id = (v_event.payload ->> 'expense_id')::uuid
      and is_recurring is true and deleted_at is null;

    if not found
      or v_event.household_id is distinct from v_expense.household_id
      or coalesce(v_expense.recurrence_rule ->> 'archived', 'false') = 'true'
      or coalesce(v_expense.recurrence_rule ->> 'disabled', 'false') = 'true'
      or (v_event.payload ->> 'phase' is distinct from 'overdue'
        and coalesce(v_expense.recurrence_rule -> 'reminder' ->> 'enabled', 'false') <> 'true')
      or not public.recurring_occurrence_is_scheduled_v1(v_expense.recurrence_rule, v_occurrence_date)
      or (coalesce(v_expense.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
        ? v_occurrence_date::text)
      or exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = v_expense.id
          and occurrence.scheduled_occurrence_date = v_occurrence_date
          and occurrence.status in ('confirmed', 'skipped')
      )
      or ((v_expense.household_id is null
           or coalesce(v_expense.privacy_scope::text, 'full') <> 'full'
           or exists (
             select 1 from public.households household
             where household.id = v_expense.household_id and household.is_portfolio
           ))
        and v_event.user_id is distinct from v_expense.user_id)
      or (v_expense.household_id is not null
        and not exists (
          select 1 from public.households household
          where household.id = v_expense.household_id and household.is_portfolio
        )
        and not exists (
        select 1 from public.household_members member
        where member.household_id = v_expense.household_id and member.user_id = v_event.user_id
      )) then
      update public.notification_events set is_sent = true, sent_at = now(),
        processing_started_at = null,
        delivery_error = 'Recurring occurrence is no longer eligible for delivery'
      where id = p_event_id;
      return false;
    end if;

    if v_event.payload ->> 'phase' = 'overdue' then
      v_stage := case when v_event.payload ->> 'stage' in ('1', '3')
        then (v_event.payload ->> 'stage')::smallint else null end;
      if v_stage is null then
        update public.notification_events set is_sent = true, sent_at = now(),
          processing_started_at = null,
          delivery_error = 'Recurring confirmation nudge has an invalid stage'
        where id = p_event_id;
        return false;
      end if;

      v_due_time := case
        when coalesce(v_expense.recurrence_rule ->> 'due_time', '') ~
          '^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
          then (v_expense.recurrence_rule ->> 'due_time')::time
        else time '09:00:00'
      end;
      v_delivery_window := case
        when public.recurring_nudges_same_day_v1(v_expense.recurrence_rule)
          then interval '12 hours' else interval '1 day'
      end;
      v_target_wall_time := case
        when public.recurring_nudges_same_day_v1(v_expense.recurrence_rule)
          then v_occurrence_date + v_due_time + make_interval(hours => v_stage)
        else (v_occurrence_date + v_stage) + time '09:00:00'
      end;
      v_stage_three_target := case
        when public.recurring_nudges_same_day_v1(v_expense.recurrence_rule)
          then v_occurrence_date + v_due_time + interval '3 hours'
        else (v_occurrence_date + 3) + time '09:00:00'
      end;

      if now() < public.recurring_wall_timestamp_to_utc_v1(
        v_target_wall_time, v_event.user_id) then
        update public.notification_events set processing_started_at = null
        where id = p_event_id;
        return false;
      end if;
      if now() >= public.recurring_wall_timestamp_to_utc_v1(
        v_target_wall_time, v_event.user_id) + v_delivery_window then
        update public.notification_events set is_sent = true, sent_at = now(),
          processing_started_at = null,
          delivery_error = 'Recurring confirmation nudge expired after its due clock changed'
        where id = p_event_id;
        return false;
      end if;

      if v_stage = 1 and now() >= public.recurring_wall_timestamp_to_utc_v1(
        v_stage_three_target, v_event.user_id) then
        update public.notification_events set is_sent = true, sent_at = now(),
          processing_started_at = null,
          delivery_error = 'Recurring confirmation nudge stage 1 is obsolete because stage 3 is eligible'
        where id = p_event_id;
        return false;
      end if;

      if v_stage = 3 then
        if exists (
          select 1 from public.notification_events stage_one
          where stage_one.event_type = 'recurring_reminder'
            and stage_one.user_id = v_event.user_id
            and stage_one.payload ->> 'phase' = 'overdue'
            and stage_one.payload ->> 'expense_id' = v_expense.id::text
            and stage_one.payload ->> 'occurrence_date' = v_occurrence_date::text
            and stage_one.payload ->> 'stage' = '1'
            and stage_one.is_sent is false
            and stage_one.processing_started_at >= now() - interval '15 minutes'
        ) then
          return false;
        end if;
        update public.notification_events stage_one
        set is_sent = true, sent_at = now(), processing_started_at = null,
          delivery_error = 'Recurring confirmation nudge stage 1 is obsolete because stage 3 is eligible'
        where stage_one.id <> p_event_id
          and stage_one.event_type = 'recurring_reminder'
          and stage_one.is_sent is false
          and stage_one.user_id = v_event.user_id
          and stage_one.payload ->> 'phase' = 'overdue'
          and stage_one.payload ->> 'expense_id' = v_expense.id::text
          and stage_one.payload ->> 'occurrence_date' = v_occurrence_date::text
          and stage_one.payload ->> 'stage' = '1';
      end if;
    end if;

    if v_event.payload ->> 'phase' = 'overdue' and exists (
      select 1 from public.notification_events prior
      where prior.id <> p_event_id and prior.is_sent is true
        and prior.event_type = 'recurring_reminder' and prior.user_id = v_event.user_id
        and prior.payload ->> 'phase' = 'overdue'
        and prior.payload ->> 'expense_id' = v_expense.id::text
        and prior.payload ->> 'occurrence_date' = v_occurrence_date::text
        and prior.sent_at > now() - interval '15 minutes'
        and prior.delivery_error is null
    ) then
      update public.notification_events set processing_started_at = null
      where id = p_event_id;
      return false;
    end if;
  end if;

  update public.notification_events set processing_started_at = now()
  where id = p_event_id
    and (processing_started_at is null or processing_started_at < now() - interval '15 minutes');
  return found;
end;
$_$;

commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';

-- 4. Stored series. The guard locks the schedule of a series with history, so
-- each row is written as a lifecycle writer: the dates are the same.

do $$
declare
  v_series_id uuid;
  v_converted integer := 0;
  v_skipped integer := 0;
begin
  for v_series_id in
    select series.id from public.expenses series
    where lower(btrim(series.recurrence_rule ->> 'frequency')) = 'semi_monthly'
      or lower(btrim(series.provider_fields
        #>> '{template_fields,recurrence_rule,frequency}')) = 'semi_monthly'
    order by series.id
  loop
    begin
      perform set_config('moneko.recurring_series_writer', v_series_id::text, true);
      update public.expenses series
      set recurrence_rule = public.recurring_rule_without_semi_monthly_v1(series.recurrence_rule)
      where series.id = v_series_id;
      v_converted := v_converted + 1;
    exception when others then
      v_skipped := v_skipped + 1;
      raise warning 'every 15 days conversion left series % unchanged: % (%)', v_series_id, sqlerrm, sqlstate;
    end;
  end loop;
  perform set_config('moneko.recurring_series_writer', '', true);

  update public.recurring_series_terms recorded
  set terms = jsonb_set(recorded.terms, '{recurrence_rule}',
    public.recurring_rule_without_semi_monthly_v1(recorded.terms -> 'recurrence_rule'))
  where lower(btrim(recorded.terms #>> '{recurrence_rule,frequency}')) = 'semi_monthly';

  raise notice 'every 15 days conversion: % series converted, % left unchanged', v_converted, v_skipped;
end;
$$;

commit;
