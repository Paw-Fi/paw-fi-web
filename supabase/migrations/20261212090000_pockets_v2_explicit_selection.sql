-- Pockets V2 follow-up: explicit Pocket selection when logging expenses.
--
-- 1. Explicit inclusions count in any currency, converted into the Pocket's
--    base currency (manual adds always convert). currency_tracking now only
--    decides which currencies automatic category membership picks up.
--    Pockets without explicit inclusions are unaffected; legacy-state Pockets
--    still use the exact pre-V2 expressions.
-- 2. apply_pocket_transaction_assignments_v1 is the assignment core without
--    the caller check, for trusted server callers; the public RPC keeps it.
-- 3. create_transaction_save_with_pocket_v1 saves a keyed expense together
--    with its explicit Pocket inclusion in one transaction.
--
-- Additive and inactive until Pockets V2 features are activated for a scope.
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
  v_results jsonb := '[]'::jsonb;
  v_resolved jsonb := '[]'::jsonb;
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

  -- Apply in a deterministic order to avoid lock-order inversion between
  -- concurrent batches from different devices or Space members.
  for v_change in
    select value from jsonb_array_elements(v_resolved)
    order by value ->> 'expenseId', value ->> 'pocketId'
  loop
    v_expense_id := (v_change ->> 'expenseId')::uuid;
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
  end loop;

  v_response := jsonb_build_object('success', true, 'assignments', v_results);
  insert into public.pocket_assignment_mutation_receipts (
    actor_id, mutation_id, request_payload, response_payload
  ) values (p_user_id, p_mutation_id, v_request, v_response);
  return v_response;
end;
$$;

