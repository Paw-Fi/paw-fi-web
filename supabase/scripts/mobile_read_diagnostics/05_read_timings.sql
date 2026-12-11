-- READ-ONLY. Server-side time of each mobile transaction read for one account.
--
-- Usage (psql): set the account, then run the file.
--   \set user_id '00000000-0000-0000-0000-000000000000'
--   \i 05_read_timings.sql
-- Pick a large account from 03_history_size_per_account.sql. Each statement
-- runs as that account inside a read-only transaction that is rolled back.
-- Read "Execution Time" at the bottom of each plan; run the file twice and
-- keep the second run, so the comparison is between warm caches.
begin;
set transaction read only;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', :'user_id', 'role', 'authenticated')::text,
  true
);
set local role authenticated;

\echo '--- BEFORE the release: delta, nothing changed (cursor = now): v6'
explain (analyze, buffers)
select public.get_mobile_delta_v6(:'user_id'::uuid, now(), null, 500);

\echo '--- BEFORE the release: delta, first page of an initial sync: v6'
explain (analyze, buffers)
select public.get_mobile_delta_v6(:'user_id'::uuid, null, null, 500);

\echo '--- BEFORE the release: transfer delta, nothing changed'
explain (analyze, buffers)
select public.get_mobile_transfer_delta_v1(:'user_id'::uuid, now(), null, 500);

\echo '--- AFTER 20261211130000: pull, nothing changed (cursor = the current horizon)'
explain (analyze, buffers)
select public.mobile_sync_pull_v1(
  :'user_id'::uuid, pg_snapshot_xmin(pg_current_snapshot())::text::bigint);

\echo '--- AFTER 20261211130000: pull, first page of an initial sync'
explain (analyze, buffers)
select length(public.mobile_sync_pull_v1(:'user_id'::uuid, 0)::text) as reply_bytes;

\echo '--- AFTER 20261211130000: pull with the digest of every Space (run every 12 hours per device)'
explain (analyze, buffers)
select public.mobile_sync_pull_v1(
  :'user_id'::uuid, pg_snapshot_xmin(pg_current_snapshot())::text::bigint,
  null, null, 500, true);

\echo '--- AFTER 20261211130000: index of the Personal Space, first 5000 records'
explain (analyze, buffers)
select length(public.mobile_sync_index_v1(:'user_id'::uuid)::text) as reply_bytes;

\echo '--- analytics snapshot: every personal transaction in one reply'
explain (analyze, buffers)
select length(public.get_user_analytics_v2(:'user_id'::uuid)::text) as reply_bytes;

\echo '--- feed summary, all time'
explain (analyze, buffers)
select public.get_user_transactions_summary_v2(:'user_id'::uuid);

\echo '--- feed summary, last 31 days'
explain (analyze, buffers)
select public.get_user_transactions_summary_v2(
  p_user_id => :'user_id'::uuid,
  p_start_date => current_date - 31,
  p_end_date => current_date,
  p_interval_granularity => 'daily'
);

\echo '--- feed page, all time, first 120 rows'
explain (analyze, buffers)
select public.get_user_transactions_page_v6(
  p_user_id => :'user_id'::uuid, p_page_size => 120);

reset role;

\echo '--- the statement inside the pull for the caller''s own rows:'
\echo '    expect an Index Scan on expenses_sync_user_idx reading 0 rows, no Sort'
explain (analyze, buffers)
select e.id, e.sync_revision
from public.expenses e
where e.user_id = :'user_id'::uuid
  and (e.sync_revision, e.id) > (
    pg_snapshot_xmin(pg_current_snapshot())::text::bigint,
    '00000000-0000-0000-0000-000000000000'::uuid)
order by e.sync_revision, e.id
limit 501;

\echo '--- the statement inside the page function for the caller''s own rows:'
\echo '    expect an Index Scan on expenses_user_feed_v1_idx that stops early'
explain (analyze, buffers)
select e.id
from public.expenses e
where e.user_id = :'user_id'::uuid
  and e.household_id is null
  and e.deleted_at is null
  and coalesce(e.is_recurring, false) = false
order by e.date desc, e.created_at desc, e.id::text desc
limit 121;

rollback;
