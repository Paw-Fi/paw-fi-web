-- Recurring reminders (check_recurring_reminders, pg_cron job
-- check-recurring-reminders, every 10 minutes) read "today" with p_now::date and
-- compared p_now with <occurrence date>::timestamptz minus the lead. Both are
-- UTC midnights on a UTC database session, so the lead was counted from UTC
-- midnight instead of the series owner's: a user west of UTC (for example
-- America/Los_Angeles, "1 day before") was reminded on the local day before
-- the intended one, an eastern user hours late. The owner's wall clock
-- (recurring_recipient_wall_now_v1, 20261217140000) now decides the day, the
-- lead trigger and the "hours" cutoff. Selection, the one-claim-per-occurrence
-- ledger, recipients and payload are unchanged; a Space series uses its
-- owner's clock for every member (one claim per occurrence).
--
-- Definition: 20261205000000_production_schema_baseline.sql with those three
-- readings replaced. CREATE OR REPLACE keeps owner and grants (service_role).
-- No stored data changes. Rollback: re-run the baseline definition.

create or replace function public.check_recurring_reminders(p_now timestamp with time zone) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  v_expense record;
  v_anchor_date date;
  v_frequency text;
  v_interval integer;
  v_end_date date;
  v_next_occurrence date;
  v_reminder_value integer;
  v_reminder_unit text;
  v_lead_interval interval;
  v_claim_id uuid;
  v_owner_now timestamp;
  v_reminders_created integer := 0;
begin
  for v_expense in
    select
      id,
      user_id,
      household_id,
      category,
      amount_cents,
      currency,
      type,
      recurrence_rule
    from public.expenses
    where is_recurring = true
      and recurrence_rule is not null
      and recurrence_rule->'reminder'->>'enabled' = 'true'
  loop
    begin
      v_anchor_date := (v_expense.recurrence_rule->>'anchor_date')::date;
      v_frequency := v_expense.recurrence_rule->>'frequency';
      v_interval := coalesce(
        (v_expense.recurrence_rule->>'interval')::integer,
        1
      );
      v_end_date := (v_expense.recurrence_rule->>'end_date')::date;
      v_reminder_value := (
        v_expense.recurrence_rule->'reminder'->>'value'
      )::integer;
      v_reminder_unit := lower(coalesce(
        v_expense.recurrence_rule->'reminder'->>'unit',
        ''
      ));

      -- The series owner's own clock decides the day, as for confirmation and
      -- the overdue nudges (recurring_recipient_wall_now_v1).
      v_owner_now := public.recurring_recipient_wall_now_v1(v_expense.user_id, p_now);

      continue when v_end_date is not null and v_end_date < v_owner_now::date;

      -- As calculate_recurring_reminder_occurrence did: no lead, no reminder.
      continue when v_reminder_value is null or v_reminder_value < 0;

      case v_reminder_unit
        when 'days' then
          v_lead_interval := make_interval(days => v_reminder_value);
        when 'hours' then
          v_lead_interval := make_interval(hours => v_reminder_value);
        else
          continue;
      end case;

      v_next_occurrence := public.calculate_next_occurrence_on_or_after(
        v_anchor_date,
        v_frequency,
        v_interval,
        v_end_date,
        (v_owner_now + v_lead_interval)::date
      );
      continue when v_next_occurrence is null;
      continue when exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = v_expense.id
          and occurrence.scheduled_occurrence_date = v_next_occurrence
          and occurrence.status in ('confirmed', 'skipped')
      );

      continue when v_owner_now < v_next_occurrence::timestamp - v_lead_interval;
      continue when v_reminder_unit = 'hours'
        and v_owner_now >= v_next_occurrence::timestamp;

      v_claim_id := null;
      insert into public.recurring_transaction_reminders_sent (
        expense_id,
        occurrence_date,
        reminded_at
      ) values (
        v_expense.id,
        v_next_occurrence,
        p_now
      )
      on conflict (expense_id, occurrence_date) do nothing
      returning id into v_claim_id;

      continue when v_claim_id is null;

      if v_expense.household_id is null then
        insert into public.notification_events (
          household_id,
          user_id,
          event_type,
          payload,
          is_sent,
          created_at
        ) values (
          null,
          v_expense.user_id,
          'recurring_reminder',
          jsonb_build_object(
            'expense_id', v_expense.id,
            'category', v_expense.category,
            'amount_cents', v_expense.amount_cents,
            'currency', v_expense.currency,
            'type', v_expense.type,
            'occurrence_date', v_next_occurrence,
            'reminder_value', v_reminder_value,
            'reminder_unit', v_reminder_unit,
            'frequency', v_frequency
          ),
          false,
          p_now
        );
      else
        insert into public.notification_events (
          household_id,
          user_id,
          event_type,
          payload,
          is_sent,
          created_at
        )
        select
          v_expense.household_id,
          hm.user_id,
          'recurring_reminder',
          jsonb_build_object(
            'expense_id', v_expense.id,
            'category', v_expense.category,
            'amount_cents', v_expense.amount_cents,
            'currency', v_expense.currency,
            'type', v_expense.type,
            'occurrence_date', v_next_occurrence,
            'reminder_value', v_reminder_value,
            'reminder_unit', v_reminder_unit,
            'frequency', v_frequency
          ),
          false,
          p_now
        from public.household_members hm
        where hm.household_id = v_expense.household_id;
      end if;

      v_reminders_created := v_reminders_created + 1;
    exception when others then
      raise warning 'Error processing reminder for expense %: %', v_expense.id, sqlerrm;
    end;
  end loop;

  insert into public.cron_job_logs (job_name, executed_at, rows_affected)
  values ('check-recurring-reminders', p_now, v_reminders_created);

  return v_reminders_created;
end;
$$;
