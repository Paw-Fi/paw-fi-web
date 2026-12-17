-- Paid and skipped recurring slots stay out of projections after a template
-- edit (owner-approved fix, 2026-12-17; present in Production 6.0.0).
--
-- Confirm, skip and reminder completion record a slot in two places: the
-- occurrence ledger (recurring_occurrences) and the template's
-- recurrence_rule.excluded_dates. get_projected_scoped_recurring_expenses_v1
-- (Pockets through pocket_period_rows_v1, wallets-overview, month reviews)
-- read only excluded_dates plus an exact match against a live payment. Any
-- template edit whose rule omitted excluded_dates (6.0.0 and web editors,
-- update-expense, households_apply_expense_patch_v3) replaced the stored list,
-- because guard_recurring_series_v1 kept omitted keys only for server-owned
-- keys. Skipped slots, split Space payments (own split group) and personal
-- payments whose date or amount differed from the template then reappeared as
-- projected spending next to the payment.
--
-- 1. guard_recurring_series_v1 (20261217141000_recurring_template_edits_keep_
--    due_terms.sql) keeps a stored excluded_dates list when an edit omits the
--    key, and for manual series keeps every ledger-recorded slot (confirmed,
--    skipped, completed_no_transaction) in the list whatever list an edit
--    sends; an explicit list otherwise still replaces the stored one.
-- 2. get_projected_scoped_recurring_expenses_v1 (20261210120000_recurring_
--    lifecycle.sql) also skips slots the ledger records with those statuses,
--    the predicate is_recurring_reminder_deliverable_v1 already uses.
-- 3. unconfirm_recurring_occurrence_v1 (baseline) releases the ledger row
--    before rewriting the list (statement order only), so undo still removes
--    the date and projects the slot again. revise_recurring_reminder_
--    completion_v1 already updates the ledger first.
-- 4. One-time repair: live manual templates get back the ledger-recorded
--    dates missing from their list (appended, nothing removed or reordered).
--    Read-only preview: supabase/verification/recurring_excluded_dates_ledger_preview_readonly.sql.
--
-- Rollback: re-run guard_recurring_series_v1 from 20261217141000, the
-- projection from 20261210120000 and unconfirm_recurring_occurrence_v1 from
-- the baseline. Restored dates are valid exclusions and stay.

set lock_timeout = '10s';

