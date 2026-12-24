-- "Reset my data" keeps shared Spaces; account deletion keeps a Space's Pocket
-- plans and ends every bank connection.
--
-- 1. Reset (owner decision, 2026-12-23): it clears Personal and the Spaces
--    nobody else is in. It used to delete what the user had recorded in every
--    Space, and the Pocket plans they had saved there, for all members.
--    Everything in a shared Space now stays: entries, splits, recurring
--    series, transfers, Pocket plans, captures, running file imports and
--    planner answers. Space wallets and bank connections stay as before.
--    get_financial_data_reset names the Spaces that were cleared, so a device
--    can drop its unsent changes to those and keep the ones to shared Spaces.
--    In a Space everyone else has left, the user's entries of which somebody
--    owed the payer a part, or with a recorded settlement, stay too: what the
--    two owe each other is calculated from them (owner decision, 2026-12-24).
--    Nobody owes a part of a shared income (20261227010000), so one without a
--    settlement goes.
--    They stay in their Space wallet, with their receipt. A payment whose
--    series is cleared, and a fee whose transfer is cleared, stay as ordinary
--    entries.
-- 2. Account deletion resets first, and still removes the user's own entries
--    from every Space: the shared helper takes p_account_deletion, which only
--    delete_user_account() sets (no client may call the helper).
-- 3. Account deletion of any member hands the Pocket plans they saved in the
--    Space, and the Pockets they added to someone else's, to the Space's
--    owner (B-12). Only an owner's were kept (20261224102000); a member's were
--    deleted, with every month continued from them.
-- 4. Account deletion also queues the removal at Plaid of banks the user
--    connected in a Space (B-26). Only Personal ones were ended; the others
--    lost their record here and stayed connected there.
-- 5. The storage cleanup asks which receipts and logos are still in use.
--
-- Each function starts from its latest definition:
-- - perform_user_financial_data_reset_for_actor and
--   reset_user_financial_data_for_actor: 20261218130000 (a new parameter, so
--   the one-argument versions are dropped);
-- - delete_user_account: 20261224102000;
-- - process_financial_data_reset_job, get_financial_data_reset,
--   perform_user_financial_data_reset, file_import_reset_jobs: the baseline.
-- No stored row is changed by this migration.
-- Rollback: drop the two-argument helpers, re-create all of the above from
-- those migrations, then drop financial_reset_space_ids_v1,
-- financial_reset_kept_expense_ids_v1, storage_objects_in_use_v1 and
-- financial_reset_jobs.cleared_space_ids.
begin;
set local lock_timeout = '5s';
alter table public.financial_reset_jobs
  add column if not exists cleared_space_ids uuid[] not null default '{}';
commit;

begin;

-- The Spaces a reset clears: those whose only member is the user.
create function public.financial_reset_space_ids_v1(p_actor uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(own.household_id order by own.household_id), '{}'::uuid[])
  from public.household_members own
  where own.user_id = p_actor
    and not exists (
      select 1 from public.household_members other
      where other.household_id = own.household_id
        and other.user_id <> p_actor
    );
$$;
revoke all on function public.financial_reset_space_ids_v1(uuid)
  from public, anon, authenticated, service_role;

-- The user's entries in the cleared Spaces that a debt with somebody who left
-- is calculated from: somebody owes the payer a part of it, or a settlement is
-- recorded for it. Everyone in the Space has a line in every split, so a part
-- of 0.00 is no debt; nor is the split of a series, which is a plan, or a part
-- of an income.
create function public.financial_reset_kept_expense_ids_v1(p_actor uuid, p_space_ids uuid[])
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
      and expense.household_id = any(p_space_ids)
  )
  select coalesce(array_agg(own.id), '{}'::uuid[])
  from own
  where own.is_owed
    or own.id = any(public.expenses_with_settlement_activity_v1(array(
      -- Only these can have any.
      select other.id
      from own other
      where not other.is_owed and (
        exists (select 1 from public.expense_split_groups split_group where split_group.expense_id = other.id)
        or other.id in (
          select allocation.expense_id from public.household_settlement_event_allocations_v2 allocation
          where allocation.household_id = any(p_space_ids) and allocation.expense_id is not null
          union
          select baseline.expense_id from public.household_settlement_cycle_baseline_lines baseline
          where baseline.household_id = any(p_space_ids) and baseline.expense_id is not null
          union
          select cutover.expense_id from public.household_settlement_legacy_cutover_lines_v3 cutover
          where cutover.household_id = any(p_space_ids) and cutover.expense_id is not null
        )
      )
    )));
