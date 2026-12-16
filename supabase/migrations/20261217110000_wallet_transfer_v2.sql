-- Wallet transfers, contract version 2: wallets of different currencies.
--
-- A transfer keeps its source principal in amount_cents/currency, as before,
-- and now also stores what the destination wallet received: to_amount_cents
-- in to_currency, at the exchange_rate the user confirmed (source to
-- destination, per major unit). An optional fee, in the source currency, is
-- one ordinary expense on the source wallet, owned by the transfer
-- (expenses.transfer_fee_transfer_id). Principals are never spending or
-- income; the fee expense is ordinary spending.
--
-- Persisted amounts are what the user confirmed. They are never recalculated
-- from later exchange rates; currency_rate_daily only suggests a rate in the
-- apps. Amounts keep the app-wide convention: hundredths of the major unit for
-- every currency.
--
-- Existing transfers become version 1 rows with the same meaning they always
-- had: received = sent, same currency, rate 1, no fee. Their updated_at and
-- sync revision are left alone, so no device re-downloads them.
--
-- All three Edge Functions now write through mutate_wallet_transfer_v2, one
-- database transaction for both legs and the fee. Readers that list or sum
-- the money arriving in a wallet use the received principal.
begin;

-- 1. Columns ------------------------------------------------------------------

alter table public.account_transfers
  add column if not exists to_amount_cents bigint,
  add column if not exists to_currency text,
  add column if not exists exchange_rate numeric,
  add column if not exists fee_amount_cents bigint not null default 0,
  add column if not exists fee_expense_id uuid,
  add column if not exists transfer_contract_version integer not null default 1;

alter table public.account_transfers disable trigger account_transfers_updated_at;
alter table public.account_transfers disable trigger mobile_sync_stamp_revision;
update public.account_transfers
set to_amount_cents = amount_cents,
  to_currency = currency,
  exchange_rate = 1
where to_amount_cents is null or to_currency is null or exchange_rate is null;
alter table public.account_transfers enable trigger account_transfers_updated_at;
alter table public.account_transfers enable trigger mobile_sync_stamp_revision;

alter table public.account_transfers
  alter column to_amount_cents set not null,
  alter column to_currency set not null,
  alter column exchange_rate set not null;

-- Version 1 is exactly the old meaning. A transfer between two currencies
-- stores the rounded product of the source principal and the rate, so the
-- three stored numbers always agree. A fee always has its expense.
alter table public.account_transfers
  drop constraint if exists account_transfers_v2_amounts;
alter table public.account_transfers
  add constraint account_transfers_v2_amounts check (
    to_amount_cents > 0
    and fee_amount_cents >= 0
    and exchange_rate > 0
    and transfer_contract_version in (1, 2)
    and (fee_amount_cents = 0 or fee_expense_id is not null)
    and (transfer_contract_version = 2 or (
      to_currency = currency and to_amount_cents = amount_cents
      and exchange_rate = 1 and fee_amount_cents = 0 and fee_expense_id is null))
    and case
      when to_currency = currency then to_amount_cents = amount_cents and exchange_rate = 1
      else round(amount_cents::numeric * exchange_rate) = to_amount_cents
    end
  );

create unique index if not exists account_transfers_fee_expense_id_key
  on public.account_transfers (fee_expense_id) where fee_expense_id is not null;

alter table public.expenses add column if not exists transfer_fee_transfer_id uuid;
create unique index if not exists expenses_transfer_fee_transfer_id_key
  on public.expenses (transfer_fee_transfer_id) where transfer_fee_transfer_id is not null;

-- 2. Wallet checks on every write ----------------------------------------------
-- Same rules as before, per leg: the source currency is the source wallet's,
-- the received currency the destination wallet's. A writer that only knows
-- version 1 (an older direct client) gets the version 1 meaning filled in.

create or replace function public.ensure_account_transfer_currency()
returns trigger
language plpgsql
security definer
set search_path = 'public'
as $$
declare
  v_currency text;
  v_from public.accounts%rowtype;
  v_to public.accounts%rowtype;
  v_household_id uuid;
begin
  v_currency := upper(nullif(trim(new.currency), ''));
  if v_currency is null or length(v_currency) <> 3 then
    raise exception 'Invalid transfer currency: %', new.currency
      using errcode = '23514';
  end if;
  new.currency := v_currency;
  new.transfer_contract_version := coalesce(new.transfer_contract_version, 1);
  if new.transfer_contract_version = 1 then
    new.to_amount_cents := new.amount_cents;
    new.to_currency := v_currency;
    new.exchange_rate := 1;
  else
    new.to_currency := upper(nullif(trim(new.to_currency), ''));
  end if;

  select * into v_from from public.accounts where id = new.from_account_id;
  select * into v_to from public.accounts where id = new.to_account_id;

  if v_from.id is null or v_to.id is null or v_from.is_archived or v_to.is_archived then
    raise exception 'Transfer wallet is not available'
      using errcode = '23503';
  end if;

  if v_from.currency is distinct from v_currency
    or v_to.currency is distinct from new.to_currency then
    raise exception 'Transfer currencies must match the wallet currencies'
      using errcode = '23514';
  end if;

  if v_from.household_id is distinct from v_to.household_id then
    raise exception 'Transfers cannot cross wallet spaces'
      using errcode = '23514';
  end if;

  v_household_id := v_from.household_id;
  if new.household_id is distinct from v_household_id then
    raise exception 'Transfer household scope must match wallet scope'
      using errcode = '23514';
  end if;

  if v_from.household_id is null and v_from.user_id <> v_to.user_id then
    raise exception 'Transfers cannot cross personal wallet owners'
      using errcode = '23514';
  end if;

  if auth.uid() is not null then
    if v_household_id is null then
      if v_from.user_id <> auth.uid() or v_to.user_id <> auth.uid() then
        raise exception 'Transfer wallet is outside the authenticated personal scope'
          using errcode = '42501';
      end if;
    elsif not exists (
      select 1
      from public.household_members hm
      where hm.household_id = v_household_id
        and hm.user_id = auth.uid()
    ) then
      raise exception 'Transfer wallet is outside the authenticated household scope'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trigger_ensure_account_transfer_currency on public.account_transfers;
create trigger trigger_ensure_account_transfer_currency
before insert or update of from_account_id, to_account_id, currency, household_id,
  amount_cents, to_amount_cents, to_currency, exchange_rate, transfer_contract_version
on public.account_transfers
for each row execute function public.ensure_account_transfer_currency();

-- 3. The fee expense belongs to its transfer -----------------------------------
-- Only mutate_wallet_transfer_v2 links an expense to a transfer: it names the
-- transfer it is writing in a transaction-local setting. The fee stays an
-- ordinary expense: a client that edits or deletes it as one (an app that
-- predates transfer fees) is followed by the transfer, never refused, so no
-- queued edit can be stuck.

create or replace function public.guard_wallet_transfer_fee_link_v2()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.transfer_fee_transfer_id is not null
    and (tg_op = 'INSERT' or new.transfer_fee_transfer_id is distinct from old.transfer_fee_transfer_id)
    and coalesce(current_setting('moneko.wallet_transfer_fee_owner', true), '')
      <> new.transfer_fee_transfer_id::text then
    raise exception 'TRANSFER_FEE_REQUIRES_TRANSFER_MUTATION' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_wallet_transfer_fee_link_v2 on public.expenses;
create trigger guard_wallet_transfer_fee_link_v2
before insert or update of transfer_fee_transfer_id on public.expenses
for each row execute function public.guard_wallet_transfer_fee_link_v2();

-- A fee edited or deleted outside a transfer mutation: deleting it removes
-- the transfer's fee; a new amount becomes the fee; moving it to another
-- wallet, currency or Space (or making it income or recurring) turns it into
-- an ordinary expense that no longer belongs to the transfer.
create or replace function public.follow_wallet_transfer_fee_v2()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_transfer public.account_transfers%rowtype;
  v_owner text := coalesce(current_setting('moneko.wallet_transfer_fee_owner', true), '');
begin
  if v_owner = old.transfer_fee_transfer_id::text then
    return null;
  end if;
  select * into v_transfer
  from public.account_transfers
  where id = old.transfer_fee_transfer_id
  for update;
  if not found or v_transfer.fee_expense_id is distinct from old.id then
    return null;
  end if;

  if tg_op = 'DELETE' or new.deleted_at is not null then
    update public.account_transfers set fee_amount_cents = 0
    where id = v_transfer.id and fee_amount_cents <> 0;
  elsif new.transfer_fee_transfer_id is distinct from old.transfer_fee_transfer_id
    or new.account_id is distinct from v_transfer.from_account_id
    or upper(coalesce(new.currency, '')) <> v_transfer.currency
    or new.household_id is distinct from v_transfer.household_id
    or coalesce(new.is_recurring, false)
    or lower(coalesce(new.type::text, 'expense')) <> 'expense' then
    perform set_config('moneko.wallet_transfer_fee_owner', v_transfer.id::text, true);
    update public.expenses set transfer_fee_transfer_id = null
    where id = new.id and transfer_fee_transfer_id is not null;
    update public.account_transfers set fee_amount_cents = 0, fee_expense_id = null
    where id = v_transfer.id;
    perform set_config('moneko.wallet_transfer_fee_owner', v_owner, true);
  elsif abs(new.amount_cents) <> v_transfer.fee_amount_cents and new.amount_cents <> 0 then
    update public.account_transfers set fee_amount_cents = abs(new.amount_cents)
    where id = v_transfer.id;
  end if;
  return null;
end;
$$;

drop trigger if exists follow_wallet_transfer_fee_v2 on public.expenses;
create trigger follow_wallet_transfer_fee_v2
after update or delete on public.expenses
for each row when (old.transfer_fee_transfer_id is not null)
execute function public.follow_wallet_transfer_fee_v2();

-- Removing a transfer by any path (its endpoint, wallet deletion, a Space or
-- account reset) removes its fee with it.
create or replace function public.delete_wallet_transfer_fee_v2()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner text := coalesce(current_setting('moneko.wallet_transfer_fee_owner', true), '');
begin
  if old.fee_expense_id is null then
    return null;
  end if;
  perform set_config('moneko.wallet_transfer_fee_owner', old.id::text, true);
  update public.expenses
  set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted', updated_at = clock_timestamp()
  where id = old.fee_expense_id
    and transfer_fee_transfer_id = old.id
    and deleted_at is null;
  perform set_config('moneko.wallet_transfer_fee_owner', v_owner, true);
  return null;
end;
$$;

