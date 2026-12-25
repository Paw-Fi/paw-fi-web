-- Home's and Insights' reads find a person's entries by index (performance
-- after 6.0.5).
--
-- Production, 24 to 25 December 2026, per call:
--
--   get_dashboard_currency_summaries_v1       980 ms    34,000 blocks
--   get_dashboard_user_activity_v1          1,503 ms   232,000 blocks
--   get_dashboard_recent_transactions_v2      169 ms    69,000 blocks
--   get_dashboard_calendar_transactions_v2     93 ms    12,000 blocks
--
-- Cause, the same in all four: "my entry, or one of my contacts'" was written
-- as "user_id = me or exists (one of my contacts with this id)". PostgreSQL
-- can't answer such an "or" with an index, so it walked through everybody's
-- entries and checked each of them.
--
-- The ids of the contacts are now read first; "contact_id = any (ids)" has an
-- index. Beyond that:
--
-- * ..._user_activity_v1 looks for an own entry, then for one of a contact,
--   then for one of a Space, and stops at the first. It asks for the newest,
--   not for any: "any" lets PostgreSQL hope to meet one soon and walk through
--   the whole table when there is none.
-- * ..._recent_transactions_v1 (the body of _v2) takes the newest of the own
--   entries, of those of the contacts and of those of the Space, then the
--   newest of these, as get_user_transactions_page_v6 does. Asked for all in
--   one, PostgreSQL walked back through everybody's days until it had enough.
-- * ..._calendar_transactions_v1 is the body of _v2.
--
-- The same rows, figures, signatures, rights and owners. The remaining text is
-- verbatim from 20261222161000, 20261212120000 and 20261205000000.
--
-- Rollback: re-run the definitions from those files.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.get_dashboard_currency_summaries_v1(
  p_user_id uuid,
  p_household_id uuid default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_contact_ids uuid[];
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized dashboard currency summary access' using errcode = '42501';
  end if;

  if p_household_id is not null and not exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household dashboard currency summary access' using errcode = '42501';
  end if;

  select coalesce(array_agg(uc.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts uc where uc.user_id = p_user_id;

  with filtered_expenses as (
    select
      upper(coalesce(e.currency, '')) as currency,
      e.amount_cents,
      e.analytics_spending_multiplier,
      e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null
          and e.household_id is null
          and (e.user_id = p_user_id or e.contact_id = any (v_contact_ids))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full'
      )
  ), currency_rollup as (
    select
      currency,
      count(*)::integer as transaction_count,
      coalesce(sum(abs(amount_cents)) filter (
        where analytics_counts_toward_income
      ), 0)::bigint as income_total_cents,
      coalesce(sum(amount_cents * analytics_spending_multiplier) filter (
        where analytics_spending_multiplier <> 0
      ), 0)::bigint as expense_total_cents
    from filtered_expenses
    where currency <> ''
    group by currency
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'currency', currency,
    'transaction_count', transaction_count,
    'income_total_cents', income_total_cents,
    'expense_total_cents', expense_total_cents
  ) order by currency), '[]'::jsonb)
  into v_payload
  from currency_rollup;

  return v_payload;
end;
$$;

create or replace function public.get_dashboard_user_activity_v1(p_user_id uuid) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_has_logged_transactions boolean;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized dashboard user activity access'
      using errcode = '42501';
  end if;

  perform 1
  from public.expenses e
  where e.user_id = p_user_id
    and e.household_id is null
    and coalesce(e.is_recurring, false) = false
  order by e.date desc, e.created_at desc
  limit 1;
  v_has_logged_transactions := found;

  if not v_has_logged_transactions then
    perform 1
    from public.user_contacts uc
    cross join lateral (
      select 1
      from public.expenses e
      where e.contact_id = uc.id
        and e.household_id is null
        and coalesce(e.is_recurring, false) = false
      order by e.date desc
      limit 1
    ) entry
    where uc.user_id = p_user_id
    limit 1;
    v_has_logged_transactions := found;
  end if;

  if not v_has_logged_transactions then
    perform 1
    from public.household_members hm
    cross join lateral (
      select 1
      from public.expenses e
      where e.household_id = hm.household_id
        and coalesce(e.is_recurring, false) = false
      order by e.date desc, e.created_at desc
      limit 1
    ) entry
    where hm.user_id = p_user_id
    limit 1;
    v_has_logged_transactions := found;
  end if;

  return jsonb_build_object(
    'has_logged_transactions', v_has_logged_transactions
  );
