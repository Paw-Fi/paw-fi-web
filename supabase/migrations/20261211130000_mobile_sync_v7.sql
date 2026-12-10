-- Mobile transaction sync v7: change-ordered delta that can use an index, plus
-- the reads a device needs to prove its local copy of a Space is complete.
--
-- get_mobile_delta_v2 (the base of v3..v6) orders by
-- GREATEST(updated_at, deleted_at, created_at) while the existing delta indexes
-- are built on COALESCE(updated_at, created_at), so every pull reads all rows
-- the caller can see. v7 keeps the same cursor, ordering and payload, runs as
-- one statement instead of five nested functions, and reads only rows after
-- the cursor. A cursor stored by a v5/v6 client continues unchanged.
--
-- Additive only: v1..v6 stay in place for shipped clients.
--
-- Standard index builds block writes to public.expenses until this migration
-- commits. For an online rollout, prebuild the three indexes CONCURRENTLY
-- outside a transaction (see supabase/scripts/mobile_sync_v7_prebuild_indexes.sql)
-- and verify they are valid before applying this transaction-compatible delta.
begin;

create index if not exists expenses_mobile_sync_user_changed_idx
  on public.expenses (
    user_id,
    (greatest(
      coalesce(updated_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(created_at, '1970-01-01 00:00:00+00'::timestamptz)
    )),
    id
  )
  where user_id is not null;

create index if not exists expenses_mobile_sync_contact_changed_idx
  on public.expenses (
    contact_id,
    (greatest(
      coalesce(updated_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(created_at, '1970-01-01 00:00:00+00'::timestamptz)
    )),
    id
  )
  where contact_id is not null;

create index if not exists expenses_mobile_sync_household_changed_idx
  on public.expenses (
    household_id,
    (greatest(
      coalesce(updated_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(created_at, '1970-01-01 00:00:00+00'::timestamptz)
    )),
    id
  )
  where household_id is not null;

-- One transaction in the shape get_mobile_delta_v6 returns. A row saved through
-- a contact carries that contact's account as its owner, so a device can file
-- it under the right Space. The save key is returned for the caller's own rows
-- only.
create or replace function public.mobile_sync_transaction_json(
  p_expense public.expenses,
  p_user_id uuid
) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_expense.id,
    'contact_id', p_expense.contact_id,
    'user_id', coalesce(p_expense.user_id, (
      select owner.user_id
      from public.user_contacts owner
      where owner.id = p_expense.contact_id
    )),
    'household_id', p_expense.household_id,
    'date', p_expense.date,
    'amount_cents', p_expense.amount_cents,
    'currency', p_expense.currency,
    'category', p_expense.category,
    'created_at', p_expense.created_at,
    'updated_at', p_expense.updated_at,
    'raw_text', p_expense.raw_text,
    'merchant', p_expense.merchant,
    'breakdown', p_expense.breakdown,
    'receipt_image_url', p_expense.receipt_image_url,
    'split_group_id', p_expense.split_group_id,
    'bank_account_id', p_expense.bank_account_id,
    'account_id', p_expense.account_id,
    'type', p_expense.type,
    'analytics_class', p_expense.analytics_class,
    'analytics_is_final', p_expense.analytics_is_final,
    'analytics_spending_multiplier', p_expense.analytics_spending_multiplier,
    'analytics_counts_toward_income', p_expense.analytics_counts_toward_income,
    'is_recurring', p_expense.is_recurring,
    'mobile_changed_at', greatest(
      coalesce(p_expense.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(p_expense.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(p_expense.created_at, '1970-01-01 00:00:00+00'::timestamptz)
    ),
    'provider_recurring', (
      p_expense.deleted_at is null
      and p_expense.provider = 'plaid'
      and p_expense.bank_account_id is not null
      and nullif(btrim(p_expense.provider_transaction_id), '') is not null
      and exists (
        select 1
        from public.expenses template
        where template.user_id = p_expense.user_id
          and template.household_id is not distinct from p_expense.household_id
          and template.deleted_at is null
          and coalesce(template.is_recurring, false)
          and template.provider_fields ->> 'source' = 'plaid_recurring_template'
          and template.provider_fields ->> 'bank_account_id' = p_expense.bank_account_id::text
          and jsonb_typeof(template.provider_fields -> 'transaction_ids') = 'array'
          and (template.provider_fields -> 'transaction_ids') ? p_expense.provider_transaction_id
      )
    ),
    'parent_recurring_id', p_expense.parent_recurring_id,
    'scheduled_occurrence_date', p_expense.scheduled_occurrence_date,
    'recurring_confirmed_at', p_expense.recurring_confirmed_at,
    'recurring_confirmation_source', p_expense.recurring_confirmation_source,
    'merchant_id', p_expense.merchant_id,
    'merchant_domain', merchant.domain,
    'merchant_structured_name', p_expense.merchant_structured_name,
    'merchant_logo_url', public.expense_merchant_logo_url(merchant.logo_identifier),
    'category_icon_key', p_expense.category_icon_key
  ) || case
    when p_expense.user_id = p_user_id and p_expense.idempotency_key is not null
      then jsonb_build_object('idempotency_key', p_expense.idempotency_key)
    else '{}'::jsonb
  end
  from (select 1) as one
  left join public.merchants merchant on merchant.id = p_expense.merchant_id;
$$;

revoke all on function public.mobile_sync_transaction_json(public.expenses, uuid)
  from public, anon, authenticated;

-- Every transaction the caller may hold on a device: their own rows, rows saved
-- through their contacts, and other members' rows in their Spaces that are not
-- restricted. A row with no resolvable owner cannot be filed on a device and is
-- left out here and in the delta alike.
create or replace function public.mobile_sync_visible_expenses(p_user_id uuid)
returns table (id uuid, household_id uuid)
language sql
stable
set search_path = ''
as $$
  select e.id, e.household_id
  from public.expenses e
  where e.user_id = p_user_id
    and e.deleted_at is null
  union all
  select e.id, e.household_id
  from public.expenses e
  where e.contact_id in (
      select contact.id from public.user_contacts contact
      where contact.user_id = p_user_id
    )
    and e.user_id is distinct from p_user_id
    and e.deleted_at is null
  union all
  select e.id, e.household_id
  from public.expenses e
  where e.household_id in (
      select membership.household_id from public.household_members membership
      where membership.user_id = p_user_id
    )
    and e.user_id is distinct from p_user_id
    and not exists (
      select 1 from public.user_contacts contact
      where contact.id = e.contact_id and contact.user_id = p_user_id
    )
    and e.deleted_at is null
    and coalesce(e.privacy_scope::text, 'full') not in ('private', 'balances_only')
    and (
      e.user_id is not null
      or exists (
        select 1 from public.user_contacts owner
        where owner.id = e.contact_id and owner.user_id is not null
      )
    );
$$;

revoke all on function public.mobile_sync_visible_expenses(uuid)
  from public, anon, authenticated;

create or replace function public.get_mobile_delta_v7(
  p_user_id uuid,
  p_since timestamptz default null,
  p_since_id uuid default null,
  p_limit integer default 500
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
  -- "> p_since" with no id, and "> (p_since, p_since_id)" with one, as one
  -- row comparison the change-order indexes can serve.
  v_since timestamptz := coalesce(p_since, '-infinity'::timestamptz);
  v_since_id uuid := case
    when p_since is null then '00000000-0000-0000-0000-000000000000'::uuid
    else coalesce(p_since_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
  end;
  v_contact_ids uuid[];
  v_household_ids uuid[];
  v_payload jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile delta access' using errcode = '42501';
  end if;

  select coalesce(array_agg(contact.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts contact
  where contact.user_id = p_user_id;

  select coalesce(array_agg(membership.household_id), '{}'::uuid[]) into v_household_ids
  from public.household_members membership
  where membership.user_id = p_user_id;

  with owned as (
    select
      e.id,
      greatest(
        coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
        coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
        coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
      ) as changed_at,
      e.deleted_at is not null as removed
    from public.expenses e
    where e.user_id = p_user_id
      and (
        greatest(
          coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        ),
        e.id
      ) > (v_since, v_since_id)
    order by
      greatest(
        coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
        coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
        coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
      ),
      e.id
    limit v_limit + 1
  ), contact_owned as (
    select found.id, found.changed_at, found.removed
    from unnest(v_contact_ids) as contact(id)
    cross join lateral (
      select
        e.id,
        greatest(
          coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        ) as changed_at,
        e.deleted_at is not null as removed
      from public.expenses e
      where e.contact_id = contact.id
        and e.user_id is distinct from p_user_id
        and (
          greatest(
            coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
            coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
            coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
          ),
          e.id
        ) > (v_since, v_since_id)
      order by
        greatest(
          coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        ),
        e.id
      limit v_limit + 1
    ) found
  ), shared as (
    -- Another member's restricted row, and a row with no resolvable owner, are
    -- reported as removed so a device never keeps a copy.
    select found.id, found.changed_at, found.removed
    from unnest(v_household_ids) as household(id)
    cross join lateral (
      select
        e.id,
        greatest(
          coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        ) as changed_at,
        (
          e.deleted_at is not null
          or coalesce(e.privacy_scope::text, 'full') in ('private', 'balances_only')
          or (
            e.user_id is null
            and not exists (
              select 1 from public.user_contacts owner
              where owner.id = e.contact_id and owner.user_id is not null
            )
          )
        ) as removed
      from public.expenses e
      where e.household_id = household.id
        and e.user_id is distinct from p_user_id
        and (e.contact_id is null or e.contact_id <> all (v_contact_ids))
        and (
          greatest(
            coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
            coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
            coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
          ),
          e.id
        ) > (v_since, v_since_id)
      order by
        greatest(
          coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
          coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        ),
        e.id
      limit v_limit + 1
    ) found
  ), candidates as materialized (
    select merged.id, merged.changed_at, merged.removed
    from (
      select * from owned
      union all
      select * from contact_owned
      union all
      select * from shared
    ) merged
    order by merged.changed_at, merged.id
    limit v_limit + 1
  ), page as materialized (
    select * from candidates order by changed_at, id limit v_limit
  ), last_row as (
    select changed_at, id from page order by changed_at desc, id desc limit 1
  )
  select jsonb_build_object(
    'transactions', coalesce((
      select jsonb_agg(
        public.mobile_sync_transaction_json(e, p_user_id)
        order by page.changed_at, page.id
      )
      from page
      join public.expenses e on e.id = page.id
      where not page.removed
    ), '[]'::jsonb),
    'deletedTransactionIds', coalesce((
      select jsonb_agg(to_jsonb(page.id) order by page.changed_at, page.id)
      from page
      where page.removed
    ), '[]'::jsonb),
    'budgets', '[]'::jsonb,
    'wallets', '[]'::jsonb,
    'categories', '[]'::jsonb,
    'recurring', '[]'::jsonb,
    'householdSplits', '[]'::jsonb,
    'summarySnapshots', '[]'::jsonb,
    'nextCursor', (select to_jsonb(changed_at) from last_row),
    'nextCursorId', (select to_jsonb(id) from last_row),
    'hasMore', exists(select 1 from candidates offset v_limit)
  ) into v_payload;

  return v_payload;
end;
$$;

revoke all on function public.get_mobile_delta_v7(uuid, timestamptz, uuid, integer)
  from public, anon;
grant execute on function public.get_mobile_delta_v7(uuid, timestamptz, uuid, integer)
  to authenticated;

-- What a complete device copy must contain, per Space (household_id null is
-- Personal): how many transactions, and a checksum over their ids. The checksum
-- is the sum of the first 32 bits of each id, which a device computes the same
-- way. Transfers are listed separately; a device stores each as two rows.
create or replace function public.get_mobile_sync_manifest_v1(p_user_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile sync manifest access' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'households', coalesce((
      select jsonb_agg(membership.household_id order by membership.household_id)
      from public.household_members membership
      where membership.user_id = p_user_id
    ), '[]'::jsonb),
    'transactions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'householdId', scope.household_id,
        'count', scope.row_count,
        'checksum', scope.id_checksum
      ) order by scope.household_id nulls first)
      from (
        select
          visible.household_id,
          count(*) as row_count,
          sum(('x' || left(visible.id::text, 8))::bit(32)::bigint) as id_checksum
        from public.mobile_sync_visible_expenses(p_user_id) visible
        group by visible.household_id
      ) scope
    ), '[]'::jsonb),
    'transfers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'householdId', scope.household_id,
        'count', scope.row_count,
        'checksum', scope.id_checksum
      ) order by scope.household_id nulls first)
      from (
        select
          transfer.household_id,
          count(*) as row_count,
          sum(('x' || left(transfer.id::text, 8))::bit(32)::bigint) as id_checksum
        from public.account_transfers transfer
        where (transfer.household_id is null and transfer.created_by_user_id = p_user_id)
          or transfer.household_id in (
            select membership.household_id from public.household_members membership
            where membership.user_id = p_user_id
          )
        group by transfer.household_id
      ) scope
    ), '[]'::jsonb)
  ) into v_payload;

  return v_payload;
