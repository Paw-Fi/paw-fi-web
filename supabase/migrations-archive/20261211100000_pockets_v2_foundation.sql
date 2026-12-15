-- Pockets V2 foundation.
--
-- Additive only. No existing table, column, policy or function changes
-- behaviour here; every new capability stays inactive until a row exists in
-- pocket_feature_activations (service role only).
--
-- Identity: budget_envelopes.rollover_group_id (NOT NULL since 20260702) is the
-- stable Pocket identity ("pocket_id" in new contracts). Monthly
-- budget_envelopes rows remain the per-period instances and historical record.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Rollout controls
-- ---------------------------------------------------------------------------
create table if not exists public.pocket_feature_controls (
  feature text primary key check (feature in (
    'persistent_pockets', 'transaction_assignments', 'multi_currency_pockets'
  )),
  -- Write-disable switch for rollback. Reads of existing state stay available.
  writes_enabled boolean not null default true,
  updated_at timestamptz not null default now()
);
insert into public.pocket_feature_controls (feature)
values ('persistent_pockets'), ('transaction_assignments'), ('multi_currency_pockets')
on conflict (feature) do nothing;

create table if not exists public.pocket_feature_activations (
  id uuid primary key default gen_random_uuid(),
  feature text not null references public.pocket_feature_controls(feature),
  scope_kind text not null check (scope_kind in ('global', 'personal', 'household')),
  scope_id uuid,
  -- First budget anchor month (YYYY-MM-01) the feature applies to. Earlier
  -- periods keep their pre-activation behaviour.
  activated_from_month date not null
    check (activated_from_month = date_trunc('month', activated_from_month)::date),
  created_at timestamptz not null default now(),
  constraint pocket_feature_activations_scope_shape
    check ((scope_kind = 'global') = (scope_id is null))
);
create unique index if not exists pocket_feature_activations_unique
  on public.pocket_feature_activations (
    feature, scope_kind, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

alter table public.pocket_feature_controls enable row level security;
alter table public.pocket_feature_activations enable row level security;
revoke all on public.pocket_feature_controls from public, anon, authenticated;
revoke all on public.pocket_feature_activations from public, anon, authenticated;

-- Clients that understand assignment- and currency-aware Pocket results
-- register here. Capability 1 = Pockets V2 read/write support.
create table if not exists public.pocket_client_capabilities (
  user_id uuid primary key references auth.users(id) on delete cascade,
  capability integer not null check (capability >= 0),
  platform text,
  app_version text,
  updated_at timestamptz not null default now()
);
alter table public.pocket_client_capabilities enable row level security;
revoke all on public.pocket_client_capabilities from public, anon, authenticated;
drop policy if exists pocket_client_capabilities_read_own on public.pocket_client_capabilities;
create policy pocket_client_capabilities_read_own on public.pocket_client_capabilities
  for select to authenticated using (user_id = auth.uid());
grant select on public.pocket_client_capabilities to authenticated;

create or replace function public.pocket_feature_from_month_v1(
  p_feature text, p_scope_kind text, p_scope_id uuid
) returns date
language sql
stable
security definer
set search_path = ''
as $$
  select min(a.activated_from_month)
  from public.pocket_feature_activations a
  where a.feature = p_feature
    and (
      a.scope_kind = 'global'
      or (a.scope_kind = p_scope_kind and a.scope_id = p_scope_id)
    );
$$;

create or replace function public.pocket_feature_active_v1(
  p_feature text, p_scope_kind text, p_scope_id uuid, p_month date
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    public.pocket_feature_from_month_v1(p_feature, p_scope_kind, p_scope_id)
      <= date_trunc('month', p_month)::date,
    false
  );
$$;

create or replace function public.pocket_feature_writes_enabled_v1(p_feature text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select c.writes_enabled from public.pocket_feature_controls c where c.feature = p_feature
  ), false);
$$;

-- Every current member of a shared Space must have registered a capable
-- client before new financial state that older clients cannot represent is
-- admitted there.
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
      and coalesce(c.capability, 0) < p_capability
  );
$$;

