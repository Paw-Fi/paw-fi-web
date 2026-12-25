-- Renaming a custom category happens completely or not at all (release audit L-8).
--
-- manage-user-categories renamed in about ten separate requests. When the new
-- name already had a category rule of its own, or was already hidden, one of
-- them hit a unique key: the transactions were renamed, the Pockets were not,
-- and every new try stopped at the same place. rename_user_category_v1 does
-- the same steps in one transaction. For the two clashes it keeps what the new
-- name already has, as rename_user_custom_category (no longer called) did.
--
-- A rename also changed what the Pockets of a shared Space count (second review,
-- point 8). Only the Pockets the user had made followed to the new name, and
-- they left the old name although other members had entries under it. Now every
-- Pocket of the user's Spaces counts the same entries before and after:
-- remap_envelope_category_links_v1 gets the new argument p_every_space_pocket.
-- Deleting a category calls it without, as before: the entries go to "other",
-- and other members' Pockets do not start to count all of "other".
--
-- Changes no existing data. Safe to run again.
-- Rollback: deploy the previous manage-user-categories, then
--   drop function if exists public.rename_user_category_v1(uuid, text, text, text, text);
--   drop function if exists public.remap_envelope_category_links_v1(uuid, text, text, boolean);
--   and run 20261219102000 again.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop function if exists public.remap_envelope_category_links_v1(uuid, text, text);
create or replace function public.remap_envelope_category_links_v1(
  p_user_id uuid,
  p_old_category text,
  p_new_category text,
  p_every_space_pocket boolean default false
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pockets uuid[];
  v_moved integer;
begin
  if p_user_id is null or p_old_category is null or p_new_category is null
     or p_old_category = p_new_category then
    return 0;
  end if;

  -- In a Space the user has left, their entries were renamed as well.
  v_pockets := array(
    select e.id
    from public.budget_envelopes e
    join public.envelope_category_links l
      on l.envelope_id = e.id and lower(trim(l.category)) = p_old_category
    where e.user_id = p_user_id
      or (p_every_space_pocket and e.household_id in (
        select m.household_id from public.household_members m where m.user_id = p_user_id
        union
        select x.household_id from public.expenses x
        where x.user_id = p_user_id and x.category = p_new_category
      ))
  );

  -- A Pocket that already tracks the new category keeps its one link. In a
  -- Space no second Pocket of the month starts to count the same entries.
  insert into public.envelope_category_links (envelope_id, category, updated_at)
  select e.id, p_new_category, now()
  from public.budget_envelopes e
  where e.id = any(v_pockets)
    and (e.household_id is null or not exists (
      select 1 from public.budget_envelopes other
      join public.envelope_category_links taken on taken.envelope_id = other.id
      where other.budget_id = e.budget_id and other.id <> e.id
        and lower(trim(taken.category)) = p_new_category
    ))
  on conflict (envelope_id, category) do nothing;

  -- In a Space the old name stays while somebody still has entries under it.
  delete from public.envelope_category_links l
  using public.budget_envelopes e
  where e.id = any(v_pockets) and l.envelope_id = e.id
    and lower(trim(l.category)) = p_old_category
    and (e.household_id is null or not exists (
      select 1 from public.expenses x
      where x.household_id = e.household_id and x.deleted_at is null
        and coalesce(x.type::text, 'expense') = 'expense'
        and lower(trim(x.category)) = p_old_category
    ));
  get diagnostics v_moved = row_count;
  return v_moved;
end;
$$;

revoke all on function public.remap_envelope_category_links_v1(uuid, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.remap_envelope_category_links_v1(uuid, text, text, boolean)
  to service_role;

-- Names arrive trimmed, in lower case and checked by manage-user-categories.
-- Returns false when the user has no such category.
create or replace function public.rename_user_category_v1(
  p_user_id uuid,
  p_old_name text,
  p_old_type text,
  p_new_name text,
  p_new_type text
) returns boolean
language plpgsql
security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
  v_color bigint;
  v_icon text;
begin
  select category.color_argb, category.icon_key into v_color, v_icon
  from public.user_transaction_categories category
  where category.user_id = p_user_id and category.name = p_old_name
    and category.transaction_type = p_old_type
  for update;
  if not found then
    return false;
  end if;
  if p_old_name = p_new_name and p_old_type = p_new_type then
    return true;
  end if;

  insert into public.user_transaction_categories as category
    (user_id, name, transaction_type, color_argb, icon_key)
  values (p_user_id, p_new_name, p_new_type, v_color, coalesce(v_icon, 'tag'))
  on conflict (user_id, name, transaction_type)
  do update set color_argb = excluded.color_argb, icon_key = excluded.icon_key;

  if p_old_name <> p_new_name then
    -- Recurring series first: their due slots follow the name as a relabel,
    -- not as a template edit.
    perform public.relabel_recurring_category_v1(p_user_id, p_old_name, p_new_name, p_old_type);
    update public.expenses entry
    set category = p_new_name
    where entry.user_id = p_user_id and entry.category = p_old_name
      and coalesce(entry.type::text, 'expense') = p_old_type and entry.deleted_at is null;

    perform public.rename_user_category_learning(p_user_id, p_old_type, p_old_name, p_new_name);
    update public.user_category_preferences remembered
    set category_name = p_new_name
    where remembered.user_id = p_user_id and remembered.transaction_type = p_old_type
      and remembered.category_name = p_old_name;

    -- A rule between the two names would point at itself.
    delete from public.user_category_remaps rule
    where rule.user_id = p_user_id and rule.transaction_type = p_old_type
      and (rule.from_category_name, rule.to_category_name)
        in ((p_old_name, p_new_name), (p_new_name, p_old_name));
    -- One rule per name: the one the new name already has stays.
    delete from public.user_category_remaps rule
    using public.user_category_remaps kept
    where rule.user_id = p_user_id and rule.transaction_type = p_old_type
      and rule.from_category_name = p_old_name
      and kept.user_id = p_user_id and kept.transaction_type = p_old_type
      and kept.from_category_name = p_new_name;
    update public.user_category_remaps rule
    set to_category_name = p_new_name
    where rule.user_id = p_user_id and rule.transaction_type = p_old_type
      and rule.to_category_name = p_old_name;
    update public.user_category_remaps rule
    set from_category_name = p_new_name
    where rule.user_id = p_user_id and rule.transaction_type = p_old_type
      and rule.from_category_name = p_old_name;

    if p_old_type = 'expense' then
      perform public.remap_envelope_category_links_v1(p_user_id, p_old_name, p_new_name, true);
    end if;
  end if;

  -- The new name may be hidden already: one mark is enough.
  delete from public.user_hidden_transaction_categories hidden
  using public.user_hidden_transaction_categories kept
  where hidden.user_id = p_user_id and hidden.category_name = p_old_name
    and hidden.transaction_type = p_old_type
    and kept.user_id = p_user_id and kept.category_name = p_new_name
    and kept.transaction_type = p_new_type;
  update public.user_hidden_transaction_categories hidden
  set category_name = p_new_name, transaction_type = p_new_type
  where hidden.user_id = p_user_id and hidden.category_name = p_old_name
    and hidden.transaction_type = p_old_type;

  delete from public.user_transaction_categories category
  where category.user_id = p_user_id and category.name = p_old_name
    and category.transaction_type = p_old_type;
  return true;
end;
$$;

revoke all on function public.rename_user_category_v1(uuid, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.rename_user_category_v1(uuid, text, text, text, text)
  to service_role;

commit;
