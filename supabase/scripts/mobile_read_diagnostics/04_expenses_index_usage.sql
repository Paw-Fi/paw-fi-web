-- READ-ONLY. Every index on public.expenses with its size and how often the
-- planner has used it since statistics were last reset.
--
-- The six idx_expenses_mobile_delta_* indexes are built on
-- COALESCE(updated_at, created_at), while the delta has ordered by
-- GREATEST(updated_at, deleted_at, created_at) since July, so they are
-- expected to show no scans. Do not drop anything on this evidence alone:
-- check when statistics were reset (last query) and let the new delta run in
-- production for a full week first.
begin;
set transaction read only;

select
  stats.indexrelname as index_name,
  pg_size_pretty(pg_relation_size(stats.indexrelid)) as size,
  stats.idx_scan as scans,
  stats.idx_tup_read as tuples_read,
  index_meta.indisunique as is_unique,
  index_meta.indisvalid as is_valid
from pg_stat_user_indexes stats
join pg_index index_meta on index_meta.indexrelid = stats.indexrelid
where stats.schemaname = 'public' and stats.relname = 'expenses'
order by stats.idx_scan asc, pg_relation_size(stats.indexrelid) desc;

select
  pg_size_pretty(pg_relation_size('public.expenses')) as table_size,
  pg_size_pretty(pg_indexes_size('public.expenses')) as all_indexes_size,
  (select count(*) from pg_indexes
   where schemaname = 'public' and tablename = 'expenses') as index_count;

select stats_reset from pg_stat_database where datname = current_database();

rollback;
