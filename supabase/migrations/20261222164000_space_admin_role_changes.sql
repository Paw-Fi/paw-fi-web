-- Owner decision (2026-12-22): a Space admin may promote and demote plain
-- members only. Changing an admin's role, including one's own, is for the
-- Space owner; granting 'owner' stays refused.
--
-- The row policy "Owners and admins can update member roles" lets an admin
-- update every membership except the owner's, so an admin could demote
-- another admin or themselves. The client-update guard now also refuses an
-- update of a membership whose current role is not 'member' unless the caller
-- owns the Space. It raises 42501 like its other refusals: Mobile does not
-- read the updated row back, so a silent zero-row update would look like a
-- success there. As a row trigger it sees the current, locked row, so a
-- member the owner has just promoted cannot be demoted by an admin's
-- concurrent request.
--
-- The function is the 20261216130000 definition with only that check added.
-- It applies to client roles only; the server's two writers of a role
-- (add_owner_as_member and households_accept_invite_v1) only insert. Leaving
-- a Space and removing a member are deletes and are unchanged, as are the
-- row policies and the trigger itself.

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
  if old.role is distinct from 'member'
    and not public.is_owner_of_household(old.household_id)
  then
    raise exception 'household_admin_role_change_requires_owner'
      using errcode = '42501';
  end if;
  return new;
end;
$$;
