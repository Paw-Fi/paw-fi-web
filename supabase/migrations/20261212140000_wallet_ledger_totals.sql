-- Wallet balances as one aggregate.
--
-- list-wallets computed each wallet's balance by reading every ledger row of
-- the scope, 500 at a time, on every request: one round trip per 500 expenses
-- and per 500 transfers, however old. This function returns the same four
-- sums per wallet in one statement. The row rules are the ones list-wallets
-- applied in code:
--
--   expenses   posted (not a recurring template), not deleted, dated today or
--              earlier, final, in the wallet's currency; in a Shared Space the
--              caller's own rows and other members' rows that are not private
--   transfers  every transfer out of and into the wallet, in its currency
--
-- A wallet without a stored currency uses the requested currency, then USD.
-- Service role only: list-wallets has already authorized the caller's scope.
begin;

create or replace function public.get_wallet_ledger_totals_v1(
  p_user_id uuid,
  p_household_id uuid,
  p_account_ids uuid[],
  p_selected_currency text,
  p_today date
) returns table (
  account_id uuid,
  expense_out_cents bigint,
  income_in_cents bigint,
  transfer_out_cents bigint,
  transfer_in_cents bigint
)
language sql
stable
set search_path = ''
as $$
  with wallets as (
    select
      account.id,
      upper(btrim(coalesce(account.currency, p_selected_currency, 'USD'))) as currency
    from public.accounts account
    where account.id = any (p_account_ids)
  ), ledger as (
    select
      e.account_id,
      coalesce(sum(coalesce(e.amount_cents, 0)) filter (
        where lower(coalesce(e.type::text, 'expense')) <> 'income'
      ), 0)::bigint as expense_out_cents,
      coalesce(sum(coalesce(e.amount_cents, 0)) filter (
        where lower(coalesce(e.type::text, 'expense')) = 'income'
      ), 0)::bigint as income_in_cents
    from public.expenses e
    join wallets on wallets.id = e.account_id
    where e.is_recurring = false
      and e.deleted_at is null
      and e.date <= p_today
      and e.analytics_is_final is distinct from false
      and (wallets.currency = '' or upper(btrim(coalesce(e.currency, ''))) = wallets.currency)
      and case
        when p_household_id is null then e.household_id is null
        else e.household_id = p_household_id
          and (e.user_id = p_user_id or e.privacy_scope::text in ('full', 'balances_only'))
      end
    group by e.account_id
  ), sent as (
    select transfer.from_account_id as account_id,
      coalesce(sum(coalesce(transfer.amount_cents, 0)), 0)::bigint as cents
    from public.account_transfers transfer
    join wallets on wallets.id = transfer.from_account_id
    where wallets.currency = ''
      or upper(btrim(coalesce(transfer.currency, ''))) = wallets.currency
    group by transfer.from_account_id
  ), received as (
    select transfer.to_account_id as account_id,
      coalesce(sum(coalesce(transfer.amount_cents, 0)), 0)::bigint as cents
    from public.account_transfers transfer
    join wallets on wallets.id = transfer.to_account_id
    where wallets.currency = ''
      or upper(btrim(coalesce(transfer.currency, ''))) = wallets.currency
    group by transfer.to_account_id
  )
  select
    wallets.id,
    coalesce(ledger.expense_out_cents, 0),
    coalesce(ledger.income_in_cents, 0),
    coalesce(sent.cents, 0),
    coalesce(received.cents, 0)
  from wallets
  left join ledger on ledger.account_id = wallets.id
  left join sent on sent.account_id = wallets.id
  left join received on received.account_id = wallets.id;
$$;

revoke all on function public.get_wallet_ledger_totals_v1(uuid, uuid, uuid[], text, date)
  from public, anon, authenticated;
grant execute on function public.get_wallet_ledger_totals_v1(uuid, uuid, uuid[], text, date)
  to service_role;

notify pgrst, 'reload schema';

commit;
