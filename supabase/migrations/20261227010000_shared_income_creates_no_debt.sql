-- Shared income creates no debt between members (owner decision 2026-12-23).
--
-- Before: the split of an income counted like the split of an expense, so a
-- EUR 3,000 salary recorded in a Space of two made the other member owe
-- EUR 1,500. Every balance reader and settlement goes through
-- households_get_pairwise_settlement_balances_v2, which never looked at the
-- transaction's type.
--
-- Now an income split only shows each member's share. The one thing that still
-- counts is what a settlement already closed of it: that payment is in the
-- balance, so dropping the income beside it would invent a debt in the other
-- direction. household_settlement_settled_income keeps that amount.
-- households_record_settled_income_v1 reads it from what the settlements
-- recorded, not from today's split, so an income edited, moved or removed
-- since then stays settled too:
-- - the shares the pair's last full settlement closed. Payments from before
--   July 2026 don't say whether they were full; they count as full when the
--   lines recorded that month leave the pair at zero after them;
-- - what later payments were allocated to it;
-- - less what the one who received it has already paid back, if it was removed
--   or lowered after it was settled.
-- It is an amount of its own instead of a rule over the split lines, because
-- any later full settlement would otherwise turn every older, never settled
-- income back into a debt.
--
-- The amounts are recorded once, here. After that only the bank feed can change
-- them, by correcting an expense to an income: what was paid of it stays
-- settled. The other way round its split becomes a debt from then on.
--
-- New settlements neither pay for nor close an income, so recording one never
-- locks an unpaid income against editing or deleting.
--
-- Not changed: how income is saved and split, settlement events, allocations
-- and cycle baselines already recorded, and every pair without shared income.
--
-- Functions redefined, from 20261205000000_production_schema_baseline.sql:
-- households_get_pairwise_settlement_balances_v2,
-- households_get_settlement_breakdown_share_projection_v3,
-- households_allocate_settlement_event_v2 and
-- households_capture_full_settlement_cycle_v3; from 20261212122000:
-- households_get_split_groups_snapshot_v1, which now marks the groups of an
-- income and adds one group per pair for the settled part, so that Mobile
-- computes the same balance while a change is still waiting to be sent.
--
-- Every step that locks a table live requests write is a short transaction of
-- its own. The trigger does nothing until the last step, which copies the
-- amounts and switches all definitions at once. A step that cannot get its lock
-- can be run again, from the start of this file.
--
-- Rollback: restore those five definitions, then drop the trigger, the three
-- new functions, the table and the index.

begin;
set local lock_timeout = '5s';
create table if not exists public.household_settlement_settled_income (
  household_id uuid not null references public.households(id) on delete cascade,
  -- No foreign key: a deleted income stays settled, like its payment.
  expense_id uuid not null,
  payer_user_id uuid not null references auth.users(id) on delete cascade,
  participant_user_id uuid not null references auth.users(id) on delete cascade,
  currency text not null,
  amount_cents bigint not null check (amount_cents > 0),
  primary key (household_id, expense_id, payer_user_id, participant_user_id, currency)
);
comment on table public.household_settlement_settled_income is
  'What settlements have closed of each shared income. Shared income creates no debt, so this is all of it that still counts in a settlement balance.';
alter table public.household_settlement_settled_income enable row level security;
revoke all on table public.household_settlement_settled_income
  from public, anon, authenticated, service_role;
commit;

begin;
set local lock_timeout = '5s';
-- Finds what settlements closed of one entry.
create index if not exists settlement_baseline_lines_expense_id_idx
  on public.household_settlement_cycle_baseline_lines (expense_id)
  where expense_id is not null;
commit;

begin;
set local lock_timeout = '5s';
create or replace function public.households_reclassify_income_change_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  return null;
end;
$$;
revoke all on function public.households_reclassify_income_change_v1()
  from public, anon, authenticated;
create or replace trigger trg_reclassify_income_change_v1
  after update of type on public.expenses
  for each row
  execute function public.households_reclassify_income_change_v1();
commit;

begin;
set local lock_timeout = '5s';

-- Payments older than the allocation records (April 2026) are allocated below,
-- which locks their Space. Those locks come first, in the order balance reads
-- take them, so the two can't wait for each other.
do $$
declare
  v_household_id uuid;
begin
  for v_household_id in
    select distinct event.household_id
    from public.household_settlement_events event
    where not exists (
      select 1
      from public.household_settlement_event_allocation_status_v2 status
      where status.settlement_event_id = event.id
    )
    order by event.household_id
  loop
    perform pg_advisory_xact_lock(
      hashtextextended('household:' || v_household_id::text, 0)
    );
  end loop;
end;
$$;

-- Every balance read and settlement reads this table, so none can record a
-- payment for an income between the copy below and the new definitions.
lock table public.expense_split_groups in access exclusive mode;

-- The way the settlement breakdown used to allocate them on first view.
do $$
declare
  v_event_id uuid;
begin
  for v_event_id in
    select event.id
    from public.household_settlement_events event
    where not exists (
        select 1
        from public.household_settlement_event_allocation_status_v2 status
        where status.settlement_event_id = event.id
      )
      and exists (
        select 1
        from public.expense_split_groups split_group
        join public.expense_split_lines split_line
          on split_line.split_group_id = split_group.id
        join public.expenses expense
          on expense.id = split_group.expense_id
        where split_group.household_id = event.household_id
          and upper(split_group.currency) = upper(event.currency)
          and split_group.payer_user_id in (event.payer_user_id, event.participant_user_id)
          and split_line.user_id in (event.payer_user_id, event.participant_user_id)
          and split_line.user_id <> split_group.payer_user_id
          and expense.type = 'income'
      )
    order by event.settlement_ledger_seq
  loop
    perform public.households_allocate_settlement_event_v2(v_event_id, 'backfill');
  end loop;
end;
$$;

-- p_household_ids: every Space the entry was split or settled in. Everything
-- below is worked out per Space, so the others cannot change the result.
create or replace function public.households_record_settled_income_v1(
  p_household_ids uuid[], p_expense_id uuid default null)
