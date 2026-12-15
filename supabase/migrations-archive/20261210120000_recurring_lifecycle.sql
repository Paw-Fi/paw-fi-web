-- Recurring lifecycle: occurrence-count limits, nonfinancial recurring
-- reminders, financial/reminder conversion with dated historical terms, Stop,
-- atomic schedule replacement and protection of recorded history.
--
-- Starting point: the production schema before the recurring1 branch.
-- Every function below is a complete, explicit definition.
--
-- Rule keys owned by the server (clients may echo them, never change them):
--   occurrence_count  integer; end_date is always derived from it
--   is_reminder       true for nonfinancial reminders (amount 0, no wallet/split)
--   stopped_at        set by Stop or replacement; schedule becomes immutable
--   has_dated_terms   set when a conversion recorded historical terms
--   replaces_series_id set on a replacement series
-- Older clients rebuild recurrence_rule from the keys they know, so a key that
-- is absent from an update keeps its stored value. Newer clients clear an
-- occurrence limit with an explicit JSON null.

-- Fail fast instead of queueing behind long transactions on expenses or
-- recurring_occurrences; rerun the migration if it times out.
set lock_timeout = '10s';

-- 1. Occurrence ledger: completed reminders carry no financial fields. --------

alter table public.recurring_occurrences
  add column completion_date date,
  add column completion_notes text;

alter table public.recurring_occurrences
  drop constraint recurring_occurrences_status_check,
  add constraint recurring_occurrences_status_check check (
    status in ('pending', 'confirmed', 'skipped', 'completed_no_transaction')
  ) not valid,
  add constraint recurring_occurrences_completion_shape_check check (
    case when status = 'completed_no_transaction' then
      actual_transaction_id is null and split_group_id is null and paid_date is null
      and amount_cents is null and currency is null and confirmed_at is not null
      and completion_date is not null and completion_notes is not null
      and char_length(completion_notes) <= 4000
    else completion_date is null and completion_notes is null end
  ) not valid;

alter table public.recurring_occurrences validate constraint recurring_occurrences_status_check;
alter table public.recurring_occurrences validate constraint recurring_occurrences_completion_shape_check;

-- 2. Terms that applied to a series through a date. A conversion records the
-- previous terms through the last slot that was already due, so historical
-- obligations keep their original type, amount, currency, category and wallet.

create table public.recurring_series_terms (
  series_id uuid not null references public.expenses(id) on delete cascade,
  through_date date not null,
  terms jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (series_id, through_date)
);

alter table public.recurring_series_terms enable row level security;
revoke all on public.recurring_series_terms from public, anon, authenticated, service_role;
grant select on public.recurring_series_terms to authenticated, service_role;
-- Historical terms are exactly as visible as the series row itself.
create policy recurring_series_terms_follow_series
  on public.recurring_series_terms for select to authenticated
  using (exists (
    select 1 from public.expenses series where series.id = recurring_series_terms.series_id
  ));

-- 3. Receipts make reminder commands safe to retry: a delayed retry returns the
-- recorded outcome instead of re-applying an operation a later command undid.

create table public.recurring_reminder_receipts (
  recurring_id uuid not null references public.expenses(id) on delete cascade,
  request_id text not null,
  actor_id uuid references auth.users(id) on delete set null,
  fingerprint text not null,
  outcome jsonb not null,
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (recurring_id, request_id)
);

alter table public.recurring_reminder_receipts enable row level security;
revoke all on public.recurring_reminder_receipts from public, anon, authenticated, service_role;
create index recurring_reminder_receipts_actor_idx
  on public.recurring_reminder_receipts (actor_id) where actor_id is not null;


-- 4. Calendar and series helpers. ---------------------------------------------

-- Date of the Nth scheduled slot. Matches project_recurring_occurrence_dates_v1
-- (month/year slots clamp the anchor day; biweekly ignores the interval).
-- Like the production enumerators, any other frequency (semi_monthly, custom)
-- has a single slot on the anchor date.
create function public.recurring_final_slot_date_v1(
  p_anchor date, p_frequency text, p_interval integer, p_ordinal integer
) returns date
language plpgsql immutable set search_path = ''
as $$
declare
  v_frequency text := lower(coalesce(nullif(btrim(p_frequency), ''), 'monthly'));
  v_interval bigint := greatest(coalesce(p_interval, 1), 1);
  v_steps bigint;
  v_month date;
  v_result date;
begin
  if p_anchor is null or p_ordinal is null or p_ordinal < 1 then return null; end if;
  v_steps := p_ordinal - 1;
  case v_frequency
    when 'daily' then v_result := p_anchor + (v_steps * v_interval)::integer;
    when 'weekly' then v_result := p_anchor + (v_steps * v_interval * 7)::integer;
    when 'biweekly' then v_result := p_anchor + (v_steps * 14)::integer;
    when 'monthly', 'yearly' then
      v_month := (date_trunc('month', p_anchor) + make_interval(
        months => (v_steps * v_interval * case when v_frequency = 'yearly' then 12 else 1 end)::integer
      ))::date;
      v_result := public.make_clamped_calendar_date_v1(
        extract(year from v_month)::integer, extract(month from v_month)::integer,
        extract(day from p_anchor)::integer);
    else
      v_result := case when p_ordinal = 1 then p_anchor end;
  end case;
  return case when v_result <= date '9999-12-31' then v_result end;
exception when datetime_field_overflow or numeric_value_out_of_range or invalid_datetime_format then
  return null;
end;
$$;

-- Number of scheduled slots on or before p_reference (0 before the anchor).
create function public.recurring_calendar_ordinal_v1(
  p_anchor date, p_frequency text, p_interval integer, p_reference date
) returns integer
language plpgsql immutable set search_path = ''
as $$
declare
  v_frequency text := lower(coalesce(nullif(btrim(p_frequency), ''), 'monthly'));
  v_interval integer := greatest(coalesce(p_interval, 1), 1);
  v_step integer;
  v_ordinal integer;
begin
  if p_anchor is null or p_reference is null or p_reference < p_anchor then return 0; end if;
  case v_frequency
    when 'daily' then v_step := v_interval;
    when 'weekly' then v_step := 7 * v_interval;
    when 'biweekly' then v_step := 14;
    when 'monthly', 'yearly' then
      v_ordinal := 1 + (
        (extract(year from p_reference)::integer - extract(year from p_anchor)::integer) * 12
        + extract(month from p_reference)::integer - extract(month from p_anchor)::integer
      ) / (v_interval * case when v_frequency = 'yearly' then 12 else 1 end);
      if public.recurring_final_slot_date_v1(p_anchor, v_frequency, v_interval, v_ordinal) > p_reference then
        v_ordinal := v_ordinal - 1;
      end if;
      return v_ordinal;
    else return 1;
  end case;
  return (p_reference - p_anchor) / v_step + 1;
end;
$$;

-- Bank- or provider-generated series follow their provider's reconciliation.
create function public.recurring_series_is_provider_managed_v1(p_series public.expenses)
returns boolean
language sql immutable set search_path = ''
as $$
  select p_series.provider is not null or p_series.bank_account_id is not null
    or coalesce(p_series.provider_fields ->> 'source', '')
      in ('plaid_recurring_template', 'bank_recurring_template')
    or coalesce(p_series.idempotency_key, '') like 'bank-recurring:%';
$$;

-- Latest calendar date whose occurrence is due for the series owner. A slot is
-- due once the owner's local wall clock reaches its date and due time.
create function public.recurring_owner_due_cutoff_v1(p_owner uuid, p_rule jsonb)
returns date
language plpgsql volatile set search_path = ''
as $$
declare
  v_wall timestamp := public.recurring_recipient_wall_now_v1(p_owner, clock_timestamp());
  v_due time := time '00:00';
