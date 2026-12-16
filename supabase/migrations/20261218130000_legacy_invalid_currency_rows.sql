-- Legacy expense rows whose stored currency is not a valid code (3 known in
-- Production: owner-less, linked-contact expenses bound to a wallet; the
-- ownership normalisation of 20261212121000 failed on them with 23514).
--
-- ensure_expense_account_id (trigger expenses_account_id_defaults, BEFORE
-- INSERT OR UPDATE OF user_id, household_id, account_id, currency) normalised
-- the currency on every such update and raised 23514 'Invalid expense
-- currency'. So:
-- - delete_wallet_hard, which soft-deletes and unbinds the wallet's rows
--   (account_id = null), failed: delete-wallet answered 500 every time;
-- - the financial-data reset deleted only rows with user_id = actor, so a
--   legacy row still bound to the actor's personal wallet made the wallet
--   delete fail (expenses_account_id_fkey ON DELETE RESTRICT): the reset
--   returned success false, and account deletion (which resets first)
--   answered "Failed to delete account".
--
-- Changes (owner-approved, 2026-12-16):
-- 1. ensure_expense_account_id: on UPDATE, when the stored currency is left
--    unchanged and is not a valid code, the value is kept exactly as stored.
--    Unbinding (account_id null) succeeds; binding or keeping a wallet is
--    refused as a currency mismatch (23514). Inserts and any actual currency
--    change keep the strict validation.
-- 2. The reset (and so account deletion) also removes owner-less rows that
--    are unambiguously the actor's: user_id null, contact linked to the
--    actor, personal scope (no household), no split or settlement, and
--    either no wallet or one of the actor's own personal wallets. Rows of
--    other users, rows bound to another user's wallet and Shared Space rows
--    are never touched. They go through the same steps as the actor's own
--    rows (recurring occurrences, hard delete, notification events).
--
-- DDL only: no existing record is modified, normalised or deleted here.
-- Each function starts from its latest effective definition, with the hunks
-- above; CREATE OR REPLACE keeps owner, security, search_path and grants:
-- - ensure_expense_account_id and perform_user_financial_data_reset_for_actor:
--   the baseline (no later migration changes them, in any form);
-- - reset_user_financial_data_for_actor: the baseline plus the in-place
--   (prosrc) patch of 20261209135000_reset_category_learning.sql, which also
--   clears user_classification_preferences and user_category_choices.
-- Rollback: re-create ensure_expense_account_id and
-- perform_user_financial_data_reset_for_actor from
-- 20261205000000_production_schema_baseline.sql; re-create
-- reset_user_financial_data_for_actor from the baseline and re-apply the
-- 20261209135000 patch (or remove only the legacy-ID clause from this
-- definition); drop financial_reset_legacy_contact_expense_ids_v1.

begin;

create or replace function public.financial_reset_legacy_contact_expense_ids_v1(
  p_actor uuid
) returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(expense.id order by expense.id), '{}'::uuid[])
  from public.expenses expense
  join public.user_contacts contact on contact.id = expense.contact_id
  where p_actor is not null
    and expense.user_id is null
    and contact.user_id = p_actor
    and expense.household_id is null
    and expense.split_group_id is null
    and not exists (
      select 1 from public.expense_split_groups split_group
      where split_group.expense_id = expense.id
    )
    and not exists (
      select 1 from public.household_settlement_event_allocations_v2 allocation
      where allocation.expense_id = expense.id
    )
    and (
      expense.account_id is null
      or exists (
        select 1 from public.accounts account
        where account.id = expense.account_id
          and account.user_id = p_actor
          and account.household_id is null
      )
    );
$$;

revoke all on function public.financial_reset_legacy_contact_expense_ids_v1(uuid)
  from public, anon, authenticated;
grant execute on function public.financial_reset_legacy_contact_expense_ids_v1(uuid)
  to service_role;

CREATE OR REPLACE FUNCTION public.ensure_expense_account_id() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $_$
declare
  v_user_id uuid;
  v_currency text;
  v_account record;