returns void
language sql
set search_path = ''
as $$
  with july_ledger as (
    -- Every line and payment up to the record made of old pairs in July 2026.
    select cutover.id as cutover_id, line.settlement_ledger_seq as ledger_seq,
      null::uuid as event_id, line.signed_for_user_a_cents as signed_cents
    from public.household_settlement_legacy_cutovers_v3 cutover
    join public.household_settlement_legacy_cutover_lines_v3 line
      on line.cutover_id = cutover.id
    where cutover.household_id = any (p_household_ids)
    union all
    select cutover.id, event.settlement_ledger_seq, event.id,
      case when event.participant_user_id = cutover.user_a_id
        then -event.amount_cents else event.amount_cents end
    from public.household_settlement_legacy_cutovers_v3 cutover
    join public.household_settlement_events event
      on event.household_id = cutover.household_id
      and upper(event.currency) = cutover.currency
      and event.settlement_ledger_seq < cutover.cutover_ledger_seq
      and cutover.user_a_id in (event.payer_user_id, event.participant_user_id)
      and cutover.user_b_id in (event.payer_user_id, event.participant_user_id)
    where cutover.household_id = any (p_household_ids)
  ),
  july_balances as (
    select july_ledger.*, sum(signed_cents) over (
      partition by cutover_id order by ledger_seq
    ) as balance_cents
    from july_ledger
  ),
  last_full_settlement as (
    select distinct on (
      event.household_id,
      least(event.payer_user_id, event.participant_user_id),
      greatest(event.payer_user_id, event.participant_user_id),
      upper(event.currency)
    )
      event.household_id,
      least(event.payer_user_id, event.participant_user_id) as user_a,
      greatest(event.payer_user_id, event.participant_user_id) as user_b,
      upper(event.currency) as currency,
      event.id as event_id,
      event.settlement_ledger_seq as ledger_seq,
      july.cutover_id
    from public.household_settlement_events event
    left join july_balances july
      on july.event_id = event.id
      and event.cleared_pair_balance is null
    where event.household_id = any (p_household_ids)
      and (event.cleared_pair_balance is true or july.balance_cents = 0)
    order by 1, 2, 3, 4, event.settlement_ledger_seq desc
  ),
  -- The shares that settlement closed.
  closed as (
    select line.household_id, coalesce(line.expense_id, line.split_group_id) as expense_id,
      line.split_line_id, line.payer_user_id, line.participant_user_id,
      upper(line.currency) as currency, line.amount_cents, line.expense_type
    from last_full_settlement last_full
    join public.household_settlement_cycle_baseline_lines line
      on line.boundary_event_id = last_full.event_id
    union all
    select line.household_id, coalesce(line.expense_id, line.split_group_id),
      line.split_line_id, line.payer_user_id, line.participant_user_id,
      line.currency, line.amount_cents, line.expense_type
    from last_full_settlement last_full
    join public.household_settlement_legacy_cutover_lines_v3 line
      on line.cutover_id = last_full.cutover_id
      and line.settlement_ledger_seq < last_full.ledger_seq
  ),
  later_payments as (
    select event.household_id, event.payer_user_id, event.participant_user_id,
      upper(event.currency) as currency, last_full.ledger_seq as last_full_seq,
      last_full.cutover_id, sum(event.amount_cents) as paid_cents,
      sum(event.amount_cents - status.allocated_total_cents) as unmatched_cents
    from public.household_settlement_events event
    left join public.household_settlement_event_allocation_status_v2 status
      on status.settlement_event_id = event.id
    left join last_full_settlement last_full
      on last_full.household_id = event.household_id
      and last_full.user_a = least(event.payer_user_id, event.participant_user_id)
      and last_full.user_b = greatest(event.payer_user_id, event.participant_user_id)
      and last_full.currency = upper(event.currency)
    where event.household_id = any (p_household_ids)
      and (last_full.ledger_seq is null
        or event.settlement_ledger_seq > last_full.ledger_seq)
    group by event.household_id, event.payer_user_id, event.participant_user_id,
      upper(event.currency), last_full.ledger_seq, last_full.cutover_id
  ),
  current_lines as (
    select split_group.household_id, split_group.expense_id, split_line.id as split_line_id,
      split_group.payer_user_id, split_line.user_id as participant_user_id,
      upper(split_group.currency) as currency, abs(split_line.amount_cents) as amount_cents,
      split_line.settlement_ledger_seq as ledger_seq, expense.type = 'income' as is_income
    from public.expense_split_lines split_line
    join public.expense_split_groups split_group
      on split_group.id = split_line.split_group_id
      and split_group.is_recurring_template is false
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
    where split_group.household_id = any (p_household_ids)
      and split_line.is_settled is false
      and split_line.user_id <> split_group.payer_user_id
      and abs(split_line.amount_cents) > 0
  ),
  -- After a full payment from before July 2026, later payments were still
  -- allocated to the shares it had closed. They belong to the newer ones, oldest
  -- first like every allocation.
  newer_shares as (
    select line.household_id, line.expense_id, line.payer_user_id, line.participant_user_id,
      line.currency, payment.paid_cents, open_share.cents,
      sum(open_share.cents) over (
        partition by line.household_id, line.payer_user_id, line.participant_user_id, line.currency
        order by line.ledger_seq, line.split_line_id
      ) as cents_so_far
    from later_payments payment
    join current_lines line
      on line.household_id = payment.household_id
      and line.payer_user_id = payment.payer_user_id
      and line.participant_user_id = payment.participant_user_id
      and line.currency = payment.currency
      and line.ledger_seq > payment.last_full_seq
    left join closed
      on closed.split_line_id = line.split_line_id
      and closed.payer_user_id = line.payer_user_id
      and closed.participant_user_id = line.participant_user_id
      and closed.currency = line.currency
    cross join lateral (
      select greatest(line.amount_cents - coalesce(closed.amount_cents, 0), 0) as cents
    ) open_share
    where payment.cutover_id is not null
  ),
  paid_later as (
    select allocation.household_id, allocation.expense_id, allocation.payer_user_id,
      allocation.participant_user_id, upper(allocation.currency) as currency,
      allocation.allocated_amount_cents as amount_cents
    from public.household_settlement_event_allocations_v2 allocation
    join public.household_settlement_events event
      on event.id = allocation.settlement_event_id
    join later_payments payment
      on payment.household_id = allocation.household_id
      and payment.payer_user_id = allocation.payer_user_id
      and payment.participant_user_id = allocation.participant_user_id
      and payment.currency = upper(allocation.currency)
    where payment.cutover_id is null
      and (payment.last_full_seq is null or event.settlement_ledger_seq > payment.last_full_seq)
    union all
    select household_id, expense_id, payer_user_id, participant_user_id, currency,
      least(cents, paid_cents - (cents_so_far - cents))
    from newer_shares
    where paid_cents > cents_so_far - cents
  ),
  income_closed as (
    select part.household_id, part.expense_id, part.payer_user_id, part.participant_user_id,
      part.currency, sum(part.amount_cents) as amount_cents
    from (
      select household_id, expense_id, payer_user_id, participant_user_id, currency,
        amount_cents, expense_type
      from closed
      union all
      select household_id, expense_id, payer_user_id, participant_user_id, currency,
        amount_cents, null
      from paid_later
    ) part
    left join public.expenses expense
      on expense.id = part.expense_id
    where coalesce(expense.type::text, part.expense_type) = 'income'
    group by part.household_id, part.expense_id, part.payer_user_id,
      part.participant_user_id, part.currency
  ),
  -- An income removed or lowered after it was settled left the one who received
  -- it owing the difference. A payment back that no share accounts for is part of
  -- that difference, so this much of the income is open again.
  income_excess as (
    select income.*, excess.cents as excess_cents, coalesce(repayment.cents, 0) as repaid_cents,
      sum(excess.cents) over (
        partition by income.household_id, income.payer_user_id,
          income.participant_user_id, income.currency
        order by income.expense_id
      ) as excess_so_far
    from income_closed income
    cross join lateral (
      select greatest(income.amount_cents - coalesce(sum(line.amount_cents), 0), 0) as cents
      from current_lines line
      where line.household_id = income.household_id
        and line.expense_id = income.expense_id
        and line.payer_user_id = income.payer_user_id
        and line.participant_user_id = income.participant_user_id
        and line.currency = income.currency
    ) excess
    left join lateral (
      select case when payment.cutover_id is null then payment.unmatched_cents
        else payment.paid_cents - coalesce((
          select sum(later.amount_cents)
          from paid_later later
          where later.household_id = payment.household_id
            and later.payer_user_id = payment.payer_user_id
            and later.participant_user_id = payment.participant_user_id
            and later.currency = payment.currency
        ), 0) end as cents
      from later_payments payment
      where payment.household_id = income.household_id
        and payment.payer_user_id = income.participant_user_id
        and payment.participant_user_id = income.payer_user_id
        and payment.currency = income.currency
    ) repayment on true
  ),
  settled as (
    select household_id, expense_id, payer_user_id, participant_user_id, currency,
      amount_cents - greatest(
        least(excess_cents, repaid_cents - (excess_so_far - excess_cents)), 0
      ) as amount_cents
    from income_excess
  )
  insert into public.household_settlement_settled_income
  select household_id, expense_id, payer_user_id, participant_user_id, currency, amount_cents
  from settled
  where amount_cents > 0
    and (p_expense_id is null or expense_id = p_expense_id)
  on conflict (household_id, expense_id, payer_user_id, participant_user_id, currency)
  do update set amount_cents = greatest(
    household_settlement_settled_income.amount_cents, excluded.amount_cents
  );
