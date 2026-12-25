-- The two jobs for recurring payments, every 10 minutes, look at the people who
-- are due instead of working everything out for everybody.
--
-- enqueue_recurring_overdue_confirmation_nudges_v1 (4.5 s on average, 40 s at
-- most) read all of public.expenses to find the open series, worked out a
-- person's local time again for each of their series and dates, and asked for
-- every series whether it was due on three days before it looked at the clock.
-- It now finds the series by index, works out the local time once per person,
-- and asks only where the local clock says that a nudge can be due: 0.2 s for
-- the same 4,400 series.
--
-- check_recurring_reminders worked out the local time once per series and
-- person; it now does so once per person.
--
-- The same people get the same notifications in the same run: every condition of
-- the definitions in 20261226070000 and 20261226073000 is still there, and
-- tests/recurring-reminders-same-people-postgres.test.mjs runs both versions on
-- the same data. CREATE OR REPLACE keeps owner and grants.
--
-- Rollback: re-create both functions from the two files named above.

create or replace function public.enqueue_recurring_overdue_confirmation_nudges_v1(p_now timestamp with time zone DEFAULT now()) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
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

  with open_series as materialized (
    select expense.id, expense.user_id, expense.household_id,
      expense.recurrence_rule,
      expense.household_id is null
        or coalesce(household.is_portfolio, false)
        or coalesce(expense.privacy_scope::text, 'full') <> 'full' as is_owner_only,
      coalesce(lower(expense.recurrence_rule ->> 'frequency') = 'daily', false)
        and public.recurring_nudges_same_day_v1(expense.recurrence_rule) as is_same_day
    from public.expenses expense
    left join public.households household on household.id = expense.household_id
    -- "= true", as in idx_expenses_recurring; "is true" does not use it.
    where expense.is_recurring = true
      and expense.deleted_at is null
      and expense.recurrence_rule is not null
      and coalesce(expense.recurrence_rule ->> 'archived', 'false') <> 'true'
      and coalesce(expense.recurrence_rule ->> 'disabled', 'false') <> 'true'
  ), recipient_series as materialized (
    select series.*, series.user_id as recipient_user_id
    from open_series series
    where series.is_owner_only
    union all
    select series.*, member.user_id
    from open_series series
    join public.household_members member on member.household_id = series.household_id
    where not series.is_owner_only
  ), people as materialized (
    select person.user_id,
      public.recurring_recipient_wall_now_v1(person.user_id, p_now) as local_now
    from (select distinct recipient_user_id as user_id from recipient_series) person
  ), due as materialized (
    select series.id, slot.occurrence_date, series.recipient_user_id, nudge.stage,
      public.recurring_wall_timestamp_to_utc_v1(
        target.wall_time, series.recipient_user_id
      ) as target_at,
      case when series.is_same_day then interval '12 hours'
        else interval '1 day' end as delivery_window
    from recipient_series series
    join people person on person.user_id = series.recipient_user_id
    -- One and three days after the date; one and three hours after it where the
    -- nudge comes the same day, which can be past midnight.
    cross join (values
      (0, 1::smallint), (1, 1::smallint),
      (0, 3::smallint), (1, 3::smallint), (3, 3::smallint)
    ) nudge(days_ago, stage)
    cross join lateral (
      select person.local_now::date - nudge.days_ago as occurrence_date
    ) slot
    cross join lateral (
      select case
        when series.is_same_day then
          slot.occurrence_date + case
              when coalesce(series.recurrence_rule ->> 'due_time', '') ~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
                then (series.recurrence_rule ->> 'due_time')::time
              else time '09:00:00'
            end
          + make_interval(hours => nudge.stage)
        else
          (slot.occurrence_date + nudge.stage) + time '09:00:00'
      end as wall_time
    ) target
    -- The cheap look at the clock comes first and leaves few rows for the exact
    -- conditions below. Where clocks change, the exact moment may be a few hours
    -- away from it.
    where target.wall_time between person.local_now - interval '4 hours'
        and person.local_now + interval '3 hours'
      and public.recurring_occurrence_is_scheduled_v1(
        series.recurrence_rule, slot.occurrence_date
      )
      and p_now >= public.recurring_wall_timestamp_to_utc_v1(
        target.wall_time, series.recipient_user_id)
      and p_now < public.recurring_wall_timestamp_to_utc_v1(
        target.wall_time, series.recipient_user_id) + interval '30 minutes'
      and not exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = series.id
          and occurrence.scheduled_occurrence_date = slot.occurrence_date
          and occurrence.status in ('confirmed', 'skipped')
      )
      and not (coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
        ? slot.occurrence_date::text)
  ), inserted_ledger as (
    insert into public.recurring_overdue_nudges_sent (
      expense_id, occurrence_date, recipient_user_id, stage
    )
    select due.id, due.occurrence_date, due.recipient_user_id, due.stage
    from due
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
        'expires_at', due.target_at + due.delivery_window
      ), false, p_now
    from inserted_ledger ledger
    join public.expenses expense on expense.id = ledger.expense_id
    join due on due.id = ledger.expense_id
      and due.occurrence_date = ledger.occurrence_date
      and due.recipient_user_id = ledger.recipient_user_id
      and due.stage = ledger.stage
    returning id
  )
  select count(*) into v_created from inserted_events;

  return v_created;
end;
$$;