create or replace function public.register_pocket_client_capability_v1(
  p_capability integer,
  p_platform text default null,
  p_app_version text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_capability integer;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_capability is null or p_capability < 0 or p_capability > 100 then
    raise exception 'Invalid capability' using errcode = '22023';
  end if;
  -- Capability never decreases: a user keeps the highest version they have
  -- used. Older devices of the same user are a documented limitation.
  insert into public.pocket_client_capabilities as c (
    user_id, capability, platform, app_version, updated_at
  ) values (
    v_user, p_capability, left(p_platform, 40), left(p_app_version, 40), now()
  )
  on conflict (user_id) do update set
    capability = greatest(c.capability, excluded.capability),
    platform = excluded.platform,
    app_version = excluded.app_version,
    updated_at = excluded.updated_at
  returning capability into v_capability;
  return jsonb_build_object('capability', v_capability);
end;
$$;

-- The budget anchor month whose financial cycle contains the user's current
-- wall-clock date. Same rule as the carry-over edit window in
-- save_pockets_month_v1.
create or replace function public.pocket_current_anchor_month_v1(p_user_id uuid)
returns date
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_local date := public.recurring_recipient_wall_now_v1(p_user_id, now())::date;
  v_start_day integer := public.user_financial_month_start_day(p_user_id);
  v_month date := date_trunc('month', v_local)::date;
begin
  if v_local < public.financial_cycle_start_for_month(v_month, v_start_day) then
    v_month := (v_month - interval '1 month')::date;
  end if;
  return v_month;
end;
$$;

revoke all on function public.pocket_feature_from_month_v1(text, text, uuid) from public, anon;
revoke all on function public.pocket_feature_active_v1(text, text, uuid, date) from public, anon;
revoke all on function public.pocket_feature_writes_enabled_v1(text) from public, anon;
revoke all on function public.pocket_household_members_capable_v1(uuid, integer) from public, anon;
revoke all on function public.register_pocket_client_capability_v1(integer, text, text) from public, anon;
revoke all on function public.pocket_current_anchor_month_v1(uuid) from public, anon;
grant execute on function public.pocket_feature_from_month_v1(text, text, uuid) to authenticated, service_role;
grant execute on function public.pocket_feature_active_v1(text, text, uuid, date) to authenticated, service_role;
grant execute on function public.pocket_feature_writes_enabled_v1(text) to authenticated, service_role;
grant execute on function public.pocket_household_members_capable_v1(uuid, integer) to authenticated, service_role;
grant execute on function public.register_pocket_client_capability_v1(integer, text, text) to authenticated;
grant execute on function public.pocket_current_anchor_month_v1(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Additive Pocket columns (nullable, no defaults: older writers keep their
--    exact behaviour)
-- ---------------------------------------------------------------------------
alter table public.budgets
  add column if not exists continued_from_budget_id uuid
    references public.budgets(id) on delete set null,
  add column if not exists continued_revision bigint;

comment on column public.budgets.continued_from_budget_id is
  'Set when the server continued this period from an earlier saved period. Null for every user-saved period.';
comment on column public.budgets.continued_revision is
  'Pocket month revision immediately after continuation. Equal to the current revision only while the period is untouched.';

-- Null = legacy behaviour (base currency only). 'all' converts every currency
-- into the Pocket base currency.
alter table public.budget_envelopes
  add column if not exists currency_tracking text;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'budget_envelopes_currency_tracking_check'
      and conrelid = 'public.budget_envelopes'::regclass
  ) then
    alter table public.budget_envelopes
      add constraint budget_envelopes_currency_tracking_check
      check (currency_tracking is null or currency_tracking in ('base', 'all')) not valid;
  end if;
end;
$$;
alter table public.budget_envelopes validate constraint budget_envelopes_currency_tracking_check;

comment on column public.budget_envelopes.currency_tracking is
  'Null or base: only expenses in the Pocket currency count. all: every currency counts after transaction-date conversion.';

-- Released clients may update budget_envelopes directly under RLS. They must
-- not be able to change the currency policy outside the admitted RPC path.
create or replace function public.guard_pocket_currency_tracking_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') and (
    (tg_op = 'INSERT' and new.currency_tracking is not null)
    or (tg_op = 'UPDATE' and new.currency_tracking is distinct from old.currency_tracking)
  ) then
    raise exception 'Currency tracking changes require the revisioned Pocket save'
      using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_pocket_currency_tracking_write on public.budget_envelopes;
create trigger guard_pocket_currency_tracking_write
before insert or update of currency_tracking on public.budget_envelopes
for each row execute function public.guard_pocket_currency_tracking_write();

