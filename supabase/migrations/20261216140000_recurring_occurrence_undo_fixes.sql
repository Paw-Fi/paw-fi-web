-- 1. Undoing or editing any split recurring payment in a Shared Space failed with
-- OCCURRENCE_SETTLEMENT_LOCKED, even when nobody had settled anything.
-- recurring_occurrence_has_settlement_activity_v1 treated two columns as
-- settlement evidence that every split line carries from the moment it is
-- written: households_prepare_split_line_cycle_v3 assigns settlement_ledger_seq
-- (ledger ordering) to every inserted line, and cycle_boundary_event_id names
-- the full settlement that *preceded* the line (the cycle it opens in).
--
-- The definition below is the production one without those two predicates.
-- Settled lines (is_settled), settlement allocations and settled-cycle
-- baseline/cutover lines still lock the payment, the same evidence
-- households_commit_expense_split_write_v3 uses to make a split immutable.
-- CREATE OR REPLACE keeps the existing grants (service_role only).
--
-- Rollback: re-run the recurring_occurrence_has_settlement_activity_v1
-- definition from 20261205000000_production_schema_baseline.sql.

create or replace function public.recurring_occurrence_has_settlement_activity_v1(
  p_expense_id uuid, p_split_group_id uuid
) returns boolean
language sql security definer set search_path = ''
as $$
  select p_expense_id is not null and (
    exists (
      select 1 from public.expense_split_lines line
      where line.split_group_id = p_split_group_id
        and line.is_settled is true
    ) or exists (
      select 1 from public.household_settlement_event_allocations_v2 allocation
      where allocation.expense_id = p_expense_id
         or allocation.split_group_id = p_split_group_id
         or allocation.split_line_id in (select id from public.expense_split_lines where split_group_id = p_split_group_id)
    ) or exists (
      select 1 from public.household_settlement_cycle_baseline_lines baseline
      where baseline.expense_id = p_expense_id
         or baseline.split_group_id = p_split_group_id
         or baseline.split_line_id in (select id from public.expense_split_lines where split_group_id = p_split_group_id)
    ) or exists (
      select 1 from public.household_settlement_legacy_cutover_lines_v3 cutover
      where cutover.expense_id = p_expense_id
         or cutover.split_group_id = p_split_group_id
         or cutover.split_line_id in (select id from public.expense_split_lines where split_group_id = p_split_group_id)
    )
  );
$$;

-- 2. Recording a slot again after undoing it failed in every Shared Space with
-- OCCURRENCE_DUPLICATE_RECORD (23505). Undo tombstones the payment but keeps
-- its slot key 'recurring-occurrence:v1:<series>:<date>', and
-- idx_expenses_idempotency (household_id, user_id, idempotency_key) has no
-- deleted_at filter. Personal series were unaffected only because a null
-- household_id never collides. The new payment is written under the same
-- household and owner, so the tombstone always conflicted.
--
-- confirm_recurring_occurrence_v1 below is the definition from
-- 20261212160000_recurring_confirmation_drops_series_import_key.sql (the
-- latest) plus one statement: before inserting the payment, a tombstoned
-- payment of the same slot releases the slot key. This also covers tombstones
-- written before this migration, so no backfill is needed. Live payments keep
-- their key, and recurring_occurrences_active_actual_idx still allows only one
-- live payment per slot. Grants are restated unchanged.
--
-- Rollback: re-run the confirm_recurring_occurrence_v1 definition and its
-- revoke and grant from 20261212160000_recurring_confirmation_drops_series_import_key.sql.