drop trigger if exists delete_wallet_transfer_fee_v2 on public.account_transfers;
create trigger delete_wallet_transfer_fee_v2
after delete on public.account_transfers
for each row execute function public.delete_wallet_transfer_fee_v2();

revoke all on function public.guard_wallet_transfer_fee_link_v2(),
  public.follow_wallet_transfer_fee_v2(),
  public.delete_wallet_transfer_fee_v2()
  from public, anon, authenticated;

-- 4. The atomic write ---------------------------------------------------------

-- A transfer as the endpoints return it, with its live fee expense.
create or replace function public.wallet_transfer_record_v2(p_transfer_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select to_jsonb(t) || jsonb_build_object('fee_expense', (
    select to_jsonb(e) from public.expenses e
    where e.id = t.fee_expense_id
      and e.transfer_fee_transfer_id = t.id
      and e.deleted_at is null
      and t.fee_amount_cents > 0
  ))
  from public.account_transfers t
  where t.id = p_transfer_id;
$$;

-- The values an edit's baseline is compared with, in one text form per
-- field (the Edge Function sends the baseline in the same form).
create or replace function public.wallet_transfer_baseline_values_v2(
  p_from_account_id uuid, p_to_account_id uuid,
  p_amount_cents bigint, p_currency text,
  p_to_amount_cents bigint, p_to_currency text,
  p_exchange_rate numeric, p_fee_amount_cents bigint,
  p_date date, p_time time, p_note text
) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'from_account_id', p_from_account_id::text,
    'to_account_id', p_to_account_id::text,
    'amount_cents', p_amount_cents::text,
    'currency', upper(p_currency),
    'to_amount_cents', p_to_amount_cents::text,
    'to_currency', upper(p_to_currency),
    'exchange_rate', trim_scale(p_exchange_rate)::text,
    'fee_amount_cents', p_fee_amount_cents::text,
    'date', to_char(p_date, 'YYYY-MM-DD'),
    'time', to_char(p_time, 'HH24:MI:SS'),
    'note', nullif(btrim(p_note), '')
  );
$$;

-- p_payload is normalized by shared/wallet-transfer-mutation.ts. Errors are
-- raised with a stable message the Edge Function maps to its HTTP reply.
create or replace function public.mutate_wallet_transfer_v2(
  p_actor_user_id uuid,
  p_operation text,
  p_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fields constant text[] := array[
    'from_account_id', 'to_account_id', 'amount_cents', 'currency',
    'to_amount_cents', 'to_currency', 'exchange_rate', 'fee_amount_cents',
    'date', 'time', 'note'];
  v_existing public.account_transfers%rowtype;
  v_from public.accounts%rowtype;
  v_to public.accounts%rowtype;
  v_id uuid;
  v_from_id uuid;
  v_to_id uuid;
  v_fee_id uuid;
  v_amount bigint;
  v_to_amount bigint;
  v_fee bigint;
  v_rate numeric;
  v_currency text;
  v_to_currency text;
  v_version integer;
  v_date date;
  v_time time;
  v_note text;
  v_client text;
  v_household uuid;
  v_baseline jsonb;
  v_stored jsonb;
  v_requested jsonb;
  v_conflicts text[];
begin
  if p_actor_user_id is null
    or p_operation is null or p_operation not in ('create', 'update', 'delete')
    or jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'VALIDATION_ERROR' using errcode = '22023';
  end if;

  if p_operation <> 'create' then
    v_id := (p_payload ->> 'transferId')::uuid;
    select * into v_existing from public.account_transfers where id = v_id for update;
    if not found then
      -- A delete replayed after a lost reply finds its transfer gone. Its
      -- removal note shows this caller deleted it, so the replay succeeds.
      if p_operation = 'delete' and exists (
        select 1 from public.account_transfer_sync_tombstones tombstone
        where tombstone.id = v_id and tombstone.created_by_user_id = p_actor_user_id
      ) then
        return jsonb_build_object('applied', true, 'data', jsonb_build_object('id', v_id));
      end if;
      raise exception 'TRANSFER_NOT_FOUND' using errcode = 'P0002';
    end if;
    if v_existing.created_by_user_id <> p_actor_user_id
      or (v_existing.household_id is not null and not exists (
        select 1 from public.household_members membership
        where membership.household_id = v_existing.household_id
          and membership.user_id = p_actor_user_id)) then
      raise exception 'UNAUTHORIZED' using errcode = '42501';
    end if;
    perform set_config('moneko.wallet_transfer_fee_owner', v_id::text, true);
    if p_operation = 'delete' then
      update public.expenses
      set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted', updated_at = clock_timestamp()
      where id = v_existing.fee_expense_id and transfer_fee_transfer_id = v_id and deleted_at is null;
      delete from public.account_transfers where id = v_id;
      return jsonb_build_object('applied', true, 'data', to_jsonb(v_existing));
    end if;
  end if;

  v_version := (p_payload ->> 'transferContractVersion')::integer;
  v_from_id := (p_payload ->> 'fromAccountId')::uuid;
  v_to_id := (p_payload ->> 'toAccountId')::uuid;
  v_amount := (p_payload ->> 'amountCents')::bigint;
  v_currency := upper(btrim(p_payload ->> 'currency'));
  v_to_amount := (p_payload ->> 'toAmountCents')::bigint;
  v_to_currency := upper(btrim(p_payload ->> 'toCurrency'));
  v_rate := (p_payload ->> 'exchangeRate')::numeric;
  v_fee := (p_payload ->> 'feeAmountCents')::bigint;
  v_date := (p_payload ->> 'date')::date;
  v_time := (p_payload ->> 'time')::time;
  v_note := nullif(btrim(p_payload ->> 'note'), '');

  if v_version is null or v_version not in (1, 2)
    or v_from_id is null or v_to_id is null or v_from_id = v_to_id
    or v_amount is null or v_amount <= 0
    or v_to_amount is null or v_to_amount <= 0
    or v_fee is null or v_fee < 0
    or v_rate is null or not (v_rate > 0) or v_rate = 'Infinity'::numeric
    or v_currency is null or v_to_currency is null or v_date is null
    or (v_version = 1 and (v_to_currency <> v_currency or v_to_amount <> v_amount
      or v_rate <> 1 or v_fee <> 0)) then
    raise exception 'VALIDATION_ERROR' using errcode = '22023';
  end if;

  if p_operation = 'update' then
    -- An app that only knows version 1 cannot express a received amount in
    -- another currency or a fee; its edit must not erase them.
    if v_version = 1 and (v_existing.to_currency <> v_existing.currency
      or v_existing.fee_amount_cents > 0) then
      raise exception 'TRANSFER_CLIENT_UPDATE_REQUIRED' using errcode = '22023';
    end if;
    v_version := greatest(v_version, v_existing.transfer_contract_version);
    -- Older apps omit time; only an explicit value or null replaces it.
    if not p_payload ? 'time' then
      v_time := v_existing.time;
    end if;

    -- A late edit (a queued edit replayed after a lost reply, or an offline
    -- edit that arrives after another device's newer one) must not undo a
    -- newer confirmed change. The row is locked, so this comparison and the
    -- write below are one step.
    v_baseline := p_payload -> 'baseline';
    if jsonb_typeof(v_baseline) = 'object' and v_baseline ?| v_fields then
      v_stored := public.wallet_transfer_baseline_values_v2(
        v_existing.from_account_id, v_existing.to_account_id,
        v_existing.amount_cents, v_existing.currency,
        v_existing.to_amount_cents, v_existing.to_currency,
        v_existing.exchange_rate, v_existing.fee_amount_cents,
        v_existing.date, v_existing.time, v_existing.note);
      v_requested := public.wallet_transfer_baseline_values_v2(
        v_from_id, v_to_id, v_amount, v_currency, v_to_amount, v_to_currency,
        v_rate, v_fee, v_date, v_time, v_note);
      if v_requested = v_stored then
        return jsonb_build_object('applied', true, 'data', public.wallet_transfer_record_v2(v_id));
      end if;
      v_conflicts := array(
        select field.name
        from unnest(v_fields) with ordinality as field(name, position)
        where v_baseline ? field.name
          and (v_baseline ->> field.name) is distinct from (v_stored ->> field.name)
        order by field.position
      );
      if cardinality(v_conflicts) > 0 then
        return jsonb_build_object(
          'applied', false,
          'conflicts', to_jsonb(v_conflicts),
          'data', public.wallet_transfer_record_v2(v_id));
      end if;
    end if;
  end if;

  -- Both wallets in one lock order, including a reversed transfer. FOR SHARE
  -- holds off an archive, currency or Space change until this commits.
  perform 1 from public.accounts where id in (v_from_id, v_to_id) order by id for share;
  select * into v_from from public.accounts where id = v_from_id;
  select * into v_to from public.accounts where id = v_to_id;
  if v_from.id is null or v_to.id is null or v_from.is_archived or v_to.is_archived then
    raise exception 'ACCOUNT_NOT_FOUND' using errcode = 'P0002';
  end if;

  if not (
    (v_from.household_id is null and v_to.household_id is null
      and v_from.user_id = v_to.user_id
      and (p_operation = 'create' or (v_from.user_id = p_actor_user_id
        and v_existing.household_id is null)))
    or (v_from.household_id is not null and v_from.household_id = v_to.household_id
      and (p_operation = 'create' or v_from.household_id = v_existing.household_id))
  ) then
    raise exception 'CROSS_SCOPE' using errcode = '22023';
  end if;

  if upper(coalesce(v_from.currency, '')) <> v_currency
    or upper(coalesce(v_to.currency, '')) <> v_to_currency then
    raise exception 'CURRENCY_MISMATCH' using errcode = '22023';
  end if;

  if v_from.household_id is null then
    if v_from.user_id <> p_actor_user_id or v_to.user_id <> p_actor_user_id then
      raise exception 'UNAUTHORIZED' using errcode = '42501';
    end if;
  else
    perform 1 from public.household_members membership
    where membership.household_id = v_from.household_id
      and membership.user_id = p_actor_user_id
    for share;
    if not found then
      raise exception 'UNAUTHORIZED' using errcode = '42501';
    end if;
  end if;
  v_household := v_from.household_id;

  if (v_currency = v_to_currency and (v_to_amount <> v_amount or v_rate <> 1))
    or (v_currency <> v_to_currency and round(v_amount::numeric * v_rate) <> v_to_amount) then
    raise exception 'AMOUNT_MISMATCH' using errcode = '22023';
  end if;

  if p_operation = 'create' then
    v_client := nullif(btrim(p_payload ->> 'clientRecordId'), '');
    if v_client is not null then
      perform pg_advisory_xact_lock(hashtextextended(
        'wallet-transfer-create:' || p_actor_user_id::text || ':' || v_client, 0));
      select * into v_existing from public.account_transfers
      where created_by_user_id = p_actor_user_id and client_record_id = v_client;
      if found then
        if public.wallet_transfer_baseline_values_v2(
            v_existing.from_account_id, v_existing.to_account_id,
            v_existing.amount_cents, v_existing.currency,
            v_existing.to_amount_cents, v_existing.to_currency,
            v_existing.exchange_rate, v_existing.fee_amount_cents,
            v_existing.date, v_existing.time, v_existing.note)
          <> public.wallet_transfer_baseline_values_v2(
            v_from_id, v_to_id, v_amount, v_currency, v_to_amount, v_to_currency,
            v_rate, v_fee, v_date, v_time, v_note) then
          raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505';
        end if;
        return jsonb_build_object('applied', true, 'data', public.wallet_transfer_record_v2(v_existing.id));
      end if;
    end if;
    v_id := gen_random_uuid();
    perform set_config('moneko.wallet_transfer_fee_owner', v_id::text, true);
    if v_fee > 0 then
      v_fee_id := gen_random_uuid();
    end if;
    insert into public.account_transfers (
      id, from_account_id, to_account_id, amount_cents, currency,
      to_amount_cents, to_currency, exchange_rate, fee_amount_cents, fee_expense_id,
      transfer_contract_version, date, time, note, created_by_user_id, household_id,
      client_record_id)
    values (
      v_id, v_from_id, v_to_id, v_amount, v_currency,
      v_to_amount, v_to_currency, v_rate, v_fee, v_fee_id,
      v_version, v_date, v_time, v_note, p_actor_user_id, v_household,
      v_client);
  else
    -- The fee keeps its expense id for the life of the transfer, so a fee
    -- removed and added again is the same row on every device.
    v_fee_id := v_existing.fee_expense_id;
    if v_fee > 0 and v_fee_id is null then
      v_fee_id := gen_random_uuid();
    end if;
    update public.account_transfers
    set from_account_id = v_from_id, to_account_id = v_to_id,
      amount_cents = v_amount, currency = v_currency,
      to_amount_cents = v_to_amount, to_currency = v_to_currency,
      exchange_rate = v_rate, fee_amount_cents = v_fee, fee_expense_id = v_fee_id,
      transfer_contract_version = v_version,
      date = v_date, time = v_time, note = v_note
    where id = v_id;
  end if;

  if v_fee > 0 then
    insert into public.expenses as fee (
      id, user_id, household_id, account_id, amount_cents, currency, date,
      type, category, privacy_scope, payer_user_id, is_recurring,
      transfer_fee_transfer_id)
    values (
      v_fee_id, p_actor_user_id, v_household, v_from_id, v_fee, v_currency, v_date,
      'expense', 'bank fees', 'full', p_actor_user_id, false,
      v_id)
    on conflict (id) do update
    set account_id = excluded.account_id,
      household_id = excluded.household_id,
      amount_cents = excluded.amount_cents,
      currency = excluded.currency,
      date = excluded.date,
      deleted_at = null,
      deleted_reason = null,
      updated_at = clock_timestamp()
    where fee.transfer_fee_transfer_id = v_id;
    if not found then
      raise exception 'TRANSFER_FEE_CONFLICT' using errcode = '23505';
    end if;
  elsif v_fee_id is not null then
    update public.expenses
    set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted', updated_at = clock_timestamp()
    where id = v_fee_id and transfer_fee_transfer_id = v_id and deleted_at is null;
  end if;

  return jsonb_build_object('applied', true, 'data', public.wallet_transfer_record_v2(v_id));
exception
  when invalid_text_representation or numeric_value_out_of_range
    or invalid_datetime_format or datetime_field_overflow then
    raise exception 'VALIDATION_ERROR' using errcode = '22023';
end;
$$;

revoke all on function public.wallet_transfer_record_v2(uuid),
  public.wallet_transfer_baseline_values_v2(uuid, uuid, bigint, text, bigint, text, numeric, bigint, date, time, text),
  public.mutate_wallet_transfer_v2(uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.wallet_transfer_record_v2(uuid),
  public.mutate_wallet_transfer_v2(uuid, text, jsonb)
  to service_role;

-- 5. Readers --------------------------------------------------------------------
-- Each reader below is its current definition with only the leg values
-- changed: a row or sum of money arriving in a wallet uses to_amount_cents and
-- to_currency; money leaving uses amount_cents and currency, as before.

-- The transfer's own values on each of its rows, so an app can show and edit
-- both principals, the rate and the fee from any leg. The rate is text: the
-- confirmed value, without binary rounding.
create or replace function public.wallet_transfer_leg_fields_v2(
  p_transfer public.account_transfers
) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'transfer_id', p_transfer.id,
    'from_account_id', p_transfer.from_account_id,
    'to_account_id', p_transfer.to_account_id,
    'source_amount_cents', p_transfer.amount_cents,
    'source_currency', p_transfer.currency,
    'to_amount_cents', p_transfer.to_amount_cents,
    'to_currency', p_transfer.to_currency,
    'exchange_rate', trim_scale(p_transfer.exchange_rate)::text,
    'fee_amount_cents', p_transfer.fee_amount_cents,
    'fee_expense_id', p_transfer.fee_expense_id,
    'transfer_contract_version', p_transfer.transfer_contract_version
  );
$$;

-- get_wallet_ledger_totals_v1 (20261212140000): a wallet receives the
-- received principal, in its own currency.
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
      coalesce(sum(coalesce(transfer.to_amount_cents, 0)), 0)::bigint as cents
    from public.account_transfers transfer
    join wallets on wallets.id = transfer.to_account_id
    where wallets.currency = ''
      or upper(btrim(coalesce(transfer.to_currency, ''))) = wallets.currency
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

-- mobile_sync_transfer_json (20261212130000): each row carries its own
-- wallet's principal and currency, plus the transfer's values.
create or replace function public.mobile_sync_transfer_json(
  p_transfer public.account_transfers
) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', 'transfer:' || p_transfer.id::text || ':' || direction.value,
    'user_id', p_transfer.created_by_user_id,
    'household_id', p_transfer.household_id,
    'date', p_transfer.date,
    'time', p_transfer.time::text,
    'transfer_time', p_transfer.time::text,
    'amount_cents', abs(case when direction.value = 'in'
      then p_transfer.to_amount_cents else p_transfer.amount_cents end),
    'currency', case when direction.value = 'in'
      then p_transfer.to_currency else p_transfer.currency end,
    'category', 'transfers',
    'created_at', p_transfer.created_at,
    'updated_at', p_transfer.updated_at,
    'raw_text', coalesce(nullif(btrim(p_transfer.note), ''), 'Transfer ' || direction.value),
    'account_id', account.id,
    'account_name', account.name,
    'account_icon', account.icon,
    'account_color', account.color,
    'type', case when direction.value = 'in' then 'income' else 'expense' end,
    'analytics_class', 'transfer_' || direction.value,
    'analytics_is_final', true,
    'analytics_spending_multiplier', 0,
    'analytics_counts_toward_income', false,
    'is_recurring', false,
    'sync_revision', p_transfer.sync_revision
  ) || public.wallet_transfer_leg_fields_v2(p_transfer)
  order by direction.value), '[]'::jsonb)
  from (values ('in'), ('out')) as direction(value)
  join public.accounts account on account.id = case
    when direction.value = 'in' then p_transfer.to_account_id
    else p_transfer.from_account_id
  end;
