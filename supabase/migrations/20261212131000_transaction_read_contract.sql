-- One contract for reading transactions, on the server and on the device.
--
-- 1. get_user_transactions_page_v6 was five functions deep. Each layer parsed
--    the page again and looked every row up again by primary key, and the
--    base query gave the planner no way to read rows in feed order, so the
--    first page of a long history read and sorted all of it. It is now one
--    function: each scope reads its own index in feed order and stops at the
--    page size. The reply is unchanged, plus `sync_revision`.
--
-- 2. Search means the same thing everywhere: a case-insensitive match of the
--    typed text, taken literally, anywhere in the category, the description,
--    the merchant, or the amount written with two decimals. The device
--    matched other fields than the server did; both now use this rule
--    (transaction_matches_search here, the same expression in SQLite).
--
-- 3. A row belongs to the account it names. A row that names none belongs to
--    the account its contact is linked to. Page and summary used to accept
--    any row saved through the caller's contact, whoever owned it.
--
-- 4. Transfers. A wallet's feed lists the transfers in and out of that wallet,
--    as before. With p_include_transfers the unfiltered feed lists every
--    transfer of the Space too, as two rows (money out of one wallet, into the
--    other), which is what the mobile app shows from its local copy and what
--    its wallet balances are built from. Transfers are neither spending nor
--    income: the summary never counts them. Other callers keep the default.
--
-- Nothing here changes what a member may see of another member's restricted
-- rows; that is 20261212120000.
begin;

create or replace function public.transaction_matches_search(
  p_search text,
  p_category text,
  p_raw_text text,
  p_merchant text,
  p_amount_cents bigint
) returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select position(p_search in lower(coalesce(p_category, 'uncategorized'))) > 0
    or position(p_search in lower(coalesce(p_raw_text, ''))) > 0
    or position(p_search in lower(coalesce(p_merchant, ''))) > 0
    or position(p_search in (
      (abs(p_amount_cents) / 100)::text || '.' || lpad((abs(p_amount_cents) % 100)::text, 2, '0')
    )) > 0;
$$;

revoke all on function public.transaction_matches_search(text, text, text, text, bigint)
  from public, anon;
grant execute on function public.transaction_matches_search(text, text, text, text, bigint)
  to authenticated, service_role;

drop function if exists public.get_user_transactions_page_v6(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text);

