-- Shared-Space privacy for every read that runs with the function owner's
-- rights.
--
-- The row policy on public.expenses shows another member's Shared-Space row
-- only when its privacy_scope is 'full'. A SECURITY DEFINER function is not
-- subject to that policy, so each one has to apply the rule itself. These did
-- not:
--
-- 1. get_mobile_delta_v1 and get_mobile_delta_v2 (the base of v3..v6)
--    returned every row of every household the caller belongs to, with all
--    fields.
-- 2. get_user_transactions_page_v2 filtered 'balances_only' in SQL and relied
--    on the row policy for 'private'; its v3..v6 wrappers are SECURITY
--    DEFINER.
-- 3. get_dashboard_recent_transactions_v1 and
--    get_dashboard_calendar_transactions_v1 did the same behind SECURITY
--    DEFINER v2 wrappers.
-- 4. get_user_expense_by_id_v1, behind a SECURITY DEFINER v2 wrapper, returned
--    any row of any household the caller belongs to, deleted rows included.
--
-- All now hide another member's 'private' and 'balances_only' rows. The delta
-- reports such a row as removed, so a device that cached it deletes its copy
-- the next time the row changes. Payload shapes, cursors and ordering are
-- unchanged; shipped clients need no update. The caller's own rows are
-- unaffected. The by-id read also looks the record up by its key instead of
-- comparing text against every row.
--
-- This migration stands alone: deploy it first, before anything else in the
-- release.
begin;

