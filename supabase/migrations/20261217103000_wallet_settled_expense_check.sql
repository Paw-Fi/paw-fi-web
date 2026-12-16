-- Deleting a wallet soft-deletes every transaction on it (delete_wallet_hard,
-- deleted_reason 'user_deleted'). An expense with a recorded settlement
-- payment cannot be deleted (20261217101000), so neither can a wallet that
-- holds one: delete-wallet asks this function first and answers a final 422
-- SETTLED_EXPENSE_LOCKED before writing anything. The row trigger remains the
-- backstop. Settlement records are never touched.
--
-- Service role only (delete-wallet). Rollback: drop the function.

begin;

create or replace function public.account_has_settled_expenses_v1(
  p_account_id uuid
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.expenses expense
    where expense.account_id = p_account_id
      and expense.deleted_at is null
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
      )
  );
$$;

revoke all on function public.account_has_settled_expenses_v1(uuid)
  from public, anon, authenticated;
grant execute on function public.account_has_settled_expenses_v1(uuid)
  to service_role;

commit;
