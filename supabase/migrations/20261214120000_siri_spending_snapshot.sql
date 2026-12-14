-- A single snapshot for Siri totals, category breakdowns and the full budget cycle.
create or replace function public.siri_spending_snapshot_v1(
  p_actor uuid,
  p_space uuid,
  p_start date,
  p_end date,
  p_budget_end date,
  p_currency text
) returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  with authorized_scope as (
    select h.id, h.is_portfolio
    from public.households h
    where h.id = p_space and (
      h.owner_id = p_actor or exists (
        select 1 from public.household_members m
        where m.household_id = h.id and m.user_id = p_actor
      )
    )
  ), categories as (
    select e.currency,
      coalesce(nullif(lower(btrim(e.category)), ''), 'other') as category,
      count(*) filter (where e.date <= p_end) as transaction_count,
      coalesce(sum(abs(e.amount_cents::numeric) * e.analytics_spending_multiplier)
        filter (where e.date <= p_end), 0)::text as spending_cents,
      sum(abs(e.amount_cents::numeric) * e.analytics_spending_multiplier)::text as cycle_cents,
      bool_and(e.amount_cents is not null and
        coalesce(e.analytics_spending_multiplier in (-1, 1), false)) as valid
    from public.expenses e
    left join authorized_scope scope on scope.id = e.household_id
    where e.household_id is not distinct from p_space
      and e.analytics_is_final
      and e.deleted_at is null
      and e.date between p_start and greatest(p_end, p_budget_end)
      and (p_currency is null or e.currency = p_currency)
      and e.analytics_spending_multiplier is distinct from 0
      and e.amount_cents is distinct from 0
      and (
        (p_space is null and e.user_id = p_actor)
        or (scope.id is not null and (
          e.user_id = p_actor or (scope.is_portfolio is not true and e.privacy_scope = 'full')
        ))
      )
    group by e.currency, coalesce(nullif(lower(btrim(e.category)), ''), 'other')
  )
  select case when p_actor is not null and
    (p_space is null or exists (select 1 from authorized_scope))
    then (select coalesce(jsonb_agg(to_jsonb(categories)), '[]'::jsonb) from categories)
  end;
$$;

revoke all on function public.siri_spending_snapshot_v1(uuid, uuid, date, date, date, text)
  from public, anon, authenticated;
grant execute on function public.siri_spending_snapshot_v1(uuid, uuid, date, date, date, text)
  to service_role;