begin
  v_user_id := new.user_id;
  if v_user_id is null and new.contact_id is not null then
    select uc.user_id into v_user_id
    from public.user_contacts uc
    where uc.id = new.contact_id
    limit 1;
  end if;

  if v_user_id is null and new.household_id is not null then
    select h.owner_id into v_user_id
    from public.households h
    where h.id = new.household_id
    limit 1;
  end if;

  v_currency := coalesce(
    upper(nullif(trim(new.currency), '')),
    public.resolve_account_currency(v_user_id, new.household_id),
    'USD'
  );

  if v_currency !~ '^[A-Z]{3}$' then
    -- A legacy row whose stored currency was never valid: an update that
    -- leaves that value as it is keeps it untouched (never normalised,
    -- replaced or guessed). Without a wallet there is nothing to compare it
    -- with, so unbinding succeeds; binding or keeping a wallet cannot match
    -- and is refused like any currency mismatch. Inserts and real currency
    -- changes are refused below, as before.
    if tg_op = 'UPDATE' and new.currency is not distinct from old.currency then
      if new.account_id is null then
        return new;
      end if;
      raise exception 'Expense currency % does not match wallet currency', new.currency
        using errcode = '23514';
    end if;
    raise exception 'Invalid expense currency: %', v_currency
      using errcode = '23514';
  end if;
  new.currency := v_currency;

  if new.account_id is null then
    return new;
  end if;

  select a.* into v_account
  from public.accounts a
  where a.id = new.account_id
  limit 1;

  if v_account.id is null or (v_account.is_archived and (
    tg_op <> 'UPDATE'
    or (new.account_id, new.user_id, new.household_id, new.currency)
      is distinct from (old.account_id, old.user_id, old.household_id, old.currency)
  )) then
    raise exception 'Expense account is not available'
      using errcode = '23503';
  end if;

  if v_account.currency <> v_currency then
    raise exception 'Expense currency % does not match wallet currency %', v_currency, v_account.currency
      using errcode = '23514';
  end if;

  if new.household_id is null then
    if v_account.household_id is not null or v_account.user_id <> v_user_id then
      raise exception 'Expense account is outside the personal scope'
        using errcode = '23503';
    end if;
  elsif v_account.household_id is distinct from new.household_id then
    raise exception 'Expense account is outside the household scope'
      using errcode = '23503';
  end if;

  return new;
end;
$_$;

CREATE OR REPLACE FUNCTION public.perform_user_financial_data_reset_for_actor(p_actor uuid) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  current_user_id uuid;
  removed_wallet_count integer := 0;
  deletable_account_ids uuid[] := '{}'::uuid[];
  v_deletable_expense_ids uuid[] := '{}'::uuid[];
  v_legacy_expense_ids uuid[] := '{}'::uuid[];
  v_existing_deleting_user_ids text;
  v_plaid_connection_payload jsonb := '[]'::jsonb;
  v_plaid_connection_ids uuid[] := '{}'::uuid[];
  v_plaid_bank_account_ids uuid[] := '{}'::uuid[];
  v_supabase_url text;
  v_internal_service_secret text;
  v_service_role_key text;