begin
  begin
    v_due := coalesce(nullif(p_rule ->> 'due_time', '')::time, time '00:00');
  exception when invalid_datetime_format or datetime_field_overflow then
    v_due := time '00:00';
  end;
  return v_wall::date - case when v_wall::time < v_due then 1 else 0 end;
end;
$$;

-- Latest scheduled slot that has a confirmed payment, completed reminder or
-- live linked actual. Skips carry no obligation and are not counted.
create function public.recurring_series_recorded_through_v1(p_series_id uuid)
returns date
language sql stable set search_path = ''
as $$
  select max(day) from (
    select occurrence.scheduled_occurrence_date as day
    from public.recurring_occurrences occurrence
    where occurrence.recurring_id = p_series_id
      and occurrence.status in ('confirmed', 'completed_no_transaction')
    union all
    select coalesce(actual.scheduled_occurrence_date, actual.date)
    from public.expenses actual
    where actual.parent_recurring_id = p_series_id and actual.id <> p_series_id
      and actual.deleted_at is null
  ) recorded;
$$;

-- A series has history once any slot is due or any ledger/actual row exists
-- (including tombstoned actuals), so deletion could remove an obligation.
create function public.recurring_series_has_history_v1(p_series public.expenses)
returns boolean
language sql volatile set search_path = ''
as $$
  select exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_series.id
    ) or exists (
      select 1 from public.expenses actual
      where actual.parent_recurring_id = p_series.id and actual.id <> p_series.id
    ) or public.recurring_previous_occurrence_on_or_before_v1(
      p_series.recurrence_rule,
      public.recurring_owner_due_cutoff_v1(p_series.user_id, p_series.recurrence_rule)
    ) is not null;
$$;

-- The series row as it applied to one slot. Only rows with dated terms differ.
-- The result is for reading terms; it must never be written back.
create function public.recurring_slot_terms_v1(p_series public.expenses, p_date date)
returns public.expenses
language sql stable set search_path = ''
as $$
  select case when p_series.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb then coalesce((
    select jsonb_populate_record(p_series, terms.terms)
    from public.recurring_series_terms terms
    where terms.series_id = p_series.id and terms.through_date >= p_date
    order by terms.through_date
    limit 1
  ), p_series) else p_series end;
$$;

create function public.recurring_slot_is_historical_v1(p_series public.expenses, p_date date)
returns boolean
language sql stable set search_path = ''
as $$
  select p_series.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb and exists (
    select 1 from public.recurring_series_terms terms
    where terms.series_id = p_series.id and terms.through_date >= p_date
  );
$$;

