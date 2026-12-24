-- A disconnected bank keeps its wallet's balance, and reconnecting the same
-- bank account uses that wallet again.
--
-- Balance: a linked wallet shows the bank's balance. When the link went away
-- the wallet fell back to its opening balance plus its imported rows, a
-- different number. Its opening balance is now set so the last bank balance
-- stays.
--
-- Reconnect: a new link gets new account and transaction ids, so the same
-- history was imported again into a second wallet. The wallet now remembers
-- which bank account it was linked to; a new bank account with the same
-- identity (the rule of prevent_duplicate_plaid_persistent_account_v1) is
-- linked to it, and knows until when its history was already imported. The
-- import (shared/bank-sync.ts) uses that to bring in only newer rows.
--
-- Wallets disconnected before this migration have no remembered identity:
-- reconnecting them creates a new wallet, as before.
-- Rollback: drop the two triggers, their functions and the three columns.
-- Two transactions, so accounts and bank_accounts are never locked together; if
-- the second one fails, the whole file can run again.
begin;
set local lock_timeout = '5s';

alter table public.accounts
  add column if not exists previous_bank_account jsonb;
comment on column public.accounts.previous_bank_account is
  'Identity of the bank account this wallet was linked to before it was disconnected.';
commit;

begin;
set local lock_timeout = '5s';

alter table public.bank_accounts
  add column if not exists previous_bank_account_ids uuid[],
  add column if not exists history_imported_through date;

comment on column public.bank_accounts.previous_bank_account_ids is
  'Earlier links of this same bank account whose rows its wallet already holds.';
comment on column public.bank_accounts.history_imported_through is
  'Bank date of the latest transaction imported by an earlier link of this account.';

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
      -- A credit or loan balance is money owed (as list-wallets reads it).
      opening_balance_cents = case
        when old.provider_balance_current_cents is null then opening_balance_cents
        when lower(btrim(coalesce(old.type, ''))) in ('credit', 'loan')
          then -abs(old.provider_balance_current_cents) - coalesce(v_ledger_cents, 0)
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

drop trigger if exists bank_account_removal_keeps_wallet_v1 on public.bank_accounts;
create trigger bank_account_removal_keeps_wallet_v1
  before delete on public.bank_accounts
  for each row execute function public.bank_account_removal_keeps_wallet_v1();

create or replace function public.bank_account_reconnect_uses_wallet_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
  v_institution_id text;
  v_persistent_id text := nullif(btrim(new.provider_persistent_account_id), '');
  v_wallet_id uuid;
  v_previous jsonb;
  v_bank_ids uuid[];
begin
  if new.provider is distinct from 'plaid' or new.status is distinct from 'active' then
    return new;
  end if;

  select connection.household_id, nullif(btrim(connection.metadata ->> 'institution_id'), '')
  into v_household_id, v_institution_id
  from public.bank_connections connection
  where connection.id = new.bank_connection_id;

  select wallet.id, wallet.previous_bank_account
  into v_wallet_id, v_previous
  from public.accounts wallet
  where wallet.user_id = new.user_id
    and wallet.household_id is not distinct from v_household_id
    and wallet.linked_bank_account_id is null
    and wallet.previous_bank_account is not null
    and upper(wallet.currency) = upper(btrim(new.currency))
    and case
      when v_persistent_id is not null
        and wallet.previous_bank_account ->> 'persistent_account_id' is not null
        then wallet.previous_bank_account ->> 'persistent_account_id' = v_persistent_id
      -- A missing part is null, so it never matches.
      else wallet.previous_bank_account ->> 'institution_id' = v_institution_id
        and wallet.previous_bank_account ->> 'name' = lower(btrim(new.name))
        and wallet.previous_bank_account ->> 'mask' = lower(btrim(new.mask))
        and wallet.previous_bank_account ->> 'type' = lower(btrim(new.type))
        and wallet.previous_bank_account ->> 'subtype' = lower(btrim(new.subtype))
    end
  order by wallet.previous_bank_account ->> 'removed_at' desc
  limit 1
  for update;
  if not found then
    return new;
  end if;

  select array_agg(value::uuid) into v_bank_ids
  from jsonb_array_elements_text(v_previous -> 'bank_account_ids');

  update public.accounts
  set
    linked_bank_account_id = new.id,
    previous_bank_account = null,
    is_archived = false
  where id = v_wallet_id;

  update public.bank_accounts
  set
    previous_bank_account_ids = v_bank_ids,
    history_imported_through = (v_previous ->> 'imported_through')::date
  where id = new.id;

  -- The recurring series the earlier link found belong to this link, so the
  -- next refresh retires the ones it finds again (plaid-recurring.ts).
  update public.expenses
  set provider_fields = jsonb_set(provider_fields, '{bank_account_id}', to_jsonb(new.id::text))
  where user_id = new.user_id
    and is_recurring
    and deleted_at is null
    and provider_fields ->> 'source' = 'plaid_recurring_template'
    and provider_fields ->> 'bank_account_id' = any(v_bank_ids::text[]);

  return new;
end;
$$;

revoke all on function public.bank_account_reconnect_uses_wallet_v1() from public, anon, authenticated;

drop trigger if exists bank_account_reconnect_uses_wallet_v1 on public.bank_accounts;
create trigger bank_account_reconnect_uses_wallet_v1
  after insert on public.bank_accounts
  for each row execute function public.bank_account_reconnect_uses_wallet_v1();

commit;