create or replace function public.get_user_transactions_page_v6(
  p_user_id uuid,
  p_household_id uuid default null,
  p_currency text default null,
  p_currencies text[] default null,
  p_category text default null,
  p_account_id uuid default null,
  p_include_unassigned_account boolean default false,
  p_categories text[] default null,
  p_type text default 'all',
  p_search_query text default null,
  p_start_date date default null,
  p_end_date date default null,
  p_page_size integer default 60,
  p_cursor_date date default null,
  p_cursor_created_at timestamptz default null,
  p_cursor_id text default null,
  p_include_transfers boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_page_size integer := greatest(1, least(coalesce(p_page_size, 60), 200));
  v_currencies text[];
  v_categories text[];
  v_category text := lower(p_category);
  v_type text := coalesce(lower(p_type), 'all');
  v_search text := nullif(lower(btrim(coalesce(p_search_query, ''))), '');
  v_contact_ids uuid[];
  v_cursor_created_at timestamptz := coalesce(p_cursor_created_at, 'infinity'::timestamptz);
  v_cursor_id text := coalesce(p_cursor_id, repeat('z', 64));
  v_payload jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized transaction page access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members membership
    where membership.household_id = p_household_id and membership.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household transaction page access' using errcode = '42501';
  end if;

  v_currencies := nullif(array(
    select distinct upper(trim(value))
    from unnest(coalesce(p_currencies, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);
  if v_currencies is null and nullif(trim(coalesce(p_currency, '')), '') is not null then
    v_currencies := array[upper(trim(p_currency))];
  end if;
  v_categories := nullif(array(
    select distinct lower(trim(value))
    from unnest(coalesce(p_categories, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);
  select coalesce(array_agg(contact.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts contact
  where contact.user_id = p_user_id;

  -- Each scope is read on its own, newest first, and stops at one row past
  -- the page. Only one of the expense scopes applies to a call.
  with own_rows as (
    select e.id::text as sort_id, e.date, e.created_at, e.id as expense_id, null::uuid as transfer_id
    from public.expenses e
    where p_household_id is null
      and e.user_id = p_user_id
      and e.household_id is null
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any (v_currencies))
      and (p_account_id is null or e.account_id = p_account_id
        or (p_include_unassigned_account and e.account_id is null))
      and (v_category is null or lower(coalesce(e.category, 'uncategorized')) = v_category)
      and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any (v_categories))
      and (v_type = 'all'
        or (v_type = 'expense' and e.analytics_spending_multiplier <> 0)
        or (v_type = 'income' and e.analytics_counts_toward_income))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (v_search is null or public.transaction_matches_search(
        v_search, e.category, e.raw_text, e.merchant, e.amount_cents))
      and (p_cursor_date is null
        or (e.date, e.created_at, e.id::text) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by e.date desc, e.created_at desc, e.id::text desc
    limit v_page_size + 1
  ), contact_rows as (
    select e.id::text as sort_id, e.date, e.created_at, e.id as expense_id, null::uuid as transfer_id
    from public.expenses e
    where p_household_id is null
      and e.user_id is null
      and e.contact_id = any (v_contact_ids)
      and e.household_id is null
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any (v_currencies))
      and (p_account_id is null or e.account_id = p_account_id
        or (p_include_unassigned_account and e.account_id is null))
      and (v_category is null or lower(coalesce(e.category, 'uncategorized')) = v_category)
      and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any (v_categories))
      and (v_type = 'all'
        or (v_type = 'expense' and e.analytics_spending_multiplier <> 0)
        or (v_type = 'income' and e.analytics_counts_toward_income))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (v_search is null or public.transaction_matches_search(
        v_search, e.category, e.raw_text, e.merchant, e.amount_cents))
      and (p_cursor_date is null
        or (e.date, e.created_at, e.id::text) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by e.date desc, e.created_at desc, e.id::text desc
    limit v_page_size + 1
  ), shared_rows as (
    -- Another member's restricted rows are never part of a Shared Space page.
    select e.id::text as sort_id, e.date, e.created_at, e.id as expense_id, null::uuid as transfer_id
    from public.expenses e
    where p_household_id is not null
      and e.household_id = p_household_id
      and (e.user_id is not distinct from p_user_id
        or coalesce(e.privacy_scope::text, '') = 'full')
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any (v_currencies))
      and (p_account_id is null or e.account_id = p_account_id
        or (p_include_unassigned_account and e.account_id is null))
      and (v_category is null or lower(coalesce(e.category, 'uncategorized')) = v_category)
      and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any (v_categories))
      and (v_type = 'all'
        or (v_type = 'expense' and e.analytics_spending_multiplier <> 0)
        or (v_type = 'income' and e.analytics_counts_toward_income))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (v_search is null or public.transaction_matches_search(
        v_search, e.category, e.raw_text, e.merchant, e.amount_cents))
      and (p_cursor_date is null
        or (e.date, e.created_at, e.id::text) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by e.date desc, e.created_at desc, e.id::text desc
    limit v_page_size + 1
  ), transfer_rows as (
    -- A wallet's feed shows the leg on that wallet; the unfiltered feed, when
    -- asked, shows both legs.
    select found.sort_id, found.date, found.created_at, null::uuid as expense_id, found.id as transfer_id
    from (
      select t.id, t.date, t.created_at,
        'transfer:' || t.id::text || ':' || leg.direction as sort_id,
        coalesce(nullif(trim(t.note), ''), case
          when leg.direction = 'in' then 'Transfer in' else 'Transfer out'
        end) as raw_text,
        abs(t.amount_cents)::bigint as amount_cents
      from public.account_transfers t
      cross join lateral (values ('in'), ('out')) as leg(direction)
      where (p_account_id is not null or coalesce(p_include_transfers, false))
        and (
          p_account_id is null
          or (leg.direction = 'in' and t.to_account_id = p_account_id)
          or (leg.direction = 'out' and t.from_account_id = p_account_id)
        )
        and (
          (p_household_id is null and t.household_id is null and t.created_by_user_id = p_user_id)
          or (p_household_id is not null and t.household_id = p_household_id)
        )
        and (v_currencies is null or upper(coalesce(t.currency, '')) = any (v_currencies))
        and (v_category is null or v_category = 'transfers')
        and (v_categories is null or 'transfers' = any (v_categories))
        -- A transfer is neither spending nor income.
        and v_type = 'all'
        and (p_start_date is null or t.date >= p_start_date)
        and (p_end_date is null or t.date <= p_end_date)
    ) found
    where (v_search is null or public.transaction_matches_search(
        v_search, 'transfers', found.raw_text, null, found.amount_cents))
      and (p_cursor_date is null
        or (found.date, found.created_at, found.sort_id) < (p_cursor_date, v_cursor_created_at, v_cursor_id))
    order by found.date desc, found.created_at desc, found.sort_id desc
    limit v_page_size + 1
  ), ordered as materialized (
    select merged.*
    from (
      select * from own_rows
      union all select * from contact_rows
      union all select * from shared_rows
      union all select * from transfer_rows
    ) merged
    order by merged.date desc, merged.created_at desc, merged.sort_id desc
    limit v_page_size + 1
  ), page as materialized (
    select * from ordered order by date desc, created_at desc, sort_id desc limit v_page_size
  ), has_more as (
    select exists (select 1 from ordered offset v_page_size) as value
  ), items as (
    select page.date, page.created_at, page.sort_id, jsonb_build_object(
      'id', page.sort_id,
      'contact_id', e.contact_id,
      'user_id', e.user_id,
      'household_id', e.household_id,
      'date', e.date,
      'amount_cents', e.amount_cents,
      'currency', e.currency,
      'category', e.category,
      'created_at', e.created_at,
      'updated_at', e.updated_at,
      'raw_text', e.raw_text,
      'merchant', e.merchant,
      'breakdown', e.breakdown,
      'receipt_image_url', e.receipt_image_url,
      'split_group_id', e.split_group_id,
      'bank_account_id', e.bank_account_id,
      'account_id', e.account_id,
      'type', lower(coalesce(e.type::text, 'expense')),
      'is_recurring', e.is_recurring,
      'analytics_class', e.analytics_class,
      'analytics_is_final', e.analytics_is_final,
      'analytics_spending_multiplier', e.analytics_spending_multiplier,
      'analytics_counts_toward_income', e.analytics_counts_toward_income,
      'provider_recurring', (
        e.provider = 'plaid'
        and e.bank_account_id is not null
        and nullif(btrim(e.provider_transaction_id), '') is not null
        and exists (
          select 1
          from public.expenses template
          where template.user_id = e.user_id
            and template.household_id is not distinct from e.household_id
            and template.deleted_at is null
            and coalesce(template.is_recurring, false)
            and template.provider_fields ->> 'source' = 'plaid_recurring_template'
            and template.provider_fields ->> 'bank_account_id' = e.bank_account_id::text
            and jsonb_typeof(template.provider_fields -> 'transaction_ids') = 'array'
            and (template.provider_fields -> 'transaction_ids') ? e.provider_transaction_id
        )
      ),
      'parent_recurring_id', e.parent_recurring_id,
      'scheduled_occurrence_date', e.scheduled_occurrence_date,
      'recurring_confirmed_at', e.recurring_confirmed_at,
      'recurring_confirmation_source', e.recurring_confirmation_source,
      'merchant_id', e.merchant_id,
      'merchant_domain', merchant.domain,
      'merchant_structured_name', e.merchant_structured_name,
      'merchant_logo_url', public.expense_merchant_logo_url(merchant.logo_identifier),
      'category_icon_key', e.category_icon_key,
      'sync_revision', e.sync_revision
    ) || case
      -- The save key is the caller's only.
      when e.user_id = p_user_id and e.idempotency_key is not null
        then jsonb_build_object('idempotency_key', e.idempotency_key)
      else '{}'::jsonb
    end as item
    from page
    join public.expenses e on e.id = page.expense_id
    left join public.merchants merchant on merchant.id = e.merchant_id
    union all
    select page.date, page.created_at, page.sort_id, jsonb_build_object(
      'id', page.sort_id,
      'contact_id', null,
      'user_id', t.created_by_user_id,
      'household_id', t.household_id,
      'date', t.date,
      'time', t.time::text,
      'transfer_time', t.time::text,
      'amount_cents', abs(t.amount_cents)::bigint,
      'currency', t.currency,
      'category', 'transfers',
      'created_at', t.created_at,
      'updated_at', t.updated_at,
      'raw_text', coalesce(nullif(trim(t.note), ''), case
        when right(page.sort_id, 3) = ':in' then 'Transfer in' else 'Transfer out'
      end),
      'merchant', null,
      'breakdown', null,
      'receipt_image_url', null,
      'split_group_id', null,
      'account_id', case when right(page.sort_id, 3) = ':in' then t.to_account_id else t.from_account_id end,
      -- As in the sync shape: a page row replaces the stored one on mobile.
      'account_name', account.name,
      'account_icon', account.icon,
      'account_color', account.color,
      'type', case when right(page.sort_id, 3) = ':in' then 'income' else 'expense' end,
      'is_recurring', false,
      'analytics_class', case when right(page.sort_id, 3) = ':in' then 'transfer_in' else 'transfer_out' end,
      'analytics_is_final', true,
      'analytics_spending_multiplier', 0,
      'analytics_counts_toward_income', false,
      'provider_recurring', false,
      'parent_recurring_id', null,
      'scheduled_occurrence_date', null,
      'recurring_confirmed_at', null,
      'recurring_confirmation_source', null,
      'merchant_id', null,
      'merchant_domain', null,
      'merchant_structured_name', null,
      'merchant_logo_url', null,
      'category_icon_key', null,
      'sync_revision', t.sync_revision
    ) as item
    from page
    join public.account_transfers t on t.id = page.transfer_id
    left join public.accounts account
      on account.id = case when right(page.sort_id, 3) = ':in' then t.to_account_id else t.from_account_id end
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(items.item order by items.date desc, items.created_at desc, items.sort_id desc)
      from items
    ), '[]'::jsonb),
    'has_more', (select value from has_more),
    'next_cursor', (
      select jsonb_build_object('date', page.date, 'created_at', page.created_at, 'id', page.sort_id)
      from page
      where (select value from has_more)
      order by page.date asc, page.created_at asc, page.sort_id asc
      limit 1
    )
  ) into v_payload;

  return v_payload;
end;
$$;

revoke all on function public.get_user_transactions_page_v6(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text, boolean) from public, anon;
grant execute on function public.get_user_transactions_page_v6(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text, boolean) to authenticated;

-- The summary keeps its shape and its arithmetic. It adopts the ownership
-- rule and the search rule above, and reads the caller's contacts once.
create or replace function public.get_user_transactions_summary_v2(
  p_user_id uuid,
  p_household_id uuid default null,
  p_currency text default null,
  p_currencies text[] default null,
  p_category text default null,
  p_account_id uuid default null,
  p_include_unassigned_account boolean default false,
  p_categories text[] default null,
  p_type text default 'all',
  p_search_query text default null,
  p_start_date date default null,
  p_end_date date default null,
  p_interval_granularity text default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_currencies text[];
  v_categories text[];
  v_contact_ids uuid[];
  v_search text := nullif(lower(btrim(coalesce(p_search_query, ''))), '');
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized transaction summary access' using errcode = '42501';
  end if;

  if p_household_id is not null and not exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household transaction summary access' using errcode = '42501';
  end if;

  v_currencies := nullif(array(
    select distinct upper(trim(value))
    from unnest(coalesce(p_currencies, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);
  if v_currencies is null and nullif(trim(coalesce(p_currency, '')), '') is not null then
    v_currencies := array[upper(trim(p_currency))];
  end if;

  v_categories := nullif(array(
    select distinct lower(trim(value))
    from unnest(coalesce(p_categories, '{}'::text[])) value
    where trim(value) <> ''
  ), '{}'::text[]);

  select coalesce(array_agg(uc.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts uc where uc.user_id = p_user_id;

  with filtered_items as materialized (
    select
      e.date,
      e.amount_cents,
      upper(coalesce(e.currency, '')) as currency,
      case
        when p_household_id is not null
          and e.user_id is distinct from p_user_id
          and e.privacy_scope = 'balances_only' then 'uncategorized'
        else lower(coalesce(e.category, 'uncategorized'))
      end as category,
      case
        when p_household_id is not null
          and e.user_id is distinct from p_user_id
          and e.privacy_scope = 'balances_only' then null
        else e.raw_text
      end as raw_text,
      not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and e.privacy_scope = 'balances_only'
      ) as dimensions_visible,
      lower(coalesce(e.type::text, 'expense')) as type,
      e.analytics_class,
      e.analytics_spending_multiplier,
      e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null
          and e.household_id is null
          and (e.user_id = p_user_id or (
            e.user_id is null and e.contact_id = any(v_contact_ids)
          ))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any(v_currencies))
      and (p_account_id is null or e.account_id = p_account_id or (
        p_include_unassigned_account and e.account_id is null
      ))
      and (
        (p_category is null and v_categories is null)
        or (
          not (
            p_household_id is not null
            and e.user_id is distinct from p_user_id
            and e.privacy_scope = 'balances_only'
          )
          and (p_category is null or lower(coalesce(e.category, 'uncategorized')) = lower(p_category))
          and (v_categories is null or lower(coalesce(e.category, 'uncategorized')) = any(v_categories))
        )
      )
      and (
        coalesce(lower(p_type), 'all') = 'all'
        or (lower(p_type) = 'expense' and e.analytics_spending_multiplier <> 0)
        or (lower(p_type) = 'income' and e.analytics_counts_toward_income)
      )
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
      and (
        v_search is null
        or (
          not (
            p_household_id is not null
            and e.user_id is distinct from p_user_id
            and e.privacy_scope = 'balances_only'
          )
          and public.transaction_matches_search(
            v_search, e.category, e.raw_text, e.merchant, e.amount_cents
          )
        )
      )
  ), spend_rows as (
    select *, (amount_cents * analytics_spending_multiplier)::bigint as analytics_amount_cents
    from filtered_items
    where analytics_spending_multiplier <> 0
  ), income_rows as (
    select * from filtered_items where analytics_counts_toward_income
  ), category_rollup as (
    select category, sum(analytics_amount_cents)::bigint as amount_cents, count(*)::integer as transaction_count
    from spend_rows where dimensions_visible group by category
  ), currency_category_rollup as (
    select category, currency, sum(analytics_amount_cents)::bigint as amount_cents, count(*)::integer as transaction_count
    from spend_rows where dimensions_visible group by category, currency
  ), yearly_rollup as (
    select date_trunc('year', date)::date as bucket_start, sum(analytics_amount_cents)::bigint as amount_cents
    from spend_rows where dimensions_visible group by 1
  ), currency_yearly_rollup as (
    select date_trunc('year', date)::date as bucket_start, currency, sum(analytics_amount_cents)::bigint as amount_cents
    from spend_rows where dimensions_visible group by 1, currency
  ), period_rollup as (
    select case coalesce(lower(p_interval_granularity), 'yearly')
      when 'daily' then date_trunc('day', date)::date
      when 'weekly' then date_trunc('week', date)::date
      when 'monthly' then date_trunc('month', date)::date
      else date_trunc('year', date)::date end as bucket_start,
      sum(analytics_amount_cents)::bigint as amount_cents
    from spend_rows where dimensions_visible group by 1
  ), currency_period_rollup as (
    select case coalesce(lower(p_interval_granularity), 'yearly')
      when 'daily' then date_trunc('day', date)::date
      when 'weekly' then date_trunc('week', date)::date
      when 'monthly' then date_trunc('month', date)::date
      else date_trunc('year', date)::date end as bucket_start,
      currency, sum(analytics_amount_cents)::bigint as amount_cents
    from spend_rows where dimensions_visible group by 1, currency
  ), currency_type_rollup as (
    select
      currency,
      coalesce(sum(amount_cents * analytics_spending_multiplier) filter (
        where analytics_spending_multiplier <> 0
      ), 0)::bigint as expense_total_cents,
      coalesce(sum(abs(amount_cents)) filter (
        where analytics_counts_toward_income
      ), 0)::bigint as income_total_cents,
      count(*)::integer as transaction_count
    from filtered_items where dimensions_visible group by currency
  )
  select jsonb_build_object(
    'transaction_count', (select count(*) from filtered_items where dimensions_visible),
    'expense_total_cents', coalesce((select sum(analytics_amount_cents) from spend_rows), 0),
    'income_total_cents', coalesce((select sum(abs(amount_cents)) from income_rows), 0),
    'has_multiple_currencies', (select count(distinct currency) from spend_rows where dimensions_visible) > 1,
    'category_summaries', coalesce((select jsonb_agg(jsonb_build_object(
      'category', category, 'amount_cents', amount_cents, 'transaction_count', transaction_count
    ) order by amount_cents desc) from category_rollup), '[]'::jsonb),
    'yearly_period_totals', coalesce((select jsonb_agg(jsonb_build_object(
      'bucket_start', bucket_start, 'amount_cents', amount_cents
    ) order by bucket_start) from yearly_rollup), '[]'::jsonb),
    'period_totals', coalesce((select jsonb_agg(jsonb_build_object(
      'bucket_start', bucket_start, 'amount_cents', amount_cents
    ) order by bucket_start) from period_rollup), '[]'::jsonb),
    'currency_category_summaries', coalesce((select jsonb_agg(jsonb_build_object(
      'category', category, 'currency', currency, 'amount_cents', amount_cents,
      'transaction_count', transaction_count
    ) order by amount_cents desc) from currency_category_rollup), '[]'::jsonb),
    'currency_yearly_period_totals', coalesce((select jsonb_agg(jsonb_build_object(
      'bucket_start', bucket_start, 'currency', currency, 'amount_cents', amount_cents
    ) order by bucket_start, currency) from currency_yearly_rollup), '[]'::jsonb),
    'currency_period_totals', coalesce((select jsonb_agg(jsonb_build_object(
      'bucket_start', bucket_start, 'currency', currency, 'amount_cents', amount_cents
    ) order by bucket_start, currency) from currency_period_rollup), '[]'::jsonb),
    'currency_type_totals', coalesce((select jsonb_agg(jsonb_build_object(
      'currency', currency, 'expense_total_cents', expense_total_cents,
      'income_total_cents', income_total_cents, 'transaction_count', transaction_count
    ) order by currency) from currency_type_rollup), '[]'::jsonb)
  ) into v_payload;

  return coalesce(v_payload, jsonb_build_object(
    'transaction_count', 0, 'expense_total_cents', 0, 'income_total_cents', 0,
    'has_multiple_currencies', false, 'category_summaries', '[]'::jsonb,
    'yearly_period_totals', '[]'::jsonb, 'period_totals', '[]'::jsonb,
    'currency_category_summaries', '[]'::jsonb,
    'currency_yearly_period_totals', '[]'::jsonb,
    'currency_period_totals', '[]'::jsonb, 'currency_type_totals', '[]'::jsonb
  ));
end;
$$;

revoke execute on function public.get_user_transactions_summary_v2(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text, date, date, text
) from public, anon;
grant execute on function public.get_user_transactions_summary_v2(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text, date, date, text
) to authenticated;

-- The account's contact and daily budgets, without its transactions.
-- get_user_analytics_v2 returned these together with every personal
-- transaction the account ever saved; the app reads transactions from its
-- synced local copy and needs only this part.
create or replace function public.get_user_profile_snapshot_v1(p_user_id uuid)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_contact_ids uuid[];
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized user profile access' using errcode = '42501';
  end if;

  select coalesce(array_agg(id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts
  where user_id = p_user_id;

  return jsonb_build_object(
    'contact', (
      select to_jsonb(contact_row.*)
      from (
        select id, user_id, phone_e164, verified, preferred_currency,
          preferred_timezone, financial_month_start_day, created_at, updated_at
        from public.user_contacts
        where user_id = p_user_id
        order by updated_at desc nulls last, created_at desc nulls last
        limit 1
      ) contact_row
    ),
    'budgets', coalesce((
      select jsonb_agg(to_jsonb(budget_row.*) order by budget_row.date)
      from (
        select id, contact_id, date, amount_cents, currency
        from public.daily_budgets
        where contact_id = any (v_contact_ids)
        order by date asc
        limit 10000
      ) budget_row
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_user_profile_snapshot_v1(uuid) from public, anon;
grant execute on function public.get_user_profile_snapshot_v1(uuid) to authenticated;

notify pgrst, 'reload schema';

commit;
