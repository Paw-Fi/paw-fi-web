-- Batch edits of bank rows survive the bank's next update of those rows.
--
-- update-transactions-batch (bulk_update_transactions) wrote the new values
-- but, unlike update-expense, never recorded them in user_overrides. A Plaid
-- sync keeps a stored value only for a column named there
-- (apply_plaid_sync_batch_v1), so the next provider update of a row (a
-- pending charge posting, a corrected amount) put back the bank's category
-- and merchant: Mobile's merchant bulk rename and batch category changes of
-- bank rows were silently undone (tests/local/qa-category-edits.local.mjs).
--
-- For a provider-managed row (provider and provider_transaction_id set, as
-- update-expense decides) the batch now records each Plaid-projected column it
-- applied: the new value when it differs from the bank's value in
-- provider_fields, otherwise it drops that column's override, like
-- computeBankExpenseUserOverrides in update-expense. A column the batch kept
-- as stored (changed since the edit's baseline) is not recorded. Other
-- override keys are kept. Rows without a provider keep user_overrides as they
-- are. No existing rows change.
--
-- The function is otherwise the definition of
-- 20261212124000_transaction_edit_baselines.sql (no later migration redefines
-- it). Rollback: re-create bulk_update_transactions from that migration and
-- drop bank_row_overrides_after_edit_v1.

begin;

-- The user_overrides of `p_row` after an edit wrote `p_written` (column names)
-- with the stored representation `p_values` (to_jsonb of the populated row).
create or replace function public.bank_row_overrides_after_edit_v1(
  p_row public.expenses,
  p_values jsonb,
  p_written text[]
) returns jsonb
language sql
immutable
set search_path = ''
as $$
  with written as (
    select field, p_values -> field as value,
      coalesce(p_row.provider_fields, '{}'::jsonb) ? field
        and (coalesce(p_row.provider_fields, '{}'::jsonb) -> field) = (p_values -> field) as same_as_bank
    from unnest(coalesce(p_written, '{}'::text[])) as field
    -- The columns a Plaid sync keeps when they are overridden.
    where field = any (array['amount_cents', 'currency', 'date', 'category', 'raw_text',
      'merchant', 'source', 'is_recurring', 'recurrence_rule', 'household_id', 'account_id'])
  )
  select case
    when p_row.provider is null
      or coalesce(btrim(p_row.provider_transaction_id), '') = ''
      or not exists (select 1 from written)
      then p_row.user_overrides
    else (coalesce(p_row.user_overrides, '{}'::jsonb)
        - coalesce((select array_agg(field) from written where same_as_bank), '{}'::text[]))
      || coalesce((select jsonb_object_agg(field, value) from written where not same_as_bank), '{}'::jsonb)
  end
$$;

revoke all on function public.bank_row_overrides_after_edit_v1(public.expenses, jsonb, text[])
  from public, anon, authenticated;

create or replace function public.bulk_update_transactions(
  p_actor_user_id uuid,
  p_transaction_ids uuid[],
  p_household_id uuid,
  p_currencies text[],
  p_updates jsonb,
  p_descriptors_by_id jsonb default '{}'::jsonb,
  p_baselines_by_id jsonb default '{}'::jsonb
) returns setof public.expenses
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_expected_count integer;
  v_scoped_count integer;
  v_transaction_id uuid;
  v_descriptor text;
  v_updates public.expenses%rowtype;
  v_updated_rows public.expenses[];
  v_is_portfolio boolean := false;
  v_baselines jsonb := case
    when jsonb_typeof(p_baselines_by_id) = 'object' then p_baselines_by_id
    else '{}'::jsonb
  end;
begin
  v_expected_count := coalesce(array_length(p_transaction_ids, 1), 0);
  if v_expected_count = 0 or v_expected_count > 500 then
    raise exception 'A batch must contain 1 to 500 transactions';
  end if;

  if p_updates is null or jsonb_typeof(p_updates) <> 'object'
    or p_updates = '{}'::jsonb then
    raise exception 'updates must contain at least one field';
  end if;

  if exists (
    select 1
    from jsonb_object_keys(p_updates) as key
    where key not in (
      'amount_cents',
      'category',
      'raw_text',
      'merchant',
      'merchant_id',
      'merchant_structured_name',
      'date',
      'created_at',
      'currency',
      'receipt_image_url',
      'is_recurring',
      'recurrence_rule',
      'source',
      'household_id',
      'account_id'
    )
  ) then
    raise exception 'updates contains an unsupported field';
  end if;

  if p_household_id is not null then
    select household.is_portfolio
      into v_is_portfolio
    from public.households household
    where household.id = p_household_id;
    if not found then
      raise exception 'Requested space was not found';
    end if;
    if not v_is_portfolio and not exists (
      select 1
      from public.household_members member
      where member.household_id = p_household_id
        and member.user_id = p_actor_user_id
    ) then
      raise exception 'You do not have permission to update this shared space';
    end if;
  end if;

  -- A move lands only in a Space the actor belongs to, as for a single edit
  -- (update-expense): otherwise its members would see rows the actor placed
  -- there.
  if nullif(p_updates ->> 'household_id', '') is not null and not exists (
    select 1
    from public.household_members member
    where member.household_id = (p_updates ->> 'household_id')::uuid
      and member.user_id = p_actor_user_id
  ) then
    raise exception 'You do not have permission to move transactions to this space';
  end if;

  v_updates := jsonb_populate_record(null::public.expenses, p_updates);

  select count(*) into v_scoped_count
  from public.expenses
  where id = any(p_transaction_ids)
    and deleted_at is null
    and household_id is not distinct from p_household_id
    and (
      (p_household_id is not null and not v_is_portfolio)
      or user_id = p_actor_user_id
    )
    and (user_id = p_actor_user_id or coalesce(privacy_scope::text, '') = 'full')
    and (coalesce(array_length(p_currencies, 1), 0) = 0
      or upper(currency) = any(p_currencies));
  if v_scoped_count <> v_expected_count then
    raise exception 'One or more transactions are outside the requested scope';
  end if;

  with state as (
    select candidate.id,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['amount_cents', 'currency']) as money_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['date', 'created_at']) as when_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text,
        array['merchant', 'merchant_id', 'merchant_structured_name']) as merchant_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['category']) as category_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['raw_text']) as raw_text_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['account_id']) as account_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['household_id']) as household_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['receipt_image_url']) as receipt_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text,
        array['is_recurring', 'recurrence_rule']) as recurring_stale,
      public.transaction_edit_group_stale(candidate, p_updates,
        v_baselines -> candidate.id::text, array['source']) as source_stale
    from public.expenses candidate
    where candidate.id = any(p_transaction_ids)
    -- Locked (in id order, so two batches cannot deadlock on each other)
    -- before the comparison: a change committed meanwhile is compared, not
    -- overwritten.
    order by candidate.id
    for update
  ),
  updated as (
    update public.expenses as expense
    set amount_cents = case when p_updates ? 'amount_cents' and not state.money_stale then v_updates.amount_cents else expense.amount_cents end,
        currency = case when p_updates ? 'currency' and not state.money_stale then v_updates.currency else expense.currency end,
        date = case when p_updates ? 'date' and not state.when_stale then v_updates.date else expense.date end,
        created_at = case when p_updates ? 'created_at' and not state.when_stale then v_updates.created_at else expense.created_at end,
        merchant = case when p_updates ? 'merchant' and not state.merchant_stale then v_updates.merchant else expense.merchant end,
        merchant_id = case when p_updates ? 'merchant_id' and not state.merchant_stale then v_updates.merchant_id else expense.merchant_id end,
        merchant_structured_name = case when p_updates ? 'merchant_structured_name' and not state.merchant_stale then v_updates.merchant_structured_name else expense.merchant_structured_name end,
        category = case when p_updates ? 'category' and not state.category_stale then v_updates.category else expense.category end,
        raw_text = case when p_updates ? 'raw_text' and not state.raw_text_stale then v_updates.raw_text else expense.raw_text end,
        account_id = case when p_updates ? 'account_id' and not state.account_stale then v_updates.account_id else expense.account_id end,
        household_id = case when p_updates ? 'household_id' and not state.household_stale then v_updates.household_id else expense.household_id end,
        receipt_image_url = case when p_updates ? 'receipt_image_url' and not state.receipt_stale then v_updates.receipt_image_url else expense.receipt_image_url end,
        is_recurring = case when p_updates ? 'is_recurring' and not state.recurring_stale then v_updates.is_recurring else expense.is_recurring end,
        recurrence_rule = case when p_updates ? 'recurrence_rule' and not state.recurring_stale then v_updates.recurrence_rule else expense.recurrence_rule end,
        source = case when p_updates ? 'source' and not state.source_stale then v_updates.source else expense.source end,
        -- A bank row keeps the fields the user changed when the bank later
        -- updates it (apply_plaid_sync_batch_v1 keeps a column named in
        -- user_overrides), as update-expense records for a single edit.
        user_overrides = public.bank_row_overrides_after_edit_v1(
          expense,
          to_jsonb(v_updates),
          array(select key from jsonb_object_keys(p_updates) as key
            where not (key = any (array_remove(array[
              case when state.money_stale then 'amount_cents' end,
              case when state.money_stale then 'currency' end,
              case when state.when_stale then 'date' end,
              case when state.merchant_stale then 'merchant' end,
              case when state.category_stale then 'category' end,
              case when state.raw_text_stale then 'raw_text' end,
              case when state.account_stale then 'account_id' end,
              case when state.household_stale then 'household_id' end,
              case when state.recurring_stale then 'is_recurring' end,
              case when state.recurring_stale then 'recurrence_rule' end,
              case when state.source_stale then 'source' end
            ], null))))
        ),
        updated_at = now()
    from state
    where state.id = expense.id
      and expense.id = any(p_transaction_ids)
      and expense.deleted_at is null
      and expense.household_id is not distinct from p_household_id
      and (
        (p_household_id is not null and not v_is_portfolio)
        or expense.user_id = p_actor_user_id
      )
      and (expense.user_id = p_actor_user_id
        or coalesce(expense.privacy_scope::text, '') = 'full')
      and (coalesce(array_length(p_currencies, 1), 0) = 0
        or upper(expense.currency) = any(p_currencies))
    returning expense.*
  )
  select array_agg(updated) into v_updated_rows from updated;

  if coalesce(array_length(v_updated_rows, 1), 0) <> v_expected_count then
    raise exception 'The batch changed before it could be updated';
  end if;

  if p_updates ? 'merchant_id' and v_updates.merchant_id is not null then
    foreach v_transaction_id in array p_transaction_ids loop
      v_descriptor := nullif(trim(p_descriptors_by_id ->> v_transaction_id::text), '');
      -- A row that kept a newer merchant does not teach this one.
      if v_descriptor is not null and exists (
        select 1 from unnest(v_updated_rows) as updated_row
        where updated_row.id = v_transaction_id
          and updated_row.merchant_id = v_updates.merchant_id
      ) then
        perform public.record_confirmed_merchant_descriptor(
          p_actor_user_id,
          v_updates.merchant_id,
          v_descriptor,
          false
        );
      end if;
    end loop;
  end if;

  -- `select unnest(...)` returns one composite column, which does not match
  -- `setof public.expenses`: every call of the previous definitions failed.
  return query select * from unnest(v_updated_rows);
end;
$$;

revoke all on function public.bulk_update_transactions(uuid, uuid[], uuid, text[], jsonb, jsonb, jsonb)
  from public, anon, authenticated;
-- update-transactions-batch calls it with the service role.
grant execute on function public.bulk_update_transactions(uuid, uuid[], uuid, text[], jsonb, jsonb, jsonb)
  to service_role;

notify pgrst, 'reload schema';

commit;
