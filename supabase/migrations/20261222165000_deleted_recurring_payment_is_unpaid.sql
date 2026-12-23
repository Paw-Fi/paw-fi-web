-- Deleting the transaction a confirmed recurring payment recorded makes that
-- payment unpaid again (owner decision OD14, 2026-12-22).
--
-- Before, only Undo (unconfirm_recurring_occurrence_v1) reset the occurrence.
-- Every other deletion left it 'confirmed' and pointing at the deleted row:
-- the slot counted nowhere, was shown as paid, was never due again, and
-- neither Undo nor a new confirmation could repair it. A hard delete failed
-- altogether (the foreign key's SET NULL breaks the confirmed-shape check).
--
-- 1. reset_deleted_recurring_payment_v1(transaction) is the ledger part of Undo,
--    which now calls it: the slot returns to its state before the payment
--    (pending, or skipped when the user had skipped it first), its date leaves
--    the series' excluded_dates and its reminder may be sent again. Nothing else changes:
--    the due date, the series and its recorded terms (recurring_series_terms)
--    stay, so a due slot shows the terms it fell due under. The series row is
--    written in every case, so its sync_revision tells other devices.
-- 2. Row triggers on expenses run it in the deleting transaction, whoever
--    deletes: delete-expense (single and batch, chat bots), delete_wallet_hard,
--    bank removals, direct client deletes, cascades. Two reasons do not reset:
--      recurring_occurrence_unconfirmed  Undo resets the slot itself;
--      bank_account_inactive             the row is hidden while its bank
--                                        account is disabled and comes back.
--    Matching is by recurring_occurrences.actual_transaction_id, so a repeated
--    delete never touches a slot that was paid again meanwhile, and rows no
--    slot is paid by (templates, reconciled bank imports, a financial reset,
--    which clears the ledger first) are unaffected. A settled payment is
--    refused before (refuse_settled_expense_deletion_v1).
-- 3. A deleted payment that comes back (the bank reports a removed transaction
--    again) pays its slot again when the slot is still unpaid and its
--    series belongs to the same user or is shared in the same Space. Otherwise it is
--    detached from the series and stays an ordinary transaction, instead of
--    failing the whole sync on recurring_occurrences_active_actual_idx.
-- 4. soft_delete_expenses_v1 is the write of delete-expense. Confirm, undo and
--    skip lock the series before its payment; a plain UPDATE locks the payment
--    first and its trigger the series second, so a delete that overlaps an undo
--    would deadlock. The function takes the locks in the shared order: Spaces
--    (as lock_soft_deleted_expense_household), series, payments. Undo now takes
--    the Space lock first too. Deleting a wallet and bank syncs still lock
--    payments before series, and one batch may hold the Space of an ordinary
--    payment while it waits for the series of a payment moved into that Space;
--    an overlap can end in a deadlock error, which rolls one side back
--    completely and can be retried.
--
-- 5. recurring_occurrence_preserve_skip_v1 remembers only a skip the user chose.
--    A gap a file import skipped by itself (source 'system') and that is paid
--    later becomes unpaid, not skipped, when that payment is deleted or undone.
--
-- 6. An edit or an undo of a slot that is still 'confirmed' while its payment is
--    deleted or missing (left by deletions before this migration, or hidden with
--    a disabled bank account) raised no_data_found, which the endpoints answer
--    as a temporary 503, so a client resent it forever. Both now raise
--    OCCURRENCE_NOT_CONFIRMED (400, final), the answer for a slot that was reset.
--
-- Moving a payment (date, wallet, currency, Space or Personal) updates its row
-- and never deletes it, so its slot stays paid.
--
-- Rows deleted before this migration are not changed here.
--
-- Release order: this migration, then delete-expense.
-- Rollback: deploy the previous delete-expense, re-run
-- unconfirm_recurring_occurrence_v1 from 20261220091000,
-- update_recurring_occurrence_v1 from 20261222140000 and
-- recurring_occurrence_preserve_skip_v1 from 20261205000000, then drop the four
-- triggers and the five new functions.

set lock_timeout = '10s';

-- Returns the reset slot, or null when no slot is paid by this transaction.
create function public.reset_deleted_recurring_payment_v1(p_transaction_id uuid)
returns public.recurring_occurrences
language plpgsql security definer set search_path = ''
as $$
declare
  v_recurring_id uuid;
  v_occurrence public.recurring_occurrences%rowtype;
begin
  select occurrence.recurring_id into v_recurring_id
  from public.recurring_occurrences occurrence
  where occurrence.actual_transaction_id = p_transaction_id and occurrence.status = 'confirmed';
  if not found then return null; end if;

  -- Series before slot, like every occurrence command.
  perform 1 from public.expenses where id = v_recurring_id for update;
  select * into v_occurrence from public.recurring_occurrences
  where actual_transaction_id = p_transaction_id and status = 'confirmed' for update;
  if not found then return null; end if;

  update public.recurring_occurrences set
    status = case when v_occurrence.was_skipped_before_confirmation then 'skipped' else 'pending' end,
    confirmation_source = case when v_occurrence.was_skipped_before_confirmation then 'user' else null end,
    actual_transaction_id = null, split_group_id = null, paid_date = null, amount_cents = null,
    currency = null, confirmed_at = null, confirmed_by_user_id = null, idempotency_key = null,
    request_fingerprint = null
  where id = v_occurrence.id returning * into v_occurrence;

  -- After the ledger: guard_recurring_series_v1 keeps recorded slots excluded.
  update public.expenses series set recurrence_rule = case
      when v_occurrence.was_skipped_before_confirmation
        or jsonb_typeof(series.recurrence_rule -> 'excluded_dates') is distinct from 'array'
        then series.recurrence_rule
      else jsonb_set(series.recurrence_rule, '{excluded_dates}', coalesce((
        select jsonb_agg(excluded.value order by excluded.ordinality)
        from jsonb_array_elements_text(series.recurrence_rule -> 'excluded_dates')
          with ordinality excluded(value, ordinality)
        where excluded.value <> v_occurrence.scheduled_occurrence_date::text), '[]'::jsonb))
      end
  where series.id = v_occurrence.recurring_id;

  delete from public.recurring_transaction_reminders_sent
  where expense_id = v_occurrence.recurring_id
    and occurrence_date = v_occurrence.scheduled_occurrence_date;
  return v_occurrence;
end;
$$;

create or replace function public.recurring_occurrence_preserve_skip_v1()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if old.status = 'skipped' and new.status = 'confirmed'
    and old.confirmation_source is distinct from 'system' then
    new.was_skipped_before_confirmation := true;
  end if;
  return new;
end;
$$;

-- The definition from 20261220091000_recurring_excluded_dates_ledger.sql with
-- its ledger, excluded_dates and reminder writes replaced by the shared reset,
-- and the Space lock taken first.
create or replace function public.unconfirm_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_household_id uuid;
  v_template public.expenses%rowtype;
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  -- The Space lock before the series row, as confirm and update do: the split
  -- and deletion writes below take the Space lock.
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  if v_template.household_id is distinct from v_household_id then
    raise exception 'recurring_series_scope_changed_retry';
  end if;
  select * into v_occurrence from public.recurring_occurrences where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if not found or v_occurrence.status <> 'confirmed' then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  select * into v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  -- The recorded payment is gone: final, not the retryable no_data_found.
  if not found then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  if public.recurring_occurrence_has_settlement_activity_v1(v_actual.id, v_occurrence.split_group_id) then raise exception 'OCCURRENCE_SETTLEMENT_LOCKED'; end if;
  if v_occurrence.split_group_id is not null then
    perform set_config('moneko.settlement_split_write_expense_id', v_actual.id::text, true);
    update public.expenses set split_group_id = null where id = v_actual.id;
    delete from public.expense_split_groups where id = v_occurrence.split_group_id;
    perform set_config('moneko.settlement_split_write_expense_id', '', true);
  end if;
  update public.expenses set deleted_at = clock_timestamp(), deleted_reason = 'recurring_occurrence_unconfirmed' where id = v_actual.id;
  v_occurrence := public.reset_deleted_recurring_payment_v1(v_actual.id);
  return jsonb_build_object('occurrence', to_jsonb(v_occurrence), 'restored_projection', not v_occurrence.was_skipped_before_confirmation);
end;
$$;

-- The definition from 20261222140000_recurring_future_amount_on_split_series.sql
-- except for the refusal when the recorded payment is gone.
CREATE OR REPLACE FUNCTION public.update_recurring_occurrence_v1(p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date DEFAULT NULL::date, p_amount_cents bigint DEFAULT NULL::bigint, p_account_id uuid DEFAULT NULL::uuid, p_merchant text DEFAULT NULL::text, p_description text DEFAULT NULL::text, p_update_future_amount boolean DEFAULT false, p_clear_account boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_household_id uuid;
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
  v_account record;
  v_locked boolean;
  v_paid_date date;
  v_amount_cents bigint;
  v_account_id uuid;
  v_financial_change boolean;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  if p_clear_account and p_account_id is not null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  -- Split writes take the Space lock before the template row
  -- (households_commit_recurring_template_split_v1,
  -- households_commit_expense_split_write_v3); so does this command, so a
  -- concurrent series edit cannot deadlock with it.
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  -- Moved to or from a Space meanwhile: retried with its current Space.
  if v_template.household_id is distinct from v_household_id then
    raise exception 'recurring_series_scope_changed_retry';
  end if;
  -- A new future amount changes the series' terms: only its creator, the
  -- Space owner or a Space admin (any member may record the payment itself).
  if p_update_future_amount then
    perform public.recurring_series_manage_authorize_v1(p_recurring_id, p_actor_user_id);
  end if;
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if not found or v_occurrence.status <> 'confirmed' then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  if p_update_future_amount and (v_template.recurrence_rule -> 'is_reminder' = 'true'::jsonb
    or public.recurring_slot_is_historical_v1(v_template, p_scheduled_occurrence_date)) then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  select * into v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  -- The recorded payment is gone: final, not the retryable no_data_found.
  if not found then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  v_locked := public.recurring_occurrence_has_settlement_activity_v1(v_actual.id, v_occurrence.split_group_id);
  v_paid_date := coalesce(p_paid_date, v_actual.date);
  v_amount_cents := coalesce(p_amount_cents, v_actual.amount_cents);
  v_account_id := case when p_clear_account then null else coalesce(p_account_id, v_actual.account_id) end;
  v_financial_change := v_paid_date is distinct from v_actual.date
    or v_amount_cents is distinct from v_actual.amount_cents
    or v_account_id is distinct from v_actual.account_id
    or (p_merchant is not null and nullif(btrim(p_merchant), '') is distinct from v_actual.merchant);
  if v_locked and v_financial_change then raise exception 'OCCURRENCE_SETTLEMENT_LOCKED'; end if;
  if v_locked then
    update public.expenses set raw_text = coalesce(p_description, raw_text) where id = v_actual.id returning * into v_actual;
    return jsonb_build_object('locked', true, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
  end if;
  if v_paid_date > current_date then raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE'; end if;
  if v_amount_cents <= 0 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  if p_merchant is not null and char_length(btrim(p_merchant)) > 255 then raise exception 'OCCURRENCE_INVALID_MERCHANT'; end if;
  if v_account_id is not null then
    select * into v_account from public.accounts where id = v_account_id for key share;
    if not found or v_account.is_archived or upper(v_account.currency) <> upper(v_actual.currency)
      or (v_template.household_id is null and (v_account.user_id is distinct from p_actor_user_id or v_account.household_id is not null))
      or (v_template.household_id is not null and v_account.household_id is distinct from v_template.household_id) then
      raise exception 'OCCURRENCE_ACCOUNT_SCOPE_MISMATCH';
    end if;
  end if;
  if v_occurrence.split_group_id is not null and v_amount_cents is distinct from v_actual.amount_cents then
    raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
  end if;
  update public.expenses set date = v_paid_date, amount_cents = v_amount_cents, account_id = v_account_id,
    merchant = case when p_merchant is null then merchant else nullif(btrim(p_merchant), '') end,
    raw_text = coalesce(p_description, raw_text)
  where id = v_actual.id returning * into v_actual;
  update public.recurring_occurrences set paid_date = v_paid_date, amount_cents = v_amount_cents
  where id = v_occurrence.id returning * into v_occurrence;
  if p_update_future_amount then
    if v_template.split_group_id is null then
      update public.expenses set amount_cents = v_amount_cents where id = v_template.id;
    else
      -- A split Space template: its split owns the amount (as in the series editor).
      perform public.recurring_template_split_future_amount_v1(p_actor_user_id, v_template.id, v_amount_cents);
    end if;
  end if;
  return jsonb_build_object('locked', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
end;
$function$;

create function public.reset_recurring_payment_on_delete_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.reset_deleted_recurring_payment_v1(old.id);
  return null;
end;
$$;

-- AFTER: delete_wallet_hard deletes a series and its payments in one statement,
-- and a BEFORE trigger may not write a row that statement still has to write.
-- A changed reason counts too: deleting a wallet turns a hidden bank row into a
-- deleted one.
create trigger reset_recurring_payment_on_soft_delete
after update of deleted_at, deleted_reason on public.expenses
for each row when (
  new.deleted_at is not null
  and old.is_recurring is not true
  and new.deleted_reason is distinct from 'recurring_occurrence_unconfirmed'
  and new.deleted_reason is distinct from 'bank_account_inactive'
  and (old.deleted_at is null or old.deleted_reason is distinct from new.deleted_reason)
)
execute function public.reset_recurring_payment_on_delete_v1();

-- Triggers fire in name order. The capital letter puts this one before the
-- foreign key's own "RI_ConstraintTrigger_a_...", whose SET NULL would
-- otherwise break the confirmed-shape check.
create trigger "A_reset_recurring_payment_on_hard_delete"
after delete on public.expenses
for each row when (old.is_recurring is not true)
execute function public.reset_recurring_payment_on_delete_v1();

create function public.detach_restored_recurring_payment_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_own_series boolean;
begin
  -- Clients can write parent_recurring_id on their own rows: only a series of
  -- the same user, or one shared in the payment's Space, can be this payment's.
  perform 1 from public.expenses
  where id = new.parent_recurring_id and is_recurring is true
    and (user_id = new.user_id
      or (household_id = new.household_id and privacy_scope::text = 'full'))
  for update;
  v_own_series := found;
  -- The slot never left this payment (its bank account was disabled).
  if exists (
    select 1 from public.recurring_occurrences occurrence
    where occurrence.recurring_id = new.parent_recurring_id
      and occurrence.scheduled_occurrence_date = new.scheduled_occurrence_date
      and occurrence.status = 'confirmed' and occurrence.actual_transaction_id = new.id
  ) then
    return new;
  end if;
  if not v_own_series
    or coalesce(new.amount_cents, 0) <= 0
    or exists (
      select 1 from public.recurring_occurrences occurrence
      where (occurrence.recurring_id = new.parent_recurring_id
          and occurrence.scheduled_occurrence_date = new.scheduled_occurrence_date
          and occurrence.status <> 'pending')
        or occurrence.actual_transaction_id = new.id
    )
    or exists (
      select 1 from public.expenses other
      where other.parent_recurring_id = new.parent_recurring_id
        and other.scheduled_occurrence_date = new.scheduled_occurrence_date
        and other.is_recurring is false and other.deleted_at is null and other.id <> new.id
    ) then
    -- The slot key belongs to the payment that holds the slot.
    if new.idempotency_key = 'recurring-occurrence:v1:' || new.parent_recurring_id::text
      || ':' || new.scheduled_occurrence_date::text then
      new.idempotency_key := null;
    end if;
    new.parent_recurring_id := null;
    new.scheduled_occurrence_date := null;
    new.recurring_confirmed_at := null;
    new.recurring_confirmation_source := null;
  end if;
  return new;
end;
$$;

create function public.reattach_restored_recurring_payment_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.recurring_occurrences as occurrence (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, actual_transaction_id,
    split_group_id, paid_date, amount_cents, currency, confirmed_at
  ) values (
    new.parent_recurring_id, new.scheduled_occurrence_date, 'confirmed',
    coalesce(new.recurring_confirmation_source, 'system'), new.id,
    new.split_group_id, new.date, new.amount_cents, upper(new.currency),
    coalesce(new.recurring_confirmed_at, clock_timestamp())
  )
  on conflict (recurring_id, scheduled_occurrence_date) do update set
    status = excluded.status, confirmation_source = excluded.confirmation_source,
    actual_transaction_id = excluded.actual_transaction_id, split_group_id = excluded.split_group_id,
    paid_date = excluded.paid_date, amount_cents = excluded.amount_cents, currency = excluded.currency,
    confirmed_at = excluded.confirmed_at
  where occurrence.status = 'pending';
  -- Not found: the slot already names this payment (a re-enabled bank account).
  if not found then return null; end if;

  update public.expenses series set recurrence_rule = jsonb_set(series.recurrence_rule, '{excluded_dates}', (
      select jsonb_agg(dates.value order by dates.value) from (
        select jsonb_array_elements_text(coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) as value
        union select new.scheduled_occurrence_date::text) dates))
  where series.id = new.parent_recurring_id and series.recurrence_rule is not null;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = new.parent_recurring_id and occurrence_date = new.scheduled_occurrence_date;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = new.parent_recurring_id::text
    and payload ->> 'occurrence_date' = new.scheduled_occurrence_date::text;
  return null;
end;
$$;

create trigger detach_restored_recurring_payment
before update of deleted_at on public.expenses
for each row when (
  old.deleted_at is not null and new.deleted_at is null and new.is_recurring is not true
  and new.parent_recurring_id is not null and new.scheduled_occurrence_date is not null
)
execute function public.detach_restored_recurring_payment_v1();

create trigger reattach_restored_recurring_payment
after update of deleted_at on public.expenses
for each row when (
  old.deleted_at is not null and new.deleted_at is null and new.is_recurring is not true
  and new.parent_recurring_id is not null and new.scheduled_occurrence_date is not null
)
execute function public.reattach_restored_recurring_payment_v1();

create function public.soft_delete_expenses_v1(p_expense_ids uuid[])
returns void
language plpgsql set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  for v_household_id in
    select affected.household_id from (
      select space.household_id
      from public.expenses payment
      left join public.expense_split_groups split_group on split_group.id = payment.split_group_id
      left join public.recurring_occurrences occurrence
        on occurrence.actual_transaction_id = payment.id and occurrence.status = 'confirmed'
      left join public.expenses series on series.id = occurrence.recurring_id
      cross join lateral (
        select series.household_id
        union all
        -- A payment moved to another Space than its series': undo and edit take
        -- that lock after the series row, so it is left to the row trigger.
        select own.household_id
        from (values (payment.household_id), (split_group.household_id)) own(household_id)
        where series.id is null or series.household_id is not distinct from payment.household_id
      ) space
      where payment.id = any(p_expense_ids)
    ) affected
    where affected.household_id is not null
    order by affected.household_id::text
  loop
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end loop;
  perform 1 from public.expenses series
  where series.id in (
    select occurrence.recurring_id from public.recurring_occurrences occurrence
    where occurrence.actual_transaction_id = any(p_expense_ids) and occurrence.status = 'confirmed')
  order by series.id
  for update;
  update public.expenses
  set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted', updated_at = clock_timestamp()
  where id = any(p_expense_ids) and deleted_at is null;
end;
$$;

revoke all on function public.reset_deleted_recurring_payment_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function public.reset_recurring_payment_on_delete_v1() from public, anon, authenticated, service_role;
revoke all on function public.detach_restored_recurring_payment_v1() from public, anon, authenticated, service_role;
revoke all on function public.reattach_restored_recurring_payment_v1() from public, anon, authenticated, service_role;
revoke all on function public.soft_delete_expenses_v1(uuid[]) from public, anon, authenticated;
grant execute on function public.soft_delete_expenses_v1(uuid[]) to service_role;

reset lock_timeout;