-- ---------------------------------------------------------------------------
-- 3. Exchange-rate history
--
-- currency_rate_snapshots keeps only the latest USD-based table. Pocket
-- conversion needs stable transaction-date rates, so every captured snapshot
-- is also appended once per source date. Rows are immutable once captured.
-- ---------------------------------------------------------------------------
create table if not exists public.currency_rate_daily (
  base_currency text not null check (base_currency ~ '^[A-Z]{3}$'),
  rate_date date not null,
  rates jsonb not null check (jsonb_typeof(rates) = 'object'),
  source text not null,
  source_updated_at timestamptz,
  captured_at timestamptz not null default now(),
  primary key (base_currency, rate_date)
);
alter table public.currency_rate_daily enable row level security;
drop policy if exists currency_rate_daily_read_authenticated on public.currency_rate_daily;
create policy currency_rate_daily_read_authenticated on public.currency_rate_daily
  for select to authenticated using (true);
revoke insert, update, delete on public.currency_rate_daily from public, anon, authenticated;
grant select on public.currency_rate_daily to authenticated;

create or replace function public.capture_currency_rate_daily_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.currency_rate_daily (
    base_currency, rate_date, rates, source, source_updated_at
  ) values (
    new.base_currency,
    (coalesce(new.source_updated_at, new.fetched_at) at time zone 'UTC')::date,
    new.rates,
    new.source,
    new.source_updated_at
  ) on conflict (base_currency, rate_date) do nothing;
  return new;
end;
$$;
revoke all on function public.capture_currency_rate_daily_v1() from public, anon, authenticated;
drop trigger if exists capture_currency_rate_daily on public.currency_rate_snapshots;
create trigger capture_currency_rate_daily
after insert or update of rates, source_updated_at on public.currency_rate_snapshots
for each row execute function public.capture_currency_rate_daily_v1();

insert into public.currency_rate_daily (base_currency, rate_date, rates, source, source_updated_at)
select s.base_currency,
  (coalesce(s.source_updated_at, s.fetched_at) at time zone 'UTC')::date,
  s.rates, s.source, s.source_updated_at
from public.currency_rate_snapshots s
on conflict (base_currency, rate_date) do nothing;

