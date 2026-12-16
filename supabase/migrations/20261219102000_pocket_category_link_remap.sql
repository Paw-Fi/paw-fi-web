-- Renaming or deleting a custom category re-points the user's Pocket category
-- links in every saved month. The Edge Function listed the user's envelope ids
-- and sent them in the request URL, which fails ("URI too long") once a user
-- has a few hundred saved Pocket months, after the transactions were already
-- relabelled. One statement pair in one database transaction has no such limit
-- and cannot half-apply. No existing data changes; the revision triggers on
-- envelope_category_links still run for every changed link.

create or replace function public.remap_envelope_category_links_v1(
  p_user_id uuid,
  p_old_category text,
  p_new_category text
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_moved integer;
begin
  if p_user_id is null or p_old_category is null or p_new_category is null
     or p_old_category = p_new_category then
    return 0;
  end if;

  -- A Pocket that already tracks the new category keeps its one link.
  insert into public.envelope_category_links (envelope_id, category, updated_at)
  select l.envelope_id, p_new_category, now()
  from public.envelope_category_links l
  join public.budget_envelopes e on e.id = l.envelope_id
  where e.user_id = p_user_id and l.category = p_old_category
  on conflict (envelope_id, category) do nothing;

  delete from public.envelope_category_links l
  using public.budget_envelopes e
  where e.id = l.envelope_id and e.user_id = p_user_id and l.category = p_old_category;
  get diagnostics v_moved = row_count;
  return v_moved;
end;
$$;

revoke all on function public.remap_envelope_category_links_v1(uuid, text, text) from public, anon, authenticated;
grant execute on function public.remap_envelope_category_links_v1(uuid, text, text) to service_role;
