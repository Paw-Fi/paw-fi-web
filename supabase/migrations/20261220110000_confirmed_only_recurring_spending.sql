-- Owner rule (2026-12-17): a recurring occurrence is spending only once the
-- user confirms it (it then exists as an actual expense row). Unconfirmed
-- occurrences, upcoming or overdue, no longer count in Pocket spent,
-- remaining, unassigned totals, Pocket members or the Home budget header.
--
-- Before, get_pockets_month_v3/v4 and get_pocket_period_members_v1 added the
-- forecasts from get_projected_scoped_recurring_expenses_v1 whenever the
-- client sent p_include_projected_recurring = true, which Mobile and Desktop
-- did by default ("Count upcoming recurring payments as spent"). Installed
-- clients keep sending true, so the rule is enforced here:
--
-- 1. get_pockets_month_v2_financial_impl (the period payload of every month
--    read, v2/v3/v4 and get_pocket_month_for_actor_v1) treats the flag as
--    false. Body otherwise verbatim from 20261205000000 (baseline). The month
--    reply keeps its keys; projected_recurring_expenses is empty.
-- 2. pocket_envelope_members_v1 (V2 Pocket members of the month read and of
--    Pocket details) treats p_include_projected as false. Body otherwise
--    verbatim from 20261212090000_pockets_v2_explicit_selection.sql.
--
-- pocket_period_rows_v1 keeps honouring its flag: it is the row source, not a
-- spending total. Forecast surfaces that are labelled as upcoming (Recurring
-- page, chat projections) read the projection directly.
--
-- Signatures, owners and grants are unchanged (CREATE OR REPLACE).
--
-- Rollback: re-run both definitions from the migrations named above.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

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

  v_payload := public.get_pockets_month_v2_legacy_impl(
    p_user_id => p_user_id,
    p_scope => p_scope,
    p_period_month => p_period_month,
    p_household_id => p_household_id,
    p_currency => p_currency,
    p_include_projected_recurring => p_include_projected_recurring,
    p_allow_currency_fallback => p_allow_currency_fallback
  );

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
  -- Only confirmed occurrences (actual rows) are Pocket members. Clients up
  -- to 6.0.1 still ask for forecasts; they get actual members as well.
  p_include_projected := false;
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
  explicit_only as (
    select p.expense_id as p_expense_id
    from public.pocket_transaction_policies p
    where p.expense_id in (select r.expense_id from candidate_rows r where r.expense_id is not null)
  ),
  candidates as (
    select env.env_id, env.env_pocket_id, env.env_currency, r.*,
      (r.currency = env.env_currency or env.tracking = 'all') as currency_ok,
      exists (select 1 from explicit_only x where x.p_expense_id = r.expense_id) as is_explicit_only,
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
    case when c.currency_ok and c.is_automatic and not c.is_explicit_only
      then 'category' else 'manual' end
  from candidates c
  cross join lateral public.pocket_fx_convert_cents_v1(
    c.amount_cents, c.currency, c.env_currency, c.row_date
  ) fx
  where not c.is_excluded
    and (
      (c.currency_ok and c.is_automatic and not c.is_explicit_only)
      or (c.is_included and not c.is_projected)
    );
end;
$$;

commit;
