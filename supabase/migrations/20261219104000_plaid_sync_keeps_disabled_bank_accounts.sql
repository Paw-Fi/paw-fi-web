-- A Plaid sync prepares its bank-account payload before it pages Plaid. If the
-- user deletes the wallet linked to one of those accounts meanwhile, delete-wallet
-- disables the account, and the batch then wrote the stale status back:
-- the account was active again and its later transactions reappeared (seen in
-- tests/local/bank-sync-journeys.local.mjs). The batch now keeps a disabled
-- account disabled and hides the rows it inserted for it. Only the account
-- upsert and that hide step change; the rest of the function is unchanged
-- (20261205000000_production_schema_baseline.sql). No existing rows change.
--
-- Rollback: re-create the function from the baseline definition.

create or replace function public.apply_plaid_sync_batch_v2_legacy(p_user_id uuid, p_bank_connection_id uuid, p_expected_cursor_generation integer, p_next_cursor text, p_expense_inserts jsonb, p_expense_updates jsonb, p_removed_provider_transaction_ids text[], p_removed_bank_account_ids uuid[], p_processed_bank_account_ids uuid[], p_account_upserts jsonb, p_inactive_bank_account_ids uuid[], p_raw_transactions jsonb, p_sync_status jsonb, p_is_ready boolean, p_recurring_refresh_required boolean, p_lock_token uuid, p_audit_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_connection public.bank_connections%rowtype;
  v_result jsonb;
  v_now timestamptz := now();
  v_initial_complete boolean;
  v_historical_complete boolean;
begin
  if jsonb_typeof(coalesce(p_account_upserts, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_raw_transactions, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_sync_status, '{}'::jsonb)) <> 'object' then
    raise exception 'Plaid account, raw transaction, and status payloads are invalid'
      using errcode = '22023';
  end if;

  select * into v_connection
  from public.bank_connections
  where id = p_bank_connection_id
    and user_id = p_user_id
    and provider = 'plaid'
    and removed_at is null
    and status <> 'disabled'
    and coalesce(item_status, '') not in ('removed', 'pending_removal')
  for update;

  if v_connection.id is null then
    raise exception 'Plaid connection not found' using errcode = 'P0002';
  end if;
  if coalesce(v_connection.cursor_generation, 0) <>
      coalesce(p_expected_cursor_generation, 0) then
    raise exception 'Plaid cursor generation changed during sync'
      using errcode = '40001';
  end if;

  perform 1
  from public.bank_sync_locks
  where bank_connection_id = p_bank_connection_id
    and lock_token = p_lock_token
    and locked_until > v_now
  for update;
  if not found then
    raise exception 'Plaid sync lock lease was lost' using errcode = '40001';
  end if;

  if exists (
    select 1
    from jsonb_populate_recordset(
      null::public.bank_accounts,
      coalesce(p_account_upserts, '[]'::jsonb)
    ) incoming
    where incoming.user_id is distinct from p_user_id
      or incoming.bank_connection_id is distinct from p_bank_connection_id
      or incoming.provider is distinct from 'plaid'
      or incoming.provider_account_id is null
      or exists (
        select 1
        from public.bank_accounts existing
        where existing.id = incoming.id
          and (
            existing.user_id is distinct from p_user_id
            or existing.bank_connection_id is distinct from p_bank_connection_id
            or existing.provider is distinct from 'plaid'
          )
      )
  ) then
    raise exception 'Plaid account payload is outside the connection scope'
      using errcode = '42501';
  end if;

  insert into public.bank_accounts (
    id, user_id, bank_connection_id, provider, plaid_account_id,
    provider_account_id, provider_persistent_account_id, name, official_name,
    mask, currency, type, subtype, status, provider_balance_current_cents,
    provider_balance_available_cents, provider_balance_limit_cents,
    provider_balance_updated_at, raw_provider_payload
  )
  select
    incoming.id, incoming.user_id, incoming.bank_connection_id,
    incoming.provider, incoming.plaid_account_id,
    incoming.provider_account_id, incoming.provider_persistent_account_id,
    incoming.name, incoming.official_name, incoming.mask, incoming.currency,
    incoming.type, incoming.subtype, incoming.status,
    incoming.provider_balance_current_cents,
    incoming.provider_balance_available_cents,
    incoming.provider_balance_limit_cents,
    incoming.provider_balance_updated_at, incoming.raw_provider_payload
  from jsonb_populate_recordset(
    null::public.bank_accounts,
    coalesce(p_account_upserts, '[]'::jsonb)
  ) incoming
  on conflict (id) do update set
    plaid_account_id = excluded.plaid_account_id,
    provider_account_id = excluded.provider_account_id,
    provider_persistent_account_id = excluded.provider_persistent_account_id,
    name = excluded.name,
    official_name = excluded.official_name,
    mask = excluded.mask,
    currency = excluded.currency,
    type = excluded.type,
    subtype = excluded.subtype,
    -- A bank account the user disabled (its wallet was deleted) stays
    -- disabled even when this batch was prepared before that happened.
    status = case
      when bank_accounts.status = 'disabled' then bank_accounts.status
      else excluded.status
    end,
    provider_balance_current_cents = excluded.provider_balance_current_cents,
    provider_balance_available_cents = excluded.provider_balance_available_cents,
    provider_balance_limit_cents = excluded.provider_balance_limit_cents,
    provider_balance_updated_at = excluded.provider_balance_updated_at,
    raw_provider_payload = excluded.raw_provider_payload,
    updated_at = v_now
  where row(
    bank_accounts.plaid_account_id,
    bank_accounts.provider_account_id,
    bank_accounts.provider_persistent_account_id,
    bank_accounts.name,
    bank_accounts.official_name,
    bank_accounts.mask,
    bank_accounts.currency,
    bank_accounts.type,
    bank_accounts.subtype,
    bank_accounts.status,
    bank_accounts.provider_balance_current_cents,
    bank_accounts.provider_balance_available_cents,
    bank_accounts.provider_balance_limit_cents,
    bank_accounts.provider_balance_updated_at,
    bank_accounts.raw_provider_payload
  ) is distinct from row(
    excluded.plaid_account_id,
    excluded.provider_account_id,
    excluded.provider_persistent_account_id,
    excluded.name,
    excluded.official_name,
    excluded.mask,
    excluded.currency,
    excluded.type,
    excluded.subtype,
    excluded.status,
    excluded.provider_balance_current_cents,
    excluded.provider_balance_available_cents,
    excluded.provider_balance_limit_cents,
    excluded.provider_balance_updated_at,
    excluded.raw_provider_payload
  );

  if exists (
    select 1
    from unnest(coalesce(p_inactive_bank_account_ids, '{}'::uuid[])) account_id
    where not exists (
      select 1
      from public.bank_accounts account
      where account.id = account_id
        and account.user_id = p_user_id
        and account.bank_connection_id = p_bank_connection_id
        and account.provider = 'plaid'
    )
  ) then
    raise exception 'Plaid inactive account payload is outside the connection scope'
      using errcode = '42501';
  end if;

  update public.bank_accounts
  set status = 'inactive', updated_at = v_now
  where id = any(coalesce(p_inactive_bank_account_ids, '{}'::uuid[]))
    and user_id = p_user_id
    and bank_connection_id = p_bank_connection_id
    and provider = 'plaid'
    and status is distinct from 'disabled'
    and status is distinct from 'inactive';

  update public.expenses expense
  set deleted_at = null,
      deleted_reason = null,
      updated_at = v_now
  where expense.user_id = p_user_id
    and expense.provider = 'plaid'
    and expense.deleted_reason = 'bank_account_inactive'
    and expense.bank_account_id in (
      select account.id
      from public.bank_accounts account
      where account.id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
        and account.status = 'active'
        and account.bank_connection_id = p_bank_connection_id
    );

  if exists (
    select 1
    from jsonb_populate_recordset(
      null::public.bank_transaction_raw,
      coalesce(p_raw_transactions, '[]'::jsonb)
    ) raw
    where raw.bank_connection_id is distinct from p_bank_connection_id
      or raw.provider is distinct from 'plaid'
      or raw.bank_account_id is null
      or raw.provider_transaction_id is null
      or raw.bank_account_id <> all(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
      or not exists (
        select 1
        from public.bank_accounts account
        where account.id = raw.bank_account_id
          and account.user_id = p_user_id
          and account.bank_connection_id = p_bank_connection_id
          and account.provider = 'plaid'
      )
  ) then
    raise exception 'Plaid raw transaction payload is outside the connection scope'
      using errcode = '42501';
  end if;

  v_initial_complete :=
    coalesce((v_connection.metadata -> 'plaid_sync_status' ->>
      'initial_update_complete')::boolean, false)
    or coalesce((p_sync_status ->> 'initial_update_complete')::boolean, false);
  v_historical_complete :=
    coalesce((v_connection.metadata -> 'plaid_sync_status' ->>
      'historical_update_complete')::boolean, false)
    or coalesce((p_sync_status ->> 'historical_update_complete')::boolean, false);

  if not coalesce(p_is_ready, false) then
    if jsonb_array_length(coalesce(p_expense_inserts, '[]'::jsonb)) > 0
      or jsonb_array_length(coalesce(p_expense_updates, '[]'::jsonb)) > 0
      or jsonb_array_length(coalesce(p_raw_transactions, '[]'::jsonb)) > 0
      or cardinality(coalesce(
        p_removed_provider_transaction_ids,
        '{}'::text[]
      )) > 0 then
      raise exception 'Plaid returned mutations while transactions were not ready'
        using errcode = '40001';
    end if;

    update public.bank_connections
    set metadata = coalesce(metadata, '{}'::jsonb)
          || jsonb_build_object(
            'initial_update_complete', v_initial_complete,
            'historical_update_complete', v_historical_complete,
            'sync_status_updated_at', v_now
          )
          || jsonb_build_object(
            'plaid_sync_status',
            coalesce(metadata -> 'plaid_sync_status', '{}'::jsonb)
              || jsonb_build_object(
                'initial_update_complete', v_initial_complete,
                'historical_update_complete', v_historical_complete,
                'transactions_update_status',
                  p_sync_status ->> 'transactions_update_status',
                'updated_at', v_now
              )
          ),
        last_sync_attempt_at = v_now,
        status = 'pending',
        item_status = 'initial_sync_in_progress',
        updated_at = v_now
    where id = p_bank_connection_id
      and user_id = p_user_id;

    if p_audit_id is not null then
      update public.bank_sync_audit
      set status = 'deferred',
          synced_accounts = 0,
          inserted_transactions = 0,
          updated_transactions = 0,
          finished_at = v_now,
          error_message = null
      where id = p_audit_id
        and bank_connection_id = p_bank_connection_id;
    end if;

    insert into public.plaid_sync_events (
      bank_connection_id, bank_sync_audit_id, event_type, payload
    ) values (
      p_bank_connection_id,
      p_audit_id,
      'batch_not_ready',
      jsonb_build_object(
        'cursor_generation', coalesce(p_expected_cursor_generation, 0),
        'transactions_update_status',
          p_sync_status ->> 'transactions_update_status'
      )
    );

    return jsonb_build_object(
      'inserted', 0,
      'updated', 0,
      'removed', 0,
      'accounts_processed', 0,
      'inserted_records', '[]'::jsonb,
      'cursor_generation', coalesce(p_expected_cursor_generation, 0),
      'is_ready', false,
      'recurring_refresh_required', false
    );
  end if;

  insert into public.bank_transaction_raw (
    bank_connection_id, bank_account_id, provider,
    provider_transaction_id, payload
  )
  select
    raw.bank_connection_id, raw.bank_account_id, raw.provider,
    raw.provider_transaction_id, raw.payload
  from jsonb_populate_recordset(
    null::public.bank_transaction_raw,
    coalesce(p_raw_transactions, '[]'::jsonb)
  ) raw
  on conflict (bank_account_id, provider, provider_transaction_id)
  do update set payload = excluded.payload
  where bank_transaction_raw.payload is distinct from excluded.payload;

  delete from public.bank_transaction_raw raw
  where raw.bank_connection_id = p_bank_connection_id
    and raw.provider = 'plaid'
    and raw.bank_account_id = any(coalesce(p_removed_bank_account_ids, '{}'::uuid[]))
    and raw.provider_transaction_id = any(
      coalesce(p_removed_provider_transaction_ids, '{}'::text[])
    );

  v_result := public.apply_plaid_sync_batch_v1(
    p_user_id,
    p_bank_connection_id,
    p_expected_cursor_generation,
    p_next_cursor,
    p_expense_inserts,
    p_expense_updates,
    p_removed_provider_transaction_ids,
    p_removed_bank_account_ids,
    p_processed_bank_account_ids,
    p_lock_token,
    p_audit_id
  );

  -- Rows this batch inserted for an account that is disabled now are hidden,
  -- as a sync prepared after the account was disabled would have done.
  update public.expenses expense
  set deleted_at = v_now,
      deleted_reason = 'bank_account_inactive',
      updated_at = v_now
  where expense.id in (
      select (inserted.value ->> 'id')::uuid
      from jsonb_array_elements(coalesce(v_result -> 'inserted_records', '[]'::jsonb)) inserted
    )
    and expense.deleted_at is null
    and expense.bank_account_id in (
      select account.id
      from public.bank_accounts account
      where account.id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
        and account.bank_connection_id = p_bank_connection_id
        and account.status = 'disabled'
    );

  update public.bank_connections
  set metadata = case
        when coalesce(p_sync_status, '{}'::jsonb) = '{}'::jsonb then metadata
        else coalesce(metadata, '{}'::jsonb)
          || jsonb_build_object(
            'initial_update_complete', v_initial_complete,
            'historical_update_complete', v_historical_complete,
            'sync_status_updated_at', v_now
          )
          || jsonb_build_object(
            'plaid_sync_status',
            coalesce(metadata -> 'plaid_sync_status', '{}'::jsonb)
              || jsonb_build_object(
                'initial_update_complete', v_initial_complete,
                'historical_update_complete', v_historical_complete,
                'transactions_update_status',
                  p_sync_status ->> 'transactions_update_status',
                'updated_at', v_now
              )
          )
      end,
      last_sync_attempt_at = v_now,
      plaid_recurring_refresh_pending =
        plaid_recurring_refresh_pending
          or coalesce(p_recurring_refresh_required, false),
      updated_at = v_now
  where id = p_bank_connection_id
    and user_id = p_user_id;

  return v_result || jsonb_build_object(
    'is_ready', p_is_ready,
    'recurring_refresh_required', p_recurring_refresh_required
  );
end;
$$;