create or replace function public.set_pocket_transaction_assignments_v1(
  p_user_id uuid,
  p_mutation_id text,
  p_changes jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Assignment does not belong to the authenticated user' using errcode = '42501';
  end if;
  return public.apply_pocket_transaction_assignments_v1(p_user_id, p_mutation_id, p_changes);
end;
$$;

create or replace function public.pocket_envelope_members_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_envelope_ids uuid[],
  p_range_start date,
  p_range_end date,
  p_include_projected boolean
) returns table (
  envelope_id uuid, pocket_id uuid, row_id text, expense_id uuid, recurring_id uuid,
  is_projected boolean, row_date date, category text, currency text, amount_cents bigint,
  contribution_cents bigint, fx_rate numeric, fx_rate_date date, fx_status text,
  membership text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_currencies text[];
begin
  if coalesce(cardinality(p_envelope_ids), 0) = 0 then
    return;
  end if;
  select case
      when bool_or(coalesce(e.currency_tracking, 'base') = 'all')
        or exists (
          select 1 from public.pocket_transaction_assignments a
          where a.state = 'include'
            and a.pocket_id in (
              select x.rollover_group_id from public.budget_envelopes x where x.id = any(p_envelope_ids)
            )
        )
      then null
      else array_agg(distinct upper(e.currency)) end
  into v_currencies
  from public.budget_envelopes e
  where e.id = any(p_envelope_ids);

  return query
  with env as (
    select e.id as env_id, e.rollover_group_id as env_pocket_id,
      upper(e.currency) as env_currency, coalesce(e.currency_tracking, 'base') as tracking
    from public.budget_envelopes e
    where e.id = any(p_envelope_ids)
  ),
  links as (
    select distinct l.envelope_id as env_id, lower(trim(coalesce(l.category, ''))) as category
    from public.envelope_category_links l
    where l.envelope_id = any(p_envelope_ids)
  ),
  candidate_rows as (
    select * from public.pocket_period_rows_v1(
      p_user_id, p_scope, p_household_id, p_range_start, p_range_end, v_currencies, p_include_projected
    )
  ),
  decisions as (
    select a.expense_id as a_expense_id, a.pocket_id as a_pocket_id, a.state
    from public.pocket_transaction_assignments a
    where a.state <> 'automatic'
      and a.pocket_id in (select env_pocket_id from env)
      and a.expense_id in (select r.expense_id from candidate_rows r where r.expense_id is not null)
  ),
  candidates as (
    select env.env_id, env.env_pocket_id, env.env_currency, r.*,
      (r.currency = env.env_currency or env.tracking = 'all') as currency_ok,
      exists (
        select 1 from decisions d
        where d.a_expense_id = r.expense_id and d.a_pocket_id = env.env_pocket_id and d.state = 'exclude'
      ) as is_excluded,
      exists (
        select 1 from decisions d
        where d.a_expense_id = r.expense_id and d.a_pocket_id = env.env_pocket_id and d.state = 'include'
      ) as is_included,
      exists (
        select 1 from links l
        where l.env_id = env.env_id
          and l.category = lower(trim(coalesce(r.category, 'uncategorized')))
      ) as is_automatic
    from env
    cross join candidate_rows r
  )
  select c.env_id, c.env_pocket_id, c.row_id, c.expense_id, c.recurring_id, c.is_projected,
    c.row_date, c.category, c.currency, c.amount_cents,
    fx.contribution_cents, fx.rate, fx.rate_date, fx.status,
    case when c.currency_ok and c.is_automatic then 'category' else 'manual' end
  from candidates c
  cross join lateral public.pocket_fx_convert_cents_v1(
    c.amount_cents, c.currency, c.env_currency, c.row_date
  ) fx
  where not c.is_excluded
    and ((c.currency_ok and c.is_automatic) or (c.is_included and not c.is_projected));
end;
$$;

create or replace function public.get_pocket_rollover_cycles_v2(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_currency text,
  p_envelope_name text,
  p_rollover_group_id uuid,
  p_through_month date
) returns table(budget_month date, cycle_start date, outgoing_cents bigint, details jsonb)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_currency text := upper(coalesce(nullif(trim(p_currency), ''), 'USD'));
  v_name text := lower(trim(coalesce(p_envelope_name, '')));
  v_start_day integer;
  v_cycle record;
  v_outgoing bigint := 0;
  v_incoming bigint;
  v_opening bigint;
  v_effective bigint;
  v_available bigint;
  v_remaining bigint;
begin
  -- Use the same actor and membership boundary as the financial month read.
  -- This helper returns only category-redacted aggregates, never expense rows.
  if auth.role() is distinct from 'service_role'
     and (auth.uid() is null or auth.uid() is distinct from p_user_id) then
    raise exception 'Unauthorized Pocket rollover access' using errcode = '42501';
  end if;
  if v_scope not in ('personal', 'portfolio', 'household')
     or (v_scope = 'personal' and p_household_id is not null)
     or (v_scope <> 'personal' and not exists (
       select 1 from public.household_members hm
       where hm.household_id = p_household_id and hm.user_id = p_user_id
     )) then
    raise exception 'Unauthorized Pocket rollover scope' using errcode = '42501';
  end if;
  if p_through_month is null or (p_rollover_group_id is null and v_name = '') then
    return;
  end if;

  v_start_day := public.user_financial_month_start_day(p_user_id);
  for v_cycle in
    with envelope_cycles as (
      select distinct on (date_trunc('month', b.period_month)::date)
        date_trunc('month', b.period_month)::date as anchor,
        public.financial_cycle_start_for_month(b.period_month, v_start_day) as period_start,
        e.id, e.name, coalesce(a.amount_cents, e.budget_amount_cents, 0)::bigint as base_cents,
        coalesce(e.rollover_enabled, false) as enabled,
        coalesce(e.rollover_negative, false) as carry_negative,
        e.rollover_cap_cents as cap_cents,
        coalesce(e.opening_rollover_cents, 0)::bigint as opening_cents,
        e.carry_override_cents,
        -- V2: stable Pocket identity and currency policy of this cycle.
        e.rollover_group_id as lineage_id,
        coalesce(e.currency_tracking, 'base') as tracking
      from public.budgets b
      join public.budget_envelopes e on e.budget_id = b.id
      left join public.envelope_allocations a
        on a.envelope_id = e.id and a.period_month = b.period_month
      where b.period_month < date_trunc('month', p_through_month)::date + interval '1 month'
        and upper(b.currency) = v_currency
        and upper(e.currency) = v_currency
        and (
          (p_rollover_group_id is not null and e.rollover_group_id = p_rollover_group_id)
          or (p_rollover_group_id is null and lower(trim(e.name)) = v_name)
        )
        and (
          (v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
          or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
          or (v_scope = 'household' and b.household_id = p_household_id)
        )
      order by date_trunc('month', b.period_month)::date,
        (b.period_month = date_trunc('month', b.period_month)::date) desc,
        e.updated_at desc nulls last, e.created_at desc nulls last, e.id
    )
    select ec.*, spend.cents as spent_cents, spend.fx_missing as fx_missing_count
    from envelope_cycles ec
    cross join lateral (
      -- V2: with no explicit assignment for the lineage and base-currency
      -- tracking this reduces exactly to the previous predicate and sum.
      select coalesce(sum(member.contribution), 0)::bigint as cents,
        count(*) filter (where member.contribution is null)::integer as fx_missing
      from (
      select case
          when upper(coalesce(ex.currency, '')) = v_currency
            then abs(ex.amount_cents::bigint) * ex.analytics_spending_multiplier
          else (
            select fx.contribution_cents
            from public.pocket_fx_convert_cents_v1(
              abs(ex.amount_cents::bigint) * ex.analytics_spending_multiplier,
              ex.currency, v_currency, ex.date
            ) fx
          )
        end as contribution
      from public.expenses ex
      where ex.deleted_at is null
        and ex.is_recurring is not true
        and ex.analytics_is_final is true
        and ex.analytics_spending_multiplier <> 0
        and ex.date >= ec.period_start
        and ex.date < public.next_financial_cycle_start(ec.period_start, v_start_day)
        and (
          (v_scope = 'household' and ex.household_id = p_household_id)
          or (v_scope = 'personal' and ex.user_id = p_user_id and ex.household_id is null)
          or (v_scope = 'portfolio' and ex.user_id = p_user_id and ex.household_id = p_household_id)
        )
        and (ex.user_id = p_user_id or ex.privacy_scope in ('full', 'balances_only'))
        and not exists (
          select 1 from public.pocket_transaction_assignments a
          where a.expense_id = ex.id and a.pocket_id = ec.lineage_id and a.state = 'exclude'
        )
        and (
          (
            (upper(coalesce(ex.currency, '')) = v_currency or ec.tracking = 'all')
            and exists (
            select 1
            from public.envelope_category_links l
            where l.envelope_id = ec.id
              and lower(trim(l.category)) = lower(trim(case
                when ex.user_id is distinct from p_user_id and ex.privacy_scope = 'balances_only'
                  then 'uncategorized'
                else coalesce(ex.category, 'uncategorized')
              end))
            )
          )
          or exists (
            select 1 from public.pocket_transaction_assignments a
            where a.expense_id = ex.id and a.pocket_id = ec.lineage_id and a.state = 'include'
          )
        )
      ) member
    ) spend
    order by ec.anchor
  loop
    v_incoming := case when v_cycle.enabled then v_outgoing else 0 end;
    v_opening := case when v_cycle.enabled then v_cycle.opening_cents else 0 end;
    v_effective := case when v_cycle.enabled
      then coalesce(v_cycle.carry_override_cents, v_incoming + v_opening)
      else 0 end;
    v_available := v_cycle.base_cents + v_effective;
    v_remaining := v_available - v_cycle.spent_cents;
    v_outgoing := case
      when not v_cycle.enabled then 0
      when v_remaining < 0 and not v_cycle.carry_negative then 0
      when v_remaining > 0 and v_cycle.cap_cents is not null then least(v_remaining, v_cycle.cap_cents)
      else v_remaining end;

    budget_month := v_cycle.anchor;
    cycle_start := v_cycle.period_start;
    outgoing_cents := v_outgoing;
    details := jsonb_build_object(
      'period_month', cycle_start,
      'budget_month', budget_month,
      'name', v_cycle.name,
      'base_budget_cents', v_cycle.base_cents,
      'rollover_from_previous_cents', case when v_cycle.enabled then v_effective - v_opening else 0 end,
      'automatic_incoming_cents', v_incoming,
      'opening_rollover_cents', v_opening,
      'effective_carry_over_cents', v_effective,
      'carry_override_cents', v_cycle.carry_override_cents,
      'available_budget_cents', v_available,
      'spent_cents', v_cycle.spent_cents,
      'remaining_cents', v_remaining,
      'carry_to_next_cents', v_outgoing,
      'rollover_enabled', v_cycle.enabled,
      'rollover_negative', v_cycle.carry_negative,
      'rollover_cap_cents', v_cycle.cap_cents,
      'cap_applied_cents', case when v_cycle.enabled then greatest(v_remaining - v_outgoing, 0) else 0 end,
      'negative_dropped_cents', case
        when v_cycle.enabled and v_remaining < 0 and not v_cycle.carry_negative then abs(v_remaining)
        else 0 end,
      'rollover_calculation_version', 2,
      'fx_missing_count', v_cycle.fx_missing_count
    );
    return next;
  end loop;
end;
$$;

-- Keyed expense create with an explicit Pocket inclusion in one transaction.
-- The expense, its split and save receipt (create_transaction_save_v1) and
-- the inclusion commit together; any rejection rolls everything back and
-- raises P0001 'POCKET_ASSIGNMENT_REJECTED' with the reason code in DETAIL,
-- so a caller never confirms a save whose requested Pocket was not applied.
-- Replays of a completed save return its original outcome unchanged.
create or replace function public.create_transaction_save_with_pocket_v1(
  p_actor uuid, p_key text, p_intent jsonb, p_expense jsonb, p_group jsonb, p_lines jsonb,
  p_pocket_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_assignment jsonb;
  v_date date;
  v_household_id uuid;
  v_scope text;
  v_start_day integer;
  v_anchor date;
begin
  if p_pocket_id is null then
    raise exception 'Missing Pocket' using errcode = '22023';
  end if;
  -- A completed save replays its original outcome, whatever happened to the
  -- Pocket since.
  v_result := public.lookup_transaction_save_v1(p_actor, p_key, p_intent);
  if v_result ->> 'outcome' is distinct from 'missing' then
    return v_result;
  end if;
  if coalesce(p_intent ->> 'kind', '') <> 'expense'
     or coalesce((p_intent ->> 'is_recurring')::boolean, false) then
    raise exception 'POCKET_ASSIGNMENT_REJECTED' using errcode = 'P0001', detail = 'INELIGIBLE';
  end if;

  -- The Pocket must exist in the financial cycle of the expense's own date.
  -- Continued months are materialised first where persistence is active.
  v_date := (p_expense ->> 'date')::date;
  v_household_id := nullif(p_expense ->> 'household_id', '')::uuid;
  v_scope := case
    when v_household_id is null then 'personal'
    when exists (select 1 from public.households h where h.id = v_household_id and h.is_portfolio)
      then 'portfolio'
    else 'household' end;
  v_start_day := public.user_financial_month_start_day(p_actor);
  v_anchor := date_trunc('month', v_date)::date;
  if v_date < public.financial_cycle_start_for_month(v_anchor, v_start_day) then
    v_anchor := (v_anchor - interval '1 month')::date;
  end if;
  perform public.ensure_pocket_months_safe_v1(p_actor, v_scope, v_household_id, v_anchor);
  if not exists (
    select 1
    from public.budget_envelopes e
    join public.budgets b on b.id = e.budget_id
    where e.rollover_group_id = p_pocket_id
      and date_trunc('month', b.period_month)::date = v_anchor
      and (
        (v_household_id is null and b.household_id is null and b.user_id = p_actor
          and e.household_id is null and e.user_id = p_actor)
        or (v_household_id is not null and b.household_id = v_household_id
          and e.household_id = v_household_id)
      )
  ) then
    raise exception 'POCKET_ASSIGNMENT_REJECTED' using errcode = 'P0001', detail = 'POCKET_NOT_FOUND';
  end if;

  v_result := public.create_transaction_save_v1(p_actor, p_key, p_intent, p_expense, p_group, p_lines);
  if v_result ->> 'outcome' is distinct from 'created' then
    return v_result;
  end if;

  v_assignment := public.apply_pocket_transaction_assignments_v1(
    p_actor,
    'transaction-save:' || p_key,
    jsonb_build_array(jsonb_build_object(
      'expenseId', v_result -> 'expense' ->> 'id',
      'pocketId', p_pocket_id,
      'state', 'include'
    ))
  );
  if (v_assignment ->> 'success')::boolean is not true then
    raise exception 'POCKET_ASSIGNMENT_REJECTED' using errcode = 'P0001',
      detail = coalesce(v_assignment ->> 'code', 'UNKNOWN');
  end if;
  return v_result || jsonb_build_object('pocket_assignment', v_assignment -> 'assignments' -> 0);
end;
$$;

revoke all on function public.apply_pocket_transaction_assignments_v1(uuid, text, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.create_transaction_save_with_pocket_v1(uuid, text, jsonb, jsonb, jsonb, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.create_transaction_save_with_pocket_v1(uuid, text, jsonb, jsonb, jsonb, jsonb, uuid)
  to service_role;

commit;