$$;
comment on function public.households_record_settled_income_v1(uuid[], uuid) is
  'Records what settlements have closed of one shared income, or of all of them, in these Spaces.';
revoke all on function public.households_record_settled_income_v1(uuid[], uuid)
  from public, anon, authenticated, service_role;

-- Where nothing was ever paid, nothing is settled.
select public.households_record_settled_income_v1(
  (select array_agg(distinct event.household_id) from public.household_settlement_events event)
);

create or replace function public.households_settled_income_v1(p_household_id uuid, p_user_id uuid)
returns table(payer_user_id uuid, participant_user_id uuid, currency text, amount_cents bigint)
language sql
stable
set search_path = ''
as $$
  select settled.payer_user_id, settled.participant_user_id, settled.currency,
    sum(settled.amount_cents)::bigint
  from public.household_settlement_settled_income settled
  where settled.household_id = p_household_id
    and p_user_id in (settled.payer_user_id, settled.participant_user_id)
    -- Corrected to an expense by the bank: its split counts instead.
    and not exists (
      select 1
      from public.expenses expense
      where expense.id = settled.expense_id
        and expense.type <> 'income'
    )
  group by settled.payer_user_id, settled.participant_user_id, settled.currency;
$$;
comment on function public.households_settled_income_v1(uuid, uuid) is
  'The settled part of shared income in one member''s balances, per other member and currency.';
revoke all on function public.households_settled_income_v1(uuid, uuid)
  from public, anon, authenticated, service_role;

-- The bank feed can correct an expense to an income and back.
create or replace function public.households_reclassify_income_change_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_ids uuid[];
  v_household_id uuid;
begin
  if (old.type = 'income') = (new.type = 'income') then
    return null;
  end if;

  -- It can have been settled in a Space it has left since.
  select array_agg(space.household_id order by space.household_id)
  into v_household_ids
  from (
    select split_group.household_id
    from public.expense_split_groups split_group
    where split_group.expense_id = new.id
    union
    select allocation.household_id
    from public.household_settlement_event_allocations_v2 allocation
    where allocation.expense_id = new.id
    union
    select line.household_id
    from public.household_settlement_cycle_baseline_lines line
    where line.expense_id = new.id
    union
    select line.household_id
    from public.household_settlement_legacy_cutover_lines_v3 line
    where line.expense_id = new.id
  ) space;
  -- Never shared, like most entries of a bank feed.
  if v_household_ids is null then
    return null;
  end if;

  foreach v_household_id in array v_household_ids loop
    perform pg_advisory_xact_lock(
      hashtextextended('household:' || v_household_id::text, 0)
    );
  end loop;

  if new.type = 'income' then
    perform public.households_record_settled_income_v1(v_household_ids, new.id);
    return null;
  end if;

  -- A debt from now on: settlements recorded meanwhile didn't close it.
  update public.expense_split_lines split_line
  set settlement_ledger_seq = nextval('public.household_settlement_ledger_seq'),
      cycle_boundary_event_id = case
        when split_group.payer_user_id = split_line.user_id then null
        else public.households_latest_full_settlement_boundary_v3(
          split_group.household_id,
          split_group.payer_user_id,
          split_line.user_id,
          split_group.currency,
          null
        )
      end
  from public.expense_split_groups split_group
  where split_group.expense_id = new.id
    and split_line.split_group_id = split_group.id;
  return null;
