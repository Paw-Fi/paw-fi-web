-- A former member's devices no longer receive the Space rows they recorded.
--
-- Direct table reads need a current membership since 20261224100000. The reads
-- that run with elevated rights did not check it for the caller's own rows, so
-- someone who left or was removed kept receiving their old Space entries, and
-- every later edit of them, through sync (B-45), and could still open their
-- recurring series there.
--
-- What changes: a Space row is returned only to a current member.
-- - mobile_sync_pull_v1 reports the caller's own row in a Space they left as
--   removed; mobile_sync_visible_expenses (the digest, the index and rows by
--   id) no longer lists it. Definitions from 20261212130000.
-- - get_mobile_delta_v1 and get_mobile_delta_v2 (the base of v3 to v6) report
--   it as deleted. Definitions from 20261212120000.
-- - recurring_read_template_v1 and list_recurring_series_summary_v1
--   (definitions from the baseline) and has_actionable_recurring_occurrences_v1
--   (from 20261210120000) need the membership for the caller's own series too.
--
-- A device drops its copy of a Space as soon as it learns that the caller left
-- it. One that learned it before this migration received the rows again, so a
-- removal note is recorded for each of them. Someone who joins again receives
-- everything: the sync reads a Space completely when the caller's Spaces change.
--
-- Unaffected: transfers, wallets, Pocket assignments and splits already need a
-- membership; pair balances with a Space the caller left
-- (households_get_former_space_balances_v1) read the tables themselves.
-- No transaction is changed. Rollback: re-create the functions from the
-- migrations named above; the removal notes are harmless and expire.
begin;

create or replace function public.mobile_sync_visible_expenses(p_user_id uuid)
returns table (id uuid, household_id uuid, sync_revision bigint)
language sql
stable
set search_path = ''
as $$
  select e.id, e.household_id, e.sync_revision
  from public.expenses e
  where e.user_id = p_user_id
    and (e.household_id is null or e.household_id in (
      select membership.household_id from public.household_members membership
      where membership.user_id = p_user_id
    ))
    and e.deleted_at is null
  union all
  select e.id, e.household_id, e.sync_revision
  from public.expenses e
  where e.contact_id in (
      select contact.id from public.user_contacts contact
      where contact.user_id = p_user_id
    )
    and e.user_id is null
    and (e.household_id is null or e.household_id in (
      select membership.household_id from public.household_members membership
      where membership.user_id = p_user_id
    ))
    and e.deleted_at is null
  union all
  select e.id, e.household_id, e.sync_revision
  from public.expenses e
  where e.household_id in (
      select membership.household_id from public.household_members membership
      where membership.user_id = p_user_id
    )
    and e.user_id is distinct from p_user_id
    and not (e.user_id is null and exists (
      select 1 from public.user_contacts contact
      where contact.id = e.contact_id and contact.user_id = p_user_id
    ))
    and e.deleted_at is null
    and coalesce(e.privacy_scope::text, '') = 'full';
$$;

