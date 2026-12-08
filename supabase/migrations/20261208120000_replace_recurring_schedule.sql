-- Replace only the future cadence of an uncounted, manually managed series.
-- The original series and every recorded or already-due cycle keep their IDs.
set lock_timeout = '10s';

alter table public.recurring_reminder_receipts
  drop constraint recurring_reminder_receipts_operation_check,
  add constraint recurring_reminder_receipts_operation_check
    check (operation in ('complete', 'edit', 'undo', 'skip', 'replace_schedule', 'set_count')) not valid;

create function public.guard_due_recurring_schedule_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_wall timestamp;
  v_latest_due date;
  v_cadence_changed boolean;
  v_new_end date;
begin
  -- Provider-managed schedules have their own reconciliation authority.
  if old.deleted_at is not null or new.deleted_at is not null or old.provider is not null
    or old.bank_account_id is not null or coalesce(old.provider_fields ->> 'source', '')
      in ('plaid_recurring_template', 'bank_recurring_template') then return new; end if;
  if current_setting('moneko.recurring_lifecycle_writes', true) is distinct from 'on'
    and not (old.recurrence_rule ?| array['stopped_at', 'occurrence_count', 'has_dated_terms']) then
    return new;
  end if;
  v_cadence_changed := new.is_recurring is not true or new.recurrence_rule is null
    or new.date is distinct from old.date
    or exists (select 1 from unnest(array['anchor_date', 'frequency', 'due_time']) as field(key)
      where new.recurrence_rule ->> key is distinct from old.recurrence_rule ->> key)
    or coalesce(new.recurrence_rule ->> 'interval', '1') is distinct from coalesce(old.recurrence_rule ->> 'interval', '1');
  if not v_cadence_changed and new.recurrence_rule ->> 'end_date' is not distinct from old.recurrence_rule ->> 'end_date'
    then return new; end if;
  v_wall := public.recurring_recipient_wall_now_v1(old.user_id, statement_timestamp());
  v_latest_due := public.recurring_previous_occurrence_on_or_before_v1(old.recurrence_rule,
    v_wall::date - case when v_wall::time <
      coalesce(nullif(old.recurrence_rule ->> 'due_time', '')::time, time '00:00') then 1 else 0 end);
  if v_cadence_changed and (v_latest_due is not null or public.recurring_series_has_history_v1(old.id)) then
    raise exception 'OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED';
  end if;
  v_new_end := nullif(new.recurrence_rule ->> 'end_date', '')::date;
  if v_new_end < v_latest_due then raise exception 'OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED'; end if;
  return new;
end;
$$;

revoke all on function public.guard_due_recurring_schedule_v1() from public, anon, authenticated;
create trigger guard_due_recurring_schedule
before update of recurrence_rule, is_recurring, date on public.expenses
for each row when (old.is_recurring is true and old.recurrence_rule is not null)
execute function public.guard_due_recurring_schedule_v1();

create function public.set_recurring_count_with_receipt_v1(
  p_actor uuid, p_series uuid, p_count integer, p_expected_updated_at timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_fingerprint text;
  v_receipt_id text;
  v_series public.expenses%rowtype;
  v_result jsonb;
begin
  if auth.jwt() ->> 'role' is distinct from 'service_role' or p_actor is null then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if current_setting('moneko.recurring_lifecycle_writes', true) is distinct from 'on' then raise exception 'RECURRING_WRITES_DISABLED'; end if;
  select * into v_series from public.expenses where id = p_series and deleted_at is null and is_recurring is true for update;
  if not found or v_series.recurrence_rule is null then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_series.household_id is null and v_series.user_id is distinct from p_actor)
    or (v_series.household_id is not null and (public.is_member_of_household(v_series.household_id, p_actor) is not true
      or (v_series.user_id is distinct from p_actor and v_series.privacy_scope::text is distinct from 'full')))
  then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  v_fingerprint := encode(sha256(convert_to(jsonb_build_array('set_count', p_count,
    extract(epoch from p_expected_updated_at))::text, 'UTF8')), 'hex');
  v_receipt_id := 'count:' || encode(sha256(convert_to(p_actor::text || ':' || v_fingerprint, 'UTF8')), 'hex');
  v_result := public.replay_recurring_reminder_receipt_v1(p_series, v_receipt_id, p_actor, v_fingerprint);
  if v_result is not null then return v_result - 'confirmed_by_user_id'; end if;
  v_result := public.set_recurring_count_v1(p_actor, p_series, p_count, p_expected_updated_at);
  insert into public.recurring_reminder_receipts(recurring_id, request_id, scheduled_date, operation, actor_id, fingerprint, outcome)
  values (p_series, v_receipt_id, (v_result ->> 'end_date')::date, 'set_count', p_actor, v_fingerprint, v_result);
  return v_result;
end;
$$;
revoke all on function public.set_recurring_count_with_receipt_v1(uuid,uuid,integer,timestamptz) from public, anon, authenticated;
grant execute on function public.set_recurring_count_with_receipt_v1(uuid,uuid,integer,timestamptz) to service_role;

