-- The maps on the creator performance page list the users behind a marker with
-- this function. It was written with the maps in April 2026 but exists neither
-- on Production nor on Dev, so the list always said "No users found for this
-- timezone" (audit S-W8).
--
-- It returns names and email addresses, so it answers only a signed-in user
-- with users.is_creator, like get_creator_trialing_users. Clients cannot write
-- that column, and creators can already read every profile (20261221091000).
--
-- Rollback: drop function public.get_creator_users_by_timezones(text[], boolean);
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.get_creator_users_by_timezones(
  p_timezones text[],
  p_daily_only boolean default false
) returns table (
  user_id uuid,
  email text,
  full_name text,
  preferred_timezone text,
  created_at timestamp with time zone
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.users as me
    where me.id = auth.uid() and me.is_creator
  ) then
    raise exception 'Unauthorized: Only creators can access user details'
      using errcode = '42501';
  end if;

  -- "Today" is the UTC day, as in get_creator_daily_signups_by_timezone.
  return query
  select u.id, u.email, u.full_name, c.preferred_timezone, u.created_at
  from public.user_contacts as c
  join public.users as u on u.id = c.user_id
  where c.preferred_timezone = any (p_timezones)
    and (
      not coalesce(p_daily_only, false)
      or (u.created_at at time zone 'UTC')::date = (now() at time zone 'UTC')::date
    )
  order by u.created_at desc;
end;
$$;

comment on function public.get_creator_users_by_timezones(text[], boolean) is
  'Users whose contact has one of these time zones, for the creator maps. Creators only.';

revoke all on function public.get_creator_users_by_timezones(text[], boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.get_creator_users_by_timezones(text[], boolean)
  to authenticated;

commit;
