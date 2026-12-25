-- A Pocket month reads the stored plan and the entries once (performance after
-- 6.0.5).
--
-- get_pockets_month_v4 took 152 ms on average on Production, 23 % of all
-- database time. Two causes in get_pockets_month_v3, the same for every account:
--
-- * It looks up the month's Pockets by an id taken from JSON. Under row level
--   security PostgreSQL may not use the key for such a join, so it read the
--   Pockets of EVERY Space, twice per month read, and checked each of them
--   (84 of 129 ms for an account with 8 Pockets, before the shorter check that
--   came with 20261224100000). The work grew with the number of Spaces.
-- * It asked get_pockets_month_v1 three times for the stored plan. Each time
--   that function also read the entries and turned them into JSON that nobody
--   used.
--
-- 1. pocket_month_plan_v1 (new) is get_pockets_month_v1 without the entries. It
--    states the order in which the index returned amounts and categories so far.
-- 2. get_pockets_month_v2_financial_impl and get_pockets_month_v3 read the plan
--    from it. v3 looks up each Pocket by its key and doesn't ask twice for the
--    same month. The remaining text is verbatim from 20261220110000 and
--    20261228141000.
-- 3. Every Pocket has the new calculation since 20261215123000, so v3 no longer
--    asks for each month whether it has it.
--
-- No figure, right, signature, owner or grant changes. The one new field is
-- 'logo_url' in 'envelopes', which the apps fetched with a request of its own.
--
-- No longer called by anything: get_pockets_month_v1,
-- get_pockets_month_v2_legacy_impl, pocket_envelope_is_v2_v1. They stay until
-- the versions before 6.0.6 are gone.
--
-- Rollback: re-run the definitions from 20261220110000 and 20261228141000.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- The stored plan of one month in one currency: budget, Pockets, categories.
create or replace function public.pocket_month_plan_v1(
  p_user_id uuid,
  p_scope text,
  p_period_month date,
  p_household_id uuid,
  p_currency text,
  p_allow_currency_fallback boolean
) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_scope text;
  v_currency text;
  v_budget_id uuid;
  v_budget_currency text;
  v_budget_json jsonb;
  v_previous_budget_cents bigint;
  v_has_previous_month_pockets boolean := false;
  v_financial_month_start_day integer := public.user_financial_month_start_day(p_user_id);
  v_prev_month date;
  v_prev_budget_id uuid;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized pockets access'
      using errcode = '42501';
  end if;

  v_scope := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  if v_scope not in ('personal', 'portfolio', 'household') then
    raise exception 'Invalid pockets scope'
      using errcode = '22023';
  end if;

  if v_scope <> 'personal' then
    if p_household_id is null then
      raise exception 'Missing household_id for scoped pockets'
        using errcode = '22023';
    end if;

    if not exists (
      select 1
      from public.household_members hm
      where hm.household_id = p_household_id
        and hm.user_id = p_user_id
    ) then
      raise exception 'Unauthorized household pockets access'
        using errcode = '42501';
    end if;
  end if;

  v_currency := upper(coalesce(nullif(trim(p_currency), ''), 'USD'));

  with budget_exact as (
    select b.id, b.currency, b.total_budget_cents
    from public.budgets b
    where b.period_month = p_period_month
      and upper(b.currency) = v_currency
      and (
        (v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id)
      )
    order by b.updated_at desc nulls last, b.created_at desc nulls last
    limit 1
  ),
  budget_any_currency as (
    select b.id, b.currency, b.total_budget_cents
    from public.budgets b
    where p_allow_currency_fallback = true
      and not exists (select 1 from budget_exact)
      and b.period_month = p_period_month
      and (
        (v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id)
      )
    order by b.updated_at desc nulls last, b.created_at desc nulls last
    limit 1
  ),
  budget_final as (
    select * from budget_exact
    union all
    select * from budget_any_currency
    limit 1
  )
  select
    id,
    upper(currency),
    jsonb_build_object(
      'id', id,
      'currency', upper(currency),
      'period_month', p_period_month,
      'total_budget_cents', total_budget_cents
    )
  into
    v_budget_id,
    v_budget_currency,
    v_budget_json
  from budget_final;

  if v_budget_currency is not null and v_budget_currency <> '' then
    v_currency := v_budget_currency;
  end if;

  if v_budget_id is null then
    select b.total_budget_cents
    into v_previous_budget_cents
    from public.budgets b
    where b.period_month < p_period_month
      and upper(b.currency) = v_currency
      and (
        (v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id)
      )
    order by b.period_month desc
    limit 1;
  else
    v_previous_budget_cents := 0;
  end if;

  v_prev_month := public.previous_financial_cycle_start(p_period_month, v_financial_month_start_day);
  select b.id
  into v_prev_budget_id
  from public.budgets b
  where b.period_month = v_prev_month
    and upper(b.currency) = v_currency
    and (
      (v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
      or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
      or (v_scope = 'household' and b.household_id = p_household_id)
    )
  order by b.updated_at desc nulls last, b.created_at desc nulls last
  limit 1;

  if v_prev_budget_id is not null then
    v_has_previous_month_pockets := exists (
      select 1
      from public.budget_envelopes e
      where e.budget_id = v_prev_budget_id
        and upper(e.currency) = v_currency
        and (
          (v_scope in ('personal', 'portfolio') and e.user_id = p_user_id)
          or (v_scope = 'household' and e.household_id = p_household_id)
        )
      limit 1
    );
  end if;

  return (
    with envelope_rows as (
      select
        e.id,
        e.name,
        e.budget_amount_cents,
        e.household_id,
        upper(e.currency) as currency,
        e.icon,
        e.color,
        e.budget_id
      from public.budget_envelopes e
      where v_budget_id is not null
        and e.budget_id = v_budget_id
        and upper(e.currency) = v_currency
        and (
          (v_scope in ('personal', 'portfolio') and e.user_id = p_user_id)
          or (v_scope = 'household' and e.household_id = p_household_id)
        )
      order by e.name asc
    ),
    env_ids as (
      select coalesce(array_agg(id), '{}'::uuid[]) as ids
      from envelope_rows
    ),
    allocations_rows as (
      select ea.envelope_id, ea.amount_cents
      from public.envelope_allocations ea
      where ea.period_month = p_period_month
        and ea.envelope_id in (select unnest(ids) from env_ids)
    ),
    link_rows as (
      select l.envelope_id, l.category as stored, lower(trim(coalesce(l.category, ''))) as category
      from public.envelope_category_links l
      where l.envelope_id in (select unnest(ids) from env_ids)
    )
    select jsonb_build_object(
      'period_month', p_period_month,
      'selected_currency', v_currency,
      'budget', v_budget_json,
      'previous_budget_cents', coalesce(v_previous_budget_cents, 0),
      'has_previous_month_pockets', coalesce(v_has_previous_month_pockets, false),
      'envelopes', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', er.id,
            'name', er.name,
            'budget_amount_cents', er.budget_amount_cents,
            'household_id', er.household_id,
            'currency', er.currency,
            'icon', er.icon,
            'color', er.color,
            'budget_id', er.budget_id
          )
          order by er.name asc
        )
        from envelope_rows er
      ), '[]'::jsonb),
      'allocations', coalesce((
        select jsonb_agg(jsonb_build_object(
          'envelope_id', ar.envelope_id,
          'amount_cents', ar.amount_cents
        ) order by ar.envelope_id)
        from allocations_rows ar
      ), '[]'::jsonb),
      'category_links', coalesce((
        select jsonb_agg(jsonb_build_object(
          'envelope_id', lr.envelope_id,
          'category', lr.category
        ) order by lr.envelope_id, lr.stored)
        from link_rows lr
      ), '[]'::jsonb)
    )
  );