-- Deterministic quote for one currency pair on a transaction date.
-- status:
--   native      same currency, rate 1
--   converted   rate captured for that date, or the nearest earlier captured
--               date when a later capture proves the date was skipped
--               (weekends, holidays, gaps). Final.
--   provisional nearest earlier rate while no capture on/after the date exists
--               yet. May change once that date is captured.
--   estimated   date precedes all history; earliest capture used. Final.
--   missing     no rate for one of the currencies. Never substituted.
create or replace function public.pocket_fx_quote_v1(
  p_from text, p_to text, p_on date
) returns table (rate_numerator numeric, rate_denominator numeric, rate_date date, status text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_from text := upper(trim(coalesce(p_from, '')));
  v_to text := upper(trim(coalesce(p_to, '')));
  v_found record;
begin
  if v_from = v_to and v_from <> '' then
    return query select 1::numeric, 1::numeric, p_on, 'native'::text;
    return;
  end if;
  if v_from !~ '^[A-Z]{3}$' or v_to !~ '^[A-Z]{3}$' or p_on is null then
    return query select null::numeric, null::numeric, null::date, 'missing'::text;
    return;
  end if;

  select d.rate_date, (d.rates ->> v_to)::numeric as num, (d.rates ->> v_from)::numeric as den
  into v_found
  from public.currency_rate_daily d
  where d.base_currency = 'USD'
    and d.rate_date <= p_on
    and jsonb_typeof(d.rates -> v_to) = 'number'
    and jsonb_typeof(d.rates -> v_from) = 'number'
    and (d.rates ->> v_to)::numeric > 0
    and (d.rates ->> v_from)::numeric > 0
  order by d.rate_date desc
  limit 1;

  if found then
    return query select v_found.num, v_found.den, v_found.rate_date,
      case
        when v_found.rate_date = p_on then 'converted'
        when exists (
          select 1 from public.currency_rate_daily later
          where later.base_currency = 'USD' and later.rate_date > p_on
        ) then 'converted'
        else 'provisional'
      end::text;
    return;
  end if;

  select d.rate_date, (d.rates ->> v_to)::numeric as num, (d.rates ->> v_from)::numeric as den
  into v_found
  from public.currency_rate_daily d
  where d.base_currency = 'USD'
    and jsonb_typeof(d.rates -> v_to) = 'number'
    and jsonb_typeof(d.rates -> v_from) = 'number'
    and (d.rates ->> v_to)::numeric > 0
    and (d.rates ->> v_from)::numeric > 0
  order by d.rate_date asc
  limit 1;

  if found then
    return query select v_found.num, v_found.den, v_found.rate_date, 'estimated'::text;
    return;
  end if;

  return query select null::numeric, null::numeric, null::date, 'missing'::text;
end;
$$;

-- Converts signed amount cents once, with symmetric half-away-from-zero
-- rounding at the final cent (numeric round), from the exact rational
-- amount * to_rate / from_rate. Same boundary as Desktop
-- convertCurrencyAmountToCents. Missing rates return a null contribution.
create or replace function public.pocket_fx_convert_cents_v1(
  p_amount_cents bigint, p_from text, p_to text, p_on date
) returns table (contribution_cents bigint, rate numeric, rate_date date, status text)
language sql
stable
security definer
set search_path = ''
as $$
  select
    case
      when q.status = 'native' then p_amount_cents
      when q.status = 'missing' or p_amount_cents is null then null
      else round(p_amount_cents::numeric * q.rate_numerator / q.rate_denominator)::bigint
    end,
    case when q.rate_denominator is null then null
      else round(q.rate_numerator / q.rate_denominator, 12) end,
    q.rate_date,
    q.status
  from public.pocket_fx_quote_v1(p_from, p_to, p_on) q;
$$;

revoke all on function public.pocket_fx_quote_v1(text, text, date) from public, anon;
revoke all on function public.pocket_fx_convert_cents_v1(bigint, text, text, date) from public, anon;
grant execute on function public.pocket_fx_quote_v1(text, text, date) to authenticated, service_role;
grant execute on function public.pocket_fx_convert_cents_v1(bigint, text, text, date) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Explicit transaction assignments
--
-- Only explicit user decisions are stored. Automatic category membership is
-- never materialised. pocket_id is the stable Pocket identity
-- (budget_envelopes.rollover_group_id); a row applies to whichever monthly
-- instance of that Pocket covers the expense's financial cycle.
-- ---------------------------------------------------------------------------
create table if not exists public.pocket_transaction_assignments (
  id uuid primary key default gen_random_uuid(),
  expense_id uuid not null references public.expenses(id) on delete cascade,
  pocket_id uuid not null,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  household_id uuid references public.households(id) on delete cascade,
  state text not null check (state in ('include', 'exclude', 'automatic')),
  revision bigint not null default 1 check (revision > 0),
  last_mutation_id text not null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  constraint pocket_transaction_assignments_expense_pocket_key unique (expense_id, pocket_id)
);
create index if not exists idx_pocket_assignments_pocket_active
  on public.pocket_transaction_assignments (pocket_id, expense_id)
  where state <> 'automatic';
create index if not exists idx_pocket_assignments_personal_delta
  on public.pocket_transaction_assignments (owner_user_id, updated_at, id)
  where household_id is null;
create index if not exists idx_pocket_assignments_household_delta
  on public.pocket_transaction_assignments (household_id, updated_at, id)
  where household_id is not null;

alter table public.pocket_transaction_assignments enable row level security;
drop policy if exists pocket_transaction_assignments_read_scope on public.pocket_transaction_assignments;
create policy pocket_transaction_assignments_read_scope on public.pocket_transaction_assignments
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
          where e.id = pocket_transaction_assignments.expense_id
            and e.privacy_scope in ('full', 'balances_only')
        )
      )
    )
  );
revoke all on public.pocket_transaction_assignments from public, anon, authenticated;
grant select on public.pocket_transaction_assignments to authenticated;

create table if not exists public.pocket_assignment_tombstones (
  assignment_id uuid primary key,
  expense_id uuid not null,
  pocket_id uuid not null,
  owner_user_id uuid not null,
  household_id uuid,
  deleted_at timestamptz not null default clock_timestamp()
);
create index if not exists idx_pocket_assignment_tombstones_personal
  on public.pocket_assignment_tombstones (owner_user_id, deleted_at, assignment_id)
  where household_id is null;
