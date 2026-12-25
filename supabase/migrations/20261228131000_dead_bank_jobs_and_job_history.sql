-- Scheduled jobs: three bank jobs that never worked are switched off, bank
-- removals that waited past their time limit are closed, and the history of the
-- jobs keeps seven days. (Release audit M-2, owner decision)
--
--   1. plaid-lifecycle-enforcer, plaid-lifecycle-enforcer-month-end and
--      trial-cost-guard call the Edge Function plaid-lifecycle-enforcer. It does
--      not exist: every run was answered with 404. The jobs go. They must NOT be
--      pointed at plaid-maintenance: its rules would remove most live bank links.
--   2. plaid_offboarding_jobs: rows still 'pending' after their 30 days (the
--      function that works on them was not deployed, so none was ever tried) are
--      closed the way plaid-maintenance closes them: 'failed', without token.
--      A row stays open when its token still has something to do, because a bank
--      can only be removed at Plaid with its token, and Plaid charges for it
--      every month until then:
--        - Plaid still sent notices for the bank after the row was made,
--        - the bank accounts of the link were never taken off (our own clean-up
--          stopped halfway; wallets may still be marked as linked),
--        - the link is live ('failed' would delete the token of a live link).
--      Production on 2026-12-25: 12 rows closed, 9 kept (4 still connected at
--      Plaid, 5 stopped halfway). Dev: 2 closed, 3 kept. The kept rows change
--      nothing by themselves. plaid-user-offboarding-cleanup finishes them when
--      they get a new time limit:
--        update public.plaid_offboarding_jobs job
--        set token_expires_at = now() + interval '2 days'
--        from public.bank_connections connection
--        where connection.id = job.connection_id and connection.removed_at is not null
--          and job.status = 'pending' and job.token_expires_at <= now();
--   3. cron.job_run_details was never cleaned: 1,006,275 rows (835 MB) on
--      Production, 737,746 on Dev. A new job removes the oldest rows older than
--      seven days, at most 5,000 every ten minutes, by run number (the only
--      index). It has caught up after about 29 hours on Production and 21 on
--      Dev; about 22,000 rows a day are new. The freed space is used again; the
--      file on disk does not get smaller.
--
-- A database without cron skips the jobs. Every step can run again.
--
-- Rollback: cron.unschedule('prune-job-history') and drop the function. The
-- three jobs ran at '15 2 * * *', '0 */6 28-31 * *' and '30 3 * * *'. Closed rows
-- cannot get their token back.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_job record;
begin
  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; no job to switch off';
    return;
  end if;
  for v_job in
    select jobid, jobname
    from cron.job
    where jobname in (
        'plaid-lifecycle-enforcer',
        'plaid-lifecycle-enforcer-month-end',
        'trial-cost-guard'
      )
      and command like '%plaid-lifecycle-enforcer%'
  loop
    perform cron.unschedule(v_job.jobid);
    raise notice 'job % switched off', v_job.jobname;
  end loop;
end;
$$;

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_closed integer;
  v_open integer;
begin
  update public.plaid_offboarding_jobs expired
  set status = 'failed',
      access_token_encrypted = null,
      plaid_access_token_encrypted = null,
      next_attempt_at = null,
      processing_started_at = null,
      last_error = 'Plaid removal credential reached its retention limit.',
      last_error_at = now(),
      processed_at = now(),
      updated_at = now()
  where expired.id in (
    select job.id
    from public.plaid_offboarding_jobs job
    left join public.bank_connections connection on connection.id = job.connection_id
    where job.status = 'pending'
      and job.token_expires_at <= now()
      and (connection.id is null or connection.removed_at is not null)
      and not exists (
        select 1
        from public.bank_webhook_events event
        where event.provider = 'plaid'
          and event.received_at > job.created_at + interval '1 day'
          and event.provider_item_id in (
            job.provider_item_id,
            connection.provider_item_id,
            connection.plaid_item_id
          )
      )
      and not exists (
        select 1
        from public.bank_accounts account
        where account.bank_connection_id = job.connection_id
      )
  );
  get diagnostics v_closed = row_count;
  select count(*) into v_open
  from public.plaid_offboarding_jobs
  where status = 'pending' and token_expires_at <= now();
  raise notice 'bank removals past their limit: % closed, % kept', v_closed, v_open;
end;
$$;

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Removes up to p_limit of the oldest rows. Rows without any time (a run the
-- server lost) go together with the old rows around them.
create or replace function public.prune_job_history_v1(p_limit integer default 5000)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_keep_from timestamptz := now() - interval '7 days';
  v_removed integer;
begin
  with oldest as materialized (
    select runid, coalesce(end_time, start_time) as ran_at
    from cron.job_run_details
    order by runid
    limit p_limit
  )
  delete from cron.job_run_details detail
  using oldest
  where detail.runid = oldest.runid
    and coalesce(oldest.ran_at < v_keep_from, true)
    and oldest.runid <= (select max(runid) from oldest where ran_at < v_keep_from);
  get diagnostics v_removed = row_count;
  return v_removed;
end;
$$;
revoke all on function public.prune_job_history_v1(integer) from public, anon, authenticated, service_role;

do $$
begin
  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; prune-job-history not scheduled';
    return;
  end if;
  perform cron.schedule(
    'prune-job-history',
    '*/10 * * * *',
    'select public.prune_job_history_v1()'
  );
end;
$$;

commit;
