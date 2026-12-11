-- Online prebuild for 20261211130000_mobile_sync_revisions.sql.
--
-- The indexes need the sync_revision columns, which the migration adds. For an
-- online rollout run this file BEFORE the migration: it adds the columns the
-- same way (a catalog change, no table rewrite) and builds the indexes without
-- blocking writes. The migration then finds columns and indexes in place.
--
-- Run each statement on its own, outside a transaction. A concurrent build
-- that is interrupted leaves an INVALID index behind: check with the last
-- query, drop any invalid index and build it again.

alter table public.expenses
  add column if not exists sync_revision bigint not null default 0;
alter table public.account_transfers
  add column if not exists sync_revision bigint not null default 0;
alter table public.account_transfer_sync_tombstones
  add column if not exists sync_revision bigint not null default 0;

create index concurrently if not exists expenses_sync_user_idx
  on public.expenses (user_id, sync_revision, id)
  where user_id is not null;
create index concurrently if not exists expenses_sync_contact_idx
  on public.expenses (contact_id, sync_revision, id)
  where contact_id is not null;
create index concurrently if not exists expenses_sync_household_idx
  on public.expenses (household_id, sync_revision, id)
  where household_id is not null;
create index concurrently if not exists account_transfers_sync_personal_idx
  on public.account_transfers (created_by_user_id, sync_revision, id)
  where household_id is null;
create index concurrently if not exists account_transfers_sync_household_idx
  on public.account_transfers (household_id, sync_revision, id)
  where household_id is not null;
create index concurrently if not exists account_transfer_tombstones_sync_personal_idx
  on public.account_transfer_sync_tombstones (created_by_user_id, sync_revision, id)
  where household_id is null;
create index concurrently if not exists account_transfer_tombstones_sync_household_idx
  on public.account_transfer_sync_tombstones (household_id, sync_revision, id)
  where household_id is not null;

select index_class.relname as index_name, index_meta.indisvalid as is_valid
from pg_index index_meta
join pg_class index_class on index_class.oid = index_meta.indexrelid
where index_class.relname like '%\_sync\_%idx' escape '\'
order by 1;
