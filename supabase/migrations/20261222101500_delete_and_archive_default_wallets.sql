-- Wallet deletion and archiving rules (owner decisions 2026-12-22).
--
-- 1. Any default wallet may be deleted or archived, including the last one of
--    its scope and currency: wallets are optional and a transaction may be
--    unassigned (account_id null).
--    - delete_wallet_hard no longer refuses a default wallet without a
--      replacement ("Add another wallet before deleting the default wallet").
--      When a replacement exists it still becomes the default (active, same
--      scope and currency, same order as before); in a Shared Space any
--      member's wallet qualifies, as resolve_default_account reads Space
--      defaults per Space, while a personal replacement stays the owner's.
--      Without one that scope and currency has no default: saves stay
--      unassigned.
--      The successor is locked with FOR NO KEY UPDATE SKIP LOCKED (a wallet
--      another transaction deletes or updates is passed over) and promoted only while the scope and currency
--      still have no active default; a lost race leaves no promotion instead
--      of failing the deletion.
--    - prevent_system_account_mutation no longer refuses archiving a
--      non-system default ("Default account cannot be archived"); archiving
--      clears is_default as it did for system wallets. Nothing is promoted.
-- 2. In a Shared Space only the wallet's creator (accounts.user_id), the
--    Space owner or a Space admin may delete or archive it, the rule shared
--    expenses follow (20261217100000): delete_wallet_hard answers
--    SPACE_ROLE_REQUIRED, the new guard_client_account_write trigger refuses
--    a direct client archive, and the "Accounts delete by scope" policy
--    refuses a direct client delete. The delete-wallet and archive-wallet
--    Edge Functions check the same rule. Personal wallets are unchanged.
-- 3. A direct client write (PostgREST as authenticated or anon) can no longer
--    change an account's user_id or household_id. The update policy only
--    requires Space membership, so a member could otherwise make another
--    member's Space wallet their own, or pull it out of the Space, and then
--    archive or delete it as its creator. No client writes accounts
--    directly; the Edge Functions (service_role) and SECURITY DEFINER
--    functions (run as their owner) are not affected.
--
-- Unchanged: the system-wallet refusals, scope and membership checks, what a
-- deletion does to the wallet's transactions (soft-deleted and unbound),
-- transfers (deleted) and linked bank account (disabled unless shared), and
-- the settled-expense lock.
--
-- Definitions: 20261205000000_production_schema_baseline.sql (verified
-- identical to Production on 2026-12-22) plus the changes above. CREATE OR
-- REPLACE keeps owner (postgres), SECURITY DEFINER, search_path, grants
-- (EXECUTE: postgres, service_role) and the accounts trigger.
-- guard_client_account_write is new and SECURITY INVOKER on purpose: it
-- tells a direct client write by current_user, which inside a SECURITY
-- DEFINER function (prevent_system_account_mutation included) is always the
-- owner. auth.uid() cannot tell them apart: the JWT claims are also set
-- inside definer functions a user calls.
-- Deploy this migration before the delete-wallet and archive-wallet Edge
-- Functions.
-- Rollback: re-run the baseline definitions and policy, and drop the
-- accounts_guard_client_write trigger and its function.

begin;