$$;

revoke all on function public.mobile_sync_transfer_json(public.account_transfers)
  from public, anon, authenticated;

-- enrich_wallet_transfer_time_items (production baseline), used by the
-- superseded get_mobile_transfer_delta_v1 that older apps may still call.
create or replace function public.enrich_wallet_transfer_time_items(p_items jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $_$
  with items as (
    select value, ordinality,
      case when value ->> 'id' ~* '^transfer:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(in|out)$'
        then split_part(value ->> 'id', ':', 2)::uuid end as transfer_id,
      split_part(value ->> 'id', ':', 3) = 'in' as incoming
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) with ordinality
  )
  select coalesce(jsonb_agg(
    case when transfer.id is null then items.value
      else items.value || jsonb_build_object(
        'date', transfer.date, 'time', transfer.time::text,
        'transfer_time', transfer.time::text, 'updated_at', transfer.updated_at,
        'amount_cents', abs(case when items.incoming
          then transfer.to_amount_cents else transfer.amount_cents end),
        'currency', case when items.incoming
          then transfer.to_currency else transfer.currency end
      ) || public.wallet_transfer_leg_fields_v2(transfer) end order by items.ordinality
  ), '[]'::jsonb)
  from items
  left join public.account_transfers transfer on transfer.id = items.transfer_id;
$_$;