end;
$$;

revoke all on function public.pocket_month_plan_v1(uuid, text, date, uuid, text, boolean) from public, anon;
grant execute on function public.pocket_month_plan_v1(uuid, text, date, uuid, text, boolean) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_pockets_month_v2_financial_impl(p_user_id uuid, p_scope text, p_period_month date, p_household_id uuid DEFAULT NULL::uuid, p_currency text DEFAULT NULL::text, p_include_projected_recurring boolean DEFAULT true, p_allow_currency_fallback boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_payload JSONB;
  v_currency TEXT;
  v_scope TEXT := LOWER(COALESCE(NULLIF(TRIM(p_scope), ''), 'personal'));
  v_financial_month_start_day INTEGER;
  v_actual_expenses JSONB;
  v_spent_by_envelope JSONB;
  v_total_spend_cents BIGINT;
  v_uncategorized_totals JSONB;
  v_uncategorized_expenses JSONB;
BEGIN
  -- Only confirmed occurrences (actual rows) are spending. Clients up to
  -- 6.0.1 still ask for forecasts; they get actual spending as well.
  p_include_projected_recurring := FALSE;
  IF auth.role() IS DISTINCT FROM 'service_role'
    AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized pockets access' USING ERRCODE = '42501';
  END IF;
  IF p_household_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.household_members member
    WHERE member.household_id = p_household_id
      AND member.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'Unauthorized household pockets access'
      USING ERRCODE = '42501';
  END IF;

  -- Only the stored plan is needed: the figures are calculated below.
  v_payload := public.pocket_month_plan_v1(
    p_user_id => p_user_id,
    p_scope => p_scope,
    p_period_month => p_period_month,
    p_household_id => p_household_id,
    p_currency => p_currency,
    p_allow_currency_fallback => p_allow_currency_fallback
  ) || JSONB_BUILD_OBJECT('projected_recurring_expenses', '[]'::JSONB);

  v_currency := UPPER(COALESCE(v_payload ->> 'selected_currency', p_currency));
  v_financial_month_start_day := public.user_financial_month_start_day(p_user_id);

  SELECT COALESCE(
    JSONB_AGG(
      JSONB_BUILD_OBJECT(
        'id', e.id,
        'date', e.date,
        'amount_cents', ABS(e.amount_cents) * e.analytics_spending_multiplier,
        'currency', e.currency,
        'category', CASE
          WHEN e.user_id IS DISTINCT FROM p_user_id
            AND e.privacy_scope = 'balances_only' THEN 'uncategorized'
          ELSE e.category
        END,
        'household_id', e.household_id,
        'user_id', e.user_id,
        'split_group_id', e.split_group_id,
        'raw_text', CASE
          WHEN e.user_id IS DISTINCT FROM p_user_id
            AND e.privacy_scope = 'balances_only' THEN NULL
          ELSE e.raw_text
        END,
        'created_at', e.created_at,
        'updated_at', e.updated_at,
        'bank_account_id', e.bank_account_id,
        'type', e.type,
        'analytics_class', e.analytics_class,
        'analytics_is_final', e.analytics_is_final,
        'analytics_spending_multiplier', e.analytics_spending_multiplier,
        'analytics_counts_toward_income', e.analytics_counts_toward_income,
        'is_recurring', e.is_recurring
      )
      ORDER BY e.date, e.created_at, e.id
    ),
    '[]'::JSONB
  )
  INTO v_actual_expenses
  FROM public.expenses e
  WHERE e.deleted_at IS NULL
    AND COALESCE(e.is_recurring, FALSE) = FALSE
    AND e.analytics_is_final IS TRUE
    AND e.analytics_spending_multiplier <> 0
    AND UPPER(COALESCE(e.currency, '')) = v_currency
    AND e.date >= p_period_month
    AND e.date < public.next_financial_cycle_start(
      p_period_month,
      v_financial_month_start_day
    )
    AND (
      (v_scope = 'household' AND e.household_id = p_household_id)
      OR (
        v_scope = 'personal'
        AND e.user_id = p_user_id
        AND e.household_id IS NULL
      )
      OR (
        v_scope = 'portfolio'
        AND e.user_id = p_user_id
        AND e.household_id = p_household_id
      )
    )
    AND (
      e.user_id = p_user_id
      OR e.privacy_scope IN ('full', 'balances_only')
    );

  WITH actual_rows AS (
    SELECT
      LOWER(TRIM(COALESCE(value ->> 'category', 'uncategorized'))) AS category,
      COALESCE((value ->> 'amount_cents')::BIGINT, 0) AS amount_cents,
      value AS row_json
    FROM JSONB_ARRAY_ELEMENTS(COALESCE(v_actual_expenses, '[]'::JSONB)) value
  ), projected_rows AS (
    SELECT
      LOWER(TRIM(COALESCE(
        CASE
          WHEN template.user_id IS DISTINCT FROM p_user_id
            AND template.privacy_scope = 'balances_only' THEN 'uncategorized'
          ELSE projected.category
        END,
        'uncategorized'
      ))) AS category,
      ABS(projected.amount_cents)::BIGINT AS amount_cents,
      JSONB_BUILD_OBJECT(
        'id', projected.id,
        'date', projected.date,
        'amount_cents', ABS(projected.amount_cents),
        'currency', projected.currency,
        'category', CASE
          WHEN template.user_id IS DISTINCT FROM p_user_id
            AND template.privacy_scope = 'balances_only' THEN 'uncategorized'
          ELSE projected.category
        END,
        'household_id', projected.household_id,
        'user_id', projected.user_id,
        'raw_text', CASE
          WHEN template.user_id IS DISTINCT FROM p_user_id
            AND template.privacy_scope = 'balances_only' THEN NULL
          ELSE projected.raw_text
        END,
        'type', projected.type,
        'is_recurring', TRUE
      ) AS row_json
    FROM public.get_projected_scoped_recurring_expenses_v1(
      p_user_id,
      v_scope,
      p_household_id,
      v_currency,
      p_period_month,
      public.next_financial_cycle_start(
        p_period_month,
        v_financial_month_start_day
      ) - 1
    ) projected
    JOIN public.expenses template ON template.id = projected.recurring_id
    WHERE p_include_projected_recurring IS TRUE
      AND LOWER(COALESCE(projected.type, 'expense')) <> 'income'
      AND (
        template.user_id = p_user_id
        OR template.privacy_scope IN ('full', 'balances_only')
      )
  ), combined_rows AS (
    SELECT * FROM actual_rows
    UNION ALL
    SELECT * FROM projected_rows
  ), category_links AS (
    SELECT DISTINCT
      value ->> 'envelope_id' AS envelope_id,
      LOWER(TRIM(COALESCE(value ->> 'category', ''))) AS category
    FROM JSONB_ARRAY_ELEMENTS(
      COALESCE(v_payload -> 'category_links', '[]'::JSONB)
    ) value
  ), envelope_totals AS (
    SELECT link.envelope_id, COALESCE(SUM(row.amount_cents), 0)::BIGINT AS spent_cents
    FROM category_links link
    LEFT JOIN combined_rows row ON row.category = link.category
    GROUP BY link.envelope_id
  ), uncategorized AS (
    SELECT row.*
    FROM combined_rows row
    WHERE NOT EXISTS (
      SELECT 1 FROM category_links link WHERE link.category = row.category
    )
  ), uncategorized_grouped AS (
    SELECT category,
      SUM(amount_cents)::BIGINT AS amount_cents,
      JSONB_AGG(row_json ORDER BY row_json ->> 'date', row_json ->> 'id') AS expenses
    FROM uncategorized
    GROUP BY category
  )
  SELECT
    COALESCE((
      SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
        'envelope_id', envelope_id,
        'spent_cents', spent_cents
      ) ORDER BY envelope_id)
      FROM envelope_totals
    ), '[]'::JSONB),
    COALESCE((SELECT SUM(amount_cents) FROM combined_rows), 0)::BIGINT,
    COALESCE((
      SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
        'category', category,
        'amount_cents', amount_cents
      ) ORDER BY amount_cents DESC, category)
      FROM uncategorized_grouped
    ), '[]'::JSONB),
    COALESCE((
      SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
        'category', category,
        'expenses', expenses
      ) ORDER BY category)
      FROM uncategorized_grouped
    ), '[]'::JSONB)
  INTO v_spent_by_envelope, v_total_spend_cents,
    v_uncategorized_totals, v_uncategorized_expenses;

  RETURN v_payload || JSONB_BUILD_OBJECT(
    'actual_expenses', v_actual_expenses,
    'spent_by_envelope', v_spent_by_envelope,
    'total_spend_cents', v_total_spend_cents,
    'uncategorized_totals', v_uncategorized_totals,
    'uncategorized_expenses', v_uncategorized_expenses
  );
