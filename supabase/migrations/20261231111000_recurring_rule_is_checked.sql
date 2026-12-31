-- A recurring rule is checked where it is stored.
--
-- Nothing refused two rules that can never work: an interval that is not a
-- whole number (every 1.5 months) and an end before the start. The first was
-- never due and, worse, made get_projected_scoped_recurring_expenses_v1 fail
-- with 22P02 for everyone who can see the series: wallets, forecasts and the
-- year in review of a whole Space. The second was saved and never occurred.
--
-- 1. guard_recurring_series_v1 (20261220091000_recurring_excluded_dates_ledger.sql)
--    refuses both with OCCURRENCE_INVALID_INPUT, which every save endpoint
--    answers as a final 400. An update is only refused for the part it changes,
--    so a series stored before this check can still be edited and corrected.
--    Stop and replacement end a series that has not started on the day before
--    its start; they stay allowed.
-- 2. get_projected_scoped_recurring_expenses_v1 (20261222166000_unlinked_
--    payments_hide_one_projected_slot.sql) projects nothing for a stored
--    interval that is not whole, as the next date and the badge already do, and
--    reads every other series. A whole interval too large for the calendar
--    failed the same way and now only has its first date. Stored rules are not
--    rewritten.
--
-- Both bodies are otherwise identical. A later redefinition of the projection
-- must keep its bounded candidate set (pockets-performance.local.mjs).
--
-- Rollback: re-run the two functions from the migrations named above.

begin;
set local lock_timeout = '5s';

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
  v_start date;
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

  -- A rule that can never work is refused: an interval that is not a whole
  -- number from 1 to 1000, and an end before the start. Only a changed part is
  -- looked at, so a series stored before this check can still be edited. Stop
  -- and replacement end a series that has not started the day before its start.
  if new.is_recurring is true and not v_writer then
    begin
      if (tg_op = 'INSERT' or old.is_recurring is not true
          or v_rule -> 'interval' is distinct from v_old -> 'interval')
        and (nullif(v_rule ->> 'interval', '')::numeric not between 1 and 1000
          or nullif(v_rule ->> 'interval', '')::numeric % 1 <> 0) then
        raise exception 'OCCURRENCE_INVALID_INPUT';
      end if;
      v_new_end := nullif(v_rule ->> 'end_date', '')::date;
      if v_new_end is not null then
        v_start := coalesce(nullif(v_rule ->> 'anchor_date', '')::date, new.date);
        if v_new_end < v_start and (tg_op = 'INSERT' or old.is_recurring is not true
            or v_new_end is distinct from nullif(v_old ->> 'end_date', '')::date
            or v_start is distinct from coalesce(nullif(v_old ->> 'anchor_date', '')::date, old.date)) then
          raise exception 'OCCURRENCE_INVALID_INPUT';
        end if;
      end if;
    exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end;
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
      -- A mistyped huge interval is out of range; 100000 is past every range too.
      least(greatest(coalesce(nullif((seg.terms_row).recurrence_rule ->> 'interval', '')::numeric, 1), 1),
        100000)::integer as interval_value,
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
      -- Stored before the guard checked it: never due, as everywhere else.
      and coalesce(nullif((seg.terms_row).recurrence_rule ->> 'interval', '')::numeric % 1, 0) = 0
      and (p_currency is null or upper(coalesce((seg.terms_row).currency, '')) = upper(p_currency))
  ),
  projected as materialized (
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
  ),
  -- Slots still open. One the occurrence ledger records as paid, skipped or
  -- completed is never projected, whatever the series' excluded_dates and its
  -- payment's terms. Identical slots are numbered, so that each payment below
  -- hides one of them.
  open_slots as materialized (
    select p.*, row_number() over (
        partition by p.date, p.currency, lower(trim(coalesce(p.category, ''))), p.amount_cents,
          p.household_id, p.user_id, p.split_group_id, p.account_id, lower(trim(coalesce(p.raw_text, ''))), p.type
        order by p.recurring_id) as slot_number
    from projected p
    where not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p.recurring_id
        and occurrence.scheduled_occurrence_date = p.date
        and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
    )
  ),
  -- Live payments that can match a projected row: the caller's scope (a
  -- projected row has its series' user and Space) within the projected dates,
  -- and not linked to a series: a linked payment pays its own slot only.
  -- The keys are the expressions the match below has always compared.
  payment_candidates as materialized (
    select
      actual.id,
      actual.date,
      upper(coalesce(actual.currency, '')) as currency,
      lower(trim(coalesce(actual.category, ''))) as category_key,
      abs(actual.amount_cents)::bigint as amount_cents,
      coalesce(actual.household_id::text, '') as household_key,
      coalesce(actual.user_id::text, '') as user_key,
      coalesce(actual.split_group_id::text, '') as split_group_key,
      coalesce(actual.account_id::text, '') as account_key,
      lower(trim(coalesce(actual.raw_text, ''))) as raw_text_key,
      lower(coalesce(actual.type::text, 'expense')) as type
    from public.expenses actual
    where coalesce(actual.is_recurring, false) = false
      and actual.deleted_at is null
      and actual.parent_recurring_id is null
      and (
        (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'personal'
          and actual.user_id = p_user_id and actual.household_id is null)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'portfolio'
          and actual.user_id = p_user_id and actual.household_id = p_household_id)
        or (lower(coalesce(nullif(trim(p_scope), ''), 'personal')) = 'household'
          and actual.household_id = p_household_id)
      )
      and actual.date >= (select min(span.date) from projected span)
      and actual.date <= (select max(span.date) from projected span)
  ),
  -- An unlinked payment with a slot's terms hides one such slot. The ledger is
  -- probed per matching payment (a scalar subquery keeps the index lookup under
  -- every plan), not joined for the whole scope.
  hidden_slots as materialized (
    select p.id
    from open_slots p
    join payment_candidates actual on actual.date = p.date
      and actual.currency = p.currency
      and actual.category_key = lower(trim(coalesce(p.category, '')))
      and actual.amount_cents = p.amount_cents
      and actual.household_key = coalesce(p.household_id::text, '')
      and actual.user_key = coalesce(p.user_id::text, '')
      and actual.split_group_key = coalesce(p.split_group_id::text, '')
      and actual.account_key = coalesce(p.account_id::text, '')
      and actual.raw_text_key = lower(trim(coalesce(p.raw_text, '')))
      and actual.type = p.type
    group by p.id, p.slot_number
    having count(*) filter (where (
      select linked.id from public.recurring_occurrences linked
      where linked.actual_transaction_id = actual.id) is null) >= p.slot_number
  )
  select p.id, p.recurring_id, p.date, p.amount_cents, p.currency, p.category,
    p.household_id, p.user_id, p.split_group_id, p.raw_text, p.created_at,
    p.updated_at, p.type, p.is_recurring, p.account_id
  from open_slots p
  where not exists (select 1 from hidden_slots hidden where hidden.id = p.id);
$$;

commit;
