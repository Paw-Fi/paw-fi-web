-- A shared Space survives when its owner deletes their account.
--
-- households.owner_id cascades, so the Space and its split history went with
-- the owner's account for every member. The member who joined first after the
-- owner now becomes the owner, and the Space's wallets, budgets and Pockets
-- the owner created move to them. What any deleted member recorded (their
-- transactions and transfers) is still deleted, as before. A Space without
-- another member is still deleted with the account.
--
-- A wallet of any deleted member that holds what others recorded could not be
-- deleted, so their account deletion always failed; it moves to the Space's
-- owner. An old automatic ("system") wallet may change its owner here only.
--
-- Deleting any member also removed their split shares, and with them the
-- "finalized" mark of those splits, so every settlement read of the Space
-- failed (settlement_data_incomplete_split_group). The other members' shares
-- are unchanged, so the mark is kept.
--
-- A member who joined through an invite, or had Plus through a Space's owner,
-- could not delete their account either (accepted_requires_user,
-- subscription_events_user_id_fkey); that works now.
-- Rollback: re-create delete_user_account() from
-- 20261205000000_production_schema_baseline.sql and
-- prevent_system_account_mutation() from
-- 20261222101500_delete_and_archive_default_wallets.sql.
begin;

CREATE OR REPLACE FUNCTION public.prevent_system_account_mutation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if tg_op = 'DELETE' then
    if old.is_system then
      if old.user_id::text = any(
        string_to_array(
          coalesce(current_setting('moneko.deleting_user_ids', true), ''),
          ','
        )
      ) then
        return old;
      end if;

      if old.household_id is not null
        and old.household_id::text = any(
          string_to_array(
            coalesce(current_setting('moneko.deleting_household_ids', true), ''),
            ','
          )
        ) then
        return old;
      end if;

      raise exception 'System account cannot be deleted';
    end if;

    return old;
  end if;

  -- default_wallet_archivable: an archived wallet stops being the default.
  if tg_op = 'UPDATE'
     and old.is_default
     and old.is_archived = false
     and new.is_archived = true then
    new.is_default := false;
  end if;

  if old.is_system and (
    -- account_deletion_handover: a deleted account's Space wallet moves on.
    (new.user_id is distinct from old.user_id
      and not (old.household_id is not null
        and old.user_id::text = any(string_to_array(
          coalesce(current_setting('moneko.deleting_user_ids', true), ''), ','))))
    or new.household_id is distinct from old.household_id
    or new.currency is distinct from old.currency
    or new.is_system is distinct from old.is_system
    or new.linked_bank_account_id is distinct from old.linked_bank_account_id
  ) then
    raise exception 'System account scope cannot be modified';
  end if;

  return new;
end;
$$;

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
  v_wallet_ids uuid[];
  v_finalized_splits jsonb;
  v_borrowers jsonb;
  v_borrower jsonb;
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

  -- The reset cleared this; without it no automatic wallet may move or go.
  perform set_config('moneko.deleting_user_ids', current_user_id::text, true);
  select coalesce(array_agg(wallet.id), '{}'::uuid[])
  into v_wallet_ids
  from public.accounts wallet
  join public.households household on household.id = wallet.household_id
  where wallet.user_id = current_user_id
    and household.owner_id <> current_user_id
    and (
      household.id = any(v_kept_space_ids)
      -- The user's own rows are gone by now; these are other members'.
      or exists (select 1 from public.expenses expense where expense.account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.from_account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.to_account_id = wallet.id)
    );
  if cardinality(v_wallet_ids) > 0 then
    -- A wallet linked to the user's bank cannot belong to someone else.
    delete from public.bank_accounts bank_account
    using public.accounts wallet
    where wallet.linked_bank_account_id = bank_account.id
      and wallet.id = any(v_wallet_ids)
      and bank_account.user_id = current_user_id;
    update public.accounts wallet
    set user_id = household.owner_id, previous_bank_account = null
    from public.households household
    where household.id = wallet.household_id
      and wallet.id = any(v_wallet_ids);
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

  -- Whoever had Plus through this user loses it, as when the Space was
  -- deleted, unless the Space's new owner has Plus. The user's own row goes
  -- first: ending a borrowed Plus logs an event, which is refused once the
  -- account is gone.
  delete from public.subscriptions
  where user_id = current_user_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', subscription.user_id,
    'household_id', subscription.bound_to_household_id
  ) order by subscription.user_id), '[]'::jsonb)
  into v_borrowers
  from public.subscriptions subscription
  where subscription.bound_to_user_id = current_user_id
    or subscription.bound_to_household_id = any(v_kept_space_ids);
  for v_borrower in select value from jsonb_array_elements(v_borrowers) loop
    perform public.remove_household_subscription_binding(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;
  for v_borrower in
    select borrower.value
    from jsonb_array_elements(v_borrowers) borrower
    join public.household_members member
      on member.user_id = (borrower.value ->> 'user_id')::uuid
      and member.household_id = (borrower.value ->> 'household_id')::uuid
    join public.subscriptions subscription
      on subscription.user_id = member.user_id
      and subscription.bound_to_user_id is null
    where member.household_id = any(v_kept_space_ids)
  loop
    perform public.bind_user_to_household_subscription(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;

  -- An accepted invite must name its user (accepted_requires_user).
  delete from public.invites
  where invited_user_id = current_user_id and status = 'accepted';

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
