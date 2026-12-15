-- One Pocket system: forward fix of 20261215120000_pockets_unified_system.
--
-- 1. No background job. Missing months are continued when a Space is read,
--    by the apps (get_pockets_month_v3/v4) and, through
--    ensure_pocket_months_for_space_v1, by the bots, Siri and notifications,
--    which otherwise read without writing. The hourly job and its function
--    are removed.
-- 2. Persistence starts per Space at the financial cycle that contained the
--    rollout instant (pocket_system_rollout.created_at) in each member's own
--    start day and time zone (shared Space: the latest member's), recorded
--    once here in pocket_persistence_boundaries so later changes to start
--    days, time zones or members never move it. Spaces without a recorded
--    boundary (none had budgets yet) keep the conservative UTC+14 month of
--    20261215120000. Existing pocket_feature_activations rows still move a
--    Space's start earlier, as 20261215120000 documented.
-- 3. A month saved ahead before the rollout keeps the carry-over it had: the
--    missing months before it are never filled in automatically.
-- 4. One calculation for every Pocket: the membership core
--    (pocket_envelope_members_v1) in the month view, Pocket details and
--    carry-over. It counts a transaction once per Pocket; the previous
--    month-view expression for Pockets without V2 state counted it twice
--    when one category was linked twice by case or spaces (the only
--    difference measured; carry-over already counted it once). Stored data
--    is unchanged; only that result is corrected.
--
-- 5. get_pocket_month_for_actor_v1: the apps' month read for service-role
--    readers (bots, Siri, notifications, dashboards), so they show exactly
--    the app's Pocket spending.
--
-- Kept: pocket_feature_controls.writes_enabled (global kill switch per
-- capability). No stored configuration, assignment or expense changes here.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Retire the hourly job
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 2. Persistence boundary per Space
-- ---------------------------------------------------------------------------
-- The budget anchor month whose financial cycle contained p_at for this
-- user (start day and time zone). Same rule as pocket_current_anchor_month_v1.
create or replace function public.pocket_anchor_month_at_v1(
  p_user_id uuid, p_at timestamptz
) returns date
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_local date := public.recurring_recipient_wall_now_v1(p_user_id, p_at)::date;
  v_start_day integer := public.user_financial_month_start_day(p_user_id);
  v_month date := date_trunc('month', v_local)::date;
begin
  if v_local < public.financial_cycle_start_for_month(v_month, v_start_day) then
    v_month := (v_month - interval '1 month')::date;
  end if;
  return v_month;
end;
$$;
revoke all on function public.pocket_anchor_month_at_v1(uuid, timestamptz)
  from public, anon, authenticated;

-- Recorded once per existing Space; never recomputed.
create table if not exists public.pocket_persistence_boundaries (
  scope_kind text not null check (scope_kind in ('personal', 'household')),
  scope_id uuid not null,
  from_month date not null
    check (from_month = date_trunc('month', from_month)::date),
  primary key (scope_kind, scope_id)
);
alter table public.pocket_persistence_boundaries enable row level security;
revoke all on public.pocket_persistence_boundaries from public, anon, authenticated;

insert into public.pocket_persistence_boundaries (scope_kind, scope_id, from_month)
select 'personal', s.user_id,
  public.pocket_anchor_month_at_v1(s.user_id, r.created_at)
from (select distinct b.user_id from public.budgets b where b.household_id is null) s
cross join public.pocket_system_rollout r
where s.user_id is not null
on conflict (scope_kind, scope_id) do nothing;

insert into public.pocket_persistence_boundaries (scope_kind, scope_id, from_month)
select 'household', s.household_id, (
  select max(public.pocket_anchor_month_at_v1(m.user_id, r.created_at))
  from public.household_members m
  where m.household_id = s.household_id
)
from (select distinct b.household_id from public.budgets b where b.household_id is not null) s
cross join public.pocket_system_rollout r
where exists (
  select 1 from public.household_members m where m.household_id = s.household_id
)
on conflict (scope_kind, scope_id) do nothing;

create or replace function public.pocket_feature_from_month_v1(
  p_feature text, p_scope_kind text, p_scope_id uuid
) returns date
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_feature in ('transaction_assignments', 'multi_currency_pockets')
      then '-infinity'::date
    when p_feature = 'persistent_pockets' then (
      select least(
        coalesce(
          (
            select pb.from_month from public.pocket_persistence_boundaries pb
            where pb.scope_kind = p_scope_kind and pb.scope_id = p_scope_id
          ),
          r.persistent_from_month
        ),
        (
          select min(a.activated_from_month)
          from public.pocket_feature_activations a
          where a.feature = p_feature
            and (
              a.scope_kind = 'global'
              or (a.scope_kind = p_scope_kind and a.scope_id = p_scope_id)
            )
        )
      )
      from public.pocket_system_rollout r
    )
  end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Continuation: months before a pre-rollout saved future month stay empty
-- ---------------------------------------------------------------------------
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

-- Continuation for one Space of a reader, up to the reader's current cycle,
-- for consumers that otherwise read without writing (bots, Siri, wallet
-- notifications). Same caller check as ensure_pocket_months_v1; never fails.
create or replace function public.ensure_pocket_months_for_space_v1(
  p_user_id uuid, p_space_id uuid
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text := 'personal';
begin
  if p_space_id is not null then
    select case when h.is_portfolio then 'portfolio' else 'household' end
    into v_scope
    from public.households h
    where h.id = p_space_id;
    if v_scope is null then
      return 0;
    end if;
  end if;
  return public.ensure_pocket_months_safe_v1(
    p_user_id, v_scope, p_space_id, public.pocket_current_anchor_month_v1(p_user_id)
  );
end;
$$;
revoke all on function public.ensure_pocket_months_for_space_v1(uuid, uuid) from public, anon;
grant execute on function public.ensure_pocket_months_for_space_v1(uuid, uuid)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. One calculation for every Pocket
-- ---------------------------------------------------------------------------
-- Every reader decides "core or previous expression" here: the month view
-- (get_pockets_month_v3), Pocket details (get_pocket_period_members_v1) and
-- therefore the bots, Siri, widgets and clients (calculation_mode 'v2').
create or replace function public.pocket_envelope_is_v2_v1(p_envelope_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select true;
$$;

-- ---------------------------------------------------------------------------
-- 5. The apps' month read for service-role readers
-- ---------------------------------------------------------------------------
-- Same pattern as read_chat_finance_v1: only the service role calls it, for
-- a verified actor; the read itself runs with that actor's authenticated
-- privileges and claims, then the caller's settings are restored. Returns
-- the Pockets the apps show for that month and currency with their actual
-- spending (no forecasts). Volatile, so it continues the Space's plan.
create or replace function public.get_pocket_month_for_actor_v1(
  p_actor uuid,
  p_scope text,
  p_budget_month date,
  p_household_id uuid,
  p_currency text
) returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_caller_db_role text := current_setting('role');
  v_caller_claims text := current_setting('request.jwt.claims', true);
  v_caller_sub text := current_setting('request.jwt.claim.sub', true);
  v_caller_role text := current_setting('request.jwt.claim.role', true);
  v_payload jsonb;
begin
  if p_actor is null then
    raise insufficient_privilege;
  end if;
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', p_actor::text, true);
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_actor, 'role', 'authenticated')::text, true);

  v_payload := public.get_pockets_month_v3(
    p_actor, p_scope, p_budget_month, p_household_id, upper(p_currency), false, false
  );

  perform set_config('request.jwt.claims', v_caller_claims, true);
  perform set_config('request.jwt.claim.sub', v_caller_sub, true);
  perform set_config('request.jwt.claim.role', v_caller_role, true);
  perform set_config('role', v_caller_db_role, true);
  return jsonb_build_object(
    'envelopes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', env ->> 'id',
        'spent_cents', (env ->> 'spent_cents')::bigint,
        'calculation_mode', coalesce(env ->> 'calculation_mode', 'legacy')
      ) order by env ->> 'id')
      from jsonb_array_elements(coalesce(v_payload -> 'envelopes', '[]'::jsonb)) env
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_pocket_month_for_actor_v1(uuid, text, date, uuid, text)
  from public, anon, authenticated;
grant execute on function public.get_pocket_month_for_actor_v1(uuid, text, date, uuid, text)
  to service_role;

commit;
