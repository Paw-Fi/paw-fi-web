create or replace function public.guard_recurring_count_rule_v1()
returns trigger
language plpgsql set search_path = ''
as $$
declare
  v_old jsonb;
  v_new jsonb := new.recurrence_rule;
  v_count integer;
  v_final date;
  v_count_writer boolean := false;
begin
  if tg_op = 'UPDATE' then v_old := old.recurrence_rule; end if;
  if not coalesce(v_old ? 'occurrence_count', false)
    and not coalesce(v_new ? 'occurrence_count', false) then return new; end if;

  v_count_writer := current_setting('moneko.recurring_count_series', true) = new.id::text
    and current_user = (select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
      where oid = 'public.set_recurring_count_v1(uuid,uuid,integer,timestamptz)'::regprocedure);

  -- Existing full-rule writers cannot remove or rebase a count on replay.
  -- A versioned command must eventually own changes to these protected fields.
  if v_old ? 'occurrence_count' and (new.is_recurring is not true or exists (
    select 1 from unnest(array['anchor_date', 'frequency', 'interval']) as field(key)
    where (v_new -> key) is distinct from (v_old -> key)
  ) or ((v_new -> 'occurrence_count') is distinct from (v_old -> 'occurrence_count')
    and v_count_writer is not true)) then
    raise exception 'OCCURRENCE_COUNT_RULE_CHANGE';
  end if;

  -- Until admission for mixed-version clients exists, do not accept new rules.
  if not coalesce(v_old ? 'occurrence_count', false) and v_count_writer is not true
    and not (tg_op = 'INSERT' and new.is_recurring is true
      and coalesce(auth.jwt() ->> 'role', '') = 'service_role'
      and coalesce(current_setting('moneko.recurring_count_create', true), '') = 'on') then
    raise exception 'OCCURRENCE_COUNT_WRITES_DISABLED';
  end if;

  if jsonb_typeof(v_new -> 'occurrence_count') is distinct from 'number' then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  v_count := (v_new ->> 'occurrence_count')::integer;
  v_final := public.recurring_final_slot_date_v1(
    (v_new ->> 'anchor_date')::date, v_new ->> 'frequency',
    coalesce((v_new ->> 'interval')::integer, 1), v_count);
  if v_final is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;

  if v_new ? 'stopped_at' then
    if not (v_old ? 'stopped_at') and current_user <> (
      select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
      where oid = 'public.stop_recurring_series_v1(uuid,uuid)'::regprocedure
    ) then raise exception 'OCCURRENCE_COUNT_RULE_CHANGE'; end if;
    v_final := least(v_final, (v_new ->> 'end_date')::date);
  end if;
  new.recurrence_rule := jsonb_set(v_new, '{end_date}', to_jsonb(v_final));
  return new;
end;
$$;

-- The trigger runs as the invoking writer, including the owner of the Stop RPC.
grant execute on function public.recurring_final_slot_date_v1(date, text, integer, integer)
  to service_role, authenticated;

create trigger guard_recurring_count_rule
before insert or update of recurrence_rule, is_recurring on public.expenses
for each row execute function public.guard_recurring_count_rule_v1();

create or replace function public.set_recurring_count_v1(
  p_actor uuid, p_series uuid, p_count integer, p_expected_updated_at timestamptz
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_series public.expenses%rowtype;
  v_rule jsonb;
  v_final date;
  v_previous_end date;
  v_wall_now timestamp;
  v_cutoff date;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_count is null or p_count < 1 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  select * into v_series from public.expenses
  where id = p_series and is_recurring is true and deleted_at is null for update;
  if not found or v_series.recurrence_rule is null then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_series.household_id is null and v_series.user_id is distinct from p_actor)
    or (v_series.household_id is not null and (
      public.is_member_of_household(v_series.household_id, p_actor) is not true
      or (v_series.user_id is distinct from p_actor and v_series.privacy_scope::text is distinct from 'full')
    )) then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;

  v_rule := v_series.recurrence_rule;
  if v_rule ? 'stopped_at' then raise exception 'OCCURRENCE_COUNT_RULE_CHANGE'; end if;
  if v_rule -> 'occurrence_count' = to_jsonb(p_count) then return v_rule; end if;
  if v_series.updated_at is distinct from p_expected_updated_at then raise exception 'OCCURRENCE_CONFLICT'; end if;
  v_final := public.recurring_final_slot_date_v1((v_rule ->> 'anchor_date')::date,
    v_rule ->> 'frequency', coalesce((v_rule ->> 'interval')::integer, 1), p_count);
  if v_final is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;

  v_wall_now := public.recurring_recipient_wall_now_v1(v_series.user_id, clock_timestamp());
  v_cutoff := v_wall_now::date - case when v_wall_now::time <
    coalesce(nullif(v_rule ->> 'due_time', '')::time, time '00:00') then 1 else 0 end;
  v_previous_end := least(v_cutoff, nullif(v_rule ->> 'end_date', '')::date);
  if public.calculate_next_occurrence_on_or_after((v_rule ->> 'anchor_date')::date,
      v_rule ->> 'frequency', coalesce((v_rule ->> 'interval')::integer, 1), v_previous_end, v_final + 1) is not null then
    raise exception 'OCCURRENCE_COUNT_WOULD_REMOVE_DUE_SLOT';
  end if;
  if exists (select 1 from public.recurring_occurrences
    where recurring_id = p_series and scheduled_occurrence_date > v_final) then
    raise exception 'OCCURRENCE_COUNT_WOULD_REMOVE_DUE_SLOT';
  end if;

  perform set_config('moneko.recurring_count_series', p_series::text, true);
  update public.expenses set recurrence_rule = v_rule || jsonb_build_object('occurrence_count', p_count),
    updated_at = clock_timestamp() where id = p_series returning recurrence_rule into v_rule;
  perform set_config('moneko.recurring_count_series', '', true);
  delete from public.notification_events where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_series::text and payload ->> 'occurrence_date' > v_final::text;
  return v_rule;
end;
$$;

revoke all on function public.set_recurring_count_v1(uuid, uuid, integer, timestamptz)
  from public, anon, authenticated, service_role;
