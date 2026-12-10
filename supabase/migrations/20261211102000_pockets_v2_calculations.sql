-- Pockets V2: authoritative membership and calculation.
--
-- One membership definition, used by the month read, the detail read and the
-- carry-over history:
--   1. eligibility: not deleted, not a recurring template, final, non-zero
--      spending effect (refunds are negative), inside the financial cycle, in
--      the Pocket's scope, visible to the reader (own, or full/balances-only),
--      and in the Pocket currency unless its currency_tracking is 'all';
--   2. an explicit exclusion removes it;
--   3. automatic category match includes it (counted once);
--   4. an explicit inclusion includes it;
--   5. otherwise it is not a member.
-- Projected recurring occurrences follow category matching only.
--
-- Legacy-state Pockets (no explicit assignment for their lineage and base
-- currency tracking) keep the exact pre-V2 expressions in every reader, so
-- their results are unchanged byte for byte. V2-state Pockets use the core.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Eligible spending rows of a scope and financial-cycle range. Filters match
-- get_pockets_month_v2_financial_impl (20260910103000) for actual rows and
-- its redacted, privacy-filtered projected rows.
create or replace function public.pocket_period_rows_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_range_start date,
  p_range_end date,
  p_currencies text[],
  p_include_projected boolean
) returns table (
  row_id text, expense_id uuid, recurring_id uuid, is_projected boolean,
  row_date date, category text, currency text, amount_cents bigint,
  user_id uuid, privacy_scope text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_currencies text[] := (select array_agg(distinct upper(c)) from unnest(p_currencies) c);
begin
  if auth.role() is distinct from 'service_role'
     and (auth.uid() is null or auth.uid() is distinct from p_user_id) then
    raise exception 'Unauthorized Pocket rows access' using errcode = '42501';
  end if;
  if v_scope not in ('personal', 'portfolio', 'household')
     or (v_scope = 'personal' and p_household_id is not null)
     or (v_scope <> 'personal' and not exists (
       select 1 from public.household_members m
       where m.household_id = p_household_id and m.user_id = p_user_id
     )) then
    raise exception 'Unauthorized Pocket rows scope' using errcode = '42501';
  end if;

  return query
  select e.id::text, e.id, null::uuid, false, e.date,
    case when e.user_id is distinct from p_user_id and e.privacy_scope = 'balances_only'
      then 'uncategorized' else e.category end,
    upper(coalesce(e.currency, '')),
    (abs(e.amount_cents) * e.analytics_spending_multiplier)::bigint,
    e.user_id, e.privacy_scope
  from public.expenses e
  where e.deleted_at is null
    and coalesce(e.is_recurring, false) = false
    and e.analytics_is_final is true
    and e.analytics_spending_multiplier <> 0
    and e.date >= p_range_start
    and e.date < p_range_end
    and (v_currencies is null or upper(coalesce(e.currency, '')) = any(v_currencies))
    and (
      (v_scope = 'household' and e.household_id = p_household_id)
      or (v_scope = 'personal' and e.user_id = p_user_id and e.household_id is null)
      or (v_scope = 'portfolio' and e.user_id = p_user_id and e.household_id = p_household_id)
    )
    and (e.user_id = p_user_id or e.privacy_scope in ('full', 'balances_only'));

  if p_include_projected then
    return query
    select p.id::text, null::uuid, p.recurring_id, true, p.date,
      case when template.user_id is distinct from p_user_id and template.privacy_scope = 'balances_only'
        then 'uncategorized' else p.category end,
      upper(coalesce(p.currency, '')),
      abs(p.amount_cents)::bigint,
      template.user_id, template.privacy_scope
    from public.get_projected_scoped_recurring_expenses_v1(
      p_user_id, v_scope, p_household_id,
      case when v_currencies is not null and cardinality(v_currencies) = 1 then v_currencies[1] else null end,
      p_range_start, p_range_end - 1
    ) p
    join public.expenses template on template.id = p.recurring_id
    where lower(coalesce(p.type, 'expense')) <> 'income'
      and (v_currencies is null or upper(coalesce(p.currency, '')) = any(v_currencies))
      and (template.user_id = p_user_id or template.privacy_scope in ('full', 'balances_only'));
  end if;
end;
$$;
revoke all on function public.pocket_period_rows_v1(uuid, text, uuid, date, date, text[], boolean) from public, anon;
grant execute on function public.pocket_period_rows_v1(uuid, text, uuid, date, date, text[], boolean) to authenticated, service_role;

-- Members of the given monthly Pocket instances over one financial cycle,
-- with each contribution in the Pocket's base currency.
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
  select case when bool_or(coalesce(e.currency_tracking, 'base') = 'all') then null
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
    join candidate_rows r on r.currency = env.env_currency or env.tracking = 'all'
  )
  select c.env_id, c.env_pocket_id, c.row_id, c.expense_id, c.recurring_id, c.is_projected,
    c.row_date, c.category, c.currency, c.amount_cents,
    fx.contribution_cents, fx.rate, fx.rate_date, fx.status,
    case when c.is_automatic then 'category' else 'manual' end
  from candidates c
  cross join lateral public.pocket_fx_convert_cents_v1(
    c.amount_cents, c.currency, c.env_currency, c.row_date
  ) fx
  where not c.is_excluded
    and (c.is_automatic or (c.is_included and not c.is_projected));