end;
$$;
revoke all on function public.households_reclassify_income_change_v1()
  from public, anon, authenticated;

create or replace function public.households_get_pairwise_settlement_balances_v2(p_household_id uuid, p_currency text DEFAULT NULL::text) RETURNS TABLE(other_user_id uuid, currency text, split_to_cents bigint, split_from_cents bigint, paid_to_cents bigint, paid_from_cents bigint, net_cents bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_actor_id uuid := (select auth.uid());
  v_currency text;
begin
  if v_actor_id is null then
    raise exception 'households_get_pairwise_settlement_balances_v2: auth.uid() is null';
  end if;
  if not public.is_member_of_household(p_household_id, v_actor_id) then
    raise exception 'households_get_pairwise_settlement_balances_v2: actor not member of household';
  end if;

  if p_currency is not null and btrim(p_currency) <> '' then
    v_currency := upper(btrim(p_currency));
  else
    select upper(household.currency)
    into v_currency
    from public.households household
    where household.id = p_household_id;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('household:' || p_household_id::text, 0)
  );

  if exists (
    select 1
    from public.expense_split_groups split_group
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
       and split_group.is_recurring_template is false
    where split_group.household_id = p_household_id
      and upper(split_group.currency) = v_currency
      and not exists (
        select 1
        from public.household_settlement_finalized_split_groups finalized
        where finalized.split_group_id = split_group.id
      )
  ) then
    raise exception 'settlement_data_incomplete_split_group';
  end if;

  return query
  with deltas as (
    select
      split_group.payer_user_id as other_user_id,
      abs(coalesce(split_line.amount_cents, 0)) as split_to_delta,
      0::bigint as split_from_delta,
      0::bigint as paid_to_delta,
      0::bigint as paid_from_delta
    from public.expense_split_lines split_line
    join public.expense_split_groups split_group
      on split_group.id = split_line.split_group_id
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
      and expense.type <> 'income'
       and split_group.is_recurring_template is false
    where split_group.household_id = p_household_id
      and split_line.is_settled = false
      and split_group.payer_user_id <> v_actor_id
      and split_line.user_id = v_actor_id
      and upper(split_group.currency) = v_currency

    union all

    select
      split_line.user_id,
      0::bigint,
      abs(coalesce(split_line.amount_cents, 0)),
      0::bigint,
      0::bigint
    from public.expense_split_lines split_line
    join public.expense_split_groups split_group
      on split_group.id = split_line.split_group_id
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
      and expense.type <> 'income'
       and split_group.is_recurring_template is false
    where split_group.household_id = p_household_id
      and split_line.is_settled = false
      and split_group.payer_user_id = v_actor_id
      and split_line.user_id <> v_actor_id
      and upper(split_group.currency) = v_currency

    union all

    -- What settlements have closed of a shared income.
    select
      case when settled.participant_user_id = v_actor_id
        then settled.payer_user_id else settled.participant_user_id end,
      case when settled.participant_user_id = v_actor_id
        then settled.amount_cents else 0 end::bigint,
      case when settled.payer_user_id = v_actor_id
        then settled.amount_cents else 0 end::bigint,
      0::bigint,
      0::bigint
    from public.households_settled_income_v1(p_household_id, v_actor_id) settled
    where settled.currency = v_currency

    union all

    select
      settlement.payer_user_id,
      0::bigint,
      0::bigint,
      abs(coalesce(settlement.amount_cents, 0)),
      0::bigint
    from public.household_settlement_events settlement
    where settlement.household_id = p_household_id
      and settlement.participant_user_id = v_actor_id
      and upper(settlement.currency) = v_currency

    union all

    select
      settlement.participant_user_id,
      0::bigint,
      0::bigint,
      0::bigint,
      abs(coalesce(settlement.amount_cents, 0))
    from public.household_settlement_events settlement
    where settlement.household_id = p_household_id
      and settlement.payer_user_id = v_actor_id
      and upper(settlement.currency) = v_currency
  )
  select
    delta.other_user_id,
    v_currency,
    coalesce(sum(delta.split_to_delta), 0)::bigint,
    coalesce(sum(delta.split_from_delta), 0)::bigint,
    coalesce(sum(delta.paid_to_delta), 0)::bigint,
    coalesce(sum(delta.paid_from_delta), 0)::bigint,
    (
      (coalesce(sum(delta.split_to_delta), 0)
        - coalesce(sum(delta.split_from_delta), 0))
      - (coalesce(sum(delta.paid_to_delta), 0)
        - coalesce(sum(delta.paid_from_delta), 0))
    )::bigint
  from deltas delta
  where delta.other_user_id is not null
    and delta.other_user_id <> v_actor_id
  group by delta.other_user_id
  having
    coalesce(sum(delta.split_to_delta), 0) <> 0
    or coalesce(sum(delta.split_from_delta), 0) <> 0
    or coalesce(sum(delta.paid_to_delta), 0) <> 0
    or coalesce(sum(delta.paid_from_delta), 0) <> 0
  order by abs(
    (coalesce(sum(delta.split_to_delta), 0)
      - coalesce(sum(delta.split_from_delta), 0))
    - (coalesce(sum(delta.paid_to_delta), 0)
      - coalesce(sum(delta.paid_from_delta), 0))
  ) desc,
  delta.other_user_id asc;
end;
$$;

