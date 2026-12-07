create or replace function public.guard_recurring_reminder_template_v1()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_reminder boolean := coalesce(new.recurrence_rule -> 'is_reminder' = 'true'::jsonb, false);
begin
  if tg_op = 'UPDATE' and v_reminder is distinct from
    coalesce(old.recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) then
    raise exception 'OCCURRENCE_REMINDER_CONVERSION_UNAVAILABLE';
  end if;
  if not v_reminder then return new; end if;
  if tg_op = 'UPDATE' and current_setting('moneko.reminder_undo_series', true) is distinct from new.id::text then
    new.recurrence_rule := jsonb_set(new.recurrence_rule, '{excluded_dates}',
      (select coalesce(jsonb_agg(distinct value), '[]'::jsonb) from jsonb_array_elements(
        coalesce(old.recurrence_rule -> 'excluded_dates', '[]'::jsonb) ||
        coalesce(new.recurrence_rule -> 'excluded_dates', '[]'::jsonb))));
  end if;
  if tg_op = 'INSERT' and (coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
    or coalesce(current_setting('moneko.recurring_reminder_writes', true), '') <> 'on') then
    raise exception 'OCCURRENCE_REMINDER_WRITES_DISABLED';
  end if;
  if new.is_recurring is not true or new.amount_cents <> 0 or new.account_id is not null
    or new.split_group_id is not null or new.parent_recurring_id is not null
    or new.recurrence_rule -> 'projection_enabled' is distinct from 'false'::jsonb then
    raise exception 'OCCURRENCE_INVALID_REMINDER';
  end if;
  return new;
end;
$$;

create or replace function public.revise_recurring_reminder_completion_v1(
  p_actor uuid, p_series uuid, p_scheduled date, p_completion_date date,
  p_notes text, p_request_id text, p_expected_updated_at timestamptz, p_undo boolean
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_series public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_fingerprint text := encode(sha256(convert_to(jsonb_build_array('revise', p_scheduled,
    p_completion_date, coalesce(p_notes, ''), extract(epoch from p_expected_updated_at), p_undo)::text, 'UTF8')), 'hex');
  v_replay jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_scheduled is null or p_expected_updated_at is null or p_undo is null
    or nullif(btrim(p_request_id), '') is null or char_length(p_request_id) > 128
    or char_length(coalesce(p_notes, '')) > 4000 or (not p_undo and p_completion_date is null) then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  select * into v_series from public.expenses where id = p_series and is_recurring is true
    and deleted_at is null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_series.household_id is null and v_series.user_id is distinct from p_actor)
    or (v_series.household_id is not null and (
      public.is_member_of_household(v_series.household_id, p_actor) is not true
      or (v_series.user_id is distinct from p_actor and v_series.privacy_scope::text is distinct from 'full')
    )) then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  v_replay := public.replay_recurring_reminder_receipt_v1(p_series, p_request_id, p_actor, v_fingerprint);
  if v_replay is not null then return v_replay; end if;
  select * into v_occurrence from public.recurring_occurrences where recurring_id = p_series
    and scheduled_occurrence_date = p_scheduled for update;
  if v_occurrence.idempotency_key = p_request_id and v_occurrence.request_fingerprint = v_fingerprint then
    return to_jsonb(v_occurrence);
  end if;
  if v_occurrence.status is distinct from 'completed_no_transaction'
    or v_occurrence.updated_at is distinct from p_expected_updated_at
    or exists (select 1 from public.recurring_occurrences where recurring_id = p_series and idempotency_key = p_request_id) then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  if not p_undo and p_completion_date > public.recurring_recipient_wall_now_v1(v_series.user_id, clock_timestamp())::date then
    raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE';
  end if;

  perform set_config('moneko.reminder_revision_series', p_series::text, true);
  update public.recurring_occurrences set
    status = case when p_undo then 'pending' else 'completed_no_transaction' end,
    completion_date = case when not p_undo then p_completion_date end,
    completion_notes = case when not p_undo then coalesce(p_notes, '') end,
    confirmed_at = case when not p_undo then confirmed_at end,
    confirmed_by_user_id = case when not p_undo then confirmed_by_user_id end,
    confirmation_source = case when not p_undo then confirmation_source end,
    updated_at = clock_timestamp(), idempotency_key = p_request_id, request_fingerprint = v_fingerprint
  where recurring_id = p_series and scheduled_occurrence_date = p_scheduled returning * into v_occurrence;
  perform set_config('moneko.reminder_revision_series', '', true);
  if p_undo then
    perform set_config('moneko.reminder_undo_series', p_series::text, true);
    update public.expenses set recurrence_rule = jsonb_set(recurrence_rule, '{excluded_dates}',
      coalesce(recurrence_rule -> 'excluded_dates', '[]'::jsonb) - p_scheduled::text)
    where id = p_series;
    perform set_config('moneko.reminder_undo_series', '', true);
  end if;
  insert into public.recurring_reminder_receipts
    (recurring_id, request_id, scheduled_date, operation, actor_id, confirmer_id, fingerprint, outcome)
  values (p_series, p_request_id, p_scheduled, case when p_undo then 'undo' else 'edit' end,
    p_actor, v_occurrence.confirmed_by_user_id, v_fingerprint, to_jsonb(v_occurrence) - 'confirmed_by_user_id');
  return to_jsonb(v_occurrence);
