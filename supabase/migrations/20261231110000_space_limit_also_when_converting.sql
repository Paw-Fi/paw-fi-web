-- The free plan's Space limit also holds when a private Space becomes shared.
--
-- Free includes one private and one shared Space. That was checked only when a
-- Space is created, so creating private Spaces and turning each into a shared
-- one gave any number of shared Spaces without Plus.
--
-- What changes: enforce_free_plan_owned_space_limit also runs when is_portfolio
-- changes, no longer counts the Space it is checking, and checks the Spaces of
-- one owner one after the other. The rest of it is the
-- baseline definition (20261205000000), the only place that defines it, with
-- the same messages: the apps recognize them.
-- CREATE OR REPLACE keeps the owner, the rights and the insert trigger. No
-- stored row changes: Spaces somebody already has stay, and every other edit of
-- them (name, cover, split) is not checked.
--
-- Rollback: drop trigger households_enforce_space_limit_on_conversion.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.enforce_free_plan_owned_space_limit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  existing_count integer;
begin
  if new.owner_id is null then
    return new;
  end if;

  if public.user_has_plus_entitlement(new.owner_id) then
    return new;
  end if;

  -- One at a time per owner: two requests at once would each miss the other's.
  perform pg_advisory_xact_lock(hashtextextended('owned_space_limit:' || new.owner_id::text, 0));

  select count(*)
    into existing_count
  from public.households h
  where h.owner_id = new.owner_id
    and h.is_portfolio = new.is_portfolio
    and h.id is distinct from new.id;

  if existing_count >= 1 then
    if new.is_portfolio then
      raise exception 'Moneko Plus is required to create more than one private space.'
        using errcode = 'P0001';
    end if;

    raise exception 'Moneko Plus is required to create more than one shared space.'
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_free_plan_owned_space_limit() from public, anon, authenticated;

drop trigger if exists households_enforce_space_limit_on_conversion on public.households;
create trigger households_enforce_space_limit_on_conversion
  before update on public.households
  for each row
  when (old.is_portfolio is distinct from new.is_portfolio)
  execute function public.enforce_free_plan_owned_space_limit();

commit;
