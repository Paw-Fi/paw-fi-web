-- The job that reminded people to review their Pockets for a new month is off.
--
-- Whose Pockets continue by themselves is not reminded (20261211101000), and
-- since December 2026 that is everybody: a start month is written down once, at
-- the rollout, for the Spaces of that day, and pocket_system_rollout holds the
-- one for all others. Every one of them lies in the past.
--
-- The job still called the Edge Function pockets-month-review-notifications
-- every 15 minutes, which worked out the local time of all 7,100 people and read
-- all Pockets of all months (0.4 to 1.2 s) to remind nobody.
--
-- The function and the Edge Function stay until the next cleanup.
--
-- Rollback: select cron.alter_job((select jobid from cron.job
--   where jobname = 'pockets-month-review-notifications'), active := true);

do $$
declare
  v_job_id bigint;
begin
  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; no job to switch off';
    return;
  end if;
  select jobid into v_job_id
  from cron.job
  where jobname = 'pockets-month-review-notifications';
  if v_job_id is not null then
    perform cron.alter_job(job_id := v_job_id, active := false);
  end if;
end;
$$;
