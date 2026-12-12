-- Mobile transaction sync by server revision.
--
-- The previous delta ordered changes by a timestamp that writers set
-- themselves. A change committed after a device had already read past its
-- timestamp was never delivered, a hard-deleted row left no trace, and a row
-- that left a Space (moved, or its owner changed) stayed on the devices of
-- the Space it left. Nothing let a device prove its copy was complete.
--
-- This migration gives every transaction and transfer a revision assigned by
-- the database on each write, records rows that disappear from a scope, and
-- adds three reads:
--
--   mobile_sync_pull_v1    changes since a cursor, the caller's Spaces, and on
--                          request a digest of everything the caller may hold
--   mobile_sync_index_v1   id and revision of every record in one Space
--   mobile_sync_rows_v1    records by id
--
-- How the cursor stays correct. Every write stamps the row with the id of
-- the database transaction that wrote it (pg_current_xact_id), raised to the
-- row's previous revision plus one when that is higher, so a row's revision
-- only ever grows. A pull reads one snapshot and reports its horizon: the
-- snapshot's xmin, the oldest transaction id still in progress. Ids are
-- handed out in increasing order, so:
--   * a transaction id below the horizon belongs to a transaction that had
--     finished when the snapshot was taken: its writes are visible to the
--     pull (or were rolled back and never happened);
--   * a transaction still in progress has an id at or above the horizon, and
--     so does every transaction that starts later.
-- The device applies every visible change at or after its cursor and then
-- moves the cursor to the horizon of the pull's first page, never further.
-- A write that commits late, in any order relative to other writes, carries a
-- revision at or above that horizon and is returned by the next pull.
-- Allocation order does not have to match commit order; nothing depends on
-- clocks or on how long a transaction runs. A long-running transaction only
-- holds the horizon back, so pulls repeat changes instead of missing them.
--
-- Removal notes are kept for 90 days. A device whose cursor is older than the
-- newest note pruned is told to recover (`resync`) instead of being given an
-- incomplete set of changes.
--
-- Two values in every reply tell a device that what it may hold changed
-- without any row changing: `access` (the caller's Spaces and linked
-- contacts) and `epoch` (raise mobile_sync_epoch() to make every device drop
-- its copies of other members' rows and read everything again).
--
-- Adding the columns is a catalog change (constant default, no table
-- rewrite). Standard index builds block writes until this migration commits;
-- for an online rollout prebuild them CONCURRENTLY with
-- supabase/scripts/mobile_sync_prebuild_indexes.sql first.
begin;

-- 1. Revisions ---------------------------------------------------------------

alter table public.expenses
  add column if not exists sync_revision bigint not null default 0;
alter table public.account_transfers
  add column if not exists sync_revision bigint not null default 0;
alter table public.account_transfer_sync_tombstones
  add column if not exists sync_revision bigint not null default 0;

create or replace function public.mobile_sync_stamp_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Never below the writing transaction, and never below what this row
  -- carried before: a device can tell an older copy of a row from a newer one.
  new.sync_revision := greatest(
    pg_current_xact_id()::text::bigint,
    case when tg_op = 'UPDATE' then old.sync_revision + 1 else 0 end
  );
  return new;
end;
$$;

revoke all on function public.mobile_sync_stamp_revision()
  from public, anon, authenticated;

drop trigger if exists mobile_sync_stamp_revision on public.expenses;
create trigger mobile_sync_stamp_revision
before insert or update on public.expenses
for each row execute function public.mobile_sync_stamp_revision();

drop trigger if exists mobile_sync_stamp_revision on public.account_transfers;
create trigger mobile_sync_stamp_revision
before insert or update on public.account_transfers
for each row execute function public.mobile_sync_stamp_revision();

drop trigger if exists mobile_sync_stamp_revision
  on public.account_transfer_sync_tombstones;
create trigger mobile_sync_stamp_revision
before insert or update on public.account_transfer_sync_tombstones
for each row execute function public.mobile_sync_stamp_revision();

-- 2. Rows that leave a scope ---------------------------------------------------
-- A soft delete is an update and travels as one. These are the cases that
-- leave no row behind for the people who could see it: a hard delete, and a
-- row that moves to another Space or another owner.

create table if not exists public.expense_sync_tombstones (
  seq bigint generated always as identity primary key,
  id uuid not null,
  user_id uuid,
  household_id uuid,
  sync_revision bigint not null,
  recorded_at timestamptz not null default now()
);
alter table public.expense_sync_tombstones enable row level security;
revoke all on table public.expense_sync_tombstones
  from public, anon, authenticated;

create or replace function public.record_expense_sync_scope_exit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := coalesce(old.user_id, (
    select contact.user_id from public.user_contacts contact
    where contact.id = old.contact_id
  ));
  v_household uuid := old.household_id;
begin
  -- A deleted account or Space has no devices left to tell. The other side
  -- still does: when a member's account is deleted, the rest of the Space
  -- must drop that member's rows.
  if v_owner is not null
    and not exists (select 1 from auth.users where id = v_owner) then
    v_owner := null;
  end if;
  if v_household is not null
    and not exists (select 1 from public.households where id = v_household) then
    v_household := null;
  end if;
  if v_owner is null and v_household is null then
    return null;
  end if;
  insert into public.expense_sync_tombstones (id, user_id, household_id, sync_revision)
  values (old.id, v_owner, v_household, pg_current_xact_id()::text::bigint);
  return null;
end;
$$;

revoke all on function public.record_expense_sync_scope_exit()
  from public, anon, authenticated;

-- Transfer removal notes referenced the creating account with a cascading
-- foreign key, and skipped the note when that account was already gone.
-- Deleting an account first deletes its transfers (writing notes) and then
-- the account, which erased the very notes other members of a Shared Space
-- needed. A note now outlives the account it names.
alter table public.account_transfer_sync_tombstones
  drop constraint if exists account_transfer_sync_tombstones_created_by_user_id_fkey;
alter table public.account_transfer_sync_tombstones
  alter column created_by_user_id drop not null;

-- One note per transfer id was kept and overwritten on conflict, so a
-- transfer that left one scope and then another kept only the last note: a
-- device that had not pulled in between never learned it lost the transfer.
-- Notes are now appended, like expense notes.
alter table public.account_transfer_sync_tombstones
  drop constraint if exists account_transfer_sync_tombstones_pkey;
alter table public.account_transfer_sync_tombstones
  add column if not exists seq bigint generated always as identity;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.account_transfer_sync_tombstones'::regclass
      and contype = 'p'
  ) then
    alter table public.account_transfer_sync_tombstones add primary key (seq);
  end if;
