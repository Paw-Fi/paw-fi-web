-- Removing a member turns off the Space's reusable invite links (owner
-- decision, first audit A-16).
--
-- A reusable link admits everyone who has it, and it kept working after the
-- owner removed a member. The removed person opened the same link again and
-- was a member again; through an admin link even as admin.
--
-- The apps remove a member by deleting the membership row, so the rule lives
-- on that table: when a membership is ended by someone other than the member,
-- every reusable link of that Space that is still pending becomes 'revoked',
-- the status households-revoke-invite sets. The links are not deleted, so the
-- list of invitations keeps them. The owner or an admin creates a new link as
-- before.
--
-- Not a removal, so the links stay on:
-- - a member who leaves, or deletes their account (they end their own
--   membership);
-- - the deletion of the Space (its links are deleted with it, as before).
-- Invitations sent to one person are not changed.
--
-- No existing data is changed: links are turned off by removals from now on.
-- Rollback: drop trigger turn_off_reusable_invites_after_member_removed on
-- public.household_members; drop function
-- public.turn_off_reusable_invites_after_member_removed_v1();
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.turn_off_reusable_invites_after_member_removed_v1()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  update public.invites invite
  set status = 'revoked'
  from (
    select link.id
    from public.invites link
    where link.is_reusable
      and link.status = 'pending'
      and link.household_id in (
        select removed.household_id
        from removed
        -- Whoever leaves or deletes their account ends their own membership.
        where removed.user_id is distinct from (select auth.uid())
          -- A Space that is being deleted takes its links with it.
          and exists (select 1 from public.households space where space.id = removed.household_id)
      )
    -- In one order, so that two removals in the same Space cannot deadlock.
    -- Accepting an invitation locks the membership of its creator first and
    -- the invitation second, as a removal does here.
    order by link.id
    for update
  ) locked
  where invite.id = locked.id;
  return null;
end;
$$;
revoke all on function public.turn_off_reusable_invites_after_member_removed_v1() from public, anon, authenticated;

create or replace trigger turn_off_reusable_invites_after_member_removed
  after delete on public.household_members
  referencing old table as removed
  for each statement execute function public.turn_off_reusable_invites_after_member_removed_v1();

commit;