create or replace function public.households_get_settlement_breakdown_share_projection_v3(p_household_id uuid, p_other_user_id uuid, p_currency text DEFAULT NULL::text) RETURNS TABLE(direction text, expense_id uuid, split_group_id uuid, split_line_id uuid, expense_date timestamp with time zone, expense_description text, expense_category text, expense_raw_text text, expense_type text, total_amount_cents bigint, remaining_amount_cents bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_actor_id uuid := (select auth.uid());
  v_currency text;
  v_boundary_event_id uuid;
  v_full_boundary_ledger_seq bigint;
  v_full_boundary_created_at timestamptz;
  v_cutover_id uuid;
  v_cutover_ledger_seq bigint;
  v_cutover_created_at timestamptz;
  v_boundary_kind text := 'none';
  v_boundary_ledger_seq bigint;
  v_boundary_display_date timestamptz;
  v_canonical_net bigint := 0;
begin
  if v_actor_id is null then
    raise exception 'households_get_settlement_breakdown_v2: auth.uid() is null';
  end if;
  if p_other_user_id = v_actor_id then
    raise exception 'households_get_settlement_breakdown_v2: other member must differ from actor';
  end if;
  if not public.is_member_of_household(p_household_id, v_actor_id) then
    raise exception 'households_get_settlement_breakdown_v2: actor not member of household';
  end if;
  if not public.is_member_of_household(p_household_id, p_other_user_id) then
    raise exception 'households_get_settlement_breakdown_v2: other member not in household';
  end if;

  if p_currency is not null and btrim(p_currency) <> '' then
    v_currency := upper(btrim(p_currency));
  else
    select upper(household.currency)
    into v_currency
    from public.households household
    where household.id = p_household_id;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('household:' || p_household_id::text, 0)
  );

  if exists (
    select 1
    from public.expense_split_groups split_group
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
       and split_group.is_recurring_template is false
    where split_group.household_id = p_household_id
      and upper(split_group.currency) = v_currency
      and split_group.payer_user_id in (v_actor_id, p_other_user_id)
      and not exists (
        select 1
        from public.household_settlement_finalized_split_groups finalized
        where finalized.split_group_id = split_group.id
      )
  ) then
    raise exception 'settlement_data_incomplete_split_group';
  end if;

  v_boundary_event_id := public.households_latest_full_settlement_boundary_v3(
    p_household_id,
    v_actor_id,
    p_other_user_id,
    v_currency,
    null
  );

  if v_boundary_event_id is not null then
    select event.settlement_ledger_seq, event.created_at
    into v_full_boundary_ledger_seq, v_full_boundary_created_at
    from public.household_settlement_events event
    where event.id = v_boundary_event_id;
  end if;

  select
    cutover.id,
    cutover.cutover_ledger_seq,
    cutover.created_at
  into
    v_cutover_id,
    v_cutover_ledger_seq,
    v_cutover_created_at
  from public.household_settlement_legacy_cutovers_v3 cutover
  where cutover.household_id = p_household_id
    and cutover.user_a_id = case
      when v_actor_id::text < p_other_user_id::text
        then v_actor_id
      else p_other_user_id
    end
    and cutover.user_b_id = case
      when v_actor_id::text < p_other_user_id::text
        then p_other_user_id
      else v_actor_id
    end
    and cutover.currency = v_currency;

  if v_full_boundary_ledger_seq is not null
    and (
      v_cutover_ledger_seq is null
      or v_full_boundary_ledger_seq > v_cutover_ledger_seq
    )
  then
    v_boundary_kind := 'full';
    v_boundary_ledger_seq := v_full_boundary_ledger_seq;
    v_boundary_display_date := v_full_boundary_created_at;
  elsif v_cutover_ledger_seq is not null then
    v_boundary_kind := 'legacy_cutover';
    v_boundary_event_id := null;
    v_boundary_ledger_seq := v_cutover_ledger_seq;
    v_boundary_display_date := v_cutover_created_at;
  else
    v_boundary_event_id := null;
    v_boundary_ledger_seq := null;
    v_boundary_display_date := to_timestamp(0);
  end if;

  select balance.net_cents
  into v_canonical_net
  from public.households_get_pairwise_settlement_balances_v2(
    p_household_id,
    v_currency
  ) balance
  where balance.other_user_id = p_other_user_id;
  v_canonical_net := coalesce(v_canonical_net, 0);

  return query
  with current_lines as (
    select
      split_group.expense_id,
      split_group.id as split_group_id,
      split_line.id as split_line_id,
      split_group.payer_user_id,
      split_line.user_id as participant_user_id,
      case
        when split_group.payer_user_id = p_other_user_id
          and split_line.user_id = v_actor_id
          then abs(split_line.amount_cents)
        else -abs(split_line.amount_cents)
      end::bigint as signed_cents,
      abs(split_line.amount_cents)::bigint as current_total_cents,
      coalesce(
        expense.date::timestamp at time zone 'UTC',
        split_group.created_at
      ) as expense_date,
      split_group.description::text as expense_description,
      expense.category::text as expense_category,
      expense.raw_text::text as expense_raw_text,
      expense.type::text as expense_type,
      split_line.settlement_ledger_seq
    from public.expense_split_lines split_line
    join public.expense_split_groups split_group
      on split_group.id = split_line.split_group_id
    join public.household_settlement_finalized_split_groups finalized
      on finalized.split_group_id = split_group.id
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
      and expense.type <> 'income'
       and split_group.is_recurring_template is false
    where split_group.household_id = p_household_id
      and upper(split_group.currency) = v_currency
      and split_line.is_settled = false
      and split_line.amount_cents is not null
      and split_line.amount_cents > 0
      and (
        (
          split_group.payer_user_id = p_other_user_id
          and split_line.user_id = v_actor_id
        )
        or (
          split_group.payer_user_id = v_actor_id
          and split_line.user_id = p_other_user_id
        )
      )
  ),
  baseline_lines as (
    select
      baseline.expense_id,
      baseline.split_group_id,
      baseline.split_line_id,
      baseline.payer_user_id,
      baseline.participant_user_id,
      case
        when baseline.payer_user_id = p_other_user_id
          and baseline.participant_user_id = v_actor_id
          then abs(baseline.amount_cents)
        else -abs(baseline.amount_cents)
      end::bigint as signed_cents,
      baseline.expense_date,
      baseline.expense_description,
      baseline.expense_category,
      baseline.expense_raw_text,
      baseline.expense_type
    from public.household_settlement_cycle_baseline_lines baseline
    where v_boundary_kind = 'full'
      and baseline.boundary_event_id = v_boundary_event_id
      and baseline.household_id = p_household_id
      and upper(baseline.currency) = v_currency
      and (
        (
          baseline.payer_user_id = p_other_user_id
          and baseline.participant_user_id = v_actor_id
        )
        or (
          baseline.payer_user_id = v_actor_id
          and baseline.participant_user_id = p_other_user_id
        )
      )

    union all

    select
      baseline.expense_id,
      baseline.split_group_id,
      baseline.split_line_id,
      baseline.payer_user_id,
      baseline.participant_user_id,
      case
        when baseline.payer_user_id = p_other_user_id
          and baseline.participant_user_id = v_actor_id
          then abs(baseline.amount_cents)
        else -abs(baseline.amount_cents)
      end::bigint as signed_cents,
      baseline.expense_date,
      baseline.expense_description,
      baseline.expense_category,
      baseline.expense_raw_text,
      baseline.expense_type
    from public.household_settlement_legacy_cutover_lines_v3 baseline
    where v_boundary_kind = 'legacy_cutover'
      and baseline.cutover_id = v_cutover_id
      and baseline.household_id = p_household_id
      and upper(baseline.currency) = v_currency
      and (
        (
          baseline.payer_user_id = p_other_user_id
          and baseline.participant_user_id = v_actor_id
        )
        or (
          baseline.payer_user_id = v_actor_id
          and baseline.participant_user_id = p_other_user_id
        )
      )
  ),
  changes as (
    select
      ('expense:' || current.expense_id::text) as logical_key,
      current.expense_id,
      current.signed_cents as delta_cents
    from current_lines current

    union all

    select
      ('expense:' || baseline.expense_id::text),
      baseline.expense_id,
      -baseline.signed_cents
    from baseline_lines baseline
  ),
  gross_changes as (
    select
      change.logical_key,
      change.expense_id,
      sum(change.delta_cents)::bigint as gross_signed_cents
    from changes change
    group by change.logical_key, change.expense_id
    having sum(change.delta_cents) <> 0
  ),
  visible_expenses as (
    -- Baseline subtraction identifies materially changed sources even if a
    -- legacy row lacks a trustworthy sequence.  The causal sequence also
    -- identifies equal-value replacements and every new/backdated write after
    -- the effective boundary.  It is used only to decide visibility: the
    -- displayed amount below always comes from the current transaction row.
    select gross.expense_id
    from gross_changes gross

    union

    select current.expense_id
    from current_lines current
    where v_boundary_ledger_seq is null
      or current.settlement_ledger_seq > v_boundary_ledger_seq
  ),
  current_gross_rows as (
    select
      current.expense_id,
      sum(current.signed_cents)::bigint as current_signed_cents
    from current_lines current
    join visible_expenses visible
      on visible.expense_id = current.expense_id
    group by current.expense_id
    having sum(current.signed_cents) <> 0
  ),
  candidates as (
    select
      ('expense:' || current_gross.expense_id::text) as logical_key,
      current_gross.expense_id,
      current_gross.current_signed_cents,
      current_rep.split_group_id,
      current_rep.split_line_id,
      current_rep.expense_date,
      current_rep.expense_description,
      current_rep.expense_category,
      current_rep.expense_raw_text,
      current_rep.expense_type,
      current_rep.settlement_ledger_seq
    from current_gross_rows current_gross
    join lateral (
      select current.*
      from current_lines current
      where current.expense_id = current_gross.expense_id
      order by current.settlement_ledger_seq desc, current.split_line_id desc
      limit 1
    ) current_rep on true
  ),
  normal_rows as (
    select
      case
        when candidate.current_signed_cents > 0 then 'you_owe'::text
        else 'they_owe_you'::text
      end as direction,
      candidate.expense_id,
      candidate.split_group_id,
      candidate.split_line_id,
      candidate.expense_date,
      candidate.expense_description,
      candidate.expense_category,
      candidate.expense_raw_text,
      candidate.expense_type,
      abs(candidate.current_signed_cents)::bigint as total_amount_cents,
      abs(candidate.current_signed_cents)::bigint as remaining_amount_cents,
      candidate.current_signed_cents as remaining_signed_cents,
      candidate.settlement_ledger_seq
    from candidates candidate
    -- Deleted sources have no current_gross_rows entry and therefore never
    -- reappear.  Any historical/payment effect is represented only by the
    -- source-free reconciliation row below.
  ),
  normal_total as (
    select coalesce(sum(normal.remaining_signed_cents), 0)::bigint as signed_cents
    from normal_rows normal
  ),
  reconciliation_row as (
    select
      case
        when (v_canonical_net - total.signed_cents) > 0
          then 'you_owe'::text
        else 'they_owe_you'::text
      end as direction,
      null::uuid as expense_id,
      null::uuid as split_group_id,
      null::uuid as split_line_id,
      v_boundary_display_date as expense_date,
      case
        when v_boundary_kind = 'legacy_cutover'
          then 'Balance carried forward'::text
        else 'Settlement adjustment'::text
      end as expense_description,
      null::text as expense_category,
      null::text as expense_raw_text,
      case
        when v_boundary_kind = 'legacy_cutover'
          then 'legacy_carryover'::text
        else 'adjustment'::text
      end as expense_type,
      abs(v_canonical_net - total.signed_cents)::bigint as total_amount_cents,
      abs(v_canonical_net - total.signed_cents)::bigint as remaining_amount_cents,
      9223372036854775807::bigint as settlement_ledger_seq
    from normal_total total
    where v_canonical_net <> total.signed_cents
  ),
  output_rows as (
    select
      normal.direction,
      normal.expense_id,
      normal.split_group_id,
      normal.split_line_id,
      normal.expense_date,
      normal.expense_description,
      normal.expense_category,
      normal.expense_raw_text,
      normal.expense_type,
      normal.total_amount_cents,
      normal.remaining_amount_cents,
      normal.settlement_ledger_seq
    from normal_rows normal

    union all

    select reconciliation.*
    from reconciliation_row reconciliation
  )
  select
    output.direction,
    output.expense_id,
    output.split_group_id,
    output.split_line_id,
    output.expense_date,
    output.expense_description,
    output.expense_category,
    output.expense_raw_text,
    output.expense_type,
    output.total_amount_cents,
    output.remaining_amount_cents
  from output_rows output
  order by
    output.expense_date desc,
    output.settlement_ledger_seq desc,
    output.split_group_id desc nulls last,
    output.split_line_id desc nulls last;