end;
$$;
revoke all on function public.pocket_envelope_members_v1(uuid, text, uuid, uuid[], date, date, boolean) from public, anon;
grant execute on function public.pocket_envelope_members_v1(uuid, text, uuid, uuid[], date, date, boolean) to authenticated, service_role;

-- True when a monthly Pocket instance needs the V2 calculation.
create or replace function public.pocket_envelope_is_v2_v1(p_envelope_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.budget_envelopes e
    where e.id = p_envelope_id
      and (
        coalesce(e.currency_tracking, 'base') = 'all'
        or exists (
          select 1 from public.pocket_transaction_assignments a
          where a.pocket_id = e.rollover_group_id and a.state <> 'automatic'
        )
      )
  );
$$;
revoke all on function public.pocket_envelope_is_v2_v1(uuid) from public, anon;
grant execute on function public.pocket_envelope_is_v2_v1(uuid) to authenticated, service_role;

-- get_pockets_month_v3: identical to 20261203141500 except the V2 continuation
-- call and the additive V2 post-processing block.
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
  rollover_rows as (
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
  v_v2_ids := array(
    select x from unnest(v_scope_envelope_ids) x where public.pocket_envelope_is_v2_v1(x)
  );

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
      v_scope_kind = 'personal' or public.pocket_household_members_capable_v1(v_scope_id, 1),
    'required_client_capability', 1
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
    and ex.date < v_range_end;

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
    'pocket_assignments', v_assignments
  ) into v_payload;

  return v_payload;
end;
$$;