$$;
revoke all on function public.financial_reset_kept_expense_ids_v1(uuid, uuid[])
  from public, anon, authenticated, service_role;

drop function public.perform_user_financial_data_reset_for_actor(uuid);
drop function public.reset_user_financial_data_for_actor(uuid);

-- p_space_ids: the Spaces whose entries go as well as Personal, except those
-- of a debt with a former member; null: every entry in every Space, and the
-- banks connected there (account deletion).
CREATE FUNCTION public.perform_user_financial_data_reset_for_actor(p_actor uuid, p_space_ids uuid[]) RETURNS jsonb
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
    and (bc.household_id is null or p_space_ids is null)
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
    and (bc.household_id is null or p_space_ids is null)
    and bc.removed_at is null;

  select coalesce(array_agg(ba.id), '{}'::uuid[])
  into v_plaid_bank_account_ids
  from public.bank_accounts ba
  join public.bank_connections account_connection
    on account_connection.id = ba.bank_connection_id
  where account_connection.user_id = current_user_id
    and account_connection.provider = 'plaid'
    and (account_connection.household_id is null or p_space_ids is null);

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
    and (bc.household_id is null or p_space_ids is null)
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

  if array_length(deletable_account_ids, 1) is not null then
    delete from public.account_transfers transfer
    where (transfer.created_by_user_id = current_user_id
        and (transfer.household_id is null or p_space_ids is null
          or transfer.household_id = any(p_space_ids)))
       or transfer.from_account_id = any(deletable_account_ids)
       or transfer.to_account_id = any(deletable_account_ids);

    -- An old Space entry may still sit in a Personal wallet; it stays, unassigned.
    update public.expenses expense
    set account_id = null
    where expense.account_id = any(deletable_account_ids)
      and expense.household_id is not null;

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