-- get_user_transactions_page_v6 (20261212131000): leg values, transfer
-- fields and the fee's owning transfer.
create or replace function public.get_user_transactions_page_v6(
  p_user_id uuid,
  p_household_id uuid default null,
  p_currency text default null,
  p_currencies text[] default null,
  p_category text default null,
  p_account_id uuid default null,
  p_include_unassigned_account boolean default false,
  p_categories text[] default null,
  p_type text default 'all',
  p_search_query text default null,
  p_start_date date default null,
  p_end_date date default null,
  p_page_size integer default 60,
  p_cursor_date date default null,
  p_cursor_created_at timestamptz default null,
  p_cursor_id text default null,
  p_include_transfers boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_page_size integer := greatest(1, least(coalesce(p_page_size, 60), 200));
  v_currencies text[];
  v_categories text[];
  v_category text := lower(p_category);
  v_type text := coalesce(lower(p_type), 'all');
  v_search text := nullif(lower(btrim(coalesce(p_search_query, ''))), '');
  v_contact_ids uuid[];
  v_cursor_created_at timestamptz := coalesce(p_cursor_created_at, 'infinity'::timestamptz);
  v_cursor_id text := coalesce(p_cursor_id, repeat('z', 64));
  v_payload jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized transaction page access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members membership
    where membership.household_id = p_household_id and membership.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household transaction page access' using errcode = '42501';
  end if;

  v_currencies := nullif(array(
    select distinct upper(trim(value))
    from unnest(coalesce(p_currencies, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);
  if v_currencies is null and nullif(trim(coalesce(p_currency, '')), '') is not null then
    v_currencies := array[upper(trim(p_currency))];
  end if;
  v_categories := nullif(array(
    select distinct lower(trim(value))
    from unnest(coalesce(p_categories, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);
  select coalesce(array_agg(contact.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts contact
  where contact.user_id = p_user_id;

  -- Each scope is read on its own, newest first, and stops at one row past
  -- the page. Only one of the expense scopes applies to a call.
  with own_rows as (
    select e.id::text as sort_id, e.date, e.created_at, e.id as expense_id, null::uuid as transfer_id
    from public.expenses e
    where p_household_id is null
      and e.user_id = p_user_id
      and e.household_id is null
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any (v_currencies))
      and (p_account_id is null or e.account_id = p_account_id
        or (p_include_unassigned_account and e.account_id is null))
      and (v_category is null or lower(coalesce(e.category, 'uncategorized')) = v_category)
      and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any (v_categories))
      and (v_type = 'all'
        or (v_type = 'expense' and e.analytics_spending_multiplier <> 0)
        or (v_type = 'income' and e.analytics_counts_toward_income))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (v_search is null or public.transaction_matches_search(
        v_search, e.category, e.raw_text, e.merchant, e.amount_cents))
      and (p_cursor_date is null
        or (e.date, e.created_at, e.id::text) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by e.date desc, e.created_at desc, e.id::text desc
    limit v_page_size + 1
  ), contact_rows as (
    select e.id::text as sort_id, e.date, e.created_at, e.id as expense_id, null::uuid as transfer_id
    from public.expenses e
    where p_household_id is null
      and e.user_id is null
      and e.contact_id = any (v_contact_ids)
      and e.household_id is null
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any (v_currencies))
      and (p_account_id is null or e.account_id = p_account_id
        or (p_include_unassigned_account and e.account_id is null))
      and (v_category is null or lower(coalesce(e.category, 'uncategorized')) = v_category)
      and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any (v_categories))
      and (v_type = 'all'
        or (v_type = 'expense' and e.analytics_spending_multiplier <> 0)
        or (v_type = 'income' and e.analytics_counts_toward_income))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (v_search is null or public.transaction_matches_search(
        v_search, e.category, e.raw_text, e.merchant, e.amount_cents))
      and (p_cursor_date is null
        or (e.date, e.created_at, e.id::text) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by e.date desc, e.created_at desc, e.id::text desc
    limit v_page_size + 1
  ), shared_rows as (
    -- Another member's restricted rows are never part of a Shared Space page.
    select e.id::text as sort_id, e.date, e.created_at, e.id as expense_id, null::uuid as transfer_id
    from public.expenses e
    where p_household_id is not null
      and e.household_id = p_household_id
      and (e.user_id is not distinct from p_user_id
        or coalesce(e.privacy_scope::text, '') = 'full')
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any (v_currencies))
      and (p_account_id is null or e.account_id = p_account_id
        or (p_include_unassigned_account and e.account_id is null))
      and (v_category is null or lower(coalesce(e.category, 'uncategorized')) = v_category)
      and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any (v_categories))
      and (v_type = 'all'
        or (v_type = 'expense' and e.analytics_spending_multiplier <> 0)
        or (v_type = 'income' and e.analytics_counts_toward_income))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (v_search is null or public.transaction_matches_search(
        v_search, e.category, e.raw_text, e.merchant, e.amount_cents))
      and (p_cursor_date is null
        or (e.date, e.created_at, e.id::text) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by e.date desc, e.created_at desc, e.id::text desc
    limit v_page_size + 1
  ), transfer_rows as (
    -- A wallet's feed shows the leg on that wallet; the unfiltered feed, when
    -- asked, shows both legs.
    select found.sort_id, found.date, found.created_at, null::uuid as expense_id, found.id as transfer_id
    from (
      select t.id, t.date, t.created_at,
        'transfer:' || t.id::text || ':' || leg.direction as sort_id,
        coalesce(nullif(trim(t.note), ''), case
          when leg.direction = 'in' then 'Transfer in' else 'Transfer out'
        end) as raw_text,
        abs(case when leg.direction = 'in' then t.to_amount_cents else t.amount_cents end)::bigint as amount_cents
      from public.account_transfers t
      cross join lateral (values ('in'), ('out')) as leg(direction)
      where (p_account_id is not null or coalesce(p_include_transfers, false))
        and (
          p_account_id is null
          or (leg.direction = 'in' and t.to_account_id = p_account_id)
          or (leg.direction = 'out' and t.from_account_id = p_account_id)
        )
        and (
          (p_household_id is null and t.household_id is null and t.created_by_user_id = p_user_id)
          or (p_household_id is not null and t.household_id = p_household_id)
        )
        and (v_currencies is null or upper(coalesce(case when leg.direction = 'in' then t.to_currency else t.currency end, '')) = any (v_currencies))
        and (v_category is null or v_category = 'transfers')
        and (v_categories is null or 'transfers' = any (v_categories))
        -- A transfer is neither spending nor income.
        and v_type = 'all'
        and (p_start_date is null or t.date >= p_start_date)
        and (p_end_date is null or t.date <= p_end_date)
    ) found
    where (v_search is null or public.transaction_matches_search(
        v_search, 'transfers', found.raw_text, null, found.amount_cents))
      and (p_cursor_date is null
        or (found.date, found.created_at, found.sort_id) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by found.date desc, found.created_at desc, found.sort_id desc
    limit v_page_size + 1
  ), ordered as materialized (
    select merged.*
    from (
      select * from own_rows
      union all select * from contact_rows
      union all select * from shared_rows
      union all select * from transfer_rows
    ) merged
    order by merged.date desc, merged.created_at desc, merged.sort_id desc
    limit v_page_size + 1
  ), page as materialized (
    select * from ordered order by date desc, created_at desc, sort_id desc limit v_page_size
  ), has_more as (
    select exists (select 1 from ordered offset v_page_size) as value
  ), items as (
    select page.date, page.created_at, page.sort_id, jsonb_build_object(
      'id', page.sort_id,
      'contact_id', e.contact_id,
      'user_id', e.user_id,
      'household_id', e.household_id,
      'date', e.date,
      'amount_cents', e.amount_cents,
      'currency', e.currency,
      'category', e.category,
      'created_at', e.created_at,
      'updated_at', e.updated_at,
      'raw_text', e.raw_text,
      'merchant', e.merchant,
      'breakdown', e.breakdown,
      'receipt_image_url', e.receipt_image_url,
      'split_group_id', e.split_group_id,
      'bank_account_id', e.bank_account_id,
      'account_id', e.account_id,
      'type', lower(coalesce(e.type::text, 'expense')),
      'is_recurring', e.is_recurring,
      'analytics_class', e.analytics_class,
      'analytics_is_final', e.analytics_is_final,
      'analytics_spending_multiplier', e.analytics_spending_multiplier,
      'analytics_counts_toward_income', e.analytics_counts_toward_income,
      'provider_recurring', (
        e.provider = 'plaid'
        and e.bank_account_id is not null
        and nullif(btrim(e.provider_transaction_id), '') is not null
        and exists (
          select 1
          from public.expenses template
          where template.user_id = e.user_id
            and template.household_id is not distinct from e.household_id
            and template.deleted_at is null
            and coalesce(template.is_recurring, false)
            and template.provider_fields ->> 'source' = 'plaid_recurring_template'
            and template.provider_fields ->> 'bank_account_id' = e.bank_account_id::text
            and jsonb_typeof(template.provider_fields -> 'transaction_ids') = 'array'
            and (template.provider_fields -> 'transaction_ids') ? e.provider_transaction_id
        )
      ),
      'parent_recurring_id', e.parent_recurring_id,
      'scheduled_occurrence_date', e.scheduled_occurrence_date,
      'recurring_confirmed_at', e.recurring_confirmed_at,
      'recurring_confirmation_source', e.recurring_confirmation_source,
      'merchant_id', e.merchant_id,
      'merchant_domain', merchant.domain,
      'merchant_structured_name', e.merchant_structured_name,
      'merchant_logo_url', public.expense_merchant_logo_url(merchant.logo_identifier),
      'category_icon_key', e.category_icon_key,
      'sync_revision', e.sync_revision
    ) || jsonb_build_object('transfer_fee_transfer_id', e.transfer_fee_transfer_id) || case
      -- The save key is the caller's only.
      when e.user_id = p_user_id and e.idempotency_key is not null
        then jsonb_build_object('idempotency_key', e.idempotency_key)
      else '{}'::jsonb
    end as item
    from page
    join public.expenses e on e.id = page.expense_id
    left join public.merchants merchant on merchant.id = e.merchant_id
    union all
    select page.date, page.created_at, page.sort_id, jsonb_build_object(
      'id', page.sort_id,
      'contact_id', null,
      'user_id', t.created_by_user_id,
      'household_id', t.household_id,
      'date', t.date,
      'time', t.time::text,
      'transfer_time', t.time::text,
      'amount_cents', abs(case when right(page.sort_id, 3) = ':in' then t.to_amount_cents else t.amount_cents end)::bigint,
      'currency', case when right(page.sort_id, 3) = ':in' then t.to_currency else t.currency end,
      'category', 'transfers',
      'created_at', t.created_at,
      'updated_at', t.updated_at,
      'raw_text', coalesce(nullif(trim(t.note), ''), case
        when right(page.sort_id, 3) = ':in' then 'Transfer in' else 'Transfer out'
      end),
      'merchant', null,
      'breakdown', null,
      'receipt_image_url', null,
      'split_group_id', null,
      'account_id', case when right(page.sort_id, 3) = ':in' then t.to_account_id else t.from_account_id end,
      -- As in the sync shape: a page row replaces the stored one on mobile.
      'account_name', account.name,
      'account_icon', account.icon,
      'account_color', account.color,
      'type', case when right(page.sort_id, 3) = ':in' then 'income' else 'expense' end,
      'is_recurring', false,
      'analytics_class', case when right(page.sort_id, 3) = ':in' then 'transfer_in' else 'transfer_out' end,
      'analytics_is_final', true,
      'analytics_spending_multiplier', 0,
      'analytics_counts_toward_income', false,
      'provider_recurring', false,
      'parent_recurring_id', null,
      'scheduled_occurrence_date', null,
      'recurring_confirmed_at', null,
      'recurring_confirmation_source', null,
      'merchant_id', null,
      'merchant_domain', null,
      'merchant_structured_name', null,
      'merchant_logo_url', null,
      'category_icon_key', null,
      'sync_revision', t.sync_revision
    ) || public.wallet_transfer_leg_fields_v2(t) as item
    from page
    join public.account_transfers t on t.id = page.transfer_id
    left join public.accounts account
      on account.id = case when right(page.sort_id, 3) = ':in' then t.to_account_id else t.from_account_id end
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(items.item order by items.date desc, items.created_at desc, items.sort_id desc)
      from items
    ), '[]'::jsonb),
    'has_more', (select value from has_more),
    'next_cursor', (
      select jsonb_build_object('date', page.date, 'created_at', page.created_at, 'id', page.sort_id)
      from page
      where (select value from has_more)
      order by page.date asc, page.created_at asc, page.sort_id asc
      limit 1
    )
  ) into v_payload;

  return v_payload;
end;
$$;

-- get_user_transactions_page_v2 (20261212120000): a wallet's incoming leg.
create or replace function public.get_user_transactions_page_v2(
  p_user_id uuid,
  p_household_id uuid default null,
  p_currency text default null,
  p_currencies text[] default null,
  p_category text default null,
  p_account_id uuid default null,
  p_include_unassigned_account boolean default false,
  p_categories text[] default null,
  p_type text default 'all',
  p_search_query text default null,
  p_start_date date default null,
  p_end_date date default null,
  p_page_size integer default 60,
  p_cursor_date date default null,
  p_cursor_created_at timestamptz default null,
  p_cursor_id text default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_page_size integer := greatest(1, least(coalesce(p_page_size, 60), 200));
  v_currencies text[];
  v_categories text[];
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized transaction page access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household transaction page access' using errcode = '42501';
  end if;

  v_currencies := nullif(array(
    select distinct upper(trim(value))
    from unnest(coalesce(p_currencies, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);
  if v_currencies is null and nullif(trim(coalesce(p_currency, '')), '') is not null then
    v_currencies := array[upper(trim(p_currency))];
  end if;
  v_categories := nullif(array(
    select distinct lower(trim(value))
    from unnest(coalesce(p_categories, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);

  with contact_ids as (
    select uc.id from public.user_contacts uc where uc.user_id = p_user_id
  ), expense_items as (
    select
      e.id::text as id, e.contact_id, e.user_id, e.household_id, e.date,
      e.amount_cents, e.currency,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.category end as category,
      e.created_at, e.updated_at,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.raw_text end as raw_text,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.merchant end as merchant,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.breakdown end as breakdown,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.receipt_image_url end as receipt_image_url,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.split_group_id end as split_group_id,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.account_id end as account_id,
      lower(coalesce(e.type::text, 'expense')) as type,
      e.is_recurring, e.analytics_class, e.analytics_is_final,
      e.analytics_spending_multiplier, e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null and e.household_id is null
          and (e.user_id = p_user_id or exists (
            select 1 from contact_ids c where c.id = e.contact_id
          ))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full'
      )
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any(v_currencies))
      and (p_account_id is null or e.account_id = p_account_id or (
        p_include_unassigned_account and e.account_id is null
      ))
  ), transfer_items as (
    select
      ('transfer:' || t.id::text || ':' || case when t.to_account_id = p_account_id then 'in' else 'out' end) as id,
      null::uuid as contact_id, t.created_by_user_id as user_id,
      t.household_id, t.date, abs(case when t.to_account_id = p_account_id then t.to_amount_cents else t.amount_cents end)::bigint as amount_cents,
      case when t.to_account_id = p_account_id then t.to_currency else t.currency end, 'transfers'::text as category, t.created_at, t.updated_at,
      coalesce(nullif(trim(t.note), ''), case
        when t.to_account_id = p_account_id then 'Transfer in' else 'Transfer out'
      end) as raw_text,
      null::text as merchant, null::jsonb as breakdown,
      null::text as receipt_image_url, null::uuid as split_group_id,
      case when t.to_account_id = p_account_id then t.to_account_id else t.from_account_id end as account_id,
      case when t.to_account_id = p_account_id then 'income' else 'expense' end as type,
      false as is_recurring,
      case when t.to_account_id = p_account_id then 'transfer_in' else 'transfer_out' end as analytics_class,
      true as analytics_is_final, 0::smallint as analytics_spending_multiplier,
      false as analytics_counts_toward_income
    from public.account_transfers t
    where p_account_id is not null
      and (t.from_account_id = p_account_id or t.to_account_id = p_account_id)
      and (
        (p_household_id is null and t.household_id is null and t.created_by_user_id = p_user_id)
        or (p_household_id is not null and t.household_id = p_household_id)
      )
      and (v_currencies is null or upper(coalesce(case when t.to_account_id = p_account_id then t.to_currency else t.currency end, '')) = any(v_currencies))
  ), combined_items as (
    select * from expense_items
    union all
    select * from transfer_items
  ), filtered_items as (
    select * from combined_items i
    where (p_category is null or lower(coalesce(i.category, 'uncategorized')) = lower(p_category))
      and (v_categories is null or lower(coalesce(i.category, 'uncategorized')) = any(v_categories))
      and (
        coalesce(lower(p_type), 'all') = 'all'
        or (lower(p_type) = 'expense' and i.analytics_spending_multiplier <> 0)
        or (lower(p_type) = 'income' and i.analytics_counts_toward_income)
      )
      and (p_start_date is null or i.date >= p_start_date)
      and (p_end_date is null or i.date <= p_end_date)
      and (
        coalesce(trim(p_search_query), '') = ''
        or lower(coalesce(i.category, 'uncategorized')) like '%' || lower(trim(p_search_query)) || '%'
        or lower(coalesce(i.raw_text, '')) like '%' || lower(trim(p_search_query)) || '%'
        or ((i.amount_cents::numeric / 100.0)::text like '%' || trim(p_search_query) || '%')
      )
      and (
        p_cursor_date is null
        or (i.date, i.created_at, i.id) < (
          p_cursor_date,
          coalesce(p_cursor_created_at, 'infinity'::timestamptz),
          coalesce(p_cursor_id, repeat('z', 64))
        )
      )
  ), ordered_items as (
    select * from filtered_items
    order by date desc, created_at desc, id desc
    limit v_page_size + 1
  ), page_items as (
    select * from ordered_items limit v_page_size
  ), next_item as (
    select * from ordered_items offset v_page_size limit 1
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(p) order by p.date desc, p.created_at desc, p.id desc) from page_items p), '[]'::jsonb),
    'has_more', exists(select 1 from next_item),
    'next_cursor', (
      select case when exists(select 1 from next_item) then jsonb_build_object(
        'date', p.date, 'created_at', p.created_at, 'id', p.id
      ) else null end
      from page_items p
      order by p.date asc, p.created_at asc, p.id asc
      limit 1
    )
  ) into v_payload;

  return coalesce(v_payload, jsonb_build_object(
    'items', '[]'::jsonb, 'has_more', false, 'next_cursor', null
  ));
end;
$$;

-- get_user_transactions_page_v1 (production baseline): the incoming leg.
CREATE OR REPLACE FUNCTION public.get_user_transactions_page_v1(p_user_id uuid, p_household_id uuid DEFAULT NULL::uuid, p_currency text DEFAULT NULL::text, p_currencies text[] DEFAULT NULL::text[], p_category text DEFAULT NULL::text, p_account_id uuid DEFAULT NULL::uuid, p_include_unassigned_account boolean DEFAULT false, p_categories text[] DEFAULT NULL::text[], p_type text DEFAULT 'all'::text, p_search_query text DEFAULT NULL::text, p_start_date date DEFAULT NULL::date, p_end_date date DEFAULT NULL::date, p_page_size integer DEFAULT 60, p_cursor_date date DEFAULT NULL::date, p_cursor_created_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_cursor_id text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
declare
  v_page_size integer := greatest(1, least(coalesce(p_page_size, 60), 200));
  v_currencies text[];
  v_categories text[];
  v_payload jsonb;
begin
  v_currencies := nullif(
    array(
      select distinct upper(trim(value))
      from unnest(coalesce(p_currencies, '{}'::text[])) as currency_value(value)
      where trim(value) <> ''
    ),
    '{}'::text[]
  );
  if v_currencies is null and nullif(trim(coalesce(p_currency, '')), '') is not null then
    v_currencies := array[upper(trim(p_currency))];
  end if;

  v_categories := nullif(
    array(
      select distinct lower(trim(value))
      from unnest(coalesce(p_categories, '{}'::text[])) as category_value(value)
      where trim(value) <> ''
    ),
    '{}'::text[]
  );

  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized transaction page access'
      using errcode = '42501';
  end if;

  if p_household_id is not null and not exists (
    select 1
    from public.household_members hm
    where hm.household_id = p_household_id
      and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household transaction page access'
      using errcode = '42501';
  end if;

  -- Fast path used by Pocket Details: category-filtered expense rows for one
  -- bounded month range. This keeps category/date/type predicates inside the
  -- first expense scan and avoids the transfer branch, which is only relevant
  -- for account-scoped wallet feeds.
  if p_account_id is null
     and v_categories is not null
     and p_start_date is not null
     and p_end_date is not null
     and coalesce(lower(p_type), 'all') = 'expense'
     and coalesce(trim(p_search_query), '') = '' then
    with contact_ids as (
      select uc.id
      from public.user_contacts uc
      where uc.user_id = p_user_id
    ),
    filtered_expenses as (
      select
        e.id::text as id,
        e.contact_id,
        e.user_id,
        e.household_id,
        e.date,
        e.amount_cents,
        e.currency,
        e.category,
        e.created_at,
        e.updated_at,
        e.raw_text,
        e.merchant,
        e.breakdown,
        e.receipt_image_url,
        e.split_group_id,
        e.account_id,
        lower(coalesce(e.type::text, 'expense')) as type,
        e.is_recurring
      from public.expenses e
      where coalesce(e.is_recurring, false) = false
        and (
          e.type is null
          or e.type = 'expense'
        )
        and (
          (
            p_household_id is null
            and e.household_id is null
            and (
              e.user_id = p_user_id
              or exists (
                select 1
                from contact_ids c
                where c.id = e.contact_id
              )
            )
          )
          or (
            p_household_id is not null
            and e.household_id = p_household_id
          )
        )
        and (
          v_currencies is null
          or upper(coalesce(e.currency, '')) = any(v_currencies)
        )
        and lower(coalesce(e.category, 'uncategorized')) = any(p_categories)
        and (p_category is null or lower(coalesce(e.category, 'uncategorized')) = lower(p_category))
        and (p_start_date is null or e.date >= p_start_date)
        and (p_end_date is null or e.date <= p_end_date)
        and (
          p_cursor_date is null
          or (e.date, e.created_at, e.id::text) < (
            p_cursor_date,
            coalesce(p_cursor_created_at, 'infinity'::timestamptz),
            coalesce(p_cursor_id, repeat('z', 64))
          )
        )
      order by e.date desc, e.created_at desc, e.id::text desc
      limit v_page_size + 1
    ),
    page_items as (
      select *
      from filtered_expenses
      limit v_page_size
    ),
    next_item as (
      select *
      from filtered_expenses
      offset v_page_size
      limit 1
    )
    select jsonb_build_object(
      'items', coalesce(
        (
          select jsonb_agg(
            jsonb_build_object(
              'id', p.id,
              'contact_id', p.contact_id,
              'user_id', p.user_id,
              'household_id', p.household_id,
              'date', p.date,
              'amount_cents', p.amount_cents,
              'currency', p.currency,
              'category', p.category,
              'created_at', p.created_at,
              'updated_at', p.updated_at,
              'raw_text', p.raw_text,
              'merchant', p.merchant,
              'breakdown', p.breakdown,
              'receipt_image_url', p.receipt_image_url,
              'split_group_id', p.split_group_id,
              'account_id', p.account_id,
              'type', p.type,
              'is_recurring', p.is_recurring
            )
            order by p.date desc, p.created_at desc, p.id desc
          )
          from page_items p
        ),
        '[]'::jsonb
      ),
      'has_more', exists(select 1 from next_item),
      'next_cursor', (
        select case
          when exists(select 1 from next_item) then jsonb_build_object(
            'date', p.date,
            'created_at', p.created_at,
            'id', p.id
          )
          else null
        end
        from page_items p
        order by p.date asc, p.created_at asc, p.id asc
        limit 1
      )
    ) into v_payload;

    return coalesce(
      v_payload,
      jsonb_build_object(
        'items', '[]'::jsonb,
        'has_more', false,
        'next_cursor', null
      )
    );
  end if;

  -- Fast path used by Wallet Details: one wallet, no unassigned-account merge.
  -- This lets Postgres seek directly into account/currency/date indexes instead
  -- of planning the generic account_id/unassigned OR predicate.
  if p_account_id is not null and coalesce(p_include_unassigned_account, false) = false then
    with contact_ids as (
      select uc.id
      from public.user_contacts uc
      where uc.user_id = p_user_id
    ),
    filtered_expenses as (
      select
        e.id::text as id,
        e.contact_id,
        e.user_id,
        e.household_id,
        e.date,
        e.amount_cents,
        e.currency,
        e.category,
        e.created_at,
        e.updated_at,
        e.raw_text,
        e.merchant,
        e.breakdown,
        e.receipt_image_url,
        e.split_group_id,
        e.account_id,
        lower(coalesce(e.type::text, 'expense')) as type,
        e.is_recurring
      from public.expenses e
      where e.account_id = p_account_id
        and coalesce(e.is_recurring, false) = false
        and (
          (
            p_household_id is null
            and e.household_id is null
            and (
              e.user_id = p_user_id
              or exists (
                select 1
                from contact_ids c
                where c.id = e.contact_id
              )
            )
          )
          or (
            p_household_id is not null
            and e.household_id = p_household_id
          )
        )
        and (
          v_currencies is null
          or upper(coalesce(e.currency, '')) = any(v_currencies)
        )
        and (
          p_category is null
          or lower(coalesce(e.category, 'uncategorized')) = lower(p_category)
        )
        and (
          p_categories is null
          or array_length(p_categories, 1) is null
          or lower(coalesce(e.category, 'uncategorized')) = any(p_categories)
        )
        and (
          coalesce(lower(p_type), 'all') = 'all'
          or lower(coalesce(e.type::text, 'expense')) = lower(p_type)
        )
        and (p_start_date is null or e.date >= p_start_date)
        and (p_end_date is null or e.date <= p_end_date)
        and (
          coalesce(trim(p_search_query), '') = ''
          or lower(coalesce(e.category, 'uncategorized')) like '%' || lower(trim(p_search_query)) || '%'
          or lower(coalesce(e.raw_text, '')) like '%' || lower(trim(p_search_query)) || '%'
          or ((e.amount_cents::numeric / 100.0)::text like '%' || trim(p_search_query) || '%')
        )
        and (
          p_cursor_date is null
          or (e.date, e.created_at, e.id::text) < (
            p_cursor_date,
            coalesce(p_cursor_created_at, 'infinity'::timestamptz),
            coalesce(p_cursor_id, repeat('z', 64))
          )
        )
      order by e.date desc, e.created_at desc, e.id::text desc
      limit v_page_size + 1
    ),
    filtered_transfer_out as (
      select
        ('transfer:' || t.id::text || ':out') as id,
        null::uuid as contact_id,
        t.created_by_user_id as user_id,
        t.household_id,
        t.date,
        abs(t.amount_cents)::bigint as amount_cents,
        t.currency,
        'transfers'::text as category,
        t.created_at,
        t.updated_at,
        coalesce(nullif(trim(t.note), ''), 'Transfer out') as raw_text,
        null::text as merchant,
        null::jsonb as breakdown,
        null::text as receipt_image_url,
        null::uuid as split_group_id,
        t.from_account_id as account_id,
        'expense'::text as type,
        false as is_recurring
      from public.account_transfers t
      where t.from_account_id = p_account_id
        and (
          (
            p_household_id is null
            and t.household_id is null
            and t.created_by_user_id = p_user_id
          )
          or (
            p_household_id is not null
            and t.household_id = p_household_id
          )
        )
        and (
          v_currencies is null
          or upper(coalesce(t.currency, '')) = any(v_currencies)
        )
        and (
          coalesce(lower(p_type), 'all') in ('all', 'expense')
        )
        and (p_start_date is null or t.date >= p_start_date)
        and (p_end_date is null or t.date <= p_end_date)
        and (
          p_category is null
          or lower(p_category) = 'transfers'
        )
        and (
          p_categories is null
          or array_length(p_categories, 1) is null
          or 'transfers' = any(p_categories)
        )
        and (
          coalesce(trim(p_search_query), '') = ''
          or 'transfers' like '%' || lower(trim(p_search_query)) || '%'
          or lower(coalesce(nullif(trim(t.note), ''), 'Transfer out')) like '%' || lower(trim(p_search_query)) || '%'
          or ((abs(t.amount_cents)::numeric / 100.0)::text like '%' || trim(p_search_query) || '%')
        )
        and (
          p_cursor_date is null
          or (t.date, t.created_at, ('transfer:' || t.id::text || ':out')) < (
            p_cursor_date,
            coalesce(p_cursor_created_at, 'infinity'::timestamptz),
            coalesce(p_cursor_id, repeat('z', 64))
          )
        )
      order by t.date desc, t.created_at desc, ('transfer:' || t.id::text || ':out') desc
      limit v_page_size + 1
    ),
    filtered_transfer_in as (
      select
        ('transfer:' || t.id::text || ':in') as id,
        null::uuid as contact_id,
        t.created_by_user_id as user_id,
        t.household_id,
        t.date,
        abs(t.to_amount_cents)::bigint as amount_cents,
        t.to_currency as currency,
        'transfers'::text as category,
        t.created_at,
        t.updated_at,
        coalesce(nullif(trim(t.note), ''), 'Transfer in') as raw_text,
        null::text as merchant,
        null::jsonb as breakdown,
        null::text as receipt_image_url,
        null::uuid as split_group_id,
        t.to_account_id as account_id,
        'income'::text as type,
        false as is_recurring
      from public.account_transfers t
      where t.to_account_id = p_account_id
        and (
          (
            p_household_id is null
            and t.household_id is null
            and t.created_by_user_id = p_user_id
          )
          or (
            p_household_id is not null
            and t.household_id = p_household_id
          )
        )
        and (
          v_currencies is null
          or upper(coalesce(t.to_currency, '')) = any(v_currencies)
        )
        and (
          coalesce(lower(p_type), 'all') in ('all', 'income')
        )
        and (p_start_date is null or t.date >= p_start_date)
        and (p_end_date is null or t.date <= p_end_date)
        and (
          p_category is null
          or lower(p_category) = 'transfers'
        )
        and (
          p_categories is null
          or array_length(p_categories, 1) is null
          or 'transfers' = any(p_categories)
        )
        and (
          coalesce(trim(p_search_query), '') = ''
          or 'transfers' like '%' || lower(trim(p_search_query)) || '%'
          or lower(coalesce(nullif(trim(t.note), ''), 'Transfer in')) like '%' || lower(trim(p_search_query)) || '%'
          or ((abs(t.to_amount_cents)::numeric / 100.0)::text like '%' || trim(p_search_query) || '%')
        )
        and (
          p_cursor_date is null
          or (t.date, t.created_at, ('transfer:' || t.id::text || ':in')) < (
            p_cursor_date,
            coalesce(p_cursor_created_at, 'infinity'::timestamptz),
            coalesce(p_cursor_id, repeat('z', 64))
          )
        )
      order by t.date desc, t.created_at desc, ('transfer:' || t.id::text || ':in') desc
      limit v_page_size + 1
    ),
    combined_items as (
      select * from filtered_expenses
      union all
      select * from filtered_transfer_out
      union all
      select * from filtered_transfer_in
    ),
    ordered_expenses as (
      select *
      from combined_items
      order by date desc, created_at desc, id desc
      limit v_page_size + 1
    ),
    page_items as (
      select *
      from ordered_expenses
      limit v_page_size
    ),
    next_item as (
      select *
      from ordered_expenses
      offset v_page_size
      limit 1
    )
    select jsonb_build_object(
      'items', coalesce(
        (
          select jsonb_agg(
            jsonb_build_object(
              'id', p.id,
              'contact_id', p.contact_id,
              'user_id', p.user_id,
              'household_id', p.household_id,
              'date', p.date,
              'amount_cents', p.amount_cents,
              'currency', p.currency,
              'category', p.category,
              'created_at', p.created_at,
              'updated_at', p.updated_at,
              'raw_text', p.raw_text,
              'merchant', p.merchant,
              'breakdown', p.breakdown,
              'receipt_image_url', p.receipt_image_url,
              'split_group_id', p.split_group_id,
              'account_id', p.account_id,
              'type', p.type,
              'is_recurring', p.is_recurring
            )
            order by p.date desc, p.created_at desc, p.id desc
          )
          from page_items p
        ),
        '[]'::jsonb
      ),
      'has_more', exists(select 1 from next_item),
      'next_cursor', (
        select case
          when exists(select 1 from next_item) then jsonb_build_object(
            'date', p.date,
            'created_at', p.created_at,
            'id', p.id
          )
          else null
        end
        from page_items p
        order by p.date asc, p.created_at asc, p.id asc
        limit 1
      )
    ) into v_payload;

    return coalesce(
      v_payload,
      jsonb_build_object(
        'items', '[]'::jsonb,
        'has_more', false,
        'next_cursor', null
      )
    );
  end if;

  -- General path: previous implementation retained for non-wallet-detail calls.
  with contact_ids as (
    select uc.id
    from public.user_contacts uc
    where uc.user_id = p_user_id
  ),
  filtered_expenses as (
    select
      e.id::text as id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.account_id,
      lower(coalesce(e.type::text, 'expense')) as type,
      e.is_recurring
    from public.expenses e
    where coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null
          and e.household_id is null
          and (
            e.user_id = p_user_id
            or exists (
              select 1
              from contact_ids c
              where c.id = e.contact_id
            )
          )
        )
        or (
          p_household_id is not null
          and e.household_id = p_household_id
        )
      )
      and (
        v_currencies is null
        or upper(coalesce(e.currency, '')) = any(v_currencies)
      )
      and (
        p_account_id is null
        or e.account_id = p_account_id
        or (p_include_unassigned_account = true and e.account_id is null)
      )
  ),
  filtered_transfers as (
    select
      ('transfer:' || t.id::text || ':' || case when t.to_account_id = p_account_id then 'in' else 'out' end) as id,
      null::uuid as contact_id,
      t.created_by_user_id as user_id,
      t.household_id,
      t.date,
      abs(t.amount_cents)::bigint as amount_cents,
      t.currency,
      'transfers'::text as category,
      t.created_at,
      t.updated_at,
      coalesce(
        nullif(trim(t.note), ''),
        case
          when t.to_account_id = p_account_id then 'Transfer in'
          else 'Transfer out'
        end
      ) as raw_text,
      null::text as merchant,
      null::jsonb as breakdown,
      null::text as receipt_image_url,
      null::uuid as split_group_id,
      case
        when t.to_account_id = p_account_id then t.to_account_id
        else t.from_account_id
      end as account_id,
      case
        when t.to_account_id = p_account_id then 'income'
        else 'expense'
      end as type,
      false as is_recurring
    from public.account_transfers t
    where p_account_id is not null
      and (
        t.from_account_id = p_account_id
        or t.to_account_id = p_account_id
      )
      and (
        (
          p_household_id is null
          and t.household_id is null
          and t.created_by_user_id = p_user_id
        )
        or (
          p_household_id is not null
          and t.household_id = p_household_id
        )
      )
      and (
        v_currencies is null
        or upper(coalesce(t.currency, '')) = any(v_currencies)
      )
  ),
  combined_items as (
    select * from filtered_expenses
    union all
    select * from filtered_transfers
  ),
  filtered_items as (
    select *
    from combined_items i
    where (
        p_category is null
        or lower(coalesce(i.category, 'uncategorized')) = lower(p_category)
      )
      and (
        p_categories is null
        or array_length(p_categories, 1) is null
        or lower(coalesce(i.category, 'uncategorized')) = any(p_categories)
      )
      and (
        coalesce(lower(p_type), 'all') = 'all'
        or lower(coalesce(i.type, 'expense')) = lower(p_type)
      )
      and (p_start_date is null or i.date >= p_start_date)
      and (p_end_date is null or i.date <= p_end_date)
      and (
        coalesce(trim(p_search_query), '') = ''
        or lower(coalesce(i.category, 'uncategorized')) like '%' || lower(trim(p_search_query)) || '%'
        or lower(coalesce(i.raw_text, '')) like '%' || lower(trim(p_search_query)) || '%'
        or ((i.amount_cents::numeric / 100.0)::text like '%' || trim(p_search_query) || '%')
      )
      and (
        p_cursor_date is null
        or (i.date, i.created_at, i.id::text) < (
          p_cursor_date,
          coalesce(p_cursor_created_at, 'infinity'::timestamptz),
          coalesce(p_cursor_id, repeat('z', 64))
        )
      )
  ),
  ordered_expenses as (
    select *
    from filtered_items
    order by date desc, created_at desc, id desc
    limit v_page_size + 1
  ),
  page_items as (
    select *
    from ordered_expenses
    limit v_page_size
  ),
  next_item as (
    select *
    from ordered_expenses
    offset v_page_size
    limit 1
  )
  select jsonb_build_object(
    'items', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', p.id,
            'contact_id', p.contact_id,
            'user_id', p.user_id,
            'household_id', p.household_id,
            'date', p.date,
            'amount_cents', p.amount_cents,
            'currency', p.currency,
            'category', p.category,
            'created_at', p.created_at,
            'updated_at', p.updated_at,
            'raw_text', p.raw_text,
            'merchant', p.merchant,
            'breakdown', p.breakdown,
            'receipt_image_url', p.receipt_image_url,
            'split_group_id', p.split_group_id,
            'account_id', p.account_id,
            'type', p.type,
            'is_recurring', p.is_recurring
          )
          order by p.date desc, p.created_at desc, p.id desc
        )
        from page_items p
      ),
      '[]'::jsonb
    ),
    'has_more', exists(select 1 from next_item),
    'next_cursor', (
      select case
        when exists(select 1 from next_item) then jsonb_build_object(
          'date', p.date,
          'created_at', p.created_at,
          'id', p.id
        )
        else null
      end
      from page_items p
      order by p.date asc, p.created_at asc, p.id asc
      limit 1
    )
  ) into v_payload;

  return coalesce(
    v_payload,
    jsonb_build_object(
      'items', '[]'::jsonb,
      'has_more', false,
      'next_cursor', null
    )
  );
end;
$$;

-- get_wallets_history_v1 (production baseline): either leg may be in the requested
-- currency; the wallet scope keeps only that currency's wallets.
CREATE OR REPLACE FUNCTION public.get_wallets_history_v1(p_user_id uuid, p_household_id uuid DEFAULT NULL::uuid, p_currency text DEFAULT NULL::text, p_current_month_start date DEFAULT NULL::date) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
declare
  v_current_month_start date := coalesce(p_current_month_start, date_trunc('month', now())::date);
  v_current_month_end_exclusive date := (coalesce(p_current_month_start, date_trunc('month', now())::date) + interval '1 month')::date;
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized wallets history access'
      using errcode = '42501';
  end if;

  if p_household_id is not null and not exists (
    select 1
    from public.household_members hm
    where hm.household_id = p_household_id
      and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household wallets history access'
      using errcode = '42501';
  end if;

  with contact_ids as (
    select uc.id
    from public.user_contacts uc
    where uc.user_id = p_user_id
  ),
  wallet_scope as (
    select
      a.id,
      a.created_at,
      a.opening_balance_cents,
      a.is_default,
      a.is_system,
      lower(trim(coalesce(a.name, ''))) as normalized_name
    from public.accounts a
    where (
      (p_household_id is null and a.user_id = p_user_id and a.household_id is null)
      or (p_household_id is not null and a.household_id = p_household_id)
    )
      and a.is_archived = false
      and (
        p_currency is null
        or upper(coalesce(a.currency, '')) = upper(p_currency)
      )
  ),
  legacy_wallet as (
    select coalesce(
      (
        select ws.id
        from wallet_scope ws
        where ws.is_system = true
          and ws.normalized_name = 'spending'
        order by ws.created_at asc
        limit 1
      ),
      (
        select ws.id
        from wallet_scope ws
        where ws.is_system = true
        order by ws.created_at asc
        limit 1
      ),
      (
        select ws.id
        from wallet_scope ws
        where ws.is_default = true
        order by ws.created_at asc
        limit 1
      ),
      (
        select ws.id
        from wallet_scope ws
        order by ws.created_at asc
        limit 1
      )
    ) as wallet_id
  ),
  filtered_expenses as (
    select
      e.account_id,
      e.date,
      e.amount_cents,
      e.type
    from public.expenses e
    where coalesce(e.is_recurring, false) = false
      and e.date < v_current_month_end_exclusive
      and (
        (
          p_household_id is null
          and e.household_id is null
          and (
            e.user_id = p_user_id
            or exists (
              select 1
              from contact_ids c
              where c.id = e.contact_id
            )
          )
        )
        or (
          p_household_id is not null
          and e.household_id = p_household_id
        )
      )
      and (
        p_currency is null
        or upper(coalesce(e.currency, '')) = upper(p_currency)
      )
  ),
  filtered_transfers as (
    select
      t.from_account_id,
      t.to_account_id,
      t.date,
      t.amount_cents,
      t.to_amount_cents
    from public.account_transfers t
    where t.date < v_current_month_end_exclusive
      and (
        (
          p_household_id is null
          and t.household_id is null
          and t.created_by_user_id = p_user_id
        )
        or (
          p_household_id is not null
          and t.household_id = p_household_id
        )
      )
      and (
        p_currency is null
        or upper(coalesce(t.currency, '')) = upper(p_currency)
        or upper(coalesce(t.to_currency, '')) = upper(p_currency)
      )
  ),
  earliest as (
    select coalesce(
      least(
        coalesce((select min(date_trunc('month', fe.date)::date) from filtered_expenses fe), v_current_month_start),
        coalesce((select min(date_trunc('month', ft.date)::date) from filtered_transfers ft), v_current_month_start)
      ),
      v_current_month_start
    ) as month_start
  ),
  months as (
    select generate_series(
      (select month_start from earliest),
      v_current_month_start,
      interval '1 month'
    )::date as month_start
  ),
  expense_month_deltas as (
    select
      fe.account_id as wallet_id,
      date_trunc('month', fe.date)::date as month_start,
      sum(
        case
          when lower(coalesce(fe.type::text, 'expense')) = 'income'
            then abs(fe.amount_cents)
          else -abs(fe.amount_cents)
        end
      )::bigint as delta_cents
    from filtered_expenses fe
    group by 1, 2
  ),
  transfer_month_deltas as (
    select
      ft.from_account_id as wallet_id,
      date_trunc('month', ft.date)::date as month_start,
      sum(-abs(ft.amount_cents))::bigint as delta_cents
    from filtered_transfers ft
    where ft.from_account_id is not null
    group by 1, 2
    union all
    select
      ft.to_account_id as wallet_id,
      date_trunc('month', ft.date)::date as month_start,
      sum(abs(ft.to_amount_cents))::bigint as delta_cents
    from filtered_transfers ft
    where ft.to_account_id is not null
    group by 1, 2
  ),
  wallet_month_deltas as (
    select
      d.wallet_id,
      d.month_start,
      sum(d.delta_cents)::bigint as delta_cents
    from (
      select * from expense_month_deltas
      union all
      select * from transfer_month_deltas
    ) d
    where d.wallet_id is not null
    group by d.wallet_id, d.month_start
  ),
  wallet_month_balances as (
    select
      ws.id as wallet_id,
      m.month_start,
      (
        ws.opening_balance_cents +
        coalesce(
          sum(wmd.delta_cents) over (
            partition by ws.id
            order by m.month_start
            rows between unbounded preceding and current row
          ),
          0
        )
      )::bigint as balance_cents
    from wallet_scope ws
    cross join months m
    left join wallet_month_deltas wmd
      on wmd.wallet_id = ws.id
      and wmd.month_start = m.month_start
  ),
  net_worth_series as (
    select
      m.month_start,
      coalesce(sum(wmb.balance_cents), 0)::bigint as net_worth_cents
    from months m
    left join wallet_month_balances wmb
      on wmb.month_start = m.month_start
    group by m.month_start
    order by m.month_start asc
  )
  select jsonb_build_object(
    'available_months', coalesce(
      (
        select jsonb_agg(m.month_start order by m.month_start desc)
        from months m
      ),
      jsonb_build_array(v_current_month_start)
    ),
    'net_worth_series', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'month_start', n.month_start,
            'net_worth_cents', n.net_worth_cents
          )
          order by n.month_start asc
        )
        from net_worth_series n
      ),
      '[]'::jsonb
    )
  ) into v_payload;

  return coalesce(
    v_payload,
    jsonb_build_object(
      'available_months', jsonb_build_array(v_current_month_start),
      'net_worth_series', '[]'::jsonb
    )
  );
