-- Rollovers are derived on read from source spending and each saved Pocket
-- cycle. Version 2 corrects the actual-spending basis without rewriting history.
-- The existing Pocket month receipt retains the actor, revision, request and
-- previous/new override values atomically with the change.
alter table public.budget_envelopes add column if not exists carry_override_cents bigint;

create or replace function public.guard_pocket_carry_override_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') and (
    (tg_op = 'INSERT' and new.carry_override_cents is not null)
    or (tg_op = 'UPDATE' and new.carry_override_cents is distinct from old.carry_override_cents)
  ) then
    raise exception 'Carry-over changes require the revisioned Pocket save' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger guard_pocket_carry_override_write
before insert or update of carry_override_cents on public.budget_envelopes
for each row execute function public.guard_pocket_carry_override_write();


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
        e.carry_override_cents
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
    select ec.*, spend.cents as spent_cents
    from envelope_cycles ec
    cross join lateral (
      select coalesce(sum(abs(ex.amount_cents::bigint) * ex.analytics_spending_multiplier), 0)::bigint as cents
      from public.expenses ex
      where ex.deleted_at is null
        and ex.is_recurring is not true
        and ex.analytics_is_final is true
        and ex.analytics_spending_multiplier <> 0
        and upper(coalesce(ex.currency, '')) = v_currency
        and ex.date >= ec.period_start
        and ex.date < public.next_financial_cycle_start(ec.period_start, v_start_day)
        and (
          (v_scope = 'household' and ex.household_id = p_household_id)
          or (v_scope = 'personal' and ex.user_id = p_user_id and ex.household_id is null)
          or (v_scope = 'portfolio' and ex.user_id = p_user_id and ex.household_id = p_household_id)
        )
        and (ex.user_id = p_user_id or ex.privacy_scope in ('full', 'balances_only'))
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
      'rollover_calculation_version', 2
    );
    return next;
  end loop;
end;
$$;

revoke all on function public.get_pocket_rollover_cycles_v2(uuid, text, uuid, text, text, uuid, date)
  from public, anon;
grant execute on function public.get_pocket_rollover_cycles_v2(uuid, text, uuid, text, text, uuid, date)
  to authenticated, service_role;

create or replace function public.calculate_pocket_rollover_carry_v2(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_currency text,
  p_envelope_name text,
  p_rollover_group_id uuid,
  p_budget_month date
) returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce((
    select c.outgoing_cents
    from public.get_pocket_rollover_cycles_v2(
      p_user_id, p_scope, p_household_id, p_currency, p_envelope_name,
      p_rollover_group_id, (date_trunc('month', p_budget_month)::date - interval '1 month')::date
    ) c
    order by c.budget_month desc
    limit 1
  ), 0);
$$;

create or replace function public.get_pocket_rollover_history_v2(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_currency text,
  p_rollover_group_id uuid,
  p_budget_month date,
  p_limit_months integer default 12
) returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized pocket rollover history access' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(c.details order by c.budget_month)
    from (
      select cycle.budget_month, cycle.details
      from public.get_pocket_rollover_cycles_v2(
        p_user_id, p_scope, p_household_id, p_currency, null, p_rollover_group_id, p_budget_month
      ) cycle
      order by cycle.budget_month desc
      limit greatest(1, least(coalesce(p_limit_months, 12), 36))
    ) c
  ), '[]'::jsonb);
end;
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
begin
  if p_budget_month is null then
    raise exception 'Missing budget month'
      using errcode = '22023';
  end if;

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

  return v_payload;
end;
$$;

