-- Deleting a Space failed for its owner (support: "I cannot delete a Space
-- even though I am the owner") whenever the owner had recorded a Space
-- transaction on a Space wallet in another currency than the owner's
-- preferred-currency default Personal wallet: delete_household answered 23514
-- "Expense currency USD does not match wallet currency EUR".
--
-- prepare_household_delete_wallet_cleanup (BEFORE DELETE on households)
-- moves every Space transaction to its recorder's Personal scope. A
-- wallet-bound transaction was rebound to
-- ensure_personal_spending_account(recorder), the default Personal wallet of
-- the recorder's preferred currency (only for the deleting owner:
-- resolve_default_account answers null for anyone else), whatever the
-- transaction's currency. ensure_expense_account_id then refused the
-- mismatch and the whole deletion rolled back. A transaction must never be
-- bound to a wallet of another currency, and an unassigned transaction is
-- allowed, so:
--
-- 1. The rebinding is kept only when that wallet's currency is the
--    transaction's currency; otherwise the transaction becomes unassigned
--    (account_id null), as it already did for every other member. Every case
--    that succeeded before produces exactly the same rows.
-- 2. The Space's Pockets (budgets.household_id has no foreign key) are
--    removed with the Space, like pocket_transaction_assignments and
--    pocket_transaction_policies (household foreign keys cascade).
--    Envelopes, allocations and category links cascade from budgets.
--    pocket_month_revisions has no foreign key; its revision rows for the
--    deleted Space stay, unread (as before). Pockets of Spaces deleted
--    earlier are not touched here.
--
-- Definition: 20261205000000_production_schema_baseline.sql plus the two
-- changes. CREATE OR REPLACE keeps owner, security, search_path and the
-- trigger. Rollback: re-run the baseline definition.

begin;

set local lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.prepare_household_delete_wallet_cleanup() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_existing_allowed text;
begin
  v_existing_allowed := current_setting(
    'moneko.deleting_household_ids',
    true
  );

  perform set_config(
    'moneko.deleting_household_ids',
    case
      when nullif(v_existing_allowed, '') is null then old.id::text
      else v_existing_allowed || ',' || old.id::text
    end,
    true
  );

  delete from public.account_transfers t
  where t.household_id = old.id
     or exists (
       select 1
       from public.accounts a
       where a.household_id = old.id
         and (a.id = t.from_account_id or a.id = t.to_account_id)
     );

  -- household_delete_split_groups_before_expenses
  delete from public.expense_split_groups split_group
  where split_group.household_id = old.id;

  -- household_delete_pockets
  delete from public.budgets budget
  where budget.household_id = old.id;

  with target_expenses as (
    select
      e.id,
      coalesce(e.user_id, uc.user_id, old.owner_id) as target_user_id
    from public.expenses e
    left join public.user_contacts uc on uc.id = e.contact_id
    where e.household_id = old.id
  ),
  target_accounts as (
    select
      resolved.target_user_id,
      resolved.account_id,
      account.currency
    from (
      select distinct
        target_user_id,
        public.ensure_personal_spending_account(target_user_id) as account_id
      from target_expenses
      where target_user_id is not null
    ) resolved
    left join public.accounts account on account.id = resolved.account_id
  )
  update public.expenses e
  set
    user_id = te.target_user_id,
    household_id = null,
    -- household_delete_same_currency_wallet
    account_id = case
      when e.account_id is null then null
      -- The currency ensure_expense_account_id checks (a missing one becomes
      -- the recorder's Personal currency, as before).
      when ta.currency = coalesce(
        upper(nullif(btrim(e.currency), '')),
        public.resolve_account_currency(te.target_user_id, null),
        'USD'
      ) then ta.account_id
      else null
    end,
    split_group_id = null,
    updated_at = now()
  from target_expenses te
  join target_accounts ta
    on ta.target_user_id = te.target_user_id
  where e.id = te.id;

  return old;
end;
$$;

commit;