-- 1. Series guard: definition from 20261217141000 with the two additions above.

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
  v_missing jsonb;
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
    -- An edit that omits excluded_dates (a 6.0.0 rule, the web editor, a
    -- Space patch) keeps the stored list of skipped and paid slots.
    if new.is_recurring is true and new.recurrence_rule is not null
      and v_old ? 'excluded_dates' and not v_rule ? 'excluded_dates' then
      v_rule := v_rule || jsonb_build_object('excluded_dates', v_old -> 'excluded_dates');
    end if;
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

  -- A slot the occurrence ledger records as paid, skipped or completed stays
  -- excluded whatever list an edit sends (a stale or empty client copy).
  -- Occurrence commands update the ledger row before they write the list, so
  -- undo still removes its date. Lifecycle writers (Stop, replacement) and
  -- provider-managed series are unchanged. Missing dates are appended in
  -- date order; existing entries are kept as they are.
  if tg_op = 'UPDATE' and old.is_recurring is true and new.is_recurring is true
    and v_manual and not v_writer and jsonb_typeof(v_rule) = 'object'
    and coalesce(jsonb_typeof(v_rule -> 'excluded_dates'), 'array') = 'array' then
    select jsonb_agg(to_jsonb(to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD'))
        order by occurrence.scheduled_occurrence_date)
    into v_missing
    from public.recurring_occurrences occurrence
    where occurrence.recurring_id = old.id
      and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
      and not coalesce(v_rule -> 'excluded_dates', '[]'::jsonb)
        ? to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD');
    if v_missing is not null then
      v_rule := jsonb_set(v_rule, '{excluded_dates}',
        coalesce(v_rule -> 'excluded_dates', '[]'::jsonb) || v_missing, true);
    end if;
  end if;

  new.recurrence_rule := case when new.recurrence_rule is null and v_rule = '{}'::jsonb then null else v_rule end;
  return new;
end;
$$;

revoke all on function public.guard_recurring_series_v1() from public, anon, authenticated;

-- 2. Projection (20261210120000_recurring_lifecycle.sql) plus the ledger predicate.
-- CREATE OR REPLACE keeps its owner, grants and invoker security.

create or replace function public.get_projected_scoped_recurring_expenses_v1(
  p_user_id uuid, p_scope text, p_household_id uuid default null, p_currency text default null,
  p_range_start date default null, p_range_end date default null
) returns table (
  id text, recurring_id uuid, date date, amount_cents bigint, currency text, category text,
  household_id uuid, user_id uuid, split_group_id uuid, raw_text text, created_at timestamptz,
  updated_at timestamptz, type text, is_recurring boolean, account_id uuid
)
language sql stable set search_path to 'public'
as $$
  with scoped as (
    select e as series
    from public.expenses e
    where coalesce(e.is_recurring, false) = true
      and e.deleted_at is null
      and e.provider is null
      and e.bank_account_id is null
      and (
        (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'personal'
          and e.user_id = p_user_id and e.household_id is null)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'portfolio'
          and e.user_id = p_user_id and e.household_id = p_household_id)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'household'
          and e.household_id = p_household_id)
      )
  ),
  segments as (
    select sc.series, sc.series as terms_row, (
        select max(boundary.through_date) from public.recurring_series_terms boundary
        where boundary.series_id = (sc.series).id
          and (sc.series).recurrence_rule -> 'has_dated_terms' = 'true'::jsonb
      ) as after_date, null::date as through_date
    from scoped sc
    union all
    select sc.series, jsonb_populate_record(sc.series, boundary.terms), (
        select max(previous.through_date) from public.recurring_series_terms previous
        where previous.series_id = boundary.series_id and previous.through_date < boundary.through_date
      ), boundary.through_date
    from scoped sc
    join public.recurring_series_terms boundary on boundary.series_id = (sc.series).id
    where (sc.series).recurrence_rule -> 'has_dated_terms' = 'true'::jsonb
  ),
  recurring_scope as (
    select
      (seg.series).id as recurring_id,
      greatest(coalesce(nullif((seg.terms_row).recurrence_rule ->> 'anchor_date', '')::date,
        (seg.series).date), (seg.series).date) as anchor_date,
      lower(coalesce((seg.terms_row).recurrence_rule ->> 'frequency', 'monthly')) as frequency,
      greatest(coalesce(nullif((seg.terms_row).recurrence_rule ->> 'interval', '')::integer, 1), 1) as interval_value,
      case when jsonb_typeof((seg.series).recurrence_rule -> 'excluded_dates') = 'array' then
        array(select value::date from jsonb_array_elements_text((seg.series).recurrence_rule -> 'excluded_dates') value)
        else '{}'::date[] end as excluded_dates,
      case when seg.through_date is null then nullif((seg.series).recurrence_rule ->> 'end_date', '')::date
        else least(seg.through_date, nullif((seg.series).recurrence_rule ->> 'end_date', '')::date) end as end_date,
      case when p_range_start is null or seg.after_date is null then p_range_start
        else greatest(p_range_start, seg.after_date + 1) end as range_start,
      abs((seg.terms_row).amount_cents)::bigint as amount_cents,
      upper(coalesce((seg.terms_row).currency, '')) as currency,
      (seg.terms_row).category,
      (seg.series).household_id,
      (seg.series).user_id,
      (seg.series).split_group_id,
      (seg.terms_row).raw_text,
      (seg.series).created_at,
      (seg.series).updated_at,
      lower(coalesce((seg.terms_row).type::text, 'expense')) as type,
      (seg.terms_row).account_id
    from segments seg
    where lower(coalesce((seg.terms_row).recurrence_rule ->> 'projection_enabled', 'true')) <> 'false'
      and coalesce((seg.terms_row).recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) = false
      and (p_currency is null or upper(coalesce((seg.terms_row).currency, '')) = upper(p_currency))
  ),
  projected as (
    select
      public.build_projected_recurring_expense_id_v1(rs.recurring_id::text, occurrence_date) as id,
      rs.recurring_id, occurrence_date as date, rs.amount_cents, rs.currency, rs.category,
      rs.household_id, rs.user_id, rs.split_group_id, rs.raw_text, rs.created_at, rs.updated_at,
      rs.type, false as is_recurring, rs.account_id
    from recurring_scope rs
    cross join lateral public.project_recurring_occurrence_dates_v1(
      p_anchor_date => rs.anchor_date, p_frequency => rs.frequency, p_interval => rs.interval_value,
      p_range_start => rs.range_start, p_range_end => p_range_end, p_end_date => rs.end_date,
      p_excluded_dates => rs.excluded_dates
    ) occurrence_date
  )
  select p.id, p.recurring_id, p.date, p.amount_cents, p.currency, p.category,
    p.household_id, p.user_id, p.split_group_id, p.raw_text, p.created_at,
    p.updated_at, p.type, p.is_recurring, p.account_id
  from projected p
  where not exists (
    select 1 from public.expenses actual
    where coalesce(actual.is_recurring, false) = false
      and actual.deleted_at is null
      and actual.date = p.date
      and upper(coalesce(actual.currency, '')) = p.currency
      and lower(trim(coalesce(actual.category, ''))) = lower(trim(coalesce(p.category, '')))
      and abs(actual.amount_cents)::bigint = p.amount_cents
      and coalesce(actual.household_id::text, '') = coalesce(p.household_id::text, '')
      and coalesce(actual.user_id::text, '') = coalesce(p.user_id::text, '')
      and coalesce(actual.split_group_id::text, '') = coalesce(p.split_group_id::text, '')
      and coalesce(actual.account_id::text, '') = coalesce(p.account_id::text, '')
      and lower(trim(coalesce(actual.raw_text, ''))) = lower(trim(coalesce(p.raw_text, '')))
      and lower(coalesce(actual.type::text, 'expense')) = p.type
  )
  -- A slot the occurrence ledger records as paid, skipped or completed is never
  -- projected, whatever the series' excluded_dates and its payment's terms.
  and not exists (
    select 1 from public.recurring_occurrences occurrence
    where occurrence.recurring_id = p.recurring_id
      and occurrence.scheduled_occurrence_date = p.date
      and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
  );
