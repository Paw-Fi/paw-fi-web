-- Shared-Space expenses: only the member who recorded the expense, the Space
-- owner or a Space admin may change or delete it (owner decision 2026-12-15).
--
-- The UPDATE policy already allowed exactly that (20261212123500). The DELETE
-- policy still allowed every member of the Space to remove any member's row
-- through PostgREST. It now uses the UPDATE policy's rule. Edge writers
-- (update-expense, delete-expense, update-transactions-batch) apply the same
-- rule with the service role; SECURITY DEFINER functions are unaffected.
--
-- No data changes; the policy keeps its name.
-- Rollback: re-create the policy from 20261205000000_production_schema_baseline.sql.

begin;

drop policy if exists "Users can delete their own transactions" on public.expenses;
create policy "Users can delete their own transactions" on public.expenses
  for delete
  using (
    user_id = (select auth.uid())
    or (
      household_id is not null
      and exists (
        select 1
        from public.household_members member
        where member.household_id = expenses.household_id
          and member.user_id = (select auth.uid())
          and member.role in ('owner', 'admin')
      )
    )
  );

commit;
