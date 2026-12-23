-- One-time repair for owner decision OD14: recurring slots whose payment was
-- deleted before 20261222165000 are still recorded as paid by the deleted row.
-- They count nowhere, are never due again, and neither Undo nor a new
-- confirmation can repair them. Each becomes unpaid through the function every
-- later deletion uses (reset_deleted_recurring_payment_v1), or skipped again
-- when the user had skipped it before paying.
--
-- A slot is repaired when all of this holds:
--   * it was due on or after 2026-09-23 (owner decision 2026-12-23: only the
--     recent ones; there is no upper limit, older slots stay as they are);
--   * it is confirmed and the transaction it names is deleted;
--   * that transaction was really deleted: a row hidden with its disabled bank
--     account ('bank_account_inactive') comes back, and a reconciled import or
--     an associated series ('recurring_reconciled', 'recurring_series_associated')
--     lives on under another row;
--   * the series is not deleted, so somebody can still see the slot;
--   * no other live transaction is linked to the slot: whether that one pays it
--     needs a person.
--
-- Visible effect: such a slot is shown as due (overdue when its date has
-- passed) and can be recorded, or skipped, again. No transaction is written, so
-- totals, Pocket spending and wallet balances do not change: neither a deleted
-- payment nor an unpaid slot counts.
--
-- Notifications: the reminder job only looks at the next due date and the
-- overdue job only at slots due up to three days ago, so an old slot starts
-- none. Two leftovers are handled here: a reminder still waiting to be sent for
-- a repaired slot is removed (as recording a payment does), and the record that
-- a reminder was sent is kept, so nobody is reminded of the same date twice.
--
-- The number of changed slots is written as a notice. Running it again changes
-- nothing.
--
-- Requires 20261222165000.
--
-- Rollback: the reset clears the slot's payment details, so save the affected
-- slots before the push (read-only: <the select of the loop below, with
-- to_jsonb(occurrence)>). A slot that is still unpaid can then be restored from
-- that copy, and its date added to the series' excluded_dates again. The
-- deleted transactions are not touched. Reverting code needs nothing here.

set lock_timeout = '10s';

do $$
declare
  v_slot record;
  v_result public.recurring_occurrences%rowtype;
  v_sent public.recurring_transaction_reminders_sent%rowtype;
  v_was_sent boolean;
  v_unpaid integer := 0;
  v_skipped integer := 0;
begin
  for v_slot in
    select payment.id as transaction_id, occurrence.recurring_id, occurrence.scheduled_occurrence_date as due_date
    from public.recurring_occurrences occurrence
    join public.expenses payment on payment.id = occurrence.actual_transaction_id
    join public.expenses series on series.id = occurrence.recurring_id
    where occurrence.status = 'confirmed'
      and occurrence.scheduled_occurrence_date >= date '2026-09-23'
      and payment.deleted_at is not null
      and coalesce(payment.deleted_reason, '') not in (
        'bank_account_inactive', 'recurring_reconciled', 'recurring_series_associated')
      and series.deleted_at is null
      and not exists (
        select 1 from public.expenses other
        where other.parent_recurring_id = occurrence.recurring_id
          and other.scheduled_occurrence_date = occurrence.scheduled_occurrence_date
          and other.is_recurring is false and other.deleted_at is null)
    order by occurrence.recurring_id, occurrence.scheduled_occurrence_date
  loop
    delete from public.notification_events
    where event_type = 'recurring_reminder' and is_sent is false
      and payload ->> 'expense_id' = v_slot.recurring_id::text
      and payload ->> 'occurrence_date' = v_slot.due_date::text;
    select * into v_sent from public.recurring_transaction_reminders_sent
    where expense_id = v_slot.recurring_id and occurrence_date = v_slot.due_date;
    v_was_sent := found;

    v_result := public.reset_deleted_recurring_payment_v1(v_slot.transaction_id);

    if v_was_sent then
      insert into public.recurring_transaction_reminders_sent select v_sent.* on conflict do nothing;
    end if;
    if v_result.status = 'skipped' then
      v_skipped := v_skipped + 1;
    elsif v_result.status = 'pending' then
      v_unpaid := v_unpaid + 1;
    end if;
  end loop;
  raise notice 'Recurring slots repaired: % (% unpaid, % skipped)', v_unpaid + v_skipped, v_unpaid, v_skipped;
end;
$$;

reset lock_timeout;
