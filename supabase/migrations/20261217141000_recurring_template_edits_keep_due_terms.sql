-- Template edits change future occurrences only (owner decision 2026-12-15).
--
-- Changing a recurring template's amount, currency, category (projected slots
-- join Pockets by category), wallet or type now keeps every slot that is
-- already due on the terms it fell due under, exactly like a reminder
-- conversion already did: the guard records the previous terms through the
-- latest slot on or before the owner's due cutoff in recurring_series_terms
-- and sets has_dated_terms. Confirmed slots never change (their payment row
-- is separate); past-due unconfirmed slots keep the old amount, currency,
-- wallet, category and schedule in projections (get_projected_scoped_
-- recurring_expenses_v1, so pocket_period_rows_v1 and wallets-overview),
-- list_recurring_occurrences_v2, recurring-read lifecycle context
-- (effective_terms), reminder payloads and confirmation; slots after the
-- cutoff use the new terms. Only the occurrence-edit workflow (confirm with an
-- edited amount/wallet, update-recurring-occurrence) changes a single slot.
--
-- One boundary is recorded per due cutoff: a second edit before another slot
-- falls due keeps the terms that applied when those slots fell due. The
-- schedule itself is already protected (OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED,
-- OCCURRENCE_LIMIT_BELOW_HISTORY; replacement stops the old series at its
-- retained history). Provider-managed series follow their provider and are
-- unchanged. Name/notes-only edits do not record a boundary, and a category
-- rename or delete relabels recorded terms instead (relabel_recurring_category_v1).
--
-- guard_recurring_series_v1 below is the definition from
-- 20261210120000_recurring_lifecycle.sql with only the recording condition
-- widened; notification cleanup still runs for conversions only. CREATE OR
-- REPLACE keeps the triggers and the revoked privileges.
--
-- save_recurring_occurrence_override_v1 (end of file) lets the explicit
-- occurrence-edit workflow change such a slot.
--
-- Existing data: series edited before this migration are not backfilled;
-- their past-due slots already show the edited terms and no record of the
-- previous terms exists.
--
-- Rollback: re-run guard_recurring_series_v1 from
-- 20261210120000_recurring_lifecycle.sql. Recorded boundaries stay valid.

set lock_timeout = '10s';

create or replace function public.guard_recurring_series_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_writer boolean := coalesce(current_setting('moneko.recurring_series_writer', true), '') = new.id::text;
  v_old jsonb := case when tg_op = 'UPDATE' then coalesce(old.recurrence_rule, '{}'::jsonb) end;
  v_rule jsonb;
  v_key text;
  v_manual boolean;
  v_count_preserved boolean := false;
  v_count numeric;
  v_final date;
  v_old_end date;
  v_new_end date;
  v_cutoff date;
  v_latest_due date;
  v_previous_through date;
  v_cadence_changed boolean := false;
  v_was_reminder boolean;
  v_is_reminder boolean;
  v_converted boolean;
  v_terms_changed boolean;
  -- Set only by relabel_recurring_category_v1 (a category rename or delete
  -- relabels history too, so it is not a template edit).
  v_relabel boolean := coalesce(current_setting('moneko.recurring_category_relabel', true), '') = 'on';
