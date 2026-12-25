-- The database stops sending an old Supabase key (release audit C-2).
--
-- Supabase replaces the old JWT keys ("anon", "service_role") with
-- publishable and secret keys. Three webhooks and three scheduled jobs in the
-- database still sent the old service key. They stop working the day the old
-- keys are switched off, and the three webhooks carry that key as plain text
-- in their definition.
--
-- 1. Webhooks. They were made in the dashboard, so no migration knows them:
--    - users, on insert            -> send-email (the welcome email)
--    - subscriptions, insert/update -> subscription-founder-followup
--    Each is replaced by a trigger with the same events and the same request
--    body. The key comes from the Vault (notification_internal_secret_key, a
--    secret key) and goes into the `apikey` header; nothing is sent as Bearer.
--    Both functions already accept that on Production today, so nothing is
--    lost between this migration and the deploy of the functions.
--    - early_access_claims, on insert -> send-email: removed (owner decision;
--      the last row is from November 2025).
--    - notification_events, on insert -> households-send-push-notification:
--      exists on Dev only. Production replaced it long ago by
--      dispatch_notification_event_v1, which Dev never got; Dev gets it here.
--
-- 2. Scheduled jobs. Only their command changes, except for the reminders:
--    - edge-error-digest and plaid-offboarding-cleanup sent the internal key
--      and, on top, the old key as Bearer. The Bearer goes.
--    - process-invite-reminders sent only the old key. This job has never
--      worked on Production (every run was refused), so no reminder has ever
--      been sent. Reminders start with this release (owner decision): the job
--      is switched on, and created where it is missing (Dev). It sends the
--      internal key, which households-process-invite-reminders checks from
--      this release on; until that function is deployed every run is refused
--      as before. It runs every hour, not every six: a reminder leaves only
--      between 8:00 and 22:00 for both sides, and two far time zones share
--      only two such hours a day. It waits 30 seconds for the answer: a
--      reminder is counted before it is sent, so a run that is cut off in
--      between would lose it.
--      Switch off: select cron.alter_job((select jobid from cron.job
--        where jobname = 'process-invite-reminders'), active := false);
--
--    - bank-sync-processor: Production's job sends the internal key alone
--      and stays as it is. Dev's own version of that job adds the Vault's
--      service_role_key as Bearer; it gets Production's headers.
--
-- Any other job or webhook that does not exist in a database is left out there
-- (Dev has only one of the three jobs). Without the Vault entries a webhook does
-- nothing and writes a warning; it never stops the insert or update.
--
-- No row of any table is changed. Each table gets its own short transaction,
-- so the migration never holds two tables at once; a step that cannot get its
-- table within five seconds fails, and the file can be run again from the top.
--
-- Rollback: drop the two triggers and the function below; the dashboard
-- webhooks would have to be made again by hand (Database > Webhooks). For the
-- jobs: cron.alter_job with the previous command; the reminders are switched
-- off as described above.

-- ---------------------------------------------------------------------------
-- 1. Webhooks
-- ---------------------------------------------------------------------------

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Posts the changed row to the Edge Function named in the trigger, in the
-- shape of a Supabase database webhook:
-- { type, table, schema, record, old_record }.
create or replace function public.dispatch_database_webhook_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_function text := tg_argv[0];
  v_supabase_url text;
  v_secret_key text;
begin
  select decrypted_secret into v_supabase_url
  from vault.decrypted_secrets
  where name = 'supabase_url'
  limit 1;

  select decrypted_secret into v_secret_key
  from vault.decrypted_secrets
  where name = 'notification_internal_secret_key'
  limit 1;

  if nullif(trim(v_supabase_url), '') is null then
    raise warning '% webhook skipped: supabase_url Vault secret is missing', v_function;
    return null;
  end if;

  if v_secret_key is null or v_secret_key not like 'sb_secret_%' then
    raise warning '% webhook skipped: notification_internal_secret_key Vault secret is missing or invalid', v_function;
    return null;
  end if;

  perform net.http_post(
    url := rtrim(v_supabase_url, '/') || '/functions/v1/' || v_function,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', v_secret_key
    ),
    body := jsonb_build_object(
      'type', tg_op,
      'table', tg_table_name,
      'schema', tg_table_schema,
      'record', case when tg_op = 'DELETE' then null else to_jsonb(new) end,
      'old_record', case when tg_op = 'INSERT' then null else to_jsonb(old) end
    ),
    timeout_milliseconds := 5000
  );

  return null;
exception when others then
  -- The insert or update that fired the trigger must never fail because of it.
  raise warning '% webhook enqueue failed: %', v_function, sqlerrm;
  return null;
end;
$$;

revoke all on function public.dispatch_database_webhook_v1() from public, anon, authenticated;
grant all on function public.dispatch_database_webhook_v1() to service_role;