revoke all on function public.recurring_final_slot_date_v1(date, text, integer, integer) from public, anon;
revoke all on function public.recurring_calendar_ordinal_v1(date, text, integer, date) from public, anon;
grant execute on function public.recurring_final_slot_date_v1(date, text, integer, integer) to authenticated, service_role;
grant execute on function public.recurring_calendar_ordinal_v1(date, text, integer, date) to authenticated, service_role;
revoke all on function public.recurring_series_is_provider_managed_v1(public.expenses) from public, anon;
grant execute on function public.recurring_series_is_provider_managed_v1(public.expenses) to authenticated, service_role;
revoke all on function public.recurring_owner_due_cutoff_v1(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.recurring_series_recorded_through_v1(uuid) from public, anon, authenticated;
revoke all on function public.recurring_series_has_history_v1(public.expenses) from public, anon, authenticated;
revoke all on function public.recurring_slot_terms_v1(public.expenses, date) from public, anon;
revoke all on function public.recurring_slot_is_historical_v1(public.expenses, date) from public, anon;
grant execute on function public.recurring_slot_terms_v1(public.expenses, date) to authenticated, service_role;
grant execute on function public.recurring_slot_is_historical_v1(public.expenses, date) to authenticated, service_role;

-- 5. One guard for every writer of a recurring series row. --------------------
-- Lifecycle functions set moneko.recurring_series_writer to the series ID for
-- the single statement that sets server-owned keys.
create function public.guard_recurring_series_v1()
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

  -- Conversion applies from the server's due cutoff onward. Slots already due
  -- keep the previous terms, recorded once per new boundary.
  if tg_op = 'UPDATE' and old.is_recurring is true and v_is_reminder <> v_was_reminder then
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

create trigger guard_recurring_series_insert
before insert on public.expenses
for each row when (new.is_recurring is true)
execute function public.guard_recurring_series_v1();

create trigger guard_recurring_series_update
before update on public.expenses
for each row when (old.is_recurring is true or new.is_recurring is true)
execute function public.guard_recurring_series_v1();

-- 6. Stop and replacement. ----------------------------------------------------

-- End of the retained schedule: the latest due or recorded slot.
create function public.recurring_retained_through_v1(p_series public.expenses)
returns date
language sql volatile set search_path = ''
as $$
  select greatest(
    public.recurring_previous_occurrence_on_or_before_v1(
      p_series.recurrence_rule,
      public.recurring_owner_due_cutoff_v1(p_series.user_id, p_series.recurrence_rule)),
    public.recurring_series_recorded_through_v1(p_series.id));
$$;
revoke all on function public.recurring_retained_through_v1(public.expenses) from public, anon, authenticated;

create function public.stop_recurring_series_v1(p_actor_user_id uuid, p_recurring_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_rule jsonb;
  v_end date;
  v_anchor date;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  v_rule := v_template.recurrence_rule;
  if v_rule is null or public.recurring_series_is_provider_managed_v1(v_template) then
    raise exception 'OCCURRENCE_STOP_NOT_ELIGIBLE';
  end if;
  if v_rule ? 'stopped_at' then
    return jsonb_build_object('stopped', true, 'recurrence_rule', v_rule, 'updated_at', v_template.updated_at);
  end if;

  v_anchor := nullif(v_rule ->> 'anchor_date', '')::date;
  v_end := coalesce(public.recurring_retained_through_v1(v_template), v_anchor - 1,
    public.recurring_owner_due_cutoff_v1(v_template.user_id, v_rule));
  v_end := least(v_end, nullif(v_rule ->> 'end_date', '')::date);

  perform set_config('moneko.recurring_series_writer', p_recurring_id::text, true);
  update public.expenses
  set recurrence_rule = v_rule || jsonb_build_object('end_date', v_end, 'stopped_at', clock_timestamp()),
      updated_at = clock_timestamp()
  where id = p_recurring_id
  returning * into v_template;
  perform set_config('moneko.recurring_series_writer', '', true);

  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text and payload ->> 'occurrence_date' > v_end::text;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date > v_end;

  return jsonb_build_object('stopped', true, 'recurrence_rule', v_template.recurrence_rule,
    'updated_at', v_template.updated_at);
end;
$$;

-- Remaining slots of a count-limited series: the limit minus every slot that is
-- already due, minus later slots already recorded or skipped early.
create function public.recurring_replacement_budget_v1(p_series public.expenses)
returns table (first_start_date date, retained_through date, remaining_count integer)
language plpgsql volatile set search_path = ''
as $$
declare
  v_rule jsonb := p_series.recurrence_rule;
  v_anchor date := nullif(v_rule ->> 'anchor_date', '')::date;
  v_cutoff date := public.recurring_owner_due_cutoff_v1(p_series.user_id, v_rule);
  v_due_through date := least(v_cutoff, nullif(v_rule ->> 'end_date', '')::date);
  v_consumed integer;
begin
  retained_through := public.recurring_retained_through_v1(p_series);
  first_start_date := greatest(v_cutoff, coalesce(retained_through, v_cutoff)) + 1;
  if v_rule ? 'occurrence_count' then
    select count(distinct day)::integer into v_consumed
    from (
      select occurrence.scheduled_occurrence_date as day from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_series.id
        and (occurrence.status <> 'pending' or occurrence.was_skipped_before_confirmation)
      union all
      select coalesce(actual.scheduled_occurrence_date, actual.date) from public.expenses actual
      where actual.parent_recurring_id = p_series.id and actual.id <> p_series.id and actual.deleted_at is null
      union all
      select excluded.value::date
      from jsonb_array_elements_text(case when jsonb_typeof(v_rule -> 'excluded_dates') = 'array'
        then v_rule -> 'excluded_dates' else '[]'::jsonb end) excluded(value)
    ) consumed
    where day > v_due_through and public.recurring_occurrence_is_scheduled_v1(v_rule, day);
    remaining_count := greatest(0, (v_rule ->> 'occurrence_count')::integer
      - public.recurring_calendar_ordinal_v1(v_anchor, v_rule ->> 'frequency',
          nullif(v_rule ->> 'interval', '')::integer, v_due_through)
      - coalesce(v_consumed, 0));
  end if;
  return next;
end;
$$;
revoke all on function public.recurring_replacement_budget_v1(public.expenses) from public, anon, authenticated;

create function public.get_recurring_replacement_budget_v1(p_actor_user_id uuid, p_recurring_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_budget record;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  select * into v_budget from public.recurring_replacement_budget_v1(v_template);
  return jsonb_build_object('first_start_date', v_budget.first_start_date,
    'remaining_count', v_budget.remaining_count,
    'occurrence_limited', v_template.recurrence_rule ? 'occurrence_count');
end;
$$;

-- Ends the original series at its retained history and creates the client-
-- identified replacement in one transaction. Count-limited series hand over
-- their unused slots unless the user deliberately sets a new positive limit.
create function public.replace_recurring_schedule_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_replacement_id uuid, p_start_date date,
  p_frequency text, p_interval integer, p_occurrence_count integer default null,
  p_expected_remaining_count integer default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_old public.expenses%rowtype;
  v_new public.expenses%rowtype;
  v_rule jsonb;
  v_budget record;
  v_count integer;
  v_end date;
  v_old_end date;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_replacement_id is null or p_start_date is null or p_start_date > date '9999-12-31'
    or p_frequency is null or p_frequency not in ('daily', 'weekly', 'biweekly', 'monthly', 'yearly')
    or p_interval is null or p_interval < 1 or p_interval > 1000
    or p_occurrence_count < 1 or p_occurrence_count > 10000 or p_expected_remaining_count < 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;

  v_old := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  select * into v_new from public.expenses where id = p_replacement_id;
  if found then
    if v_new.recurrence_rule ->> 'replaces_series_id' = p_recurring_id::text and v_new.deleted_at is null then
      return jsonb_build_object('replaced_series_id', p_recurring_id, 'replacement_series_id', v_new.id,
        'replacement_occurrence_count', (v_new.recurrence_rule ->> 'occurrence_count')::integer,
        'replacement_end_date', v_new.recurrence_rule ->> 'end_date', 'duplicate', true);
    end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;

  v_rule := v_old.recurrence_rule;
  if v_rule is null or v_rule ? 'stopped_at' or v_old.split_group_id is not null
    or public.recurring_series_is_provider_managed_v1(v_old)
    or (v_rule -> 'is_reminder' is distinct from 'true'::jsonb and v_old.amount_cents <= 0) then
    raise exception 'OCCURRENCE_REPLACEMENT_NOT_ELIGIBLE';
  end if;

  select * into v_budget from public.recurring_replacement_budget_v1(v_old);
  if p_start_date < v_budget.first_start_date then
    raise exception 'OCCURRENCE_REPLACEMENT_START_CONFLICT';
  end if;
  if v_rule ? 'occurrence_count' then
    if p_occurrence_count is null and p_expected_remaining_count is not null
      and p_expected_remaining_count <> v_budget.remaining_count then
      raise exception 'OCCURRENCE_REPLACEMENT_COUNT_CHANGED';
    end if;
    v_count := coalesce(p_occurrence_count, v_budget.remaining_count);
    if v_count < 1 then raise exception 'OCCURRENCE_REPLACEMENT_COUNT_REQUIRED'; end if;
  else
    if p_occurrence_count is not null or p_expected_remaining_count is not null then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end if;
    v_end := nullif(v_rule ->> 'end_date', '')::date;
    if p_start_date > v_end then raise exception 'OCCURRENCE_REPLACEMENT_START_CONFLICT'; end if;
  end if;

  v_old_end := least(coalesce(v_budget.retained_through,
    nullif(v_rule ->> 'anchor_date', '')::date - 1), nullif(v_rule ->> 'end_date', '')::date);
  perform set_config('moneko.recurring_series_writer', p_recurring_id::text, true);
  update public.expenses
  set recurrence_rule = v_rule || jsonb_build_object('end_date', v_old_end, 'stopped_at', clock_timestamp()),
      updated_at = clock_timestamp()
  where id = p_recurring_id;

  perform set_config('moneko.recurring_series_writer', p_replacement_id::text, true);
  insert into public.expenses
  select (jsonb_populate_record(null::public.expenses,
    (to_jsonb(v_old) - 'idempotency_key' - 'wallet_capture_idempotency_key' - 'wallet_capture_id'
      - 'import_request_key') || jsonb_build_object(
      'id', p_replacement_id, 'date', p_start_date,
      'recurrence_rule', (v_rule - 'excluded_dates' - 'end_date' - 'occurrence_count' - 'stopped_at'
          - 'has_dated_terms' - 'effective_terms' - 'provider_hint')
        || jsonb_build_object('anchor_date', p_start_date, 'frequency', p_frequency,
          'interval', p_interval, 'replaces_series_id', p_recurring_id)
        || case when v_count is not null then jsonb_build_object('occurrence_count', v_count)
             when v_end is not null then jsonb_build_object('end_date', v_end)
             else '{}'::jsonb end,
      'idempotency_key', null, 'parent_recurring_id', null, 'scheduled_occurrence_date', null,
      'split_group_id', null, 'recurring_confirmed_at', null, 'recurring_confirmation_source', null,
      'deleted_at', null, 'deleted_reason', null,
      'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*
  returning * into v_new;
  perform set_config('moneko.recurring_series_writer', '', true);

  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text and payload ->> 'occurrence_date' > v_old_end::text;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date > v_old_end;

  return jsonb_build_object('replaced_series_id', p_recurring_id, 'replacement_series_id', v_new.id,
    'replaced_end_date', v_old_end, 'remaining_occurrence_count', v_budget.remaining_count,
    'replacement_occurrence_count', v_count, 'replacement_end_date', v_new.recurrence_rule ->> 'end_date',
    'duplicate', false);
end;
$$;

-- 7. Reminder occurrences. ----------------------------------------------------

create function public.recurring_reminder_receipt_replay_v1(
  p_recurring_id uuid, p_request_id text, p_actor_user_id uuid, p_fingerprint text
) returns jsonb
language plpgsql stable set search_path = ''
as $$
declare
  v_receipt public.recurring_reminder_receipts%rowtype;
begin
  select * into v_receipt from public.recurring_reminder_receipts
  where recurring_id = p_recurring_id and request_id = p_request_id;
  if not found then return null; end if;
  if v_receipt.actor_id is distinct from p_actor_user_id or v_receipt.fingerprint <> p_fingerprint then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  return v_receipt.outcome || jsonb_build_object('duplicate', true);
end;
$$;
revoke all on function public.recurring_reminder_receipt_replay_v1(uuid, text, uuid, text) from public, anon, authenticated;

-- Completing a reminder records the occurrence without any transaction. The
-- same due/next-occurrence window as a financial confirmation applies.
create function public.complete_recurring_reminder_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date,
  p_completion_date date, p_notes text, p_request_id text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_notes text := coalesce(p_notes, '');
  v_fingerprint text;
  v_replay jsonb;
  v_wall timestamp;
  v_next date;
  v_is_next boolean;
  v_outcome jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_recurring_id is null or p_scheduled_occurrence_date is null or p_completion_date is null
    or nullif(btrim(p_request_id), '') is null or char_length(p_request_id) > 128
    or char_length(v_notes) > 4000 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  v_fingerprint := md5(jsonb_build_array('complete', p_scheduled_occurrence_date, p_completion_date, v_notes)::text);
  v_replay := public.recurring_reminder_receipt_replay_v1(p_recurring_id, p_request_id, p_actor_user_id, v_fingerprint);
  if v_replay is not null then return v_replay; end if;

  v_terms := public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date);
  if v_terms.recurrence_rule -> 'is_reminder' is distinct from 'true'::jsonb then
    raise exception 'OCCURRENCE_NOT_A_REMINDER';
  end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, p_scheduled_occurrence_date) then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if found and v_occurrence.status in ('confirmed', 'completed_no_transaction') then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;

  v_wall := public.recurring_user_wall_now_v1(p_actor_user_id);
  v_next := public.recurring_next_available_occurrence_v1(p_recurring_id, v_template.recurrence_rule, v_wall::date);
  v_is_next := p_scheduled_occurrence_date > v_wall::date and p_scheduled_occurrence_date = v_next
    and not exists (
      select 1 from public.recurring_occurrences other
      where other.recurring_id = p_recurring_id and other.scheduled_occurrence_date > v_wall::date
        and other.scheduled_occurrence_date <> p_scheduled_occurrence_date
        and other.status in ('confirmed', 'completed_no_transaction'));
  if public.recurring_occurrence_confirmation_opens_at_v1(v_terms.recurrence_rule, p_scheduled_occurrence_date) > v_wall
    and not v_is_next then
    raise exception 'OCCURRENCE_NOT_DUE';
  end if;
  if p_completion_date > v_wall::date then raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE'; end if;

  insert into public.recurring_occurrences (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, confirmed_at,
    confirmed_by_user_id, completion_date, completion_notes
  ) values (p_recurring_id, p_scheduled_occurrence_date, 'completed_no_transaction', 'user',
    clock_timestamp(), p_actor_user_id, p_completion_date, v_notes)
  on conflict (recurring_id, scheduled_occurrence_date) do update set
    status = excluded.status, confirmation_source = excluded.confirmation_source,
    confirmed_at = excluded.confirmed_at, confirmed_by_user_id = excluded.confirmed_by_user_id,
    completion_date = excluded.completion_date, completion_notes = excluded.completion_notes,
    actual_transaction_id = null, split_group_id = null, paid_date = null, amount_cents = null,
    currency = null, idempotency_key = null, request_fingerprint = null,
    was_skipped_before_confirmation = recurring_occurrences.was_skipped_before_confirmation
      or recurring_occurrences.status = 'skipped'
  returning * into v_occurrence;

  update public.expenses
  set recurrence_rule = jsonb_set(recurrence_rule, '{excluded_dates}', (
    select coalesce(jsonb_agg(value order by value), '[]'::jsonb) from (
      select jsonb_array_elements_text(coalesce(recurrence_rule -> 'excluded_dates', '[]'::jsonb)) value
      union select p_scheduled_occurrence_date::text) dates), true)
  where id = p_recurring_id;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date = p_scheduled_occurrence_date;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text
    and payload ->> 'occurrence_date' = p_scheduled_occurrence_date::text;

  v_outcome := jsonb_build_object('occurrence', to_jsonb(v_occurrence), 'duplicate', false);
  insert into public.recurring_reminder_receipts (recurring_id, request_id, actor_id, fingerprint, outcome)
  values (p_recurring_id, p_request_id, p_actor_user_id, v_fingerprint, v_outcome - 'duplicate');
  return v_outcome;
end;
$$;

-- Edits or undoes a completed reminder. The expected updated_at prevents a
-- delayed command from overwriting a newer completion.
create function public.revise_recurring_reminder_completion_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date,
  p_expected_updated_at timestamptz, p_undo boolean, p_completion_date date,
  p_notes text, p_request_id text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_notes text := coalesce(p_notes, '');
  v_fingerprint text;
  v_replay jsonb;
  v_outcome jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_recurring_id is null or p_scheduled_occurrence_date is null or p_expected_updated_at is null
    or p_undo is null or (not p_undo and p_completion_date is null)
    or nullif(btrim(p_request_id), '') is null or char_length(p_request_id) > 128
    or char_length(v_notes) > 4000 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  v_fingerprint := md5(jsonb_build_array(case when p_undo then 'undo' else 'edit' end,
    p_scheduled_occurrence_date, p_expected_updated_at, p_completion_date, v_notes)::text);
  v_replay := public.recurring_reminder_receipt_replay_v1(p_recurring_id, p_request_id, p_actor_user_id, v_fingerprint);
  if v_replay is not null then return v_replay; end if;

  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  -- Browsers carry millisecond timestamps; compare the revision at that precision.
  if not found or v_occurrence.status <> 'completed_no_transaction'
    or date_trunc('milliseconds', v_occurrence.updated_at)
      is distinct from date_trunc('milliseconds', p_expected_updated_at) then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  if not p_undo and p_completion_date > public.recurring_user_wall_now_v1(p_actor_user_id)::date then
    raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE';
  end if;

  if p_undo then
    update public.recurring_occurrences
    set status = case when was_skipped_before_confirmation then 'skipped' else 'pending' end,
        completion_date = null, completion_notes = null, confirmed_at = null,
        confirmed_by_user_id = case when was_skipped_before_confirmation then confirmed_by_user_id end,
        confirmation_source = case when was_skipped_before_confirmation then confirmation_source end
    where id = v_occurrence.id
    returning * into v_occurrence;
    if v_occurrence.status = 'pending' then
      update public.expenses
      set recurrence_rule = jsonb_set(recurrence_rule, '{excluded_dates}',
        coalesce(recurrence_rule -> 'excluded_dates', '[]'::jsonb) - p_scheduled_occurrence_date::text, true)
      where id = p_recurring_id;
    end if;
  else
    update public.recurring_occurrences
    set completion_date = p_completion_date, completion_notes = v_notes
    where id = v_occurrence.id
    returning * into v_occurrence;
  end if;

  v_outcome := jsonb_build_object('occurrence', to_jsonb(v_occurrence), 'duplicate', false);
  insert into public.recurring_reminder_receipts (recurring_id, request_id, actor_id, fingerprint, outcome)
  values (p_recurring_id, p_request_id, p_actor_user_id, v_fingerprint, v_outcome - 'duplicate');
  return v_outcome;
end;
$$;

-- 8. Existing occurrence commands, now type- and history-aware. ---------------

-- Same as production, plus: Space members may skip only schedules they may
-- manage, and a completed reminder cannot be overwritten by a skip.
create or replace function public.skip_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  if v_template.recurrence_rule is null then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, p_scheduled_occurrence_date) then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  if exists (
    select 1 from public.recurring_occurrences
    where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date
      and status in ('confirmed', 'completed_no_transaction')
  ) then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status,
    confirmation_source, confirmed_by_user_id, was_skipped_before_confirmation)
  values (p_recurring_id, p_scheduled_occurrence_date, 'skipped', 'user', p_actor_user_id, true)
  on conflict (recurring_id, scheduled_occurrence_date) do update set status = 'skipped',
    confirmation_source = 'user', actual_transaction_id = null, paid_date = null, amount_cents = null,
    confirmed_at = null, confirmed_by_user_id = excluded.confirmed_by_user_id,
    was_skipped_before_confirmation = true;
  update public.expenses set recurrence_rule = jsonb_set(v_template.recurrence_rule, '{excluded_dates}',
    (select jsonb_agg(value order by value) from (
      select jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) value
      union select p_scheduled_occurrence_date::text) dates), true)
  where id = p_recurring_id;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date = p_scheduled_occurrence_date;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text
    and payload ->> 'occurrence_date' = p_scheduled_occurrence_date::text;
  return jsonb_build_object('skipped', true);
end;
$$;

-- Same as production, plus: the slot's own terms (which may predate a
-- conversion) supply currency, category, wallet scope and type; reminder slots
-- and completed reminders are rejected; a historical slot requires the caller
-- to prove it saw those terms (p_expected_terms) or to post them unchanged.
drop function public.confirm_recurring_occurrence_v1(
  uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, uuid, text);