set local lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.delete_wallet_hard(p_account_id uuid, p_user_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_account record;
  v_replacement_account_id uuid;
  v_transaction_ids uuid[] := '{}'::uuid[];
  v_transfer_ids uuid[] := '{}'::uuid[];
  v_linked_bank_account_id uuid;
  v_bank_connection_id uuid;
  v_bank_provider text;
  v_bank_account_status text;
begin
  if p_account_id is null or p_user_id is null then
    return jsonb_build_object(
      'success', false,
      'error', 'Valid accountId and userId are required',
      'code', 'VALIDATION_ERROR'
    );
  end if;

  select a.*
  into v_account
  from public.accounts a
  where a.id = p_account_id
  for update;

  if not found then
    return jsonb_build_object(
      'success', false,
      'error', 'Account not found',
      'code', 'NOT_FOUND'
    );
  end if;

  if v_account.is_system then
    return jsonb_build_object(
      'success', false,
      'error', 'System wallet cannot be deleted',
      'code', 'VALIDATION_ERROR'
    );
  end if;

  if v_account.household_id is null then
    if v_account.user_id is distinct from p_user_id then
      return jsonb_build_object(
        'success', false,
        'error', 'Forbidden',
        'code', 'UNAUTHORIZED'
      );
    end if;
  elsif not exists (
    select 1
    from public.household_members hm
    where hm.household_id = v_account.household_id
      and hm.user_id = p_user_id
  ) then
    return jsonb_build_object(
      'success', false,
      'error', 'Forbidden',
      'code', 'UNAUTHORIZED'
    );
  -- space_wallet_manager: only the wallet's creator, the Space owner or a
  -- Space admin deletes a Shared-Space wallet.
  elsif v_account.user_id is distinct from p_user_id
    and not exists (
      select 1
      from public.household_members hm
      where hm.household_id = v_account.household_id
        and hm.user_id = p_user_id
        and hm.role in ('owner', 'admin')
    ) then
    return jsonb_build_object(
      'success', false,
      'error', 'Only the person who added this wallet, the Space owner or a Space admin can delete it',
      'code', 'SPACE_ROLE_REQUIRED'
    );
  end if;

  if v_account.is_default then
    select a.id
    into v_replacement_account_id
    from public.accounts a
    where a.household_id is not distinct from v_account.household_id
      -- space_default_handover: in a Space any member's wallet may take
      -- over, as resolve_default_account reads Space defaults.
      and (v_account.household_id is not null or a.user_id = v_account.user_id)
      and a.currency = v_account.currency
      and a.is_archived = false
      and a.id <> p_account_id
    order by a.is_system desc, lower(a.name) asc, a.id asc
    limit 1
    -- default_handover_race: a wallet another transaction is deleting or
    -- updating is passed over instead of waited for. NO KEY UPDATE does not
    -- conflict with the KEY SHARE lock an open expense write referencing the
    -- wallet holds, so such a wallet still takes over.
    for no key update skip locked;
    -- default_wallet_deletable: with no replacement the scope and currency
    -- are left without a default wallet; saves stay unassigned.
  end if;

  select coalesce(array_agg(e.id order by e.created_at, e.id), '{}'::uuid[])
  into v_transaction_ids
  from public.expenses e
  where e.account_id = p_account_id;

  select coalesce(array_agg(t.id order by t.created_at, t.id), '{}'::uuid[])
  into v_transfer_ids
  from public.account_transfers t
  where t.from_account_id = p_account_id
     or t.to_account_id = p_account_id;

  v_linked_bank_account_id := v_account.linked_bank_account_id;
  if v_linked_bank_account_id is not null then
    select ba.bank_connection_id, ba.provider
    into v_bank_connection_id, v_bank_provider
    from public.bank_accounts ba
    where ba.id = v_linked_bank_account_id
    for update;

    if v_bank_connection_id is null then
      v_bank_account_status := 'missing';
    elsif exists (
      select 1
      from public.accounts a
      where a.id <> p_account_id
        and a.linked_bank_account_id = v_linked_bank_account_id
        and a.is_archived = false
    ) then
      v_bank_account_status := 'kept_shared_wallet';
    else
      update public.bank_accounts
      set
        status = 'disabled',
        updated_at = now()
      where id = v_linked_bank_account_id;

      v_bank_account_status := 'disabled';
    end if;
  end if;

  update public.expenses
  set
    deleted_at = now(),
    deleted_reason = 'user_deleted',
    account_id = null,
    bank_account_id = null,
    raw_provider_payload = null,
    updated_at = now()
  where id = any(v_transaction_ids);

  delete from public.account_transfers t
  where t.id = any(v_transfer_ids);

  delete from public.accounts a
  where a.id = p_account_id;

  if v_replacement_account_id is not null then
    -- default_handover_race: promote only while the scope and currency have
    -- no active default (the keys of idx_accounts_default_*_currency). A
    -- default another writer set wins; losing the race leaves no promotion
    -- instead of failing the deletion.
    if exists (
      select 1
      from public.accounts a
      where a.is_default
        and a.is_archived = false
        and a.household_id is not distinct from v_account.household_id
        and (v_account.household_id is not null or a.user_id = v_account.user_id)
        and upper(btrim(a.currency)) = upper(btrim(v_account.currency))
    ) then
      v_replacement_account_id := null;
    else
      begin
        update public.accounts
        set
          is_default = true,
          updated_at = now()
        where id = v_replacement_account_id;
      exception
        when unique_violation or deadlock_detected then
          v_replacement_account_id := null;
      end;
    end if;
  end if;

  return jsonb_build_object(
    'success', true,
    'data', jsonb_build_object(
      'id', p_account_id,
      'deleted', true,
      'transactionIds', to_jsonb(v_transaction_ids),
      'transactionCount', cardinality(v_transaction_ids),
      'transferIds', to_jsonb(v_transfer_ids),
      'transferCount', cardinality(v_transfer_ids),
      'replacementDefaultAccountId', v_replacement_account_id,
      'bank', jsonb_build_object(
        'linkedBankAccountId', v_linked_bank_account_id,
        'bankConnectionId', v_bank_connection_id,
        'provider', v_bank_provider,
        'bankAccountStatus', v_bank_account_status,
        'bankConnectionStatus', null
      )
    )
  );
end;
$$;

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
    new.user_id is distinct from old.user_id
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

-- Direct client writes (PostgREST as authenticated or anon) only; Edge
-- Functions run as service_role and SECURITY DEFINER functions as their
-- owner. SECURITY INVOKER so current_user is the writer's role.
CREATE OR REPLACE FUNCTION public.guard_client_account_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  -- client_account_scope: a wallet keeps its creator and its scope.
  if new.user_id is distinct from old.user_id
     or new.household_id is distinct from old.household_id then
    raise exception 'ACCOUNT_SCOPE_IMMUTABLE' using errcode = '42501';
  end if;

  -- space_wallet_manager: only the wallet's creator, the Space owner or a
  -- Space admin archives a Shared-Space wallet.
  if old.is_archived = false
     and new.is_archived = true
     and old.household_id is not null
     and old.user_id is distinct from auth.uid()
     and not public.is_admin_or_owner_of_household(old.household_id, auth.uid()) then
    raise exception 'SPACE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  return new;
end;
$$;

REVOKE ALL ON FUNCTION public.guard_client_account_write() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS accounts_guard_client_write ON public.accounts;
CREATE TRIGGER accounts_guard_client_write BEFORE UPDATE ON public.accounts FOR EACH ROW EXECUTE FUNCTION public.guard_client_account_write();

DROP POLICY "Accounts delete by scope" ON public.accounts;
CREATE POLICY "Accounts delete by scope" ON public.accounts FOR DELETE USING ((((household_id IS NULL) AND (user_id = auth.uid())) OR ((household_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.household_members hm
  WHERE ((hm.household_id = accounts.household_id) AND (hm.user_id = auth.uid())
    -- space_wallet_manager
    AND ((accounts.user_id = auth.uid()) OR (hm.role IN ('owner', 'admin')))))))));

commit;
