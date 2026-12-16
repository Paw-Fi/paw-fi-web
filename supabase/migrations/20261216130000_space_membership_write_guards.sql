-- Space membership and ownership write guards.
--
-- NOT A REPAIR: rows already changed through the gap below (a minted 'owner'
-- role, a rewritten membership, a changed owner_id) are left as they are.
-- No table records who changed them, so they cannot be reverted safely here;
-- audit them separately.
--
-- Before this migration, the row policies on household_members ("Owners and
-- admins can update member roles") and households ("Owners and admins can
-- update households") had no WITH CHECK, so their USING rule was the only
-- check on the new row. Through PostgREST:
-- 1. An admin could set a member's role to 'owner'.
-- 2. An admin could rewrite a membership's user_id (or household_id): the
--    member was removed, which only the owner may do, and any user became a
--    member without accepting an invite.
-- 3. An admin could set households.owner_id to themselves and so take the
--    Space: delete it (delete_household) and remove its real owner.
-- 4. An owner could set owner_id to a user who is not a member.
--
-- Mobile (household_service.dart) and Desktop (dashboard-spaces.ts) change
-- only household_members.role, to 'admin' or 'member', and never send
-- households.owner_id on update. Every server writer (Edge Functions with the
-- service role, SECURITY DEFINER functions such as add_owner_as_member,
-- households_accept_invite_v1 and delete_user_account) runs as another role
-- and is unaffected. The row policies are unchanged.
begin;

create or replace function public.households_guard_member_client_update_v1()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Not SECURITY DEFINER: current_user is the role that issued the UPDATE.
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if new.id is distinct from old.id
    or new.household_id is distinct from old.household_id
    or new.user_id is distinct from old.user_id
    or new.joined_at is distinct from old.joined_at
    or new.created_at is distinct from old.created_at
  then
    raise exception 'household_membership_identity_is_immutable'
      using errcode = '42501';
  end if;
  if new.role = 'owner' and old.role is distinct from 'owner' then
    raise exception 'household_owner_role_is_reserved'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.households_guard_member_client_update_v1() from public, anon, authenticated;

drop trigger if exists households_guard_member_client_update_v1 on public.household_members;
create trigger households_guard_member_client_update_v1
  before update on public.household_members
  for each row execute function public.households_guard_member_client_update_v1();

create or replace function public.households_guard_owner_client_update_v1()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Not SECURITY DEFINER: current_user is the role that issued the UPDATE.
  if current_user in ('authenticated', 'anon')
    and new.owner_id is distinct from old.owner_id
  then
    raise exception 'household_owner_is_immutable'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.households_guard_owner_client_update_v1() from public, anon, authenticated;

drop trigger if exists households_guard_owner_client_update_v1 on public.households;
create trigger households_guard_owner_client_update_v1
  before update of owner_id on public.households
  for each row execute function public.households_guard_owner_client_update_v1();

commit;