create function public.confirm_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date,
  p_amount_cents bigint, p_account_id uuid, p_merchant text, p_description text,
  p_custom_splits jsonb default null, p_payer_user_id uuid default null,
  p_update_future_amount boolean default false, p_client_record_id uuid default null,
  p_idempotency_key text default null, p_expected_terms jsonb default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
  v_account record;
  v_split_group_id uuid;
  v_fingerprint text;
  v_rule jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_split_type text;
  v_member_count integer;
  v_remainder bigint;
  v_user_wall_now timestamp;
  v_next_available_occurrence date;
  v_is_next_preconfirmation boolean := false;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null
    or p_paid_date is null or p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  if p_merchant is not null and char_length(btrim(p_merchant)) > 255 then raise exception 'OCCURRENCE_INVALID_MERCHANT'; end if;

  select * into v_template from public.expenses where id = p_recurring_id and deleted_at is null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if v_template.is_recurring is not true or v_template.recurrence_rule is null then
    raise exception 'OCCURRENCE_NOT_MANUALLY_CONFIRMABLE';
  end if;
  if v_template.household_id is null then
    if v_template.user_id is distinct from p_actor_user_id then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  elsif not public.is_member_of_household(v_template.household_id, p_actor_user_id)
    or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text is distinct from 'full') then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, p_scheduled_occurrence_date) then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  v_terms := public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date);
  if v_terms.recurrence_rule -> 'is_reminder' = 'true'::jsonb then
    raise exception 'OCCURRENCE_NOT_FINANCIAL';
  end if;

  v_user_wall_now := public.recurring_user_wall_now_v1(p_actor_user_id);
  v_next_available_occurrence := public.recurring_next_available_occurrence_v1(
    p_recurring_id, v_template.recurrence_rule, v_user_wall_now::date);
  v_is_next_preconfirmation :=
    p_scheduled_occurrence_date > v_user_wall_now::date
    and (
      p_scheduled_occurrence_date = v_next_available_occurrence
      or exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = p_recurring_id
          and occurrence.scheduled_occurrence_date = p_scheduled_occurrence_date
          and occurrence.status = 'confirmed')
    )
    and not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_recurring_id
        and occurrence.scheduled_occurrence_date > v_user_wall_now::date
        and occurrence.scheduled_occurrence_date <> p_scheduled_occurrence_date
        and occurrence.status in ('confirmed', 'completed_no_transaction'));
  if p_paid_date > v_user_wall_now::date and not v_is_next_preconfirmation then
    raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE';
  end if;
  if public.recurring_occurrence_confirmation_opens_at_v1(v_terms.recurrence_rule, p_scheduled_occurrence_date) > v_user_wall_now
    and not v_is_next_preconfirmation then
    raise exception 'OCCURRENCE_NOT_DUE';
  end if;

  if v_template.provider_fields ->> 'source' = 'plaid_recurring_template' then
    perform public.reconcile_bank_recurring_occurrences_v1(v_template.user_id, array[p_recurring_id], null);
  end if;
  v_fingerprint := md5(jsonb_build_object('paid_date', p_paid_date, 'amount_cents', p_amount_cents,
    'account_id', p_account_id, 'merchant', nullif(btrim(p_merchant), ''), 'description', coalesce(p_description, ''),
    'payer_user_id', p_payer_user_id, 'custom_splits', coalesce(p_custom_splits, 'null'::jsonb))::text);
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if found and v_occurrence.status = 'confirmed' then
    if v_occurrence.request_fingerprint = v_fingerprint or v_occurrence.confirmation_source = 'system' then
      select * into strict v_actual from public.expenses where id = v_occurrence.actual_transaction_id;
      return jsonb_build_object('duplicate', true, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
    end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  if found and v_occurrence.status = 'completed_no_transaction' then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;

  if public.recurring_slot_is_historical_v1(v_template, p_scheduled_occurrence_date) then
    if p_update_future_amount then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
    if p_expected_terms is not null then
      if (p_expected_terms ->> 'amount_cents')::bigint is distinct from v_terms.amount_cents
        or upper(p_expected_terms ->> 'currency') is distinct from upper(v_terms.currency)
        or nullif(p_expected_terms ->> 'account_id', '')::uuid is distinct from v_terms.account_id then
        raise exception 'OCCURRENCE_HISTORICAL_TERMS_CHANGED';
      end if;
    elsif p_amount_cents is distinct from v_terms.amount_cents or p_account_id is distinct from v_terms.account_id then
      -- An older client shows current template terms for this historical slot.
      raise exception 'OCCURRENCE_HISTORICAL_TERMS_REQUIRED';
    end if;
  end if;

  if p_account_id is not null then
    select * into v_account from public.accounts where id = p_account_id for key share;
    if not found or v_account.is_archived or upper(v_account.currency) <> upper(v_terms.currency)
      or (v_template.household_id is null and (v_account.user_id is distinct from p_actor_user_id or v_account.household_id is not null))
      or (v_template.household_id is not null and v_account.household_id is distinct from v_template.household_id) then
      raise exception 'OCCURRENCE_ACCOUNT_SCOPE_MISMATCH';
    end if;
  end if;

  insert into public.expenses
  select (jsonb_populate_record(null::public.expenses,
    (to_jsonb(v_terms) - 'id' - 'idempotency_key' - 'wallet_capture_idempotency_key' - 'wallet_capture_id') ||
    jsonb_build_object('id', coalesce(p_client_record_id, gen_random_uuid()), 'date', p_paid_date,
      'amount_cents', p_amount_cents, 'merchant', nullif(btrim(p_merchant), ''), 'raw_text', coalesce(p_description, ''),
      'is_recurring', false, 'recurrence_rule', null, 'parent_recurring_id', p_recurring_id,
      'scheduled_occurrence_date', p_scheduled_occurrence_date, 'recurring_confirmed_at', clock_timestamp(),
      'recurring_confirmation_source', 'user', 'account_id', p_account_id, 'split_group_id', null,
      'idempotency_key', 'recurring-occurrence:v1:' || p_recurring_id::text || ':' || p_scheduled_occurrence_date::text,
      'deleted_at', null, 'deleted_reason', null, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp(),
      'provider', null, 'bank_account_id', null, 'provider_transaction_id', null,
      'provider_pending_transaction_id', null, 'provider_posted_from_pending_transaction_id', null,
      'provider_pending', false, 'provider_fields', '{}'::jsonb, 'raw_provider_payload', null,
      'user_overrides', '{}'::jsonb))).*
  returning * into v_actual;

  insert into public.recurring_occurrences (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, actual_transaction_id,
    paid_date, amount_cents, currency, confirmed_at, confirmed_by_user_id, idempotency_key, request_fingerprint
  ) values (p_recurring_id, p_scheduled_occurrence_date, 'confirmed', 'user', v_actual.id,
    p_paid_date, p_amount_cents, upper(v_terms.currency), clock_timestamp(), p_actor_user_id,
    nullif(btrim(p_idempotency_key), ''), v_fingerprint)
  on conflict (recurring_id, scheduled_occurrence_date) do update set
    status = excluded.status, confirmation_source = excluded.confirmation_source,
    actual_transaction_id = excluded.actual_transaction_id, paid_date = excluded.paid_date,
    amount_cents = excluded.amount_cents, currency = excluded.currency, confirmed_at = excluded.confirmed_at,
    confirmed_by_user_id = excluded.confirmed_by_user_id, idempotency_key = excluded.idempotency_key,
    request_fingerprint = excluded.request_fingerprint
  returning * into v_occurrence;

  -- Shared expense splits are created only for the materialized actual.
  if v_template.household_id is not null and coalesce(v_terms.type, 'expense') <> 'income' and p_custom_splits is not null then
    v_split_type := p_custom_splits ->> 'splitType';
    if v_split_type not in ('equal', 'amount', 'percentage', 'shares') then raise exception 'OCCURRENCE_INVALID_SPLIT'; end if;
    if not exists (select 1 from jsonb_array_elements(coalesce(p_custom_splits -> 'memberSplits', '[]'::jsonb))) then raise exception 'OCCURRENCE_INVALID_SPLIT'; end if;
    if exists (select 1 from jsonb_array_elements(p_custom_splits -> 'memberSplits') line(value)
      where not public.is_member_of_household(v_template.household_id, (line.value ->> 'userId')::uuid)) then
      raise exception 'OCCURRENCE_SPLIT_MEMBER_NOT_ACTIVE';
    end if;
    if v_split_type = 'amount' then
      select coalesce(jsonb_agg(jsonb_build_object('user_id', line.value ->> 'userId',
        'amount_cents', round((line.value ->> 'amount')::numeric * 100)::bigint)), '[]'::jsonb)
      into v_lines from jsonb_array_elements(p_custom_splits -> 'memberSplits') line(value);
      if (select coalesce(sum((line.value ->> 'amount_cents')::bigint), 0) from jsonb_array_elements(v_lines) line(value)) <> p_amount_cents then
        raise exception 'OCCURRENCE_SPLIT_TOTAL_MISMATCH';
      end if;
    else
      -- Equal/percentage/shares must be concretely allocated before settlement sees them.
      select count(*) into v_member_count from jsonb_array_elements(p_custom_splits -> 'memberSplits');
      if v_split_type = 'equal' then
        v_remainder := p_amount_cents % v_member_count;
        select jsonb_agg(jsonb_build_object('user_id', line.value ->> 'userId',
          'amount_cents', p_amount_cents / v_member_count + case when line.ordinality <= v_remainder then 1 else 0 end))
        into v_lines
        from jsonb_array_elements(p_custom_splits -> 'memberSplits') with ordinality line(value, ordinality);
      else
        raise exception 'OCCURRENCE_SPLIT_TYPE_REQUIRES_SERVER_ALLOCATION';
      end if;
    end if;
    v_split_group_id := gen_random_uuid();
    perform public.households_commit_expense_split_write_v3(p_actor_user_id, v_actual.id, v_split_group_id,
      v_template.household_id, coalesce(p_payer_user_id, p_actor_user_id), v_split_type, upper(v_terms.currency),
      p_amount_cents, coalesce(p_description, ''), v_lines,
      jsonb_build_object('household_id', v_template.household_id, 'currency', upper(v_terms.currency),
        'amount_cents', p_amount_cents, 'split_group_id', null, 'account_id', p_account_id), null, p_account_id);
    update public.expense_split_groups set recurring_occurrence_id = v_occurrence.id where id = v_split_group_id;
    update public.recurring_occurrences set split_group_id = v_split_group_id where id = v_occurrence.id returning * into v_occurrence;
  end if;

  v_rule := jsonb_set(v_template.recurrence_rule, '{excluded_dates}',
    (select jsonb_agg(value order by value) from (
      select jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) value
      union select p_scheduled_occurrence_date::text) dates), true);
  update public.expenses set recurrence_rule = v_rule,
    amount_cents = case when p_update_future_amount then p_amount_cents else amount_cents end
  where id = p_recurring_id;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date = p_scheduled_occurrence_date;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text
    and payload ->> 'occurrence_date' = p_scheduled_occurrence_date::text;
  return jsonb_build_object('duplicate', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual),
    'split_group_id', v_split_group_id);
