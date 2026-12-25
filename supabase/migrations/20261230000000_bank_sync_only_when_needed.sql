-- A bank link syncs when there is something new, not around the clock, and a
-- sync without news costs next to nothing.
--
-- needs_resync asks for one more sync of a link: news arrived while a sync was
-- running and that sync may not have seen it. Two things went wrong with it.
--
-- 1. It never went away. bank-sync-processor took the mark off and asked for the
--    follow-up while its own job still counted as running. The queue refuses a
--    second job and set the mark again, the next recovery scan queued the link
--    again, and so on: every link synced every 22 minutes, 2,000 times a day in
--    total, about 20 of them with news. The processor now ends its job first and
--    looks at the mark afterwards (same release).
-- 2. apply_plaid_sync_batch_v1 took it off at the end of every good sync, also
--    when the news had arrived while that sync was reading. Only the endless
--    syncs above hid this. The database now remembers when the mark was set
--    (resync_requested_at), and a sync takes off only what was asked for before
--    it began (bank_sync_audit.started_at).
--
-- Also: Plaid sends its notices in groups. A notice that finds a job nobody has
-- started yet needs no mark, because that job will see its news. A job that runs,
-- or that waits after a failed attempt, leaves the mark as before.
--
-- Every sync also looks for possible transfers: the same amount in two accounts
-- of the link, in opposite directions, at most three days apart. This took 1.2 s
-- on average and 8 s for the largest link, for two reasons.
--
-- 3. It compared every row of the link with every other one (33 million times).
--    It now counts the matching rows with window functions, in one pass.
-- 4. It marked each such row as a possible transfer, also where the bank itself
--    names the transfer. There a trigger puts the bank's word back at once, so
--    every sync wrote the same rows again without changing them, and every phone
--    downloaded them again. Those rows are now left out.
--
-- apply_plaid_sync_batch_v1 is the definition of 20261228133000 and
-- enqueue_bank_sync_job_v1 the one of the baseline, each with the changes named
-- in its comments. CREATE OR REPLACE keeps owner and grants. No stored row
-- changes: the marks that stand today go away with the next sync of each link.
--
-- Older functions work with this database: the previous bank-sync-processor
-- keeps its endless syncs until it is replaced, no worse than today.
--
-- Rollback: re-create both functions from the files named above, then
--   drop trigger note_bank_resync_request on public.bank_connections;
--   drop function public.note_bank_resync_request_v1();
--   alter table public.bank_connections drop column resync_requested_at;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.bank_connections
  add column if not exists resync_requested_at timestamptz;
comment on column public.bank_connections.resync_requested_at is
  'When needs_resync was last set. Kept by the trigger note_bank_resync_request.';

-- Every writer of the mark is covered: the queue, a new sign-in at the bank
-- (complete_plaid_update_mode_v1) and a cursor reset.
create or replace function public.note_bank_resync_request_v1() returns trigger
    language plpgsql
    set search_path to ''
    as $$
begin
  new.resync_requested_at := clock_timestamp();
  return new;
end;
$$;

revoke all on function public.note_bank_resync_request_v1()
  from public, anon, authenticated;

create or replace trigger note_bank_resync_request
before update of needs_resync on public.bank_connections
for each row when (new.needs_resync)
execute function public.note_bank_resync_request_v1();

create or replace function public.enqueue_bank_sync_job_v1(p_bank_connection_id uuid, p_provider text, p_trigger_source text, p_job_type text, p_dedupe_key text, p_webhook_event_id text, p_payload jsonb, p_set_needs_resync_on_duplicate boolean) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_job_id uuid;
  v_is_webhook_duplicate boolean := false;