end;
$$;

create or replace function public.households_allocate_settlement_event_v2(p_event_id uuid, p_allocation_source text DEFAULT 'runtime'::text) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_event public.household_settlement_events%rowtype;
  v_remaining bigint := 0;
  v_allocated bigint := 0;
  v_order integer := 0;
  v_candidate record;
begin
  select event.*
  into v_event
  from public.household_settlement_events event
  where event.id = p_event_id;

  if not found then
    return 0;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('household:' || v_event.household_id::text, 0)
  );

  -- Allocation is an immutable event-time audit. Re-running an older event
  -- must never delete/rebuild it on top of allocations from later events.
  select status.allocated_total_cents
  into v_allocated
  from public.household_settlement_event_allocation_status_v2 status
  where status.settlement_event_id = p_event_id;

  if found then
    return v_allocated;
  end if;

  select coalesce(sum(allocation.allocated_amount_cents), 0)::bigint
  into v_allocated
  from public.household_settlement_event_allocations_v2 allocation
  where allocation.settlement_event_id = p_event_id;

  if v_allocated > 0 then
    insert into public.household_settlement_event_allocation_status_v2 (
      settlement_event_id,
      allocated_total_cents,
      allocation_source,
      processed_at
    ) values (
      p_event_id,
      v_allocated,
      'recovered_existing_audit',
      clock_timestamp()
    )
    on conflict (settlement_event_id) do nothing;
    return v_allocated;
  end if;

  v_allocated := 0;

  v_remaining := abs(coalesce(v_event.amount_cents, 0));

  for v_candidate in
    select
      split_line.id as split_line_id,
      split_group.id as split_group_id,
      split_group.expense_id,
      greatest(
        abs(coalesce(split_line.amount_cents, 0))
          - coalesce(baseline.amount_cents, 0)
          - coalesce(existing.allocated_cents, 0),
        0
      )::bigint as remaining_cents
    from public.expense_split_lines split_line
    join public.expense_split_groups split_group
      on split_group.id = split_line.split_group_id
    join public.household_settlement_finalized_split_groups finalized
      on finalized.split_group_id = split_group.id
    join public.expenses expense
      on expense.id = split_group.expense_id
      and expense.deleted_at is null
      and expense.type <> 'income'
       and split_group.is_recurring_template is false
    left join public.household_settlement_cycle_baseline_lines baseline
      on baseline.boundary_event_id = v_event.cycle_boundary_event_id
      and baseline.split_line_id = split_line.id
      and baseline.payer_user_id = split_group.payer_user_id
      and baseline.participant_user_id = split_line.user_id
      and upper(baseline.currency) = upper(split_group.currency)
    left join lateral (
      select coalesce(sum(allocation.allocated_amount_cents), 0) as allocated_cents
      from public.household_settlement_event_allocations_v2 allocation
      join public.household_settlement_events prior_event
        on prior_event.id = allocation.settlement_event_id
      where allocation.split_line_id = split_line.id
        and allocation.settlement_event_id <> p_event_id
        and prior_event.household_id = v_event.household_id
        and upper(prior_event.currency) = upper(v_event.currency)
        and prior_event.payer_user_id = v_event.payer_user_id
        and prior_event.participant_user_id = v_event.participant_user_id
        and prior_event.cycle_boundary_event_id
          is not distinct from v_event.cycle_boundary_event_id
        and prior_event.settlement_ledger_seq < v_event.settlement_ledger_seq
    ) existing on true
    where split_group.household_id = v_event.household_id
      and upper(split_group.currency) = upper(v_event.currency)
      and split_group.payer_user_id = v_event.payer_user_id
      and split_line.user_id = v_event.participant_user_id
      and split_line.is_settled = false
      and abs(coalesce(split_line.amount_cents, 0)) > 0
      and split_line.settlement_ledger_seq < v_event.settlement_ledger_seq
      and split_line.cycle_boundary_event_id
        is not distinct from v_event.cycle_boundary_event_id
    order by
      split_line.settlement_ledger_seq asc,
      coalesce(
        expense.date::timestamp at time zone 'UTC',
        split_group.created_at
      ) asc,
      split_line.id asc
  loop
    exit when v_remaining <= 0;
    if v_candidate.remaining_cents <= 0 then
      continue;
    end if;

    v_order := v_order + 1;

    insert into public.household_settlement_event_allocations_v2 (
      household_id,
      settlement_event_id,
      split_group_id,
      split_line_id,
      expense_id,
      currency,
      payer_user_id,
      participant_user_id,
      allocated_amount_cents,
      allocation_order,
      allocation_source
    ) values (
      v_event.household_id,
      v_event.id,
      v_candidate.split_group_id,
      v_candidate.split_line_id,
      v_candidate.expense_id,
      upper(v_event.currency),
      v_event.payer_user_id,
      v_event.participant_user_id,
      least(v_remaining, v_candidate.remaining_cents),
      v_order,
      coalesce(nullif(btrim(p_allocation_source), ''), 'runtime')
    );

    v_allocated := v_allocated
      + least(v_remaining, v_candidate.remaining_cents);
    v_remaining := v_remaining
      - least(v_remaining, v_candidate.remaining_cents);
  end loop;

  insert into public.household_settlement_event_allocation_status_v2 (
    settlement_event_id,
    allocated_total_cents,
    allocation_source,
    processed_at
  ) values (
    v_event.id,
    v_allocated,
    coalesce(nullif(btrim(p_allocation_source), ''), 'runtime'),
    clock_timestamp()
  )
  on conflict (settlement_event_id)
  do update set
    allocated_total_cents = excluded.allocated_total_cents,
    allocation_source = excluded.allocation_source,
    processed_at = excluded.processed_at;

  return v_allocated;