create function public.replace_recurring_schedule_v1(
  p_actor uuid, p_series uuid, p_start date, p_frequency text, p_interval integer,
  p_expected_updated_at timestamptz, p_request_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old public.expenses%rowtype;
  v_rule jsonb;
  v_replay jsonb;
  v_result jsonb;
  v_new_id uuid;
  v_wall timestamp;
  v_cutoff date;
  v_end date;
  v_fingerprint text;
begin
  if auth.jwt() ->> 'role' is distinct from 'service_role' or p_actor is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if current_setting('moneko.recurring_lifecycle_writes', true) is distinct from 'on' then
    raise exception 'RECURRING_WRITES_DISABLED';
  end if;
  if p_start is null or p_expected_updated_at is null or nullif(btrim(p_request_id), '') is null
    or char_length(p_request_id) > 128 or p_frequency is null
    or p_frequency not in ('daily', 'weekly', 'biweekly', 'semi_monthly', 'monthly', 'yearly')
    or p_interval is null or p_interval < 1 or (p_frequency = 'biweekly' and p_interval <> 1) then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;

  select * into v_old from public.expenses where id = p_series and deleted_at is null
    and is_recurring is true and recurrence_rule is not null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_old.household_id is null and v_old.user_id is distinct from p_actor)
    or (v_old.household_id is not null and (
      public.is_member_of_household(v_old.household_id, p_actor) is not true
      or (v_old.user_id is distinct from p_actor and v_old.privacy_scope::text is distinct from 'full')
    )) then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;

  v_fingerprint := encode(sha256(convert_to(jsonb_build_array('replace_schedule', p_start,
    p_frequency, p_interval, extract(epoch from p_expected_updated_at))::text, 'UTF8')), 'hex');
  v_replay := public.replay_recurring_reminder_receipt_v1(p_series, p_request_id, p_actor, v_fingerprint);
  if v_replay is not null then return v_replay - 'confirmed_by_user_id'; end if;
  if v_old.updated_at is distinct from p_expected_updated_at then raise exception 'OCCURRENCE_CONFLICT'; end if;

  v_rule := v_old.recurrence_rule;
  if v_rule ?| array['stopped_at', 'occurrence_count'] or v_old.amount_cents <= 0
    or v_rule -> 'is_reminder' = 'true'::jsonb or v_old.split_group_id is not null
    or v_old.provider is not null or v_old.bank_account_id is not null
    or coalesce(v_old.provider_fields ->> 'source', '') in ('plaid_recurring_template', 'bank_recurring_template') then
    raise exception 'OCCURRENCE_REPLACEMENT_NOT_ELIGIBLE';
  end if;

  v_wall := public.recurring_recipient_wall_now_v1(v_old.user_id, clock_timestamp());
  v_cutoff := v_wall::date - case when v_wall::time <
    coalesce(nullif(v_rule ->> 'due_time','')::time, time '00:00') then 1 else 0 end;
  v_end := nullif(v_rule ->> 'end_date', '')::date;
  if p_start <= v_cutoff or p_start > v_end or p_start > date '9999-12-31'
    or exists (select 1 from public.recurring_occurrences o where o.recurring_id = p_series
      and o.scheduled_occurrence_date >= p_start)
    or exists (select 1 from public.expenses e where e.parent_recurring_id = p_series
      and e.deleted_at is null and coalesce(e.scheduled_occurrence_date, e.date) >= p_start) then
    raise exception 'OCCURRENCE_REPLACEMENT_START_CONFLICT';
  end if;

  v_result := public.stop_recurring_series_v1(p_actor, p_series);
  if (v_result #>> '{recurrence_rule,end_date}')::date >= p_start then
    raise exception 'OCCURRENCE_REPLACEMENT_START_CONFLICT';
  end if;

  insert into public.expenses(user_id, household_id, contact_id, date, type, amount_cents, currency,
    category, raw_text, merchant, merchant_id, merchant_structured_name, source, owner_type, privacy_scope,
    account_id, is_recurring, recurrence_rule)
  values (v_old.user_id, v_old.household_id, v_old.contact_id, p_start, v_old.type, v_old.amount_cents,
    v_old.currency, v_old.category, v_old.raw_text, v_old.merchant, v_old.merchant_id,
    v_old.merchant_structured_name, v_old.source, v_old.owner_type, v_old.privacy_scope, v_old.account_id, true,
    (v_rule - 'effective_terms' - 'has_dated_terms' - 'excluded_dates' - 'provider_hint') ||
      jsonb_build_object('anchor_date', p_start, 'frequency', p_frequency, 'interval', p_interval))
  returning id into v_new_id;

  v_result := v_result || jsonb_build_object('replaced_series_id', p_series, 'replacement_series_id', v_new_id);
  insert into public.recurring_reminder_receipts(recurring_id, request_id, scheduled_date, operation, actor_id, fingerprint, outcome)
  values (p_series, p_request_id, p_start, 'replace_schedule', p_actor, v_fingerprint, v_result);
  return v_result;
end;
$$;

revoke all on function public.replace_recurring_schedule_v1(uuid,uuid,date,text,integer,timestamptz,text)
  from public, anon, authenticated;
grant execute on function public.replace_recurring_schedule_v1(uuid,uuid,date,text,integer,timestamptz,text)
  to service_role;
reset lock_timeout;