begin
  current_user_id := p_actor;

  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  v_existing_deleting_user_ids := current_setting(
    'moneko.deleting_user_ids',
    true
  );

  perform set_config(
    'moneko.deleting_user_ids',
    case
      when current_user_id::text = any(
        string_to_array(coalesce(v_existing_deleting_user_ids, ''), ',')
      ) then coalesce(v_existing_deleting_user_ids, current_user_id::text)
      when nullif(v_existing_deleting_user_ids, '') is null then current_user_id::text
      else v_existing_deleting_user_ids || ',' || current_user_id::text
    end,
    true
  );

  perform 1
  from public.bank_connections bc
  where bc.user_id = current_user_id
    and bc.provider = 'plaid'
    and bc.household_id is null
    and bc.removed_at is null
  for update;

  select
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'connectionId', bc.id,
          'accessTokenEncrypted', coalesce(
            bc.access_token_encrypted,
            bc.plaid_access_token_encrypted,
            bct.token_encrypted
          ),
          'plaidAccessTokenEncrypted', bc.plaid_access_token_encrypted
        )
      ),
      '[]'::jsonb
    ),
    coalesce(array_agg(bc.id), '{}'::uuid[])
  into v_plaid_connection_payload, v_plaid_connection_ids
  from public.bank_connections bc
  left join public.bank_connection_tokens bct
    on bct.bank_connection_id = bc.id
    and bct.token_type = 'access'
  where bc.user_id = current_user_id
    and bc.provider = 'plaid'
    and bc.household_id is null
    and bc.removed_at is null;

  select coalesce(array_agg(ba.id), '{}'::uuid[])
  into v_plaid_bank_account_ids
  from public.bank_accounts ba
  join public.bank_connections account_connection
    on account_connection.id = ba.bank_connection_id
  where account_connection.user_id = current_user_id
    and account_connection.provider = 'plaid'
    and account_connection.household_id is null;

  insert into public.plaid_offboarding_jobs as existing (
    user_id,
    connection_id,
    access_token_encrypted,
    plaid_access_token_encrypted,
    reason
  )
  select
    current_user_id,
    (item ->> 'connectionId')::uuid,
    nullif(item ->> 'accessTokenEncrypted', ''),
    nullif(item ->> 'plaidAccessTokenEncrypted', ''),
    'reset_financial_data'
  from jsonb_array_elements(v_plaid_connection_payload) as item
  where nullif(item ->> 'connectionId', '') is not null
  on conflict (connection_id, reason)
    where connection_id is not null
      and status in ('pending', 'processing')
  do update set
    access_token_encrypted = coalesce(
      existing.access_token_encrypted,
      excluded.access_token_encrypted
    ),
    plaid_access_token_encrypted = coalesce(
      existing.plaid_access_token_encrypted,
      excluded.plaid_access_token_encrypted
    ),
    updated_at = now();

  if jsonb_array_length(v_plaid_connection_payload) > 0 then
    select decrypted_secret into v_supabase_url
    from vault.decrypted_secrets
    where name = 'supabase_url'
    limit 1;

    select decrypted_secret into v_internal_service_secret
    from vault.decrypted_secrets
    where name = 'internal_service_secret'
    limit 1;

    select decrypted_secret into v_service_role_key
    from vault.decrypted_secrets
    where name = 'service_role_key'
    limit 1;

    if v_supabase_url is not null
      and v_internal_service_secret is not null
      and v_service_role_key is not null then
      perform net.http_post(
        url := v_supabase_url || '/functions/v1/plaid-user-offboarding-cleanup',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Moneko-Internal-Key', v_internal_service_secret,
          'X-Internal-Service-Secret', v_internal_service_secret,
          'Authorization', 'Bearer ' || v_service_role_key,
          'apikey', v_service_role_key
        ),
        body := jsonb_build_object('userId', current_user_id::text),
        timeout_milliseconds := 10000
      );
    end if;
  end if;

  if array_length(v_plaid_connection_ids, 1) is not null
    or array_length(v_plaid_bank_account_ids, 1) is not null then
    delete from public.bank_transaction_raw btr
    where btr.bank_connection_id = any(v_plaid_connection_ids)
      or btr.bank_account_id = any(v_plaid_bank_account_ids);
  end if;

  if array_length(v_plaid_connection_ids, 1) is not null then
    delete from public.bank_webhook_events bwe
    where bwe.bank_connection_id = any(v_plaid_connection_ids);
  end if;

  update public.bank_connections bc
  set
    status = 'disabled',
    item_status = 'removed',
    item_health_state = 'removed',
    relink_state = null,
    removed_at = now(),
    access_token_encrypted = null,
    plaid_access_token_encrypted = null,
    next_manual_refresh_eligible_at = null,
    error_code = null,
    error_message = null,
    updated_at = now()
  where bc.user_id = current_user_id
    and bc.provider = 'plaid'
    and bc.household_id is null
    and bc.removed_at is null;

  if array_length(v_plaid_connection_ids, 1) is not null then
    delete from public.bank_connection_tokens bct
    where bct.bank_connection_id = any(v_plaid_connection_ids);

    update public.bank_sync_jobs bsj
    set
      status = 'failed',
      processed_at = now(),
      processing_started_at = null,
      updated_at = now(),
      payload = jsonb_build_object(
        'removal_reason', 'reset_financial_data',
        'error', 'item_removed'
      )
    where bsj.bank_connection_id = any(v_plaid_connection_ids)
      and bsj.status in ('pending', 'processing');
  end if;

  perform 1
  from public.accounts account
  where account.user_id = current_user_id
    and account.household_id is null
  for update;

  select coalesce(array_agg(account.id), '{}'::uuid[])
  into deletable_account_ids
  from public.accounts account
  where account.user_id = current_user_id
    and account.household_id is null;

  v_legacy_expense_ids := public.financial_reset_legacy_contact_expense_ids_v1(
    current_user_id
  );

  perform 1
  from public.expenses expense
  where expense.user_id = current_user_id
     or expense.id = any(v_legacy_expense_ids)
  for update;

  -- The actor's own rows, plus legacy owner-less rows that are unambiguously
  -- theirs (financial_reset_legacy_contact_expense_ids_v1).
  select coalesce(array_agg(expense.id), '{}'::uuid[])
  into v_deletable_expense_ids
  from public.expenses expense
  where expense.user_id = current_user_id
     or expense.id = any(v_legacy_expense_ids);

  if array_length(v_deletable_expense_ids, 1) is not null then
    delete from public.recurring_occurrences occurrence
    where occurrence.recurring_id = any(v_deletable_expense_ids);

    update public.recurring_occurrences occurrence
    set
      status = case
        when occurrence.was_skipped_before_confirmation then 'skipped'
        else 'pending'
      end,
      confirmation_source = case
        when occurrence.was_skipped_before_confirmation then 'user'
        else null
      end,
      actual_transaction_id = null,
      split_group_id = null,
      paid_date = null,
      amount_cents = null,
      currency = null,
      confirmed_at = null,
      confirmed_by_user_id = null,
      idempotency_key = null,
      request_fingerprint = null,
      updated_at = clock_timestamp()
    where occurrence.actual_transaction_id = any(v_deletable_expense_ids);

    update public.expenses preserved_actual
    set
      parent_recurring_id = null,
      scheduled_occurrence_date = null,
      recurring_confirmed_at = null,
      recurring_confirmation_source = null,
      updated_at = clock_timestamp()
    where preserved_actual.parent_recurring_id = any(v_deletable_expense_ids)
      and preserved_actual.id <> all(v_deletable_expense_ids);

    delete from public.expenses expense
    where expense.id = any(v_deletable_expense_ids)
      and expense.parent_recurring_id is not null;

    delete from public.expenses expense
    where expense.id = any(v_deletable_expense_ids)
      and expense.parent_recurring_id is null;
  end if;

  delete from public.ai_scenario_history scenario
  where scenario.user_id = current_user_id;

  delete from public.financial_health_profiles profile
  where profile.user_id = current_user_id;

  delete from public.daily_budgets daily_budget
  where daily_budget.contact_id in (
    select contact.id
    from public.user_contacts contact
    where contact.user_id = current_user_id
  );

  delete from public.budgets budget
  where budget.user_id = current_user_id;

  if array_length(deletable_account_ids, 1) is not null then
    delete from public.account_transfers transfer
    where transfer.created_by_user_id = current_user_id
       or transfer.from_account_id = any(deletable_account_ids)
       or transfer.to_account_id = any(deletable_account_ids);

    with removed_wallets as (
      delete from public.accounts account
      where account.id = any(deletable_account_ids)
      returning account.id
    )
    select count(*) into removed_wallet_count from removed_wallets;
  end if;

  -- financial_reset_bank_accounts_after_wallets
  if array_length(v_plaid_bank_account_ids, 1) is not null then
    delete from public.bank_accounts ba
    where ba.id = any(v_plaid_bank_account_ids);
  end if;

  return jsonb_build_object(
    'success', true,
    'message', 'Financial data reset successfully',
    'primary_wallet_id', null,
    'removed_wallets', removed_wallet_count
  );
