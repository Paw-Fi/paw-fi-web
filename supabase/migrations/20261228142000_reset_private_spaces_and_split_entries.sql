-- "Reset my data": three corrections. It clears Personal and the Spaces nobody
-- else is in (20261226030000).
--
-- 1. A Private Space loses its wallets and bank connections too (owner
--    decision 16 of 2026-12-24). The wallet kept its opening balance without a
--    single entry, and the bank went on importing. In a cleared Private Space
--    (households.is_portfolio) both now go as they do in Personal: the bank is
--    ended at Plaid, its stored transactions, tokens and jobs are removed,
--    then the wallets. A wallet stays while something in it stays: an entry of
--    a debt or a settlement with somebody who left, their entry, or their
--    transfer.
--    As before: a Space that others may join keeps its wallets and banks, also
--    while nobody else is in it; a Private Space somebody else is in (old
--    data) is not cleared at all; an account deletion ends every bank here and
--    leaves the wallets of a Space to delete_user_account().
-- 2. A Personal entry stays when a debt is calculated from it (F-14). Some old
--    entries are Personal but have their split in a Space, and count in what
--    its members owe each other; others were settled there and lost the split.
--    A reset deleted them, which changed a shared Space and removed settled
--    entries. The rule is the one for the cleared Spaces: somebody owes a
--    part, or a settlement is recorded. The Personal wallets go all the same,
--    so such an entry stays without one.
--
-- 3. The helper that finds the entries that stay looks up the settlements once.
--    It did so again for every entry, which for the people with the most split
--    entries would have taken many minutes, longer than a reset may run.
--
-- The three functions are the ones of 20261226030000, word for word, with
-- these changes only. 20261228221000 repeats the two long ones without the old
-- Vault key and has to be written again after this file (it is generated from
-- the functions as they stand).
-- No stored row is changed by this migration.
-- Rollback: run the three definitions of 20261226030000 again.

begin;
set local lock_timeout = '5s';

-- The user's entries in Personal and in the cleared Spaces that a debt is
-- calculated from: somebody owes the payer a part of it, or a settlement is
-- recorded for it, in whichever Space. Everyone in the Space has a line in
-- every split, so a part of 0.00 is no debt; nor is the split of a series,
-- which is a plan, or a part of an income.
create or replace function public.financial_reset_kept_expense_ids_v1(p_actor uuid, p_space_ids uuid[])
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  with own as (
    select expense.id, expense.deleted_at is null and expense.type <> 'income' and exists (
      select 1
      from public.expense_split_groups split_group
      join public.expense_split_lines split_line on split_line.split_group_id = split_group.id
      where split_group.expense_id = expense.id
        and split_group.is_recurring_template is false
        and split_line.user_id <> split_group.payer_user_id
        and coalesce(split_line.amount_cents, 1) > 0
    ) as is_owed
    from public.expenses expense
    where expense.user_id = p_actor
      and (expense.household_id is null
        or expense.household_id = any(p_space_ids))
  )
  select coalesce(array_agg(own.id), '{}'::uuid[])
  from own
  where own.is_owed
    -- As a subquery it is worked out once, not again for every entry.
    or own.id in (select unnest(public.expenses_with_settlement_activity_v1(array(
      -- Only these can have any.
      select other.id
      from own other
      where not other.is_owed and (
        exists (select 1 from public.expense_split_groups split_group where split_group.expense_id = other.id)
        or other.id in (
          select allocation.expense_id from public.household_settlement_event_allocations_v2 allocation
          where allocation.expense_id is not null
          union
          select baseline.expense_id from public.household_settlement_cycle_baseline_lines baseline
          where baseline.expense_id is not null
          union
          select cutover.expense_id from public.household_settlement_legacy_cutover_lines_v3 cutover
          where cutover.expense_id is not null
        )
      )
    ))));
