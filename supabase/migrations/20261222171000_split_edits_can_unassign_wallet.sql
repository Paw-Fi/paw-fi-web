-- "No wallet" was silently ignored when the same edit changed the split of a
-- shared expense (its amount, payer or shares): the split writers read a null
-- p_target_account_id as "keep the current wallet" (coalesce), so the expense
-- kept counting in that wallet. Unassigned transactions are allowed
-- (account_id = null), so the three writers gain p_clear_account, as
-- update_recurring_occurrence_v1 did in 20261212161000: true sets the wallet to
-- none. Without it a null p_target_account_id still keeps the wallet, so the
-- Edge Functions deployed before this change, and the SQL callers, which leave
-- the parameter out, behave as before between db push and the deploy.
--
-- Each definition is the latest one with only that change:
--   households_commit_expense_split_write_v3 and
--   households_commit_expense_split_write_with_patch_v3 from
--   20261205000000_production_schema_baseline.sql,
--   households_commit_recurring_template_split_v1 from
--   20261222150000_recurring_template_split_refuses_settled_lines.sql.
-- The old signatures are dropped so PostgREST resolves one function; in one
-- transaction, so no request finds neither. Grants are restated unchanged.
--
-- bank_row_overrides_after_edit_v1 (batch edits, from
-- 20261219112000_batch_edits_keep_bank_row_overrides.sql) also records "No
-- wallet" as the user's choice when the bank import knew no wallet; without
-- the override the next sync put the linked wallet back.
--
-- No data is changed. Rollback: deploy update-expense from before this change
-- first (the newer one sends p_clear_account), drop the three functions, then
-- re-run the definitions and grants from the files named above.

begin;

set local lock_timeout = '10s';

drop function public.households_commit_expense_split_write_v3(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid);

CREATE FUNCTION public.households_commit_expense_split_write_v3(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_previous_split_group_id uuid DEFAULT NULL::uuid, p_target_account_id uuid DEFAULT NULL::uuid, p_clear_account boolean DEFAULT false) RETURNS jsonb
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

    if not found or v_target_account.is_archived then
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

