-- update-wallet-balance ignored the client's idempotency key. It sets an
-- absolute balance, so when the reply of the first request was lost and the
-- client sent it again, everything recorded in between was absorbed into the
-- opening balance: the balance was wrong and nothing showed it.
--
-- A request that carries its key now writes through this function. In one
-- transaction it takes the key, returns the stored result when the key was
-- already applied, and otherwise writes the opening balance and the receipt.
-- The key is the user's own (primary key user_id, mutation_id, like
-- pocket_month_mutation_receipts), so it can neither match nor reveal another
-- user's. The same key for another wallet or target is refused with
-- IDEMPOTENCY_CONFLICT, as in mutate_wallet_transfer_v2.
--
-- The caller (the Edge Function) has authorized the user for the wallet and
-- computed the opening balance before it calls this. Requests without a key,
-- and the function deployed before this change, do not use it. Additive; no
-- stored data is changed. Rollback: deploy the earlier function, then drop the
-- function and the table.

begin;

set local lock_timeout = '10s';

create table public.wallet_balance_adjustment_receipts (
  user_id uuid not null references auth.users (id) on delete cascade,
  mutation_id text not null,
  account_id uuid not null references public.accounts (id) on delete cascade,
  target_balance_cents bigint not null,
  meta jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, mutation_id)
);

create index wallet_balance_adjustment_receipts_account_id_idx
  on public.wallet_balance_adjustment_receipts (account_id);

alter table public.wallet_balance_adjustment_receipts enable row level security;
revoke all on table public.wallet_balance_adjustment_receipts
  from public, anon, authenticated;
grant select, insert, delete on table public.wallet_balance_adjustment_receipts
  to service_role;

create function public.apply_wallet_balance_adjustment_v1(
  p_user_id uuid,
  p_mutation_id text,
  p_account_id uuid,
  p_target_balance_cents bigint,
  p_opening_balance_cents bigint,
  p_meta jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_receipt public.wallet_balance_adjustment_receipts%rowtype;
  v_account public.accounts%rowtype;
begin
  if nullif(btrim(p_mutation_id), '') is null then
    raise exception 'apply_wallet_balance_adjustment_v1: a mutation id is required';
  end if;
  -- Two requests with one key: the second waits here, then finds the receipt.
  perform pg_advisory_xact_lock(hashtextextended(
    'wallet-balance-adjustment:' || p_user_id::text || ':' || p_mutation_id, 0));
  select * into v_receipt
  from public.wallet_balance_adjustment_receipts receipt
  where receipt.user_id = p_user_id and receipt.mutation_id = p_mutation_id;
  if found then
    if v_receipt.account_id <> p_account_id
      or v_receipt.target_balance_cents <> p_target_balance_cents then
      raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505';
    end if;
    -- The wallet as it is now, so a late reply cannot undo a later change in
    -- the client; what the request did comes from the receipt.
    select * into v_account from public.accounts where id = p_account_id;
    return jsonb_build_object('account', to_jsonb(v_account), 'meta', v_receipt.meta);
  end if;

  update public.accounts
  set opening_balance_cents = p_opening_balance_cents, updated_at = now()
  where id = p_account_id
  returning * into v_account;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND' using errcode = 'P0002';
  end if;
  insert into public.wallet_balance_adjustment_receipts
    (user_id, mutation_id, account_id, target_balance_cents, meta)
  values (p_user_id, p_mutation_id, p_account_id, p_target_balance_cents, p_meta);
  return jsonb_build_object('account', to_jsonb(v_account), 'meta', p_meta);
end;
$$;

revoke all on function public.apply_wallet_balance_adjustment_v1(
  uuid, text, uuid, bigint, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.apply_wallet_balance_adjustment_v1(
  uuid, text, uuid, bigint, bigint, jsonb) to service_role;

commit;
