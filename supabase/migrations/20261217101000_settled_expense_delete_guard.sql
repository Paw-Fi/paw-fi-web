-- An expense a recorded settlement payment is allocated to cannot be deleted
-- (owner decision 2026-12-15). Deleting it removed its split while the
-- payment stayed, so the pair's settlement calculation, households-summary
-- and settlement history disagreed. The settlement has to be reversed first;
-- settlement records are never deleted and no compensating transaction is
-- written.
--
-- "Settled" uses the evidence that already locks a split
-- (households_commit_expense_split_write_v3) and a recurring payment's undo
-- (recurring_occurrence_has_settlement_activity_v1, 20261216140000): a settled
-- split line, a settlement allocation, or a settled-cycle baseline/cutover line
-- of the expense or of one of its split groups.
--
-- 1. expenses_with_settlement_activity_v1(ids) returns the settled ones among
--    ids. delete-expense calls it (service role) to refuse a request as a
--    whole with 422 SETTLED_EXPENSE_LOCKED. A signed-in caller only learns
--    about expenses they can see (their own or their Spaces').
-- 2. A row trigger is the backstop for every other deleter. It refuses
--    (P0001 'SETTLED_EXPENSE_LOCKED'):
--    - user deletions: a soft delete with deleted_reason 'user_deleted' (or
--      none) by any writer, including SECURITY DEFINER functions;
--    - any soft or hard delete issued directly by a client role
--      (authenticated/anon through PostgREST).
--    It does not refuse system deletions run by the service role or by
--    SECURITY DEFINER functions with another reason: bank sync removals
--    ('bank_account_inactive', provider updates), recurring undo (which has
--    its own settlement refusal), the account's financial-data reset and
--    account deletion. The trigger runs as the invoker so current_user tells
--    a direct client statement from a server one.
--
-- Rows already deleted are left as they are. Rollback: drop the trigger and
-- both functions.

begin;

create or replace function public.expenses_with_settlement_activity_v1(
  p_expense_ids uuid[]
) returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(expense.id order by expense.id), '{}'::uuid[])
  from public.expenses expense
  where expense.id = any(coalesce(p_expense_ids, '{}'::uuid[]))
    and (
      (select auth.uid()) is null
      or expense.user_id = (select auth.uid())
      or (
        expense.household_id is not null
        and public.is_member_of_household(expense.household_id, (select auth.uid()))
      )
    )
    and (
      public.recurring_occurrence_has_settlement_activity_v1(
        expense.id, expense.split_group_id
      )
      or exists (
        select 1
        from public.expense_split_groups split_group
        where split_group.expense_id = expense.id
          and split_group.id is distinct from expense.split_group_id
          and public.recurring_occurrence_has_settlement_activity_v1(
            expense.id, split_group.id
          )
      )
    );
$$;

revoke all on function public.expenses_with_settlement_activity_v1(uuid[])
  from public, anon;
-- authenticated: the trigger below runs as the client role on direct writes.
grant execute on function public.expenses_with_settlement_activity_v1(uuid[])
  to authenticated, service_role;

create or replace function public.refuse_settled_expense_deletion_v1()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_client_statement boolean := current_user in ('authenticated', 'anon');
begin
  if tg_op = 'UPDATE' then
    if old.deleted_at is not null or new.deleted_at is null then
      return new;
    end if;
    if not v_client_statement
      and coalesce(new.deleted_reason, 'user_deleted') <> 'user_deleted'
    then
      return new;
    end if;
  else
    if not v_client_statement or old.deleted_at is not null then
      return old;
    end if;
  end if;

  if cardinality(public.expenses_with_settlement_activity_v1(array[old.id])) > 0 then
    raise exception 'SETTLED_EXPENSE_LOCKED'
      using errcode = 'P0001',
        detail = 'An expense with a recorded settlement payment cannot be deleted.',
        hint = 'Reverse the settlement first.';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke all on function public.refuse_settled_expense_deletion_v1()
  from public, anon;

drop trigger if exists refuse_settled_expense_deletion on public.expenses;
create trigger refuse_settled_expense_deletion
  before update of deleted_at or delete on public.expenses
  for each row
  execute function public.refuse_settled_expense_deletion_v1();

commit;
