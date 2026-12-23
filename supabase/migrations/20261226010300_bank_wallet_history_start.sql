-- From which day a bank wallet's past balance is known.
--
-- Past balances of a wallet linked to a bank are worked out backwards from the
-- balance the bank reports today. That works up to the first imported entry;
-- before it the bank's movements are unknown and no figure is shown. The apps
-- can't find that day themselves: after a reconnect, the older imported rows
-- no longer name their bank account.
--
-- A wallet without any imported entry (an unused card) starts with the first
-- entry of its bank connection, which was imported over the same period.
--
-- Read-only, no stored data changes.
-- Rollback: drop function public.get_bank_wallet_history_starts_v1(uuid[]);
begin;

create or replace function public.get_bank_wallet_history_starts_v1(p_account_ids uuid[])
returns table(account_id uuid, first_date date)
language sql
stable
set search_path = ''
as $$
  select
    wallet.id,
    coalesce(
      (
        select min(entry.date)
        from public.expenses entry
        where entry.account_id = wallet.id
          and entry.provider = 'plaid'
          and entry.is_recurring is not true
          and entry.deleted_at is null
      ),
      (
        select min(entry.date)
        from public.bank_accounts sibling
        join public.expenses entry on entry.bank_account_id = sibling.id
        where sibling.bank_connection_id = linked.bank_connection_id
          and entry.provider = 'plaid'
          and entry.is_recurring is not true
          and entry.deleted_at is null
      )
    )
  from public.accounts wallet
  join public.bank_accounts linked on linked.id = wallet.linked_bank_account_id
  where wallet.id = any(p_account_ids);
$$;

comment on function public.get_bank_wallet_history_starts_v1(uuid[]) is
  'Date of the first imported entry of each bank-linked wallet; null when nothing was imported.';

revoke all on function public.get_bank_wallet_history_starts_v1(uuid[])
  from public, anon, authenticated;
grant execute on function public.get_bank_wallet_history_starts_v1(uuid[])
  to service_role;

notify pgrst, 'reload schema';

commit;