end;
$$;

create or replace function public.get_dashboard_recent_transactions_v1(
  p_user_id uuid,
  p_household_id uuid default null,
  p_currency text default null,
  p_limit integer default 5
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 5), 20));
  v_contact_ids uuid[];
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized dashboard recent transactions access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household dashboard recent transactions access' using errcode = '42501';
  end if;

  select coalesce(array_agg(uc.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts uc where uc.user_id = p_user_id;

  -- Each kind is read on its own, newest first. Another member's restricted
  -- entries are never part of a Shared Space.
  with own_rows as (
    select e.id, e.date, e.created_at
    from public.expenses e
    where p_household_id is null
      and e.user_id = p_user_id
      and e.household_id is null
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (p_currency is null or upper(coalesce(e.currency, '')) = upper(p_currency))
    order by e.date desc, e.created_at desc, e.id desc
    limit v_limit
  ), contact_rows as (
    select e.id, e.date, e.created_at
    from public.expenses e
    where p_household_id is null
      and e.contact_id = any (v_contact_ids)
      and e.user_id is distinct from p_user_id
      and e.household_id is null
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (p_currency is null or upper(coalesce(e.currency, '')) = upper(p_currency))
    order by e.date desc, e.created_at desc, e.id desc
    limit v_limit
  ), space_rows as (
    select e.id, e.date, e.created_at
    from public.expenses e
    where e.household_id = p_household_id
      and (e.user_id is not distinct from p_user_id
        or coalesce(e.privacy_scope::text, '') = 'full')
      and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (p_currency is null or upper(coalesce(e.currency, '')) = upper(p_currency))
    order by e.date desc, e.created_at desc, e.id desc
    limit v_limit
  ), newest as (
    select * from own_rows
    union all select * from contact_rows
    union all select * from space_rows
    order by date desc, created_at desc, id desc
    limit v_limit
  ), filtered_expenses as (
    select
      e.id, e.contact_id, e.user_id, e.household_id, e.date,
      e.amount_cents, e.currency,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.category end as category,
      e.created_at, e.updated_at,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.raw_text end as raw_text,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.merchant end as merchant,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.breakdown end as breakdown,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.receipt_image_url end as receipt_image_url,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.split_group_id end as split_group_id,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.account_id end as account_id,
      e.type, e.is_recurring,
      e.analytics_class, e.analytics_is_final,
      e.analytics_spending_multiplier, e.analytics_counts_toward_income
    from newest
    join public.expenses e on e.id = newest.id
  )
  select coalesce(jsonb_agg(to_jsonb(f) order by f.date desc, f.created_at desc, f.id desc), '[]'::jsonb)
  into v_payload
  from filtered_expenses f;
  return v_payload;
end;
$$;

create or replace function public.get_dashboard_calendar_transactions_v1(
  p_user_id uuid,
  p_household_id uuid default null,
  p_currency text default null,
  p_start_date date default null,
  p_end_date date default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_contact_ids uuid[];
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized dashboard calendar transactions access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household dashboard calendar access' using errcode = '42501';
  end if;

  select coalesce(array_agg(uc.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts uc where uc.user_id = p_user_id;

  with filtered_expenses as (
    select
      e.id, e.contact_id, e.user_id, e.household_id, e.date,
      e.amount_cents, e.currency,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.category end as category,
      e.created_at, e.updated_at,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.raw_text end as raw_text,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.merchant end as merchant,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.breakdown end as breakdown,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.receipt_image_url end as receipt_image_url,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.split_group_id end as split_group_id,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full' then null else e.account_id end as account_id,
      e.type, e.is_recurring,
      e.analytics_class, e.analytics_is_final,
      e.analytics_spending_multiplier, e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null and e.household_id is null
          and (e.user_id = p_user_id or e.contact_id = any (v_contact_ids))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and coalesce(e.privacy_scope::text, '') <> 'full'
      )
      and (p_currency is null or upper(coalesce(e.currency, '')) = upper(p_currency))
      and (p_start_date is null or e.date >= p_start_date)
      and (p_end_date is null or e.date <= p_end_date)
  )
  select coalesce(jsonb_agg(to_jsonb(f) order by f.date desc, f.created_at desc, f.id desc), '[]'::jsonb)
  into v_payload
  from filtered_expenses f;
  return v_payload;
end;
$$;

commit;
