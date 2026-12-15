-- One Pocket system for every user and Space.
--
-- Pockets V2 (20261211100000, 20261211101000, 20261211102000,
-- 20261212090000) shipped inactive: every capability waited for rows in
-- pocket_feature_activations, and shared-Space writes waited until every
-- member had registered a capable client. Every Mobile and Desktop client is
-- now required to update, so those gates are retired here:
--
--   * Explicit decisions, explicit Pocket selection on save, restoring
--     automatic tracking and multi-currency tracking are available in every
--     scope and every period.
--   * Persistent Pockets apply from the rollout month recorded once below.
--     Gap months before it keep their pre-V2 meaning: no budget is invented
--     for a cycle that had already ended, so historical budgets and
--     carry-over do not move.
--   * Every Space member counts as capable (the minimum app version is
--     enforced by the forced update instead).
--
-- Kept on purpose:
--   * pocket_feature_controls.writes_enabled: the operational kill switch.
--     false stops continuation, new decisions and enabling multi-currency
--     tracking; existing state keeps being read correctly.
--   * register_pocket_client_capability_v1 and pocket_client_capabilities:
--     adoption telemetry. pocket_required_client_capability_v1 (2): raising
--     it later still hides new actions on older clients.
--   * The exact pre-V2 calculation for Pockets without V2 state (decision D8
--     in docs/pockets-v2-architecture.md), so no existing Pocket total
--     changes until its owner uses a new capability on it.
--
-- Nothing existing is rewritten. Identities (rollover_group_id), names,
-- icons, colours, amounts, allocations, category links, currency policy
-- (null stays native-only), rollover settings, carry overrides, saved months,
-- assignments and permissions keep their stored values. No assignment and no
-- explicit-only policy is created for existing expenses.
--
-- pocket_feature_activations is no longer required. Rows that exist still
-- move the persistence start earlier for their scope (honouring what was
-- already continued there); they are otherwise unused. The table is kept.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Rollout month
-- ---------------------------------------------------------------------------
create table if not exists public.pocket_system_rollout (
  singleton boolean primary key default true check (singleton),
  -- First budget anchor month whose missing configuration is continued.
  persistent_from_month date not null
    check (persistent_from_month = date_trunc('month', persistent_from_month)::date),
  created_at timestamptz not null default now()
);
alter table public.pocket_system_rollout enable row level security;
revoke all on public.pocket_system_rollout from public, anon, authenticated;

-- The calendar month of the furthest-ahead time zone (UTC+14) at apply
-- time. In every time zone, every cycle whose anchor month is this month or
-- later had not ended when the migration ran, so no finished cycle is ever
-- given a budget. Users whose current cycle began in the previous calendar
-- month (start day > 1) get persistence from their next cycle.
-- Recorded once per environment; re-applying keeps the first value.
insert into public.pocket_system_rollout (persistent_from_month)
values (date_trunc('month', timezone('utc', now()) + interval '14 hours')::date)
on conflict (singleton) do nothing;

-- ---------------------------------------------------------------------------
-- 2. Availability: no activation rows needed
-- ---------------------------------------------------------------------------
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
        r.persistent_from_month,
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

