-- Files of a reset or deleted account are removed even when the first attempt
-- fails.
--
-- A reset and an account deletion queue one financial_storage_cleanup_jobs row
-- and call reset-financial-storage-cleanup once. Nothing sent the call again,
-- so a failed or lost call left the user's files in Storage for good. The same
-- job now also removes a deleted account's support attachments.
--
-- retry_financial_storage_cleanup_jobs_v1 runs once a day and sends every
-- unfinished job again until it is completed. The worker claims a job before it
-- works on it, so a call too many does nothing.
--
-- Only jobs asked for or attempted from this migration on are sent (the time in
-- the cron command). Files of accounts deleted earlier are not touched.
-- No stored rows change.
-- Rollback: select cron.unschedule('retry-storage-cleanup'); drop the function.
begin;

create function public.retry_financial_storage_cleanup_jobs_v1(p_since timestamptz)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1);
  v_internal_secret text := (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1);
  v_service_key text := (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key' limit 1);
  v_user_id uuid;
  v_sent integer := 0;
begin
  if v_url is null or v_internal_secret is null or v_service_key is null then
    return 0;
  end if;

  -- The worker was stopped before it could record a result.
  update public.financial_storage_cleanup_jobs job
  set status = 'failed', last_error = 'Stopped before it finished'
  where job.status = 'processing'
    and job.updated_at >= p_since
    and job.updated_at < now() - interval '1 hour';

  for v_user_id in
    select job.user_id
    from public.financial_storage_cleanup_jobs job
    where job.status in ('pending', 'failed')
      and job.updated_at >= p_since
      -- The first call may still be on its way.
      and job.updated_at < now() - interval '10 minutes'
    order by job.updated_at
    limit 100
  loop
    perform net.http_post(
      url := v_url || '/functions/v1/reset-financial-storage-cleanup',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Moneko-Internal-Key', v_internal_secret,
        'X-Internal-Service-Secret', v_internal_secret,
        'Authorization', 'Bearer ' || v_service_key,
        'apikey', v_service_key
      ),
      body := jsonb_build_object('userId', v_user_id::text),
      timeout_milliseconds := 10000
    );
    v_sent := v_sent + 1;
  end loop;
  return v_sent;
end;
$$;
revoke all on function public.retry_financial_storage_cleanup_jobs_v1(timestamptz) from public, anon, authenticated;
grant execute on function public.retry_financial_storage_cleanup_jobs_v1(timestamptz) to service_role;

do $$
begin
  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; retry-storage-cleanup not scheduled';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'retry-storage-cleanup') then
    perform cron.unschedule('retry-storage-cleanup');
  end if;
  perform cron.schedule(
    'retry-storage-cleanup',
    '41 4 * * *',
    format('select public.retry_financial_storage_cleanup_jobs_v1(%L);', now())
  );
end;
$$;

commit;