end;
$$;
create index if not exists account_transfer_sync_tombstones_id_idx
  on public.account_transfer_sync_tombstones (id);

create or replace function public.record_account_transfer_sync_delete()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_owner uuid := old.created_by_user_id;
  v_household uuid := old.household_id;
begin
  if v_owner is not null
    and not exists (select 1 from auth.users where id = v_owner) then
    v_owner := null;
  end if;
  if v_household is not null
    and not exists (select 1 from public.households where id = v_household) then
    v_household := null;
  end if;
  -- A Personal transfer of a deleted account has nobody left to tell.
  if v_household is null and v_owner is null then
    return old;
  end if;
  insert into public.account_transfer_sync_tombstones
    (id, created_by_user_id, household_id)
  values (old.id, v_owner, v_household);
  return old;
end;
$$;

revoke all on function public.record_account_transfer_sync_delete()
  from public, anon, authenticated;

-- A transfer that moves to another Space or creator leaves the old one, like
-- a deleted transfer. No code path does this today; the sync does not depend
-- on that staying true.
drop trigger if exists account_transfer_sync_scope_change on public.account_transfers;
create trigger account_transfer_sync_scope_change
after update of household_id, created_by_user_id on public.account_transfers
for each row
when (
  old.household_id is distinct from new.household_id
  or old.created_by_user_id is distinct from new.created_by_user_id
)
execute function public.record_account_transfer_sync_delete();