end;
$$;

revoke all on function public.get_mobile_sync_manifest_v1(uuid) from public, anon;
grant execute on function public.get_mobile_sync_manifest_v1(uuid) to authenticated;

-- The ids a complete device copy of one Space must contain, in id order.
create or replace function public.get_mobile_sync_scope_ids_v1(
  p_user_id uuid,
  p_household_id uuid default null,
  p_after_id uuid default null,
  p_limit integer default 5000
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 5000), 1), 10000);
  v_ids uuid[];
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile sync id access' using errcode = '42501';
  end if;

  select coalesce(array_agg(found.id order by found.id), '{}'::uuid[]) into v_ids
  from (
    select visible.id
    from public.mobile_sync_visible_expenses(p_user_id) visible
    where visible.household_id is not distinct from p_household_id
      and (p_after_id is null or visible.id > p_after_id)
    order by visible.id
    limit v_limit + 1
  ) found;

  return jsonb_build_object(
    'ids', to_jsonb(v_ids[1:v_limit]),
    'hasMore', coalesce(array_length(v_ids, 1), 0) > v_limit
  );
end;
$$;

revoke all on function public.get_mobile_sync_scope_ids_v1(uuid, uuid, uuid, integer)
  from public, anon;
grant execute on function public.get_mobile_sync_scope_ids_v1(uuid, uuid, uuid, integer)
  to authenticated;

-- Transactions by id, limited to what the caller may hold on a device.
create or replace function public.get_mobile_sync_transactions_by_ids_v1(
  p_user_id uuid,
  p_ids uuid[]
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ids uuid[] := coalesce(p_ids, '{}'::uuid[]);
  v_transactions jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile sync transaction access' using errcode = '42501';
  end if;
  if coalesce(array_length(v_ids, 1), 0) > 1000 then
    raise exception 'Too many transaction ids' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(
    public.mobile_sync_transaction_json(e, p_user_id) order by e.id
  ), '[]'::jsonb) into v_transactions
  from public.mobile_sync_visible_expenses(p_user_id) visible
  join public.expenses e on e.id = visible.id
  where visible.id = any (v_ids);

  return jsonb_build_object('transactions', v_transactions);
end;
$$;

revoke all on function public.get_mobile_sync_transactions_by_ids_v1(uuid, uuid[])
  from public, anon;
grant execute on function public.get_mobile_sync_transactions_by_ids_v1(uuid, uuid[])
  to authenticated;

notify pgrst, 'reload schema';

commit;