begin
  insert into public.bank_sync_jobs (
    bank_connection_id,
    provider,
    trigger_source,
    job_type,
    dedupe_key,
    webhook_event_id,
    payload,
    next_attempt_at,
    attempt_count
  ) values (
    p_bank_connection_id,
    p_provider,
    p_trigger_source,
    p_job_type,
    p_dedupe_key,
    p_webhook_event_id,
    coalesce(p_payload, '{}'::jsonb),
    null,
    0
  )
  on conflict do nothing
  returning id into v_job_id;

  if v_job_id is not null then
    return jsonb_build_object(
      'enqueued', true,
      'duplicate', false,
      'needs_resync_queued', false
    );
  end if;

  if p_webhook_event_id is not null then
    select exists (
      select 1
      from public.bank_sync_jobs job
      where job.webhook_event_id = p_webhook_event_id
    ) into v_is_webhook_duplicate;
  end if;

  if coalesce(p_set_needs_resync_on_duplicate, true)
      and p_job_type = 'transactions_sync'
      and not v_is_webhook_duplicate
      -- A job nobody has started yet will see this news as well. One that runs
      -- may have read the bank already, and one that failed may give up.
      and not exists (
        select 1
        from public.bank_sync_jobs job
        where job.bank_connection_id = p_bank_connection_id
          and job.job_type = p_job_type
          and job.status = 'pending'
          and job.next_attempt_at is null
      ) then
    update public.bank_connections
    set needs_resync = true,
        updated_at = now()
    where id = p_bank_connection_id;

    return jsonb_build_object(
      'enqueued', false,
      'duplicate', true,
      'needs_resync_queued', true
    );
  end if;

  return jsonb_build_object(
    'enqueued', false,
    'duplicate', true,
    'needs_resync_queued', false
  );
end;
$$;