create index if not exists idx_pocket_assignment_tombstones_household
  on public.pocket_assignment_tombstones (household_id, deleted_at, assignment_id)
  where household_id is not null;
alter table public.pocket_assignment_tombstones enable row level security;
revoke all on public.pocket_assignment_tombstones from public, anon, authenticated;

create table if not exists public.pocket_assignment_mutation_receipts (
  actor_id uuid not null references auth.users(id) on delete cascade,
  mutation_id text not null,
  request_payload jsonb not null,
  response_payload jsonb not null,
  created_at timestamptz not null default now(),
  primary key (actor_id, mutation_id)
);
alter table public.pocket_assignment_mutation_receipts enable row level security;
revoke all on public.pocket_assignment_mutation_receipts from public, anon, authenticated;

create or replace function public.record_pocket_assignment_tombstone_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.pocket_assignment_tombstones (
    assignment_id, expense_id, pocket_id, owner_user_id, household_id, deleted_at
  ) values (
    old.id, old.expense_id, old.pocket_id, old.owner_user_id, old.household_id, clock_timestamp()
  ) on conflict (assignment_id) do update set deleted_at = excluded.deleted_at;
  return old;
end;
$$;
revoke all on function public.record_pocket_assignment_tombstone_v1() from public, anon, authenticated;
drop trigger if exists record_pocket_assignment_tombstone on public.pocket_transaction_assignments;
create trigger record_pocket_assignment_tombstone
after delete on public.pocket_transaction_assignments
for each row execute function public.record_pocket_assignment_tombstone_v1();

-- Moving a transaction to another Space or owner must not leave a readable
-- assignment in the previous Space. Removal is transactional with the move.
create or replace function public.clear_pocket_assignments_on_scope_change_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.pocket_transaction_assignments a where a.expense_id = new.id;
  return null;
end;
$$;
revoke all on function public.clear_pocket_assignments_on_scope_change_v1() from public, anon, authenticated;
drop trigger if exists clear_pocket_assignments_on_scope_change on public.expenses;
create trigger clear_pocket_assignments_on_scope_change
after update of household_id, user_id on public.expenses
for each row
when (old.household_id is distinct from new.household_id or old.user_id is distinct from new.user_id)
execute function public.clear_pocket_assignments_on_scope_change_v1();

-- The monthly instance of a Pocket that covers an anchor month, restricted to
-- one persisted scope. Duplicate lineage rows within one budget (not expected,
-- verified before rollout) resolve with the same ordering as rollover history.
create or replace function public.pocket_instance_for_month_v1(
  p_pocket_id uuid, p_household_id uuid, p_owner_user_id uuid, p_month date
) returns table (envelope_id uuid, budget_id uuid, budget_month date, currency text, currency_tracking text)
language sql
stable
security definer
set search_path = ''
as $$
  select e.id, b.id, date_trunc('month', b.period_month)::date, upper(e.currency),
    coalesce(e.currency_tracking, 'base')
  from public.budget_envelopes e
  join public.budgets b on b.id = e.budget_id
  where e.rollover_group_id = p_pocket_id
    and (
      (p_household_id is null and b.household_id is null and b.user_id = p_owner_user_id
        and e.user_id = p_owner_user_id and e.household_id is null)
      or (p_household_id is not null and b.household_id = p_household_id
        and e.household_id = p_household_id)
    )
  order by
    (date_trunc('month', b.period_month)::date = date_trunc('month', p_month)::date) desc,
    (date_trunc('month', b.period_month)::date <= date_trunc('month', p_month)::date) desc,
    abs(date_trunc('month', b.period_month)::date - date_trunc('month', p_month)::date),
    (b.period_month = date_trunc('month', b.period_month)::date) desc,
    e.updated_at desc nulls last, e.created_at desc nulls last, e.id
  limit 1;
$$;
revoke all on function public.pocket_instance_for_month_v1(uuid, uuid, uuid, date) from public, anon, authenticated;

