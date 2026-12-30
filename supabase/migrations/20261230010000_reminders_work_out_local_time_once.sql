-- The reminder for recurring payments, every 10 minutes, works out a person's
-- local time once per run, not once for each of their series.
--
-- The same people get the same notifications in the same run: every condition of
-- the definition in 20261226073000 is still there, and
-- tests/recurring-reminders-same-people-postgres.test.mjs runs both versions on
-- the same data. CREATE OR REPLACE keeps owner and grants.
--
-- The other job of this kind, the question about late payments, is the one of
-- 20261229080200.
--
-- Rollback: re-create the function from the file named above.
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
