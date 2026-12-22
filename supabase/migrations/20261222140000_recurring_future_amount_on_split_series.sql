-- A new future amount on a split Shared Space series failed with 503 for
-- every caller, and installed apps kept retrying it. Since 20261217142000 a
-- Space series template is linked to its split group
-- (expenses.split_group_id), and confirm_recurring_occurrence_v1 and
-- update_recurring_occurrence_v1 wrote the template's amount_cents directly.
-- households_guard_expense_split_parent_v3 refuses that outside an atomic
-- split write (settlement_split_parent_requires_atomic_write).
--
-- A future amount now changes a split template exactly as the series editor
-- does when only the amount changes (update-expense,
-- buildPreservedHistoricalSplitRecords, committed through
-- households_commit_recurring_template_split_v1): the same group, payer,
-- participants, split type, percentages and shares; the lines are re-allocated
-- to the new total by weight (equal: 1 each; percentage: its percentage;
-- shares: its shares; custom amounts: the current line amounts; a
-- non-positive percentage or share falls back to the line amount), whole
-- cents by largest remainder, ties in line order (created_at, user_id), the
-- order update-expense now sorts the stored lines in too. Mobile sends no
-- re-split for an amount-only edit and Desktop sends no split, so every
-- client gets this rule.
--
-- Where the editor has no successful outcome (a settled line, lines that do
-- not add up to the group total, a group of another Space or currency, a
-- payer who left the Space, an unlinked template group that payments use),
-- the whole request is refused with OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED
-- (400, final for installed apps) and nothing is written. So is any refusal
-- the split write raises itself (settlement_split_*,
-- recurring_template_split_*) except its *_retry messages; those and lock,
-- deadlock and serialization failures stay retryable (503).
--
-- Both functions now take the Space lock before the template row, in the
-- order every split writer uses, so a concurrent series edit cannot deadlock
-- with a future amount or a confirmed payment's own split. A series moved to
-- or from a Space between the two is retried (503). Writers that lock the
-- template row before the Space (unconfirm, series delete, plain template
-- updates) can still deadlock with these; PostgreSQL aborts one side (40P01),
-- which is answered with a retryable 503 (accepted, 2026-12-22).
--
-- Unsplit series, the paid occurrence's own amount and the role rule of
-- 20261222120000 (recurring_series_manage_authorize_v1) are unchanged; both
-- functions are copied from 20261222120000 with only the Space lock and the
-- template amount write changed.
-- Rollback: re-create confirm_recurring_occurrence_v1 and
-- update_recurring_occurrence_v1 from 20261222120000 and drop
-- recurring_template_split_future_amount_v1(uuid, uuid, bigint).

set lock_timeout = '10s';

create or replace function public.recurring_template_split_future_amount_v1(
  p_actor_user_id uuid,
  p_recurring_id uuid,
  p_amount_cents bigint
)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_template public.expenses%rowtype;
  v_group public.expense_split_groups%rowtype;
  v_line_count integer;
  v_line_total numeric;
  v_weight_total numeric;
  v_invalid boolean;
  v_payer_listed boolean;
  v_lines jsonb;