drop trigger if exists mobile_sync_record_delete on public.expenses;
create trigger mobile_sync_record_delete
after delete on public.expenses
for each row execute function public.record_expense_sync_scope_exit();

drop trigger if exists mobile_sync_record_scope_change on public.expenses;
create trigger mobile_sync_record_scope_change
after update of user_id, contact_id, household_id on public.expenses
for each row
when (
  old.user_id is distinct from new.user_id
  or old.contact_id is distinct from new.contact_id
  or old.household_id is distinct from new.household_id
)
execute function public.record_expense_sync_scope_exit();

-- Notes are pruned after 90 days. The highest revision ever pruned is kept:
-- a device whose cursor is at or below it may have missed a removal, and the
-- pull tells it to recover instead of answering.
create table if not exists public.mobile_sync_retention (
  id boolean primary key default true check (id),
  pruned_through_revision bigint
);
insert into public.mobile_sync_retention (id) values (true)
on conflict (id) do nothing;
alter table public.mobile_sync_retention enable row level security;
revoke all on table public.mobile_sync_retention
  from public, anon, authenticated;

create or replace function public.prune_mobile_sync_tombstones(
  p_keep interval default interval '90 days'
) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_removed bigint := 0;
  v_highest bigint;
begin
  -- The watermark row is locked first, so a pull either sees the notes or the
  -- raised watermark, never neither.
  perform 1 from public.mobile_sync_retention where id for update;
  with expenses_pruned as (
    delete from public.expense_sync_tombstones
    where recorded_at < now() - p_keep
    returning sync_revision
  ), transfers_pruned as (
    delete from public.account_transfer_sync_tombstones
    where deleted_at < now() - p_keep
    returning sync_revision
  ), pruned as (
    select sync_revision from expenses_pruned
    union all
    select sync_revision from transfers_pruned
  )
  select count(*), max(sync_revision) into v_removed, v_highest from pruned;
  if v_highest is not null then
    update public.mobile_sync_retention
    set pruned_through_revision = greatest(coalesce(pruned_through_revision, v_highest), v_highest)
    where id;
  end if;
  return v_removed;
end;
$$;

revoke all on function public.prune_mobile_sync_tombstones(interval)
  from public, anon, authenticated;

select cron.schedule(
  'prune-mobile-sync-tombstones',
  '41 3 * * *',
  'select public.prune_mobile_sync_tombstones()'
);

-- 3. Indexes --------------------------------------------------------------------

create index if not exists expenses_sync_user_idx
  on public.expenses (user_id, sync_revision, id)
  where user_id is not null;
create index if not exists expenses_sync_contact_idx
  on public.expenses (contact_id, sync_revision, id)
  where contact_id is not null;
create index if not exists expenses_sync_household_idx
  on public.expenses (household_id, sync_revision, id)
  where household_id is not null;
create index if not exists expense_sync_tombstones_user_idx
  on public.expense_sync_tombstones (user_id, sync_revision, id)
  where user_id is not null;
create index if not exists expense_sync_tombstones_household_idx
  on public.expense_sync_tombstones (household_id, sync_revision, id)
  where household_id is not null;
create index if not exists expense_sync_tombstones_recorded_idx
  on public.expense_sync_tombstones (recorded_at);
create index if not exists account_transfers_sync_personal_idx
  on public.account_transfers (created_by_user_id, sync_revision, id)
  where household_id is null;
create index if not exists account_transfers_sync_household_idx
  on public.account_transfers (household_id, sync_revision, id)
  where household_id is not null;
create index if not exists account_transfer_tombstones_sync_personal_idx
  on public.account_transfer_sync_tombstones (created_by_user_id, sync_revision, id)
  where household_id is null;
create index if not exists account_transfer_tombstones_sync_household_idx
  on public.account_transfer_sync_tombstones (household_id, sync_revision, id)
  where household_id is not null;

-- 4. What a device may hold -------------------------------------------------------
-- The caller's own rows, rows without an owner that were saved through one of
-- the caller's contacts, and other members' rows in the caller's Spaces
-- unless their owner restricted them. A row that names an owner belongs to
-- that owner, whichever contact it was saved through.