revoke all on function public.households_commit_expense_split_write_v3(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.households_commit_expense_split_write_v3(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid, boolean)
  to service_role;

drop function public.households_commit_expense_split_write_with_patch_v3(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid, jsonb);

CREATE FUNCTION public.households_commit_expense_split_write_with_patch_v3(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_previous_split_group_id uuid, p_target_account_id uuid, p_expense_patch jsonb, p_clear_account boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_role text := coalesce(
    nullif((select auth.jwt() ->> 'role'), ''),
    nullif(current_setting('request.jwt.claim.role', true), ''),
    ''
  );
  v_commit_result jsonb;
begin
  if v_role <> 'service_role' then
    raise exception 'households_commit_expense_split_write_with_patch_v3: service role required';
  end if;

  v_commit_result := public.households_commit_expense_split_write_v3(
    p_actor_user_id,
    p_expense_id,
    p_split_group_id,
    p_household_id,
    p_payer_user_id,
    p_split_type,
    p_currency,
    p_total_amount_cents,
    p_description,
    p_lines,
    p_expected_parent,
    p_previous_split_group_id,
    p_target_account_id,
    p_clear_account
  );

  perform public.households_apply_expense_patch_v3(
    p_expense_id,
    p_expense_patch
  );

  return v_commit_result;
end;
$$;

revoke all on function public.households_commit_expense_split_write_with_patch_v3(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.households_commit_expense_split_write_with_patch_v3(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, uuid, jsonb, boolean)
  to service_role;

drop function public.households_commit_recurring_template_split_v1(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, jsonb);

CREATE FUNCTION public.households_commit_recurring_template_split_v1(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_target_account_id uuid DEFAULT NULL::uuid, p_expense_patch jsonb DEFAULT '{}'::jsonb, p_clear_account boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_expense public.expenses%rowtype;
declare v_stale_group_id uuid;
declare v_role text := coalesce(nullif((select auth.jwt() ->> 'role'), ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role'
    or not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'recurring_template_split_unauthorized';
  end if;
  if p_clear_account and p_target_account_id is not null then
    raise exception 'recurring_template_split_wallet_set_and_cleared';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  select * into strict v_expense from public.expenses
  where id = p_expense_id and deleted_at is null for update;
  -- The split owns the template's amount and currency (update-expense leaves
  -- them out of the patch). The stored row must still be the one the caller
  -- read; without a snapshot the template must already carry the new total.
  if v_expense.is_recurring is not true or v_expense.household_id is distinct from p_household_id
    or p_total_amount_cents is null or p_total_amount_cents <= 0 or nullif(btrim(p_currency), '') is null
    or (jsonb_typeof(p_expected_parent) = 'object' and (
      v_expense.amount_cents is distinct from (p_expected_parent ->> 'amount_cents')::bigint
      or upper(v_expense.currency) is distinct from upper(p_expected_parent ->> 'currency')))
    or (jsonb_typeof(p_expected_parent) is distinct from 'object' and (
      v_expense.amount_cents <> p_total_amount_cents or upper(v_expense.currency) <> upper(p_currency))) then
    raise exception 'recurring_template_split_parent_mismatch';
  end if;
  if not exists (select 1 from public.household_members where household_id = p_household_id and user_id = p_payer_user_id) then
    raise exception 'recurring_template_split_payer_not_member';
  end if;
  -- A settled line is settlement history: the split cannot be re-split or
  -- relinked away from it (as in households_commit_expense_split_write_v3).
  -- Checked under the Space lock, which every split line write takes
  -- (households_prepare_split_line_cycle_v3), so a line settled after the
  -- caller read the split is seen here and never silently unsettled below.
  if exists (select 1 from public.expense_split_lines line
    where line.split_group_id in (p_split_group_id, v_expense.split_group_id)
      and line.is_settled is true) then
    raise exception 'settlement_split_group_with_settled_lines_is_immutable';
  end if;
  perform set_config('moneko.settlement_split_write_expense_id', p_expense_id::text, true);
  -- A template group the template does not link (one relink_recurring_template_splits_v1
  -- could not link) is replaced by the caller's group, never duplicated. A
  -- linked group is the one the caller reuses and is never removed here.
  -- Removal never touches payment history: a group with settlement
  -- activity or other references is refused (a final 400 in update-expense).
  select stale.id into v_stale_group_id from public.expense_split_groups stale
  where stale.expense_id = p_expense_id and stale.id <> p_split_group_id
    and stale.is_recurring_template
    and v_expense.split_group_id is distinct from stale.id;
  if v_stale_group_id is not null then
    if public.recurring_occurrence_has_settlement_activity_v1(p_expense_id, v_stale_group_id)
      or exists (select 1 from public.recurring_occurrences occurrence
        where occurrence.split_group_id = v_stale_group_id)
      or exists (select 1 from public.expenses other
        where other.split_group_id = v_stale_group_id) then
      raise exception 'settlement_split_group_with_payments_cannot_be_removed';
    end if;
    delete from public.expense_split_groups where id = v_stale_group_id;
  end if;
  insert into public.expense_split_groups (
    id, household_id, expense_id, payer_user_id, split_type, currency,
    total_amount_cents, description, is_recurring_template
  ) values (
    p_split_group_id, p_household_id, p_expense_id, p_payer_user_id,
    p_split_type::public.split_type, upper(p_currency), p_total_amount_cents,
    p_description, true
  ) on conflict (id) do update set
    payer_user_id = excluded.payer_user_id, split_type = excluded.split_type,
    currency = excluded.currency, total_amount_cents = excluded.total_amount_cents,
    description = excluded.description, is_recurring_template = true;
  insert into public.expense_split_lines (
    split_group_id, user_id, amount_cents, percentage, shares, is_settled, settled_at
  ) select p_split_group_id, line.user_id, line.amount_cents, line.percentage,
    line.shares, false, null
  from jsonb_to_recordset(p_lines) as line(user_id uuid, amount_cents bigint, percentage numeric, shares integer)
  on conflict (split_group_id, user_id) do update set
    amount_cents = excluded.amount_cents, percentage = excluded.percentage,
    shares = excluded.shares, is_settled = false, settled_at = null;
  delete from public.expense_split_lines line where line.split_group_id = p_split_group_id
    and not exists (select 1 from jsonb_to_recordset(p_lines) as input(user_id uuid) where input.user_id = line.user_id);
  update public.expenses set split_group_id = p_split_group_id,
    amount_cents = p_total_amount_cents, currency = upper(btrim(p_currency)),
    account_id = case when p_clear_account then null else coalesce(p_target_account_id, account_id) end where id = p_expense_id;
  perform public.households_apply_expense_patch_v3(
    p_expense_id,
    coalesce(p_expense_patch, '{}'::jsonb)
  );
  return jsonb_build_object('split_group_id', p_split_group_id);
end; $$;

revoke all on function public.households_commit_recurring_template_split_v1(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.households_commit_recurring_template_split_v1(
  uuid, uuid, uuid, uuid, uuid, text, text, bigint, text, jsonb, jsonb, uuid, jsonb, boolean)
  to service_role;

create or replace function public.bank_row_overrides_after_edit_v1(
  p_row public.expenses,
  p_values jsonb,
  p_written text[]
) returns jsonb
language sql
immutable
set search_path = ''
as $$
  with written as (
    select field, p_values -> field as value,
      coalesce(p_row.provider_fields, '{}'::jsonb) ? field
        and (coalesce(p_row.provider_fields, '{}'::jsonb) -> field) = (p_values -> field)
        -- "No wallet" chosen for a row that has one stays the user's choice
        -- even when the bank import knew no wallet, or relinking restores it.
        and not (field = 'account_id' and (p_values -> field) = 'null'::jsonb
          and (p_row.account_id is not null or p_row.user_overrides -> 'account_id' = 'null'::jsonb))
        as same_as_bank
    from unnest(coalesce(p_written, '{}'::text[])) as field
    -- The columns a Plaid sync keeps when they are overridden.
    where field = any (array['amount_cents', 'currency', 'date', 'category', 'raw_text',
      'merchant', 'source', 'is_recurring', 'recurrence_rule', 'household_id', 'account_id'])
  )
  select case
    when p_row.provider is null
      or coalesce(btrim(p_row.provider_transaction_id), '') = ''
      or not exists (select 1 from written)
      then p_row.user_overrides
    else (coalesce(p_row.user_overrides, '{}'::jsonb)
        - coalesce((select array_agg(field) from written where same_as_bank), '{}'::text[]))
      || coalesce((select jsonb_object_agg(field, value) from written where not same_as_bank), '{}'::jsonb)
  end
$$;

commit;
