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

\echo '--- delta, nothing changed (cursor = now): v6'
explain (analyze, buffers)
select public.get_mobile_delta_v6(:'user_id'::uuid, now(), null, 500);

\echo '--- delta, nothing changed: v7 (after migration 20261211130000)'
explain (analyze, buffers)
select public.get_mobile_delta_v7(:'user_id'::uuid, now(), null, 500);

\echo '--- delta, first page of an initial sync: v6'
explain (analyze, buffers)
select public.get_mobile_delta_v6(:'user_id'::uuid, null, null, 500);

\echo '--- delta, first page of an initial sync: v7'
explain (analyze, buffers)
select public.get_mobile_delta_v7(:'user_id'::uuid, null, null, 500);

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

\echo '--- completeness manifest (after migration 20261211130000)'
explain (analyze, buffers)
select public.get_mobile_sync_manifest_v1(:'user_id'::uuid);

reset role;

\echo '--- the statement inside delta v7 for the caller''s own rows:'
\echo '    expect an Index Scan on expenses_mobile_sync_user_changed_idx, no Sort'
explain (analyze, buffers)
select e.id
from public.expenses e
where e.user_id = :'user_id'::uuid
  and (
    greatest(
      coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
      coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
    ),
    e.id
  ) > (now(), 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
order by
  greatest(
    coalesce(e.updated_at, '1970-01-01 00:00:00+00'::timestamptz),
    coalesce(e.deleted_at, '1970-01-01 00:00:00+00'::timestamptz),
    coalesce(e.created_at, '1970-01-01 00:00:00+00'::timestamptz)
  ),
  e.id
limit 501;

rollback;
