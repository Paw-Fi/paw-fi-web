-- An overpaid credit card or loan keeps its positive balance when the bank is
-- disconnected.
--
-- Plaid reports what is owed as a positive balance and an overpayment as a
-- negative one. The wallet's stored balance took the size only, so EUR 50 in
-- the user's favour became EUR 50 of debt.
--
-- Same function as in 20261224103000, only the sign rule changes. No stored
-- balance is touched: that migration is released together with this one.
-- Rollback: run the function from 20261224103000 again.
begin;

create or replace function public.bank_account_removal_keeps_wallet_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_wallet public.accounts%rowtype;
  v_institution_id text;
  v_ledger_cents bigint;
  v_bank_ids uuid[] := coalesce(old.previous_bank_account_ids, '{}'::uuid[]) || old.id;
  v_imported_through date;
begin
  for v_wallet in
    select * from public.accounts
    where linked_bank_account_id = old.id
    for update
  loop
    select nullif(btrim(connection.metadata ->> 'institution_id'), '')
    into v_institution_id
    from public.bank_connections connection
    where connection.id = old.bank_connection_id;

    select max(coalesce(nullif(expense.provider_fields ->> 'date', '')::date, expense.date))
    into v_imported_through
    from public.expenses expense
    where expense.user_id = old.user_id
      and expense.provider = 'plaid'
      and expense.provider_fields ->> 'bank_account_id' = old.id::text;

    if old.provider_balance_current_cents is not null then
      select totals.income_in_cents - totals.expense_out_cents
        + totals.transfer_in_cents - totals.transfer_out_cents
      into v_ledger_cents
      from public.get_wallet_ledger_totals_v1(
        v_wallet.user_id,
        v_wallet.household_id,
        array[v_wallet.id],
        v_wallet.currency,
        public.recurring_user_wall_now_v1(v_wallet.user_id)::date
      ) totals;
    end if;

    update public.accounts
    set
      linked_bank_account_id = null,
      -- For a card or loan Plaid reports what is owed as positive and an
      -- overpaid one as negative (as list-wallets reads it).
      opening_balance_cents = case
        when old.provider_balance_current_cents is null then opening_balance_cents
        when lower(btrim(coalesce(old.type, ''))) in ('credit', 'loan')
          then -old.provider_balance_current_cents - coalesce(v_ledger_cents, 0)
        else old.provider_balance_current_cents - coalesce(v_ledger_cents, 0)
      end,
      previous_bank_account = case when old.provider = 'plaid' then jsonb_build_object(
        'bank_account_ids', to_jsonb(v_bank_ids),
        'institution_id', v_institution_id,
        'persistent_account_id', nullif(btrim(old.provider_persistent_account_id), ''),
        'name', nullif(lower(btrim(old.name)), ''),
        'mask', nullif(lower(btrim(old.mask)), ''),
        'type', nullif(lower(btrim(old.type)), ''),
        'subtype', nullif(lower(btrim(old.subtype)), ''),
        'imported_through', greatest(v_imported_through, old.history_imported_through),
        'removed_at', clock_timestamp()
      ) end
    where id = v_wallet.id;
  end loop;
  return old;
end;
$$;

revoke all on function public.bank_account_removal_keeps_wallet_v1() from public, anon, authenticated;

commit;
