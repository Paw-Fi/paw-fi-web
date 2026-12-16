-- A transfer create replayed after the transfer was deleted created it again.
--
-- create-wallet-transfer is idempotent by the caller's clientRecordId while
-- the transfer exists. A transfer is deleted outright (its removal note in
-- account_transfer_sync_tombstones is all that remains), so a create whose
-- reply was lost and that is sent again after the transfer was deleted (on
-- another device, or with one of its wallets) found no transfer under its key
-- and moved the money, and the fee, a second time.
--
-- The removal note now keeps the deleted transfer's clientRecordId, and a
-- create with a key whose transfer was deleted is refused (TRANSFER_DELETED,
-- 410 in the Edge Function; final for Mobile and Desktop, which drop the
-- queued create). A different key is a different transfer, as before.
--
-- Changes: one nullable column and a partial index on the notes; the note
-- trigger function (20261212130000) records the key on a deletion only (a
-- transfer that moves scope still exists); mutate_wallet_transfer_v2 is its
-- 20261219101000 definition plus the one check above. Notes written before
-- this migration have no key, so transfers deleted earlier keep the old
-- behaviour. No data changes.
-- Rollback: re-run the functions from 20261212130000 and 20261219101000, then
-- drop the index and the column.
begin;

alter table public.account_transfer_sync_tombstones
  add column if not exists client_record_id text;

create index if not exists account_transfer_sync_tombstones_client_record_idx
  on public.account_transfer_sync_tombstones (created_by_user_id, client_record_id)
  where client_record_id is not null;

create or replace function public.record_account_transfer_sync_delete()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_owner uuid := old.created_by_user_id;
  v_household uuid := old.household_id;
begin
  if v_owner is not null
    and not exists (select 1 from auth.users where id = v_owner) then
    v_owner := null;
  end if;
  if v_household is not null
    and not exists (select 1 from public.households where id = v_household) then
    v_household := null;
  end if;
  -- A Personal transfer of a deleted account has nobody left to tell.
  if v_household is null and v_owner is null then
    return old;
  end if;
  insert into public.account_transfer_sync_tombstones
    (id, created_by_user_id, household_id, client_record_id)
  values (old.id, v_owner, v_household,
    case when tg_op = 'DELETE' then old.client_record_id end);
  return old;
end;
$$;

revoke all on function public.record_account_transfer_sync_delete()
  from public, anon, authenticated;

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
  v_lock_from_id uuid;
  v_lock_to_id uuid;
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
    -- One lock order everywhere a transfer, its fee or a wallet is written:
    -- wallets (in id order), then the fee expense, then the transfer. An older
    -- app's fee edit or deletion (fee row, then its transfer, by trigger) and
    -- a wallet deletion (wallet, then its transfers, whose trigger then locks
    -- the fee) are consistent with it, so overlapping requests queue instead
    -- of deadlocking. An edit or deletion shares the wallets the transfer is
    -- on now and, for an edit, the ones it moves to: a wallet deletion then
    -- waits for the edit and sees the transfer where the edit left it.
    select t.from_account_id, t.to_account_id, t.fee_expense_id
    into v_lock_from_id, v_lock_to_id, v_fee_id
    from public.account_transfers t where t.id = v_id;
    perform 1 from public.accounts
    where id in (
      v_lock_from_id, v_lock_to_id,
      case when p_operation = 'update' then (p_payload ->> 'fromAccountId')::uuid end,
      case when p_operation = 'update' then (p_payload ->> 'toAccountId')::uuid end)
    order by id for share;
    if v_fee_id is not null then
      perform 1 from public.expenses where id = v_fee_id and transfer_fee_transfer_id = v_id for update;
    end if;
    select * into v_existing from public.account_transfers where id = v_id for update;
    -- Moved by another request between the unlocked read and the lock: take
    -- what it now touches (a rare, one-time exception to the order).
    if v_existing.id is not null
      and (v_existing.from_account_id is distinct from v_lock_from_id
        or v_existing.to_account_id is distinct from v_lock_to_id) then
      perform 1 from public.accounts
      where id in (v_existing.from_account_id, v_existing.to_account_id)
      order by id for share;
    end if;
    if v_existing.id is not null and v_existing.fee_expense_id is not null
      and v_existing.fee_expense_id is distinct from v_fee_id then
      perform 1 from public.expenses
      where id = v_existing.fee_expense_id and transfer_fee_transfer_id = v_id for update;
    end if;
    if v_existing.id is null then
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
      -- The transfer this key created has been deleted since (on another
      -- device, or with its wallet): a create replayed after a lost reply
      -- must not bring it back.
      if exists (
        select 1 from public.account_transfer_sync_tombstones tombstone
        where tombstone.created_by_user_id = p_actor_user_id
          and tombstone.client_record_id = v_client
      ) then
        raise exception 'TRANSFER_DELETED' using errcode = 'P0002';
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

revoke all on function public.mutate_wallet_transfer_v2(uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.mutate_wallet_transfer_v2(uuid, text, jsonb)
  to service_role;

commit;