end;
$$;

revoke all on function public.confirm_recurring_occurrence_v1(
  uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.confirm_recurring_occurrence_v1(
  uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, uuid, text, jsonb)
  to service_role;

-- Same as production, plus: the wallet must match the posted actual's
-- currency, and a historical slot cannot change the current template amount.
create or replace function public.update_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date,
  p_paid_date date default null, p_amount_cents bigint default null, p_account_id uuid default null,
  p_merchant text default null, p_description text default null, p_update_future_amount boolean default false
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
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
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if not found or v_occurrence.status <> 'confirmed' then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  if p_update_future_amount and (v_template.recurrence_rule -> 'is_reminder' = 'true'::jsonb
    or public.recurring_slot_is_historical_v1(v_template, p_scheduled_occurrence_date)) then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  select * into strict v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  v_locked := public.recurring_occurrence_has_settlement_activity_v1(v_actual.id, v_occurrence.split_group_id);
  v_paid_date := coalesce(p_paid_date, v_actual.date);
  v_amount_cents := coalesce(p_amount_cents, v_actual.amount_cents);
  v_account_id := coalesce(p_account_id, v_actual.account_id);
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
  if p_update_future_amount then update public.expenses set amount_cents = v_amount_cents where id = v_template.id; end if;
  return jsonb_build_object('locked', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
end;
$$;

-- Same as production, plus: the requested currency must match the slot's own
-- terms rather than the current template.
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
begin
  if nullif(btrim(p_category), '') is not null and char_length(btrim(p_category)) > 255 then
    raise exception 'OCCURRENCE_INVALID_CATEGORY';
  end if;
  if nullif(btrim(p_source), '') is not null and char_length(btrim(p_source)) > 255 then
    raise exception 'OCCURRENCE_INVALID_SOURCE';
  end if;
  select * into v_template from public.expenses where id = p_recurring_id;
  if p_currency is not null and upper(btrim(p_currency)) <> upper(
    (public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date)).currency
  ) then
    raise exception 'OCCURRENCE_CURRENCY_MISMATCH';
  end if;
  v_result := public.confirm_recurring_occurrence_v1(
    p_actor_user_id, p_recurring_id, p_scheduled_occurrence_date, p_paid_date, p_amount_cents,
    p_account_id, p_merchant, p_description, p_custom_splits, p_payer_user_id,
    p_update_future_amount, null, p_idempotency_key);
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

-- Deleting a series never deletes recorded payments. A manually managed series
-- with history must be stopped instead; a provider-generated series is retired
-- with its ledger and payments left in place.
create or replace function public.delete_recurring_series_v1(p_actor_user_id uuid, p_recurring_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
begin
  if v_role <> 'service_role' then raise exception 'RECURRING_DELETE_UNAUTHORIZED'; end if;
  select * into v_template from public.expenses
  where id = p_recurring_id and deleted_at is null and is_recurring is true and recurrence_rule is not null
  for update;
  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Recurring template not found');
  end if;
  if (v_template.household_id is null and v_template.user_id is distinct from p_actor_user_id)
    or (v_template.household_id is not null and (
      not public.is_member_of_household(v_template.household_id, p_actor_user_id)
      or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text <> 'full'))) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'Not authorized to delete this recurring template');
  end if;
  if not public.recurring_series_is_provider_managed_v1(v_template)
    and public.recurring_series_has_history_v1(v_template) then
    return jsonb_build_object('success', false, 'code', 'RECURRING_HAS_HISTORY',
      'error', 'A recurring series with history cannot be deleted. Stop it instead.');
  end if;

  delete from public.recurring_transaction_reminders_sent where expense_id = p_recurring_id;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false and payload ->> 'expense_id' = p_recurring_id::text;
  update public.expenses
  set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted', updated_at = clock_timestamp()
  where id = p_recurring_id;
  return jsonb_build_object('success', true, 'deleted', true, 'deletedOccurrenceTransactionCount', 0);