drop trigger if exists "user-welcome-email" on public.users;
drop trigger if exists user_welcome_email_webhook on public.users;
create trigger user_welcome_email_webhook
  after insert on public.users
  for each row execute function public.dispatch_database_webhook_v1('send-email');

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop trigger if exists "Subscription follow up" on public.subscriptions;
drop trigger if exists subscription_founder_followup_webhook on public.subscriptions;
create trigger subscription_founder_followup_webhook
  after insert or update on public.subscriptions
  for each row execute function public.dispatch_database_webhook_v1('subscription-founder-followup');

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop trigger if exists "early-access-trigger" on public.early_access_claims;

commit;

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Dev only: the old push webhook goes, and the function that replaced it on
-- Production arrives. On Production this is the function it already has,
-- word for word, and its trigger exists.
drop trigger if exists "notification-events-push" on public.notification_events;

create or replace function public.dispatch_notification_event_v1() returns trigger
    language plpgsql security definer
    set search_path to 'public', 'pg_temp'
    as $$
declare
  v_supabase_url text;
  v_notification_secret_key text;
begin
  select decrypted_secret
  into v_supabase_url
  from vault.decrypted_secrets
  where name = 'supabase_url'
  limit 1;

  select decrypted_secret
  into v_notification_secret_key
  from vault.decrypted_secrets
  where name = 'notification_internal_secret_key'
  limit 1;

  if nullif(trim(v_supabase_url), '') is null then
    raise warning 'notification webhook skipped: supabase_url Vault secret is missing';
    return new;
  end if;

  if v_notification_secret_key is null
    or v_notification_secret_key not like 'sb_secret_%' then
    raise warning 'notification webhook skipped: notification_internal_secret_key Vault secret is missing or invalid';
    return new;
  end if;

  perform net.http_post(
    url := rtrim(v_supabase_url, '/') || '/functions/v1/households-send-push-notification',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', v_notification_secret_key
    ),
    body := jsonb_build_object('notification_event_id', new.id),
    timeout_milliseconds := 5000
  );

  return new;
exception when others then
  raise warning 'notification webhook enqueue failed for event %: %', new.id, sqlerrm;
  return new;
end;
$$;

revoke all on function public.dispatch_notification_event_v1() from public, anon, authenticated;
grant all on function public.dispatch_notification_event_v1() to service_role;

do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.notification_events'::regclass
      and tgname = 'notification_event_realtime_push'
      and not tgisinternal
  ) then
    create trigger notification_event_realtime_push
      after insert on public.notification_events
      for each row execute function public.dispatch_notification_event_v1();
  end if;
end;
$$;

commit;

-- ---------------------------------------------------------------------------
-- 2. Scheduled jobs
-- ---------------------------------------------------------------------------

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_job_id bigint;
  v_reminders constant text := $command$
      select
        case
          when (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) is null
            or (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1) is null
          then null
          else net.http_post(
            url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) || '/functions/v1/households-process-invite-reminders',
            headers := jsonb_build_object(
              'X-Moneko-Internal-Key', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1),
              'Content-Type', 'application/json'
            ),
            body := jsonb_build_object(
              'source', 'cron',
              'max_batch_size', 100
            ),
            timeout_milliseconds := 30000
          )
        end;
    $command$;
begin
  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; scheduled jobs unchanged';
    return;
  end if;

  select jobid into v_job_id from cron.job where jobname = 'edge-error-digest';
  if v_job_id is not null then
    perform cron.alter_job(
      job_id := v_job_id,
      command := $command$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1)
          || '/functions/v1/edge-error-digest',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Moneko-Internal-Key',
          (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1)
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000
      );
    $command$
    );
  end if;

  select jobid into v_job_id from cron.job where jobname = 'plaid-offboarding-cleanup';
  if v_job_id is not null then
    perform cron.alter_job(
      job_id := v_job_id,
      command := $command$
        select
          case
            when (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) is null
              or (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1) is null
            then null
            else net.http_post(
              url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) || '/functions/v1/plaid-user-offboarding-cleanup',
              headers := jsonb_build_object(
                'X-Moneko-Internal-Key', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1),
                'X-Internal-Service-Secret', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1),
                'Content-Type', 'application/json'
              ),
              body := '{}'::jsonb
            )
          end;
      $command$
    );
  end if;

  select jobid into v_job_id from cron.job where jobname = 'process-invite-reminders';
  if v_job_id is null then
    perform cron.schedule('process-invite-reminders', '0 * * * *', v_reminders);
  else
    perform cron.alter_job(
      job_id := v_job_id,
      schedule := '0 * * * *',
      command := v_reminders,
      active := true
    );
  end if;

  -- Only where the job still reads the old Vault entry (Dev).
  select jobid into v_job_id from cron.job
  where jobname = 'bank-sync-processor' and command ilike '%service_role_key%';
  if v_job_id is not null then
    perform cron.alter_job(
      job_id := v_job_id,
      command := $command$
        select
          case
            when (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) is null
              or (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1) is null
            then null
            else net.http_post(
              url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) || '/functions/v1/bank-sync-processor',
              headers := jsonb_build_object(
                'X-Moneko-Internal-Key', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1),
                'X-Internal-Service-Secret', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1),
                'Content-Type', 'application/json'
              ),
              body := '{}'::jsonb
            )
          end;
      $command$
    );
  end if;
end;
$$;

commit;
