-- Editing a confirmed recurring payment uses the user's own day.
--
-- update_recurring_occurrence_v1 compared the paid date with the server's UTC
-- day, so a payment confirmed "today" east of UTC could not be edited until
-- UTC reached that day. It now uses the profile day, as confirming does, and
-- only checks a paid date the edit changes: another member's later zone or a
-- payment confirmed ahead of time does not block an amount edit.
-- The rest is 20261222173000 unchanged. Rollback: re-create it from there.
begin;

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
  if v_paid_date is distinct from v_actual.date
    and v_paid_date > public.recurring_user_wall_now_v1(p_actor_user_id)::date then
    raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE';
  end if;
  if v_amount_cents <= 0 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  if p_merchant is not null and char_length(btrim(p_merchant)) > 255 then raise exception 'OCCURRENCE_INVALID_MERCHANT'; end if;
  if v_account_id is not null then
    select * into v_account from public.accounts where id = v_account_id for key share;
    -- An archived wallet takes no new rows, but keeps the ones it has.
    if not found
      or (v_account.is_archived and v_account_id is distinct from v_actual.account_id)
      or upper(v_account.currency) <> upper(v_actual.currency)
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

commit;
