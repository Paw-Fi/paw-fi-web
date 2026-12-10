-- Online prebuild for migration 20261211130000_mobile_sync_v7.sql.
--
-- Run each statement on its own, outside a transaction, before applying the
-- migration. CREATE INDEX CONCURRENTLY does not block writes to
-- public.expenses; the migration's CREATE INDEX IF NOT EXISTS then finds the
-- indexes in place and returns immediately.
--
-- A concurrent build that is interrupted leaves an INVALID index behind. Check
-- with the last query; drop any invalid index and build it again.

create index concurrently if not exists expenses_mobile_sync_user_changed_idx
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

create index concurrently if not exists expenses_mobile_sync_contact_changed_idx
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

create index concurrently if not exists expenses_mobile_sync_household_changed_idx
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

select index_class.relname as index_name, index_meta.indisvalid as is_valid
from pg_index index_meta
join pg_class index_class on index_class.oid = index_meta.indexrelid
where index_class.relname in (
  'expenses_mobile_sync_user_changed_idx',
  'expenses_mobile_sync_contact_changed_idx',
  'expenses_mobile_sync_household_changed_idx'
);