CREATE OR REPLACE FUNCTION public.get_mobile_delta_v1(
  p_user_id UUID,
  p_since TIMESTAMPTZ DEFAULT NULL,
  p_since_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_next_cursor TIMESTAMPTZ;
  v_next_cursor_id UUID;
  v_has_more BOOLEAN := FALSE;
  v_transactions JSONB := '[]'::JSONB;
  v_deleted_transaction_ids JSONB := '[]'::JSONB;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR (SELECT auth.uid()) <> p_user_id THEN
    RAISE EXCEPTION 'Unauthorized mobile delta access'
      USING ERRCODE = '42501';
  END IF;

  WITH visible_contacts AS (
    SELECT id
    FROM public.user_contacts
    WHERE user_id = p_user_id
  ),
  visible_households AS (
    SELECT household_id
    FROM public.household_members
    WHERE user_id = p_user_id
  ),
  visible_transaction_candidates AS (
    SELECT
      e.id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.account_id,
      e.type,
      e.is_recurring,
      e.deleted_at,
      COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        AS mobile_changed_at
    FROM public.expenses e
    WHERE e.user_id = p_user_id
      AND (
        p_since IS NULL
        OR (
          p_since_id IS NULL
          AND COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz) > p_since
        )
        OR (
          p_since_id IS NOT NULL
          AND (
            COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz),
            e.id
          ) > (p_since, p_since_id)
        )
      )
    UNION ALL
    SELECT
      e.id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.account_id,
      e.type,
      e.is_recurring,
      e.deleted_at,
      COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        AS mobile_changed_at
    FROM public.expenses e
    WHERE e.contact_id IN (SELECT id FROM visible_contacts)
      AND (
        p_since IS NULL
        OR (
          p_since_id IS NULL
          AND COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz) > p_since
        )
        OR (
          p_since_id IS NOT NULL
          AND (
            COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz),
            e.id
          ) > (p_since, p_since_id)
        )
      )
    UNION ALL
    SELECT
      e.id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.account_id,
      e.type,
      e.is_recurring,
      CASE
        WHEN e.user_id IS DISTINCT FROM p_user_id
          AND e.privacy_scope::TEXT IN ('private', 'balances_only')
          AND NOT EXISTS (
            SELECT 1 FROM visible_contacts c WHERE c.id = e.contact_id
          )
        THEN COALESCE(e.deleted_at, e.updated_at, e.created_at)
        ELSE e.deleted_at
      END AS deleted_at,
      COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
        AS mobile_changed_at
    FROM public.expenses e
    WHERE e.household_id IN (SELECT household_id FROM visible_households)
      AND (
        p_since IS NULL
        OR (
          p_since_id IS NULL
          AND COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz) > p_since
        )
        OR (
          p_since_id IS NOT NULL
          AND (
            COALESCE(e.updated_at, e.deleted_at, e.created_at, '1970-01-01 00:00:00+00'::timestamptz),
            e.id
          ) > (p_since, p_since_id)
        )
      )
  ),
  visible_transactions AS (
    SELECT DISTINCT ON (id) *
    FROM visible_transaction_candidates
    ORDER BY id, mobile_changed_at DESC
  ),
  ordered_changes AS (
    SELECT *
    FROM visible_transactions
    ORDER BY mobile_changed_at ASC, id ASC
    LIMIT v_limit + 1
  ),
  page AS (
    SELECT *
    FROM ordered_changes
    ORDER BY mobile_changed_at ASC, id ASC
    LIMIT v_limit
  ),
  last_page_row AS (
    SELECT mobile_changed_at, id
    FROM page
    ORDER BY mobile_changed_at DESC, id DESC
    LIMIT 1
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'contact_id', p.contact_id,
          'user_id', p.user_id,
          'household_id', p.household_id,
          'date', p.date,
          'amount_cents', p.amount_cents,
          'currency', p.currency,
          'category', p.category,
          'created_at', p.created_at,
          'updated_at', p.updated_at,
          'raw_text', p.raw_text,
          'merchant', p.merchant,
          'breakdown', p.breakdown,
          'receipt_image_url', p.receipt_image_url,
          'split_group_id', p.split_group_id,
          'account_id', p.account_id,
          'type', p.type,
          'is_recurring', p.is_recurring,
          'mobile_changed_at', p.mobile_changed_at
        )
        ORDER BY p.mobile_changed_at ASC, p.id ASC
      ) FILTER (WHERE p.deleted_at IS NULL),
      '[]'::JSONB
    ),
    COALESCE(
      jsonb_agg(to_jsonb(p.id) ORDER BY p.mobile_changed_at ASC, p.id ASC)
        FILTER (WHERE p.deleted_at IS NOT NULL),
      '[]'::JSONB
    ),
    (SELECT mobile_changed_at FROM last_page_row),
    (SELECT id FROM last_page_row),
    EXISTS(SELECT 1 FROM ordered_changes OFFSET v_limit)
  INTO
    v_transactions,
    v_deleted_transaction_ids,
    v_next_cursor,
    v_next_cursor_id,
    v_has_more
  FROM page p;

  RETURN jsonb_build_object(
    'transactions', v_transactions,
    'deletedTransactionIds', v_deleted_transaction_ids,
    'budgets', '[]'::JSONB,
    'wallets', '[]'::JSONB,
    'categories', '[]'::JSONB,
    'recurring', '[]'::JSONB,
    'householdSplits', '[]'::JSONB,
    'summarySnapshots', '[]'::JSONB,
    'nextCursor', CASE
      WHEN v_next_cursor IS NULL THEN NULL
      ELSE to_jsonb(v_next_cursor)
    END,
    'nextCursorId', CASE
      WHEN v_next_cursor_id IS NULL THEN NULL
      ELSE to_jsonb(v_next_cursor_id)
    END,
    'hasMore', v_has_more
  );
END;
$$;

revoke all on function public.get_mobile_delta_v1(uuid, timestamptz, uuid, integer)
  from public, anon;
grant execute on function public.get_mobile_delta_v1(uuid, timestamptz, uuid, integer)
  to authenticated;

