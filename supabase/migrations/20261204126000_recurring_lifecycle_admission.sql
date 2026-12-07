create or replace function public.dispatch_recurring_lifecycle_v1(p_operation text, p_args jsonb)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if coalesce(current_setting('moneko.recurring_lifecycle_writes', true), '') <> 'on' then
    raise exception 'RECURRING_WRITES_DISABLED';
  end if;

  case p_operation
    when 'stop_recurring_series_v1' then
      return public.stop_recurring_series_v1((p_args ->> 'p_actor_user_id')::uuid,
        (p_args ->> 'p_recurring_id')::uuid);
    when 'set_recurring_count_v1' then
      return public.set_recurring_count_v1((p_args ->> 'p_actor')::uuid,
        (p_args ->> 'p_series')::uuid, (p_args ->> 'p_count')::integer,
        (p_args ->> 'p_expected_updated_at')::timestamptz);
    when 'complete_recurring_reminder_v1' then
      return public.complete_recurring_reminder_v1((p_args ->> 'p_actor')::uuid,
        (p_args ->> 'p_series')::uuid, (p_args ->> 'p_scheduled')::date,
        (p_args ->> 'p_completion_date')::date, p_args ->> 'p_notes', p_args ->> 'p_request_id');
    when 'revise_recurring_reminder_completion_v1' then
      return public.revise_recurring_reminder_completion_v1((p_args ->> 'p_actor')::uuid,
        (p_args ->> 'p_series')::uuid, (p_args ->> 'p_scheduled')::date,
        (p_args ->> 'p_completion_date')::date, p_args ->> 'p_notes', p_args ->> 'p_request_id',
        (p_args ->> 'p_expected_updated_at')::timestamptz, (p_args ->> 'p_undo')::boolean);
    else raise exception 'OCCURRENCE_INVALID_INPUT';
  end case;
end;
$$;

revoke all on function public.dispatch_recurring_lifecycle_v1(text, jsonb) from public, anon, authenticated;
grant execute on function public.dispatch_recurring_lifecycle_v1(text, jsonb) to service_role;
