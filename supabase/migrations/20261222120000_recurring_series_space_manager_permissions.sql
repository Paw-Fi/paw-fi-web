-- Shared Spaces: only the member who created a recurring series, the Space
-- owner or a Space admin may stop, replace (change the schedule of), delete
-- or otherwise change the terms of another member's series (owner decision
-- 2026-12-22), the rule shared expenses already follow (20261217100000). That
-- includes a new future amount set while confirming or editing a payment
-- (p_update_future_amount): the whole request is refused, nothing is
-- recorded. A refused change raises or answers SPACE_ROLE_REQUIRED (Edge
-- answers the occurrence and lifecycle endpoints with
-- OCCURRENCE_SPACE_ROLE_REQUIRED, which installed apps treat as final). A
-- retry that writes nothing (a stopped series, an existing replacement, an
-- already recorded payment) succeeds before the role is checked.
--
-- Unchanged: recurring_occurrence_authorize_v1, so any member who may see the
-- series still confirms, skips, unconfirms and edits a due occurrence (its
-- own amount included) and completes a reminder.
-- save_recurring_occurrence_override_v1 confirms through
-- confirm_recurring_occurrence_v1. Template edits through update-expense and
-- direct expenses row writes already apply this rule (update-expense,
-- policies 20261212123500 and 20261217100000). associate_recurring_series
-- already requires the Space owner or an admin.
--
-- The five functions are copied from Production (2026-12-22); only their
-- authorization changes. No data changes.
-- Rollback: re-create delete_recurring_series_v1, stop_recurring_series_v1 and
-- replace_recurring_schedule_v1 from 20261210120000_recurring_lifecycle.sql,
-- confirm_recurring_occurrence_v1 from
-- 20261216140000_recurring_occurrence_undo_fixes.sql and
-- update_recurring_occurrence_v1 from
-- 20261212161000_recurring_occurrence_edit_can_unassign_wallet.sql, then drop
-- recurring_series_manage_authorize_v1.

begin;

-- recurring_occurrence_authorize_v1, plus the Space role for another member's
-- series. Locks the template row like the authorizer.
create or replace function public.recurring_series_manage_authorize_v1(
  p_recurring_id uuid,
  p_actor_user_id uuid
)
returns public.expenses
language plpgsql
security definer
set search_path to ''
as $function$
declare v_template public.expenses%rowtype;
begin
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  if v_template.household_id is not null and v_template.user_id is distinct from p_actor_user_id
    and not public.is_admin_or_owner_of_household(v_template.household_id, p_actor_user_id) then
    raise exception 'SPACE_ROLE_REQUIRED';
  end if;
  return v_template;
end;
$function$;

revoke all on function public.recurring_series_manage_authorize_v1(uuid, uuid) from public, anon, authenticated;
grant execute on function public.recurring_series_manage_authorize_v1(uuid, uuid) to service_role;

CREATE OR REPLACE FUNCTION public.delete_recurring_series_v1(p_actor_user_id uuid, p_recurring_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
begin
  if v_role <> 'service_role' then raise exception 'RECURRING_DELETE_UNAUTHORIZED'; end if;
  select * into v_template from public.expenses
  where id = p_recurring_id and deleted_at is null and is_recurring is true and recurrence_rule is not null
  for update;
  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Recurring template not found');
  end if;
  if (v_template.household_id is null and v_template.user_id is distinct from p_actor_user_id)
    or (v_template.household_id is not null and (
      not public.is_member_of_household(v_template.household_id, p_actor_user_id)
      or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text <> 'full'))) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'Not authorized to delete this recurring template');
  end if;
  -- Another member's series: its creator, the Space owner or a Space admin.
  if v_template.household_id is not null and v_template.user_id is distinct from p_actor_user_id
    and not public.is_admin_or_owner_of_household(v_template.household_id, p_actor_user_id) then
    return jsonb_build_object('success', false, 'code', 'SPACE_ROLE_REQUIRED',
      'error', 'Only the person who added this recurring payment, the Space owner or a Space admin can change it');
  end if;
  if not public.recurring_series_is_provider_managed_v1(v_template)
    and public.recurring_series_has_history_v1(v_template) then
    return jsonb_build_object('success', false, 'code', 'RECURRING_HAS_HISTORY',
      'error', 'A recurring series with history cannot be deleted. Stop it instead.');
  end if;

  delete from public.recurring_transaction_reminders_sent where expense_id = p_recurring_id;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false and payload ->> 'expense_id' = p_recurring_id::text;
  update public.expenses
  set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted', updated_at = clock_timestamp()
  where id = p_recurring_id;
  return jsonb_build_object('success', true, 'deleted', true, 'deletedOccurrenceTransactionCount', 0);