end;
$$;

create or replace function public.households_capture_full_settlement_cycle_v3() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if new.cleared_pair_balance is not true then
    return new;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('household:' || new.household_id::text, 0)
  );

  insert into public.household_settlement_cycle_baseline_lines (
    boundary_event_id,
    household_id,
    split_line_id,
    split_group_id,
    expense_id,
    payer_user_id,
    participant_user_id,
    currency,
    amount_cents,
    expense_date,
    expense_description,
    expense_category,
    expense_raw_text,
    expense_type
  )
  select
    new.id,
    new.household_id,
    split_line.id,
    split_group.id,
    split_group.expense_id,
    split_group.payer_user_id,
    split_line.user_id,
    upper(split_group.currency),
    abs(coalesce(split_line.amount_cents, 0)),
    coalesce(
      expense.date::timestamp at time zone 'UTC',
      split_group.created_at
    ),
    split_group.description,
    expense.category::text,
    expense.raw_text,
    expense.type::text
  from public.expense_split_lines split_line
  join public.expense_split_groups split_group
    on split_group.id = split_line.split_group_id
  join public.household_settlement_finalized_split_groups finalized
    on finalized.split_group_id = split_group.id
  join public.expenses expense
    on expense.id = split_group.expense_id
    and expense.deleted_at is null
    and expense.type <> 'income'
       and split_group.is_recurring_template is false
  where split_group.household_id = new.household_id
    and upper(split_group.currency) = upper(new.currency)
    and split_line.is_settled = false
    and split_line.settlement_ledger_seq < new.settlement_ledger_seq
    and split_group.payer_user_id <> split_line.user_id
    and (
      (
        split_group.payer_user_id = new.payer_user_id
        and split_line.user_id = new.participant_user_id
      )
      or
      (
        split_group.payer_user_id = new.participant_user_id
        and split_line.user_id = new.payer_user_id
      )
    )
  on conflict (boundary_event_id, split_line_id) do update
  set amount_cents = excluded.amount_cents,
      expense_date = excluded.expense_date,
      expense_description = excluded.expense_description,
      expense_category = excluded.expense_category,
      expense_raw_text = excluded.expense_raw_text,
      expense_type = excluded.expense_type,
      captured_at = clock_timestamp();

  return new;
