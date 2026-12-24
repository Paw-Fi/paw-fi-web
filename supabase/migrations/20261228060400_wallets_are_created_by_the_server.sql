-- A signed-in client no longer creates a wallet, or makes an archived one
-- active again, by writing the accounts table itself (release audit S-B12).
--
-- The free plan allows two active wallets per Personal scope or Space.
-- save-wallet and restore-wallet apply that limit; the table did not. Its
-- insert policy let every signed-in user add wallets to their own scope or to
-- a Space they belong to, and an update could set is_archived back to false,
-- so one direct API call passed the limit.
--
-- - anon and authenticated lose INSERT on accounts. Every wallet is created by
--   save-wallet with the service role (bank linking, bots and imports go
--   through it too); no app inserts into the table.
-- - guard_client_account_write refuses a client that sets is_archived from
--   true to false, with WALLET_RESTORE_GOES_THROUGH_SERVER (42501).
--   restore-wallet does that with the service role, after it applied the
--   limit. The function is the 20261222101500 definition with only that check
--   added; replacing it keeps its owner and its grants.
--
-- Clients still read, rename, archive and delete wallets as before. No data is
-- changed: users who already have more than two wallets keep them all.
-- Rollback: grant insert on public.accounts to anon, authenticated; re-create
-- guard_client_account_write from 20261222101500.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

revoke insert on table public.accounts from anon, authenticated;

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

  -- free_wallet_limit: an archived wallet becomes active again only through
  -- restore-wallet, which applies the free plan's wallet limit.
  if old.is_archived = true and new.is_archived = false then
    raise exception 'WALLET_RESTORE_GOES_THROUGH_SERVER' using errcode = '42501';
  end if;

  return new;
end;
$$;

REVOKE ALL ON FUNCTION public.guard_client_account_write() FROM PUBLIC, anon, authenticated;

commit;
