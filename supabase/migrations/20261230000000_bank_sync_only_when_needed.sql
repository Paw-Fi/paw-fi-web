-- A bank link syncs when there is something new, not around the clock.
--
-- needs_resync asks for one more sync of a link: news arrived while a sync was
-- running and that sync may not have seen it. The mark never went away.
-- bank-sync-processor took it off and asked for the follow-up while its own job
-- still counted as running. The queue refuses a second job and set the mark
-- again, the next recovery scan queued the link again, and so on: every link
-- synced every 22 minutes, 2,000 times a day in total, about 20 of them with
-- news. The processor now ends its job first and looks at the mark afterwards
-- (same release). That a sync takes off only what was asked for before it began
-- is part of apply_plaid_sync_batch_v2 (20261229110200).
--
-- Also: Plaid sends its notices in groups. A notice that finds a job nobody has
-- started yet needs no mark, because that job will see its news. A job that runs,
-- or that waits after a failed attempt, leaves the mark as before.
--
-- enqueue_bank_sync_job_v1 is the definition of the baseline with the change named
-- in its comment. CREATE OR REPLACE keeps owner and grants. No stored row
-- changes: the marks that stand today go away with the next sync of each link.
--
-- Rollback: re-create the function from 20261205000000.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.enqueue_bank_sync_job_v1(p_bank_connection_id uuid, p_provider text, p_trigger_source text, p_job_type text, p_dedupe_key text, p_webhook_event_id text, p_payload jsonb, p_set_needs_resync_on_duplicate boolean) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_job_id uuid;
  v_is_webhook_duplicate boolean := false;
begin
  insert into public.bank_sync_jobs (
    bank_connection_id,
    provider,
    trigger_source,
    job_type,
    dedupe_key,
    webhook_event_id,
    payload,
    next_attempt_at,
    attempt_count
  ) values (
    p_bank_connection_id,
    p_provider,
    p_trigger_source,
    p_job_type,
    p_dedupe_key,
    p_webhook_event_id,
    coalesce(p_payload, '{}'::jsonb),
    null,
    0
  )
  on conflict do nothing
  returning id into v_job_id;

  if v_job_id is not null then
    return jsonb_build_object(
      'enqueued', true,
      'duplicate', false,
      'needs_resync_queued', false
    );
  end if;

  if p_webhook_event_id is not null then
    select exists (
      select 1
      from public.bank_sync_jobs job
      where job.webhook_event_id = p_webhook_event_id
    ) into v_is_webhook_duplicate;
  end if;

  if coalesce(p_set_needs_resync_on_duplicate, true)
      and p_job_type = 'transactions_sync'
      and not v_is_webhook_duplicate
      -- A job nobody has started yet will see this news as well. One that runs
      -- may have read the bank already, and one that failed may give up.
      and not exists (
        select 1
        from public.bank_sync_jobs job
        where job.bank_connection_id = p_bank_connection_id
          and job.job_type = p_job_type
          and job.status = 'pending'
          and job.next_attempt_at is null
      ) then
    update public.bank_connections
    set needs_resync = true,
        updated_at = now()
    where id = p_bank_connection_id;

    return jsonb_build_object(
      'enqueued', false,
      'duplicate', true,
      'needs_resync_queued', true
    );
  end if;

  return jsonb_build_object(
    'enqueued', false,
    'duplicate', true,
    'needs_resync_queued', false
  );
end;
$$;

commit;