end;
$$;

-- get_wallets_month_snapshot_v1 (production baseline): either leg may be in the requested
-- currency; the wallet scope keeps only that currency's wallets.
CREATE OR REPLACE FUNCTION public.get_wallets_month_snapshot_v1(p_user_id uuid, p_household_id uuid DEFAULT NULL::uuid, p_currency text DEFAULT NULL::text, p_month_start date DEFAULT NULL::date, p_include_archived boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
declare
  v_month_start date := coalesce(p_month_start, date_trunc('month', now())::date);
  v_month_end_exclusive date := (coalesce(p_month_start, date_trunc('month', now())::date) + interval '1 month')::date;
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized wallets month snapshot access'
      using errcode = '42501';
  end if;

  if p_household_id is not null and not exists (
    select 1
    from public.household_members hm
    where hm.household_id = p_household_id
      and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household wallets month snapshot access'
      using errcode = '42501';
  end if;

  with contact_ids as (
    select uc.id
    from public.user_contacts uc
    where uc.user_id = p_user_id
  ),
  wallet_scope as (
    select
      a.id,
      a.created_at,
      a.opening_balance_cents,
      a.is_default,
      a.is_system,
      lower(trim(coalesce(a.name, ''))) as normalized_name
    from public.accounts a
    where (
      (p_household_id is null and a.user_id = p_user_id and a.household_id is null)
      or (p_household_id is not null and a.household_id = p_household_id)
    )
      and (p_include_archived = true or a.is_archived = false)
      and (
        p_currency is null
        or upper(coalesce(a.currency, '')) = upper(p_currency)
      )
  ),
  legacy_wallet as (
    select coalesce(
      (
        select ws.id
        from wallet_scope ws
        where ws.is_system = true
          and ws.normalized_name = 'spending'
        order by ws.created_at asc
        limit 1
      ),
      (
        select ws.id
        from wallet_scope ws
        where ws.is_system = true
        order by ws.created_at asc
        limit 1
      ),
      (
        select ws.id
        from wallet_scope ws
        where ws.is_default = true
        order by ws.created_at asc
        limit 1
      ),
      (
        select ws.id
        from wallet_scope ws
        order by ws.created_at asc
        limit 1
      )
    ) as wallet_id
  ),
  filtered_expenses as (
    select
      e.account_id,
      e.date,
      e.amount_cents,
      e.type
    from public.expenses e
    where coalesce(e.is_recurring, false) = false
      and e.date < v_month_end_exclusive
      and (
        (
          p_household_id is null
          and e.household_id is null
          and (
            e.user_id = p_user_id
            or exists (
              select 1
              from contact_ids c
              where c.id = e.contact_id
            )
          )
        )
        or (
          p_household_id is not null
          and e.household_id = p_household_id
        )
      )
      and (
        p_currency is null
        or upper(coalesce(e.currency, '')) = upper(p_currency)
      )
  ),
  expense_wallet_deltas as (
    select
      fe.account_id as wallet_id,
      sum(
        case
          when lower(coalesce(fe.type::text, 'expense')) = 'income'
            then abs(fe.amount_cents)
          else -abs(fe.amount_cents)
        end
      )::bigint as delta_cents
    from filtered_expenses fe
    group by 1
  ),
  filtered_transfers as (
    select
      t.from_account_id,
      t.to_account_id,
      t.amount_cents,
      t.to_amount_cents
    from public.account_transfers t
    where t.date < v_month_end_exclusive
      and (
        (
          p_household_id is null
          and t.household_id is null
          and t.created_by_user_id = p_user_id
        )
        or (
          p_household_id is not null
          and t.household_id = p_household_id
        )
      )
      and (
        p_currency is null
        or upper(coalesce(t.currency, '')) = upper(p_currency)
        or upper(coalesce(t.to_currency, '')) = upper(p_currency)
      )
  ),
  transfer_wallet_deltas as (
    select from_account_id as wallet_id, sum(-abs(amount_cents))::bigint as delta_cents
    from filtered_transfers
    where from_account_id is not null
    group by from_account_id
    union all
    select to_account_id as wallet_id, sum(abs(to_amount_cents))::bigint as delta_cents
    from filtered_transfers
    where to_account_id is not null
    group by to_account_id
  ),
  wallet_deltas as (
    select d.wallet_id, sum(d.delta_cents)::bigint as delta_cents
    from (
      select * from expense_wallet_deltas
      union all
      select * from transfer_wallet_deltas
    ) d
    where d.wallet_id is not null
    group by d.wallet_id
  ),
  totals as (
    select
      coalesce(
        sum(
          case
            when lower(coalesce(fe.type::text, 'expense')) = 'income' then abs(fe.amount_cents)
            else 0
          end
        ),
        0
      )::bigint as income_total_cents,
      coalesce(
        sum(
          case
            when lower(coalesce(fe.type::text, 'expense')) = 'income' then 0
            else abs(fe.amount_cents)
          end
        ),
        0
      )::bigint as spent_total_cents
    from filtered_expenses fe
  ),
  wallet_balances as (
    select
      ws.id as wallet_id,
      (ws.opening_balance_cents + coalesce(wd.delta_cents, 0))::bigint as balance_cents,
      ws.created_at
    from wallet_scope ws
    left join wallet_deltas wd
      on wd.wallet_id = ws.id
  )
  select jsonb_build_object(
    'month_start', v_month_start,
    'month_end_exclusive', v_month_end_exclusive,
    'income_total_cents', (select t.income_total_cents from totals t),
    'spent_total_cents', (select t.spent_total_cents from totals t),
    'net_worth_cents', coalesce((select sum(wb.balance_cents) from wallet_balances wb), 0),
    'wallet_balances', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'wallet_id', wb.wallet_id,
            'balance_cents', wb.balance_cents
          )
          order by wb.created_at asc, wb.wallet_id asc
        )
        from wallet_balances wb
      ),
      '[]'::jsonb
    )
  ) into v_payload;

  return coalesce(
    v_payload,
    jsonb_build_object(
      'month_start', v_month_start,
      'month_end_exclusive', v_month_end_exclusive,
      'income_total_cents', 0,
      'spent_total_cents', 0,
      'net_worth_cents', 0,
      'wallet_balances', '[]'::jsonb
    )
  );
