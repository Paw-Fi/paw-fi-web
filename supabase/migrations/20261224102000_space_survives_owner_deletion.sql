-- A shared Space survives when its owner deletes their account.
--
-- households.owner_id cascades, so the Space and its split history went with
-- the owner's account for every member. The member who joined first after the
-- owner now becomes the owner, and the Space's wallets, budgets and Pockets
-- the owner created move to them. What any deleted member recorded (their
-- transactions and transfers) is still deleted, as before. A Space without
-- another member is still deleted with the account.
--
-- Deleting any member also removed their split shares, and with them the
-- "finalized" mark of those splits, so every settlement read of the Space
-- failed (settlement_data_incomplete_split_group). The other members' shares
-- are unchanged, so the mark is kept.
-- Rollback: re-create delete_user_account() from
-- 20261205000000_production_schema_baseline.sql.
begin;

create or replace function public.delete_user_account() returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  current_user_id uuid;
  reset_result jsonb;
  v_failure text;
  v_space record;
  v_kept_space_ids uuid[] := '{}'::uuid[];
  v_finalized_splits jsonb;
begin
  current_user_id := auth.uid();
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  for v_space in
    select household.id, successor.user_id as successor_id
    from public.households household
    cross join lateral (
      select member.user_id
      from public.household_members member
      where member.household_id = household.id
        and member.user_id <> current_user_id
      order by member.joined_at nulls last, member.created_at, member.id
      limit 1
    ) successor
    where household.owner_id = current_user_id
    order by household.id
    for update of household
  loop
    update public.household_members
    set role = 'owner'
    where household_id = v_space.id and user_id = v_space.successor_id;
    update public.households
    set owner_id = v_space.successor_id
    where id = v_space.id;
    -- Before the reset below, which deletes every budget of the user.
    update public.budgets
    set user_id = v_space.successor_id
    where household_id = v_space.id and user_id = current_user_id;
    update public.budget_envelopes
    set user_id = v_space.successor_id
    where household_id = v_space.id and user_id = current_user_id;
    v_kept_space_ids := v_kept_space_ids || v_space.id;
  end loop;

  reset_result := public.reset_user_financial_data();
  if coalesce((reset_result ->> 'success')::boolean, false) is not true then
    v_failure := coalesce(reset_result ->> 'message', 'Failed to delete account');
    -- Undoes the handover above.
    raise exception 'account_reset_failed';
  end if;

  if cardinality(v_kept_space_ids) > 0 then
    -- A wallet linked to the user's bank cannot belong to someone else.
    delete from public.bank_accounts bank_account
    using public.accounts wallet
    where wallet.linked_bank_account_id = bank_account.id
      and wallet.household_id = any(v_kept_space_ids)
      and bank_account.user_id = current_user_id;
    update public.accounts wallet
    set user_id = household.owner_id
    from public.households household
    where household.id = wallet.household_id
      and wallet.household_id = any(v_kept_space_ids)
      and wallet.user_id = current_user_id;
  end if;

  delete from public.user_contacts
  where user_id = current_user_id;

  select coalesce(jsonb_agg(to_jsonb(finalized)), '[]'::jsonb)
  into v_finalized_splits
  from public.household_settlement_finalized_split_groups finalized
  where exists (
    select 1 from public.expense_split_lines line
    where line.split_group_id = finalized.split_group_id
      and line.user_id = current_user_id
  );

  delete from auth.users
  where id = current_user_id;

  if not found then
    v_failure := 'User not found';
    raise exception 'account_user_missing';
  end if;

  insert into public.household_settlement_finalized_split_groups
  select finalized.*
  from jsonb_populate_recordset(
    null::public.household_settlement_finalized_split_groups,
    v_finalized_splits
  ) finalized
  where exists (
    select 1 from public.expense_split_groups split_group
    where split_group.id = finalized.split_group_id
  )
  on conflict (split_group_id) do nothing;

  return jsonb_build_object(
    'success', true,
    'message', 'Account deleted successfully',
    'storage_cleanup_queued', true
  );
exception
  when others then
    return jsonb_build_object(
      'success', false,
      'message', coalesce(v_failure, 'Failed to delete account')
    );
end;
$$;

commit;
