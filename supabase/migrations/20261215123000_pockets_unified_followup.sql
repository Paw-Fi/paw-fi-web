-- One Pocket system: forward fix of 20261215120000_pockets_unified_system.
--
-- 1. No background job (removed by 20261215120100). Missing months are
--    continued when a Space is read, by the apps (get_pockets_month_v3/v4)
--    and, through ensure_pocket_months_for_space_v1, by the bots, Siri and
--    notifications, which otherwise read without writing.
-- 2. Persistence starts per Space at the financial cycle that contained the
--    rollout instant (pocket_system_rollout.created_at) in each member's own
--    start day and time zone (shared Space: the latest member's), recorded
--    once here in pocket_persistence_boundaries so later changes to start
--    days, time zones or members never move it. Spaces without a recorded
--    boundary (none had budgets yet) keep the conservative UTC+14 month of
--    20261215120000. Existing pocket_feature_activations rows still move a
--    Space's start earlier, as 20261215120000 documented.
-- 3. A month saved ahead before the rollout keeps the carry-over it had: the
--    missing months before it are never filled in automatically
--    (ensure_pocket_months_unchecked_v1, 20261215120100).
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
-- 2. Persistence boundary per Space
-- ---------------------------------------------------------------------------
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

-- A Space's boundary is the anchor month whose financial cycle contained the
-- rollout instant (pocket_system_rollout.created_at), by the rule of
-- pocket_current_anchor_month_v1: the wall-clock date from
-- recurring_recipient_wall_now_v1 and the user's start day. A shared Space
-- takes its latest member's. That wall clock depends only on the user's
-- preferred_timezone (latest contact row, in the helper's own order), and the
-- helper scans the time zone catalog on every call (about 18 ms), so it runs
-- once per distinct value instead of once per user. wall_dates must stay
-- materialized: inlined, the call would run again for every user.
insert into public.pocket_persistence_boundaries (scope_kind, scope_id, from_month)
with readers as (
  select b.user_id from public.budgets b
  where b.household_id is null and b.user_id is not null
  union
  select m.user_id from public.household_members m
  where exists (select 1 from public.budgets b where b.household_id = m.household_id)
),
zones as materialized (
  select r.user_id, coalesce((
    select nullif(trim(c.preferred_timezone), '')
    from public.user_contacts c
    where c.user_id = r.user_id
    order by c.updated_at desc nulls last, c.created_at desc, c.id desc
    limit 1
  ), '') as time_zone
  from readers r
),
wall_dates as materialized (
  select z.time_zone,
    public.recurring_recipient_wall_now_v1(z.user_id, rollout.created_at)::date as local_date
  from (
    select distinct on (zones.time_zone) zones.time_zone, zones.user_id
    from zones
    order by zones.time_zone, zones.user_id
  ) z
  cross join public.pocket_system_rollout rollout
),
anchors as materialized (
  select z.user_id,
    case
      when w.local_date < public.financial_cycle_start_for_month(
        date_trunc('month', w.local_date)::date,
        public.user_financial_month_start_day(z.user_id)
      ) then (date_trunc('month', w.local_date) - interval '1 month')::date
      else date_trunc('month', w.local_date)::date
    end as from_month
  from zones z
  join wall_dates w on w.time_zone = z.time_zone
)
select 'personal', a.user_id, a.from_month
from anchors a
where exists (
  select 1 from public.budgets b where b.household_id is null and b.user_id = a.user_id
)
union all
select 'household', m.household_id, max(a.from_month)
from public.household_members m
join anchors a on a.user_id = m.user_id
where exists (select 1 from public.budgets b where b.household_id = m.household_id)
group by m.household_id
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
-- 3. Continuation for readers that otherwise only read
-- ---------------------------------------------------------------------------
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
