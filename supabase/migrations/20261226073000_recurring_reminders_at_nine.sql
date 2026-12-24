-- Recurring reminders are sent at 09:00 in the recipient's time zone; a series
-- with its own time (due_time) keeps that time (owner decision, B-24).
--
-- Before: check_recurring_reminders (20261219105000, pg_cron every 10 minutes)
-- sent at 00:00 of the series owner's zone, to every member of a Space at the
-- same moment, and ignored due_time.
--
-- Now, for each recipient on their own clock (missing or unknown zone: UTC):
--   * N days before      -> N days before the due date, at 09:00 or due_time.
--   * N hours before     -> due_time minus N hours. Without a due_time the due
--                           date has no hour to count from, so the day stays
--                           what it was (hours rounded up to days), at 09:00.
--     The apps offer only days; stored series and the bots may still have hours.
-- The reminder is due from that moment to the end of that local day, and for at
-- least an hour, so a run that is late or a time just before midnight is not
-- missed. A clock that jumps (daylight saving) passes the moment once: the
-- local time is compared, and the ledger allows one reminder per recipient.
--
-- recurring_transaction_reminders_sent becomes one row per recipient. A row
-- without a recipient is from before this migration and means everyone was
-- reminded, so nothing sent at midnight on the release day is repeated at 09:00.
-- Every function that clears the ledger does so by series and date and needs no
-- change. Recipients are those claim_notification_event delivers to, as for the
-- overdue nudges: the owner of a personal, portfolio or private series,
-- otherwise every member. Confirmed and skipped slots and the event payload are
-- as before.
--
-- Rollback: re-run check_recurring_reminders from 20261219105000 after
--   delete from public.recurring_transaction_reminders_sent a using
--     public.recurring_transaction_reminders_sent b where a.expense_id = b.expense_id
--     and a.occurrence_date = b.occurrence_date and a.id > b.id;
-- and adding back unique (expense_id, occurrence_date).

-- One transaction: the function needs the new unique key and the old one needs
-- the old key.
begin;
set local lock_timeout = '5s';

alter table public.recurring_transaction_reminders_sent
  add column recipient_user_id uuid references auth.users(id) on delete cascade,
  drop constraint recurring_transaction_reminders__expense_id_occurrence_date_key,
  add constraint recurring_transaction_reminders_sent_recipient_key
    unique (expense_id, occurrence_date, recipient_user_id);

comment on column public.recurring_transaction_reminders_sent.recipient_user_id is
  'Who was reminded. Null: every recipient (sent before 20261226073000).';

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
        v_local_now := public.recurring_recipient_wall_now_v1(v_recipient_user_id, p_now);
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

commit;