END;
$$;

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
  -- With the default start day the period above IS the anchor month.
  v_anchor_payload := case
    when v_period_start = v_budget_month then v_period_payload
    else public.pocket_month_plan_v1(
      p_user_id => p_user_id,
      p_scope => p_scope,
      p_period_month => v_budget_month,
      p_household_id => p_household_id,
      p_currency => p_currency,
      p_allow_currency_fallback => p_allow_currency_fallback
    )
  end;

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

  v_previous_payload := public.pocket_month_plan_v1(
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
    -- Each Pocket by its key. As a plain join, row level security made
    -- PostgreSQL read and check the Pockets of every Space there is.
    left join lateral (
      select own.* from public.budget_envelopes own
      where own.id = nullif(value ->> 'id', '')::uuid
      limit 1
    ) e on true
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
  -- One system (2026-12-15): the membership core computes every Pocket.
  v_v2_ids := v_scope_envelope_ids;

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
          'logo_url', e.logo_url,
          'calculation_mode', coalesce(env.value ->> 'calculation_mode', 'legacy')
        )
        order by env.ordinality
      )
      from jsonb_array_elements(coalesce(v_payload -> 'envelopes', '[]'::jsonb))
        with ordinality env(value, ordinality)
      left join lateral (
        select own.* from public.budget_envelopes own
        where own.id = nullif(env.value ->> 'id', '')::uuid
        limit 1
      ) e on true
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