CREATE OR REPLACE FUNCTION public.get_mobile_delta_v2(
  p_user_id UUID,
  p_since TIMESTAMPTZ DEFAULT NULL,
  p_since_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_next_cursor TIMESTAMPTZ;
  v_next_cursor_id UUID;
  v_has_more BOOLEAN := FALSE;
  v_transactions JSONB := '[]'::JSONB;
  v_deleted_transaction_ids JSONB := '[]'::JSONB;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR (SELECT auth.uid()) <> p_user_id THEN
    RAISE EXCEPTION 'Unauthorized mobile delta access'
      USING ERRCODE = '42501';
  END IF;

  WITH visible_contacts AS (
    SELECT id
    FROM public.user_contacts
    WHERE user_id = p_user_id
  ),
  visible_households AS (
    SELECT household_id
    FROM public.household_members
    WHERE user_id = p_user_id
  ),
  visible_transaction_candidates AS (
    SELECT
      e.id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.bank_account_id,
      e.account_id,
      e.type,
      e.analytics_class,
      e.analytics_is_final,
      e.analytics_spending_multiplier,
      e.analytics_counts_toward_income,
      e.is_recurring,
      e.deleted_at,
      GREATEST(
        COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
        COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
        COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
      ) AS mobile_changed_at
    FROM public.expenses e
    WHERE e.user_id = p_user_id
      AND (
        p_since IS NULL
        OR (
          p_since_id IS NULL
          AND GREATEST(
            COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
            COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
            COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
          ) > p_since
        )
        OR (
          p_since_id IS NOT NULL
          AND (
            GREATEST(
              COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
              COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
              COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
            ),
            e.id
          ) > (p_since, p_since_id)
        )
      )
    UNION ALL
    SELECT
      e.id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.bank_account_id,
      e.account_id,
      e.type,
      e.analytics_class,
      e.analytics_is_final,
      e.analytics_spending_multiplier,
      e.analytics_counts_toward_income,
      e.is_recurring,
      e.deleted_at,
      GREATEST(
        COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
        COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
        COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
      ) AS mobile_changed_at
    FROM public.expenses e
    WHERE e.contact_id IN (SELECT id FROM visible_contacts)
      AND (
        p_since IS NULL
        OR (
          p_since_id IS NULL
          AND GREATEST(
            COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
            COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
            COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
          ) > p_since
        )
        OR (
          p_since_id IS NOT NULL
          AND (
            GREATEST(
              COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
              COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
              COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
            ),
            e.id
          ) > (p_since, p_since_id)
        )
      )
    UNION ALL
    SELECT
      e.id,
      e.contact_id,
      e.user_id,
      e.household_id,
      e.date,
      e.amount_cents,
      e.currency,
      e.category,
      e.created_at,
      e.updated_at,
      e.raw_text,
      e.merchant,
      e.breakdown,
      e.receipt_image_url,
      e.split_group_id,
      e.bank_account_id,
      e.account_id,
      e.type,
      e.analytics_class,
      e.analytics_is_final,
      e.analytics_spending_multiplier,
      e.analytics_counts_toward_income,
      e.is_recurring,
      CASE
        WHEN e.user_id IS DISTINCT FROM p_user_id
          AND e.privacy_scope::TEXT IN ('private', 'balances_only')
          AND NOT EXISTS (
            SELECT 1 FROM visible_contacts c WHERE c.id = e.contact_id
          )
        THEN COALESCE(e.deleted_at, e.updated_at, e.created_at)
        ELSE e.deleted_at
      END AS deleted_at,
      GREATEST(
        COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
        COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
        COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
      ) AS mobile_changed_at
    FROM public.expenses e
    WHERE e.household_id IN (SELECT household_id FROM visible_households)
      AND (
        p_since IS NULL
        OR (
          p_since_id IS NULL
          AND GREATEST(
            COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
            COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
            COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
          ) > p_since
        )
        OR (
          p_since_id IS NOT NULL
          AND (
            GREATEST(
              COALESCE(e.updated_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
              COALESCE(e.deleted_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ),
              COALESCE(e.created_at, '1970-01-01 00:00:00+00'::TIMESTAMPTZ)
            ),
            e.id
          ) > (p_since, p_since_id)
        )
      )
  ),
  visible_transactions AS (
    SELECT DISTINCT ON (id) *
    FROM visible_transaction_candidates
    ORDER BY id, mobile_changed_at DESC
  ),
  ordered_changes AS (
    SELECT *
    FROM visible_transactions
    ORDER BY mobile_changed_at ASC, id ASC
    LIMIT v_limit + 1
  ),
  page AS (
    SELECT *
    FROM ordered_changes
    ORDER BY mobile_changed_at ASC, id ASC
    LIMIT v_limit
  ),
  last_page_row AS (
    SELECT mobile_changed_at, id
    FROM page
    ORDER BY mobile_changed_at DESC, id DESC
    LIMIT 1
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'contact_id', p.contact_id,
          'user_id', p.user_id,
          'household_id', p.household_id,
          'date', p.date,
          'amount_cents', p.amount_cents,
          'currency', p.currency,
          'category', p.category,
          'created_at', p.created_at,
          'updated_at', p.updated_at,
          'raw_text', p.raw_text,
          'merchant', p.merchant,
          'breakdown', p.breakdown,
          'receipt_image_url', p.receipt_image_url,
          'split_group_id', p.split_group_id,
          'bank_account_id', p.bank_account_id,
          'account_id', p.account_id,
          'type', p.type,
          'analytics_class', p.analytics_class,
          'analytics_is_final', p.analytics_is_final,
          'analytics_spending_multiplier', p.analytics_spending_multiplier,
          'analytics_counts_toward_income', p.analytics_counts_toward_income,
          'is_recurring', p.is_recurring,
          'mobile_changed_at', p.mobile_changed_at
        )
        ORDER BY p.mobile_changed_at ASC, p.id ASC
      ) FILTER (WHERE p.deleted_at IS NULL),
      '[]'::JSONB
    ),
    COALESCE(
      jsonb_agg(to_jsonb(p.id) ORDER BY p.mobile_changed_at ASC, p.id ASC)
        FILTER (WHERE p.deleted_at IS NOT NULL),
      '[]'::JSONB
    ),
    (SELECT mobile_changed_at FROM last_page_row),
    (SELECT id FROM last_page_row),
    EXISTS(SELECT 1 FROM ordered_changes OFFSET v_limit)
  INTO
    v_transactions,
    v_deleted_transaction_ids,
    v_next_cursor,
    v_next_cursor_id,
    v_has_more
  FROM page p;

  RETURN jsonb_build_object(
    'transactions', v_transactions,
    'deletedTransactionIds', v_deleted_transaction_ids,
    'budgets', '[]'::JSONB,
    'wallets', '[]'::JSONB,
    'categories', '[]'::JSONB,
    'recurring', '[]'::JSONB,
    'householdSplits', '[]'::JSONB,
    'summarySnapshots', '[]'::JSONB,
    'nextCursor', CASE
      WHEN v_next_cursor IS NULL THEN NULL
      ELSE to_jsonb(v_next_cursor)
    END,
    'nextCursorId', CASE
      WHEN v_next_cursor_id IS NULL THEN NULL
      ELSE to_jsonb(v_next_cursor_id)
    END,
    'hasMore', v_has_more
  );
