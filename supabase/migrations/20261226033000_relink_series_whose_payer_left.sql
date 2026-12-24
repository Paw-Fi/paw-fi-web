-- A shared recurring payment gets its split back when its payer left the Space.
--
-- 20261226032000 divides a former member's share and leaves a series without a
-- payer when they were the one who paid. 20261226032500 then runs
-- relink_recurring_template_splits_v1 for splits that had lost the link to
-- their series, but that function only accepts a payer who is a member. A split
-- whose payer left stayed unlinked, so the series was confirmed without it.
--
-- One condition changes: a missing payer is accepted too. The definition starts
-- from 20261221110000; CREATE OR REPLACE keeps owner and grants. The function
-- then runs once more. It only fills in split_group_id (and updated_at, so
-- devices fetch the series again) where the stored split is valid for the
-- series, and leaves everything else as it is.
-- Rollback: re-create the function from 20261221110000.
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
          -- No payer: they left the Space, and whoever confirms a payment paid it.
          and (split_group.payer_user_id is null
            or public.is_member_of_household(split_group.household_id, split_group.payer_user_id))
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

do $$
begin
  raise notice 'relink_recurring_template_splits_v1: %', public.relink_recurring_template_splits_v1();
end;
$$;
