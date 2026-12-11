-- Pockets V2 follow-up: explicit Pocket selection when logging expenses.
--
-- 1. Explicit inclusions count in any currency, converted into the Pocket's
--    base currency at the transaction date's rate (a missing rate keeps the
--    membership and is reported, never guessed). currency_tracking only
--    decides which currencies automatic category membership picks up.
-- 2. Exclusive membership: an expense saved with an explicit Pocket gets a
--    transaction-level policy ('explicit') and then counts only in the
--    Pockets it was explicitly added to. Automatic category matching never
--    applies to it again, whatever Pockets or rules exist later, until the
--    user restores automatic tracking. Existing expenses have no policy, so
--    every existing result is unchanged.
-- 3. A cycle that contains an explicit-only expense computes every Pocket of
--    its scope with the membership core (calculation_mode 'v2'); cycles
--    without one keep the exact pre-V2 expressions.
-- 4. Client capability 2 (understands membership policies) is required for
--    every V2 write; capability-1 clients were never activated.
-- 5. apply_pocket_transaction_assignments_v1 is the assignment core without
--    the caller check, for trusted server callers; the public RPC keeps it.
--    It also restores automatic tracking ({"membershipPolicy": "automatic"}).
-- 6. create_transaction_save_with_pocket_v1 saves a keyed expense, its
--    explicit inclusion and its policy in one transaction.
--
-- Additive and inactive until Pockets V2 features are activated for a scope.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- Transaction-level membership policy. A row means explicit-only membership;
-- no row means automatic membership (with any explicit decisions).
-- ---------------------------------------------------------------------------
create table if not exists public.pocket_transaction_policies (
  expense_id uuid primary key references public.expenses(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  household_id uuid references public.households(id) on delete cascade,
  mode text not null default 'explicit' check (mode = 'explicit'),
  last_mutation_id text not null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
create index if not exists idx_pocket_transaction_policies_owner
  on public.pocket_transaction_policies (owner_user_id)
  where household_id is null;
create index if not exists idx_pocket_transaction_policies_household
  on public.pocket_transaction_policies (household_id)
  where household_id is not null;

alter table public.pocket_transaction_policies enable row level security;
drop policy if exists pocket_transaction_policies_read_scope on public.pocket_transaction_policies;
create policy pocket_transaction_policies_read_scope on public.pocket_transaction_policies
  for select to authenticated
  using (
    (household_id is null and owner_user_id = auth.uid())
    or (
      household_id is not null
      and public.is_member_of_household(household_id)
      and (
        owner_user_id = auth.uid()
        or exists (
          select 1 from public.expenses e
          where e.id = pocket_transaction_policies.expense_id
            and e.privacy_scope in ('full', 'balances_only')
        )
      )
    )
  );
revoke all on public.pocket_transaction_policies from public, anon, authenticated;
grant select on public.pocket_transaction_policies to authenticated;

-- Moving an expense to another Space or owner clears its decisions and its
-- policy: they belonged to the previous Space's Pockets.
create or replace function public.clear_pocket_assignments_on_scope_change_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.pocket_transaction_assignments a where a.expense_id = new.id;
  delete from public.pocket_transaction_policies p where p.expense_id = new.id;
  return null;
end;
$$;
revoke all on function public.clear_pocket_assignments_on_scope_change_v1() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Client capability. 2 = understands membership policies. Every V2 write in a
-- shared Space requires all members at this level.
-- ---------------------------------------------------------------------------
create or replace function public.pocket_required_client_capability_v1()
returns integer
language sql
immutable
set search_path = ''
as $$ select 2 $$;
grant execute on function public.pocket_required_client_capability_v1() to authenticated, service_role;

create or replace function public.pocket_household_members_capable_v1(
  p_household_id uuid, p_capability integer
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (
    select 1
    from public.household_members m
    left join public.pocket_client_capabilities c on c.user_id = m.user_id
    where m.household_id = p_household_id
      and coalesce(c.capability, 0)
        < greatest(coalesce(p_capability, 0), public.pocket_required_client_capability_v1())
  );
$$;

-- True when the reader can see an explicit-only expense of this scope inside
-- the range. Visibility follows pocket_period_rows_v1.
create or replace function public.pocket_scope_has_explicit_policies_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_range_start date,
  p_range_end date
) returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
begin
  if auth.role() is distinct from 'service_role'
     and (auth.uid() is null or auth.uid() is distinct from p_user_id) then
    raise exception 'Unauthorized Pocket policy access' using errcode = '42501';
  end if;
  return exists (
    select 1
    from public.pocket_transaction_policies p
    join public.expenses e on e.id = p.expense_id
    where e.deleted_at is null
      and e.date >= p_range_start
      and e.date < p_range_end
      and (
        (v_scope = 'household' and e.household_id = p_household_id)
        or (v_scope = 'personal' and e.user_id = p_user_id and e.household_id is null)
        or (v_scope = 'portfolio' and e.user_id = p_user_id and e.household_id = p_household_id)
      )
      and (e.user_id = p_user_id or e.privacy_scope in ('full', 'balances_only'))
  );
end;
$$;
revoke all on function public.pocket_scope_has_explicit_policies_v1(uuid, text, uuid, date, date) from public, anon;
grant execute on function public.pocket_scope_has_explicit_policies_v1(uuid, text, uuid, date, date)
  to authenticated, service_role;

create or replace function public.apply_pocket_transaction_assignments_v1(
  p_user_id uuid,
  p_mutation_id text,
  p_changes jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request jsonb;
  v_receipt record;
  v_change jsonb;
  v_expense_id uuid;
  v_pocket_id uuid;
  v_state text;
  v_save_key text;
  v_expense record;
  v_instance record;
  v_scope_kind text;
  v_scope_id uuid;
  v_row record;
  v_results jsonb := '[]'::jsonb;
  v_resolved jsonb := '[]'::jsonb;
  v_policy_results jsonb := '[]'::jsonb;
  v_is_policy boolean;
  v_response jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if p_mutation_id is null or length(trim(p_mutation_id)) = 0 or length(p_mutation_id) > 200 then
    raise exception 'Invalid assignment mutation id' using errcode = '22023';
  end if;
  if p_changes is null or jsonb_typeof(p_changes) <> 'array'
     or jsonb_array_length(p_changes) = 0 or jsonb_array_length(p_changes) > 200 then
    raise exception 'Invalid assignment changes' using errcode = '22023';
  end if;

  v_request := jsonb_build_object('changes', p_changes);
  perform pg_advisory_xact_lock(hashtextextended(
    'pocket-assignment-mutation:' || p_user_id::text || ':' || trim(p_mutation_id), 0
  ));
  select r.request_payload, r.response_payload into v_receipt
  from public.pocket_assignment_mutation_receipts r
  where r.actor_id = p_user_id and r.mutation_id = p_mutation_id;
  if found then
    if v_receipt.request_payload <> v_request then
      raise exception 'Assignment mutation id was reused with a different request'
        using errcode = '22023';
    end if;
    return v_receipt.response_payload;
  end if;

  -- Resolve and validate every change before any write.
  for v_change in select value from jsonb_array_elements(p_changes)
  loop
    if jsonb_typeof(v_change) <> 'object' then
      raise exception 'Invalid assignment change' using errcode = '22023';
    end if;
    -- {"membershipPolicy": "automatic"} restores automatic tracking for an
    -- expense saved with an explicit Pocket; its explicit decisions stay.
    v_is_policy := v_change ? 'membershipPolicy';
    if v_is_policy then
      if lower(coalesce(v_change ->> 'membershipPolicy', '')) <> 'automatic'
         or v_change ? 'pocketId' or v_change ? 'state' then
        raise exception 'Invalid membership policy change' using errcode = '22023';
      end if;
      v_state := 'automatic';
      v_pocket_id := null;
    else
      v_state := lower(coalesce(v_change ->> 'state', ''));
      if v_state not in ('include', 'exclude', 'automatic') then
        raise exception 'Invalid assignment state' using errcode = '22023';
      end if;
      begin
        v_pocket_id := (v_change ->> 'pocketId')::uuid;
      exception when invalid_text_representation then
        v_pocket_id := null;
      end;
      if v_pocket_id is null then
        raise exception 'Invalid Pocket id' using errcode = '22023';
      end if;
    end if;

    v_expense_id := null;
    begin
      v_expense_id := nullif(v_change ->> 'expenseId', '')::uuid;
    exception when invalid_text_representation then
      v_expense_id := null;
    end;
    v_save_key := nullif(trim(coalesce(v_change ->> 'clientSaveKey', '')), '');
    if v_expense_id is null and v_save_key is not null then
      -- Offline creates are referenced by their save key until the server
      -- row exists. The receipt row only belongs to the actor.
      select r.expense_id into v_expense_id
      from public.transaction_save_receipts r
      where r.user_id = p_user_id and r.save_key = v_save_key and r.expense_id is not null;
      if v_expense_id is null then
        return jsonb_build_object('success', false, 'code', 'TRANSACTION_PENDING', 'retryable', true);
      end if;
    end if;
    if v_expense_id is null then
      raise exception 'Missing transaction reference' using errcode = '22023';
    end if;

    select e.id, e.user_id, e.household_id, e.date, upper(coalesce(e.currency, '')) as currency,
      e.deleted_at, coalesce(e.is_recurring, false) as is_recurring,
      e.analytics_is_final, e.analytics_spending_multiplier, e.privacy_scope
    into v_expense
    from public.expenses e
    where e.id = v_expense_id;
    if not found or v_expense.deleted_at is not null or not (
      (v_expense.household_id is null and v_expense.user_id = p_user_id)
      or (
        v_expense.household_id is not null
        and exists (
          select 1 from public.household_members m
          where m.household_id = v_expense.household_id and m.user_id = p_user_id
        )
        and (v_expense.user_id = p_user_id or v_expense.privacy_scope in ('full', 'balances_only'))
      )
    ) then
      return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'retryable', false);
    end if;

    if v_state <> 'automatic' and (
      v_expense.is_recurring
      or v_expense.analytics_is_final is not true
      or coalesce(v_expense.analytics_spending_multiplier, 0) = 0
    ) then
      return jsonb_build_object('success', false, 'code', 'INELIGIBLE', 'retryable', false,
        'expenseId', v_expense_id);
    end if;

    if v_expense.household_id is null then
      v_scope_kind := 'personal';
      v_scope_id := p_user_id;
    else
      v_scope_kind := 'household';
      v_scope_id := v_expense.household_id;
    end if;

    if v_state <> 'automatic' then
      if not public.pocket_feature_writes_enabled_v1('transaction_assignments')
         or not public.pocket_feature_active_v1('transaction_assignments', v_scope_kind, v_scope_id,
           public.pocket_current_anchor_month_v1(p_user_id)) then
        return jsonb_build_object('success', false, 'code', 'FEATURE_NOT_ACTIVE', 'retryable', false);
      end if;
      if v_scope_kind = 'household'
         and not public.pocket_household_members_capable_v1(v_scope_id, 1) then
        return jsonb_build_object('success', false, 'code', 'CLIENT_UPGRADE_REQUIRED', 'retryable', false);
      end if;
    end if;

    if v_is_policy then
      v_resolved := v_resolved || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'membershipPolicy', 'automatic'
      ));
      continue;
    end if;

    select * into v_instance
    from public.pocket_instance_for_month_v1(
      v_pocket_id, v_expense.household_id, v_expense.user_id, v_expense.date
    );
    if not found then
      return jsonb_build_object('success', false, 'code', 'POCKET_NOT_FOUND', 'retryable', false,
        'pocketId', v_pocket_id);
    end if;
    -- An explicit inclusion counts in any currency, converted into the
    -- Pocket's base currency at the transaction date's rate. The Pocket's
    -- currency_tracking only governs automatic category membership.

    v_resolved := v_resolved || jsonb_build_array(jsonb_build_object(
      'expenseId', v_expense_id,
      'pocketId', v_pocket_id,
      'state', v_state,
      'ownerUserId', v_expense.user_id,
      'householdId', v_expense.household_id
    ));
  end loop;

  -- Apply in a deterministic order to avoid lock-order inversion between
  -- concurrent batches from different devices or Space members.
  for v_change in
    select value from jsonb_array_elements(v_resolved)
    order by value ->> 'expenseId', coalesce(value ->> 'pocketId', '')
  loop
    v_expense_id := (v_change ->> 'expenseId')::uuid;
    if v_change ? 'membershipPolicy' then
      perform pg_advisory_xact_lock(hashtextextended(
        'pocket-policy:' || v_expense_id::text, 0
      ));
      delete from public.pocket_transaction_policies p where p.expense_id = v_expense_id;
      v_policy_results := v_policy_results || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'membershipPolicy', 'automatic'
      ));
      continue;
    end if;
    v_pocket_id := (v_change ->> 'pocketId')::uuid;
    v_state := v_change ->> 'state';
    perform pg_advisory_xact_lock(hashtextextended(
      'pocket-assignment:' || v_expense_id::text || ':' || v_pocket_id::text, 0
    ));

    if v_state = 'automatic' and not exists (
      select 1 from public.pocket_transaction_assignments a
      where a.expense_id = v_expense_id and a.pocket_id = v_pocket_id
    ) then
      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'expenseId', v_expense_id, 'pocketId', v_pocket_id, 'state', 'automatic',
        'revision', 0, 'updatedAt', null
      ));
      continue;
    end if;

    insert into public.pocket_transaction_assignments as a (
      expense_id, pocket_id, owner_user_id, household_id, state, revision,
      last_mutation_id, updated_by, created_at, updated_at
    ) values (
      v_expense_id, v_pocket_id, (v_change ->> 'ownerUserId')::uuid,
      nullif(v_change ->> 'householdId', '')::uuid, v_state, 1,
      p_mutation_id, p_user_id, v_now, v_now
    )
    on conflict (expense_id, pocket_id) do update set
      state = excluded.state,
      revision = a.revision + 1,
      owner_user_id = excluded.owner_user_id,
      household_id = excluded.household_id,
      last_mutation_id = excluded.last_mutation_id,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
    where a.state is distinct from excluded.state;

    select a.state, a.revision, a.updated_at into v_row
    from public.pocket_transaction_assignments a
    where a.expense_id = v_expense_id and a.pocket_id = v_pocket_id;
    v_results := v_results || jsonb_build_array(jsonb_build_object(
      'expenseId', v_expense_id, 'pocketId', v_pocket_id, 'state', v_row.state,
      'revision', v_row.revision, 'updatedAt', v_row.updated_at
    ));
  end loop;

  v_response := jsonb_build_object(
    'success', true, 'assignments', v_results, 'policies', v_policy_results
  );
  insert into public.pocket_assignment_mutation_receipts (
    actor_id, mutation_id, request_payload, response_payload
  ) values (p_user_id, p_mutation_id, v_request, v_response);
  return v_response;
