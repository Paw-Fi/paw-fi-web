-- Archiving a wallet keeps its history, and an ordinary transaction in it can
-- still be corrected (ensure_expense_account_id lets an unchanged archived
-- wallet pass). Two writers refused every edit instead:
--   households_commit_expense_split_write_v3: a new amount, payer or shares of
--   a shared expense failed with "target account is not available", which
--   update-expense answered with 500, and clients retry a 500 for ever;
--   update_recurring_occurrence_v1: any edit of an unsettled confirmed payment
--   was refused with OCCURRENCE_ACCOUNT_SCOPE_MISMATCH.
-- Both now keep the wallet the row already has. Binding a row to an archived
-- wallet it was not in stays refused.
--
-- Each definition is the latest one with only that change:
--   households_commit_expense_split_write_v3 from
--   20261222171000_split_edits_can_unassign_wallet.sql,
--   update_recurring_occurrence_v1 from
--   20261222165000_deleted_recurring_payment_is_unpaid.sql.
-- Signatures and grants are unchanged. No data is changed. Rollback: re-run the
-- two definitions from those files.

begin;

set local lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.households_commit_expense_split_write_v3(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_previous_split_group_id uuid DEFAULT NULL::uuid, p_target_account_id uuid DEFAULT NULL::uuid, p_clear_account boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_role text := coalesce(
    nullif((select auth.jwt() ->> 'role'), ''),
    nullif(current_setting('request.jwt.claim.role', true), ''),
    ''
  );
  v_expense public.expenses%rowtype;
  v_initial_expense_household_id uuid;
  v_previous_group public.expense_split_groups%rowtype;
  v_target_group public.expense_split_groups%rowtype;
  v_initial_previous_group_household_id uuid;
  v_initial_target_group_household_id uuid;
  v_had_previous_group boolean := false;
  v_had_target_group boolean := false;
  v_preserve_historical_participants boolean := false;
  v_source_is_portfolio boolean := false;
  v_target_is_portfolio boolean := false;
  v_target_account public.accounts%rowtype;
  v_target_account_id uuid;
  v_effective_previous_group_id uuid;
  v_household_id uuid;
  v_line_count integer;
  v_distinct_user_count integer;
  v_line_total bigint;
  v_completed_at timestamptz;
  v_lines jsonb;
begin
  if v_role <> 'service_role' then
    raise exception 'households_commit_expense_split_write_v3: service role required';
  end if;
  if p_actor_user_id is null then
    raise exception 'households_commit_expense_split_write_v3: actor is required';
  end if;
  if p_expense_id is null or p_split_group_id is null or p_household_id is null then
    raise exception 'households_commit_expense_split_write_v3: identifiers are required';
  end if;
  if p_payer_user_id is null then
    raise exception 'households_commit_expense_split_write_v3: payer is required';
  end if;
  if p_total_amount_cents is null or p_total_amount_cents <= 0 then
    raise exception 'households_commit_expense_split_write_v3: amount must be positive';
  end if;
  if p_split_type not in ('equal', 'amount', 'percentage', 'shares') then
    raise exception 'households_commit_expense_split_write_v3: invalid split type';
  end if;
  if p_currency is null or upper(btrim(p_currency)) !~ '^[A-Z]{3}$' then
    raise exception 'households_commit_expense_split_write_v3: invalid currency';
  end if;
  if p_clear_account and p_target_account_id is not null then
    raise exception 'households_commit_expense_split_write_v3: a wallet cannot be set and cleared at once';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'households_commit_expense_split_write_v3: lines must be an array';
  end if;
  if p_expected_parent is null
    or jsonb_typeof(p_expected_parent) <> 'object'
    or not p_expected_parent ?& array[
      'household_id',
      'currency',
      'amount_cents',
      'split_group_id',
      'account_id'
    ]
  then
    raise exception 'households_commit_expense_split_write_v3: expected parent snapshot is required';
  end if;

  select expense.household_id
  into v_initial_expense_household_id
  from public.expenses expense
  where expense.id = p_expense_id
    and expense.deleted_at is null;
  if not found then
    raise exception 'settlement_split_group_expense_not_found';
  end if;

  if p_previous_split_group_id is not null then
    select split_group.*
    into v_previous_group
    from public.expense_split_groups split_group
    where split_group.id = p_previous_split_group_id;
    v_had_previous_group := found;
    if not v_had_previous_group then
      raise exception 'settlement_previous_split_group_not_found';
    end if;
    if v_previous_group.expense_id is distinct from p_expense_id then
      raise exception 'settlement_previous_split_group_expense_mismatch';
    end if;
    v_initial_previous_group_household_id := v_previous_group.household_id;
  end if;

  select split_group.*
  into v_target_group
  from public.expense_split_groups split_group
  where split_group.id = p_split_group_id;
  v_had_target_group := found;
  if v_had_target_group then
    if v_target_group.expense_id is distinct from p_expense_id then
      raise exception 'settlement_split_group_expense_mismatch';
    end if;
    v_initial_target_group_household_id := v_target_group.household_id;
  end if;

  for v_household_id in
    select affected.household_id
    from (
      values
        (v_initial_expense_household_id),
        (p_household_id),
        (v_initial_previous_group_household_id),
        (v_initial_target_group_household_id)
    ) affected(household_id)
    where affected.household_id is not null
    group by affected.household_id
    order by affected.household_id::text
  loop
    perform pg_advisory_xact_lock(
      hashtextextended('household:' || v_household_id::text, 0)
    );
  end loop;

  select expense.*
  into v_expense
  from public.expenses expense
  where expense.id = p_expense_id
    and expense.deleted_at is null
  for update;
  if not found then
    raise exception 'settlement_split_group_expense_not_found';
  end if;
  if v_expense.household_id is distinct from v_initial_expense_household_id then
    raise exception 'settlement_split_group_expense_changed_retry';
  end if;
  if coalesce(v_expense.type::text, 'expense') not in ('expense', 'income') then
    raise exception 'households_commit_expense_split_write_v3: transaction type cannot be split';
  end if;
  if coalesce(v_expense.household_id::text, '')
      is distinct from coalesce(p_expected_parent ->> 'household_id', '')
    or upper(coalesce(v_expense.currency, ''))
      is distinct from upper(coalesce(p_expected_parent ->> 'currency', ''))
    or v_expense.amount_cents
      is distinct from (p_expected_parent ->> 'amount_cents')::bigint
    or coalesce(v_expense.split_group_id::text, '')
      is distinct from coalesce(p_expected_parent ->> 'split_group_id', '')
    or coalesce(v_expense.account_id::text, '')
      is distinct from coalesce(p_expected_parent ->> 'account_id', '')
  then
    raise exception 'settlement_split_parent_changed_retry';
  end if;

  if p_previous_split_group_id is not null then
    select split_group.*
    into v_previous_group
    from public.expense_split_groups split_group
    where split_group.id = p_previous_split_group_id
    for update;
    if not found
      or v_previous_group.expense_id is distinct from p_expense_id
      or v_previous_group.household_id
        is distinct from v_initial_previous_group_household_id
    then
      raise exception 'settlement_previous_split_group_changed_retry';
    end if;
  end if;

  select split_group.*
  into v_target_group
  from public.expense_split_groups split_group
  where split_group.id = p_split_group_id
  for update;
  if found <> v_had_target_group
    or (
      found
      and (
        v_target_group.expense_id is distinct from p_expense_id
        or v_target_group.household_id
          is distinct from v_initial_target_group_household_id
      )
    )
  then
    raise exception 'settlement_target_split_group_changed_retry';
  end if;

  v_effective_previous_group_id := coalesce(
    p_previous_split_group_id,
    v_expense.split_group_id
  );

  if v_expense.household_id is null then
    if v_expense.user_id is distinct from p_actor_user_id
      and not exists (
        select 1
        from public.user_contacts contact
        where contact.id = v_expense.contact_id
          and contact.user_id = p_actor_user_id
      )
    then
      raise exception 'households_commit_expense_split_write_v3: actor does not own source expense';
    end if;
  else
    select coalesce(household.is_portfolio, false)
    into v_source_is_portfolio
    from public.households household
    where household.id = v_expense.household_id;

    if v_source_is_portfolio then
      if v_expense.user_id is distinct from p_actor_user_id then
        raise exception 'households_commit_expense_split_write_v3: actor does not own portfolio expense';
      end if;
    elsif not public.is_member_of_household(
      v_expense.household_id,
      p_actor_user_id
    ) then
      raise exception 'households_commit_expense_split_write_v3: actor not member of source household';
    end if;
  end if;

  select coalesce(household.is_portfolio, false)
  into v_target_is_portfolio
  from public.households household
  where household.id = p_household_id;
  if not found then
    raise exception 'households_commit_expense_split_write_v3: target household not found';
  end if;
  if v_target_is_portfolio then
    raise exception 'households_commit_expense_split_write_v3: portfolio households cannot have settlement splits';
  end if;

  if not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'households_commit_expense_split_write_v3: actor not member of household';
  end if;
  if v_previous_group.household_id is not null
    and v_previous_group.household_id <> p_household_id
    and not public.is_member_of_household(
      v_previous_group.household_id,
      p_actor_user_id
    )
  then
    raise exception 'households_commit_expense_split_write_v3: actor not member of previous household';
  end if;

  -- The wallet after the write: none when the caller clears it, the one named,
  -- or the current one when the caller names none and it can still hold the
  -- expense (same Space and currency).
  v_target_account_id := case
    when p_clear_account then null
    when v_expense.household_id is not distinct from p_household_id
      and upper(v_expense.currency) = upper(btrim(p_currency))
      then coalesce(p_target_account_id, v_expense.account_id)
    else p_target_account_id
  end;
  if v_target_account_id is not null then
    select account.*
    into v_target_account
    from public.accounts account
    where account.id = v_target_account_id
    for share;

    -- An archived wallet takes no new rows, but keeps the ones it has.
    if not found or (v_target_account.is_archived
      and v_target_account_id is distinct from v_expense.account_id) then
      raise exception 'households_commit_expense_split_write_v3: target account is not available';
    end if;
    if v_target_account.household_id is distinct from p_household_id then
      raise exception 'households_commit_expense_split_write_v3: target account is outside household scope';
    end if;
    if upper(v_target_account.currency) is distinct from upper(btrim(p_currency)) then
      raise exception 'households_commit_expense_split_write_v3: target account currency mismatch';
    end if;
  end if;

  -- Structural parent fields participate in the same transaction as the
  -- group/line replacement.  The wrapper below applies non-structural expense
  -- edits only after this commit succeeds, within the same RPC transaction.
  perform set_config(
    'moneko.settlement_split_write_expense_id',
    p_expense_id::text,
    true
  );
  update public.expenses expense
  set household_id = p_household_id,
      currency = upper(btrim(p_currency)),
      amount_cents = p_total_amount_cents,
      account_id = v_target_account_id
  where expense.id = p_expense_id
  returning expense.* into v_expense;

  -- Keep the transaction-local authorization marker active through the group
  -- and line replacement.  Their guards reject direct rewrites of finalized
  -- history but permit this service-only atomic RPC.

  select
    count(*)::integer,
    count(distinct line.user_id)::integer,
    coalesce(sum(line.amount_cents), 0)::bigint
  into v_line_count, v_distinct_user_count, v_line_total
  from jsonb_to_recordset(p_lines) as line(
    user_id uuid,
    amount_cents bigint,
    percentage numeric,
    shares integer
  );

  if v_line_count = 0
    or v_distinct_user_count <> v_line_count
    or v_line_total <> p_total_amount_cents
    or exists (
      select 1
      from jsonb_to_recordset(p_lines) as line(
        user_id uuid,
        amount_cents bigint,
        percentage numeric,
        shares integer
      )
      where line.user_id is null
        or line.amount_cents is null
        or line.amount_cents < 0
    )
  then
    raise exception 'settlement_data_incomplete_split_group';
  end if;

  -- An implicit edit of the exact reciprocal group may retain its historical
  -- participants and unchanged historical payer after household membership
  -- drift.  Any group, payer, or participant-set change is an explicit
  -- re-split for database purposes and must use today's complete membership.
  v_preserve_historical_participants :=
    v_had_target_group
    and v_expense.split_group_id = p_split_group_id
    and v_effective_previous_group_id = p_split_group_id
    and v_target_group.household_id = p_household_id
    and v_target_group.payer_user_id = p_payer_user_id
    and exists (
      select 1
      from public.household_settlement_finalized_split_groups finalized
      where finalized.split_group_id = p_split_group_id
    )
    and not exists (
      select split_line.user_id
      from public.expense_split_lines split_line
      where split_line.split_group_id = p_split_group_id
      except
      select line.user_id
      from jsonb_to_recordset(p_lines) as line(user_id uuid)
    )
    and not exists (
      select line.user_id
      from jsonb_to_recordset(p_lines) as line(user_id uuid)
      except
      select split_line.user_id
      from public.expense_split_lines split_line
      where split_line.split_group_id = p_split_group_id
    );

  if not v_preserve_historical_participants
    and not public.is_member_of_household(
      p_household_id,
      p_payer_user_id
    )
  then
    raise exception 'settlement_split_group_payer_not_member';
  end if;

  if not v_preserve_historical_participants then
    if exists (
      select membership.user_id
      from public.household_members membership
      where membership.household_id = p_household_id
      except
      select line.user_id
      from jsonb_to_recordset(p_lines) as line(user_id uuid)
    ) or exists (
      select line.user_id
      from jsonb_to_recordset(p_lines) as line(user_id uuid)
      except
      select membership.user_id
      from public.household_members membership
      where membership.household_id = p_household_id
    ) then
      raise exception 'settlement_split_group_member_set_mismatch';
    end if;
  end if;

  if p_split_type = 'percentage' and exists (
    select 1
    from (
      select
        bool_or(line.percentage is null) as has_null,
        coalesce(sum(line.percentage), 0) as total_percentage
      from jsonb_to_recordset(p_lines) as line(percentage numeric)
    ) validation
    where validation.has_null
      or abs(validation.total_percentage - 100) > 0.01
  ) then
    raise exception 'settlement_split_group_invalid_percentages';
  end if;
  if p_split_type = 'shares' and not exists (
    select 1
    from jsonb_to_recordset(p_lines) as line(shares integer)
    where line.shares > 0
  ) then
    raise exception 'settlement_split_group_invalid_shares';
  end if;

  if exists (
    select 1
    from public.expense_split_lines split_line
    where split_line.split_group_id in (
      p_split_group_id,
      v_effective_previous_group_id
    )
      and split_line.is_settled is true
  ) then
    raise exception 'settlement_split_group_with_settled_lines_is_immutable';
  end if;

  if exists (
    select 1
    from public.household_settlement_event_allocations_v2 allocation
    where allocation.expense_id = p_expense_id
      or allocation.split_group_id in (
        p_split_group_id,
        v_effective_previous_group_id
      )
  ) then
    raise exception 'settlement_split_group_with_payments_is_immutable';
  end if;

  if v_effective_previous_group_id is not null
    and v_effective_previous_group_id <> p_split_group_id
  then
    select split_group.*
    into v_previous_group
    from public.expense_split_groups split_group
    where split_group.id = v_effective_previous_group_id
    for update;
    if found then
      if v_previous_group.expense_id is distinct from p_expense_id then
        raise exception 'settlement_previous_split_group_expense_mismatch';
      end if;
      if v_previous_group.household_id <> p_household_id and exists (
        select 1
        from public.household_settlement_event_allocations_v2 allocation
        where allocation.expense_id = p_expense_id
      ) then
        raise exception 'settlement_split_group_with_payments_cannot_move_household';
      end if;
      delete from public.expense_split_groups split_group
      where split_group.id = v_effective_previous_group_id;
    end if;
  end if;

  select split_group.*
  into v_target_group
  from public.expense_split_groups split_group
  where split_group.id = p_split_group_id
  for update;

  if found then
    if v_target_group.expense_id is distinct from p_expense_id then
      raise exception 'settlement_split_group_expense_mismatch';
    end if;
    if v_target_group.household_id <> p_household_id and exists (
      select 1
      from public.household_settlement_event_allocations_v2 allocation
      where allocation.expense_id = p_expense_id
    ) then
      raise exception 'settlement_split_group_with_payments_cannot_move_household';
    end if;
    update public.expense_split_groups split_group
    set household_id = p_household_id,
        expense_id = p_expense_id,
        payer_user_id = p_payer_user_id,
        split_type = p_split_type::public.split_type,
        currency = upper(btrim(p_currency)),
        total_amount_cents = p_total_amount_cents,
        description = p_description,
        updated_at = clock_timestamp()
    where split_group.id = p_split_group_id;
  else
    insert into public.expense_split_groups (
      id,
      household_id,
      expense_id,
      payer_user_id,
      split_type,
      currency,
      total_amount_cents,
      description
    ) values (
      p_split_group_id,
      p_household_id,
      p_expense_id,
      p_payer_user_id,
      p_split_type::public.split_type,
      upper(btrim(p_currency)),
      p_total_amount_cents,
      p_description
    );
  end if;

  insert into public.expense_split_lines (
    split_group_id,
    user_id,
    amount_cents,
    percentage,
    shares,
    is_settled,
    settled_at,
    settled_by_user_id,
    settlement_note
  )
  select
    p_split_group_id,
    line.user_id,
    line.amount_cents,
    case when p_split_type = 'percentage' then line.percentage else null end,
    case when p_split_type = 'shares' then line.shares else null end,
    false,
    null,
    null,
    null
  from jsonb_to_recordset(p_lines) as line(
    user_id uuid,
    amount_cents bigint,
    percentage numeric,
    shares integer
  )
  on conflict (split_group_id, user_id) do update
  set amount_cents = excluded.amount_cents,
      percentage = excluded.percentage,
      shares = excluded.shares,
      is_settled = false,
      settled_at = null,
      settled_by_user_id = null,
      settlement_note = null,
      updated_at = clock_timestamp();

  delete from public.expense_split_lines split_line
  where split_line.split_group_id = p_split_group_id
    and not exists (
      select 1
      from jsonb_to_recordset(p_lines) as line(user_id uuid)
      where line.user_id = split_line.user_id
    );

  perform set_config(
    'moneko.settlement_split_write_expense_id',
    p_expense_id::text,
    true
  );
  update public.expenses expense
  set split_group_id = p_split_group_id,
      household_id = p_household_id
  where expense.id = p_expense_id;
  perform set_config('moneko.settlement_split_write_expense_id', '', true);

  v_completed_at := clock_timestamp();
  insert into public.household_settlement_finalized_split_groups (
    split_group_id,
    completed_at,
    validation_profile
  ) values (
    p_split_group_id,
    v_completed_at,
    'strict_current'
  )
  on conflict (split_group_id) do update
  set completed_at = excluded.completed_at,
      validation_profile = 'strict_current',
      legacy_parent_household_mismatch = false,
      legacy_parent_currency_mismatch = false,
      legacy_parent_amount_mismatch = false,
      legacy_rounding_delta_cents = 0;

  select coalesce(
    jsonb_agg(to_jsonb(split_line) order by split_line.user_id),
    '[]'::jsonb
  )
  into v_lines
  from public.expense_split_lines split_line
  where split_line.split_group_id = p_split_group_id;

  return jsonb_build_object(
    'split_group_id', p_split_group_id,
    'split_lines', v_lines,
    'settlement_write_completed_at', v_completed_at
  );
end;
$_$;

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
  select * into v_actual from public.expenses where id = v_occurrence.actual_transaction_id and deleted_at is null for update;
  -- The recorded payment is gone: final, not the retryable no_data_found.
  if not found then raise exception 'OCCURRENCE_NOT_CONFIRMED'; end if;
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
    -- An archived wallet takes no new rows, but keeps the ones it has.
    if not found
      or (v_account.is_archived and v_account_id is distinct from v_actual.account_id)
      or upper(v_account.currency) <> upper(v_actual.currency)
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

commit;
