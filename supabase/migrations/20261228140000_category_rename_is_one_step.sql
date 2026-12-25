-- Renaming a custom category happens completely or not at all (release audit L-8).
--
-- manage-user-categories renamed in about ten separate requests. When the new
-- name already had a category rule of its own, or was already hidden, one of
-- them hit a unique key: the transactions were renamed, the Pockets were not,
-- and every new try stopped at the same place. rename_user_category_v1 does
-- the same steps in one transaction. For the two clashes it keeps what the new
-- name already has, as rename_user_custom_category (no longer called) did.
--
-- Changes no existing data. Safe to run again.
-- Rollback: deploy the previous manage-user-categories, then
--   drop function if exists public.rename_user_category_v1(uuid, text, text, text, text);
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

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
      perform public.remap_envelope_category_links_v1(p_user_id, p_old_name, p_new_name);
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
