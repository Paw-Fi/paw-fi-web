create or replace function public.recurring_series_has_history_v1(p_recurring_id uuid)
returns boolean
language sql volatile set search_path = ''
as $$
  select exists (select 1 from public.recurring_occurrences where recurring_id = p_recurring_id)
    or exists (select 1 from public.expenses where parent_recurring_id = p_recurring_id
      and id <> p_recurring_id);
$$;

revoke all on function public.recurring_series_has_history_v1(uuid) from public, anon, authenticated;

create or replace function public.guard_user_recurring_series_delete_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if public.recurring_series_has_history_v1(old.id) then
    raise exception 'RECURRING_HAS_HISTORY';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_user_recurring_series_delete_v1() from public, anon, authenticated;

create trigger guard_user_recurring_series_delete
before update of deleted_at on public.expenses
for each row when (old.is_recurring is true and old.deleted_at is null
  and new.deleted_at is not null and new.deleted_reason = 'user_deleted')
execute function public.guard_user_recurring_series_delete_v1();

create or replace function public.delete_recurring_series_v1(
  p_actor_user_id uuid,
  p_recurring_id uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
begin
  if v_role <> 'service_role' or p_actor_user_id is null then
    raise exception 'RECURRING_DELETE_UNAUTHORIZED';
  end if;

  -- The occurrence RPCs take the same template lock before mutating a cycle.
  select * into v_template from public.expenses
  where id = p_recurring_id and is_recurring is true and recurrence_rule is not null
  for update;
  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND',
      'error', 'Recurring template not found');
  end if;

  if (v_template.household_id is null and v_template.user_id is distinct from p_actor_user_id)
    or (v_template.household_id is not null and (
      public.is_member_of_household(v_template.household_id, p_actor_user_id) is not true
      or (v_template.user_id is distinct from p_actor_user_id
        and v_template.privacy_scope::text is distinct from 'full')
    )) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED',
      'error', 'Not authorized to delete this recurring template');
  end if;

  if public.recurring_series_has_history_v1(p_recurring_id) then
    return jsonb_build_object('success', false, 'code', 'RECURRING_HAS_HISTORY',
      'error', 'A recurring series with history cannot be deleted.');
  end if;

  if v_template.deleted_at is not null then
    if v_template.deleted_reason = 'user_deleted' then
      return jsonb_build_object('success', true, 'deleted', true,
        'deletedOccurrenceTransactionCount', 0);
    end if;
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND',
      'error', 'Recurring template not found');
  end if;

  delete from public.recurring_transaction_reminders_sent where expense_id = p_recurring_id;
  delete from public.notification_events where event_type = 'recurring_reminder'
    and is_sent is false and payload ->> 'expense_id' = p_recurring_id::text;

  update public.expenses set deleted_at = clock_timestamp(),
    deleted_reason = 'user_deleted', updated_at = clock_timestamp()
  where id = p_recurring_id;
  return jsonb_build_object('success', true, 'deleted', true,
    'deletedOccurrenceTransactionCount', 0);
end;
$$;

revoke all on function public.delete_recurring_series_v1(uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_recurring_series_v1(uuid, uuid) to service_role;