end;
$$;

create or replace function public.households_get_split_groups_snapshot_v1(
  p_household_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := (select auth.uid());
  v_result jsonb;
begin
  if v_actor is null or not public.is_member_of_household(p_household_id, v_actor) then
    raise exception 'Unauthorized household split access' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  if exists (
    select 1 from public.expense_split_groups g
    join public.expenses e on e.id = g.expense_id and e.deleted_at is null
    where g.household_id = p_household_id and g.is_recurring_template is false
      and not exists (select 1 from public.household_settlement_finalized_split_groups f
        where f.split_group_id = g.id)
  ) then
    raise exception 'settlement_data_incomplete_split_group';
  end if;
  select jsonb_build_object(
    'household_id', p_household_id, 'actor_user_id', v_actor,
    'split_count', count(*),
    'splits', coalesce(jsonb_agg(rows.payload order by rows.created_at desc, rows.id), '[]'::jsonb)
  ) into v_result
  from (
    -- A group of a 'full' or the caller's own transaction is returned whole.
    select g.id, g.created_at, to_jsonb(g) || jsonb_build_object(
      'expense_deleted', exists (select 1 from public.expenses e
        where e.id = g.expense_id and e.deleted_at is not null),
      'expense_split_lines', coalesce((
        select jsonb_agg(to_jsonb(l) order by l.user_id, l.id)
        from public.expense_split_lines l where l.split_group_id = g.id
      ), '[]'::jsonb)
    ) || case when parent.type = 'income'
      then jsonb_build_object('is_income', true) else '{}'::jsonb end as payload
    from public.expense_split_groups g
    left join public.expenses parent on parent.id = g.expense_id
    where g.household_id = p_household_id
      and (
        parent.id is null
        or coalesce(parent.privacy_scope::text, '') = 'full'
        or parent.user_id = v_actor
      )

    union all

    -- Another member's non-full transaction: only its payer and the members
    -- who owe a share see the group, and only their own line (the payer sees
    -- every line). Nothing in it describes the transaction or lets its total
    -- be derived; the total is the sum of the lines returned.
    select g.id, date_trunc('day', g.created_at, 'UTC'), to_jsonb(g) || jsonb_build_object(
      'description', null,
      'split_type', 'amount',
      'total_amount_cents', coalesce(shown.total_cents, 0),
      'created_at', date_trunc('day', g.created_at, 'UTC'),
      'updated_at', date_trunc('day', g.updated_at, 'UTC'),
      'recurring_occurrence_id', null,
      'expense_deleted', exists (select 1 from public.expenses e
        where e.id = g.expense_id and e.deleted_at is not null),
      'expense_split_lines', coalesce(shown.lines, '[]'::jsonb)
    ) || case when parent.type = 'income'
      then jsonb_build_object('is_income', true) else '{}'::jsonb end as payload
    from public.expense_split_groups g
    join public.expenses parent on parent.id = g.expense_id
    cross join lateral (
      select
        sum(l.amount_cents)::bigint as total_cents,
        jsonb_agg(to_jsonb(l) || jsonb_build_object(
          'percentage', null,
          'shares', null,
          'created_at', date_trunc('day', l.created_at, 'UTC'),
          'updated_at', date_trunc('day', l.updated_at, 'UTC')
        ) order by l.user_id, l.id) as lines
      from public.expense_split_lines l
      where l.split_group_id = g.id
        and (l.user_id = v_actor or g.payer_user_id = v_actor)
    ) shown
    where g.household_id = p_household_id
      and coalesce(parent.privacy_scope::text, '') <> 'full'
      and parent.user_id is distinct from v_actor
      and (
        g.payer_user_id = v_actor
        or exists (
          select 1 from public.expense_split_lines own
          where own.split_group_id = g.id
            and own.user_id = v_actor
            and own.amount_cents > 0
        )
      )

    union all

    -- What settlements have closed of shared income, as one group per member
    -- and currency: the groups of the incomes themselves create no debt.
    select settled.id, to_timestamp(0), jsonb_build_object(
      'id', settled.id,
      'household_id', p_household_id,
      'expense_id', settled.id,
      'payer_user_id', settled.payer_user_id,
      'split_type', 'amount',
      'currency', settled.currency,
      'total_amount_cents', settled.amount_cents,
      'description', null,
      'created_at', to_timestamp(0),
      'updated_at', to_timestamp(0),
      'is_recurring_template', false,
      'expense_deleted', false,
      'expense_split_lines', jsonb_build_array(jsonb_build_object(
        'id', settled.id,
        'split_group_id', settled.id,
        'user_id', settled.participant_user_id,
        'amount_cents', settled.amount_cents,
        'is_settled', false,
        'created_at', to_timestamp(0),
        'updated_at', to_timestamp(0)
      ))
    )
    from (
      select income.*, md5(concat_ws(':', 'settled-income', p_household_id,
        income.payer_user_id, income.participant_user_id, income.currency))::uuid as id
      from public.households_settled_income_v1(p_household_id, v_actor) income
    ) settled
  ) rows;
  return v_result;
end;
$$;

notify pgrst, 'reload schema';

commit;