$$;
revoke all on function public.financial_reset_kept_expense_ids_v1(uuid, uuid[])
  from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.perform_user_financial_data_reset_for_actor(p_actor uuid, p_space_ids uuid[]) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  current_user_id uuid;
  removed_wallet_count integer := 0;
  deletable_account_ids uuid[] := '{}'::uuid[];
  v_deletable_expense_ids uuid[] := '{}'::uuid[];
  v_kept_expense_ids uuid[] := '{}'::uuid[];
  v_legacy_expense_ids uuid[] := '{}'::uuid[];
  v_private_space_ids uuid[] := '{}'::uuid[];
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

  -- The cleared Spaces whose wallets and banks go as well.
  v_private_space_ids := array(
    select household.id
    from public.households household
    where household.id = any(p_space_ids) and household.is_portfolio
  );

  perform 1
  from public.bank_connections bc
  where bc.user_id = current_user_id
    and bc.provider = 'plaid'
    and (bc.household_id is null or p_space_ids is null
      or bc.household_id = any(v_private_space_ids))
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
    and (bc.household_id is null or p_space_ids is null
      or bc.household_id = any(v_private_space_ids))
    and bc.removed_at is null;

  select coalesce(array_agg(ba.id), '{}'::uuid[])
  into v_plaid_bank_account_ids
  from public.bank_accounts ba
  join public.bank_connections account_connection
    on account_connection.id = ba.bank_connection_id
  where account_connection.user_id = current_user_id
    and account_connection.provider = 'plaid'
    and (account_connection.household_id is null or p_space_ids is null
      or account_connection.household_id = any(v_private_space_ids));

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
    and (bc.household_id is null or p_space_ids is null
      or bc.household_id = any(v_private_space_ids))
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
    and (account.household_id is null
      or account.household_id = any(v_private_space_ids))
  for update;

  select coalesce(array_agg(account.id), '{}'::uuid[])
  into deletable_account_ids
  from public.accounts account
  where account.user_id = current_user_id
    and (account.household_id is null
      or account.household_id = any(v_private_space_ids));

  v_legacy_expense_ids := public.financial_reset_legacy_contact_expense_ids_v1(
    current_user_id
  );

  perform 1
  from public.expenses expense
  where (expense.user_id = current_user_id
      and (expense.household_id is null or p_space_ids is null
        or expense.household_id = any(p_space_ids)))
     or expense.id = any(v_legacy_expense_ids)
  for update;

  if p_space_ids is not null then
    v_kept_expense_ids := public.financial_reset_kept_expense_ids_v1(current_user_id, p_space_ids);
  end if;

  -- The actor's own rows, plus legacy owner-less rows that are unambiguously
  -- theirs (financial_reset_legacy_contact_expense_ids_v1).
  select coalesce(array_agg(expense.id), '{}'::uuid[])
  into v_deletable_expense_ids
  from public.expenses expense
  where (expense.user_id = current_user_id
      and (expense.household_id is null or p_space_ids is null
        or expense.household_id = any(p_space_ids))
      and expense.id <> all(v_kept_expense_ids))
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

  -- A transfer that is deleted takes its fee with it: a kept one leaves it.
  update public.expenses expense
  set transfer_fee_transfer_id = null, updated_at = clock_timestamp()
  from public.account_transfers transfer
  where expense.id = any(v_kept_expense_ids)
    and transfer.id = expense.transfer_fee_transfer_id
    and transfer.created_by_user_id = current_user_id;

  delete from public.ai_scenario_history scenario
  where scenario.user_id = current_user_id
    and (scenario.household_id is null or p_space_ids is null
      or scenario.household_id = any(p_space_ids));

  delete from public.financial_health_profiles profile
  where profile.user_id = current_user_id;

  delete from public.daily_budgets daily_budget
  where daily_budget.contact_id in (
    select contact.id
    from public.user_contacts contact
    where contact.user_id = current_user_id
  );

  delete from public.budgets budget
  where budget.user_id = current_user_id
    and (budget.household_id is null or p_space_ids is null
      or budget.household_id = any(p_space_ids));

  -- The entries that go are gone. A wallet of a Private Space stays while
  -- another entry, or someone else's transfer, is in it.
  select coalesce(array_agg(account.id), '{}'::uuid[])
  into deletable_account_ids
  from public.accounts account
  where account.id = any(deletable_account_ids)
    and (account.household_id is null or (
      not exists (
        select 1 from public.expenses expense
        where expense.account_id = account.id
      )
      and not exists (
        select 1 from public.account_transfers transfer
        where (transfer.from_account_id = account.id
            or transfer.to_account_id = account.id)
          and transfer.created_by_user_id is distinct from current_user_id
      )));

  if array_length(deletable_account_ids, 1) is not null then
    delete from public.account_transfers transfer
    where (transfer.created_by_user_id = current_user_id
        and (transfer.household_id is null or p_space_ids is null
          or transfer.household_id = any(p_space_ids)))
       or transfer.from_account_id = any(deletable_account_ids)
       or transfer.to_account_id = any(deletable_account_ids);

    -- An old Space entry may still sit in a Personal wallet; it stays,
    -- unassigned, and so does a Personal entry that is kept.
    update public.expenses expense
    set account_id = null
    where expense.account_id = any(deletable_account_ids)
      and (expense.household_id is not null
        or expense.id = any(v_kept_expense_ids));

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
revoke all on function public.perform_user_financial_data_reset_for_actor(uuid, uuid[])
  from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reset_user_financial_data_for_actor(p_actor uuid, p_account_deletion boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $_$
declare
  current_user_id uuid;
  v_result jsonb;
  v_phase text := 'authenticate';
  v_existing_deleting_user_ids text;
  v_deletable_expense_id_texts text[] := '{}'::text[];
  v_kept_expense_ids uuid[] := '{}'::uuid[];
  v_plaid_connection_ids uuid[] := '{}'::uuid[];
  v_plaid_provider_item_ids text[] := '{}'::text[];
  -- The Spaces whose entries go as well; null: every Space (account deletion).
  v_space_ids uuid[];
  -- Those of them whose wallets and banks go too.
  v_private_space_ids uuid[] := '{}'::uuid[];
begin
  current_user_id := p_actor;
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  v_existing_deleting_user_ids := current_setting(
    'moneko.deleting_user_ids',
    true
  );

  if not p_account_deletion then
    v_space_ids := public.financial_reset_space_ids_v1(current_user_id);
    v_private_space_ids := array(
      select household.id
      from public.households household
      where household.id = any(v_space_ids) and household.is_portfolio
    );
    v_kept_expense_ids := public.financial_reset_kept_expense_ids_v1(current_user_id, v_space_ids);
  end if;

  v_phase := 'capture_expense_ids';
  select coalesce(array_agg(expense.id::text), '{}'::text[])
  into v_deletable_expense_id_texts
  from public.expenses expense
  where (expense.user_id = current_user_id
      and (expense.household_id is null or v_space_ids is null
        or expense.household_id = any(v_space_ids))
      and expense.id <> all(v_kept_expense_ids))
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
    and (bc.household_id is null or v_space_ids is null
      or bc.household_id = any(v_private_space_ids));

  v_phase := 'core_reset_v3';
  v_result := public.perform_user_financial_data_reset_for_actor(p_actor, v_space_ids);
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
    -- One whose payment stays recorded in a Space still proves that the
    -- payment was saved.
    execute 'delete from public.notification_capture_classifications capture
      where capture.user_id = $1 and ($2 is null or not exists (
        select 1 from public.expenses expense where expense.id = capture.expense_id))'
      using current_user_id, v_space_ids;
  end if;

  if to_regclass('public.wallet_capture_events') is not null then
    v_phase := 'wallet_capture_events';
    execute 'delete from public.wallet_capture_events capture
      where capture.user_id = $1 and ($2 is null or ((capture.household_id is null or capture.household_id = any($2))
        and not exists (select 1 from public.expenses expense
          where expense.id in (capture.expense_id, capture.duplicate_of_expense_id))))'
      using current_user_id, v_space_ids;
  end if;

  v_phase := 'account_transfers';
  delete from public.account_transfers transfer
  where transfer.created_by_user_id = current_user_id
    and (transfer.household_id is null or v_space_ids is null
      or transfer.household_id = any(v_space_ids));

  v_phase := 'idempotency_keys';
  delete from public.idempotency_keys idempotency
  where idempotency.user_id = current_user_id;

  v_phase := 'plaid_link_update_sessions';
  delete from public.plaid_link_update_sessions session
  where session.user_id = current_user_id
    and (v_space_ids is null or ((session.target_household_id is null
        or session.target_household_id = any(v_private_space_ids))
      and not exists (
        select 1 from public.bank_connections connection
        where connection.id = session.connection_id
          and connection.household_id is not null
          and connection.household_id <> all(v_private_space_ids)
      )));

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
    'cleared_space_ids', to_jsonb(coalesce(v_space_ids, '{}'::uuid[])),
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
revoke all on function public.reset_user_financial_data_for_actor(uuid, boolean)
  from public, anon, authenticated, service_role;

commit;