$$;

-- 3. Undo (20261205000000_production_schema_baseline.sql, unchanged since) with
-- its two writes swapped: the ledger row leaves 'confirmed' before the list
-- is rewritten, so the guard above does not keep the undone date. Grants
-- (service_role only) and owner are kept by CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION public.unconfirm_recurring_occurrence_v1(p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
  v_rule jsonb;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  select * into v_occurrence from public.recurring_occurrences where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if not found or v_occurrence.status <> 'confirmed' then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  select * into strict v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  if public.recurring_occurrence_has_settlement_activity_v1(v_actual.id, v_occurrence.split_group_id) then raise exception 'OCCURRENCE_SETTLEMENT_LOCKED'; end if;
  if v_occurrence.split_group_id is not null then
    perform set_config('moneko.settlement_split_write_expense_id', v_actual.id::text, true);
    update public.expenses set split_group_id = null where id = v_actual.id;
    delete from public.expense_split_groups where id = v_occurrence.split_group_id;
    perform set_config('moneko.settlement_split_write_expense_id', '', true);
  end if;
  update public.expenses set deleted_at = clock_timestamp(), deleted_reason = 'recurring_occurrence_unconfirmed' where id = v_actual.id;
  update public.recurring_occurrences set
    status = case when v_occurrence.was_skipped_before_confirmation then 'skipped' else 'pending' end,
    confirmation_source = case when v_occurrence.was_skipped_before_confirmation then 'user' else null end,
    actual_transaction_id = null, split_group_id = null, paid_date = null, amount_cents = null,
    currency = null, confirmed_at = null, confirmed_by_user_id = null, idempotency_key = null,
    request_fingerprint = null where id = v_occurrence.id returning * into v_occurrence;
  if not v_occurrence.was_skipped_before_confirmation then
    v_rule := jsonb_set(v_template.recurrence_rule, '{excluded_dates}',
      coalesce((select jsonb_agg(value) from jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) value where value <> p_scheduled_occurrence_date::text), '[]'::jsonb), true);
    update public.expenses set recurrence_rule = v_rule where id = v_template.id;
  end if;
  delete from public.recurring_transaction_reminders_sent where expense_id = p_recurring_id and occurrence_date = p_scheduled_occurrence_date;
  return jsonb_build_object('occurrence', to_jsonb(v_occurrence), 'restored_projection', not v_occurrence.was_skipped_before_confirmation);
end;
$$;

-- 4. Repair. Only live, manual recurring templates that miss a date the ledger
-- records as confirmed, skipped or completed_no_transaction. Undo moves a slot
-- back to 'pending' (or 'skipped' when it was skipped before), so these
-- statuses mean the slot is recorded now. Dates are written as 'YYYY-MM-DD'
-- like the occurrence commands; existing entries are kept in place and
-- missing ones appended in date order. Payments, ledger rows, splits and
-- amounts are not touched, and updated_at is left as occurrence commands
-- leave it. The write goes through guard_recurring_series_v1 like a skip
-- (nothing but the list changes, so no terms boundary is recorded) and
-- mobile_sync_stamp_revision, so devices pull the corrected rule. Rerunning
-- finds nothing to add. A row the guard refuses (malformed legacy rule) is
-- left unchanged and reported; its projection is already fixed by part 2.
do $$
declare
  v_series_id uuid;
  v_repaired integer := 0;
  v_skipped integer := 0;
begin
  for v_series_id in
    select series.id
    from public.expenses series
    where series.is_recurring is true and series.deleted_at is null
      and jsonb_typeof(series.recurrence_rule) = 'object'
      and coalesce(jsonb_typeof(series.recurrence_rule -> 'excluded_dates'), 'array') = 'array'
      and not public.recurring_series_is_provider_managed_v1(series)
      and exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = series.id
          and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
          and not coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
            ? to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD'))
    order by series.id
  loop
    begin
      update public.expenses series
      set recurrence_rule = jsonb_set(series.recurrence_rule, '{excluded_dates}',
        coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb) || coalesce((
          select jsonb_agg(to_jsonb(to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD'))
            order by occurrence.scheduled_occurrence_date)
          from public.recurring_occurrences occurrence
          where occurrence.recurring_id = series.id
            and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
            and not coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb)
              ? to_char(occurrence.scheduled_occurrence_date, 'YYYY-MM-DD')
        ), '[]'::jsonb), true)
      where series.id = v_series_id
        and series.is_recurring is true and series.deleted_at is null;
      if found then v_repaired := v_repaired + 1; end if;
    exception when others then
      v_skipped := v_skipped + 1;
      raise warning 'recurring excluded_dates repair left series % unchanged: % (%)', v_series_id, sqlerrm, sqlstate;
    end;
  end loop;
  raise notice 'recurring excluded_dates repair: % series repaired, % left unchanged', v_repaired, v_skipped;
end;
$$;