exception
  when others then
    return jsonb_build_object('success', false, 'message', SQLERRM);
end;
$$;

CREATE OR REPLACE FUNCTION public.reset_user_financial_data_for_actor(p_actor uuid) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $_$
declare
  current_user_id uuid;
  v_result jsonb;
  v_phase text := 'authenticate';
  v_existing_deleting_user_ids text;
  v_deletable_expense_id_texts text[] := '{}'::text[];
  v_plaid_connection_ids uuid[] := '{}'::uuid[];
  v_plaid_provider_item_ids text[] := '{}'::text[];
begin
  current_user_id := p_actor;
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  v_existing_deleting_user_ids := current_setting(
    'moneko.deleting_user_ids',
    true
  );

  v_phase := 'capture_expense_ids';
  select coalesce(array_agg(expense.id::text), '{}'::text[])
  into v_deletable_expense_id_texts
  from public.expenses expense
  where expense.user_id = current_user_id
     or expense.id = any(
       public.financial_reset_legacy_contact_expense_ids_v1(current_user_id)
     );

  v_phase := 'capture_plaid_ids';
  select
    coalesce(array_agg(bc.id), '{}'::uuid[]),
    coalesce(
      array_agg(bc.provider_item_id) filter (
        where nullif(trim(bc.provider_item_id), '') is not null
      ),
      '{}'::text[]
    )
  into v_plaid_connection_ids, v_plaid_provider_item_ids
  from public.bank_connections bc
  where bc.user_id = current_user_id
    and bc.provider = 'plaid'
    and bc.household_id is null;

  v_phase := 'core_reset_v3';
  v_result := public.perform_user_financial_data_reset_for_actor(p_actor);
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    perform set_config(
      'moneko.deleting_user_ids',
      coalesce(v_existing_deleting_user_ids, ''),
      true
    );
    return jsonb_build_object(
      'success', false,
      'phase', v_phase,
      'sqlstate', null,
      'message', format(
        '[phase=%s] %s',
        v_phase,
        coalesce(v_result ->> 'message', 'Core reset failed')
      )
    );
  end if;

  v_phase := 'notification_events';
  if array_length(v_deletable_expense_id_texts, 1) is not null then
    delete from public.notification_events event
    where event.payload ->> 'expense_id' = any(v_deletable_expense_id_texts);
  end if;

  v_phase := 'category_preferences';
  delete from public.user_category_preferences preference
  where preference.user_id = current_user_id;
  delete from public.user_classification_preferences learned
  where learned.user_id = current_user_id;
  delete from public.user_category_choices choice
  where choice.user_id = current_user_id;

  if to_regclass('public.notification_capture_ai_attempts') is not null then
    v_phase := 'notification_capture_attempts';
    execute 'delete from public.notification_capture_ai_attempts where user_id = $1'
      using current_user_id;
  end if;

  if to_regclass('public.notification_capture_classifications') is not null then
    v_phase := 'notification_capture_classifications';
    execute 'delete from public.notification_capture_classifications where user_id = $1'
      using current_user_id;
  end if;

  if to_regclass('public.wallet_capture_events') is not null then
    v_phase := 'wallet_capture_events';
    execute 'delete from public.wallet_capture_events where user_id = $1'
      using current_user_id;
  end if;

  v_phase := 'account_transfers';
  delete from public.account_transfers transfer
  where transfer.created_by_user_id = current_user_id;

  v_phase := 'idempotency_keys';
  delete from public.idempotency_keys idempotency
  where idempotency.user_id = current_user_id;

  v_phase := 'plaid_link_update_sessions';
  delete from public.plaid_link_update_sessions session
  where session.user_id = current_user_id;

  if array_length(v_plaid_connection_ids, 1) is not null then
    v_phase := 'plaid_sync_events';
    delete from public.plaid_sync_events event
    where event.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'bank_sync_audit';
    delete from public.bank_sync_audit audit
    where audit.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'bank_sync_locks';
    delete from public.bank_sync_locks lock
    where lock.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'bank_sync_jobs';
    delete from public.bank_sync_jobs job
    where job.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'bank_connection_tokens';
    delete from public.bank_connection_tokens token
    where token.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'bank_transaction_raw';
    delete from public.bank_transaction_raw transaction_raw
    where transaction_raw.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'bank_webhook_events';
    delete from public.bank_webhook_events webhook
    where webhook.bank_connection_id = any(v_plaid_connection_ids)
       or (
         array_length(v_plaid_provider_item_ids, 1) is not null
         and webhook.provider = 'plaid'
         and webhook.provider_item_id = any(v_plaid_provider_item_ids)
       );

    v_phase := 'bank_accounts';
    delete from public.bank_accounts account
    where account.bank_connection_id = any(v_plaid_connection_ids);

    v_phase := 'sanitize_bank_connections';
    update public.bank_connections bc
    set
      status = 'disabled',
      item_status = 'removed',
      item_health_state = 'removed',
      relink_state = null,
      removed_at = coalesce(bc.removed_at, now()),
      access_token_encrypted = null,
      plaid_access_token_encrypted = null,
      next_manual_refresh_eligible_at = null,
      plaid_cursor = null,
      last_synced_at = null,
      error_code = null,
      error_message = null,
      metadata = '{}'::jsonb,
      updated_at = now()
    where bc.id = any(v_plaid_connection_ids);
  end if;

  v_phase := 'storage_cleanup_job';
  insert into public.financial_storage_cleanup_jobs as existing (
    user_id,
    status,
    attempt_count,
    removed_object_count,
    last_error,
    updated_at,
    completed_at
  ) values (
    current_user_id,
    'pending',
    0,
    0,
    null,
    now(),
    null
  )
  on conflict (user_id) do update set
    status = 'pending',
    removed_object_count = 0,
    last_error = null,
    updated_at = now(),
    completed_at = null;

  v_phase := 'storage_cleanup_dispatch';
  if exists (
    select 1 from vault.decrypted_secrets where name = 'supabase_url'
  ) and exists (
    select 1 from vault.decrypted_secrets where name = 'internal_service_secret'
  ) and exists (
    select 1 from vault.decrypted_secrets where name = 'service_role_key'
  ) then
    perform net.http_post(
      url := (
        select decrypted_secret || '/functions/v1/reset-financial-storage-cleanup'
        from vault.decrypted_secrets
        where name = 'supabase_url'
        limit 1
      ),
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Moneko-Internal-Key', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'internal_service_secret'
          limit 1
        ),
        'X-Internal-Service-Secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'internal_service_secret'
          limit 1
        ),
        'Authorization', 'Bearer ' || (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'service_role_key'
          limit 1
        ),
        'apikey', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'service_role_key'
          limit 1
        )
      ),
      body := jsonb_build_object('userId', current_user_id::text),
      timeout_milliseconds := 10000
    );
  end if;

  v_phase := 'reset_marker';
  update public.users app_user
  set financial_data_reset_at = clock_timestamp()
  where app_user.id = current_user_id;

  perform set_config(
    'moneko.deleting_user_ids',
    coalesce(v_existing_deleting_user_ids, ''),
    true
  );

  return v_result || jsonb_build_object(
    'storage_cleanup_queued', true,
    'main_page_artifacts_cleared', true,
    'financial_data_reset_at', (
      select app_user.financial_data_reset_at
      from public.users app_user
      where app_user.id = current_user_id
    )
  );
exception
  when others then
    perform set_config(
      'moneko.deleting_user_ids',
      coalesce(v_existing_deleting_user_ids, ''),
      true
    );
    return jsonb_build_object(
      'success', false,
      'phase', v_phase,
      'sqlstate', SQLSTATE,
      'message', format(
        '[phase=%s sqlstate=%s] %s',
        v_phase,
        SQLSTATE,
        SQLERRM
      )
    );
end;
$_$;

commit;
