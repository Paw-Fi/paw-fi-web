-- Whole-Space deletion already removes these groups through ON DELETE CASCADE.
-- Remove them before moving expenses: unlinking a still-present paid/settled
-- group invokes the ordinary edit guard and aborts the entire household delete.
do $migration$
declare
  v_target regprocedure := 'public.prepare_household_delete_wallet_cleanup()'::regprocedure;
  v_definition text;
  v_anchor text := '  with target_expenses as (';
  v_cleanup text := $cleanup$  -- household_delete_split_groups_before_expenses
  delete from public.expense_split_groups split_group
  where split_group.household_id = old.id;

$cleanup$;
begin
  v_definition := pg_get_functiondef(v_target);
  if position('household_delete_split_groups_before_expenses' in v_definition) > 0 then
    return;
  end if;
  if position(v_anchor in v_definition) = 0 then
    raise exception 'Unexpected household delete expense cleanup definition'
      using hint = 'Inspect public.prepare_household_delete_wallet_cleanup() before applying this migration.';
  end if;

  -- Preserve the installed wallet/null-account handling, ownership contract,
  -- security-definer configuration and function privileges.
  execute replace(v_definition, v_anchor, v_cleanup || v_anchor);
end;
$migration$;