end;
$function$;

CREATE OR REPLACE FUNCTION public.stop_recurring_series_v1(p_actor_user_id uuid, p_recurring_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_template public.expenses%rowtype;
  v_rule jsonb;
  v_end date;
  v_anchor date;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  v_rule := v_template.recurrence_rule;
  if v_rule is null or public.recurring_series_is_provider_managed_v1(v_template) then
    raise exception 'OCCURRENCE_STOP_NOT_ELIGIBLE';
  end if;
  -- Already stopped: a retry after a lost reply writes nothing and succeeds.
  if v_rule ? 'stopped_at' then
    return jsonb_build_object('stopped', true, 'recurrence_rule', v_rule, 'updated_at', v_template.updated_at);
  end if;
  perform public.recurring_series_manage_authorize_v1(p_recurring_id, p_actor_user_id);

  v_anchor := nullif(v_rule ->> 'anchor_date', '')::date;
  v_end := coalesce(public.recurring_retained_through_v1(v_template), v_anchor - 1,
    public.recurring_owner_due_cutoff_v1(v_template.user_id, v_rule));
  v_end := least(v_end, nullif(v_rule ->> 'end_date', '')::date);

  perform set_config('moneko.recurring_series_writer', p_recurring_id::text, true);
  update public.expenses
  set recurrence_rule = v_rule || jsonb_build_object('end_date', v_end, 'stopped_at', clock_timestamp()),
      updated_at = clock_timestamp()
  where id = p_recurring_id
  returning * into v_template;
  perform set_config('moneko.recurring_series_writer', '', true);

  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text and payload ->> 'occurrence_date' > v_end::text;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date > v_end;

  return jsonb_build_object('stopped', true, 'recurrence_rule', v_template.recurrence_rule,
    'updated_at', v_template.updated_at);
end;
$function$;

CREATE OR REPLACE FUNCTION public.replace_recurring_schedule_v1(p_actor_user_id uuid, p_recurring_id uuid, p_replacement_id uuid, p_start_date date, p_frequency text, p_interval integer, p_occurrence_count integer DEFAULT NULL::integer, p_expected_remaining_count integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_old public.expenses%rowtype;
  v_new public.expenses%rowtype;
  v_rule jsonb;
  v_budget record;
  v_count integer;
  v_end date;
  v_old_end date;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_replacement_id is null or p_start_date is null or p_start_date > date '9999-12-31'
    or p_frequency is null or p_frequency not in ('daily', 'weekly', 'biweekly', 'monthly', 'yearly')
    or p_interval is null or p_interval < 1 or p_interval > 1000
    or p_occurrence_count < 1 or p_occurrence_count > 10000 or p_expected_remaining_count < 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;

  v_old := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  select * into v_new from public.expenses where id = p_replacement_id;
  if found then
    -- The same replacement exists: a retry after a lost reply writes nothing
    -- and succeeds.
    if v_new.recurrence_rule ->> 'replaces_series_id' = p_recurring_id::text and v_new.deleted_at is null then
      return jsonb_build_object('replaced_series_id', p_recurring_id, 'replacement_series_id', v_new.id,
        'replacement_occurrence_count', (v_new.recurrence_rule ->> 'occurrence_count')::integer,
        'replacement_end_date', v_new.recurrence_rule ->> 'end_date', 'duplicate', true);
    end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  perform public.recurring_series_manage_authorize_v1(p_recurring_id, p_actor_user_id);

  v_rule := v_old.recurrence_rule;
  if v_rule is null or v_rule ? 'stopped_at' or v_old.split_group_id is not null
    or public.recurring_series_is_provider_managed_v1(v_old)
    or (v_rule -> 'is_reminder' is distinct from 'true'::jsonb and v_old.amount_cents <= 0) then
    raise exception 'OCCURRENCE_REPLACEMENT_NOT_ELIGIBLE';
  end if;

  select * into v_budget from public.recurring_replacement_budget_v1(v_old);
  if p_start_date < v_budget.first_start_date then
    raise exception 'OCCURRENCE_REPLACEMENT_START_CONFLICT';
  end if;
  if v_rule ? 'occurrence_count' then
    if p_occurrence_count is null and p_expected_remaining_count is not null
      and p_expected_remaining_count <> v_budget.remaining_count then
      raise exception 'OCCURRENCE_REPLACEMENT_COUNT_CHANGED';
    end if;
    v_count := coalesce(p_occurrence_count, v_budget.remaining_count);
    if v_count < 1 then raise exception 'OCCURRENCE_REPLACEMENT_COUNT_REQUIRED'; end if;
  else
    if p_occurrence_count is not null or p_expected_remaining_count is not null then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end if;
    v_end := nullif(v_rule ->> 'end_date', '')::date;
    if p_start_date > v_end then raise exception 'OCCURRENCE_REPLACEMENT_START_CONFLICT'; end if;
  end if;

  v_old_end := least(coalesce(v_budget.retained_through,
    nullif(v_rule ->> 'anchor_date', '')::date - 1), nullif(v_rule ->> 'end_date', '')::date);
  perform set_config('moneko.recurring_series_writer', p_recurring_id::text, true);
  update public.expenses
  set recurrence_rule = v_rule || jsonb_build_object('end_date', v_old_end, 'stopped_at', clock_timestamp()),
      updated_at = clock_timestamp()
  where id = p_recurring_id;

  perform set_config('moneko.recurring_series_writer', p_replacement_id::text, true);
  insert into public.expenses
  select (jsonb_populate_record(null::public.expenses,
    (to_jsonb(v_old) - 'idempotency_key' - 'wallet_capture_idempotency_key' - 'wallet_capture_id'
      - 'import_request_key') || jsonb_build_object(
      'id', p_replacement_id, 'date', p_start_date,
      'recurrence_rule', (v_rule - 'excluded_dates' - 'end_date' - 'occurrence_count' - 'stopped_at'
          - 'has_dated_terms' - 'effective_terms' - 'provider_hint')
        || jsonb_build_object('anchor_date', p_start_date, 'frequency', p_frequency,
          'interval', p_interval, 'replaces_series_id', p_recurring_id)
        || case when v_count is not null then jsonb_build_object('occurrence_count', v_count)
             when v_end is not null then jsonb_build_object('end_date', v_end)
             else '{}'::jsonb end,
      'idempotency_key', null, 'parent_recurring_id', null, 'scheduled_occurrence_date', null,
      'split_group_id', null, 'recurring_confirmed_at', null, 'recurring_confirmation_source', null,
      'deleted_at', null, 'deleted_reason', null,
      'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*
  returning * into v_new;
  perform set_config('moneko.recurring_series_writer', '', true);

  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text and payload ->> 'occurrence_date' > v_old_end::text;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date > v_old_end;

  return jsonb_build_object('replaced_series_id', p_recurring_id, 'replacement_series_id', v_new.id,
    'replaced_end_date', v_old_end, 'remaining_occurrence_count', v_budget.remaining_count,
    'replacement_occurrence_count', v_count, 'replacement_end_date', v_new.recurrence_rule ->> 'end_date',
    'duplicate', false);
end;
$function$;

CREATE OR REPLACE FUNCTION public.confirm_recurring_occurrence_v1(p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date, p_amount_cents bigint, p_account_id uuid, p_merchant text, p_description text, p_custom_splits jsonb DEFAULT NULL::jsonb, p_payer_user_id uuid DEFAULT NULL::uuid, p_update_future_amount boolean DEFAULT false, p_client_record_id uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_terms jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  -- A new future amount changes the series' terms: only its creator, the
  -- Space owner or a Space admin (any member may record the payment itself).
  if p_update_future_amount then
    perform public.recurring_series_manage_authorize_v1(p_recurring_id, p_actor_user_id);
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
$function$;

CREATE OR REPLACE FUNCTION public.update_recurring_occurrence_v1(p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date DEFAULT NULL::date, p_amount_cents bigint DEFAULT NULL::bigint, p_account_id uuid DEFAULT NULL::uuid, p_merchant text DEFAULT NULL::text, p_description text DEFAULT NULL::text, p_update_future_amount boolean DEFAULT false, p_clear_account boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
  v_account record;
  v_locked boolean;
  v_paid_date date;
  v_amount_cents bigint;
  v_account_id uuid;
  v_financial_change boolean;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  if p_clear_account and p_account_id is not null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  -- A new future amount changes the series' terms: only its creator, the
  -- Space owner or a Space admin (any member may record the payment itself).
  if p_update_future_amount then
    perform public.recurring_series_manage_authorize_v1(p_recurring_id, p_actor_user_id);
  end if;
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if not found or v_occurrence.status <> 'confirmed' then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
  if p_update_future_amount and (v_template.recurrence_rule -> 'is_reminder' = 'true'::jsonb
    or public.recurring_slot_is_historical_v1(v_template, p_scheduled_occurrence_date)) then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  select * into strict v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  v_locked := public.recurring_occurrence_has_settlement_activity_v1(v_actual.id, v_occurrence.split_group_id);
  v_paid_date := coalesce(p_paid_date, v_actual.date);
  v_amount_cents := coalesce(p_amount_cents, v_actual.amount_cents);
  v_account_id := case when p_clear_account then null else coalesce(p_account_id, v_actual.account_id) end;
  v_financial_change := v_paid_date is distinct from v_actual.date
    or v_amount_cents is distinct from v_actual.amount_cents
    or v_account_id is distinct from v_actual.account_id
    or (p_merchant is not null and nullif(btrim(p_merchant), '') is distinct from v_actual.merchant);
  if v_locked and v_financial_change then raise exception 'OCCURRENCE_SETTLEMENT_LOCKED'; end if;
  if v_locked then
    update public.expenses set raw_text = coalesce(p_description, raw_text) where id = v_actual.id returning * into v_actual;
    return jsonb_build_object('locked', true, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
  end if;
  if v_paid_date > current_date then raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE'; end if;
  if v_amount_cents <= 0 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  if p_merchant is not null and char_length(btrim(p_merchant)) > 255 then raise exception 'OCCURRENCE_INVALID_MERCHANT'; end if;
  if v_account_id is not null then
    select * into v_account from public.accounts where id = v_account_id for key share;
    if not found or v_account.is_archived or upper(v_account.currency) <> upper(v_actual.currency)
      or (v_template.household_id is null and (v_account.user_id is distinct from p_actor_user_id or v_account.household_id is not null))
      or (v_template.household_id is not null and v_account.household_id is distinct from v_template.household_id) then
      raise exception 'OCCURRENCE_ACCOUNT_SCOPE_MISMATCH';
    end if;
  end if;
  if v_occurrence.split_group_id is not null and v_amount_cents is distinct from v_actual.amount_cents then
    raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
  end if;
  update public.expenses set date = v_paid_date, amount_cents = v_amount_cents, account_id = v_account_id,
    merchant = case when p_merchant is null then merchant else nullif(btrim(p_merchant), '') end,
    raw_text = coalesce(p_description, raw_text)
  where id = v_actual.id returning * into v_actual;
  update public.recurring_occurrences set paid_date = v_paid_date, amount_cents = v_amount_cents
  where id = v_occurrence.id returning * into v_occurrence;
  if p_update_future_amount then update public.expenses set amount_cents = v_amount_cents where id = v_template.id; end if;
  return jsonb_build_object('locked', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
end;
$function$;

commit;