create or replace function public.get_pocket_rollover_breakdown_v2(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_currency text,
  p_rollover_group_id uuid,
  p_budget_month date
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_history jsonb;
  v_current jsonb;
  v_next_period date;
begin
  v_history := public.get_pocket_rollover_history_v2(
    p_user_id,
    p_scope,
    p_household_id,
    p_currency,
    p_rollover_group_id,
    p_budget_month,
    12
  );
  select item into v_current
  from jsonb_array_elements(v_history) item
  where (item ->> 'budget_month')::date = date_trunc('month', p_budget_month)::date;
  v_current := coalesce(v_current, '{}'::jsonb);
  v_next_period := public.next_financial_cycle_start(
    coalesce((v_current ->> 'period_month')::date, public.financial_cycle_start_for_month(p_budget_month, public.user_financial_month_start_day(p_user_id))),
    public.user_financial_month_start_day(p_user_id)
  );

  return jsonb_build_object(
    'period_month', coalesce(v_current ->> 'period_month', p_budget_month::text),
    'currency', upper(coalesce(nullif(trim(p_currency), ''), 'USD')),
    'total_incoming_rollover_cents', coalesce((v_current ->> 'automatic_incoming_cents')::bigint, 0),
    'opening_rollover_cents', coalesce((v_current ->> 'opening_rollover_cents')::bigint, 0),
    'current_rollover_total_cents', coalesce((v_current ->> 'effective_carry_over_cents')::bigint, 0),
    'carry_override_cents', v_current -> 'carry_override_cents',
    'rollover_calculation_version', 2,
    'contributions', '[]'::jsonb,
    'adjustments', '[]'::jsonb,
    'monthly_history', v_history,
    'warnings', '[]'::jsonb,
    'next_month_preview', jsonb_build_object(
      'period_month', v_next_period,
      'raw_carry_cents', coalesce((v_current ->> 'remaining_cents')::bigint, 0),
      'carry_cents', coalesce((v_current ->> 'carry_to_next_cents')::bigint, 0),
      'cap_applied_cents', coalesce((v_current ->> 'cap_applied_cents')::bigint, 0),
      'negative_dropped_cents', coalesce((v_current ->> 'negative_dropped_cents')::bigint, 0),
      'rollover_negative', coalesce((v_current ->> 'rollover_negative')::boolean, false),
      'rollover_cap_cents', (v_current ->> 'rollover_cap_cents')::bigint
    )
  );
end;
$$;

create or replace function public.save_pockets_month_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_period_month date,
  p_currency text,
  p_expected_revision bigint,
  p_mutation_id text,
  p_snapshot jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_scope_kind text;
  v_scope_id uuid;
  v_period_month date;
  v_currency text;
  v_revision bigint;
  v_next_revision bigint;
  v_request jsonb;
  v_receipt jsonb;
  v_budget_id uuid;
  v_candidate_budget_id uuid;
  v_total_budget_cents bigint;
  v_pocket jsonb;
  v_pocket_id uuid;
  v_resolved_pocket_id uuid;
  v_pockets jsonb;
  v_categories jsonb;
  v_category text;
  v_delete_id uuid;
  v_deleted_ids jsonb;
  v_kept_ids uuid[] := array[]::uuid[];
  v_sibling_allocations jsonb;
  v_delete_result jsonb;
  v_replaced_ids jsonb := '[]'::jsonb;
  v_id_map jsonb := '{}'::jsonb;
  v_response jsonb;
  v_now timestamptz := now();
  v_previous_write_scope text;
  v_previous_override bigint;
  v_next_override bigint;
  v_local_date date;
  v_active_period date;
  v_start_day integer;
  v_rollover_enabled boolean;
  v_carry_changes jsonb := '[]'::jsonb;
  v_carry_only boolean := coalesce(p_snapshot -> 'carryOverridesOnly' = 'true'::jsonb, false);
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Pocket scope does not belong to the authenticated user'
      using errcode = '42501';
  end if;
  if p_period_month is null then
    raise exception 'Missing Pocket period' using errcode = '22023';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'Invalid expected Pocket revision' using errcode = '22023';
  end if;
  if p_mutation_id is null or length(trim(p_mutation_id)) = 0 or length(p_mutation_id) > 200 then
    raise exception 'Invalid Pocket mutation id' using errcode = '22023';
  end if;
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object'
     or jsonb_typeof(coalesce(p_snapshot -> 'pockets', '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_snapshot -> 'deletedPocketIds', '[]'::jsonb)) <> 'array' then
    raise exception 'Invalid Pocket snapshot' using errcode = '22023';
  end if;
  if v_scope not in ('personal', 'portfolio', 'household') then
    raise exception 'Invalid Pocket scope' using errcode = '22023';
  end if;
  if v_scope = 'personal' then
    if p_household_id is not null then
      raise exception 'Personal Pocket scope cannot include a household'
        using errcode = '22023';
    end if;
    v_scope_kind := 'personal';
    v_scope_id := p_user_id;
  else
    if p_household_id is null then
      raise exception 'Missing household id' using errcode = '22023';
    end if;
    if not public.is_member_of_household(p_household_id) then
      raise exception 'Not authorized to edit this household Pocket plan'
        using errcode = '42501';
    end if;
    v_scope_kind := 'household';
    v_scope_id := p_household_id;
  end if;

  -- Mobile sends the selected financial-cycle start (which can be any day of
  -- the month), while the canonical budget and allocation rows are keyed by
  -- the first day of the anchor calendar month. Match get_pockets_month_v3.
  v_period_month := date_trunc('month', p_period_month)::date;
  v_currency := upper(trim(coalesce(p_currency, '')));
  if v_currency !~ '^[A-Z]{3}$' then
    raise exception 'Invalid Pocket currency' using errcode = '22023';
  end if;
  v_total_budget_cents := coalesce((p_snapshot ->> 'totalBudgetCents')::bigint, 0);
  if v_total_budget_cents < 0 then
    raise exception 'Pocket budget cannot be negative' using errcode = '22023';
  end if;
  v_pockets := coalesce(p_snapshot -> 'pockets', '[]'::jsonb);
  v_deleted_ids := coalesce(p_snapshot -> 'deletedPocketIds', '[]'::jsonb);
  if v_carry_only and (
    jsonb_typeof(v_pockets) is distinct from 'array'
    or v_pockets = '[]'::jsonb
    or v_deleted_ids <> '[]'::jsonb
    or p_snapshot -> 'replaceMissingPockets' = 'true'::jsonb
  ) then
    raise exception 'Invalid carry-over edit' using errcode = '22023';
  end if;
  v_sibling_allocations := (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', item ->> 'id',
      'amountCents', coalesce((item ->> 'budgetAmountCents')::bigint, 0)
    )), '[]'::jsonb)
    from jsonb_array_elements(v_pockets) item
    where coalesce(item ->> 'id', '') ~* '^[0-9a-f-]{36}$'
  );

  -- Serialize reuse of an actor mutation key even if a malformed caller tries
  -- to submit the same key for two different Pocket scopes.
  perform pg_advisory_xact_lock(hashtextextended(
    'pocket-mutation:' || p_user_id::text || ':' || trim(p_mutation_id),
    0
  ));

  -- Serialize first creation and all later writes for the same persisted scope.
  perform pg_advisory_xact_lock(hashtextextended(
    v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_period_month::text,
    0
  ));

  v_request := jsonb_build_object(
    'scope', v_scope,
    'householdId', p_household_id,
    'periodMonth', v_period_month,
    'currency', v_currency,
    'expectedRevision', p_expected_revision,
    'snapshot', p_snapshot
  );
  select mr.response_payload into v_receipt
  from public.pocket_month_mutation_receipts mr
  where mr.actor_id = p_user_id and mr.mutation_id = p_mutation_id
  for update;
  if found then
    if (select mr.request_payload
        from public.pocket_month_mutation_receipts mr
        where mr.actor_id = p_user_id and mr.mutation_id = p_mutation_id) <> v_request then
      raise exception 'Pocket mutation id was reused with a different request'
        using errcode = '22023';
    end if;
    return v_receipt;
  end if;

  if v_scope_kind = 'personal' then
    select b.id into v_budget_id
    from public.budgets b
    where b.user_id = p_user_id
      and b.household_id is null
      and upper(b.currency) = v_currency
      and b.period_month = v_period_month
    for no key update;
  elsif v_scope = 'portfolio' then
    select b.id into v_budget_id
    from public.budgets b
    where b.user_id = p_user_id
      and b.household_id = p_household_id
      and upper(b.currency) = v_currency
      and b.period_month = v_period_month
    for no key update;
  else
    select b.id into v_budget_id
    from public.budgets b
    where b.household_id = p_household_id
      and upper(b.currency) = v_currency
      and b.period_month = v_period_month
    for no key update;
  end if;

  -- Older clients sometimes stored the financial-cycle start date in
  -- budgets.period_month. When the active client supplies that exact budget
  -- row, normalize it inside this same revision-checked transaction instead
  -- of issuing an unversioned table update before the snapshot save.
  if v_budget_id is null
     and nullif(p_snapshot ->> 'budgetId', '') is not null then
    begin
      v_candidate_budget_id := (p_snapshot ->> 'budgetId')::uuid;
    exception when invalid_text_representation then
      v_candidate_budget_id := null;
    end;
    if v_candidate_budget_id is not null then
      if v_scope_kind = 'personal' then
        select b.id into v_budget_id
        from public.budgets b
        where b.id = v_candidate_budget_id
          and b.user_id = p_user_id
          and b.household_id is null
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_period_month
        for no key update;
      else
        select b.id into v_budget_id
        from public.budgets b
        where b.id = v_candidate_budget_id
          and b.household_id = p_household_id
          and (v_scope <> 'portfolio' or b.user_id = p_user_id)
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_period_month
        for no key update;
      end if;
    end if;
  end if;

  -- Lock extant financial rows before the revision row. A released table
  -- writer locks its edited row before its BEFORE trigger advances the token;
  -- using the same order avoids a row/revision deadlock with the CAS writer.
  -- NO KEY UPDATE also permits unrelated FK inserts to reach their revision
  -- trigger before they insert, rather than holding a parent-key lock.
  if v_budget_id is not null then
    perform e.id from public.budget_envelopes e
      where e.budget_id = v_budget_id order by e.id for no key update;
    perform a.id from public.envelope_allocations a
      join public.budget_envelopes e on e.id = a.envelope_id
      where e.budget_id = v_budget_id order by a.id for no key update of a;
    perform l.id from public.envelope_category_links l
      join public.budget_envelopes e on e.id = l.envelope_id
      where e.budget_id = v_budget_id order by l.id for no key update of l;
  end if;

  insert into public.pocket_month_revisions (
    scope_kind, scope_id, currency, period_month, revision, updated_at
  ) values (
    v_scope_kind, v_scope_id, v_currency, v_period_month, 0, v_now
  ) on conflict (scope_kind, scope_id, currency, period_month) do nothing;
  select r.revision into v_revision
  from public.pocket_month_revisions r
  where r.scope_kind = v_scope_kind
    and r.scope_id = v_scope_id
    and r.currency = v_currency
    and r.period_month = v_period_month
  for update;

  if v_revision <> p_expected_revision then
    return jsonb_build_object(
      'success', false,
      'code', 'REVISION_CONFLICT',
      'expectedRevision', p_expected_revision,
      'currentRevision', v_revision
    );
  end if;

  -- Table writers from released clients also advance revisions. Suppress
  -- only this snapshot's exact scope; other affected months still advance.
  v_previous_write_scope := current_setting('moneko.pocket_write_scope', true);
  perform set_config('moneko.pocket_write_scope',
    v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_period_month::text,
    true);

  if v_carry_only then
    if v_budget_id is null then
      raise exception 'Carry-over requires an existing Pocket budget' using errcode = '22023';
    end if;
  else
    if v_budget_id is not null then
      update public.budgets set period_month = v_period_month, updated_at = v_now
        where id = v_budget_id and period_month <> v_period_month;
    end if;

    if v_budget_id is null then
      insert into public.budgets (
        user_id, household_id, currency, period_month,
        total_budget_cents, updated_at
      ) values (
        p_user_id,
        case when v_scope_kind = 'personal' then null else p_household_id end,
        v_currency,
        v_period_month,
        v_total_budget_cents,
        v_now
      ) returning id into v_budget_id;
    else
      update public.budgets
      set total_budget_cents = v_total_budget_cents,
          updated_at = v_now
      where id = v_budget_id;
    end if;

  end if;

  for v_pocket in select value from jsonb_array_elements(v_pockets)
  loop
    if jsonb_typeof(v_pocket) <> 'object'
       or (not v_carry_only and nullif(trim(v_pocket ->> 'name'), '') is null) then
      raise exception 'Pocket name is required' using errcode = '22023';
    end if;
    if coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0) < 0 then
      raise exception 'Pocket amount cannot be negative' using errcode = '22023';
    end if;
    if nullif(v_pocket ->> 'currency', '') is not null
       and upper(trim(v_pocket ->> 'currency')) <> v_currency then
      raise exception 'Pocket currency does not match its budget'
        using errcode = '22023';
    end if;

    v_pocket_id := null;
    if coalesce(v_pocket ->> 'id', '') !~ '^optimistic-' then
      begin
        v_pocket_id := nullif(v_pocket ->> 'id', '')::uuid;
      exception when invalid_text_representation then
        v_pocket_id := null;
      end;
    end if;

    if v_carry_only and (v_pocket_id is null or not (v_pocket ? 'carryOverrideCents')) then
      raise exception 'Carry-over requires an existing Pocket and an amount or reset'
        using errcode = '22023';
    end if;

    if v_pocket ? 'carryOverrideCents' then
      if jsonb_typeof(v_pocket -> 'carryOverrideCents') not in ('number', 'null') then
        raise exception 'Carry-over must be integer cents or null' using errcode = '22023';
      end if;
      v_next_override := (v_pocket ->> 'carryOverrideCents')::bigint;
      if v_next_override is not null and
         v_next_override not between -9007199254740991 and 9007199254740991 then
        raise exception 'Carry-over amount is outside the supported range' using errcode = '22023';
      end if;
      select e.carry_override_cents, e.rollover_enabled
        into v_previous_override, v_rollover_enabled
      from public.budget_envelopes e
      where e.id = v_pocket_id and e.budget_id = v_budget_id
      for update;
      if v_carry_only or v_next_override is distinct from v_previous_override then
        if not found or not coalesce(v_rollover_enabled, false) or
           not coalesce((v_pocket ->> 'rolloverEnabled')::boolean, true) then
          raise exception 'Carry-over requires an existing rollover-enabled Pocket' using errcode = '22023';
        end if;
        v_local_date := public.recurring_recipient_wall_now_v1(p_user_id, v_now)::date;
        v_start_day := public.user_financial_month_start_day(p_user_id);
        v_active_period := date_trunc('month', v_local_date)::date;
        if v_local_date < public.financial_cycle_start_for_month(v_active_period, v_start_day) then
          v_active_period := (v_active_period - interval '1 month')::date;
        end if;
        if v_active_period <> v_period_month then
          raise exception 'This carry-over edit belongs to a previous financial cycle' using errcode = '22023';
        end if;
        if v_next_override is distinct from v_previous_override then
          v_carry_changes := v_carry_changes || jsonb_build_array(jsonb_build_object(
            'pocketId', v_pocket_id,
            'previousOverrideCents', v_previous_override,
            'overrideCents', v_next_override,
            'calculationVersion', 2
          ));
        end if;
      end if;
    end if;

    if v_carry_only then
      update public.budget_envelopes e
      set carry_override_cents = v_next_override
      where e.id = v_pocket_id
        and e.budget_id = v_budget_id
        and upper(e.currency) = v_currency
        and (
          (v_scope_kind = 'personal' and e.user_id = p_user_id and e.household_id is null)
          or (v_scope_kind = 'household' and e.household_id = p_household_id)
        );
      if not found then
        raise exception 'Pocket does not belong to this budget scope' using errcode = '42501';
      end if;
      continue;
    end if;

    if v_pocket_id is null then
      insert into public.budget_envelopes (
        user_id, budget_id, household_id, name, budget_amount_cents,
        currency, icon, color, logo_url, rollover_group_id, rollover_enabled,
        rollover_negative, rollover_cap_cents, opening_rollover_cents,
        updated_at
      ) values (
        p_user_id,
        v_budget_id,
        case when v_scope_kind = 'personal' then null else p_household_id end,
        trim(v_pocket ->> 'name'),
        coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
        v_currency,
        nullif(v_pocket ->> 'icon', ''),
        nullif(v_pocket ->> 'color', ''),
        nullif(v_pocket ->> 'logoUrl', ''),
        coalesce(nullif(v_pocket ->> 'rolloverGroupId', '')::uuid, gen_random_uuid()),
        coalesce((v_pocket ->> 'rolloverEnabled')::boolean, false),
        coalesce((v_pocket ->> 'rolloverNegative')::boolean, false),
        nullif(v_pocket ->> 'rolloverCapCents', '')::bigint,
        coalesce((v_pocket ->> 'openingRolloverCents')::bigint, 0),
        v_now
      ) on conflict (budget_id, name) do update set
        budget_amount_cents = excluded.budget_amount_cents,
        currency = excluded.currency,
        icon = excluded.icon,
        color = excluded.color,
        logo_url = excluded.logo_url,
        rollover_group_id = case
          when nullif(v_pocket ->> 'rolloverGroupId', '') is not null
            then excluded.rollover_group_id
          else budget_envelopes.rollover_group_id
        end,
        rollover_enabled = excluded.rollover_enabled,
        rollover_negative = excluded.rollover_negative,
        rollover_cap_cents = excluded.rollover_cap_cents,
        opening_rollover_cents = excluded.opening_rollover_cents,
        updated_at = excluded.updated_at
      returning id into v_resolved_pocket_id;
      if nullif(v_pocket ->> 'id', '') is not null then
        v_id_map := v_id_map || jsonb_build_object(v_pocket ->> 'id', v_resolved_pocket_id);
      end if;
    else
      update public.budget_envelopes e
      set user_id = case
            when v_scope_kind = 'personal' then p_user_id
            else e.user_id
          end,
          budget_id = v_budget_id,
          household_id = case when v_scope_kind = 'personal' then null else p_household_id end,
          name = trim(v_pocket ->> 'name'),
          budget_amount_cents = coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
          currency = v_currency,
          icon = case when v_pocket ? 'icon' then nullif(v_pocket ->> 'icon', '') else e.icon end,
          color = case when v_pocket ? 'color' then nullif(v_pocket ->> 'color', '') else e.color end,
          logo_url = case when v_pocket ? 'logoUrl' then nullif(v_pocket ->> 'logoUrl', '') else e.logo_url end,
          rollover_group_id = coalesce(nullif(v_pocket ->> 'rolloverGroupId', '')::uuid, e.rollover_group_id),
          rollover_enabled = case when v_pocket ? 'rolloverEnabled' then (v_pocket ->> 'rolloverEnabled')::boolean else e.rollover_enabled end,
          rollover_negative = case when v_pocket ? 'rolloverNegative' then (v_pocket ->> 'rolloverNegative')::boolean else e.rollover_negative end,
          rollover_cap_cents = case when v_pocket ? 'rolloverCapCents' then nullif(v_pocket ->> 'rolloverCapCents', '')::bigint else e.rollover_cap_cents end,
          opening_rollover_cents = case when v_pocket ? 'openingRolloverCents' then coalesce((v_pocket ->> 'openingRolloverCents')::bigint, 0) else e.opening_rollover_cents end,
          carry_override_cents = case when v_pocket ? 'carryOverrideCents' then v_next_override else e.carry_override_cents end,
          updated_at = v_now
      where e.id = v_pocket_id
        and e.budget_id = v_budget_id
        and (
          (
            v_scope_kind = 'personal'
            and e.user_id = p_user_id
            and e.household_id is null
          )
          or (
            v_scope_kind = 'household'
            and e.household_id = p_household_id
          )
        )
      returning e.id into v_resolved_pocket_id;
      if v_resolved_pocket_id is null then
        raise exception 'Pocket does not belong to this budget scope'
          using errcode = '42501';
      end if;
    end if;

    insert into public.envelope_allocations (
      envelope_id, period_month, amount_cents, carryover_policy, updated_at
    ) values (
      v_resolved_pocket_id,
      v_period_month,
      coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
      'carryover',
      v_now
    ) on conflict (envelope_id, period_month) do update set
      amount_cents = excluded.amount_cents,
      carryover_policy = case
        when v_pocket ? 'carryOverrideCents'
          then envelope_allocations.carryover_policy
        else excluded.carryover_policy
      end,
      updated_at = excluded.updated_at;
    v_kept_ids := array_append(v_kept_ids, v_resolved_pocket_id);

    if coalesce((p_snapshot ->> 'replaceCategories')::boolean, true) then
      delete from public.envelope_category_links l
      where l.envelope_id = v_resolved_pocket_id;
    end if;
    v_categories := coalesce(v_pocket -> 'categories', '[]'::jsonb);
    if jsonb_typeof(v_categories) <> 'array' then
      raise exception 'Pocket categories must be an array' using errcode = '22023';
    end if;
    for v_category in
      select distinct lower(trim(value #>> '{}'))
      from jsonb_array_elements(v_categories)
      where nullif(trim(value #>> '{}'), '') is not null
    loop
      insert into public.envelope_category_links (envelope_id, category, updated_at)
      values (v_resolved_pocket_id, v_category, v_now)
      on conflict (envelope_id, category) do update set updated_at = excluded.updated_at;
    end loop;
  end loop;

  if not v_carry_only then
    select coalesce(jsonb_agg(value), '[]'::jsonb)
    into v_deleted_ids
    from jsonb_array_elements(v_deleted_ids) value;
    for v_delete_id in
      select distinct nullif(value #>> '{}', '')::uuid
      from jsonb_array_elements(v_deleted_ids) value
      where coalesce(value #>> '{}', '') ~* '^[0-9a-f-]{36}$'
    loop
      v_delete_result := public.delete_pocket_envelope_with_allocations(
        v_delete_id,
        v_budget_id,
        v_period_month,
        v_sibling_allocations
      );
      if coalesce((v_delete_result ->> 'success')::boolean, false) = false then
        raise exception 'Pocket deletion failed: %', coalesce(v_delete_result ->> 'error', 'unknown error')
          using errcode = 'P0001';
      end if;
    end loop;

    if coalesce((p_snapshot ->> 'replaceMissingPockets')::boolean, false) then
      for v_delete_id in
        select e.id
        from public.budget_envelopes e
        where e.budget_id = v_budget_id
          and not (e.id = any(v_kept_ids))
        union
        select nullif(value #>> '{}', '')::uuid
        from jsonb_array_elements(v_deleted_ids) value
        where coalesce(value #>> '{}', '') ~* '^[0-9a-f-]{36}$'
      loop
        if exists (select 1 from public.budget_envelopes e where e.id = v_delete_id and e.budget_id = v_budget_id) then
          v_delete_result := public.delete_pocket_envelope_with_allocations(
            v_delete_id,
            v_budget_id,
            v_period_month,
            v_sibling_allocations
          );
          if coalesce((v_delete_result ->> 'success')::boolean, false) = false then
            raise exception 'Pocket replacement deletion failed: %', coalesce(v_delete_result ->> 'error', 'unknown error')
              using errcode = 'P0001';
          end if;
          v_replaced_ids := v_replaced_ids || jsonb_build_array(v_delete_id);
        end if;
      end loop;
    end if;

    -- The allocation-aware delete RPC may redistribute same-month sibling
    -- amounts. Re-apply the submitted snapshot after deletions so its explicit
    -- allocations remain authoritative within this same transaction.
    for v_pocket in select value from jsonb_array_elements(v_pockets)
    loop
      v_resolved_pocket_id := null;
      begin
        v_resolved_pocket_id := nullif(v_pocket ->> 'id', '')::uuid;
      exception when invalid_text_representation then
        v_resolved_pocket_id := nullif(v_id_map ->> (v_pocket ->> 'id'), '')::uuid;
      end;
      if v_resolved_pocket_id is null then
        v_resolved_pocket_id := nullif(v_id_map ->> (v_pocket ->> 'id'), '')::uuid;
      end if;
      if v_resolved_pocket_id is not null then
        insert into public.envelope_allocations (
          envelope_id, period_month, amount_cents, carryover_policy, updated_at
        ) values (
          v_resolved_pocket_id,
          v_period_month,
          coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
          'carryover',
          v_now
        ) on conflict (envelope_id, period_month) do update set
          amount_cents = excluded.amount_cents,
          carryover_policy = case
            when v_pocket ? 'carryOverrideCents'
              then envelope_allocations.carryover_policy
            else excluded.carryover_policy
          end,
          updated_at = excluded.updated_at;
      end if;
    end loop;

  end if;

  v_next_revision := v_revision + 1;
  update public.pocket_month_revisions
  set revision = v_next_revision, updated_at = v_now
  where scope_kind = v_scope_kind
    and scope_id = v_scope_id
    and currency = v_currency
    and period_month = v_period_month;

  v_response := jsonb_build_object(
    'success', true,
    'budgetId', v_budget_id,
    'revision', v_next_revision,
    'canonicalPocketIds', v_id_map,
    'deletedPocketIds', v_replaced_ids
  );
  if v_carry_only then
    v_response := v_response || jsonb_build_object('carryOverridesOnly', true);
  end if;
  if jsonb_array_length(v_carry_changes) > 0 then
    v_response := v_response || jsonb_build_object('carryOverrideChanges', v_carry_changes);
  end if;
  insert into public.pocket_month_mutation_receipts (
    actor_id, mutation_id, scope_kind, scope_id, currency, period_month,
    request_payload, response_payload
  ) values (
    p_user_id, p_mutation_id, v_scope_kind, v_scope_id, v_currency,
    v_period_month, v_request, v_response
  );
  perform set_config('moneko.pocket_write_scope', coalesce(v_previous_write_scope, ''), true);
  return v_response;
end;
$$;