create or replace function public.mobile_sync_pull_v1(
  p_user_id uuid,
  p_cursor bigint default 0,
  p_after_revision bigint default null,
  p_after_id uuid default null,
  p_limit integer default 500,
  p_verify boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
  -- The first page starts at the cursor itself; later pages continue after
  -- the last record of the page before.
  v_from_revision bigint := coalesce(p_after_revision, p_cursor, 0);
  v_from_id uuid := case
    when p_after_revision is null then '00000000-0000-0000-0000-000000000000'::uuid
    else coalesce(p_after_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
  end;
  v_contact_ids uuid[];
  v_household_ids uuid[];
  v_pruned_through bigint;
  v_payload jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile sync access' using errcode = '42501';
  end if;

  -- A device that already holds records (a cursor above zero, or a first
  -- sync that is resuming) needs every removal at or after its cursor. When
  -- some of those notes were pruned, nothing in this reply could be trusted
  -- to be complete: tell it to recover.
  select retention.pruned_through_revision into v_pruned_through
  from public.mobile_sync_retention retention
  where retention.id;
  if v_pruned_through is not null
    and (coalesce(p_cursor, 0) > 0 or p_after_revision is not null)
    and coalesce(p_cursor, 0) <= v_pruned_through then
    return jsonb_build_object(
      'resync', true,
      'horizon', pg_snapshot_xmin(pg_current_snapshot())::text::bigint,
      'epoch', public.mobile_sync_epoch()
    );
  end if;

  select coalesce(array_agg(contact.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts contact
  where contact.user_id = p_user_id;

  select coalesce(array_agg(membership.household_id order by membership.household_id), '{}'::uuid[])
  into v_household_ids
  from public.household_members membership
  where membership.user_id = p_user_id;

  with own_expenses as (
    -- The caller's own row in a Space they have left is reported as removed.
    select 'expense'::text as kind, e.id, e.sync_revision,
      (
        e.deleted_at is not null
        or (e.household_id is not null and e.household_id <> all (v_household_ids))
      ) as removed
    from public.expenses e
    where e.user_id = p_user_id
      and (e.sync_revision, e.id) > (v_from_revision, v_from_id)
    order by e.sync_revision, e.id
    limit v_limit + 1
  ), contact_expenses as (
    select 'expense'::text as kind, found.id, found.sync_revision, found.removed
    from unnest(v_contact_ids) as contact(id)
    cross join lateral (
      select e.id, e.sync_revision,
        (
          e.deleted_at is not null
          or (e.household_id is not null and e.household_id <> all (v_household_ids))
        ) as removed
      from public.expenses e
      where e.contact_id = contact.id
        and e.user_id is null
        and (e.sync_revision, e.id) > (v_from_revision, v_from_id)
      order by e.sync_revision, e.id
      limit v_limit + 1
    ) found
  ), shared_expenses as (
    -- Another member's restricted row is reported as removed, so a device
    -- never keeps a copy.
    select 'expense'::text as kind, found.id, found.sync_revision, found.removed
    from unnest(v_household_ids) as household(id)
    cross join lateral (
      select e.id, e.sync_revision,
        (
          e.deleted_at is not null
          or coalesce(e.privacy_scope::text, '') <> 'full'
        ) as removed
      from public.expenses e
      where e.household_id = household.id
        and e.user_id is distinct from p_user_id
        and not (
          e.user_id is null
          and e.contact_id is not null
          and e.contact_id = any (v_contact_ids)
        )
        and (e.sync_revision, e.id) > (v_from_revision, v_from_id)
      order by e.sync_revision, e.id
      limit v_limit + 1
    ) found
  ), own_exits as (
    select 'expense_exit'::text as kind, tombstone.id, tombstone.sync_revision, true as removed
    from public.expense_sync_tombstones tombstone
    where tombstone.user_id = p_user_id
      and (tombstone.sync_revision, tombstone.id) > (v_from_revision, v_from_id)
    order by tombstone.sync_revision, tombstone.id
    limit v_limit + 1
  ), shared_exits as (
    select 'expense_exit'::text as kind, found.id, found.sync_revision, true as removed
    from unnest(v_household_ids) as household(id)
    cross join lateral (
      select tombstone.id, tombstone.sync_revision
      from public.expense_sync_tombstones tombstone
      where tombstone.household_id = household.id
        and (tombstone.sync_revision, tombstone.id) > (v_from_revision, v_from_id)
      order by tombstone.sync_revision, tombstone.id
      limit v_limit + 1
    ) found
  ), own_transfers as (
    select 'transfer'::text as kind, transfer.id, transfer.sync_revision, false as removed
    from public.account_transfers transfer
    where transfer.household_id is null
      and transfer.created_by_user_id = p_user_id
      and (transfer.sync_revision, transfer.id) > (v_from_revision, v_from_id)
    order by transfer.sync_revision, transfer.id
    limit v_limit + 1
  ), shared_transfers as (
    select 'transfer'::text as kind, found.id, found.sync_revision, false as removed
    from unnest(v_household_ids) as household(id)
    cross join lateral (
      select transfer.id, transfer.sync_revision
      from public.account_transfers transfer
      where transfer.household_id = household.id
        and (transfer.sync_revision, transfer.id) > (v_from_revision, v_from_id)
      order by transfer.sync_revision, transfer.id
      limit v_limit + 1
    ) found
  ), own_transfer_exits as (
    select 'transfer_exit'::text as kind, tombstone.id, tombstone.sync_revision, true as removed
    from public.account_transfer_sync_tombstones tombstone
    where tombstone.household_id is null
      and tombstone.created_by_user_id = p_user_id
      and (tombstone.sync_revision, tombstone.id) > (v_from_revision, v_from_id)
    order by tombstone.sync_revision, tombstone.id
    limit v_limit + 1
  ), shared_transfer_exits as (
    select 'transfer_exit'::text as kind, found.id, found.sync_revision, true as removed
    from unnest(v_household_ids) as household(id)
    cross join lateral (
      select tombstone.id, tombstone.sync_revision
      from public.account_transfer_sync_tombstones tombstone
      where tombstone.household_id = household.id
        and (tombstone.sync_revision, tombstone.id) > (v_from_revision, v_from_id)
      order by tombstone.sync_revision, tombstone.id
      limit v_limit + 1
    ) found
  ), candidates as materialized (
    -- A record and the note that it left its old scope can share a revision
    -- and an id. The record sorts first, so a page boundary between the two
    -- can only drop the note, which the record supersedes anyway.
    select merged.kind, merged.id, merged.sync_revision, merged.removed
    from (
      select * from own_expenses
      union all select * from contact_expenses
      union all select * from shared_expenses
      union all select * from own_exits
      union all select * from shared_exits
      union all select * from own_transfers
      union all select * from shared_transfers
      union all select * from own_transfer_exits
      union all select * from shared_transfer_exits
    ) merged
    order by merged.sync_revision, merged.id, merged.kind
    limit v_limit + 1
  ), page as materialized (
    select * from candidates order by sync_revision, id, kind limit v_limit
  ), last_record as (
    select sync_revision, id from page order by sync_revision desc, id desc, kind desc limit 1
  ), has_more as (
    select exists(select 1 from candidates offset v_limit) as value
  )
  select jsonb_build_object(
    'horizon', pg_snapshot_xmin(pg_current_snapshot())::text::bigint,
    'epoch', public.mobile_sync_epoch(),
    'access', md5(
      coalesce((select string_agg(id::text, ',' order by id) from unnest(v_contact_ids) as c(id)), '')
      || '|' || array_to_string(v_household_ids, ',')
    ),
    'households', to_jsonb(v_household_ids),
    'transactions', coalesce((
      select jsonb_agg(
        public.mobile_sync_transaction_json(e, p_user_id)
        order by page.sync_revision, page.id
      )
      from page
      join public.expenses e on e.id = page.id
      where page.kind = 'expense' and not page.removed
    ), '[]'::jsonb),
    'removedTransactionIds', coalesce((
      select jsonb_agg(distinct page.id)
      from page
      where (page.kind = 'expense' and page.removed)
        or (page.kind = 'expense_exit' and not exists (
          -- The row left one scope but the caller still sees it in another.
          select 1 from public.expenses e
          where e.id = page.id
            and e.deleted_at is null
            and (e.household_id is null or e.household_id = any (v_household_ids))
            and (
              e.user_id = p_user_id
              or (e.user_id is null and e.contact_id = any (v_contact_ids))
              or (
                e.household_id = any (v_household_ids)
                and coalesce(e.privacy_scope::text, '') = 'full'
              )
            )
        ))
    ), '[]'::jsonb),
    'transfers', coalesce((
      select jsonb_agg(entry.value order by page.sync_revision, page.id, entry.value ->> 'id')
      from page
      join public.account_transfers transfer on transfer.id = page.id
      cross join lateral jsonb_array_elements(public.mobile_sync_transfer_json(transfer)) as entry(value)
      where page.kind = 'transfer'
    ), '[]'::jsonb),
    'removedTransferIds', coalesce((
      select jsonb_agg(distinct page.id)
      from page
      where page.kind = 'transfer_exit'
        and not exists (
          -- The transfer left one scope but the caller still sees it.
          select 1 from public.account_transfers transfer
          where transfer.id = page.id
            and (
              (transfer.household_id is null and transfer.created_by_user_id = p_user_id)
              or transfer.household_id = any (v_household_ids)
            )
        )
    ), '[]'::jsonb),
    'hasMore', (select value from has_more),
    'next', (
      select jsonb_build_object('revision', sync_revision, 'id', id)
      from last_record
      where (select value from has_more)
    ),
    -- Asked for on the last page only: everything the caller may hold, per
    -- Space (null is Personal), in the very snapshot this page was read in.
    'manifest', case when p_verify and not (select value from has_more) then
      jsonb_build_object(
        'transactions', coalesce((
          select jsonb_agg(jsonb_build_object(
            'householdId', scope.household_id,
            'count', scope.row_count,
            'idChecksum', scope.id_checksum,
            'revisionChecksum', scope.revision_checksum
          ) order by scope.household_id nulls first)
          from (
            select visible.household_id,
              count(*) as row_count,
              sum(('x' || left(visible.id::text, 8))::bit(32)::bigint) as id_checksum,
              sum(visible.sync_revision % 2147483647) as revision_checksum
            from public.mobile_sync_visible_expenses(p_user_id) visible
            group by visible.household_id
          ) scope
        ), '[]'::jsonb),
        'transfers', coalesce((
          select jsonb_agg(jsonb_build_object(
            'householdId', scope.household_id,
            'count', scope.row_count,
            'idChecksum', scope.id_checksum,
            'revisionChecksum', scope.revision_checksum
          ) order by scope.household_id nulls first)
          from (
            select visible.household_id,
              count(*) as row_count,
              sum(('x' || left(visible.id::text, 8))::bit(32)::bigint) as id_checksum,
              sum(visible.sync_revision % 2147483647) as revision_checksum
            from public.mobile_sync_visible_transfers(p_user_id) visible
            group by visible.household_id
          ) scope
        ), '[]'::jsonb)
      )
    end
  ) into v_payload;

  return v_payload;
end;
$$;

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
      CASE
        WHEN e.household_id IS NOT NULL
          AND e.household_id NOT IN (SELECT household_id FROM visible_households)
        THEN COALESCE(e.deleted_at, e.updated_at, e.created_at)
        ELSE e.deleted_at
      END AS deleted_at,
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
      CASE
        WHEN e.household_id IS NOT NULL
          AND e.household_id NOT IN (SELECT household_id FROM visible_households)
        THEN COALESCE(e.deleted_at, e.updated_at, e.created_at)
        ELSE e.deleted_at
      END AS deleted_at,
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
          AND coalesce(e.privacy_scope::TEXT, '') <> 'full'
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
      CASE
        WHEN e.household_id IS NOT NULL
          AND e.household_id NOT IN (SELECT household_id FROM visible_households)
        THEN COALESCE(e.deleted_at, e.updated_at, e.created_at)
        ELSE e.deleted_at
      END AS deleted_at,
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
      CASE
        WHEN e.household_id IS NOT NULL
          AND e.household_id NOT IN (SELECT household_id FROM visible_households)
        THEN COALESCE(e.deleted_at, e.updated_at, e.created_at)
        ELSE e.deleted_at
      END AS deleted_at,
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
          AND coalesce(e.privacy_scope::TEXT, '') <> 'full'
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

CREATE OR REPLACE FUNCTION public.recurring_read_template_v1(p_actor_user_id uuid, p_recurring_id uuid) RETURNS public.expenses
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_template public.expenses%rowtype;
begin
  if coalesce(
    nullif(auth.jwt() ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), '')
  ) <> 'service_role' then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_actor_user_id is null or p_recurring_id is null then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;

  select template.* into v_template
  from public.expenses template
  where template.id = p_recurring_id
    and template.is_recurring is true
    and template.recurrence_rule is not null
    and template.deleted_at is null
    and template.provider is null
    and template.bank_account_id is null;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;

  if v_template.user_id = p_actor_user_id
    and (v_template.household_id is null
      or public.is_member_of_household(v_template.household_id, p_actor_user_id)) then
    return v_template;
  end if;
  if v_template.household_id is not null
    and v_template.privacy_scope::text = 'full'
    and public.is_member_of_household(v_template.household_id, p_actor_user_id) then
    return v_template;
  end if;

  raise exception 'OCCURRENCE_UNAUTHORIZED';
end;
$$;

CREATE OR REPLACE FUNCTION public.list_recurring_series_summary_v1(p_actor_user_id uuid, p_household_id uuid DEFAULT NULL::uuid, p_currencies text[] DEFAULT NULL::text[], p_after_next_occurrence_date date DEFAULT NULL::date, p_after_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
begin
  if coalesce(
    nullif(auth.jwt() ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), '')
  ) <> 'service_role' then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_actor_user_id is null
    or ((p_after_next_occurrence_date is null) <> (p_after_id is null)) then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;

  return (
    with visible_templates as (
      select template.*
      from public.expenses template
      where template.is_recurring is true
        and template.recurrence_rule is not null
        and template.deleted_at is null
        and template.provider is null
        and template.bank_account_id is null
        and (
          p_currencies is null
          or cardinality(p_currencies) = 0
          or upper(template.currency) = any (
            select upper(currency) from unnest(p_currencies) currency
          )
        )
        and (
          (p_household_id is null
            and template.household_id is null
            and template.user_id = p_actor_user_id)
          or
          (p_household_id is not null
            and template.household_id = p_household_id
            and public.is_member_of_household(p_household_id, p_actor_user_id)
            and (template.user_id = p_actor_user_id
              or template.privacy_scope::text = 'full'))
        )
    ), summaries as (
      select
        template.id,
        coalesce(schedule.next_occurrence_date, date '9999-12-31') as sort_date,
        jsonb_build_object(
          'id', template.id,
          'user_id', template.user_id,
          'date', template.date,
          'category', template.category,
          'raw_text', template.raw_text,
          'merchant', template.merchant,
          'source', template.source,
          'amount_cents', template.amount_cents,
          'currency', upper(template.currency),
          'owner_type', template.owner_type,
          'privacy_scope', template.privacy_scope,
          'household_id', template.household_id,
          'split_group_id', template.split_group_id,
          'account_id', template.account_id,
          'is_recurring', true,
          'recurrence_rule', template.recurrence_rule,
          'type', template.type,
          'created_at', template.created_at,
          'updated_at', template.updated_at,
          'analytics_class', template.analytics_class,
          'analytics_is_final', template.analytics_is_final,
          'analytics_spending_multiplier', template.analytics_spending_multiplier,
          'analytics_counts_toward_income', template.analytics_counts_toward_income,
          'next_occurrence_date', schedule.next_occurrence_date,
          'latest_actionable_occurrence_date', schedule.latest_actionable_occurrence_date,
          'actionable_count', schedule.actionable_count,
          'current_month_confirmed_amount_delta_cents',
            current_month_confirmation.amount_delta_cents
        ) as payload
      from visible_templates template
      cross join lateral (
        select
          public.recurring_user_wall_now_v1(p_actor_user_id)::date as current_date,
          date_trunc(
            'month',
            public.recurring_user_wall_now_v1(p_actor_user_id)
          )::date as month_start
      ) current_month
      cross join lateral (
        select
          public.recurring_next_available_occurrence_v1(
            template.id,
            template.recurrence_rule,
            current_month.current_date
          ) as next_occurrence_date,
          public.recurring_latest_actionable_occurrence_v1(
            p_actor_user_id,
            template.id,
            template.recurrence_rule
          ) as latest_actionable_occurrence_date,
          public.recurring_actionable_occurrence_count_v1(
            p_actor_user_id,
            template.id,
            template.recurrence_rule
          ) as actionable_count
      ) schedule
      cross join lateral (
        select coalesce(
          sum(occurrence.amount_cents - template.amount_cents),
          0
        )::bigint as amount_delta_cents
        from public.recurring_occurrences occurrence
        where occurrence.recurring_id = template.id
          and occurrence.status = 'confirmed'
          and occurrence.scheduled_occurrence_date >= current_month.month_start
          and occurrence.scheduled_occurrence_date <
            (current_month.month_start + interval '1 month')::date
      ) current_month_confirmation
    ), page as (
      select summary.*
      from summaries summary
      where p_after_next_occurrence_date is null
        or (summary.sort_date, summary.id) > (
          p_after_next_occurrence_date,
          p_after_id
        )
      order by summary.sort_date, summary.id
      limit v_limit + 1
    ), visible_page as (
      select page.*
      from page
      order by page.sort_date, page.id
      limit v_limit
    ), last_visible as (
      select visible.sort_date, visible.id
      from visible_page visible
      order by visible.sort_date desc, visible.id desc
      limit 1
    )
    select jsonb_build_object(
      'items', coalesce((
        select jsonb_agg(visible.payload order by visible.sort_date, visible.id)
        from visible_page visible
      ), '[]'::jsonb),
      'has_more', (select count(*) > v_limit from page),
      'next_cursor', case
        when (select count(*) > v_limit from page) then (
          select jsonb_build_object(
            'next_occurrence_date', last_visible.sort_date,
            'id', last_visible.id
          )
          from last_visible
        )
        else null
      end
    )
  );
end;
$$;

CREATE OR REPLACE FUNCTION public.has_actionable_recurring_occurrences_v1(
  p_actor_user_id uuid,
  p_household_id uuid default null,
  p_currencies text[] default null,
  p_include_reminders boolean default true
) returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if coalesce(
    nullif(auth.jwt() ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), '')
  ) <> 'service_role' then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if p_actor_user_id is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;

  return exists (
    select 1
    from public.expenses template
    where template.is_recurring is true
      and template.recurrence_rule is not null
      and template.deleted_at is null
      and template.provider is null
      and template.bank_account_id is null
      and (p_include_reminders is not false
        or template.recurrence_rule -> 'is_reminder' is distinct from 'true'::jsonb)
      and (
        p_currencies is null
        or cardinality(p_currencies) = 0
        or upper(template.currency) = any (
          select upper(currency) from unnest(p_currencies) currency
        )
      )
      and (
        (p_household_id is null
          and template.household_id is null
          and template.user_id = p_actor_user_id)
        or
        (p_household_id is not null
          and template.household_id = p_household_id
          and public.is_member_of_household(p_household_id, p_actor_user_id)
          and (template.user_id = p_actor_user_id
            or template.privacy_scope::text = 'full'))
      )
      and public.recurring_actionable_occurrence_count_v1(
        p_actor_user_id,
        template.id,
        template.recurrence_rule
      ) > 0
  );
end;
$$;

-- Rows that former members' devices may still hold.
insert into public.expense_sync_tombstones (id, user_id, sync_revision)
select expense.id, owner.id, pg_current_xact_id()::text::bigint
from public.expenses expense
left join public.user_contacts contact
  on contact.id = expense.contact_id and expense.user_id is null
join auth.users owner on owner.id = coalesce(expense.user_id, contact.user_id)
where expense.household_id is not null
  and expense.deleted_at is null
  and not exists (
    select 1 from public.household_members member
    where member.household_id = expense.household_id and member.user_id = owner.id
  );

commit;