create or replace function public.mobile_sync_visible_expenses(p_user_id uuid)
returns table (id uuid, household_id uuid, sync_revision bigint)
language sql
stable
set search_path = ''
as $$
  select e.id, e.household_id, e.sync_revision
  from public.expenses e
  where e.user_id = p_user_id
    and e.deleted_at is null
  union all
  select e.id, e.household_id, e.sync_revision
  from public.expenses e
  where e.contact_id in (
      select contact.id from public.user_contacts contact
      where contact.user_id = p_user_id
    )
    and e.user_id is null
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
    and coalesce(e.privacy_scope::text, 'full') not in ('private', 'balances_only');
$$;

revoke all on function public.mobile_sync_visible_expenses(uuid)
  from public, anon, authenticated;

create or replace function public.mobile_sync_visible_transfers(p_user_id uuid)
returns table (id uuid, household_id uuid, sync_revision bigint)
language sql
stable
set search_path = ''
as $$
  select transfer.id, transfer.household_id, transfer.sync_revision
  from public.account_transfers transfer
  where (transfer.household_id is null and transfer.created_by_user_id = p_user_id)
    or transfer.household_id in (
      select membership.household_id from public.household_members membership
      where membership.user_id = p_user_id
    );
$$;

revoke all on function public.mobile_sync_visible_transfers(uuid)
  from public, anon, authenticated;

-- 5. Record shapes ----------------------------------------------------------------
-- One transaction as the app stores it. A row saved through a contact names
-- that contact's account as its owner. The save key is the caller's only.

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
    'sync_revision', p_expense.sync_revision,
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

-- One transfer as the two rows the app stores: money out of one wallet and
-- into the other.
create or replace function public.mobile_sync_transfer_json(
  p_transfer public.account_transfers
) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', 'transfer:' || p_transfer.id::text || ':' || direction.value,
    'user_id', p_transfer.created_by_user_id,
    'household_id', p_transfer.household_id,
    'date', p_transfer.date,
    'time', p_transfer.time::text,
    'transfer_time', p_transfer.time::text,
    'amount_cents', abs(p_transfer.amount_cents),
    'currency', p_transfer.currency,
    'category', 'transfers',
    'created_at', p_transfer.created_at,
    'updated_at', p_transfer.updated_at,
    'raw_text', coalesce(nullif(btrim(p_transfer.note), ''), 'Transfer ' || direction.value),
    'account_id', account.id,
    'account_name', account.name,
    'account_icon', account.icon,
    'account_color', account.color,
    'type', case when direction.value = 'in' then 'income' else 'expense' end,
    'analytics_class', 'transfer_' || direction.value,
    'analytics_is_final', true,
    'analytics_spending_multiplier', 0,
    'analytics_counts_toward_income', false,
    'is_recurring', false,
    'sync_revision', p_transfer.sync_revision
  ) order by direction.value), '[]'::jsonb)
  from (values ('in'), ('out')) as direction(value)
  join public.accounts account on account.id = case
    when direction.value = 'in' then p_transfer.to_account_id
    else p_transfer.from_account_id
  end;
$$;

revoke all on function public.mobile_sync_transfer_json(public.account_transfers)
  from public, anon, authenticated;

-- 6. Pull --------------------------------------------------------------------------

-- Raising this makes every device discard its copies of other members' rows
-- and its derived caches, then read everything again from the start.
create or replace function public.mobile_sync_epoch()
returns integer
language sql
immutable
set search_path = ''
as $$ select 1 $$;

