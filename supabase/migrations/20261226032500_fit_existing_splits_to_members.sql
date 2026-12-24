-- Divides what former members still have in the splits of recurring series and
-- in the default splits of their Spaces, once (see 20261226032000).
--
-- The function that runs whenever someone leaves runs here for every Space with
-- such a split. A split that lost its link to its series, and could not be
-- linked again by 20261221110000 because of a former member, is linked now. A
-- split deleted together with its payer's account cannot be restored.
--
-- This is one transaction without any table lock. Like live requests it takes
-- the lock of a Space before its rows. If it fails, nothing has changed and it
-- can be run again; a second run finds nothing left to do.
begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';

do $$
declare
  v_household_id uuid;
begin
  for v_household_id in
    select household.id from public.households household
    where not household.is_portfolio
      and (exists (
        select 1 from jsonb_path_query(household.ai_default_split_config, '$.memberSplits[*].userId') named(user_id)
        where not exists (select 1 from public.household_members member
          where member.household_id = household.id and member.user_id::text = named.user_id #>> '{}')
      ) or exists (
        select 1 from public.expense_split_groups split_group
        where split_group.household_id = household.id and split_group.is_recurring_template))
    order by household.id
  loop
    perform public.households_fit_splits_to_members_v1(v_household_id);
  end loop;
  raise notice 'relink_recurring_template_splits_v1: %', public.relink_recurring_template_splits_v1();
end;
$$;

commit;
