-- READ-ONLY. Checks for the coordinated mobile read release. Run with psql
-- against production (or a restored copy) before and after the backend
-- steps; every statement only reads. Expected results are in the comments.
-- Checks 9-11 read objects the release push creates: before it they fail, and
-- psql then skips the rest of the transaction. That is expected.
begin;
set transaction read only;

\echo '--- 1. Which release migrations are already applied (expect none before the release push)'
select version, name
from supabase_migrations.schema_migrations
where version >= '20261201000000'
order by version;

\echo '--- 2. Other recent migrations the release sits on (must all be applied first)'
select v.version,
  exists (select 1 from supabase_migrations.schema_migrations m where m.version = v.version) as applied
from (values
  ('20261210120000'), ('20261210130000'),
  ('20261211100000'), ('20261211101000'), ('20261211102000'), ('20261212090000')
) as v(version)
order by 1;

\echo '--- 3. Shared-Space rows with no privacy scope (expect 0). The release hides them from other members, as the row policy already does.'
select count(*) as shared_rows_without_privacy_scope
from public.expenses
where household_id is not null and privacy_scope is null and deleted_at is null;

\echo '--- 4. Rows saved through a contact with no owner (normalized by 20261212121000_normalize_contact_owned_expenses)'
select (c.user_id is not null) as contact_linked, count(*) as rows
from public.expenses e
left join public.user_contacts c on c.id = e.contact_id
where e.user_id is null
group by 1;

\echo '--- 5. Split groups whose parent is restricted (affected by the settlement privacy rule)'
select coalesce(e.privacy_scope::text, 'null') as parent_privacy, count(*) as split_groups
from public.expense_split_groups g
join public.expenses e on e.id = g.expense_id
group by 1
order by 1;

\echo '--- 6. Indexes the cleanup migration drops: scans since statistics reset (expect only the old delta and month-over-month reads to have used them)'
select s.indexrelname, s.idx_scan, s.last_idx_scan, pg_size_pretty(pg_relation_size(s.indexrelid)) as size
from pg_stat_user_indexes s
where s.schemaname = 'public' and s.indexrelname in (
  'idx_expenses_mobile_delta_user_changed', 'idx_expenses_mobile_delta_contact_changed',
  'idx_expenses_mobile_delta_household_changed', 'idx_expenses_mobile_delta_user_deleted_changed',
  'idx_expenses_mobile_delta_contact_deleted_changed', 'idx_expenses_mobile_delta_household_deleted_changed',
  'idx_account_transfers_personal_delta', 'idx_account_transfers_household_delta',
  'idx_account_transfer_tombstones_personal_delta', 'idx_account_transfer_tombstones_household_delta',
  'idx_expenses_home_owned_user_date', 'idx_expenses_home_owned_contact_date')
order by 1;

\echo '--- 7. Calls of the functions the cleanup migration drops (needs track_functions = pl; empty otherwise). Run again after the forced update: expect no growth.'
select funcname, calls, total_time
from pg_stat_user_functions
where schemaname = 'public' and funcname like any (array[
  'get_mobile_delta_v%', 'get_mobile_transfer_delta_v1', 'get_user_analytics%',
  'get_user_transactions_page_v_', 'get_home_mom_transactions_v%'])
order by 1;

\echo '--- 8. Sync horizon health: transactions holding an id, oldest first. A long one holds every device''s cursor back (no data is missed; pulls repeat changes).'
select pid, state, now() - xact_start as running_for, backend_xid, backend_xmin,
  left(query, 80) as query
from pg_stat_activity
where backend_xid is not null or backend_xmin is not null
order by xact_start nulls last
limit 10;
select count(*) as prepared_transactions from pg_prepared_xacts;

\echo '--- 8b. Batch edit function. Before the push: one 6-argument signature with fails_every_call = true (if false, it was fixed outside the migrations: tell the release owner). After: one 7-argument signature, fails_every_call = false.'
select p.oid::regprocedure as signature,
  position('return query select unnest(' in p.prosrc) > 0 as fails_every_call
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname = 'bulk_update_transactions';

\echo '--- 9. After the push (20261212130000_mobile_sync_revisions): the retention job exists and runs in this database'
select jobid, jobname, schedule, command, database, active
from cron.job
where jobname = 'prune-mobile-sync-tombstones';

\echo '--- 10. After the push: removal notes and the retention watermark'
select
  (select count(*) from public.expense_sync_tombstones) as expense_notes,
  (select count(*) from public.account_transfer_sync_tombstones) as transfer_notes,
  (select pruned_through_revision from public.mobile_sync_retention) as pruned_through;

\echo '--- 11. After the push: rows still at revision 0 (written before the release; delivered to every new device)'
select count(*) filter (where sync_revision = 0) as unstamped,
  count(*) as total
from public.expenses;

rollback;