revoke all on function public.mobile_sync_epoch() from public, anon, authenticated;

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
    select 'expense'::text as kind, e.id, e.sync_revision,
      e.deleted_at is not null as removed
    from public.expenses e
    where e.user_id = p_user_id
      and (e.sync_revision, e.id) > (v_from_revision, v_from_id)
    order by e.sync_revision, e.id
    limit v_limit + 1
  ), contact_expenses as (
    select 'expense'::text as kind, found.id, found.sync_revision, found.removed
    from unnest(v_contact_ids) as contact(id)
    cross join lateral (
      select e.id, e.sync_revision, e.deleted_at is not null as removed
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
          or coalesce(e.privacy_scope::text, 'full') in ('private', 'balances_only')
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
            and (
              e.user_id = p_user_id
              or (e.user_id is null and e.contact_id = any (v_contact_ids))
              or (
                e.household_id = any (v_household_ids)
                and coalesce(e.privacy_scope::text, 'full') not in ('private', 'balances_only')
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

revoke all on function public.mobile_sync_pull_v1(uuid, bigint, bigint, uuid, integer, boolean)
  from public, anon;
grant execute on function public.mobile_sync_pull_v1(uuid, bigint, bigint, uuid, integer, boolean)
  to authenticated;

-- 7. Repair reads --------------------------------------------------------------------
-- The id and revision of every record in one Space, in id order. p_kind is
-- 'transactions' or 'transfers'.

create or replace function public.mobile_sync_index_v1(
  p_user_id uuid,
  p_kind text default 'transactions',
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
  v_entries jsonb;
  v_count integer;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile sync access' using errcode = '42501';
  end if;
  if p_kind not in ('transactions', 'transfers') then
    raise exception 'Unknown mobile sync kind' using errcode = '22023';
  end if;

  select
    coalesce(jsonb_agg(jsonb_build_array(found.id, found.sync_revision)
      order by found.id) filter (where found.position <= v_limit), '[]'::jsonb),
    count(*)
  into v_entries, v_count
  from (
    select visible.id, visible.sync_revision,
      row_number() over (order by visible.id) as position
    from (
      select * from public.mobile_sync_visible_expenses(p_user_id)
      where p_kind = 'transactions'
      union all
      select * from public.mobile_sync_visible_transfers(p_user_id)
      where p_kind = 'transfers'
    ) visible
    where visible.household_id is not distinct from p_household_id
      and (p_after_id is null or visible.id > p_after_id)
    order by visible.id
    limit v_limit + 1
  ) found;

  return jsonb_build_object('entries', v_entries, 'hasMore', v_count > v_limit);
end;
$$;

revoke all on function public.mobile_sync_index_v1(uuid, text, uuid, uuid, integer)
  from public, anon;
grant execute on function public.mobile_sync_index_v1(uuid, text, uuid, uuid, integer)
  to authenticated;

-- Records by id, limited to what the caller may hold.
create or replace function public.mobile_sync_rows_v1(
  p_user_id uuid,
  p_kind text,
  p_ids uuid[]
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ids uuid[] := coalesce(p_ids, '{}'::uuid[]);
  v_rows jsonb;
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized mobile sync access' using errcode = '42501';
  end if;
  if coalesce(array_length(v_ids, 1), 0) > 1000 then
    raise exception 'Too many record ids' using errcode = '22023';
  end if;

  if p_kind = 'transactions' then
    select coalesce(jsonb_agg(
      public.mobile_sync_transaction_json(e, p_user_id) order by e.id
    ), '[]'::jsonb) into v_rows
    from public.mobile_sync_visible_expenses(p_user_id) visible
    join public.expenses e on e.id = visible.id
    where visible.id = any (v_ids);
  elsif p_kind = 'transfers' then
    select coalesce(jsonb_agg(entry.value order by transfer.id, entry.value ->> 'id'), '[]'::jsonb)
    into v_rows
    from public.mobile_sync_visible_transfers(p_user_id) visible
    join public.account_transfers transfer on transfer.id = visible.id
    cross join lateral jsonb_array_elements(public.mobile_sync_transfer_json(transfer)) as entry(value)
    where visible.id = any (v_ids);
  else
    raise exception 'Unknown mobile sync kind' using errcode = '22023';
  end if;

  return jsonb_build_object('rows', v_rows);
end;
$$;

revoke all on function public.mobile_sync_rows_v1(uuid, text, uuid[])
  from public, anon;
grant execute on function public.mobile_sync_rows_v1(uuid, text, uuid[])
  to authenticated;

notify pgrst, 'reload schema';

commit;