CREATE FUNCTION public.reset_user_financial_data_for_actor(p_actor uuid, p_account_deletion boolean DEFAULT false) RETURNS jsonb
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
    and (bc.household_id is null or v_space_ids is null);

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
    and (v_space_ids is null or (session.target_household_id is null
      and not exists (
        select 1 from public.bank_connections connection
        where connection.id = session.connection_id
          and connection.household_id is not null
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

CREATE OR REPLACE FUNCTION public.perform_user_financial_data_reset() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$begin return public.perform_user_financial_data_reset_for_actor(
  auth.uid(), public.financial_reset_space_ids_v1(auth.uid())); end;$$;

CREATE OR REPLACE FUNCTION public.process_financial_data_reset_job() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    SET lock_timeout TO '5s'
    AS $$
declare
  job public.financial_reset_jobs;
  result jsonb;
begin
  select * into job from public.financial_reset_jobs where status = 'pending'
    order by created_at, id limit 1 for no key update skip locked;
  if not found then return; end if;

  begin
    result := public.reset_user_financial_data_for_actor(job.user_id);
    if (result -> 'success') is distinct from 'true'::jsonb then
      raise exception 'Financial reset rejected: %', result ->> 'message';
    end if;
    -- Force deferred FK/constraint triggers inside the error boundary, before
    -- publishing completion. A killed worker rolls everything back to pending.
    set constraints all immediate;
    update public.financial_reset_jobs set status = 'completed', finished_at = now(),
      cleared_space_ids = array(
        select jsonb_array_elements_text(result -> 'cleared_space_ids')::uuid)
      where id = job.id;
  exception when others or query_canceled then
    update public.financial_reset_jobs set status = 'failed', finished_at = now(),
      failure_detail = left(SQLSTATE || ': ' || SQLERRM, 1024) where id = job.id;
  end;
end;
$$;

CREATE OR REPLACE FUNCTION public.get_financial_data_reset(p_request_id uuid, p_expected_user_id uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  actor uuid := auth.uid();
begin
  if actor is null or actor is distinct from p_expected_user_id then
    raise exception 'Account changed' using errcode = '42501';
  end if;
  return (select jsonb_build_object('id', r.request_id, 'status', j.status)
      || case when j.status = 'completed'
        then jsonb_build_object('clearedSpaceIds', to_jsonb(j.cleared_space_ids))
        else '{}'::jsonb end
    from public.financial_reset_requests r join public.financial_reset_jobs j on j.id = r.job_id
    where r.request_id = p_request_id and j.user_id = actor);
end;
$$;

-- Runs when a reset sets users.financial_data_reset_at.
CREATE OR REPLACE FUNCTION public.file_import_reset_jobs() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_kept_job_ids text[];
begin
  delete from public.file_import_jobs job
  where job.user_id = new.id
    and (job.household_id is null
      or job.household_id = any(public.financial_reset_space_ids_v1(new.id)));
  -- An import into a shared Space goes on, and so does its notice.
  select coalesce(array_agg(job.id::text), '{}'::text[]) into v_kept_job_ids
  from public.file_import_jobs job where job.user_id = new.id;
  delete from public.notification_events event
  where event.user_id = new.id and event.event_type::text = 'file_import_status'
    and coalesce(event.payload ->> 'job_id', '') <> all(v_kept_job_ids);
  return new;
end $$;

create or replace function public.delete_user_account() returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  current_user_id uuid;
  reset_result jsonb;
  v_failure text;
  v_space record;
  v_kept_space_ids uuid[] := '{}'::uuid[];
  v_wallet_ids uuid[];
  v_finalized_splits jsonb;
  v_borrowers jsonb;
  v_borrower jsonb;
  v_budget record;
begin
  current_user_id := auth.uid();
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  for v_space in
    select household.id, successor.user_id as successor_id
    from public.households household
    cross join lateral (
      select member.user_id
      from public.household_members member
      where member.household_id = household.id
        and member.user_id <> current_user_id
      order by member.joined_at nulls last, member.created_at, member.id
      limit 1
    ) successor
    where household.owner_id = current_user_id
    order by household.id
    for update of household
  loop
    update public.household_members
    set role = 'owner'
    where household_id = v_space.id and user_id = v_space.successor_id;
    update public.households
    set owner_id = v_space.successor_id
    where id = v_space.id;
    v_kept_space_ids := v_kept_space_ids || v_space.id;
  end loop;

  -- Before the reset below, which deletes every budget of the user: what they
  -- planned in anybody else's Space, also one they have left, belongs to the
  -- Space and moves to its owner. The plans themselves do not change, so
  -- their revisions stay: queued edits of other members still apply, and
  -- months continued from an earlier one keep following it.
  for v_budget in
    select budget.id, household.owner_id,
      'household:' || budget.household_id || ':' || upper(budget.currency) || ':'
        || date_trunc('month', budget.period_month)::date as revision_key
    from public.budgets budget
    join public.households household on household.id = budget.household_id
    where household.owner_id <> current_user_id
      and (budget.user_id = current_user_id or exists (
        select 1 from public.budget_envelopes envelope
        where envelope.budget_id = budget.id and envelope.user_id = current_user_id
      ))
    order by budget.id
  loop
    perform set_config('moneko.pocket_write_scope', v_budget.revision_key, true);
    update public.budgets
    set user_id = v_budget.owner_id
    where id = v_budget.id and user_id = current_user_id;
    update public.budget_envelopes
    set user_id = v_budget.owner_id
    where budget_id = v_budget.id and user_id = current_user_id;
  end loop;
  perform set_config('moneko.pocket_write_scope', '', true);

  reset_result := public.reset_user_financial_data_for_actor(current_user_id, true);
  if coalesce((reset_result ->> 'success')::boolean, false) is not true then
    v_failure := coalesce(reset_result ->> 'message', 'Failed to delete account');
    -- Undoes the handover above.
    raise exception 'account_reset_failed';
  end if;

  -- The reset cleared this; without it no automatic wallet may move or go.
  perform set_config('moneko.deleting_user_ids', current_user_id::text, true);
  select coalesce(array_agg(wallet.id), '{}'::uuid[])
  into v_wallet_ids
  from public.accounts wallet
  join public.households household on household.id = wallet.household_id
  where wallet.user_id = current_user_id
    and household.owner_id <> current_user_id
    and (
      household.id = any(v_kept_space_ids)
      -- The user's own rows are gone by now; these are other members'.
      or exists (select 1 from public.expenses expense where expense.account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.from_account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.to_account_id = wallet.id)
    );
  if cardinality(v_wallet_ids) > 0 then
    -- A wallet linked to the user's bank cannot belong to someone else.
    delete from public.bank_accounts bank_account
    using public.accounts wallet
    where wallet.linked_bank_account_id = bank_account.id
      and wallet.id = any(v_wallet_ids)
      and bank_account.user_id = current_user_id;
    update public.accounts wallet
    set user_id = household.owner_id, previous_bank_account = null
    from public.households household
    where household.id = wallet.household_id
      and wallet.id = any(v_wallet_ids);
  end if;

  delete from public.user_contacts
  where user_id = current_user_id;

  select coalesce(jsonb_agg(to_jsonb(finalized)), '[]'::jsonb)
  into v_finalized_splits
  from public.household_settlement_finalized_split_groups finalized
  where exists (
    select 1 from public.expense_split_lines line
    where line.split_group_id = finalized.split_group_id
      and line.user_id = current_user_id
  );

  -- Whoever had Plus through this user loses it, as when the Space was
  -- deleted, unless the Space's new owner has Plus. The user's own row goes
  -- first: ending a borrowed Plus logs an event, which is refused once the
  -- account is gone.
  delete from public.subscriptions
  where user_id = current_user_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', subscription.user_id,
    'household_id', subscription.bound_to_household_id
  ) order by subscription.user_id), '[]'::jsonb)
  into v_borrowers
  from public.subscriptions subscription
  where subscription.bound_to_user_id = current_user_id
    or subscription.bound_to_household_id = any(v_kept_space_ids);
  for v_borrower in select value from jsonb_array_elements(v_borrowers) loop
    perform public.remove_household_subscription_binding(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;
  for v_borrower in
    select borrower.value
    from jsonb_array_elements(v_borrowers) borrower
    join public.household_members member
      on member.user_id = (borrower.value ->> 'user_id')::uuid
      and member.household_id = (borrower.value ->> 'household_id')::uuid
    join public.subscriptions subscription
      on subscription.user_id = member.user_id
      and subscription.bound_to_user_id is null
    where member.household_id = any(v_kept_space_ids)
  loop
    perform public.bind_user_to_household_subscription(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;

  -- An accepted invite must name its user (accepted_requires_user).
  delete from public.invites
  where invited_user_id = current_user_id and status = 'accepted';

  delete from auth.users
  where id = current_user_id;

  if not found then
    v_failure := 'User not found';
    raise exception 'account_user_missing';
  end if;

  insert into public.household_settlement_finalized_split_groups
  select finalized.*
  from jsonb_populate_recordset(
    null::public.household_settlement_finalized_split_groups,
    v_finalized_splits
  ) finalized
  where exists (
    select 1 from public.expense_split_groups split_group
    where split_group.id = finalized.split_group_id
  )
  on conflict (split_group_id) do nothing;

  return jsonb_build_object(
    'success', true,
    'message', 'Account deleted successfully',
    'storage_cleanup_queued', true
  );
exception
  when others then
    return jsonb_build_object(
      'success', false,
      'message', coalesce(v_failure, 'Failed to delete account')
    );
end;
$$;

-- The receipts and logos under the user's storage folders that a kept entry,
-- wallet or Pocket still shows, as "bucket/path" (reset-financial-storage-cleanup).
create function public.storage_objects_in_use_v1(p_user_id uuid)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  with shown(url) as (
    select expense.receipt_image_url from public.expenses expense
    where position('/public/expense-receipts/receipts/' || p_user_id || '/' in expense.receipt_image_url) > 0
    union all
    select wallet.logo_url from public.accounts wallet
    where position('/public/public/' || p_user_id || '/' in wallet.logo_url) > 0
    union all
    select pocket.logo_url from public.budget_envelopes pocket
    where position('/public/public/' || p_user_id || '/' in pocket.logo_url) > 0
  )
  -- https://host/storage/v1/object/public/<bucket>/<path>?<version>
  select coalesce(array_agg(distinct split_part(split_part(
    substring(shown.url from position('/object/public/' in shown.url) + char_length('/object/public/')),
    '?', 1), '#', 1)), '{}'::text[])
  from shown;
$$;
revoke all on function public.storage_objects_in_use_v1(uuid) from public, anon, authenticated;
grant execute on function public.storage_objects_in_use_v1(uuid) to service_role;

commit;
