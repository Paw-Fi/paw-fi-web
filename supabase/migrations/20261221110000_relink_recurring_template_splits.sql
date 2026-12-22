-- Editing the split of a Shared Space recurring template failed with 500
-- ("Failed to finalize expense splits", 23505 unique_expense_split), retried
-- by the client outbox. The July template split migration
-- (migrations-archive/20260724160000) gave each split template a template
-- group by expense_id but never set expenses.split_group_id. Since then the
-- apps and every server read that follows the link (bank reconciliation,
-- notification capture, recurring summaries) treated 194 Production templates
-- as unsplit, and update-expense sent a new group id that collides with the
-- unlinked group.
--
-- 1. relink_recurring_template_splits_v1 links every unlinked template group
--    that is still a valid split of its template: same Space, total and
--    currency equal to the template, lines adding up, no settled line, every
--    line user and the payer still a member, not a portfolio Space, no
--    settlement activity (recurring_occurrence_has_settlement_activity_v1)
--    and nothing else referencing it, checked under the household and
--    template locks.
--    Each link runs in its own subtransaction and is rolled back unless the
--    template row is unchanged apart from split_group_id and the sync
--    metadata updated_at and sync_revision (which publish the link to the
--    apps). A group that does not qualify is left untouched (in Production:
--    1 whose total no longer matches, 3 in portfolio Spaces, which have no
--    splits). Payments, their splits, balances and settlements are not
--    written: template groups are excluded from settlement reads, and paid
--    occurrences own separate groups. Idempotent: it only considers templates
--    whose link is null.
-- 2. households_commit_recurring_template_split_v1 (definition
--    20261217142000, verified identical to Production) replaces an unlinked
--    template group when the user re-splits that template, after refusing any
--    group with settlement activity or other references.
--
-- CREATE OR REPLACE keeps owner and grants (service_role only) of the RPC.
-- Rollback: re-run the 20261217142000 definition; links made by the repair
-- are valid splits and stay.

set lock_timeout = '10s';

create or replace function public.relink_recurring_template_splits_v1()
returns jsonb
language plpgsql
set search_path to ''
as $$
declare
  v_candidate record;
  v_before jsonb;
  v_after jsonb;
  v_linked integer := 0;
  v_skipped integer := 0;
  v_reasons jsonb := '{}'::jsonb;
  v_reason text;
begin
  for v_candidate in
    select split_group.expense_id, split_group.id as split_group_id,
      split_group.household_id
    from public.expense_split_groups split_group
    join public.expenses template on template.id = split_group.expense_id
    where split_group.is_recurring_template
      and template.split_group_id is null
      and template.deleted_at is null
      and template.is_recurring is true
    order by split_group.household_id, split_group.expense_id
  loop
    begin
      perform pg_advisory_xact_lock(
        hashtextextended('household:' || v_candidate.household_id::text, 0));
      select to_jsonb(template) - 'split_group_id' - 'updated_at' - 'sync_revision' into v_before
      from public.expenses template
      where template.id = v_candidate.expense_id and template.split_group_id is null
      for update;
      if v_before is null then
        continue;
      end if;
      -- Checked under the household and template locks, so a concurrent
      -- edit cannot slip a no longer valid split past it.
      if not exists (
        select 1
        from public.expense_split_groups split_group
        join public.expenses template on template.id = split_group.expense_id
        join public.households household on household.id = split_group.household_id
        where split_group.id = v_candidate.split_group_id
          and split_group.is_recurring_template
          and split_group.recurring_occurrence_id is null
          and template.split_group_id is null
          and template.deleted_at is null
          and template.is_recurring is true
          and coalesce(template.type::text, 'expense') in ('expense', 'income')
          and coalesce(household.is_portfolio, false) is false
          and template.household_id = split_group.household_id
          and split_group.total_amount_cents = template.amount_cents
          and upper(split_group.currency) = upper(template.currency)
          and public.is_member_of_household(split_group.household_id, split_group.payer_user_id)
          and not public.recurring_occurrence_has_settlement_activity_v1(template.id, split_group.id)
          and not exists (select 1 from public.expenses other
            where other.split_group_id = split_group.id)
          and not exists (select 1 from public.recurring_occurrences occurrence
            where occurrence.split_group_id = split_group.id)
          and exists (select 1 from public.expense_split_lines line
            where line.split_group_id = split_group.id
            group by line.split_group_id
            having count(*) = count(distinct line.user_id)
              and bool_and(line.amount_cents is not null and line.amount_cents >= 0)
              and bool_and(line.is_settled is false)
              and sum(line.amount_cents) = split_group.total_amount_cents)
          and not exists (select 1 from public.expense_split_lines line
            where line.split_group_id = split_group.id
              and not public.is_member_of_household(split_group.household_id, line.user_id))
      ) then
        raise exception 'recurring_template_split_not_a_valid_split_of_template';
      end if;
      perform set_config('moneko.settlement_split_write_expense_id', v_candidate.expense_id::text, true);
      update public.expenses
      set split_group_id = v_candidate.split_group_id, updated_at = clock_timestamp()
      where id = v_candidate.expense_id;
      perform set_config('moneko.settlement_split_write_expense_id', '', true);
      select to_jsonb(template) - 'split_group_id' - 'updated_at' - 'sync_revision' into v_after
      from public.expenses template where template.id = v_candidate.expense_id;
      if v_after is distinct from v_before then
        raise exception 'recurring_template_split_relink_changed_template: %', (
          select string_agg(field.key, ',' order by field.key)
          from jsonb_each(v_before || v_after) field
          where (v_before -> field.key) is distinct from (v_after -> field.key));
      end if;
      v_linked := v_linked + 1;
    exception when others then
      -- The link is rolled back; the template stays exactly as it was.
      v_skipped := v_skipped + 1;
      v_reason := left(sqlerrm, 200);
      v_reasons := jsonb_set(v_reasons, array[v_reason],
        to_jsonb(coalesce((v_reasons ->> v_reason)::integer, 0) + 1));
      raise notice 'relink_recurring_template_splits_v1: % kept unlinked (%)',
        v_candidate.expense_id, sqlerrm;
    end;
  end loop;
  return jsonb_build_object('linked', v_linked, 'skipped', v_skipped, 'skip_reasons', v_reasons);