-- Every member runs a capable client after the forced update. The signature
-- is kept for the existing callers.
create or replace function public.pocket_household_members_capable_v1(
  p_household_id uuid, p_capability integer
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select true $$;

-- ---------------------------------------------------------------------------
-- 3. Continuation without the per-scope activation check
-- ---------------------------------------------------------------------------
-- The body of ensure_pocket_months_v1 (20261211101000) without the caller
-- check, so the scheduled job below can continue Spaces whose members have
-- not opened the app. Not callable by clients.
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
revoke all on function public.ensure_pocket_months_unchecked_v1(uuid, text, uuid, date)
  from public, anon, authenticated;

-- Same contract and caller check as before; the body moved above.
create or replace function public.ensure_pocket_months_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_through_month date
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() is distinct from 'service_role'
     and (auth.uid() is null or auth.uid() is distinct from p_user_id) then
    raise exception 'Unauthorized Pocket continuation' using errcode = '42501';
  end if;
  return public.ensure_pocket_months_unchecked_v1(
    p_user_id, p_scope, p_household_id, p_through_month
  );
end;
$$;

-- Read paths call this wrapper. Identical to 20261211101000 except that it
-- no longer returns early for scopes without activation rows.
create or replace function public.ensure_pocket_months_safe_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_through_month date
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.ensure_pocket_months_v1(p_user_id, p_scope, p_household_id, p_through_month);
exception
  when read_only_sql_transaction or lock_not_available or deadlock_detected
    or serialization_failure or query_canceled then
    raise log 'pocket continuation skipped: %', sqlstate;
    return 0;
  when others then
    raise warning 'pocket continuation failed: %', sqlstate;
    return 0;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Continuation for Spaces nobody opened
-- ---------------------------------------------------------------------------
-- Continuation runs on writable app reads. Read-only consumers (bots, Siri,
-- widgets, notifications) never continue, so a user who has not opened the
-- app since their cycle began would have no budget there. This job continues
-- the current cycle of every scope that is due, exactly as that reader
-- opening the app would: same function, same locks, same boundaries.
-- Due: the reader's current anchor month is at or after the persistence
-- start, has no row in that currency, and the nearest earlier saved month
-- has Pockets (an explicit removal stays removed and is never retried).
create or replace function public.continue_due_pocket_months_v1(
  p_limit integer default 200
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_due record;
  v_scopes integer := 0;
  v_months integer := 0;
  v_failed integer := 0;
begin
  if not public.pocket_feature_writes_enabled_v1('persistent_pockets') then
    return jsonb_build_object('scopes', 0, 'months', 0, 'failed', 0);
  end if;

  for v_due in
    with readers as (
      select b.user_id, 'personal'::text as scope, null::uuid as household_id,
        upper(b.currency) as currency
      from public.budgets b
      where b.household_id is null
      union
      select b.user_id, 'portfolio', b.household_id, upper(b.currency)
      from public.budgets b
      join public.households h on h.id = b.household_id and h.is_portfolio
      join public.household_members m
        on m.household_id = b.household_id and m.user_id = b.user_id
      union
      select m.user_id, 'household', b.household_id, upper(b.currency)
      from public.budgets b
      join public.households h on h.id = b.household_id and not h.is_portfolio
      join public.household_members m on m.household_id = b.household_id
    ),
    anchors as (
      select u.user_id, public.pocket_current_anchor_month_v1(u.user_id) as anchor
      from (select distinct r.user_id from readers r) u
    )
    select r.user_id, r.scope, r.household_id, a.anchor
    from readers r
    join anchors a on a.user_id = r.user_id
    cross join lateral (
      select s.id
      from public.budgets s
      where ((r.scope = 'personal' and s.household_id is null and s.user_id = r.user_id)
          or (r.scope = 'portfolio' and s.household_id = r.household_id and s.user_id = r.user_id)
          or (r.scope = 'household' and s.household_id = r.household_id))
        and upper(s.currency) = r.currency
        and date_trunc('month', s.period_month)::date < a.anchor
      order by date_trunc('month', s.period_month)::date desc,
        (s.period_month = date_trunc('month', s.period_month)::date) desc,
        s.updated_at desc nulls last, s.created_at desc nulls last, s.id
      limit 1
    ) src
    where a.anchor >= public.pocket_feature_from_month_v1(
        'persistent_pockets',
        case when r.scope = 'personal' then 'personal' else 'household' end,
        coalesce(r.household_id, r.user_id)
      )
      -- Space rows are unique per Space, currency and month whoever owns
      -- them (budgets_household_unique), so any row there means not due.
      and not exists (
        select 1 from public.budgets t
        where ((r.scope = 'personal' and t.household_id is null and t.user_id = r.user_id)
            or (r.scope <> 'personal' and t.household_id = r.household_id))
          and upper(t.currency) = r.currency
          and date_trunc('month', t.period_month)::date = a.anchor
      )
      and exists (
        select 1 from public.budget_envelopes e
        where e.budget_id = src.id and upper(e.currency) = r.currency
      )
    -- A scope that keeps failing cannot starve the others.
    order by random()
    limit greatest(coalesce(p_limit, 200), 1)
  loop
    begin
      v_months := v_months + public.ensure_pocket_months_unchecked_v1(
        v_due.user_id, v_due.scope, v_due.household_id, v_due.anchor
      );
      v_scopes := v_scopes + 1;
    exception when others then
      v_failed := v_failed + 1;
      raise warning 'pocket continuation job skipped a scope: %', sqlstate;
    end;
  end loop;
  return jsonb_build_object('scopes', v_scopes, 'months', v_months, 'failed', v_failed);
end;
$$;
revoke all on function public.continue_due_pocket_months_v1(integer)
  from public, anon, authenticated;
grant execute on function public.continue_due_pocket_months_v1(integer) to service_role;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'continue-pocket-months') then
      perform cron.unschedule('continue-pocket-months');
    end if;
    -- Hourly, so a cycle that begins at local midnight is continued within
    -- the hour in every time zone.
    perform cron.schedule(
      'continue-pocket-months',
      '23 * * * *',
      'select public.continue_due_pocket_months_v1(200);'
    );
  end if;
end;
$$;

comment on table public.pocket_feature_activations is
  'Retired by 20261215120000_pockets_unified_system: Pockets are available everywhere. Existing rows only move the persistence start earlier for their scope.';

commit;