end;
$$;

revoke all on function public.revise_recurring_reminder_completion_v1(uuid,uuid,date,date,text,text,timestamptz,boolean)
  from public, anon, authenticated, service_role;

create or replace function public.guard_completed_recurring_reminder_v1()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_setting('moneko.reminder_revision_series', true) = old.recurring_id::text
    and current_user = (select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
      where oid = 'public.revise_recurring_reminder_completion_v1(uuid,uuid,date,date,text,text,timestamptz,boolean)'::regprocedure)
    then return new; end if;
  if new.status is distinct from old.status or new.completion_date is distinct from old.completion_date
    or new.completion_notes is distinct from old.completion_notes
    or new.confirmed_at is distinct from old.confirmed_at then raise exception 'OCCURRENCE_CONFLICT'; end if;
  if new.confirmed_by_user_id is distinct from old.confirmed_by_user_id then
    -- ON DELETE SET NULL fires under the FK action. Only a nested update for
    -- an already deleted identity may anonymize the completed occurrence.
    if new.confirmed_by_user_id is null and pg_trigger_depth() > 1 then
      if not exists (select 1 from auth.users where id = old.confirmed_by_user_id) then return new; end if;
    end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  return new;
end;
$$;

do $$
declare
  v_definition text;
  v_anchor constant text := '''confirmed_at'', occurrence.confirmed_at,';
begin
  v_definition := pg_get_functiondef('public.list_recurring_occurrences_v2(uuid,uuid,date,integer)'::regprocedure);
  if position(v_anchor in v_definition) = 0 then raise exception 'Unexpected recurring history definition'; end if;
  execute replace(v_definition, v_anchor, v_anchor ||
    ' ''completion_date'', occurrence.completion_date, ''completion_notes'', occurrence.completion_notes,');
end;
$$;

create trigger guard_recurring_reminder_template
before insert or update on public.expenses for each row
execute function public.guard_recurring_reminder_template_v1();

create or replace function public.tag_nonfinancial_recurring_notification_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.expenses e where e.id::text = (new.payload ->> 'expense_id')
    and e.is_recurring is true and e.deleted_at is null
    and e.recurrence_rule -> 'is_reminder' = 'true'::jsonb) then
    new.payload := new.payload || '{"is_reminder":true}'::jsonb;
  end if;
  return new;
end;
$$;

create trigger tag_nonfinancial_recurring_notification
before insert on public.notification_events for each row
when (new.event_type = 'recurring_reminder')
execute function public.tag_nonfinancial_recurring_notification_v1();

-- Financial confirmation must never post an actual against a reminder template.
do $$
declare
  v_definition text;
  v_anchor constant text := '  if not public.recurring_occurrence_is_scheduled_v1';
begin
  v_definition := pg_get_functiondef(
    'public.confirm_recurring_occurrence_v1(uuid,uuid,date,date,bigint,uuid,text,text,jsonb,uuid,boolean,uuid,text)'::regprocedure);
  if position(v_anchor in v_definition) = 0 then raise exception 'Unexpected recurring confirmation definition'; end if;
  execute replace(v_definition, v_anchor,
    E'  if v_template.recurrence_rule -> ''is_reminder'' = ''true''::jsonb then raise exception ''OCCURRENCE_NOT_FINANCIAL''; end if;\n' || v_anchor);
end;
$$;
