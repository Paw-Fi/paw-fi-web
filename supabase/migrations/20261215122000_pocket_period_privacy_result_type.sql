-- Keep the existing RPC signature, grants and privacy predicates. PostgreSQL
-- RETURN QUERY requires an explicit cast from the stored enum to result text.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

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
    e.user_id, e.privacy_scope::text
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
      template.user_id, template.privacy_scope::text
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

commit;