END;
$$;

revoke all on function public.get_mobile_delta_v2(uuid, timestamptz, uuid, integer)
  from public, anon;
grant execute on function public.get_mobile_delta_v2(uuid, timestamptz, uuid, integer)
  to authenticated;

create or replace function public.get_user_transactions_page_v2(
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
  p_cursor_id text default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_page_size integer := greatest(1, least(coalesce(p_page_size, 60), 200));
  v_currencies text[];
  v_categories text[];
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized transaction page access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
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

  with contact_ids as (
    select uc.id from public.user_contacts uc where uc.user_id = p_user_id
  ), expense_items as (
    select
      e.id::text as id, e.contact_id, e.user_id, e.household_id, e.date,
      e.amount_cents, e.currency,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.category end as category,
      e.created_at, e.updated_at,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.raw_text end as raw_text,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.merchant end as merchant,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.breakdown end as breakdown,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.receipt_image_url end as receipt_image_url,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.split_group_id end as split_group_id,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.account_id end as account_id,
      lower(coalesce(e.type::text, 'expense')) as type,
      e.is_recurring, e.analytics_class, e.analytics_is_final,
      e.analytics_spending_multiplier, e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null and e.household_id is null
          and (e.user_id = p_user_id or exists (
            select 1 from contact_ids c where c.id = e.contact_id
          ))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only')
      )
      and (v_currencies is null or upper(coalesce(e.currency, '')) = any(v_currencies))
      and (p_account_id is null or e.account_id = p_account_id or (
        p_include_unassigned_account and e.account_id is null
      ))
  ), transfer_items as (
    select
      ('transfer:' || t.id::text || ':' || case when t.to_account_id = p_account_id then 'in' else 'out' end) as id,
      null::uuid as contact_id, t.created_by_user_id as user_id,
      t.household_id, t.date, abs(t.amount_cents)::bigint as amount_cents,
      t.currency, 'transfers'::text as category, t.created_at, t.updated_at,
      coalesce(nullif(trim(t.note), ''), case
        when t.to_account_id = p_account_id then 'Transfer in' else 'Transfer out'
      end) as raw_text,
      null::text as merchant, null::jsonb as breakdown,
      null::text as receipt_image_url, null::uuid as split_group_id,
      case when t.to_account_id = p_account_id then t.to_account_id else t.from_account_id end as account_id,
      case when t.to_account_id = p_account_id then 'income' else 'expense' end as type,
      false as is_recurring,
      case when t.to_account_id = p_account_id then 'transfer_in' else 'transfer_out' end as analytics_class,
      true as analytics_is_final, 0::smallint as analytics_spending_multiplier,
      false as analytics_counts_toward_income
    from public.account_transfers t
    where p_account_id is not null
      and (t.from_account_id = p_account_id or t.to_account_id = p_account_id)
      and (
        (p_household_id is null and t.household_id is null and t.created_by_user_id = p_user_id)
        or (p_household_id is not null and t.household_id = p_household_id)
      )
      and (v_currencies is null or upper(coalesce(t.currency, '')) = any(v_currencies))
  ), combined_items as (
    select * from expense_items
    union all
    select * from transfer_items
  ), filtered_items as (
    select * from combined_items i
    where (p_category is null or lower(coalesce(i.category, 'uncategorized')) = lower(p_category))
      and (v_categories is null or lower(coalesce(i.category, 'uncategorized')) = any(v_categories))
      and (
        coalesce(lower(p_type), 'all') = 'all'
        or (lower(p_type) = 'expense' and i.analytics_spending_multiplier <> 0)
        or (lower(p_type) = 'income' and i.analytics_counts_toward_income)
      )
      and (p_start_date is null or i.date >= p_start_date)
      and (p_end_date is null or i.date <= p_end_date)
      and (
        coalesce(trim(p_search_query), '') = ''
        or lower(coalesce(i.category, 'uncategorized')) like '%' || lower(trim(p_search_query)) || '%'
        or lower(coalesce(i.raw_text, '')) like '%' || lower(trim(p_search_query)) || '%'
        or ((i.amount_cents::numeric / 100.0)::text like '%' || trim(p_search_query) || '%')
      )
      and (
        p_cursor_date is null
        or (i.date, i.created_at, i.id) < (
          p_cursor_date,
          coalesce(p_cursor_created_at, 'infinity'::timestamptz),
          coalesce(p_cursor_id, repeat('z', 64))
        )
      )
  ), ordered_items as (
    select * from filtered_items
    order by date desc, created_at desc, id desc
    limit v_page_size + 1
  ), page_items as (
    select * from ordered_items limit v_page_size
  ), next_item as (
    select * from ordered_items offset v_page_size limit 1
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(p) order by p.date desc, p.created_at desc, p.id desc) from page_items p), '[]'::jsonb),
    'has_more', exists(select 1 from next_item),
    'next_cursor', (
      select case when exists(select 1 from next_item) then jsonb_build_object(
        'date', p.date, 'created_at', p.created_at, 'id', p.id
      ) else null end
      from page_items p
      order by p.date asc, p.created_at asc, p.id asc
      limit 1
    )
  ) into v_payload;

  return coalesce(v_payload, jsonb_build_object(
    'items', '[]'::jsonb, 'has_more', false, 'next_cursor', null
  ));