begin
  -- Deleting a manually managed series with history would erase obligations.
  -- delete_wallet_hard removes a wallet's own rows (bound templates included)
  -- in the same statement that detaches them; that explicit wallet deletion
  -- keeps its existing behavior.
  if tg_op = 'UPDATE' and old.deleted_at is null and new.deleted_at is not null then
    if old.is_recurring is true and new.deleted_reason = 'user_deleted'
      and not (old.account_id is not null and new.account_id is null)
      and not public.recurring_series_is_provider_managed_v1(old)
      and public.recurring_series_has_history_v1(old) then
      raise exception 'RECURRING_HAS_HISTORY';
    end if;
    return new;
  end if;
  if new.deleted_at is not null then return new; end if;

  v_manual := not public.recurring_series_is_provider_managed_v1(new);
  v_rule := coalesce(new.recurrence_rule, '{}'::jsonb) - 'effective_terms';

  if tg_op = 'UPDATE' then
    foreach v_key in array array['occurrence_count', 'is_reminder', 'stopped_at',
      'has_dated_terms', 'replaces_series_id'] loop
      if v_old ? v_key and not v_rule ? v_key then
        v_rule := v_rule || jsonb_build_object(v_key, v_old -> v_key);
        v_count_preserved := v_count_preserved or v_key = 'occurrence_count';
      end if;
    end loop;
  end if;
  if v_rule -> 'occurrence_count' = 'null'::jsonb then v_rule := v_rule - 'occurrence_count'; end if;
  if v_rule -> 'is_reminder' is distinct from 'true'::jsonb then v_rule := v_rule - 'is_reminder'; end if;

  if not v_writer then
    foreach v_key in array array['stopped_at', 'has_dated_terms', 'replaces_series_id'] loop
      if (v_rule -> v_key) is distinct from (v_old -> v_key) then
        raise exception 'RECURRING_SERVER_FIELD_CHANGE';
      end if;
    end loop;
  end if;

  v_is_reminder := coalesce(v_rule -> 'is_reminder' = 'true'::jsonb, false);
  v_was_reminder := coalesce(v_old -> 'is_reminder' = 'true'::jsonb, false);
  if tg_op = 'UPDATE' and old.is_recurring is true and v_is_reminder <> v_was_reminder then
    if not v_manual or v_old ? 'stopped_at' or old.split_group_id is not null then
      raise exception 'OCCURRENCE_CONVERSION_NOT_ELIGIBLE';
    end if;
    if not v_is_reminder then
      if coalesce(new.amount_cents, 0) <= 0 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
      -- A reminder never forecasts; a financial series does unless edited later.
      v_rule := v_rule || '{"projection_enabled": true}'::jsonb;
    end if;
  end if;
  -- Occurrence limits and reminders need a cadence that the production
  -- enumerators expand; other frequencies only ever schedule their anchor.
  if (v_rule ? 'occurrence_count' or v_is_reminder)
    and lower(coalesce(nullif(btrim(v_rule ->> 'frequency'), ''), 'monthly'))
      not in ('daily', 'weekly', 'biweekly', 'monthly', 'yearly') then
    raise exception 'RECURRING_FREQUENCY_UNSUPPORTED';
  end if;
  if v_is_reminder then
    if not v_manual or new.is_recurring is not true or new.amount_cents is distinct from 0
      or new.account_id is not null or new.split_group_id is not null then
      raise exception 'OCCURRENCE_INVALID_REMINDER';
    end if;
    v_rule := v_rule || '{"projection_enabled": false}'::jsonb;
  end if;

  -- An occurrence limit always determines the inclusive end date. A stopped
  -- series keeps the end date its stop recorded.
  if v_rule ? 'occurrence_count' then
    if not v_manual or jsonb_typeof(v_rule -> 'occurrence_count') <> 'number' then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end if;
    v_count := (v_rule ->> 'occurrence_count')::numeric;
    if v_count <> trunc(v_count) or v_count < 1 or v_count > 10000 then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end if;
    if not v_rule ? 'stopped_at' then
      begin
        v_final := public.recurring_final_slot_date_v1(
          nullif(v_rule ->> 'anchor_date', '')::date, v_rule ->> 'frequency',
          nullif(v_rule ->> 'interval', '')::integer, v_count::integer);
      exception when invalid_text_representation or invalid_datetime_format
        or datetime_field_overflow or numeric_value_out_of_range then
        raise exception 'OCCURRENCE_INVALID_INPUT';
      end;
      if v_final is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
      -- An older client cannot express a limit; it may not move the end date.
      begin
        if v_count_preserved and nullif(v_rule ->> 'end_date', '')::date
          is distinct from nullif(v_old ->> 'end_date', '')::date then
          raise exception 'OCCURRENCE_COUNT_RULE_CHANGE';
        end if;
      exception when invalid_datetime_format or datetime_field_overflow then
        raise exception 'OCCURRENCE_INVALID_INPUT';
      end;
      v_rule := jsonb_set(v_rule, '{end_date}', to_jsonb(v_final));
    end if;
  end if;

  if tg_op = 'UPDATE' and old.is_recurring is true and v_manual and not v_writer then
    -- Projections anchor at greatest(anchor_date, date); occurrence commands at
    -- anchor_date. A change to either moves historical occurrence identities.
    -- Values are compared as dates, so a reformatted date is not a change.
    begin
      v_old_end := nullif(v_old ->> 'end_date', '')::date;
      v_new_end := nullif(v_rule ->> 'end_date', '')::date;
      v_cadence_changed := new.is_recurring is not true
        or nullif(v_rule ->> 'anchor_date', '')::date is distinct from nullif(v_old ->> 'anchor_date', '')::date
        or greatest(coalesce(nullif(v_rule ->> 'anchor_date', '')::date, new.date), new.date)
          is distinct from greatest(coalesce(nullif(v_old ->> 'anchor_date', '')::date, old.date), old.date)
        or lower(coalesce(v_rule ->> 'frequency', 'monthly')) is distinct from lower(coalesce(v_old ->> 'frequency', 'monthly'))
        or coalesce(nullif(v_rule ->> 'interval', '')::numeric, 1) is distinct from coalesce(nullif(v_old ->> 'interval', '')::numeric, 1);
      if v_old ? 'stopped_at' and (v_cadence_changed
        or v_new_end is distinct from v_old_end
        or nullif(v_rule ->> 'due_time', '')::time is distinct from nullif(v_old ->> 'due_time', '')::time
        or (v_rule -> 'occurrence_count') is distinct from (v_old -> 'occurrence_count')
        or v_is_reminder <> v_was_reminder) then
        raise exception 'RECURRING_STOPPED_RULE_CHANGE';
      end if;
    exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end;
    if v_cadence_changed or (v_new_end is not null and (v_old_end is null or v_new_end < v_old_end)) then
      v_cutoff := public.recurring_owner_due_cutoff_v1(old.user_id, v_old);
      v_latest_due := public.recurring_previous_occurrence_on_or_before_v1(v_old, v_cutoff);
      if v_cadence_changed and (v_latest_due is not null or exists (
          select 1 from public.recurring_occurrences occurrence where occurrence.recurring_id = old.id
        ) or exists (
          select 1 from public.expenses actual
          where actual.parent_recurring_id = old.id and actual.id <> old.id
        )) then
        raise exception 'OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED';
      end if;
      if v_new_end < greatest(v_latest_due, public.recurring_series_recorded_through_v1(old.id)) then
        raise exception 'OCCURRENCE_LIMIT_BELOW_HISTORY';
      end if;
    end if;
  end if;

  -- A conversion, and a change of amount, currency, category (which decides
  -- the Pocket of a projected slot), wallet or type, applies from the server's
  -- due cutoff onward. Slots already due keep the previous terms, recorded once
  -- per new boundary; a later edit before another slot falls due keeps the
  -- first recorded terms. Provider-managed series follow their provider.
  v_converted := tg_op = 'UPDATE' and old.is_recurring is true and v_is_reminder <> v_was_reminder;
  v_terms_changed := v_converted or (tg_op = 'UPDATE' and old.is_recurring is true
    and new.is_recurring is true and v_manual and (
      new.amount_cents is distinct from old.amount_cents
      or upper(new.currency) is distinct from upper(old.currency)
      or (new.category is distinct from old.category and not v_relabel)
      or new.account_id is distinct from old.account_id
      or new.type is distinct from old.type));
  if v_terms_changed then
    v_latest_due := public.recurring_previous_occurrence_on_or_before_v1(
      v_old, public.recurring_owner_due_cutoff_v1(old.user_id, v_old));
    select max(terms.through_date) into v_previous_through
    from public.recurring_series_terms terms where terms.series_id = old.id;
    if v_latest_due is not null and (v_previous_through is null or v_latest_due > v_previous_through) then
      insert into public.recurring_series_terms (series_id, through_date, terms)
      select old.id, v_latest_due, coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
        || jsonb_build_object('recurrence_rule', v_old - 'excluded_dates' - 'effective_terms')
      from jsonb_each(to_jsonb(old)) field
      where field.key in ('amount_cents', 'currency', 'category', 'category_icon_key', 'account_id',
        'raw_text', 'merchant', 'merchant_id', 'merchant_structured_name', 'user_overrides',
        'type', 'source', 'analytics_class', 'analytics_is_final',
        'analytics_spending_multiplier', 'analytics_counts_toward_income');
      v_rule := v_rule || '{"has_dated_terms": true}'::jsonb;
    end if;
  end if;
  if v_converted then
    -- Pending notifications for later slots were built from the old terms.
    delete from public.notification_events
    where event_type = 'recurring_reminder' and is_sent is false
      and payload ->> 'expense_id' = old.id::text
      and payload ->> 'occurrence_date' > coalesce(v_latest_due, date '0001-01-01')::text;
    delete from public.recurring_transaction_reminders_sent
    where expense_id = old.id and occurrence_date > coalesce(v_latest_due, date '0001-01-01');
  end if;

  new.recurrence_rule := case when new.recurrence_rule is null and v_rule = '{}'::jsonb then null else v_rule end;
  return new;