create or replace function public.apply_plaid_sync_batch_v1(p_user_id uuid, p_bank_connection_id uuid, p_expected_cursor_generation integer, p_next_cursor text, p_expense_inserts jsonb, p_expense_updates jsonb, p_removed_provider_transaction_ids text[], p_removed_bank_account_ids uuid[], p_processed_bank_account_ids uuid[], p_lock_token uuid, p_audit_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_connection public.bank_connections%rowtype;
  v_now timestamptz := now();
  v_inserted integer := 0;
  v_updated integer := 0;
  v_removed integer := 0;
  v_inserted_rows jsonb := '[]'::jsonb;
  v_expected_inserts integer := 0;
  v_expected_updates integer := 0;
  v_started_at timestamptz;
begin
  if jsonb_typeof(coalesce(p_expense_inserts, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(p_expense_updates, '[]'::jsonb)) <> 'array' then
    raise exception 'Plaid sync mutation payloads must be JSON arrays'
      using errcode = '22023';
  end if;
  v_expected_inserts := jsonb_array_length(coalesce(p_expense_inserts, '[]'::jsonb));
  v_expected_updates := jsonb_array_length(coalesce(p_expense_updates, '[]'::jsonb));

  select * into v_connection
  from public.bank_connections
  where id = p_bank_connection_id
    and user_id = p_user_id
    and provider = 'plaid'
    and removed_at is null
  for update;

  if v_connection.id is null then
    raise exception 'Plaid connection not found' using errcode = 'P0002';
  end if;
  if coalesce(v_connection.cursor_generation, 0) <> coalesce(p_expected_cursor_generation, 0) then
    raise exception 'Plaid cursor generation changed during sync' using errcode = '40001';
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
    select 1 from unnest(coalesce(p_processed_bank_account_ids, '{}'::uuid[])) account_id
    where not exists (
      select 1 from public.bank_accounts ba
      where ba.id = account_id
        and ba.bank_connection_id = p_bank_connection_id
        and ba.user_id = p_user_id
        and ba.provider = 'plaid'
    )
  ) then
    raise exception 'Plaid batch contains an account outside the connection' using errcode = '42501';
  end if;
  if exists (
    select 1 from unnest(coalesce(p_removed_bank_account_ids, '{}'::uuid[])) account_id
    where not exists (
      select 1 from public.bank_accounts ba
      where ba.id = account_id
        and ba.bank_connection_id = p_bank_connection_id
        and ba.user_id = p_user_id
        and ba.provider = 'plaid'
    )
  ) then
    raise exception 'Plaid removal batch contains an account outside the connection' using errcode = '42501';
  end if;
  if exists (
    select 1
    from jsonb_populate_recordset(
      null::public.expenses,
      coalesce(p_expense_inserts, '[]'::jsonb)
        || coalesce(p_expense_updates, '[]'::jsonb)
    ) r
    where r.account_id is not null
      and not exists (
        select 1 from public.accounts a
        where a.id = r.account_id
          and a.linked_bank_account_id = r.bank_account_id
          and upper(a.currency) = upper(r.currency)
          and a.household_id is not distinct from r.household_id
          and (
            a.user_id = p_user_id
            or exists (
              select 1 from public.household_members hm
              where hm.household_id = a.household_id
                and hm.user_id = p_user_id
            )
          )
      )
  ) then
    raise exception 'Plaid batch contains an invalid linked wallet' using errcode = '42501';
  end if;
  if exists (
    select 1
    from jsonb_populate_recordset(
      null::public.expenses,
      coalesce(p_expense_inserts, '[]'::jsonb)
        || coalesce(p_expense_updates, '[]'::jsonb)
    ) r
    where r.household_id is not null
      and not exists (
        select 1 from public.household_members hm
        where hm.household_id = r.household_id
          and hm.user_id = p_user_id
      )
  ) then
    raise exception 'Plaid batch contains an unauthorized household' using errcode = '42501';
  end if;
  if exists (
    select 1
    from jsonb_populate_recordset(
      null::public.expenses,
      coalesce(p_expense_inserts, '[]'::jsonb)
        || coalesce(p_expense_updates, '[]'::jsonb)
    ) r
    where r.household_id is distinct from v_connection.household_id
  ) then
    raise exception 'Plaid batch does not match the connection scope' using errcode = '42501';
  end if;

  with inserted as (
    insert into public.expenses (
      id, user_id, bank_account_id, provider, provider_transaction_id,
      amount_cents, currency, date, type, category, raw_text, merchant,
      source, raw_provider_payload, is_recurring, recurrence_rule,
      household_id, account_id, contact_id, normalized_amount_cents,
      base_currency, fx_rate, provider_pfc_primary, provider_pfc_detailed,
      provider_pfc_confidence, provider_pfc_version,
      provider_transaction_code, provider_pending, analytics_class,
      analytics_direction, analytics_is_final,
      analytics_spending_multiplier, analytics_counts_toward_income,
      classification_source, classification_version, deleted_at,
      classification_review_state, classification_review_reason,
      deleted_reason, provider_deleted_at, provider_fields, user_overrides,
      sync_version, provider_pending_transaction_id,
      provider_posted_from_pending_transaction_id,
      provider_sync_cursor_generation
    )
    select
      coalesce(r.id, gen_random_uuid()), r.user_id, r.bank_account_id,
      r.provider, r.provider_transaction_id, r.amount_cents, r.currency,
      r.date, r.type, r.category, r.raw_text, r.merchant, r.source,
      r.raw_provider_payload, r.is_recurring, r.recurrence_rule,
      r.household_id, r.account_id, null,
      r.normalized_amount_cents, r.base_currency, r.fx_rate,
      r.provider_pfc_primary, r.provider_pfc_detailed,
      r.provider_pfc_confidence, r.provider_pfc_version,
      r.provider_transaction_code, r.provider_pending, r.analytics_class,
      r.analytics_direction, r.analytics_is_final,
      r.analytics_spending_multiplier, r.analytics_counts_toward_income,
      r.classification_source, r.classification_version, r.deleted_at,
      r.classification_review_state, r.classification_review_reason,
      r.deleted_reason, r.provider_deleted_at, r.provider_fields,
      r.user_overrides, r.sync_version, r.provider_pending_transaction_id,
      r.provider_posted_from_pending_transaction_id,
      r.provider_sync_cursor_generation
    from jsonb_populate_recordset(
      null::public.expenses,
      coalesce(p_expense_inserts, '[]'::jsonb)
    ) r
    where r.user_id = p_user_id
      and r.provider = 'plaid'
      and r.bank_account_id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
    returning id, provider_transaction_id, amount_cents, currency, date,
      type, category, raw_text, merchant, is_recurring, recurrence_rule,
      created_at, updated_at, bank_account_id, account_id, user_id,
      household_id, contact_id, analytics_class, classification_source,
      classification_review_state, classification_review_reason,
      provider_pfc_confidence
  )
  select count(*)::integer, coalesce(jsonb_agg(to_jsonb(inserted)), '[]'::jsonb)
  into v_inserted, v_inserted_rows
  from inserted;
  if v_inserted <> v_expected_inserts then
    raise exception 'Plaid batch insert scope validation failed' using errcode = '42501';
  end if;

  with updated as (
    update public.expenses e
    set
      provider_transaction_id = r.provider_transaction_id,
      amount_cents = case when e.user_overrides ? 'amount_cents' then e.amount_cents else r.amount_cents end,
      currency = case when e.user_overrides ? 'currency' then e.currency else r.currency end,
      date = case when e.user_overrides ? 'date' then e.date else r.date end,
      type = case when e.user_overrides ? 'type' then e.type else r.type end,
      category = case when e.user_overrides ? 'category' then e.category else r.category end,
      raw_text = case when e.user_overrides ? 'raw_text' then e.raw_text else r.raw_text end,
      merchant = case when e.user_overrides ? 'merchant' then e.merchant else r.merchant end,
      source = case when e.user_overrides ? 'source' then e.source else r.source end,
      raw_provider_payload = r.raw_provider_payload,
      is_recurring = case when e.user_overrides ? 'is_recurring' then e.is_recurring else r.is_recurring end,
      recurrence_rule = case when e.user_overrides ? 'recurrence_rule' then e.recurrence_rule else r.recurrence_rule end,
      household_id = case when e.user_overrides ? 'household_id' then e.household_id else r.household_id end,
      account_id = case when e.user_overrides ? 'account_id' then e.account_id else r.account_id end,
      contact_id = e.contact_id,
      normalized_amount_cents = case
        when e.user_overrides ? 'amount_cents' or e.user_overrides ? 'currency'
          then e.normalized_amount_cents
        else r.normalized_amount_cents
      end,
      base_currency = case when e.user_overrides ? 'currency' then e.base_currency else r.base_currency end,
      fx_rate = case when e.user_overrides ? 'currency' then e.fx_rate else r.fx_rate end,
      provider_pfc_primary = r.provider_pfc_primary,
      provider_pfc_detailed = r.provider_pfc_detailed,
      provider_pfc_confidence = r.provider_pfc_confidence,
      provider_pfc_version = r.provider_pfc_version,
      provider_transaction_code = r.provider_transaction_code,
      provider_pending = r.provider_pending,
      analytics_class = case
        when e.classification_source = 'user_override' then e.analytics_class
        else r.analytics_class
      end,
      analytics_direction = case
        when e.classification_source = 'user_override' then e.analytics_direction
        else r.analytics_direction
      end,
      analytics_is_final = case
        when e.classification_source = 'user_override' then e.analytics_is_final
        else r.analytics_is_final
      end,
      analytics_spending_multiplier = case
        when e.classification_source = 'user_override' then e.analytics_spending_multiplier
        else r.analytics_spending_multiplier
      end,
      analytics_counts_toward_income = case
        when e.classification_source = 'user_override' then e.analytics_counts_toward_income
        else r.analytics_counts_toward_income
      end,
      classification_source = case
        when e.classification_source = 'user_override' then e.classification_source
        else r.classification_source
      end,
      classification_version = r.classification_version,
      classification_review_state = case
        when e.classification_source = 'user_override' then e.classification_review_state
        else r.classification_review_state
      end,
      classification_review_reason = case
        when e.classification_source = 'user_override' then e.classification_review_reason
        else r.classification_review_reason
      end,
      deleted_at = case when e.deleted_reason = 'user_deleted' then e.deleted_at else r.deleted_at end,
      deleted_reason = case when e.deleted_reason = 'user_deleted' then e.deleted_reason else r.deleted_reason end,
      provider_deleted_at = case
        when e.deleted_reason = 'user_deleted' then e.provider_deleted_at
        else r.provider_deleted_at
      end,
      provider_fields = r.provider_fields,
      user_overrides = e.user_overrides,
      sync_version = r.sync_version,
      provider_pending_transaction_id = r.provider_pending_transaction_id,
      provider_posted_from_pending_transaction_id = r.provider_posted_from_pending_transaction_id,
      provider_sync_cursor_generation = r.provider_sync_cursor_generation,
      updated_at = v_now
    from jsonb_populate_recordset(
      null::public.expenses,
      coalesce(p_expense_updates, '[]'::jsonb)
    ) r
    where e.id = r.id
      and e.user_id = p_user_id
      and e.provider = 'plaid'
      and e.bank_account_id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
      and r.user_id = p_user_id
      and r.provider = 'plaid'
      and r.bank_account_id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
    returning e.id
  )
  select count(*)::integer into v_updated from updated;
  if v_updated <> v_expected_updates then
    raise exception 'Plaid batch update target changed' using errcode = '40001';
  end if;

  with removed as (
    update public.expenses e
    set deleted_at = v_now,
      deleted_reason = 'provider_removed',
      provider_deleted_at = v_now,
      updated_at = v_now
    where e.user_id = p_user_id
      and e.provider = 'plaid'
      and e.bank_account_id = any(coalesce(p_removed_bank_account_ids, '{}'::uuid[]))
      and e.provider_transaction_id = any(coalesce(p_removed_provider_transaction_ids, '{}'::text[]))
      and e.deleted_at is null
    returning e.id
  )
  select count(*)::integer into v_removed from removed;

  with candidate_expenses as (
    select
      e.id,
      e.bank_account_id,
      upper(coalesce(e.currency, '')) as normalized_currency,
      abs(e.amount_cents) as absolute_amount_cents,
      e.date,
      e.type,
      e.classification_source,
      -- The bank itself names a transfer, or a merchant it is not sure about.
      -- zy_apply_correlated_plaid_classification_v1 keeps the bank's word over
      -- a possible transfer, so writing such a row changes nothing.
      e.classification_source = 'plaid_pfc_' || e.provider_pfc_version
        and e.classification_review_state = 'not_required'
        and not e.provider_pending
        and coalesce(e.provider_transaction_code, '') not in (
          'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
          'bank charge', 'late fee', 'membership fee', 'returned item fee',
          'adjustment', 'purchase'
        )
        and (
          e.analytics_class = 'transfer_in'
            and e.provider_pfc_primary = 'TRANSFER_IN'
            and starts_with(e.provider_pfc_detailed, 'TRANSFER_IN_')
          or e.analytics_class = 'transfer_out'
            and e.provider_pfc_primary = 'TRANSFER_OUT'
            and starts_with(e.provider_pfc_detailed, 'TRANSFER_OUT_')
          or e.analytics_class in ('consumer_spend', 'refund_or_reversal')
            and e.provider_pfc_confidence in ('LOW', 'UNKNOWN')
        ) as bank_decides,
      e.analytics_class in ('consumer_spend', 'refund_or_reversal') as is_purchase
    from public.expenses e
    where e.user_id = p_user_id
      and e.provider = 'plaid'
      and e.deleted_at is null
      and e.analytics_is_final
      and e.bank_account_id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
      and e.household_id is not distinct from v_connection.household_id
  ), counted_expenses as (
    -- How many rows have the same amount, at most three days away, in another
    -- account and the other direction: all of them, less those of the same
    -- direction, less those of the same account, plus those taken off twice.
    -- Comparing every row with every other one took seconds for a large link.
    select
      candidate.id,
      candidate.classification_source,
      candidate.bank_decides,
      candidate.is_purchase,
      count(*) over same_amount
        - count(*) over same_direction
        - count(*) over same_account
        + count(*) over same_both as partners
    from candidate_expenses candidate
    window
      same_amount as (
        partition by normalized_currency, absolute_amount_cents
        order by date range between interval '3 days' preceding and interval '3 days' following
      ),
      same_direction as (
        partition by normalized_currency, absolute_amount_cents, type
        order by date range between interval '3 days' preceding and interval '3 days' following
      ),
      same_account as (
        partition by normalized_currency, absolute_amount_cents, bank_account_id
        order by date range between interval '3 days' preceding and interval '3 days' following
      ),
      same_both as (
        partition by normalized_currency, absolute_amount_cents, type, bank_account_id
        order by date range between interval '3 days' preceding and interval '3 days' following
      )
  ), transfer_candidates as (
    select counted.id
    from counted_expenses counted
    where counted.partners > 0
      and counted.classification_source <> 'user_override'
      -- A purchase needs a merchant in the bank's own data. That data is large,
      -- so only rows with a partner are looked up.
      and not (coalesce(counted.bank_decides, false) and (
        not counted.is_purchase
        or exists (
          select 1
          from public.expenses purchase
          where purchase.id = counted.id
            and public.plaid_classification_details_v1(
              purchase.raw_provider_payload, purchase.provider_fields
            ) @? '$.counterparty_types[*] ? (@ == "merchant" || @ == "marketplace" || @ == "payment_terminal")'
        )
      ))
  ), affected_expenses as materialized (
    select candidate.id, true as is_transfer_candidate
    from transfer_candidates candidate
    union all
    select e.id, false as is_transfer_candidate
    from public.expenses e
    where e.user_id = p_user_id
      and e.provider = 'plaid'
      and e.bank_account_id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
      and e.classification_source <> 'user_override'
      and e.classification_review_reason = 'possible_transfer_match'
      and not exists (
        select 1 from transfer_candidates candidate where candidate.id = e.id
      )
  )
  update public.expenses e
  set analytics_class = case
        when affected.is_transfer_candidate then 'unknown'
        else e.analytics_class
      end,
      analytics_direction = case
        when affected.is_transfer_candidate then 'none'
        else e.analytics_direction
      end,
      analytics_spending_multiplier = case
        when affected.is_transfer_candidate then 0
        else e.analytics_spending_multiplier
      end,
      analytics_counts_toward_income = case
        when affected.is_transfer_candidate then false
        else e.analytics_counts_toward_income
      end,
      classification_source = case
        when affected.is_transfer_candidate then 'plaid_possible_transfer'
        when coalesce(e.provider_transaction_code, '') in (
          'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
          'bank charge', 'late fee', 'membership fee', 'returned item fee',
          'adjustment', 'purchase'
        ) then 'plaid_transaction_code'
        else 'plaid_pfc_' || coalesce(e.provider_pfc_version, 'v2')
      end,
      classification_review_state = case
        when affected.is_transfer_candidate then 'needs_review'
        else 'not_required'
      end,
      classification_review_reason = case
        when affected.is_transfer_candidate then 'possible_transfer_match'
        else null
      end,
      updated_at = v_now
  from affected_expenses affected
  where e.id = affected.id
    and row(
      e.analytics_class,
      e.analytics_direction,
      e.analytics_spending_multiplier,
      e.analytics_counts_toward_income,
      e.analytics_is_final,
      e.classification_source,
      e.classification_version,
      e.classification_review_state,
      e.classification_review_reason,
      e.provider_pfc_primary,
      e.provider_pfc_detailed,
      e.provider_pfc_confidence,
      e.provider_pfc_version,
      e.provider_transaction_code,
      e.provider_pending
    ) is distinct from row(
      case when affected.is_transfer_candidate then 'unknown' else e.analytics_class end,
      case when affected.is_transfer_candidate then 'none' else e.analytics_direction end,
      case when affected.is_transfer_candidate then 0 else e.analytics_spending_multiplier end,
      case when affected.is_transfer_candidate then false else e.analytics_counts_toward_income end,
      case
        when affected.is_transfer_candidate then not (
          case
            when jsonb_typeof(e.raw_provider_payload -> 'pending') = 'boolean'
              then (e.raw_provider_payload ->> 'pending')::boolean
            else false
          end
        )
        else e.analytics_is_final
      end,
      case
        when affected.is_transfer_candidate then 'plaid_possible_transfer'
        when coalesce(e.provider_transaction_code, '') in (
          'atm', 'cash', 'cash advance', 'cashback', 'transfer', 'refund',
          'bank charge', 'late fee', 'membership fee', 'returned item fee',
          'adjustment', 'purchase'
        ) then 'plaid_transaction_code'
        else 'plaid_pfc_' || coalesce(e.provider_pfc_version, 'v2')
      end,
      case when affected.is_transfer_candidate then 2 else e.classification_version end,
      case when affected.is_transfer_candidate then 'needs_review' else 'not_required' end,
      case when affected.is_transfer_candidate then 'possible_transfer_match' else null end,
      upper(nullif(trim(e.raw_provider_payload #>> '{personal_finance_category,primary}'), '')),
      upper(nullif(trim(e.raw_provider_payload #>> '{personal_finance_category,detailed}'), '')),
      upper(nullif(trim(e.raw_provider_payload #>> '{personal_finance_category,confidence_level}'), '')),
      lower(coalesce(nullif(trim(e.raw_provider_payload #>> '{personal_finance_category,version}'), ''), 'v2')),
      lower(nullif(trim(e.raw_provider_payload ->> 'transaction_code'), '')),
      case
        when jsonb_typeof(e.raw_provider_payload -> 'pending') = 'boolean'
          then (e.raw_provider_payload ->> 'pending')::boolean
        else false
      end
    );

  update public.bank_accounts
  set last_synced_at = v_now
  where id = any(coalesce(p_processed_bank_account_ids, '{}'::uuid[]))
    and bank_connection_id = p_bank_connection_id
    and user_id = p_user_id;

  -- The audit row is written before the first request to Plaid.
  select audit.started_at into v_started_at
  from public.bank_sync_audit audit
  where audit.id = p_audit_id and audit.bank_connection_id = p_bank_connection_id;

  update public.bank_connections
  set cursor = p_next_cursor,
    plaid_cursor = p_next_cursor,
    cursor_generation = coalesce(cursor_generation, 0) + 1,
    last_successful_sync_at = v_now,
    last_synced_at = v_now,
    status = 'active',
    item_status = case
      when item_status in (
        'pending_relink', 'newly_connected', 'initial_sync_in_progress',
        'reconnected', 'accounts_updated', 'degraded_unhealthy',
        'stale_but_healthy'
      ) then 'active'
      else coalesce(item_status, 'active')
    end,
    item_health_state = 'healthy',
    -- What was asked for after this sync began may be news it has not seen.
    needs_resync = needs_resync and coalesce(resync_requested_at >= v_started_at, false),
    relink_state = case
      -- The bank's seven-day notice: it ends with a new sign-in, not with a sync.
      when relink_state = 'required'
        and error_code in ('PENDING_EXPIRATION', 'PENDING_DISCONNECT') then 'required'
      when relink_state = 'required' then null
      when relink_state = 'new_accounts_available' then 'new_accounts_available'
      else null
    end,
    error_code = case
      when relink_state = 'required'
        and error_code in ('PENDING_EXPIRATION', 'PENDING_DISCONNECT') then error_code
    end,
    error_message = null
  where id = p_bank_connection_id and user_id = p_user_id;

  if p_audit_id is not null then
    update public.bank_sync_audit
    set synced_accounts = cardinality(coalesce(p_processed_bank_account_ids, '{}'::uuid[])),
      inserted_transactions = v_inserted,
      updated_transactions = v_updated,
      status = 'succeeded',
      finished_at = v_now,
      error_message = null
    where id = p_audit_id and bank_connection_id = p_bank_connection_id;
  end if;

  insert into public.plaid_sync_events (
    bank_connection_id, bank_sync_audit_id, event_type, payload
  ) values (
    p_bank_connection_id,
    p_audit_id,
    'batch_applied',
    jsonb_build_object(
      'inserted', v_inserted,
      'updated', v_updated,
      'removed', v_removed,
      'accounts', cardinality(coalesce(p_processed_bank_account_ids, '{}'::uuid[])),
      'cursor_generation', coalesce(p_expected_cursor_generation, 0) + 1
    )
  );

  return jsonb_build_object(
    'inserted', v_inserted,
    'updated', v_updated,
    'removed', v_removed,
    'accounts_processed', cardinality(coalesce(p_processed_bank_account_ids, '{}'::uuid[])),
    'inserted_records', v_inserted_rows,
    'cursor_generation', coalesce(p_expected_cursor_generation, 0) + 1
  );
end;
$$;

commit;