end;
$$;

-- mobile_sync_transaction_json (20261212130000): the fee's owning transfer.
create or replace function public.mobile_sync_transaction_json(
  p_expense public.expenses,
  p_user_id uuid
) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_expense.id,
    'contact_id', p_expense.contact_id,
    'user_id', coalesce(p_expense.user_id, (
      select owner.user_id
      from public.user_contacts owner
      where owner.id = p_expense.contact_id
    )),
    'household_id', p_expense.household_id,
    'date', p_expense.date,
    'amount_cents', p_expense.amount_cents,
    'currency', p_expense.currency,
    'category', p_expense.category,
    'created_at', p_expense.created_at,
    'updated_at', p_expense.updated_at,
    'raw_text', p_expense.raw_text,
    'merchant', p_expense.merchant,
    'breakdown', p_expense.breakdown,
    'receipt_image_url', p_expense.receipt_image_url,
    'split_group_id', p_expense.split_group_id,
    'bank_account_id', p_expense.bank_account_id,
    'account_id', p_expense.account_id,
    'type', p_expense.type,
    'analytics_class', p_expense.analytics_class,
    'analytics_is_final', p_expense.analytics_is_final,
    'analytics_spending_multiplier', p_expense.analytics_spending_multiplier,
    'analytics_counts_toward_income', p_expense.analytics_counts_toward_income,
    'is_recurring', p_expense.is_recurring,
    'sync_revision', p_expense.sync_revision,
    'provider_recurring', (
      p_expense.deleted_at is null
      and p_expense.provider = 'plaid'
      and p_expense.bank_account_id is not null
      and nullif(btrim(p_expense.provider_transaction_id), '') is not null
      and exists (
        select 1
        from public.expenses template
        where template.user_id = p_expense.user_id
          and template.household_id is not distinct from p_expense.household_id
          and template.deleted_at is null
          and coalesce(template.is_recurring, false)
          and template.provider_fields ->> 'source' = 'plaid_recurring_template'
          and template.provider_fields ->> 'bank_account_id' = p_expense.bank_account_id::text
          and jsonb_typeof(template.provider_fields -> 'transaction_ids') = 'array'
          and (template.provider_fields -> 'transaction_ids') ? p_expense.provider_transaction_id
      )
    ),
    'parent_recurring_id', p_expense.parent_recurring_id,
    'scheduled_occurrence_date', p_expense.scheduled_occurrence_date,
    'recurring_confirmed_at', p_expense.recurring_confirmed_at,
    'recurring_confirmation_source', p_expense.recurring_confirmation_source,
    'merchant_id', p_expense.merchant_id,
    'merchant_domain', merchant.domain,
    'merchant_structured_name', p_expense.merchant_structured_name,
    'merchant_logo_url', public.expense_merchant_logo_url(merchant.logo_identifier),
    'category_icon_key', p_expense.category_icon_key,
    'transfer_fee_transfer_id', p_expense.transfer_fee_transfer_id
  ) || case
    when p_expense.user_id = p_user_id and p_expense.idempotency_key is not null
      then jsonb_build_object('idempotency_key', p_expense.idempotency_key)
    else '{}'::jsonb
  end
  from (select 1) as one
  left join public.merchants merchant on merchant.id = p_expense.merchant_id;
$$;

notify pgrst, 'reload schema';

commit;