end;
$$;

revoke all on function public.relink_recurring_template_splits_v1() from public, anon, authenticated, service_role;

do $$
declare v_result jsonb := public.relink_recurring_template_splits_v1();
begin
  raise notice 'relink_recurring_template_splits_v1: %', v_result;
end;
$$;

CREATE OR REPLACE FUNCTION public.households_commit_recurring_template_split_v1(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_target_account_id uuid DEFAULT NULL::uuid, p_expense_patch jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_expense public.expenses%rowtype;
declare v_stale_group_id uuid;
declare v_role text := coalesce(nullif((select auth.jwt() ->> 'role'), ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role'
    or not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'recurring_template_split_unauthorized';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  select * into strict v_expense from public.expenses
  where id = p_expense_id and deleted_at is null for update;
  -- The split owns the template's amount and currency (update-expense leaves
  -- them out of the patch). The stored row must still be the one the caller
  -- read; without a snapshot the template must already carry the new total.
  if v_expense.is_recurring is not true or v_expense.household_id is distinct from p_household_id
    or p_total_amount_cents is null or p_total_amount_cents <= 0 or nullif(btrim(p_currency), '') is null
    or (jsonb_typeof(p_expected_parent) = 'object' and (
      v_expense.amount_cents is distinct from (p_expected_parent ->> 'amount_cents')::bigint
      or upper(v_expense.currency) is distinct from upper(p_expected_parent ->> 'currency')))
    or (jsonb_typeof(p_expected_parent) is distinct from 'object' and (
      v_expense.amount_cents <> p_total_amount_cents or upper(v_expense.currency) <> upper(p_currency))) then
    raise exception 'recurring_template_split_parent_mismatch';
  end if;
  if not exists (select 1 from public.household_members where household_id = p_household_id and user_id = p_payer_user_id) then
    raise exception 'recurring_template_split_payer_not_member';
  end if;
  perform set_config('moneko.settlement_split_write_expense_id', p_expense_id::text, true);
  -- A template group the template does not link (one relink_recurring_template_splits_v1
  -- could not link) is replaced by the caller's group, never duplicated. A
  -- linked group is the one the caller reuses and is never removed here.
  -- Removal never touches payment history: a group with settlement
  -- activity or other references is refused (a final 400 in update-expense).
  select stale.id into v_stale_group_id from public.expense_split_groups stale
  where stale.expense_id = p_expense_id and stale.id <> p_split_group_id
    and stale.is_recurring_template
    and v_expense.split_group_id is distinct from stale.id;
  if v_stale_group_id is not null then
    if public.recurring_occurrence_has_settlement_activity_v1(p_expense_id, v_stale_group_id)
      or exists (select 1 from public.recurring_occurrences occurrence
        where occurrence.split_group_id = v_stale_group_id)
      or exists (select 1 from public.expenses other
        where other.split_group_id = v_stale_group_id) then
      raise exception 'settlement_split_group_with_payments_cannot_be_removed';
    end if;
    delete from public.expense_split_groups where id = v_stale_group_id;
  end if;
  insert into public.expense_split_groups (
    id, household_id, expense_id, payer_user_id, split_type, currency,
    total_amount_cents, description, is_recurring_template
  ) values (
    p_split_group_id, p_household_id, p_expense_id, p_payer_user_id,
    p_split_type::public.split_type, upper(p_currency), p_total_amount_cents,
    p_description, true
  ) on conflict (id) do update set
    payer_user_id = excluded.payer_user_id, split_type = excluded.split_type,
    currency = excluded.currency, total_amount_cents = excluded.total_amount_cents,
    description = excluded.description, is_recurring_template = true;
  insert into public.expense_split_lines (
    split_group_id, user_id, amount_cents, percentage, shares, is_settled, settled_at
  ) select p_split_group_id, line.user_id, line.amount_cents, line.percentage,
    line.shares, false, null
  from jsonb_to_recordset(p_lines) as line(user_id uuid, amount_cents bigint, percentage numeric, shares integer)
  on conflict (split_group_id, user_id) do update set
    amount_cents = excluded.amount_cents, percentage = excluded.percentage,
    shares = excluded.shares, is_settled = false, settled_at = null;
  delete from public.expense_split_lines line where line.split_group_id = p_split_group_id
    and not exists (select 1 from jsonb_to_recordset(p_lines) as input(user_id uuid) where input.user_id = line.user_id);
  update public.expenses set split_group_id = p_split_group_id,
    amount_cents = p_total_amount_cents, currency = upper(btrim(p_currency)),
    account_id = coalesce(p_target_account_id, account_id) where id = p_expense_id;
  perform public.households_apply_expense_patch_v3(
    p_expense_id,
    coalesce(p_expense_patch, '{}'::jsonb)
  );
  return jsonb_build_object('split_group_id', p_split_group_id);
end; $$;

reset lock_timeout;
