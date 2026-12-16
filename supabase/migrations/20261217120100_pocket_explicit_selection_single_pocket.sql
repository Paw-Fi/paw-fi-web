-- Pockets: an explicit Pocket selection is strictly one Pocket.
--
-- Owner decision (2026-12-15): explicitly adding a transaction to a Pocket
-- (transaction details, Pocket details "add", Unassigned, saving with a
-- Pocket: every path that writes an `include`) makes it belong ONLY to that
-- Pocket. It no longer counts automatically by category anywhere, and it is
-- no longer explicitly in any other Pocket: choosing another Pocket moves it.
-- Automatic tracking (no explicit choice) is unchanged, including one
-- category linked to two Pockets. "Track automatically" keeps clearing every
-- decision (20261217120000).
--
-- apply_pocket_transaction_assignments_v1 (same signature and privileges):
-- 1. An `include` writes the explicit-only policy (as a save with a Pocket
--    always did) and sets the expense's other `include` decisions to
--    `automatic` (revision + 1, so assignment deltas carry the move), in the
--    same transaction. The response lists those rows under "assignments"
--    and the policy under "policies" ({membershipPolicy: 'explicit'}).
-- 2. A request with two inclusions for one expense is refused (22023): the
--    result would depend on the order. Clients send one Pocket.
-- 3. Every change takes the expense's policy lock first, then its Pocket
--    locks in Pocket order, so concurrent writers of one expense serialise
--    without lock-order inversion.
--
-- Existing data is not rewritten. Expenses that are explicitly in several
-- Pockets, or explicitly in one Pocket while still tracked automatically,
-- were valid under the previous rule; the next explicit choice for such an
-- expense applies the new rule. Their counts are reported below.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.apply_pocket_transaction_assignments_v1(
  p_user_id uuid,
  p_mutation_id text,
  p_changes jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request jsonb;
  v_receipt record;
  v_change jsonb;
  v_expense_id uuid;
  v_pocket_id uuid;
  v_state text;
  v_save_key text;
  v_expense record;
  v_instance record;
  v_scope_kind text;
  v_scope_id uuid;
  v_row record;
  v_decision record;
  v_results jsonb := '[]'::jsonb;
  v_resolved jsonb := '[]'::jsonb;
  v_policy_results jsonb := '[]'::jsonb;
  v_is_policy boolean;
  v_response jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if p_mutation_id is null or length(trim(p_mutation_id)) = 0 or length(p_mutation_id) > 200 then
    raise exception 'Invalid assignment mutation id' using errcode = '22023';
  end if;
  if p_changes is null or jsonb_typeof(p_changes) <> 'array'
     or jsonb_array_length(p_changes) = 0 or jsonb_array_length(p_changes) > 200 then
    raise exception 'Invalid assignment changes' using errcode = '22023';
  end if;

  v_request := jsonb_build_object('changes', p_changes);
  perform pg_advisory_xact_lock(hashtextextended(
    'pocket-assignment-mutation:' || p_user_id::text || ':' || trim(p_mutation_id), 0
  ));
  select r.request_payload, r.response_payload into v_receipt
  from public.pocket_assignment_mutation_receipts r
  where r.actor_id = p_user_id and r.mutation_id = p_mutation_id;
  if found then
    if v_receipt.request_payload <> v_request then
      raise exception 'Assignment mutation id was reused with a different request'
        using errcode = '22023';
    end if;
    return v_receipt.response_payload;
  end if;

  -- Resolve and validate every change before any write.
  for v_change in select value from jsonb_array_elements(p_changes)
  loop
    if jsonb_typeof(v_change) <> 'object' then
      raise exception 'Invalid assignment change' using errcode = '22023';
    end if;
    -- {"membershipPolicy": "automatic"} restores automatic tracking: the
    -- explicit-only policy and every explicit decision of the expense go.
    v_is_policy := v_change ? 'membershipPolicy';
    if v_is_policy then
      if lower(coalesce(v_change ->> 'membershipPolicy', '')) <> 'automatic'
         or v_change ? 'pocketId' or v_change ? 'state' then
        raise exception 'Invalid membership policy change' using errcode = '22023';
      end if;
      v_state := 'automatic';
      v_pocket_id := null;
    else
      v_state := lower(coalesce(v_change ->> 'state', ''));
      if v_state not in ('include', 'exclude', 'automatic') then
        raise exception 'Invalid assignment state' using errcode = '22023';
      end if;
      begin
        v_pocket_id := (v_change ->> 'pocketId')::uuid;
      exception when invalid_text_representation then
        v_pocket_id := null;
      end;
      if v_pocket_id is null then
        raise exception 'Invalid Pocket id' using errcode = '22023';
      end if;
    end if;

    v_expense_id := null;
    begin
      v_expense_id := nullif(v_change ->> 'expenseId', '')::uuid;
    exception when invalid_text_representation then
      v_expense_id := null;
    end;
    v_save_key := nullif(trim(coalesce(v_change ->> 'clientSaveKey', '')), '');
    if v_expense_id is null and v_save_key is not null then
      -- Offline creates are referenced by their save key until the server
      -- row exists. The receipt row only belongs to the actor.
      select r.expense_id into v_expense_id
      from public.transaction_save_receipts r
      where r.user_id = p_user_id and r.save_key = v_save_key and r.expense_id is not null;
      if v_expense_id is null then
        return jsonb_build_object('success', false, 'code', 'TRANSACTION_PENDING', 'retryable', true);
      end if;
    end if;
    if v_expense_id is null then
      raise exception 'Missing transaction reference' using errcode = '22023';
    end if;

    select e.id, e.user_id, e.household_id, e.date, upper(coalesce(e.currency, '')) as currency,
      e.deleted_at, coalesce(e.is_recurring, false) as is_recurring,
      e.analytics_is_final, e.analytics_spending_multiplier, e.privacy_scope
    into v_expense
    from public.expenses e
    where e.id = v_expense_id;
    if not found or v_expense.deleted_at is not null or not (
      (v_expense.household_id is null and v_expense.user_id = p_user_id)
      or (
        v_expense.household_id is not null
        and exists (
          select 1 from public.household_members m
          where m.household_id = v_expense.household_id and m.user_id = p_user_id
        )
        and (v_expense.user_id = p_user_id or v_expense.privacy_scope in ('full', 'balances_only'))
      )
    ) then
      return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'retryable', false);
    end if;

    if v_state <> 'automatic' and (
      v_expense.is_recurring
      or v_expense.analytics_is_final is not true
      or coalesce(v_expense.analytics_spending_multiplier, 0) = 0
    ) then
      return jsonb_build_object('success', false, 'code', 'INELIGIBLE', 'retryable', false,
        'expenseId', v_expense_id);
    end if;

    if v_expense.household_id is null then
      v_scope_kind := 'personal';
      v_scope_id := p_user_id;
    else
      v_scope_kind := 'household';
      v_scope_id := v_expense.household_id;
    end if;

    if v_state <> 'automatic' then
      if not public.pocket_feature_writes_enabled_v1('transaction_assignments')
         or not public.pocket_feature_active_v1('transaction_assignments', v_scope_kind, v_scope_id,
           public.pocket_current_anchor_month_v1(p_user_id)) then
        return jsonb_build_object('success', false, 'code', 'FEATURE_NOT_ACTIVE', 'retryable', false);
      end if;
      if v_scope_kind = 'household'
         and not public.pocket_household_members_capable_v1(v_scope_id, 1) then
        return jsonb_build_object('success', false, 'code', 'CLIENT_UPGRADE_REQUIRED', 'retryable', false);
      end if;
    end if;

    if v_is_policy then
      v_resolved := v_resolved || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'membershipPolicy', 'automatic'
      ));
      continue;
    end if;

    select * into v_instance
    from public.pocket_instance_for_month_v1(
      v_pocket_id, v_expense.household_id, v_expense.user_id, v_expense.date
    );
    if not found then
      return jsonb_build_object('success', false, 'code', 'POCKET_NOT_FOUND', 'retryable', false,
        'pocketId', v_pocket_id);
    end if;
    -- An explicit inclusion counts in any currency, converted into the
    -- Pocket's base currency at the transaction date's rate. The Pocket's
    -- currency_tracking only governs automatic category membership.

    v_resolved := v_resolved || jsonb_build_array(jsonb_build_object(
      'expenseId', v_expense_id,
      'pocketId', v_pocket_id,
      'state', v_state,
      'ownerUserId', v_expense.user_id,
      'householdId', v_expense.household_id
    ));
  end loop;

  -- One explicit Pocket per expense.
  if exists (
    select 1
    from jsonb_array_elements(v_resolved) item
    where item ->> 'state' = 'include'
    group by item ->> 'expenseId'
    having count(distinct item ->> 'pocketId') > 1
  ) then
    raise exception 'A transaction can be explicitly in one Pocket only' using errcode = '22023';
  end if;

  -- Apply in a deterministic order: per expense, the policy lock first, then
  -- Pocket locks in Pocket order. A restore sorts before the expense's Pocket
  -- changes.
  for v_change in
    select value from jsonb_array_elements(v_resolved)
    order by value ->> 'expenseId', coalesce(value ->> 'pocketId', '')
  loop
    v_expense_id := (v_change ->> 'expenseId')::uuid;
    perform pg_advisory_xact_lock(hashtextextended(
      'pocket-policy:' || v_expense_id::text, 0
    ));
    if v_change ? 'membershipPolicy' then
      delete from public.pocket_transaction_policies p where p.expense_id = v_expense_id;
      for v_decision in
        select a.pocket_id
        from public.pocket_transaction_assignments a
        where a.expense_id = v_expense_id and a.state <> 'automatic'
        order by a.pocket_id
      loop
        perform pg_advisory_xact_lock(hashtextextended(
          'pocket-assignment:' || v_expense_id::text || ':' || v_decision.pocket_id::text, 0
        ));
        update public.pocket_transaction_assignments a set
          state = 'automatic',
          revision = a.revision + 1,
          last_mutation_id = p_mutation_id,
          updated_by = p_user_id,
          updated_at = v_now
        where a.expense_id = v_expense_id
          and a.pocket_id = v_decision.pocket_id
          and a.state <> 'automatic'
        returning a.state, a.revision, a.updated_at into v_row;
        if found then
          v_results := v_results || jsonb_build_array(jsonb_build_object(
            'expenseId', v_expense_id, 'pocketId', v_decision.pocket_id, 'state', v_row.state,
            'revision', v_row.revision, 'updatedAt', v_row.updated_at
          ));
        end if;
      end loop;
      v_policy_results := v_policy_results || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'membershipPolicy', 'automatic'
      ));
      continue;
    end if;
    v_pocket_id := (v_change ->> 'pocketId')::uuid;
    v_state := v_change ->> 'state';
    perform pg_advisory_xact_lock(hashtextextended(
      'pocket-assignment:' || v_expense_id::text || ':' || v_pocket_id::text, 0
    ));

    if v_state = 'automatic' and not exists (
      select 1 from public.pocket_transaction_assignments a
      where a.expense_id = v_expense_id and a.pocket_id = v_pocket_id
    ) then
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'pocketId', v_pocket_id, 'state', 'automatic',
        'revision', 0, 'updatedAt', null
      ));
      continue;
    end if;

    insert into public.pocket_transaction_assignments as a (
      expense_id, pocket_id, owner_user_id, household_id, state, revision,
      last_mutation_id, updated_by, created_at, updated_at
    ) values (
      v_expense_id, v_pocket_id, (v_change ->> 'ownerUserId')::uuid,
      nullif(v_change ->> 'householdId', '')::uuid, v_state, 1,
      p_mutation_id, p_user_id, v_now, v_now
    )
    on conflict (expense_id, pocket_id) do update set
      state = excluded.state,
      revision = a.revision + 1,
      owner_user_id = excluded.owner_user_id,
      household_id = excluded.household_id,
      last_mutation_id = excluded.last_mutation_id,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
    where a.state is distinct from excluded.state;

    select a.state, a.revision, a.updated_at into v_row
    from public.pocket_transaction_assignments a
    where a.expense_id = v_expense_id and a.pocket_id = v_pocket_id;
    v_results := v_results || jsonb_build_array(jsonb_build_object(
      'expenseId', v_expense_id, 'pocketId', v_pocket_id, 'state', v_row.state,
      'revision', v_row.revision, 'updatedAt', v_row.updated_at
    ));

    if v_state = 'include' then
      -- The chosen Pocket only: explicit-only, and out of every other Pocket
      -- it was explicitly in.
      insert into public.pocket_transaction_policies (
        expense_id, owner_user_id, household_id, mode, last_mutation_id, updated_by
      ) values (
        v_expense_id, (v_change ->> 'ownerUserId')::uuid,
        nullif(v_change ->> 'householdId', '')::uuid, 'explicit', p_mutation_id, p_user_id
      ) on conflict (expense_id) do nothing;
      for v_decision in
        select a.pocket_id
        from public.pocket_transaction_assignments a
        where a.expense_id = v_expense_id and a.state = 'include' and a.pocket_id <> v_pocket_id
        order by a.pocket_id
      loop
        perform pg_advisory_xact_lock(hashtextextended(
          'pocket-assignment:' || v_expense_id::text || ':' || v_decision.pocket_id::text, 0
        ));
        update public.pocket_transaction_assignments a set
          state = 'automatic',
          revision = a.revision + 1,
          last_mutation_id = p_mutation_id,
          updated_by = p_user_id,
          updated_at = v_now
        where a.expense_id = v_expense_id
          and a.pocket_id = v_decision.pocket_id
          and a.state = 'include'
        returning a.state, a.revision, a.updated_at into v_row;
        if found then
          v_results := v_results || jsonb_build_array(jsonb_build_object(
            'expenseId', v_expense_id, 'pocketId', v_decision.pocket_id, 'state', v_row.state,
            'revision', v_row.revision, 'updatedAt', v_row.updated_at
          ));
        end if;
      end loop;
      v_policy_results := v_policy_results || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'membershipPolicy', 'explicit'
      ));
    end if;
  end loop;

  v_response := jsonb_build_object(
    'success', true, 'assignments', v_results, 'policies', v_policy_results
  );
  insert into public.pocket_assignment_mutation_receipts (
    actor_id, mutation_id, request_payload, response_payload
  ) values (p_user_id, p_mutation_id, v_request, v_response);
  return v_response;
end;
$$;

-- Unchanged privileges: trusted server callers only.
revoke all on function public.apply_pocket_transaction_assignments_v1(uuid, text, jsonb)
  from public, anon, authenticated, service_role;

-- Existing states kept by the previous rule (reported, not rewritten).
do $$
declare
  v_multiple integer;
  v_tracked integer;
begin
  select count(*) into v_multiple from (
    select a.expense_id
    from public.pocket_transaction_assignments a
    where a.state = 'include'
    group by a.expense_id
    having count(*) > 1
  ) multiple;
  select count(distinct a.expense_id) into v_tracked
  from public.pocket_transaction_assignments a
  where a.state = 'include'
    and not exists (
      select 1 from public.pocket_transaction_policies p where p.expense_id = a.expense_id
    );
  raise notice 'Single-Pocket rule: % expense(s) explicitly in several Pockets, % explicitly in a Pocket while tracked automatically (kept until their next explicit choice)',
    v_multiple, v_tracked;
end;
$$;

commit;