create or replace function public.check_recurring_reminders(p_now timestamp with time zone) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  v_expense record;
  v_recipient_user_id uuid;
  v_anchor_date date;
  v_frequency text;
  v_interval integer;
  v_end_date date;
  v_due_time interval;
  v_reminder_value integer;
  v_reminder_unit text;
  v_offset interval;
  -- Whose local time was worked out in this run, and what it is.
  v_local_times jsonb := '{}';
  v_local_now timestamp;
  v_occurrence date;
  v_target timestamp;
  v_claim_id uuid;
  v_reminders_created integer := 0;
begin
  for v_expense in
    select
      expense.id,
      expense.user_id,
      expense.household_id,
      expense.category,
      expense.amount_cents,
      expense.currency,
      expense.type,
      expense.recurrence_rule,
      expense.household_id is null
        or coalesce(household.is_portfolio, false)
        or coalesce(expense.privacy_scope::text, 'full') <> 'full' as is_owner_only
    from public.expenses expense
    left join public.households household on household.id = expense.household_id
    where expense.is_recurring = true
      and expense.recurrence_rule is not null
      and expense.recurrence_rule->'reminder'->>'enabled' = 'true'
  loop
    begin
      v_anchor_date := (v_expense.recurrence_rule->>'anchor_date')::date;
      v_frequency := v_expense.recurrence_rule->>'frequency';
      v_interval := coalesce(
        (v_expense.recurrence_rule->>'interval')::integer,
        1
      );
      v_end_date := (v_expense.recurrence_rule->>'end_date')::date;
      v_due_time := case
        when v_expense.recurrence_rule->>'due_time' ~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
          then (v_expense.recurrence_rule->>'due_time')::interval
      end;
      v_reminder_value := (
        v_expense.recurrence_rule->'reminder'->>'value'
      )::integer;
      v_reminder_unit := lower(coalesce(
        v_expense.recurrence_rule->'reminder'->>'unit',
        ''
      ));

      -- No lead, no reminder.
      continue when v_reminder_value is null or v_reminder_value < 0;

      -- When the reminder is sent, counted from 00:00 of the due date.
      v_offset := case
        when v_reminder_unit = 'days' then
          coalesce(v_due_time, interval '9 hours') - make_interval(days => v_reminder_value)
        when v_reminder_unit = 'hours' and v_due_time is not null then
          v_due_time - make_interval(hours => v_reminder_value)
        when v_reminder_unit = 'hours' then
          interval '9 hours' - make_interval(days => ceil(v_reminder_value / 24.0)::integer)
      end;
      continue when v_offset is null;

      for v_recipient_user_id in
        select v_expense.user_id where v_expense.is_owner_only
        union
        select member.user_id
        from public.household_members member
        where member.household_id = v_expense.household_id
          and not v_expense.is_owner_only
      loop
        v_local_now := (v_local_times ->> v_recipient_user_id::text)::timestamp;
        if v_local_now is null then
          v_local_now := public.recurring_recipient_wall_now_v1(v_recipient_user_id, p_now);
          -- A series saved through a contact without an account names nobody.
          if v_recipient_user_id is not null then
            v_local_times := v_local_times
              || jsonb_build_object(v_recipient_user_id, v_local_now);
          end if;
        end if;
        -- The latest date whose reminder time has come.
        v_occurrence := (v_local_now - v_offset)::date;
        v_target := v_occurrence + v_offset;
        continue when v_local_now >= greatest(
          (v_target::date + 1)::timestamp,
          v_target + interval '1 hour'
        );
        continue when v_occurrence is distinct from public.calculate_next_occurrence_on_or_after(
          v_anchor_date,
          v_frequency,
          v_interval,
          v_end_date,
          v_occurrence
        );
        continue when exists (
          select 1 from public.recurring_occurrences occurrence
          where occurrence.recurring_id = v_expense.id
            and occurrence.scheduled_occurrence_date = v_occurrence
            and occurrence.status in ('confirmed', 'skipped')
        );

        v_claim_id := null;
        insert into public.recurring_transaction_reminders_sent (
          expense_id,
          occurrence_date,
          recipient_user_id,
          reminded_at
        )
        select v_expense.id, v_occurrence, v_recipient_user_id, p_now
        where not exists (
          select 1 from public.recurring_transaction_reminders_sent earlier
          where earlier.expense_id = v_expense.id
            and earlier.occurrence_date = v_occurrence
            and earlier.recipient_user_id is null
        )
        on conflict (expense_id, occurrence_date, recipient_user_id) do nothing
        returning id into v_claim_id;

        continue when v_claim_id is null;

        insert into public.notification_events (
          household_id,
          user_id,
          event_type,
          payload,
          is_sent,
          created_at
        ) values (
          v_expense.household_id,
          v_recipient_user_id,
          'recurring_reminder',
          jsonb_build_object(
            'expense_id', v_expense.id,
            'category', v_expense.category,
            'amount_cents', v_expense.amount_cents,
            'currency', v_expense.currency,
            'type', v_expense.type,
            'occurrence_date', v_occurrence,
            'reminder_value', v_reminder_value,
            'reminder_unit', v_reminder_unit,
            'frequency', v_frequency
          ),
          false,
          p_now
        );

        v_reminders_created := v_reminders_created + 1;
      end loop;
    exception when others then
      raise warning 'Error processing reminder for expense %: %', v_expense.id, sqlerrm;
    end;
  end loop;

  insert into public.cron_job_logs (job_name, executed_at, rows_affected)
  values ('check-recurring-reminders', p_now, v_reminders_created);

  return v_reminders_created;
end;
$$;