end;
$$;

-- 9. Reads. -------------------------------------------------------------------

-- Same as production, plus completion metadata and each row's own terms: type
-- (reminder or financial), pending amount/currency, wallet, category, notes.
create or replace function public.list_recurring_occurrences_v2(
  p_actor_user_id uuid, p_recurring_id uuid, p_before_scheduled_date date default null, p_limit integer default 50
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_latest_actionable date;
  v_projection_end date;
  v_anchor_date date;
  v_end_date date;
  v_frequency text;
  v_interval integer;
  v_excluded_dates date[];
begin
  v_template := public.recurring_read_template_v1(p_actor_user_id, p_recurring_id);
  v_latest_actionable := public.recurring_latest_actionable_occurrence_v1(
    p_actor_user_id, v_template.id, v_template.recurrence_rule);
  v_projection_end := case when v_latest_actionable is null then null
    else least(v_latest_actionable, coalesce(p_before_scheduled_date - 1, v_latest_actionable)) end;

  if v_latest_actionable is not null then
    begin
      v_anchor_date := nullif(v_template.recurrence_rule ->> 'anchor_date', '')::date;
      v_end_date := nullif(v_template.recurrence_rule ->> 'end_date', '')::date;
      v_frequency := lower(coalesce(nullif(v_template.recurrence_rule ->> 'frequency', ''), 'monthly'));
      v_interval := case when coalesce(v_template.recurrence_rule ->> 'interval', '') ~ '^[0-9]+$'
        then greatest((v_template.recurrence_rule ->> 'interval')::integer, 1) else 1 end;
      select coalesce(array_agg(excluded.value::date), '{}'::date[]) into v_excluded_dates
      from jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) excluded(value);
    exception when others then
      v_anchor_date := null;
      v_projection_end := null;
      v_excluded_dates := '{}'::date[];
    end;
  else
    v_excluded_dates := '{}'::date[];
  end if;

  return (
    with timeline as (
      select occurrence.scheduled_occurrence_date,
        jsonb_build_object(
          'id', occurrence.id, 'recurring_id', occurrence.recurring_id,
          'scheduled_occurrence_date', occurrence.scheduled_occurrence_date, 'status', occurrence.status,
          'confirmation_source', occurrence.confirmation_source,
          'actual_transaction_id', occurrence.actual_transaction_id, 'paid_date', occurrence.paid_date,
          'amount_cents', occurrence.amount_cents, 'currency', occurrence.currency,
          'confirmed_at', occurrence.confirmed_at, 'confirmed_by_user_id', occurrence.confirmed_by_user_id,
          'completion_date', occurrence.completion_date, 'completion_notes', occurrence.completion_notes,
          'was_skipped_before_confirmation', occurrence.was_skipped_before_confirmation,
          'created_at', occurrence.created_at, 'updated_at', occurrence.updated_at) as payload
      from public.recurring_occurrences occurrence
      where occurrence.recurring_id = v_template.id
      union all
      select projected.occurrence_date,
        jsonb_build_object(
          'id', 'pending:' || v_template.id::text || ':' || projected.occurrence_date::text,
          'recurring_id', v_template.id, 'scheduled_occurrence_date', projected.occurrence_date,
          'status', 'pending', 'confirmation_source', null, 'actual_transaction_id', null,
          'paid_date', null, 'amount_cents', null, 'currency', null, 'confirmed_at', null,
          'confirmed_by_user_id', null, 'completion_date', null, 'completion_notes', null,
          'was_skipped_before_confirmation', false, 'created_at', null, 'updated_at', null)
      from public.project_recurring_occurrence_dates_v1(v_anchor_date, v_frequency, v_interval,
        v_anchor_date, v_projection_end, v_end_date, v_excluded_dates) projected(occurrence_date)
      where not exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = v_template.id
          and occurrence.scheduled_occurrence_date = projected.occurrence_date)
    ), page as (
      select item.* from timeline item
      where p_before_scheduled_date is null or item.scheduled_occurrence_date < p_before_scheduled_date
      order by item.scheduled_occurrence_date desc
      limit v_limit + 1
    ), visible_page as (
      select page.* from page order by page.scheduled_occurrence_date desc limit v_limit
    ), resolved as (
      select visible.scheduled_occurrence_date, visible.payload,
        public.recurring_slot_terms_v1(v_template, visible.scheduled_occurrence_date) as terms
      from visible_page visible
    )
    select jsonb_build_object(
      'items', coalesce((
        select jsonb_agg(resolved.payload || jsonb_build_object(
            'is_reminder', case resolved.payload ->> 'status'
              when 'confirmed' then false
              when 'completed_no_transaction' then true
              else coalesce((resolved.terms).recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) end,
            'effective_account_id', (resolved.terms).account_id,
            'effective_category', (resolved.terms).category,
            'effective_merchant', (resolved.terms).merchant,
            'effective_notes', (resolved.terms).raw_text)
          || case when resolved.payload ->> 'status' = 'pending' then jsonb_build_object(
              'amount_cents', nullif((resolved.terms).amount_cents, 0),
              'currency', upper((resolved.terms).currency)) else '{}'::jsonb end
          order by resolved.scheduled_occurrence_date desc)
        from resolved), '[]'::jsonb),
      'has_more', (select count(*) > v_limit from page),
      'next_cursor', case when (select count(*) > v_limit from page)
        then (select min(visible.scheduled_occurrence_date) from visible_page visible) end
    )
  );
