-- Debts with a member who was removed from (or left) a Shared Space can be
-- settled by that pair only (owner decision 2026-12-15).
--
-- Removing a membership keeps the expenses, splits and settlement payments,
-- so the remaining members still see the balance with the former member
-- (households_get_pairwise_settlement_balances_v2). But both settlement
-- RPCs required both people to be current members, so neither side could
-- settle it, and the former member could not even read it.
--
-- Now, when one or both of the pair are no longer members and the pair has
-- settlement history in that Space (a split line between them or a recorded
-- payment between them):
-- - households_get_settlement_calculation_v3 returns that pair's snapshot,
-- - households_settle_amount_and_notify_v2 records a payment for that pair,
--   with the same snapshot token, idempotency and conflict rules,
-- - households_get_former_space_balances_v1() lists, for the caller, the
--   non-zero balances they still have in Spaces they no longer belong to.
-- Nothing else changes: the former member gets no membership, cannot read
-- the Space's rows, wallets, summaries or other pairs, and cannot write
-- anything else. Outsiders without pair history are refused as before, with
-- the same messages.
--
-- Mechanism: the settlement read path is a chain of SECURITY DEFINER
-- functions that each check public.is_member_of_household. The two RPCs open
-- a transaction-local scope 'moneko.former_settlement_pair' =
-- '<household>:<user>,<user>' only after verifying the pair's history, and
-- close it before returning. While it is open, is_member_of_household treats
-- exactly those two users as members of exactly that Space. Clients cannot
-- set custom settings through PostgREST; the scope is cleared before the RPC
-- returns (an error aborts the transaction), so no later statement in the
-- same transaction sees it.
--
-- Rollback: restore is_member_of_household, the two RPCs from
-- 20261205000000_production_schema_baseline.sql and drop the new functions.

begin;