end;
$$;

create or replace function public.set_pocket_transaction_assignments_v1(
  p_user_id uuid,
  p_mutation_id text,
  p_changes jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Assignment does not belong to the authenticated user' using errcode = '42501';
  end if;
  return public.apply_pocket_transaction_assignments_v1(p_user_id, p_mutation_id, p_changes);
end;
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
          (
            (upper(coalesce(ex.currency, '')) = v_currency or ec.tracking = 'all')
            -- An expense saved with an explicit Pocket never matches by
            -- category (no policy rows: the previous predicate exactly).
            and not exists (
              select 1 from public.pocket_transaction_policies p where p.expense_id = ex.id
            )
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

-- get_pockets_month_v3: identical to 20261211102000 except the promotion of
-- cycles that contain explicit-only expenses, the client capability level,
-- explicit visibility on the decision list and the additive
-- pocket_membership_policies key.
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
  -- An expense saved with an explicit Pocket counts only in the Pockets it
  -- was added to, so a cycle that contains one computes every Pocket of the
  -- scope with the membership core. Other cycles are unchanged.
  if public.pocket_scope_has_explicit_policies_v1(
    p_user_id, v_scope_norm, p_household_id, v_period_start, v_range_end
  ) then
    v_v2_ids := v_scope_envelope_ids;
  else
    v_v2_ids := array(
      select x from unnest(v_scope_envelope_ids) x where public.pocket_envelope_is_v2_v1(x)
    );
  end if;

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
    'pocket_assignments', v_assignments,
    'pocket_membership_policies', v_policies
  ) into v_payload;

  return v_payload;
end;
$$;

-- Keyed expense create with an explicit, exclusive Pocket inclusion in one
-- transaction. The expense, its split and save receipt
-- (create_transaction_save_v1), the inclusion and the explicit-only policy
-- commit together; any rejection rolls everything back and raises P0001
-- 'POCKET_ASSIGNMENT_REJECTED' with the reason code in DETAIL, so a caller
-- never confirms a save whose requested Pocket was not applied. The intent
-- carries pocket_id, so reusing a key with another Pocket is a key conflict.
-- Replays of a completed save return its original outcome and the current
-- state of that inclusion.
create or replace function public.create_transaction_save_with_pocket_v1(
  p_actor uuid, p_key text, p_intent jsonb, p_expense jsonb, p_group jsonb, p_lines jsonb,
  p_pocket_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_assignment jsonb;
  v_date date;
  v_household_id uuid;
  v_scope text;
  v_start_day integer;
  v_anchor date;
begin
  if p_pocket_id is null then
    raise exception 'Missing Pocket' using errcode = '22023';
  end if;
  if lower(coalesce(p_intent ->> 'pocket_id', '')) is distinct from p_pocket_id::text then
    raise exception 'Pocket does not match the save intent' using errcode = '22023';
  end if;
  -- A completed save replays its original outcome, whatever happened to the
  -- Pocket since.
  v_result := public.lookup_transaction_save_v1(p_actor, p_key, p_intent);
  if v_result ->> 'outcome' is distinct from 'missing' then
    return v_result || coalesce((
      select jsonb_build_object('pocket_assignment', jsonb_build_object(
        'expenseId', a.expense_id, 'pocketId', a.pocket_id, 'state', a.state,
        'revision', a.revision, 'updatedAt', a.updated_at
      ))
      from public.pocket_transaction_assignments a
      where a.expense_id = nullif(v_result -> 'expense' ->> 'id', '')::uuid
        and a.pocket_id = p_pocket_id
    ), '{}'::jsonb);
  end if;
  if coalesce(p_intent ->> 'kind', '') <> 'expense'
     or coalesce((p_intent ->> 'is_recurring')::boolean, false) then
    raise exception 'POCKET_ASSIGNMENT_REJECTED' using errcode = 'P0001', detail = 'INELIGIBLE';
  end if;

  -- The Pocket must exist in the financial cycle of the expense's own date.
  -- Continued months are materialised first where persistence is active.
  v_date := (p_expense ->> 'date')::date;
  v_household_id := nullif(p_expense ->> 'household_id', '')::uuid;
  v_scope := case
    when v_household_id is null then 'personal'
    when exists (select 1 from public.households h where h.id = v_household_id and h.is_portfolio)
      then 'portfolio'
    else 'household' end;
  v_start_day := public.user_financial_month_start_day(p_actor);
  v_anchor := date_trunc('month', v_date)::date;
  if v_date < public.financial_cycle_start_for_month(v_anchor, v_start_day) then
    v_anchor := (v_anchor - interval '1 month')::date;
  end if;
  perform public.ensure_pocket_months_safe_v1(p_actor, v_scope, v_household_id, v_anchor);
  if not exists (
    select 1
    from public.budget_envelopes e
    join public.budgets b on b.id = e.budget_id
    where e.rollover_group_id = p_pocket_id
      and date_trunc('month', b.period_month)::date = v_anchor
      and (
        (v_household_id is null and b.household_id is null and b.user_id = p_actor
          and e.household_id is null and e.user_id = p_actor)
        or (v_household_id is not null and b.household_id = v_household_id
          and e.household_id = v_household_id)
      )
  ) then
    raise exception 'POCKET_ASSIGNMENT_REJECTED' using errcode = 'P0001', detail = 'POCKET_NOT_FOUND';
  end if;

  v_result := public.create_transaction_save_v1(p_actor, p_key, p_intent, p_expense, p_group, p_lines);
  if v_result ->> 'outcome' is distinct from 'created' then
    return v_result;
  end if;

  v_assignment := public.apply_pocket_transaction_assignments_v1(
    p_actor,
    'transaction-save:' || p_key,
    jsonb_build_array(jsonb_build_object(
      'expenseId', v_result -> 'expense' ->> 'id',
      'pocketId', p_pocket_id,
      'state', 'include'
    ))
  );
  if (v_assignment ->> 'success')::boolean is not true then
    raise exception 'POCKET_ASSIGNMENT_REJECTED' using errcode = 'P0001',
      detail = coalesce(v_assignment ->> 'code', 'UNKNOWN');
  end if;
  -- Exclusive: no automatic category membership anywhere for this expense.
  insert into public.pocket_transaction_policies (
    expense_id, owner_user_id, household_id, mode, last_mutation_id, updated_by
  ) values (
    (v_result -> 'expense' ->> 'id')::uuid,
    coalesce(nullif(v_result -> 'expense' ->> 'user_id', '')::uuid, p_actor),
    nullif(v_result -> 'expense' ->> 'household_id', '')::uuid,
    'explicit', 'transaction-save:' || p_key, p_actor
  ) on conflict (expense_id) do nothing;
  return v_result || jsonb_build_object(
    'pocket_assignment', v_assignment -> 'assignments' -> 0,
    'membership_policy', 'explicit'
  );
end;
$$;

revoke all on function public.apply_pocket_transaction_assignments_v1(uuid, text, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.create_transaction_save_with_pocket_v1(uuid, text, jsonb, jsonb, jsonb, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.create_transaction_save_with_pocket_v1(uuid, text, jsonb, jsonb, jsonb, jsonb, uuid)
  to service_role;

commit;
