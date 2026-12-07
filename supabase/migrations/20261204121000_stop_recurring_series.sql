create or replace function public.stop_recurring_series_v1(
  p_actor_user_id uuid,
  p_recurring_id uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_now timestamptz;
  v_wall_now timestamp;
  v_due_time time;
  v_cutoff date;
  v_rule jsonb;
begin
  if v_role <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;

  select * into v_template from public.expenses
  where id = p_recurring_id and deleted_at is null and is_recurring is true
    and recurrence_rule is not null
  for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;

  if (v_template.household_id is null and v_template.user_id is distinct from p_actor_user_id)
    or (v_template.household_id is not null and (
      public.is_member_of_household(v_template.household_id, p_actor_user_id) is not true
      or (v_template.user_id is distinct from p_actor_user_id
        and v_template.privacy_scope::text is distinct from 'full')
    )) then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;

  v_rule := v_template.recurrence_rule;
  if v_rule ? 'stopped_at' then return jsonb_build_object('recurrence_rule', v_rule); end if;

  v_now := clock_timestamp();
  v_wall_now := public.recurring_recipient_wall_now_v1(v_template.user_id, v_now);
  v_due_time := coalesce(nullif(v_rule ->> 'due_time', '')::time, time '00:00');
  v_cutoff := least(nullif(v_rule ->> 'end_date', '')::date,
    v_wall_now::date - case when v_wall_now::time < v_due_time then 1 else 0 end);
  v_rule := v_rule || jsonb_build_object('end_date', v_cutoff, 'stopped_at', v_now);

  perform set_config('moneko.recurring_stop_series', p_recurring_id::text, true);
  update public.expenses set recurrence_rule = v_rule, updated_at = v_now where id = p_recurring_id;
  perform set_config('moneko.recurring_stop_series', '', true);

  delete from public.notification_events where event_type = 'recurring_reminder'
    and is_sent is false and payload ->> 'expense_id' = p_recurring_id::text
    and payload ->> 'occurrence_date' > v_cutoff::text;

  return jsonb_build_object('recurrence_rule', v_rule);
end;
$$;

revoke all on function public.stop_recurring_series_v1(uuid, uuid) from public, anon, authenticated;
-- No client or service-role grant until stopped-series reads and UI are ready.
revoke all on function public.stop_recurring_series_v1(uuid, uuid) from service_role;

create or replace function public.guard_stopped_recurring_rule_v1()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.is_recurring is not true or new.recurrence_rule is null
    or (new.recurrence_rule ->> 'stopped_at')::timestamptz is distinct from (old.recurrence_rule ->> 'stopped_at')::timestamptz
    or exists (
    select 1 from unnest(array['anchor_date', 'frequency', 'end_date', 'due_time']) key
    where (new.recurrence_rule ->> key) is distinct from (old.recurrence_rule ->> key)
  ) or coalesce(new.recurrence_rule ->> 'interval', '1') is distinct from coalesce(old.recurrence_rule ->> 'interval', '1')
  then
    raise exception 'RECURRING_STOPPED_RULE_CHANGE';
  end if;
  return new;
end;
$$;

create trigger guard_stopped_recurring_rule
before update of recurrence_rule, is_recurring on public.expenses
for each row when (old.is_recurring is true and old.recurrence_rule ? 'stopped_at')
execute function public.guard_stopped_recurring_rule_v1();
