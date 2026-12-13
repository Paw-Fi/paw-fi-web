-- Batch edits: a late edit never undoes a newer confirmed change, and a batch
-- never reaches another member's private transaction.
--
-- 1. bulk_update_transactions (behind the update-transactions-batch Edge
--    Function) gains p_baselines_by_id: per transaction id, the stored values
--    the client's edit was made from, under the same keys as p_updates. For
--    each group of fields the edit touches, a row keeps its stored values when
--    someone changed that group after the baseline (the stored value is
--    neither the baseline nor the requested value). The rules are those of
--    supabase/functions/shared/transaction-edit-baseline.ts, which
--    update-expense applies to single edits. Without baselines the batch
--    behaves as before.
-- 2. The batch scope leaves out another member's restricted transaction
--    (privacy_scope not 'full'; NULL counts as restricted, as in the row
--    policy), as update-expense, delete-expense and households-compute-splits
--    already do: a batch naming one fails as out of scope, before anything is
--    written.
--
-- The previous signature is replaced; a caller that does not pass
-- p_baselines_by_id (the Edge Function deployed before this release) keeps
-- working through its default.

begin;

-- Equality as stored: formatting the database does not keep is ignored.
create or replace function public.transaction_edit_value_same(
  p_field text,
  p_value jsonb,
  p_row public.expenses
) returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_text text;
begin
  v_text := case
    when p_value is null or jsonb_typeof(p_value) = 'null' then null
    else nullif(btrim(p_value #>> '{}'), '')
  end;
  case p_field
    when 'amount_cents' then
      if v_text is null or p_row.amount_cents is null then
        return v_text is null and p_row.amount_cents is null;
      end if;
      return v_text::numeric = p_row.amount_cents;
    when 'currency' then
      return upper(v_text) is not distinct from upper(nullif(btrim(p_row.currency), ''));
    when 'category' then
      return lower(v_text) is not distinct from lower(nullif(btrim(p_row.category), ''));
    when 'date' then
      return left(v_text, 10) is not distinct from p_row.date::text;
    when 'created_at' then
      if v_text is null or p_row.created_at is null then
        return v_text is null and p_row.created_at is null;
      end if;
      return v_text::timestamptz = p_row.created_at;
    when 'account_id' then
      return lower(v_text) is not distinct from p_row.account_id::text;
    when 'household_id' then
      return lower(v_text) is not distinct from p_row.household_id::text;
    when 'merchant_id' then
      return lower(v_text) is not distinct from p_row.merchant_id::text;
    when 'is_recurring' then
      return coalesce(v_text::boolean, false) = coalesce(p_row.is_recurring, false);
    when 'recurrence_rule' then
      return (case when v_text is null then null else p_value end)
        is not distinct from p_row.recurrence_rule;
    when 'raw_text' then
      return v_text is not distinct from nullif(btrim(p_row.raw_text), '');
    when 'merchant' then
      return v_text is not distinct from nullif(btrim(p_row.merchant), '');
    when 'merchant_structured_name' then
      return v_text is not distinct from nullif(btrim(p_row.merchant_structured_name), '');
    when 'receipt_image_url' then
      return v_text is not distinct from nullif(btrim(p_row.receipt_image_url), '');
    when 'source' then
      return v_text is not distinct from nullif(btrim(p_row.source), '');
    else
      return false;
  end case;
exception when others then
  -- A value that cannot be read as the column's type is not the stored value.
  return false;
end;
$$;

-- True when someone changed this group of fields after the client's baseline.
create or replace function public.transaction_edit_group_stale(
  p_row public.expenses,
  p_updates jsonb,
  p_baseline jsonb,
  p_fields text[]
) returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_baseline is null or jsonb_typeof(p_baseline) <> 'object' then
    return false;
  end if;
  if not exists (select 1 from unnest(p_fields) as field where p_updates ? field) then
    return false;
  end if;
  if not exists (select 1 from unnest(p_fields) as field where p_baseline ? field) then
    return false;
  end if;
  -- A replay: the stored values already are the requested ones.
  if not exists (
    select 1 from unnest(p_fields) as field
    where p_updates ? field
      and not public.transaction_edit_value_same(field, p_updates -> field, p_row)
  ) then
    return false;
  end if;
  -- Nobody changed the group since the baseline.
  if not exists (
    select 1 from unnest(p_fields) as field
    where p_baseline ? field
      and not public.transaction_edit_value_same(field, p_baseline -> field, p_row)
  ) then
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.transaction_edit_value_same(text, jsonb, public.expenses)
  from public, anon, authenticated;
revoke all on function public.transaction_edit_group_stale(public.expenses, jsonb, jsonb, text[])
  from public, anon, authenticated;

drop function if exists public.bulk_update_transactions(uuid, uuid[], uuid, text[], jsonb, jsonb);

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