create or replace function public.confirm_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date,
  p_amount_cents bigint, p_account_id uuid, p_merchant text, p_description text,
  p_custom_splits jsonb default null, p_payer_user_id uuid default null,
  p_update_future_amount boolean default false, p_client_record_id uuid default null,
  p_idempotency_key text default null, p_expected_terms jsonb default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
  v_account record;
  v_split_group_id uuid;
  v_fingerprint text;
  v_rule jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_split_type text;
  v_member_count integer;
  v_remainder bigint;
  v_user_wall_now timestamp;
  v_next_available_occurrence date;
  v_is_next_preconfirmation boolean := false;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null
    or p_paid_date is null or p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  if p_merchant is not null and char_length(btrim(p_merchant)) > 255 then raise exception 'OCCURRENCE_INVALID_MERCHANT'; end if;

  select * into v_template from public.expenses where id = p_recurring_id and deleted_at is null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if v_template.is_recurring is not true or v_template.recurrence_rule is null then
    raise exception 'OCCURRENCE_NOT_MANUALLY_CONFIRMABLE';
  end if;
  if v_template.household_id is null then
    if v_template.user_id is distinct from p_actor_user_id then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  elsif not public.is_member_of_household(v_template.household_id, p_actor_user_id)
    or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text is distinct from 'full') then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, p_scheduled_occurrence_date) then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  v_terms := public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date);
  if v_terms.recurrence_rule -> 'is_reminder' = 'true'::jsonb then
    raise exception 'OCCURRENCE_NOT_FINANCIAL';
  end if;

  v_user_wall_now := public.recurring_user_wall_now_v1(p_actor_user_id);
  v_next_available_occurrence := public.recurring_next_available_occurrence_v1(
    p_recurring_id, v_template.recurrence_rule, v_user_wall_now::date);
  v_is_next_preconfirmation :=
    p_scheduled_occurrence_date > v_user_wall_now::date
    and (
      p_scheduled_occurrence_date = v_next_available_occurrence
      or exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = p_recurring_id
          and occurrence.scheduled_occurrence_date = p_scheduled_occurrence_date
          and occurrence.status = 'confirmed')
    )
    and not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_recurring_id
        and occurrence.scheduled_occurrence_date > v_user_wall_now::date
        and occurrence.scheduled_occurrence_date <> p_scheduled_occurrence_date
        and occurrence.status in ('confirmed', 'completed_no_transaction'));
  if p_paid_date > v_user_wall_now::date and not v_is_next_preconfirmation then
    raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE';
  end if;
  if public.recurring_occurrence_confirmation_opens_at_v1(v_terms.recurrence_rule, p_scheduled_occurrence_date) > v_user_wall_now
    and not v_is_next_preconfirmation then
    raise exception 'OCCURRENCE_NOT_DUE';
  end if;

  if v_template.provider_fields ->> 'source' = 'plaid_recurring_template' then
    perform public.reconcile_bank_recurring_occurrences_v1(v_template.user_id, array[p_recurring_id], null);
  end if;
  v_fingerprint := md5(jsonb_build_object('paid_date', p_paid_date, 'amount_cents', p_amount_cents,
    'account_id', p_account_id, 'merchant', nullif(btrim(p_merchant), ''), 'description', coalesce(p_description, ''),
    'payer_user_id', p_payer_user_id, 'custom_splits', coalesce(p_custom_splits, 'null'::jsonb))::text);
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if found and v_occurrence.status = 'confirmed' then
    if v_occurrence.request_fingerprint = v_fingerprint or v_occurrence.confirmation_source = 'system' then
      select * into strict v_actual from public.expenses where id = v_occurrence.actual_transaction_id;
      return jsonb_build_object('duplicate', true, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
    end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  if found and v_occurrence.status = 'completed_no_transaction' then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;

  if public.recurring_slot_is_historical_v1(v_template, p_scheduled_occurrence_date) then
    if p_update_future_amount then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
    if p_expected_terms is not null then
      if (p_expected_terms ->> 'amount_cents')::bigint is distinct from v_terms.amount_cents
        or upper(p_expected_terms ->> 'currency') is distinct from upper(v_terms.currency)
        or nullif(p_expected_terms ->> 'account_id', '')::uuid is distinct from v_terms.account_id then
        raise exception 'OCCURRENCE_HISTORICAL_TERMS_CHANGED';
      end if;
    elsif p_amount_cents is distinct from v_terms.amount_cents or p_account_id is distinct from v_terms.account_id then
      -- An older client shows current template terms for this historical slot.
      raise exception 'OCCURRENCE_HISTORICAL_TERMS_REQUIRED';
    end if;
  end if;

  if p_account_id is not null then
    select * into v_account from public.accounts where id = p_account_id for key share;
    if not found or v_account.is_archived or upper(v_account.currency) <> upper(v_terms.currency)
      or (v_template.household_id is null and (v_account.user_id is distinct from p_actor_user_id or v_account.household_id is not null))
      or (v_template.household_id is not null and v_account.household_id is distinct from v_template.household_id) then
      raise exception 'OCCURRENCE_ACCOUNT_SCOPE_MISMATCH';
    end if;
  end if;

  -- An undone payment keeps its row as a tombstone. It no longer represents
  -- the slot, so it gives up the slot key the new payment is recorded under.
  update public.expenses
  set idempotency_key = null
  where parent_recurring_id = p_recurring_id
    and scheduled_occurrence_date = p_scheduled_occurrence_date
    and deleted_at is not null
    and idempotency_key = 'recurring-occurrence:v1:' || p_recurring_id::text || ':' || p_scheduled_occurrence_date::text;

  insert into public.expenses
  select (jsonb_populate_record(null::public.expenses,
    (to_jsonb(v_terms) - 'id' - 'idempotency_key' - 'wallet_capture_idempotency_key' - 'wallet_capture_id'
      - 'import_request_key') ||
    jsonb_build_object('id', coalesce(p_client_record_id, gen_random_uuid()), 'date', p_paid_date,
      'amount_cents', p_amount_cents, 'merchant', nullif(btrim(p_merchant), ''), 'raw_text', coalesce(p_description, ''),
      'is_recurring', false, 'recurrence_rule', null, 'parent_recurring_id', p_recurring_id,
      'scheduled_occurrence_date', p_scheduled_occurrence_date, 'recurring_confirmed_at', clock_timestamp(),
      'recurring_confirmation_source', 'user', 'account_id', p_account_id, 'split_group_id', null,
      'idempotency_key', 'recurring-occurrence:v1:' || p_recurring_id::text || ':' || p_scheduled_occurrence_date::text,
      'deleted_at', null, 'deleted_reason', null, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp(),
      'provider', null, 'bank_account_id', null, 'provider_transaction_id', null,
      'provider_pending_transaction_id', null, 'provider_posted_from_pending_transaction_id', null,
      'provider_pending', false, 'provider_fields', '{}'::jsonb, 'raw_provider_payload', null,
      'user_overrides', '{}'::jsonb))).*
  returning * into v_actual;

  insert into public.recurring_occurrences (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, actual_transaction_id,
    paid_date, amount_cents, currency, confirmed_at, confirmed_by_user_id, idempotency_key, request_fingerprint
  ) values (p_recurring_id, p_scheduled_occurrence_date, 'confirmed', 'user', v_actual.id,
    p_paid_date, p_amount_cents, upper(v_terms.currency), clock_timestamp(), p_actor_user_id,
    nullif(btrim(p_idempotency_key), ''), v_fingerprint)
  on conflict (recurring_id, scheduled_occurrence_date) do update set
    status = excluded.status, confirmation_source = excluded.confirmation_source,
    actual_transaction_id = excluded.actual_transaction_id, paid_date = excluded.paid_date,
    amount_cents = excluded.amount_cents, currency = excluded.currency, confirmed_at = excluded.confirmed_at,
    confirmed_by_user_id = excluded.confirmed_by_user_id, idempotency_key = excluded.idempotency_key,
    request_fingerprint = excluded.request_fingerprint
  returning * into v_occurrence;

  -- Shared expense splits are created only for the materialized actual.
  if v_template.household_id is not null and coalesce(v_terms.type, 'expense') <> 'income' and p_custom_splits is not null then
    v_split_type := p_custom_splits ->> 'splitType';
    if v_split_type not in ('equal', 'amount', 'percentage', 'shares') then raise exception 'OCCURRENCE_INVALID_SPLIT'; end if;
    if not exists (select 1 from jsonb_array_elements(coalesce(p_custom_splits -> 'memberSplits', '[]'::jsonb))) then raise exception 'OCCURRENCE_INVALID_SPLIT'; end if;
    if exists (select 1 from jsonb_array_elements(p_custom_splits -> 'memberSplits') line(value)
      where not public.is_member_of_household(v_template.household_id, (line.value ->> 'userId')::uuid)) then
      raise exception 'OCCURRENCE_SPLIT_MEMBER_NOT_ACTIVE';
    end if;
    if v_split_type = 'amount' then
      select coalesce(jsonb_agg(jsonb_build_object('user_id', line.value ->> 'userId',
        'amount_cents', round((line.value ->> 'amount')::numeric * 100)::bigint)), '[]'::jsonb)
      into v_lines from jsonb_array_elements(p_custom_splits -> 'memberSplits') line(value);
      if (select coalesce(sum((line.value ->> 'amount_cents')::bigint), 0) from jsonb_array_elements(v_lines) line(value)) <> p_amount_cents then
        raise exception 'OCCURRENCE_SPLIT_TOTAL_MISMATCH';
      end if;
    else
      -- Equal/percentage/shares must be concretely allocated before settlement sees them.
      select count(*) into v_member_count from jsonb_array_elements(p_custom_splits -> 'memberSplits');
      if v_split_type = 'equal' then
        v_remainder := p_amount_cents % v_member_count;
        select jsonb_agg(jsonb_build_object('user_id', line.value ->> 'userId',
          'amount_cents', p_amount_cents / v_member_count + case when line.ordinality <= v_remainder then 1 else 0 end))
        into v_lines
        from jsonb_array_elements(p_custom_splits -> 'memberSplits') with ordinality line(value, ordinality);
      else
        raise exception 'OCCURRENCE_SPLIT_TYPE_REQUIRES_SERVER_ALLOCATION';
      end if;
    end if;
    v_split_group_id := gen_random_uuid();
    perform public.households_commit_expense_split_write_v3(p_actor_user_id, v_actual.id, v_split_group_id,
      v_template.household_id, coalesce(p_payer_user_id, p_actor_user_id), v_split_type, upper(v_terms.currency),
      p_amount_cents, coalesce(p_description, ''), v_lines,
      jsonb_build_object('household_id', v_template.household_id, 'currency', upper(v_terms.currency),
        'amount_cents', p_amount_cents, 'split_group_id', null, 'account_id', p_account_id), null, p_account_id);
    update public.expense_split_groups set recurring_occurrence_id = v_occurrence.id where id = v_split_group_id;
    update public.recurring_occurrences set split_group_id = v_split_group_id where id = v_occurrence.id returning * into v_occurrence;
  end if;

  v_rule := jsonb_set(v_template.recurrence_rule, '{excluded_dates}',
    (select jsonb_agg(value order by value) from (
      select jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) value
      union select p_scheduled_occurrence_date::text) dates), true);
  update public.expenses set recurrence_rule = v_rule,
    amount_cents = case when p_update_future_amount then p_amount_cents else amount_cents end
  where id = p_recurring_id;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date = p_scheduled_occurrence_date;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text
    and payload ->> 'occurrence_date' = p_scheduled_occurrence_date::text;
  return jsonb_build_object('duplicate', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual),
    'split_group_id', v_split_group_id);
end;
$$;

revoke all on function public.confirm_recurring_occurrence_v1(
  uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.confirm_recurring_occurrence_v1(
  uuid, uuid, date, date, bigint, uuid, text, text, jsonb, uuid, boolean, uuid, text, jsonb)
  to service_role;