create or replace function public.households_settlement_pair_has_history_v1(
  p_household_id uuid,
  p_user_a uuid,
  p_user_b uuid
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_household_id is not null
    and p_user_a is not null
    and p_user_b is not null
    and p_user_a <> p_user_b
    and (
      exists (
        select 1
        from public.expense_split_groups split_group
        join public.expense_split_lines split_line
          on split_line.split_group_id = split_group.id
        where split_group.household_id = p_household_id
          and split_group.is_recurring_template is false
          -- A zero share is no obligation between the two.
          and coalesce(split_line.amount_cents, 1) > 0
          and (
            (split_group.payer_user_id = p_user_a and split_line.user_id = p_user_b)
            or (split_group.payer_user_id = p_user_b and split_line.user_id = p_user_a)
          )
      )
      or exists (
        select 1
        from public.household_settlement_events event
        where event.household_id = p_household_id
          and (
            (event.payer_user_id = p_user_a and event.participant_user_id = p_user_b)
            or (event.payer_user_id = p_user_b and event.participant_user_id = p_user_a)
          )
      )
    );
$$;

revoke all on function public.households_settlement_pair_has_history_v1(uuid, uuid, uuid)
  from public, anon, authenticated;

-- Same definition as the baseline plus the pair scope.
create or replace function public.is_member_of_household(
  hh_id uuid,
  uid uuid default auth.uid()
) returns boolean
language sql
security definer
set search_path to 'public'
as $$
  select exists (
    select 1 from public.household_members hm
    where hm.household_id = hh_id
      and hm.user_id = coalesce(uid, auth.uid())
  ) or (
    coalesce(current_setting('moneko.former_settlement_pair', true), '') <> ''
    and split_part(current_setting('moneko.former_settlement_pair', true), ':', 1) = hh_id::text
    and coalesce(uid, auth.uid())::text = any(string_to_array(
      split_part(current_setting('moneko.former_settlement_pair', true), ':', 2), ','
    ))
  );
$$;

-- Opens the scope when the pair may settle outside current membership.
create or replace function public.households_open_former_settlement_pair_v1(
  p_household_id uuid,
  p_actor_user_id uuid,
  p_member_user_id uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_is_member boolean;
  v_member_is_member boolean;
begin
  perform set_config('moneko.former_settlement_pair', '', true);
  if p_household_id is null or p_actor_user_id is null
    or p_member_user_id is null or p_actor_user_id = p_member_user_id
  then
    return false;
  end if;
  select exists (
    select 1 from public.household_members member
    where member.household_id = p_household_id and member.user_id = p_actor_user_id
  ), exists (
    select 1 from public.household_members member
    where member.household_id = p_household_id and member.user_id = p_member_user_id
  )
  into v_actor_is_member, v_member_is_member;
  if v_actor_is_member and v_member_is_member then
    return false;
  end if;
  if not public.households_settlement_pair_has_history_v1(
    p_household_id, p_actor_user_id, p_member_user_id
  ) then
    return false;
  end if;
  perform set_config(
    'moneko.former_settlement_pair',
    p_household_id::text || ':' || p_actor_user_id::text || ',' || p_member_user_id::text,
    true
  );
  return true;
end;
$$;

revoke all on function public.households_open_former_settlement_pair_v1(uuid, uuid, uuid)
  from public, anon, authenticated;

create or replace function public.households_get_settlement_calculation_v3(
  p_household_id uuid,
  p_member_user_id uuid,
  p_currency text default null::text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_actor_id uuid := (select auth.uid());
  v_currency text;
  v_result jsonb;
begin
  if v_actor_id is null then
    raise exception 'households_get_settlement_calculation_v3: auth.uid() is null';
  end if;
  if p_member_user_id = v_actor_id then
    raise exception 'households_get_settlement_calculation_v3: member must be another user';
  end if;
  perform public.households_open_former_settlement_pair_v1(
    p_household_id, v_actor_id, p_member_user_id
  );
  if not public.is_member_of_household(p_household_id, v_actor_id) then
    raise exception 'households_get_settlement_calculation_v3: actor not member of household';
  end if;
  if not public.is_member_of_household(p_household_id, p_member_user_id) then
    raise exception 'households_get_settlement_calculation_v3: member not member of household';
  end if;

  if p_currency is not null and btrim(p_currency) <> '' then
    v_currency := upper(btrim(p_currency));
  else
    select upper(household.currency)
    into v_currency
    from public.households household
    where household.id = p_household_id;
  end if;

  v_result := public.households_build_settlement_snapshot_v3(
    p_household_id,
    v_actor_id,
    p_member_user_id,
    v_currency
  );
  perform set_config('moneko.former_settlement_pair', '', true);
  return v_result;
end;
$$;

create or replace function public.households_settle_amount_and_notify_v2(
  p_household_id uuid,
  p_member_user_id uuid,
  p_mode text,
  p_amount_cents bigint,
  p_currency text,
  p_expected_snapshot_token text,
  p_client_mutation_id text,
  p_settlement_note text default null::text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_actor_id uuid := (select auth.uid());
  v_result jsonb;
begin
  if v_actor_id is not null and p_member_user_id is distinct from v_actor_id then
    perform public.households_open_former_settlement_pair_v1(
      p_household_id, v_actor_id, p_member_user_id
    );
  end if;
  v_result := public.households_settle_amount_and_notify_v3_internal(
    p_household_id,
    p_member_user_id,
    p_mode,
    p_amount_cents,
    p_currency,
    p_settlement_note,
    p_expected_snapshot_token,
    p_client_mutation_id
  );
  perform set_config('moneko.former_settlement_pair', '', true);
  return v_result;
end;
$$;

-- The caller's non-zero balances in Spaces they no longer belong to, one row
-- per counterparty and currency, with the snapshot token to settle it.
create or replace function public.households_get_former_space_balances_v1()
returns table (
  household_id uuid,
  household_name text,
  other_user_id uuid,
  other_display_name text,
  currency text,
  net_cents bigint,
  snapshot_token text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := (select auth.uid());
  v_pairs jsonb;
  v_pair jsonb;
  v_snapshot jsonb;
begin
  if v_actor_id is null then
    raise exception 'households_get_former_space_balances_v1: auth.uid() is null';
  end if;
  perform set_config('moneko.former_settlement_pair', '', true);

  with pairs as (
    select split_group.household_id,
      case when split_group.payer_user_id = v_actor_id
        then split_line.user_id else split_group.payer_user_id end as other_user_id,
      upper(split_group.currency) as currency
    from public.expense_split_groups split_group
    join public.expense_split_lines split_line
      on split_line.split_group_id = split_group.id
    where split_group.is_recurring_template is false
      and split_group.payer_user_id <> split_line.user_id
      and v_actor_id in (split_group.payer_user_id, split_line.user_id)
    union
    select event.household_id,
      case when event.payer_user_id = v_actor_id
        then event.participant_user_id else event.payer_user_id end,
      upper(event.currency)
    from public.household_settlement_events event
    where v_actor_id in (event.payer_user_id, event.participant_user_id)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'household_id', pair.household_id,
    'other_user_id', pair.other_user_id,
    'currency', pair.currency
  ) order by pair.household_id, pair.other_user_id, pair.currency), '[]'::jsonb)
  into v_pairs
  from (select distinct * from pairs) pair
  where not exists (
    select 1 from public.household_members member
    where member.household_id = pair.household_id
      and member.user_id = v_actor_id
  );

  for v_pair in select value from jsonb_array_elements(v_pairs)
  loop
    begin
      if public.households_open_former_settlement_pair_v1(
        (v_pair ->> 'household_id')::uuid,
        v_actor_id,
        (v_pair ->> 'other_user_id')::uuid
      ) then
        v_snapshot := public.households_build_settlement_snapshot_v3(
          (v_pair ->> 'household_id')::uuid,
          v_actor_id,
          (v_pair ->> 'other_user_id')::uuid,
          v_pair ->> 'currency'
        );
        perform set_config('moneko.former_settlement_pair', '', true);
        if coalesce((v_snapshot ->> 'net_cents')::bigint, 0) <> 0 then
          household_id := (v_pair ->> 'household_id')::uuid;
          other_user_id := (v_pair ->> 'other_user_id')::uuid;
          currency := v_pair ->> 'currency';
          net_cents := (v_snapshot ->> 'net_cents')::bigint;
          snapshot_token := v_snapshot ->> 'snapshot_token';
          select household.name into household_name
          from public.households household
          where household.id = household_id;
          select nullif(btrim(app_user.full_name), '') into other_display_name
          from public.users app_user
          where app_user.id = other_user_id;
          return next;
        end if;
      end if;
    exception when others then
      -- A pair whose split is mid-write is listed on the next read.
      perform set_config('moneko.former_settlement_pair', '', true);
    end;
  end loop;
  perform set_config('moneko.former_settlement_pair', '', true);
end;
$$;

revoke all on function public.households_get_former_space_balances_v1()
  from public, anon;
grant execute on function public.households_get_former_space_balances_v1()
  to authenticated, service_role;

notify pgrst, 'reload schema';

commit;
