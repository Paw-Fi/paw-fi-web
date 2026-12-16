-- One Pocket system: the interim continuation rules of
-- 20261215120000_pockets_unified_system end directly after it.
--
-- 20261215120000 (applied in Dev; unchanged) scheduled an hourly job,
-- continue-pocket-months, and continued months without protecting a month
-- saved ahead before the rollout. Production applies these migrations in one
-- push, and the follow-up 20261215123000 runs only after two unrelated
-- migrations, so both would stay live for that interval.
--
-- 1. The job and its function are removed. Months are continued when a Space
--    is read (get_pockets_month_v3/v4; since 20261215123000 also
--    ensure_pocket_months_for_space_v1).
-- 2. A run that pg_cron had already started is ended after the removal has
--    committed. A run is one transaction, so ending it rolls back everything
--    it did; a run cannot start any more once the function is gone.
-- 3. Continuation leaves the months before a month saved ahead before the
--    rollout empty, so that month keeps the carry-over it was planned with
--    (previously part of 20261215123000).
--
-- Nothing stored is changed.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
begin
  -- Nested: cron.job only exists where pg_cron is installed.
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'continue-pocket-months') then
      perform cron.unschedule('continue-pocket-months');
    end if;
  end if;
end;
$$;
drop function if exists public.continue_due_pocket_months_v1(integer);

create or replace function public.ensure_pocket_months_unchecked_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_through_month date
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_scope_kind text;
  v_scope_id uuid;
  v_from date;
  v_through date;
  v_currency text;
  v_month date;
  v_source_id uuid;
  v_count integer := 0;
  v_rolled_out_at timestamptz := (select r.created_at from public.pocket_system_rollout r);
begin
  if p_through_month is null then
    return 0;
  end if;
  if v_scope not in ('personal', 'portfolio', 'household')
     or (v_scope = 'personal' and p_household_id is not null)
     or (v_scope <> 'personal' and (p_household_id is null or not exists (
       select 1 from public.household_members m
       where m.household_id = p_household_id and m.user_id = p_user_id
     ))) then
    raise exception 'Unauthorized Pocket continuation scope' using errcode = '42501';
  end if;
  v_scope_kind := case when v_scope = 'personal' then 'personal' else 'household' end;
  v_scope_id := case when v_scope = 'personal' then p_user_id else p_household_id end;

  if not public.pocket_feature_writes_enabled_v1('persistent_pockets') then
    return 0;
  end if;
  v_from := public.pocket_feature_from_month_v1('persistent_pockets', v_scope_kind, v_scope_id);
  if v_from is null then
    return 0;
  end if;
  v_through := least(
    date_trunc('month', p_through_month)::date,
    public.pocket_current_anchor_month_v1(p_user_id)
  );
  if v_through < v_from then
    return 0;
  end if;
  -- Bound the work of a single read; a later read continues the remainder.
  v_from := greatest(v_from, (v_through - interval '36 months')::date);

  for v_currency in
    select distinct upper(b.currency)
    from public.budgets b
    where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
      and date_trunc('month', b.period_month)::date < v_through
    order by 1
  loop
    for v_month in
      select m::date from generate_series(v_from, v_through, interval '1 month') m
    loop
      if exists (
        select 1 from public.budgets b
        where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_month
      ) then
        continue;
      end if;
      -- A month the user saved ahead before the rollout keeps the carry-over
      -- it was planned with: no month before it is filled in automatically.
      if exists (
        select 1 from public.budgets f
        where ((v_scope = 'personal' and f.household_id is null and f.user_id = p_user_id)
        or (v_scope = 'portfolio' and f.household_id = p_household_id and f.user_id = p_user_id)
        or (v_scope = 'household' and f.household_id = p_household_id))
          and upper(f.currency) = v_currency
          and date_trunc('month', f.period_month)::date > v_month
          and f.continued_from_budget_id is null
          and (v_rolled_out_at is null or f.created_at is null or f.created_at < v_rolled_out_at)
      ) then
        continue;
      end if;

      perform pg_advisory_xact_lock(hashtextextended(
        v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_month::text, 0
      ));
      -- Re-check under the writer lock (concurrent devices or Space members).
      if exists (
        select 1 from public.budgets b
        where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_month
      ) then
        continue;
      end if;

      v_source_id := null;
      select b.id into v_source_id
      from public.budgets b
      where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
        and upper(b.currency) = v_currency
        and date_trunc('month', b.period_month)::date < v_month
      order by date_trunc('month', b.period_month)::date desc,
        (b.period_month = date_trunc('month', b.period_month)::date) desc,
        b.updated_at desc nulls last, b.created_at desc nulls last, b.id
      limit 1;
      if v_source_id is null or not exists (
        select 1 from public.budget_envelopes e
        where e.budget_id = v_source_id and upper(e.currency) = v_currency
      ) then
        continue;
      end if;

      if public.pocket_copy_period_v1(v_source_id, v_month, null) is not null then
        v_count := v_count + 1;
      end if;
    end loop;
  end loop;
  return v_count;
end;
$$;

commit;

-- After the commit: end a run of the removed job that was already executing
-- (its exact scheduled command). Stops the push only if one is still there.
do $$
declare
  v_pid integer;
begin
  for v_pid in
    select activity.pid
    from pg_stat_activity activity
    where activity.pid <> pg_backend_pid()
      and activity.state is distinct from 'idle'
      and activity.query = 'select public.continue_due_pocket_months_v1(200);'
  loop
    perform pg_terminate_backend(v_pid, 10000);
  end loop;
  -- pg_stat_activity is a per-transaction snapshot; read it again.
  perform pg_stat_clear_snapshot();
  if exists (
    select 1
    from pg_stat_activity activity
    where activity.pid <> pg_backend_pid()
      and activity.state is distinct from 'idle'
      and activity.query = 'select public.continue_due_pocket_months_v1(200);'
  ) then
    raise exception 'A continue-pocket-months run could not be ended';
  end if;
end;
$$;
