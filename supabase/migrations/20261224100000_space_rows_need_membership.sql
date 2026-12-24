-- A former member no longer reads or changes the Space rows they created.
--
-- The policies on these tables accept "user_id = auth.uid()" for any row, so
-- someone who left or was removed kept reading, editing and deleting their
-- Space transactions, budgets and Pockets through PostgREST. A restrictive
-- policy is added on top of the existing ones, which stay as they are:
-- a Space row also needs a current membership. Envelope allocations, category
-- links and recurring occurrences read these tables under row security, so
-- they follow.
--
-- Unaffected: Personal rows, Edge Functions (service role) and SECURITY
-- DEFINER functions, including the pair balances a former member may settle
-- (households_get_former_space_balances_v1). Every Space owner has a
-- membership row (household_add_owner_member).
-- Rollback: drop the three policies.
begin;
set local lock_timeout = '5s';

create policy "Space rows need a current membership" on public.expenses
  as restrictive for all
  using (
    household_id is null
    or household_id in (
      select member.household_id from public.household_members member
      where member.user_id = (select auth.uid())
    )
  );

create policy "Space rows need a current membership" on public.budgets
  as restrictive for all
  using (
    household_id is null
    or household_id in (
      select member.household_id from public.household_members member
      where member.user_id = (select auth.uid())
    )
  );

create policy "Space rows need a current membership" on public.budget_envelopes
  as restrictive for all
  using (
    household_id is null
    or household_id in (
      select member.household_id from public.household_members member
      where member.user_id = (select auth.uid())
    )
  );

commit;