end;
$$;

-- Same as production, plus slots covered by historical terms are projected
-- with those terms, and the current terms apply only after the last boundary.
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
  );
$$;

-- Lifecycle context for series rows the caller can manage: whether deletion is
-- still allowed, progress of an occurrence limit, and historical terms.
create function public.list_recurring_series_lifecycle_context_v1(
  p_actor_user_id uuid, p_series_ids uuid[]
) returns jsonb
language sql volatile security definer set search_path = ''
as $$
  select coalesce(jsonb_object_agg(series.id, jsonb_build_object(
    'has_history', public.recurring_series_has_history_v1(series),
    'scheduled_elapsed', case when series.recurrence_rule ? 'occurrence_count' then
      public.recurring_calendar_ordinal_v1(
        nullif(series.recurrence_rule ->> 'anchor_date', '')::date, series.recurrence_rule ->> 'frequency',
        nullif(series.recurrence_rule ->> 'interval', '')::integer,
        least(nullif(series.recurrence_rule ->> 'end_date', '')::date,
          public.recurring_owner_due_cutoff_v1(series.user_id, series.recurrence_rule))) end,
    'effective_terms', case when series.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb then (
      select coalesce(jsonb_agg(terms.terms || jsonb_build_object('through_date', terms.through_date)
        order by terms.through_date), '[]'::jsonb)
      from public.recurring_series_terms terms where terms.series_id = series.id) end
  )), '{}'::jsonb)
  from public.expenses series
  where p_actor_user_id is not null
    and (auth.uid() = p_actor_user_id or coalesce(auth.jwt() ->> 'role', '') = 'service_role')
    and cardinality(p_series_ids) <= 200
    and series.id = any(p_series_ids)
    and series.deleted_at is null and series.is_recurring is true
    and ((series.household_id is null and series.user_id = p_actor_user_id)
      or (series.household_id is not null
        and public.is_member_of_household(series.household_id, p_actor_user_id)
        and (series.user_id = p_actor_user_id or series.privacy_scope::text = 'full')));
$$;