-- get_pocket_rollover_cycles_v2: identical to 20261203141500 except the V2
-- membership/currency predicate, which reduces to the previous one for
-- legacy-state Pockets.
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
        and (upper(coalesce(ex.currency, '')) = v_currency or ec.tracking = 'all')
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
          exists (
            select 1
            from public.envelope_category_links l
            where l.envelope_id = ec.id
              and lower(trim(l.category)) = lower(trim(case
                when ex.user_id is distinct from p_user_id and ex.privacy_scope = 'balances_only'
                  then 'uncategorized'
                else coalesce(ex.category, 'uncategorized')
              end))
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

-- Pocket details for one financial cycle: the authoritative member list
-- (with converted contributions and how each row joined), and explicitly
-- removed rows so clients can offer "add back". Row display data (merchant,
-- notes, receipts) stays with the existing transaction feeds; this read never
-- returns more than the month read already exposes.
create or replace function public.get_pocket_period_members_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_budget_month date,
  p_pocket_id uuid,
  p_include_projected_recurring boolean default true
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_month date := date_trunc('month', p_budget_month)::date;
  v_start_day integer;
  v_period_start date;
  v_range_end date;
  v_envelope record;
  v_members jsonb;
  v_excluded jsonb;
  v_totals record;
  v_currencies text[];
begin
  if auth.uid() is null or auth.uid() is distinct from p_user_id then
    raise exception 'Unauthorized Pocket details access' using errcode = '42501';
  end if;
  if p_budget_month is null or p_pocket_id is null then
    raise exception 'Missing Pocket period or identity' using errcode = '22023';
  end if;
  if v_scope not in ('personal', 'portfolio', 'household')
     or (v_scope = 'personal' and p_household_id is not null)
     or (v_scope <> 'personal' and not exists (
       select 1 from public.household_members m
       where m.household_id = p_household_id and m.user_id = p_user_id
     )) then
    raise exception 'Unauthorized Pocket details scope' using errcode = '42501';
  end if;

  perform public.ensure_pocket_months_safe_v1(p_user_id, v_scope, p_household_id, v_month);

  v_start_day := public.user_financial_month_start_day(p_user_id);
  v_period_start := public.financial_cycle_start_for_month(v_month, v_start_day);
  v_range_end := public.next_financial_cycle_start(v_period_start, v_start_day);

  select e.id, e.name, upper(e.currency) as currency,
    coalesce(e.currency_tracking, 'base') as tracking
  into v_envelope
  from public.budgets b
  join public.budget_envelopes e on e.budget_id = b.id
  where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
    and date_trunc('month', b.period_month)::date = v_month
    and e.rollover_group_id = p_pocket_id
    and (
      (v_scope in ('personal', 'portfolio') and e.user_id = p_user_id)
      or (v_scope = 'household' and e.household_id = p_household_id)
    )
  order by (b.period_month = date_trunc('month', b.period_month)::date) desc,
    e.updated_at desc nulls last, e.created_at desc nulls last, e.id
  limit 1;

  if not found then
    return jsonb_build_object(
      'pocket_id', p_pocket_id, 'envelope_id', null, 'period_start', v_period_start,
      'period_end', v_range_end - 1, 'members', '[]'::jsonb, 'excluded', '[]'::jsonb
    );
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'row_id', m.row_id, 'expense_id', m.expense_id, 'recurring_id', m.recurring_id,
      'is_projected', m.is_projected, 'date', m.row_date, 'category', m.category,
      'currency', m.currency, 'amount_cents', m.amount_cents,
      'contribution_cents', m.contribution_cents, 'fx_rate', m.fx_rate,
      'fx_rate_date', m.fx_rate_date, 'fx_status', m.fx_status,
      'membership', m.membership
    ) order by m.row_date desc, m.row_id desc), '[]'::jsonb)
  into v_members
  from public.pocket_envelope_members_v1(
    p_user_id, v_scope, p_household_id, array[v_envelope.id],
    v_period_start, v_range_end, p_include_projected_recurring
  ) m;

  select coalesce(sum((m ->> 'contribution_cents')::bigint), 0)::bigint as spent,
    count(*) filter (where m ->> 'fx_status' = 'missing') as fx_missing,
    count(*) filter (where m ->> 'fx_status' = 'estimated') as fx_estimated,
    count(*) filter (where m ->> 'fx_status' = 'provisional') as fx_provisional
  into v_totals
  from jsonb_array_elements(v_members) m;

  v_currencies := case when v_envelope.tracking = 'all' then null else array[v_envelope.currency] end;
  select coalesce(jsonb_agg(jsonb_build_object(
      'expense_id', r.expense_id, 'date', r.row_date, 'category', r.category,
      'currency', r.currency, 'amount_cents', r.amount_cents,
      'revision', a.revision, 'updated_at', a.updated_at
    ) order by r.row_date desc, r.row_id desc), '[]'::jsonb)
  into v_excluded
  from public.pocket_transaction_assignments a
  join public.pocket_period_rows_v1(
    p_user_id, v_scope, p_household_id, v_period_start, v_range_end, v_currencies, false
  ) r on r.expense_id = a.expense_id
  where a.pocket_id = p_pocket_id and a.state = 'exclude';

  return jsonb_build_object(
    'pocket_id', p_pocket_id,
    'envelope_id', v_envelope.id,
    'name', v_envelope.name,
    'currency', v_envelope.currency,
    'currency_tracking', v_envelope.tracking,
    'calculation_mode', case when public.pocket_envelope_is_v2_v1(v_envelope.id) then 'v2' else 'legacy' end,
    'period_start', v_period_start,
    'period_end', v_range_end - 1,
    'spent_cents', v_totals.spent,
    'fx_missing_count', v_totals.fx_missing,
    'fx_estimated_count', v_totals.fx_estimated,
    'fx_provisional_count', v_totals.fx_provisional,
    'members', v_members,
    'excluded', v_excluded
  );
end;
$$;
revoke all on function public.get_pocket_period_members_v1(uuid, text, uuid, date, uuid, boolean) from public, anon;
grant execute on function public.get_pocket_period_members_v1(uuid, text, uuid, date, uuid, boolean) to authenticated;

commit;