begin
  -- The caller holds this row lock (recurring_occurrence_authorize_v1).
  select * into v_template from public.expenses
  where id = p_recurring_id and deleted_at is null for update;
  if not found or v_template.split_group_id is null or v_template.household_id is null
    or p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  if p_amount_cents = v_template.amount_cents then
    return;
  end if;

  select * into v_group from public.expense_split_groups where id = v_template.split_group_id;
  if not found or v_group.expense_id is distinct from v_template.id
    or v_group.household_id is distinct from v_template.household_id
    or upper(v_group.currency) is distinct from upper(v_template.currency)
    -- households_commit_recurring_template_split_v1 requires a current payer
    -- and refuses an unlinked template group that payments use.
    or not exists (select 1 from public.household_members member
      where member.household_id = v_group.household_id and member.user_id = v_group.payer_user_id)
    or exists (select 1 from public.expense_split_groups stale
      where stale.expense_id = v_template.id and stale.id <> v_group.id and stale.is_recurring_template
        and (public.recurring_occurrence_has_settlement_activity_v1(v_template.id, stale.id)
          or exists (select 1 from public.recurring_occurrences occurrence where occurrence.split_group_id = stale.id)
          or exists (select 1 from public.expenses other where other.split_group_id = stale.id))) then
    raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
  end if;

  select count(*), coalesce(sum(line.amount_cents), 0),
    coalesce(sum(case v_group.split_type::text
      when 'equal' then 1::numeric
      when 'percentage' then case when coalesce(line.percentage, 0) > 0 then line.percentage else line.amount_cents end
      when 'shares' then case when coalesce(line.shares, 0) > 0 then line.shares else line.amount_cents end
      else line.amount_cents end), 0),
    coalesce(bool_or(line.is_settled is true or line.amount_cents is null or line.amount_cents < 0), false),
    coalesce(bool_or(line.user_id = v_group.payer_user_id), false)
  into v_line_count, v_line_total, v_weight_total, v_invalid, v_payer_listed
  from public.expense_split_lines line where line.split_group_id = v_group.id;
  if v_line_count = 0 or v_invalid or not v_payer_listed
    or v_line_total <> v_group.total_amount_cents or v_weight_total <= 0 then
    raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
  end if;

  with weighted as (
    select line.user_id, line.percentage, line.shares,
      row_number() over (order by line.created_at, line.user_id) as line_order,
      greatest(0, case v_group.split_type::text
        when 'equal' then 1::numeric
        when 'percentage' then case when coalesce(line.percentage, 0) > 0 then line.percentage else line.amount_cents end
        when 'shares' then case when coalesce(line.shares, 0) > 0 then line.shares else line.amount_cents end
        else line.amount_cents end) as weight
    from public.expense_split_lines line where line.split_group_id = v_group.id
  ), shares_of_total as (
    select weighted.*, p_amount_cents * weight / sum(weight) over () as exact
    from weighted
  ), floored as (
    select shares_of_total.*, floor(exact) as base,
      p_amount_cents - sum(floor(exact)) over () as remainder,
      row_number() over (order by exact - floor(exact) desc, line_order) as remainder_rank
    from shares_of_total
  )
  select jsonb_agg(jsonb_build_object(
      'user_id', floored.user_id,
      'amount_cents', (floored.base
        + case when floored.remainder_rank <= floored.remainder then 1 else 0 end)::bigint,
      'percentage', case when v_group.split_type::text = 'percentage' then coalesce(floored.percentage, 0) end,
      'shares', case when v_group.split_type::text = 'shares' and coalesce(floored.shares, 0) > 0
        then trunc(floored.shares)::integer end)
    order by floored.line_order)
  into v_lines
  from floored;

  begin
    perform public.households_commit_recurring_template_split_v1(
      p_actor_user_id, v_template.id, v_group.id, v_group.household_id,
      v_group.payer_user_id, v_group.split_type::text, upper(v_template.currency),
      p_amount_cents, v_group.description, v_lines,
      jsonb_build_object('amount_cents', v_template.amount_cents, 'currency', v_template.currency),
      null, '{}'::jsonb);
  exception when raise_exception then
    -- A refusal of the split write itself (the RPC or the split triggers) is
    -- final, as in the series editor. Its *_retry messages (a concurrent
    -- change, e.g. settlement_split_parent_changed_retry) stay retryable, as
    -- do lock, deadlock and serialization failures (their own SQLSTATE).
    if (starts_with(sqlerrm, 'settlement_split_') or starts_with(sqlerrm, 'recurring_template_split_'))
      and right(sqlerrm, length('_retry')) <> '_retry'
    then
      raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
    end if;
    raise;
  end;
end;
$function$;

revoke all on function public.recurring_template_split_future_amount_v1(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.recurring_template_split_future_amount_v1(uuid, uuid, bigint) to service_role;

CREATE OR REPLACE FUNCTION public.confirm_recurring_occurrence_v1(p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date, p_amount_cents bigint, p_account_id uuid, p_merchant text, p_description text, p_custom_splits jsonb DEFAULT NULL::jsonb, p_payer_user_id uuid DEFAULT NULL::uuid, p_update_future_amount boolean DEFAULT false, p_client_record_id uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_terms jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_household_id uuid;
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

  -- Split writes take the Space lock before the template row
  -- (households_commit_recurring_template_split_v1,
  -- households_commit_expense_split_write_v3); so does this command, so a
  -- concurrent series edit cannot deadlock with it.
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  select * into v_template from public.expenses where id = p_recurring_id and deleted_at is null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  -- Moved to or from a Space meanwhile: retried with its current Space.
  if v_template.household_id is distinct from v_household_id then
    raise exception 'recurring_series_scope_changed_retry';
  end if;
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
    amount_cents = case when p_update_future_amount and v_template.split_group_id is null
      then p_amount_cents else amount_cents end
  where id = p_recurring_id;
  -- A split Space template: its split owns the amount (as in the series editor).
  if p_update_future_amount and v_template.split_group_id is not null then
    perform public.recurring_template_split_future_amount_v1(p_actor_user_id, p_recurring_id, p_amount_cents);
  end if;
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
  v_household_id uuid;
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
  -- Split writes take the Space lock before the template row
  -- (households_commit_recurring_template_split_v1,
  -- households_commit_expense_split_write_v3); so does this command, so a
  -- concurrent series edit cannot deadlock with it.
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  v_template := public.recurring_occurrence_authorize_v1(p_recurring_id, p_actor_user_id);
  -- Moved to or from a Space meanwhile: retried with its current Space.
  if v_template.household_id is distinct from v_household_id then
    raise exception 'recurring_series_scope_changed_retry';
  end if;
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
  if p_update_future_amount then
    if v_template.split_group_id is null then
      update public.expenses set amount_cents = v_amount_cents where id = v_template.id;
    else
      -- A split Space template: its split owns the amount (as in the series editor).
      perform public.recurring_template_split_future_amount_v1(p_actor_user_id, v_template.id, v_amount_cents);
    end if;
  end if;
  return jsonb_build_object('locked', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
end;
$function$;