end;
$$;

revoke all on function public.guard_recurring_series_v1() from public, anon, authenticated;

-- Renaming or deleting a category (manage-user-categories) relabels every row
-- of the user, recorded payments included. It is not a template edit: due
-- slots must follow the new name like their payments do, or they would leave
-- the Pocket the category now belongs to. manage-user-categories calls this
-- before its bulk relabel; it relabels the user's templates without recording
-- a boundary and relabels the category inside their recorded terms. A type of
-- 'expense' also covers rows without a type, like the bulk relabel.
create function public.relabel_recurring_category_v1(
  p_user_id uuid, p_old_category text, p_new_category text, p_transaction_type text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_templates integer;
  v_terms integer;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_user_id is null
    or nullif(btrim(p_old_category), '') is null or nullif(btrim(p_new_category), '') is null
    or p_transaction_type not in ('expense', 'income') then
    raise exception 'RECURRING_RELABEL_INVALID_INPUT';
  end if;
  if p_old_category = p_new_category then
    return jsonb_build_object('templates', 0, 'terms', 0);
  end if;
  perform set_config('moneko.recurring_category_relabel', 'on', true);
  update public.expenses series
  set category = p_new_category
  where series.user_id = p_user_id and series.is_recurring is true and series.deleted_at is null
    and series.category = p_old_category
    and coalesce(series.type::text, 'expense') = p_transaction_type;
  get diagnostics v_templates = row_count;
  perform set_config('moneko.recurring_category_relabel', '', true);
  update public.recurring_series_terms terms
  set terms = jsonb_set(terms.terms, '{category}', to_jsonb(p_new_category))
  from public.expenses series
  where series.id = terms.series_id and series.user_id = p_user_id
    and terms.terms ->> 'category' = p_old_category
    and coalesce(terms.terms ->> 'type', 'expense') = p_transaction_type;
  get diagnostics v_terms = row_count;
  return jsonb_build_object('templates', v_templates, 'terms', v_terms);
end;
$$;
revoke all on function public.relabel_recurring_category_v1(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.relabel_recurring_category_v1(uuid, text, text, text) to service_role;

-- The occurrence-edit workflow ("save-recurring-occurrence-override") is the
-- explicit way to give one due slot other values. It sends the full slot
-- (amount, wallet, category, currency, paid date) and its currency must already
-- match the slot's own terms, but it never sent expected terms, so every
-- edited amount or wallet on a slot with recorded terms was refused with
-- OCCURRENCE_HISTORICAL_TERMS_REQUIRED. Now that each template edit records
-- terms for due slots, that would block the workflow for every edited series.
-- The definition below is the one from 20261210120000_recurring_lifecycle.sql
-- plus one change: it vouches for the slot's own terms as p_expected_terms.
-- "Update future amount" from a historical slot stays refused by the
-- confirmation, and plain confirmations keep the stale-client guard.
-- Rollback: re-run the definition from 20261210120000_recurring_lifecycle.sql.
create or replace function public.save_recurring_occurrence_override_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date,
  p_amount_cents bigint, p_account_id uuid default null, p_merchant text default null,
  p_description text default null, p_custom_splits jsonb default null, p_payer_user_id uuid default null,
  p_update_future_amount boolean default false, p_idempotency_key text default null,
  p_category text default null, p_currency text default null, p_source text default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_result jsonb;
  v_actual_id uuid;
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
begin
  if nullif(btrim(p_category), '') is not null and char_length(btrim(p_category)) > 255 then
    raise exception 'OCCURRENCE_INVALID_CATEGORY';
  end if;
  if nullif(btrim(p_source), '') is not null and char_length(btrim(p_source)) > 255 then
    raise exception 'OCCURRENCE_INVALID_SOURCE';
  end if;
  select * into v_template from public.expenses where id = p_recurring_id;
  v_terms := public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date);
  if p_currency is not null and upper(btrim(p_currency)) <> upper(v_terms.currency) then
    raise exception 'OCCURRENCE_CURRENCY_MISMATCH';
  end if;
  v_result := public.confirm_recurring_occurrence_v1(
    p_actor_user_id, p_recurring_id, p_scheduled_occurrence_date, p_paid_date, p_amount_cents,
    p_account_id, p_merchant, p_description, p_custom_splits, p_payer_user_id,
    p_update_future_amount, null, p_idempotency_key,
    case when v_template.id is not null then jsonb_build_object(
      'amount_cents', v_terms.amount_cents, 'currency', v_terms.currency, 'account_id', v_terms.account_id) end);
  v_actual_id := (v_result -> 'transaction' ->> 'id')::uuid;
  if nullif(btrim(p_category), '') is not null or nullif(btrim(p_source), '') is not null then
    update public.expenses
    set category = coalesce(nullif(btrim(p_category), ''), category),
        source = coalesce(nullif(btrim(p_source), ''), source)
    where id = v_actual_id;
  end if;
  return jsonb_set(v_result, '{transaction}',
    (select to_jsonb(actual) from public.expenses actual where actual.id = v_actual_id), true);
end;
$$;

reset lock_timeout;