end;
$$;

revoke all on function public.get_user_transactions_page_v2(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text) from public, anon;
grant execute on function public.get_user_transactions_page_v2(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text) to authenticated;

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

  with contact_ids as (
    select uc.id from public.user_contacts uc where uc.user_id = p_user_id
  ), filtered_expenses as (
    select
      e.id, e.contact_id, e.user_id, e.household_id, e.date,
      e.amount_cents, e.currency,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.category end as category,
      e.created_at, e.updated_at,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.raw_text end as raw_text,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.merchant end as merchant,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.breakdown end as breakdown,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.receipt_image_url end as receipt_image_url,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.split_group_id end as split_group_id,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.account_id end as account_id,
      e.type, e.is_recurring,
      e.analytics_class, e.analytics_is_final,
      e.analytics_spending_multiplier, e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null and e.household_id is null
          and (e.user_id = p_user_id or exists (
            select 1 from contact_ids c where c.id = e.contact_id
          ))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only')
      )
      and (p_currency is null or upper(coalesce(e.currency, '')) = upper(p_currency))
    order by e.date desc, e.created_at desc, e.id desc
    limit v_limit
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

  with contact_ids as (
    select uc.id from public.user_contacts uc where uc.user_id = p_user_id
  ), filtered_expenses as (
    select
      e.id, e.contact_id, e.user_id, e.household_id, e.date,
      e.amount_cents, e.currency,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.category end as category,
      e.created_at, e.updated_at,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.raw_text end as raw_text,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.merchant end as merchant,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.breakdown end as breakdown,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.receipt_image_url end as receipt_image_url,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.split_group_id end as split_group_id,
      case when p_household_id is not null and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only') then null else e.account_id end as account_id,
      e.type, e.is_recurring,
      e.analytics_class, e.analytics_is_final,
      e.analytics_spending_multiplier, e.analytics_counts_toward_income
    from public.expenses e
    where e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
      and (
        (
          p_household_id is null and e.household_id is null
          and (e.user_id = p_user_id or exists (
            select 1 from contact_ids c where c.id = e.contact_id
          ))
        )
        or (p_household_id is not null and e.household_id = p_household_id)
      )
      and not (
        p_household_id is not null
        and e.user_id is distinct from p_user_id
        and e.privacy_scope::text in ('private', 'balances_only')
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

create or replace function public.get_user_expense_by_id_v1(
  p_user_id uuid,
  p_expense_id text
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_expense_id uuid;
  v_payload jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Unauthorized expense lookup access'
      using errcode = '42501';
  end if;

  -- Anything that is not a record id names no record.
  begin
    v_expense_id := p_expense_id::uuid;
  exception when invalid_text_representation then
    return null;
  end;

  select jsonb_build_object(
    'id', e.id,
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
    'account_id', e.account_id,
    'type', e.type,
    'is_recurring', e.is_recurring
  ) into v_payload
  from public.expenses e
  where e.id = v_expense_id
    and e.deleted_at is null
    and (
      e.user_id = p_user_id
      or (e.user_id is null and exists (
        select 1 from public.user_contacts contact
        where contact.id = e.contact_id and contact.user_id = p_user_id
      ))
      or (
        e.household_id is not null
        and coalesce(e.privacy_scope::text, 'full') not in ('private', 'balances_only')
        and exists (
          select 1 from public.household_members membership
          where membership.household_id = e.household_id
            and membership.user_id = p_user_id
        )
      )
    );

  return v_payload;
end;
$$;

commit;