-- Same as production, plus p_include_reminders. A due reminder is actionable
-- for clients that can complete it; recurring-read passes false for released
-- clients, so their badge only counts payments they can confirm. Recreated
-- rather than overloaded so existing three-argument calls stay unambiguous.
drop function public.has_actionable_recurring_occurrences_v1(uuid, uuid, text[]);
create function public.has_actionable_recurring_occurrences_v1(
  p_actor_user_id uuid,
  p_household_id uuid default null,
  p_currencies text[] default null,
  p_include_reminders boolean default true
) returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if coalesce(
    nullif(auth.jwt() ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), '')
  ) <> 'service_role' then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_actor_user_id is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;

  return exists (
    select 1
    from public.expenses template
    where template.is_recurring is true
      and template.recurrence_rule is not null
      and template.deleted_at is null
      and template.provider is null
      and template.bank_account_id is null
      and (p_include_reminders is not false
        or template.recurrence_rule -> 'is_reminder' is distinct from 'true'::jsonb)
      and (
        p_currencies is null
        or cardinality(p_currencies) = 0
        or upper(template.currency) = any (
          select upper(currency) from unnest(p_currencies) currency
        )
      )
      and (
        (p_household_id is null
          and template.household_id is null
          and template.user_id = p_actor_user_id)
        or
        (p_household_id is not null
          and template.household_id = p_household_id
          and (
            template.user_id = p_actor_user_id
            or (
              template.privacy_scope::text = 'full'
              and public.is_member_of_household(p_household_id, p_actor_user_id)
            )
          ))
      )
      and public.recurring_actionable_occurrence_count_v1(
        p_actor_user_id,
        template.id,
        template.recurrence_rule
      ) > 0
  );
end;
$$;

revoke all on function public.has_actionable_recurring_occurrences_v1(uuid, uuid, text[], boolean)
  from public, anon, authenticated;
grant execute on function public.has_actionable_recurring_occurrences_v1(uuid, uuid, text[], boolean)
  to service_role;

-- 10. Notifications. ----------------------------------------------------------

-- Same as production, plus: completed reminders and slots after a Stop are
-- resolved; the payload carries the slot's own terms and reminder flag.
create or replace function public.suppress_resolved_recurring_reminder_event_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_recurring_id uuid;
  v_occurrence_date date;
  v_series public.expenses%rowtype;
  v_terms public.expenses%rowtype;
  v_is_reminder boolean;
begin
  if new.event_type <> 'recurring_reminder' then return new; end if;
  if coalesce(new.payload ->> 'expense_id', '') !~
      '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or coalesce(new.payload ->> 'occurrence_date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return new;
  end if;
  v_recurring_id := (new.payload ->> 'expense_id')::uuid;
  v_occurrence_date := (new.payload ->> 'occurrence_date')::date;

  if exists (
    select 1 from public.recurring_occurrences occurrence
    where occurrence.recurring_id = v_recurring_id
      and occurrence.scheduled_occurrence_date = v_occurrence_date
      and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')
  ) then
    return null;
  end if;
  select * into v_series from public.expenses where id = v_recurring_id;
  if not found then return new; end if;
  if coalesce(v_series.recurrence_rule -> 'excluded_dates', '[]'::jsonb) ? v_occurrence_date::text
    or v_occurrence_date > nullif(v_series.recurrence_rule ->> 'end_date', '')::date then
    return null;
  end if;
  v_terms := public.recurring_slot_terms_v1(v_series, v_occurrence_date);
  v_is_reminder := coalesce(v_terms.recurrence_rule -> 'is_reminder' = 'true'::jsonb, false);
  if v_is_reminder or public.recurring_slot_is_historical_v1(v_series, v_occurrence_date) then
    new.payload := new.payload || jsonb_build_object(
      'is_reminder', v_is_reminder,
      'amount_cents', v_terms.amount_cents,
      'currency', upper(v_terms.currency),
      'category', v_terms.category,
      'reminder_label', nullif(btrim(coalesce(nullif(btrim(v_terms.raw_text), ''), v_terms.merchant, '')), ''));
  end if;
  return new;
end;
$$;

-- Final check both push senders run immediately before delivery.
create function public.is_recurring_reminder_deliverable_v1(p_event_id uuid)
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_event public.notification_events%rowtype;
  v_day date;
  v_series_id uuid;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then return false; end if;
  select * into v_event from public.notification_events
  where id = p_event_id and event_type = 'recurring_reminder' and is_sent is false;
  if not found then return false; end if;
  begin
    v_day := (v_event.payload ->> 'occurrence_date')::date;
    v_series_id := (v_event.payload ->> 'expense_id')::uuid;
  exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation then
    return false;
  end;
  if v_day is null or v_series_id is null then return false; end if;
  return exists (
    select 1 from public.expenses series
    where series.id = v_series_id and series.deleted_at is null and series.is_recurring is true
      and ((series.household_id is null and series.user_id = v_event.user_id)
        or (series.household_id is not null
          and public.is_member_of_household(series.household_id, v_event.user_id)
          and (series.user_id = v_event.user_id or series.privacy_scope::text = 'full')))
      and not (coalesce(series.recurrence_rule -> 'excluded_dates', '[]'::jsonb) ? v_day::text)
      and not (v_day > nullif(series.recurrence_rule ->> 'end_date', '')::date)
      and not exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = series.id and occurrence.scheduled_occurrence_date = v_day
          and occurrence.status in ('confirmed', 'skipped', 'completed_no_transaction')));
end;
$$;

-- 11. Privileges. -------------------------------------------------------------

revoke all on function public.stop_recurring_series_v1(uuid, uuid) from public, anon, authenticated;
revoke all on function public.get_recurring_replacement_budget_v1(uuid, uuid) from public, anon, authenticated;
revoke all on function public.replace_recurring_schedule_v1(uuid, uuid, uuid, date, text, integer, integer, integer)
  from public, anon, authenticated;
revoke all on function public.complete_recurring_reminder_v1(uuid, uuid, date, date, text, text)
  from public, anon, authenticated;
revoke all on function public.revise_recurring_reminder_completion_v1(uuid, uuid, date, timestamptz, boolean, date, text, text)
  from public, anon, authenticated;
revoke all on function public.is_recurring_reminder_deliverable_v1(uuid) from public, anon, authenticated;
revoke all on function public.list_recurring_series_lifecycle_context_v1(uuid, uuid[]) from public, anon;
revoke all on function public.skip_recurring_occurrence_v1(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.update_recurring_occurrence_v1(uuid, uuid, date, date, bigint, uuid, text, text, boolean)
  from public, anon, authenticated;
revoke all on function public.save_recurring_occurrence_override_v1(uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.delete_recurring_series_v1(uuid, uuid) from public, anon, authenticated;
revoke all on function public.list_recurring_occurrences_v2(uuid, uuid, date, integer) from public, anon, authenticated;

grant execute on function public.stop_recurring_series_v1(uuid, uuid) to service_role;
grant execute on function public.get_recurring_replacement_budget_v1(uuid, uuid) to service_role;
grant execute on function public.replace_recurring_schedule_v1(uuid, uuid, uuid, date, text, integer, integer, integer)
  to service_role;
grant execute on function public.complete_recurring_reminder_v1(uuid, uuid, date, date, text, text) to service_role;
grant execute on function public.revise_recurring_reminder_completion_v1(uuid, uuid, date, timestamptz, boolean, date, text, text)
  to service_role;
grant execute on function public.is_recurring_reminder_deliverable_v1(uuid) to service_role;
grant execute on function public.list_recurring_series_lifecycle_context_v1(uuid, uuid[]) to authenticated, service_role;
grant execute on function public.skip_recurring_occurrence_v1(uuid, uuid, date) to service_role;
grant execute on function public.update_recurring_occurrence_v1(uuid, uuid, date, date, bigint, uuid, text, text, boolean)
  to service_role;
grant execute on function public.save_recurring_occurrence_override_v1(uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, text, text, text, text)
  to service_role;
grant execute on function public.delete_recurring_series_v1(uuid, uuid) to service_role;
grant execute on function public.list_recurring_occurrences_v2(uuid, uuid, date, integer) to service_role;

reset lock_timeout;
