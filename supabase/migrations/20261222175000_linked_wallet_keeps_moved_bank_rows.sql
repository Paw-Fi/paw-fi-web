-- Linking a wallet to a bank account puts the account's earlier rows into that
-- wallet and its Space (save-wallet, and every sync). A row the user had moved
-- to a private Space while the account had no wallet yet was pulled back as well
-- (rows of shared Spaces are normally split, and split rows are skipped):
-- only a recorded wallet choice (user_overrides.account_id) was respected, not
-- a recorded Space (user_overrides.household_id).
--
-- The definition is the one from 20261205000000_production_schema_baseline.sql
-- with only that condition added. Signature and grants are unchanged. No data
-- is changed. Rollback: re-run the definition from that file.

begin;

set local lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.rebind_bank_account_expenses_to_wallet(p_user_id uuid, p_provider text, p_bank_account_id uuid, p_wallet_id uuid, p_household_id uuid DEFAULT NULL::uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_updated integer := 0;
  v_wallet_currency text;
begin
  select account.currency
  into v_wallet_currency
  from public.accounts account
  join public.bank_accounts bank_account
    on bank_account.id = p_bank_account_id
  where account.id = p_wallet_id
    and account.user_id = p_user_id
    and account.household_id is not distinct from p_household_id
    and account.linked_bank_account_id = p_bank_account_id
    and upper(nullif(btrim(bank_account.currency), '')) = account.currency
    and account.is_archived = false
  limit 1;

  if v_wallet_currency is null then
    return 0;
  end if;

  update public.expenses expense
  set account_id = p_wallet_id,
      household_id = p_household_id,
      updated_at = clock_timestamp()
  where expense.user_id = p_user_id
    and expense.provider = p_provider
    and expense.bank_account_id = p_bank_account_id
    and upper(nullif(btrim(coalesce(expense.currency, '')), ''))
      = v_wallet_currency
    and expense.deleted_at is null
    and expense.split_group_id is null
    and not coalesce(expense.user_overrides ? 'account_id', false)
    -- A row the user moved to another Space stays there.
    and (
      not coalesce(expense.user_overrides ? 'household_id', false)
      or expense.household_id is not distinct from p_household_id
    )
    and (
      expense.account_id is distinct from p_wallet_id
      or expense.household_id is distinct from p_household_id
    );

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

commit;
