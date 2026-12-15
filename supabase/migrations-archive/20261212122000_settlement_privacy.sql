-- Settlement and split privacy.
--
-- A Shared-Space transaction whose privacy_scope is not 'full' (NULL included,
-- as in the expenses row policy) stays private to its owner (expenses.user_id). Taking part in its split (being its payer,
-- or owing a share above zero) lets a member see only what settling their own
-- obligation needs: their share (the payer also sees the shares owed to
-- them), the currency, the day, the payer and the settlement state of their
-- own lines. It never shows the description, category, raw text, type,
-- merchant, receipt, exact time, total or id of the transaction. Splits of
-- 'full' transactions are unchanged for every member.
--
-- Before this migration:
-- 1. households_get_settlement_breakdown_v2 returned the transaction's
--    description, category, raw text, type, total, exact time and id to the
--    other member of the pair. The settlement snapshot
--    (households_get_settlement_calculation_v3) returns the same rows.
-- 2. households_get_split_groups_snapshot_v1 returned every split group of
--    the Space, with its description, total, id and every member's share, to
--    every member.
-- 3. Every member of a Space could read every settlement event (amounts,
--    pair balances, notes) and allocation of the Space through the row
--    policies.
-- 4. Every member could insert a split group directly. No client does; an
--    unfinished group blocks the Space's settlement reads.
--
-- Snapshot tokens: the settlement snapshot hashes the breakdown rows. A member
-- who does not own a private transaction in their pair therefore gets a new
-- token once this is applied; a settle request carrying a token read before
-- the deploy returns snapshot_conflict once and the app reads again. The
-- owner's tokens, and the tokens of every pair whose transactions are all
-- 'full', are unchanged.
begin;

-- 1. Settlement breakdown (also the rows of the settlement snapshot).
create or replace function public.households_get_settlement_breakdown_v2(
  p_household_id uuid,
  p_other_user_id uuid,
  p_currency text default null
)
returns table (
  direction text,
  expense_id uuid,
  split_group_id uuid,
  split_line_id uuid,
  expense_date timestamptz,
  expense_description text,
  expense_category text,
  expense_raw_text text,
  expense_type text,
  total_amount_cents bigint,
  remaining_amount_cents bigint
)
language sql
security definer
set search_path = ''
as $$
  with source_rows as (
    select
      breakdown.*,
      expense.created_at as parent_created_at,
      expense.amount_cents as parent_amount_cents,
      -- A source-free reconciliation row has no transaction to protect.
      (
        expense.id is not null
        and coalesce(expense.privacy_scope::text, '') <> 'full'
        and expense.user_id is distinct from (select auth.uid())
      ) as is_private_to_other
    from public.households_get_settlement_breakdown_share_projection_v3(
      p_household_id,
      p_other_user_id,
      p_currency
    ) breakdown
    left join public.expenses expense
      on expense.id = breakdown.expense_id
      and expense.deleted_at is null
  ),
  output_rows as (
    select
      source.direction,
      case
        when source.is_private_to_other then null
        else source.expense_id
      end as expense_id,
      source.split_group_id,
      source.split_line_id,
      case
        when source.is_private_to_other
          then date_trunc('day', source.expense_date, 'UTC')
        when source.expense_id is null then source.expense_date
        else coalesce(source.parent_created_at, source.expense_date)
      end as expense_date,
      case
        when source.is_private_to_other then null
        else source.expense_description
      end as expense_description,
      case
        when source.is_private_to_other then null
        else source.expense_category
      end as expense_category,
      case
        when source.is_private_to_other then null
        else source.expense_raw_text
      end as expense_raw_text,
      case
        when source.is_private_to_other then null
        else source.expense_type
      end as expense_type,
      case
        -- The caller's own share in this pair, never the transaction total.
        when source.is_private_to_other then source.total_amount_cents
        when source.expense_id is null then source.total_amount_cents
        else coalesce(abs(source.parent_amount_cents), source.total_amount_cents)
      end::bigint as total_amount_cents,
      source.remaining_amount_cents
    from source_rows source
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
    output.split_group_id desc nulls last,
    output.split_line_id desc nulls last;
$$;

revoke all on function public.households_get_settlement_breakdown_v2(
  uuid, uuid, text
) from public, anon;

grant execute on function public.households_get_settlement_breakdown_v2(
  uuid, uuid, text
) to authenticated;

comment on function public.households_get_settlement_breakdown_v2(
  uuid, uuid, text
) is 'Returns current-cycle pairwise settlement shares at their real remaining amounts. A row of a transaction the caller can read carries its full parent total and exact created timestamp; a row of another member''s non-full transaction carries only the caller''s share, the day and no transaction id or metadata.';

-- 2. Split groups of a Space.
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
    ) as payload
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
    ) as payload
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
  ) rows;
  return v_result;
end;
$$;

revoke all on function public.households_get_split_groups_snapshot_v1(uuid) from public, anon;
grant execute on function public.households_get_split_groups_snapshot_v1(uuid) to authenticated;

-- 3. Settlement history: only the two members of a pair read its events and
-- allocations. Every reader in the apps and Edge Functions uses a SECURITY
-- DEFINER function or the service role, which these policies do not affect.
drop policy if exists "Members can view household settlement events"
  on public.household_settlement_events;
drop policy if exists "Settlement pair can view settlement events"
  on public.household_settlement_events;
create policy "Settlement pair can view settlement events"
on public.household_settlement_events
for select
using (
  (select auth.uid()) in (payer_user_id, participant_user_id)
  and public.is_member_of_household(household_id)
);

drop policy if exists "Members can view settlement allocations v2"
  on public.household_settlement_event_allocations_v2;
drop policy if exists "Settlement pair can view settlement allocations v2"
  on public.household_settlement_event_allocations_v2;
create policy "Settlement pair can view settlement allocations v2"
on public.household_settlement_event_allocations_v2
for select
using (
  (select auth.uid()) in (payer_user_id, participant_user_id)
  and public.is_member_of_household(household_id)
);

drop policy if exists "Members can view settlement allocation status v2"
  on public.household_settlement_event_allocation_status_v2;
drop policy if exists "Settlement pair can view settlement allocation status v2"
  on public.household_settlement_event_allocation_status_v2;
create policy "Settlement pair can view settlement allocation status v2"
on public.household_settlement_event_allocation_status_v2
for select
using (
  exists (
    select 1
    from public.household_settlement_events e
    where e.id = household_settlement_event_allocation_status_v2.settlement_event_id
      and (select auth.uid()) in (e.payer_user_id, e.participant_user_id)
      and public.is_member_of_household(e.household_id)
  )
);

-- 4. Split groups are written only by the Edge Functions (service role) and
-- the SECURITY DEFINER split writers.
drop policy if exists "Members can create split groups"
  on public.expense_split_groups;

commit;