-- Batch write of explicit membership decisions. All-or-nothing, idempotent by
-- (actor, mutation id). Errors are coded so callers never learn more about a
-- transaction than its existing visibility allows: a missing transaction and a
-- transaction hidden from the caller return the same NOT_FOUND code.
create or replace function public.set_pocket_transaction_assignments_v1(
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
  v_response jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Assignment does not belong to the authenticated user' using errcode = '42501';
  end if;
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

    select * into v_instance
    from public.pocket_instance_for_month_v1(
      v_pocket_id, v_expense.household_id, v_expense.user_id, v_expense.date
    );
    if not found then
      return jsonb_build_object('success', false, 'code', 'POCKET_NOT_FOUND', 'retryable', false,
        'pocketId', v_pocket_id);
    end if;
    if v_state = 'include'
       and v_instance.currency <> v_expense.currency
       and not (
         v_instance.currency_tracking = 'all'
         and public.pocket_feature_active_v1('multi_currency_pockets', v_scope_kind, v_scope_id,
           v_instance.budget_month)
       ) then
      return jsonb_build_object('success', false, 'code', 'CURRENCY_POLICY', 'retryable', false,
        'expenseId', v_expense_id, 'pocketId', v_pocket_id);
    end if;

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
    order by value ->> 'expenseId', value ->> 'pocketId'
  loop
    v_expense_id := (v_change ->> 'expenseId')::uuid;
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

  v_response := jsonb_build_object('success', true, 'assignments', v_results);
  insert into public.pocket_assignment_mutation_receipts (
    actor_id, mutation_id, request_payload, response_payload
  ) values (p_user_id, p_mutation_id, v_request, v_response);
  return v_response;
end;
$$;
revoke all on function public.set_pocket_transaction_assignments_v1(uuid, text, jsonb) from public, anon;
grant execute on function public.set_pocket_transaction_assignments_v1(uuid, text, jsonb) to authenticated;

-- Incremental assignment sync for offline clients. Cursor: (changed_at, id),
-- inclusive of rows strictly after the cursor. Clients should keep a small
-- overlap window because commit order can differ from timestamp order.
create or replace function public.get_pocket_assignment_delta_v1(
  p_user_id uuid,
  p_since timestamptz default null,
  p_since_id uuid default null,
  p_limit integer default 500
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 500), 1000));
  v_since timestamptz := coalesce(p_since, '-infinity'::timestamptz);
  v_since_id uuid := coalesce(p_since_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_rows jsonb;
  v_tombstones jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized assignment delta' using errcode = '42501';
  end if;

  with visible as (
    select a.*
    from public.pocket_transaction_assignments a
    join public.expenses e on e.id = a.expense_id
    where (a.updated_at, a.id) > (v_since, v_since_id)
      and (
        (a.household_id is null and a.owner_user_id = p_user_id)
        or (
          a.household_id is not null
          and exists (
            select 1 from public.household_members m
            where m.household_id = a.household_id and m.user_id = p_user_id
          )
          and (e.user_id = p_user_id or e.privacy_scope in ('full', 'balances_only'))
        )
      )
    order by a.updated_at, a.id
    limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', v.id, 'expense_id', v.expense_id, 'pocket_id', v.pocket_id,
    'household_id', v.household_id, 'state', v.state, 'revision', v.revision,
    'updated_at', v.updated_at
  ) order by v.updated_at, v.id), '[]'::jsonb)
  into v_rows
  from visible v;

  with visible as (
    select t.*
    from public.pocket_assignment_tombstones t
    where (t.deleted_at, t.assignment_id) > (v_since, v_since_id)
      and (
        (t.household_id is null and t.owner_user_id = p_user_id)
        or (t.household_id is not null and exists (
          select 1 from public.household_members m
          where m.household_id = t.household_id and m.user_id = p_user_id
        ))
      )
    order by t.deleted_at, t.assignment_id
    limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', v.assignment_id, 'expense_id', v.expense_id, 'pocket_id', v.pocket_id,
    'household_id', v.household_id, 'deleted_at', v.deleted_at
  ) order by v.deleted_at, v.assignment_id), '[]'::jsonb)
  into v_tombstones
  from visible v;

  return jsonb_build_object(
    'assignments', v_rows,
    'tombstones', v_tombstones,
    'has_more', jsonb_array_length(v_rows) >= v_limit or jsonb_array_length(v_tombstones) >= v_limit
  );
end;
$$;
revoke all on function public.get_pocket_assignment_delta_v1(uuid, timestamptz, uuid, integer) from public, anon;
grant execute on function public.get_pocket_assignment_delta_v1(uuid, timestamptz, uuid, integer) to authenticated;

commit;
