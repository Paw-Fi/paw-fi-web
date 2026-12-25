-- A Pocket month is read faster when Pockets carry money over (release audit
-- S-B11).
--
-- get_pockets_month_v3 (Desktop; Mobile reads it through v4) asks
-- calculate_pocket_rollover_carry_v2 for the money each Pocket brings along.
-- That function walks every earlier month of the Pocket. The month read uses
-- its answer in five figures, and PostgreSQL merged the step that asks for it
-- into them, so the whole history was walked five times for each Pocket.
--
-- The step is now MATERIALIZED: it runs once and the figures read its result.
-- The body is otherwise verbatim from 20261212090000, the last definition.
-- No figure changes; signature, owner and grants are unchanged (CREATE OR
-- REPLACE). Measured on generated data (20 Pockets, 36 months, 120 entries a
-- month): 1,700 ms before, 365 ms after; Pockets without carry-over: the same.
--
-- Rollback: re-run the definition from 20261212090000.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.get_pockets_month_v3(
  p_user_id uuid,
  p_scope text,
  p_budget_month date,
  p_household_id uuid default null,
  p_currency text default null,
  p_include_projected_recurring boolean default true,
  p_allow_currency_fallback boolean default false
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_budget_month date := date_trunc('month', p_budget_month)::date;
  v_start_day integer := public.user_financial_month_start_day(p_user_id);
  v_period_start date;
  v_previous_budget_month date;
  v_period_payload jsonb;
  v_anchor_payload jsonb;
  v_previous_payload jsonb;
  v_structure_payload jsonb;
  v_payload jsonb;
  v_previous_budget_cents bigint := 0;
  v_has_previous_month_pockets boolean := false;
  -- V2 additions
  v_scope_norm text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_scope_kind text;
  v_scope_id uuid;
  v_range_end date;
  v_envelope_ids uuid[];
  v_scope_envelope_ids uuid[];
  v_v2_ids uuid[];
  v_members jsonb := '[]'::jsonb;
  v_features jsonb;
  v_assignments jsonb;
  v_policies jsonb;
begin
  if p_budget_month is null then
    raise exception 'Missing budget month'
      using errcode = '22023';
  end if;

  -- V2: continue saved Pocket configuration into this period when persistence
  -- is active. Never fails the read; inactive scopes return immediately.
  perform public.ensure_pocket_months_safe_v1(p_user_id, p_scope, p_household_id, v_budget_month);

  v_period_start := public.financial_cycle_start_for_month(
    v_budget_month,
    v_start_day
  );
  v_previous_budget_month := (v_budget_month - interval '1 month')::date;

  -- The period payload owns transaction and recurring calculations. Its date
  -- range is the user's custom financial cycle and never changes stored keys.
  v_period_payload := public.get_pockets_month_v2_financial_impl(
    p_user_id => p_user_id,
    p_scope => p_scope,
    p_period_month => v_period_start,
    p_household_id => p_household_id,
    p_currency => p_currency,
    p_include_projected_recurring => p_include_projected_recurring,
    p_allow_currency_fallback => p_allow_currency_fallback
  );

  -- Budget configuration remains keyed by the stable first day of the anchor
  -- month. This keeps every pre-feature budget visible and allows users to
  -- change their financial start day without rewriting historical data.
  v_anchor_payload := public.get_pockets_month_v1(
    p_user_id => p_user_id,
    p_scope => p_scope,
    p_period_month => v_budget_month,
    p_household_id => p_household_id,
    p_currency => p_currency,
    p_allow_currency_fallback => p_allow_currency_fallback
  );

  -- A short-lived feature rollout may already have written a custom-date key.
  -- Prefer the stable row, but retain the custom row as a compatibility source
  -- until the next write naturally rekeys it to the stable anchor.
  v_structure_payload := case
    when v_anchor_payload -> 'budget' <> 'null'::jsonb
      or jsonb_array_length(coalesce(v_anchor_payload -> 'envelopes', '[]'::jsonb)) > 0
      then v_anchor_payload
    else v_period_payload
  end;

  if nullif(v_structure_payload ->> 'selected_currency', '') is not null
     and upper(v_structure_payload ->> 'selected_currency') is distinct from upper(v_period_payload ->> 'selected_currency') then
    v_period_payload := public.get_pockets_month_v2_financial_impl(
      p_user_id => p_user_id,
      p_scope => p_scope,
      p_period_month => v_period_start,
      p_household_id => p_household_id,
      p_currency => v_structure_payload ->> 'selected_currency',
      p_include_projected_recurring => p_include_projected_recurring,
      p_allow_currency_fallback => false
    );
  end if;

  v_previous_payload := public.get_pockets_month_v1(
    p_user_id => p_user_id,
    p_scope => p_scope,
    p_period_month => v_previous_budget_month,
    p_household_id => p_household_id,
    p_currency => coalesce(v_structure_payload ->> 'selected_currency', p_currency),
    p_allow_currency_fallback => p_allow_currency_fallback
  );

  v_previous_budget_cents := coalesce(
    (v_previous_payload -> 'budget' ->> 'total_budget_cents')::bigint,
    nullif(v_structure_payload ->> 'previous_budget_cents', '')::bigint,
    0
  );
  v_has_previous_month_pockets :=
    jsonb_array_length(coalesce(v_previous_payload -> 'envelopes', '[]'::jsonb)) > 0
    or coalesce((v_structure_payload ->> 'has_previous_month_pockets')::boolean, false);

  with envelope_base as (
    select
      value as row,
      nullif(value ->> 'id', '')::uuid as envelope_id,
      coalesce(a.amount_cents, e.budget_amount_cents, (value ->> 'budget_amount_cents')::bigint, 0)::bigint as base_cents,
      coalesce(e.rollover_enabled, false) as rollover_enabled,
      coalesce(e.rollover_negative, false) as rollover_negative,
      e.rollover_cap_cents,
      coalesce(e.opening_rollover_cents, 0)::bigint as opening_rollover_cents,
      e.rollover_group_id,
      e.carry_override_cents
    from jsonb_array_elements(coalesce(v_structure_payload -> 'envelopes', '[]'::jsonb)) value
    left join public.budget_envelopes e
      on e.id = nullif(value ->> 'id', '')::uuid
    left join public.envelope_allocations a
      on a.envelope_id = e.id
     and a.period_month = v_budget_month
  ),
  monthly_rows as (
    select value as row
    from jsonb_array_elements(coalesce(v_period_payload -> 'actual_expenses', '[]'::jsonb)) value
    union all
    select value as row
    from jsonb_array_elements(coalesce(v_period_payload -> 'projected_recurring_expenses', '[]'::jsonb)) value
  ),
  link_rows as (
    select
      nullif(value ->> 'envelope_id', '')::uuid as envelope_id,
      lower(trim(coalesce(value ->> 'category', ''))) as category
    from jsonb_array_elements(coalesce(v_structure_payload -> 'category_links', '[]'::jsonb)) value
    where nullif(value ->> 'envelope_id', '') is not null
  ),
  linked_categories as (
    select distinct category from link_rows where category <> ''
  ),
  spent_rows as (
    select
      lr.envelope_id,
      coalesce(sum((mr.row ->> 'amount_cents')::bigint), 0)::bigint as spent_cents
    from link_rows lr
    left join monthly_rows mr
      on lower(trim(coalesce(mr.row ->> 'category', 'uncategorized'))) = lr.category
    group by lr.envelope_id
  ),
  total_spend as (
    select coalesce(sum((row ->> 'amount_cents')::bigint), 0)::bigint as total_spend_cents
    from monthly_rows
  ),
  category_totals as (
    select
      lower(trim(coalesce(row ->> 'category', 'uncategorized'))) as category,
      coalesce(sum((row ->> 'amount_cents')::bigint), 0)::bigint as amount_cents
    from monthly_rows
    group by 1
  ),
  uncategorized_totals as (
    select ct.category, ct.amount_cents
    from category_totals ct
    where not exists (
      select 1 from linked_categories lc where lc.category = ct.category
    )
  ),
  uncategorized_expenses as (
    select
      lower(trim(coalesce(mr.row ->> 'category', 'uncategorized'))) as category,
      jsonb_agg(mr.row order by (mr.row ->> 'date')::date desc) as expenses
    from monthly_rows mr
    where not exists (
      select 1
      from linked_categories lc
      where lc.category = lower(trim(coalesce(mr.row ->> 'category', 'uncategorized')))
    )
    group by 1
  ),
  -- Materialized: the carry below walks the Pocket's whole history, and the
  -- figures further down use it five times.
  rollover_rows as materialized (
    select
      eb.*,
      coalesce(sr.spent_cents, 0)::bigint as spent_cents,
      case
        when eb.rollover_enabled then public.calculate_pocket_rollover_carry_v2(
          p_user_id => p_user_id,
          p_scope => p_scope,
          p_household_id => p_household_id,
          p_currency => coalesce(v_structure_payload ->> 'selected_currency', p_currency),
          p_envelope_name => eb.row ->> 'name',
          p_rollover_group_id => eb.rollover_group_id,
          p_budget_month => v_budget_month
        )
        else 0
      end::bigint as incoming_rollover_cents
    from envelope_base eb
    left join spent_rows sr on sr.envelope_id = eb.envelope_id
  ),
  effective_rows as (
    select rr.*,
      case when rr.rollover_enabled then coalesce(
        rr.carry_override_cents, rr.incoming_rollover_cents + rr.opening_rollover_cents
      ) else 0 end::bigint as effective_carry_cents
    from rollover_rows rr
  ),
  enriched_envelopes as (
    select coalesce(
      jsonb_agg(
        rr.row || jsonb_build_object(
          'rollover_enabled', rr.rollover_enabled,
          'rollover_negative', rr.rollover_negative,
          'rollover_cap_cents', rr.rollover_cap_cents,
          'opening_rollover_cents', rr.opening_rollover_cents,
          'rollover_group_id', rr.rollover_group_id,
          'base_budget_amount_cents', rr.base_cents,
          -- Older clients sum prior + opening to render their badge. Keep
          -- this read-only projection compatible and return actual lineage
          -- separately. Opening remains the stored, editable setup value.
          'rollover_from_previous_cents', case when rr.rollover_enabled
            then rr.effective_carry_cents - rr.opening_rollover_cents
            else 0 end,
          'automatic_incoming_cents', rr.incoming_rollover_cents,
          'effective_carry_over_cents', rr.effective_carry_cents,
          'carry_override_cents', rr.carry_override_cents,
          'rollover_calculation_version', 2,
          'available_budget_cents', rr.base_cents + rr.effective_carry_cents,
          'spent_cents', rr.spent_cents,
          'remaining_cents', rr.base_cents + rr.effective_carry_cents - rr.spent_cents
        )
        order by rr.row ->> 'name'
      ),
      '[]'::jsonb
    ) as rows
    from effective_rows rr
  )
  select v_period_payload || jsonb_build_object(
    'period_month', v_period_start,
    'budget_month', v_budget_month,
    'selected_currency', coalesce(
      v_structure_payload ->> 'selected_currency',
      v_period_payload ->> 'selected_currency',
      upper(p_currency)
    ),
    'budget', v_structure_payload -> 'budget',
    'previous_budget_cents', v_previous_budget_cents,
    'has_previous_month_pockets', v_has_previous_month_pockets,
    'envelopes', (select rows from enriched_envelopes),
    'allocations', coalesce(v_structure_payload -> 'allocations', '[]'::jsonb),
    'category_links', coalesce(v_structure_payload -> 'category_links', '[]'::jsonb),
    'spent_by_envelope', coalesce((
      select jsonb_agg(jsonb_build_object(
        'envelope_id', sr.envelope_id,
        'spent_cents', sr.spent_cents
      ) order by sr.envelope_id)
      from spent_rows sr
    ), '[]'::jsonb),
    'total_spend_cents', coalesce((select total_spend_cents from total_spend), 0),
    'uncategorized_totals', coalesce((
      select jsonb_agg(jsonb_build_object(
        'category', ut.category,
        'amount_cents', ut.amount_cents
      ) order by ut.amount_cents desc, ut.category asc)
      from uncategorized_totals ut
    ), '[]'::jsonb),
    'uncategorized_expenses', coalesce((
      select jsonb_agg(jsonb_build_object(
        'category', ue.category,
        'expenses', ue.expenses
      ) order by ue.category asc)
      from uncategorized_expenses ue
    ), '[]'::jsonb)
  ) into v_payload;

  -- ---------------------------------------------------------------------
  -- V2 post-processing. Every pre-V2 key of a legacy-state Pocket keeps the
  -- value computed above; new keys are additive.
  -- ---------------------------------------------------------------------
  v_scope_kind := case when v_scope_norm = 'personal' then 'personal' else 'household' end;
  v_scope_id := case when v_scope_norm = 'personal' then p_user_id else p_household_id end;
  v_range_end := public.next_financial_cycle_start(v_period_start, v_start_day);

  select coalesce(array_agg(nullif(value ->> 'id', '')::uuid), '{}'::uuid[])
  into v_envelope_ids
  from jsonb_array_elements(coalesce(v_payload -> 'envelopes', '[]'::jsonb)) value
  where nullif(value ->> 'id', '') is not null;

  -- Every Pocket of this scope and anchor month, in every currency: a
  -- multi-currency Pocket can own rows of another currency's view.
  select coalesce(array_agg(distinct e.id), '{}'::uuid[])
  into v_scope_envelope_ids
  from public.budgets b
  join public.budget_envelopes e on e.budget_id = b.id
  where ((v_scope_norm = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope_norm = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope_norm = 'household' and b.household_id = p_household_id))
    and date_trunc('month', b.period_month)::date = v_budget_month
    and (
      (v_scope_norm in ('personal', 'portfolio') and e.user_id = p_user_id)
      or (v_scope_norm = 'household' and e.household_id = p_household_id)
    );
  v_scope_envelope_ids := array(
    select distinct x from unnest(v_scope_envelope_ids || v_envelope_ids) x where x is not null
  );
  -- An expense saved with an explicit Pocket counts only in the Pockets it
  -- was added to, so a cycle that contains one computes every Pocket of the
  -- scope with the membership core. Other cycles are unchanged.
  if public.pocket_scope_has_explicit_policies_v1(
    p_user_id, v_scope_norm, p_household_id, v_period_start, v_range_end
  ) then
    v_v2_ids := v_scope_envelope_ids;
  else
    v_v2_ids := array(
      select x from unnest(v_scope_envelope_ids) x where public.pocket_envelope_is_v2_v1(x)
    );
  end if;

  if cardinality(v_v2_ids) > 0 then
    select coalesce(jsonb_agg(to_jsonb(m)), '[]'::jsonb)
    into v_members
    from public.pocket_envelope_members_v1(
      p_user_id, v_scope_norm, p_household_id, v_scope_envelope_ids,
      v_period_start, v_range_end, p_include_projected_recurring
    ) m;

    with agg as (
      select (m ->> 'envelope_id')::uuid as env_id,
        coalesce(sum((m ->> 'contribution_cents')::bigint), 0)::bigint as spent,
        count(*) filter (where m ->> 'fx_status' = 'missing') as fx_missing,
        count(*) filter (where m ->> 'fx_status' = 'estimated') as fx_estimated,
        count(*) filter (where m ->> 'fx_status' = 'provisional') as fx_provisional,
        count(*) filter (where m ->> 'membership' = 'manual') as manual_count,
        -- Actual/forecast split and concentration for consumers that used
        -- to re-derive them from category links (AI review).
        coalesce(sum((m ->> 'contribution_cents')::bigint)
          filter (where (m ->> 'is_projected')::boolean is not true), 0)::bigint as actual_spent,
        coalesce(sum((m ->> 'contribution_cents')::bigint)
          filter (where (m ->> 'is_projected')::boolean), 0)::bigint as projected_spent,
        count(*) filter (where (m ->> 'is_projected')::boolean is not true) as actual_count,
        count(*) filter (where (m ->> 'is_projected')::boolean) as projected_count,
        coalesce(max((m ->> 'contribution_cents')::bigint)
          filter (where (m ->> 'is_projected')::boolean is not true), 0)::bigint as largest_actual,
        coalesce(sum((m ->> 'contribution_cents')::bigint)
          filter (where (m ->> 'is_projected')::boolean is not true
            and (m ->> 'contribution_cents')::bigint > 0), 0)::bigint as gross_actual
      from jsonb_array_elements(v_members) m
      group by 1
    ),
    rebuilt as (
      select coalesce(jsonb_agg(
        case when (env.value ->> 'id')::uuid = any(v_v2_ids) then
          env.value || jsonb_build_object(
            'spent_cents', coalesce(a.spent, 0),
            'remaining_cents',
              coalesce((env.value ->> 'available_budget_cents')::bigint, 0) - coalesce(a.spent, 0),
            'calculation_mode', 'v2',
            'manual_member_count', coalesce(a.manual_count, 0),
            'fx_missing_count', coalesce(a.fx_missing, 0),
            'fx_estimated_count', coalesce(a.fx_estimated, 0),
            'fx_provisional_count', coalesce(a.fx_provisional, 0),
            'v2_actual_spent_cents', coalesce(a.actual_spent, 0),
            'v2_projected_spent_cents', coalesce(a.projected_spent, 0),
            'v2_actual_member_count', coalesce(a.actual_count, 0),
            'v2_projected_member_count', coalesce(a.projected_count, 0),
            'v2_largest_actual_cents', greatest(coalesce(a.largest_actual, 0), 0),
            'v2_actual_gross_cents', coalesce(a.gross_actual, 0)
          )
        else env.value end
        order by env.ordinality
      ), '[]'::jsonb) as rows
      from jsonb_array_elements(coalesce(v_payload -> 'envelopes', '[]'::jsonb))
        with ordinality env(value, ordinality)
      left join agg a on a.env_id = (env.value ->> 'id')::uuid
    ),
    spent_entries as (
      select value as entry
      from jsonb_array_elements(coalesce(v_payload -> 'spent_by_envelope', '[]'::jsonb)) value
      where not ((value ->> 'envelope_id')::uuid = any(v_v2_ids))
      union all
      select jsonb_build_object('envelope_id', x, 'spent_cents', coalesce(a.spent, 0))
      from unnest(v_v2_ids) x
      left join agg a on a.env_id = x
      where x = any(v_envelope_ids)
    ),
    member_rows as (
      select distinct m ->> 'row_id' as row_id from jsonb_array_elements(v_members) m
    ),
    monthly_rows as (
      select value as row
      from jsonb_array_elements(coalesce(v_period_payload -> 'actual_expenses', '[]'::jsonb)) value
      union all
      select value as row
      from jsonb_array_elements(coalesce(v_period_payload -> 'projected_recurring_expenses', '[]'::jsonb)) value
    ),
    unassigned as (
      select mr.row, lower(trim(coalesce(mr.row ->> 'category', 'uncategorized'))) as category
      from monthly_rows mr
      where not exists (select 1 from member_rows x where x.row_id = mr.row ->> 'id')
    ),
    unassigned_totals as (
      select u.category, coalesce(sum((u.row ->> 'amount_cents')::bigint), 0)::bigint as amount_cents
      from unassigned u group by 1
    ),
    unassigned_groups as (
      select u.category, jsonb_agg(u.row order by (u.row ->> 'date')::date desc) as expenses
      from unassigned u group by 1
    )
    select v_payload || jsonb_build_object(
      'envelopes', (select rows from rebuilt),
      'spent_by_envelope', coalesce((
        select jsonb_agg(se.entry order by (se.entry ->> 'envelope_id')::uuid) from spent_entries se
      ), '[]'::jsonb),
      'uncategorized_totals', coalesce((
        select jsonb_agg(jsonb_build_object('category', t.category, 'amount_cents', t.amount_cents)
          order by t.amount_cents desc, t.category asc)
        from unassigned_totals t
      ), '[]'::jsonb),
      'uncategorized_expenses', coalesce((
        select jsonb_agg(jsonb_build_object('category', g.category, 'expenses', g.expenses)
          order by g.category asc)
        from unassigned_groups g
      ), '[]'::jsonb)
    ) into v_payload;
  end if;

  v_features := jsonb_build_object(
    'persistent_pockets',
      public.pocket_feature_active_v1('persistent_pockets', v_scope_kind, v_scope_id, v_budget_month),
    'transaction_assignments',
      public.pocket_feature_writes_enabled_v1('transaction_assignments')
      and public.pocket_feature_active_v1('transaction_assignments', v_scope_kind, v_scope_id, v_budget_month),
    'multi_currency_pockets',
      public.pocket_feature_writes_enabled_v1('multi_currency_pockets')
      and public.pocket_feature_active_v1('multi_currency_pockets', v_scope_kind, v_scope_id, v_budget_month),
    'members_capable',
      v_scope_kind = 'personal' or public.pocket_household_members_capable_v1(
        v_scope_id, public.pocket_required_client_capability_v1()
      ),
    'required_client_capability', public.pocket_required_client_capability_v1()
  );

  select coalesce(jsonb_agg(jsonb_build_object(
    'expense_id', a.expense_id, 'pocket_id', a.pocket_id, 'state', a.state,
    'revision', a.revision, 'updated_at', a.updated_at
  ) order by a.updated_at, a.id), '[]'::jsonb)
  into v_assignments
  from public.pocket_transaction_assignments a
  join public.expenses ex on ex.id = a.expense_id
  where a.state <> 'automatic'
    and a.pocket_id in (
      select e.rollover_group_id from public.budget_envelopes e where e.id = any(v_scope_envelope_ids)
    )
    and ex.deleted_at is null
    and ex.date >= v_period_start
    and ex.date < v_range_end
    -- Service-role readers bypass RLS: apply the same visibility explicitly.
    and (ex.user_id = p_user_id or ex.privacy_scope in ('full', 'balances_only'));

  -- Expenses of this cycle saved with an explicit Pocket (explicit-only).
  select coalesce(jsonb_agg(jsonb_build_object(
    'expense_id', p.expense_id, 'mode', p.mode, 'updated_at', p.updated_at
  ) order by p.updated_at, p.expense_id), '[]'::jsonb)
  into v_policies
  from public.pocket_transaction_policies p
  join public.expenses ex on ex.id = p.expense_id
  where ex.deleted_at is null
    and ex.date >= v_period_start
    and ex.date < v_range_end
    and (
      (v_scope_norm = 'personal' and ex.household_id is null and ex.user_id = p_user_id)
      or (v_scope_norm = 'portfolio' and ex.household_id = p_household_id and ex.user_id = p_user_id)
      or (v_scope_norm = 'household' and ex.household_id = p_household_id)
    )
    and (ex.user_id = p_user_id or ex.privacy_scope in ('full', 'balances_only'));

  select v_payload || jsonb_build_object(
    'envelopes', coalesce((
      select jsonb_agg(
        env.value || jsonb_build_object(
          'pocket_id', coalesce(env.value -> 'rollover_group_id', to_jsonb(e.rollover_group_id)),
          'currency_tracking', coalesce(e.currency_tracking, 'base'),
          'calculation_mode', coalesce(env.value ->> 'calculation_mode', 'legacy')
        )
        order by env.ordinality
      )
      from jsonb_array_elements(coalesce(v_payload -> 'envelopes', '[]'::jsonb))
        with ordinality env(value, ordinality)
      left join public.budget_envelopes e on e.id = nullif(env.value ->> 'id', '')::uuid
    ), '[]'::jsonb),
    'budget', case
      when jsonb_typeof(v_payload -> 'budget') = 'object' then
        (v_payload -> 'budget') || coalesce((
          select jsonb_build_object(
            'continued_from_budget_id', b.continued_from_budget_id,
            'is_continuation', b.continued_from_budget_id is not null
          )
          from public.budgets b
          where b.id = nullif(v_payload -> 'budget' ->> 'id', '')::uuid
        ), '{}'::jsonb)
      else v_payload -> 'budget'
    end,
    'pocket_features', v_features,
    'pocket_assignments', v_assignments,
    'pocket_membership_policies', v_policies
  ) into v_payload;

  return v_payload;
end;
$$;

commit;
