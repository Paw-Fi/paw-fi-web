-- Edge error alerting: severity, diagnostics and notification history.
--
-- Every Edge error report went into one five-minute aggregate per
-- fingerprint and every aggregate was emailed, then deleted. Expected
-- refusals, recovered provider timeouts and real defects looked the same, a
-- persistent incident produced a digest every five minutes, and nothing was
-- left to tell whether a warning was becoming frequent.
--
-- Reports now carry a severity (critical, error, warning, expected; info is
-- log-only and never reaches the database), a stable code, the phase,
-- retryability, recovery and persistence outcomes, the deployed function
-- version and a hash of each affected user (never the user id itself).
-- Aggregates are kept for eight days and marked when digested or notified so
-- the digest can apply its policy over the last 24 hours. Deliveries are
-- logged so the digest can cap emails per hour and so delivery failures stay
-- visible.
--
-- record_edge_error_aggregate (v1) stays for functions deployed before this
-- migration: its rows have no severity and the digest classifies them as
-- before. The edge-error-digest cron job now authenticates with the internal
-- service secret and runs every minute, so critical incidents are emailed
-- without waiting for the five-minute window to close. Deploy this migration
-- before the new edge-error-digest, which refuses unauthenticated calls.
--
-- Rollback: reschedule the archive job definition (20260225), drop
-- record_edge_error_aggregate_v2, edge_error_user_hash, the deliveries table,
-- the index and the added columns.
begin;

alter table public.edge_error_aggregates
  add column if not exists severity text,
  add column if not exists error_code text,
  add column if not exists phase text,
  add column if not exists retryable boolean,
  add column if not exists recovery text,
  add column if not exists persistence text,
  add column if not exists backend_revision text,
  add column if not exists affected_user_hashes text[] not null default '{}'::text[],
  add column if not exists digested_at timestamptz,
  add column if not exists notified_at timestamptz,
  add column if not exists notified_count bigint not null default 0,
  add column if not exists decision text;

alter table public.edge_error_aggregates
  drop constraint if exists edge_error_aggregates_severity_check;
alter table public.edge_error_aggregates
  add constraint edge_error_aggregates_severity_check
  check (severity is null or severity in ('critical', 'error', 'warning', 'expected'));

-- Discovery reads only undigested windows; history reads one fingerprint.
create index if not exists idx_edge_error_aggregates_undigested
  on public.edge_error_aggregates (window_start)
  where digested_at is null;
create index if not exists idx_edge_error_aggregates_fingerprint
  on public.edge_error_aggregates (function_name, fingerprint, window_start desc);

-- Rows the previous digest already emailed but failed to delete count as
-- digested and notified; everything else is still waiting to be sent.
update public.edge_error_aggregates aggregate
set digested_at = coalesce(digest_window.sent_at, digest_window.updated_at),
    notified_at = coalesce(digest_window.sent_at, digest_window.updated_at),
    notified_count = aggregate.count,
    decision = 'sent_before_classification'
from public.edge_error_digest_windows digest_window
where digest_window.window_start = aggregate.window_start
  and digest_window.status = 'sent'
  and aggregate.digested_at is null;

create table if not exists public.edge_error_digest_deliveries (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  status text not null check (status in ('sent', 'failed', 'deferred')),
  kind text not null check (kind in ('digest', 'critical')),
  fingerprint_count integer not null default 0,
  occurrence_count bigint not null default 0,
  last_error text
);
create index if not exists idx_edge_error_digest_deliveries_created
  on public.edge_error_digest_deliveries (created_at desc);
alter table public.edge_error_digest_deliveries enable row level security;
revoke all on table public.edge_error_digest_deliveries from public, anon, authenticated;
grant select, insert, delete on table public.edge_error_digest_deliveries to service_role;
revoke all on sequence public.edge_error_digest_deliveries_id_seq from public, anon, authenticated;
grant usage, select on sequence public.edge_error_digest_deliveries_id_seq to service_role;

-- Same value as hashEdgeErrorUser in shared/edge-error-alert.ts. Lets the
-- operator find the account behind a hash in a digest without the digest
-- containing user ids.
create or replace function public.edge_error_user_hash(p_user_id uuid)
returns text
language sql
immutable
set search_path to ''
as $$
  select left(encode(pg_catalog.sha256(convert_to('moneko-edge-error:' || lower(p_user_id::text), 'UTF8')), 'hex'), 16)
$$;
revoke all on function public.edge_error_user_hash(uuid) from public, anon, authenticated;
grant execute on function public.edge_error_user_hash(uuid) to service_role;

create or replace function public.record_edge_error_aggregate_v2(
  p_window_start timestamptz,
  p_function_name text,
  p_fingerprint text,
  p_message text,
  p_stack text,
  p_context jsonb,
  p_severity text,
  p_error_code text default null,
  p_phase text default null,
  p_retryable boolean default null,
  p_recovery text default null,
  p_persistence text default null,
  p_backend_revision text default null,
  p_user_hash text default null
) returns void
language plpgsql
security definer
set search_path to 'public', 'pg_catalog'
as $$
begin
  if p_severity is null or p_severity not in ('critical', 'error', 'warning', 'expected') then
    raise exception 'record_edge_error_aggregate_v2: invalid severity';
  end if;
  insert into public.edge_error_aggregates (
    window_start, function_name, fingerprint, count, first_seen_at, last_seen_at,
    sample_message, sample_stack, sample_context, severity, error_code, phase,
    retryable, recovery, persistence, backend_revision, affected_user_hashes
  ) values (
    p_window_start, left(p_function_name, 120), left(p_fingerprint, 64), 1, now(), now(),
    p_message, p_stack, coalesce(p_context, '{}'::jsonb), p_severity,
    left(p_error_code, 120), left(p_phase, 120), p_retryable, left(p_recovery, 40),
    left(p_persistence, 40), left(p_backend_revision, 200),
    case when p_user_hash is null then '{}'::text[] else array[left(p_user_hash, 32)] end
  )
  on conflict (window_start, function_name, fingerprint)
  do update set
    count = public.edge_error_aggregates.count + 1,
    last_seen_at = now(),
    sample_message = coalesce(public.edge_error_aggregates.sample_message, excluded.sample_message),
    sample_stack = coalesce(public.edge_error_aggregates.sample_stack, excluded.sample_stack),
    sample_context = case
      when public.edge_error_aggregates.sample_context is null
        or public.edge_error_aggregates.sample_context = '{}'::jsonb
      then excluded.sample_context
      else public.edge_error_aggregates.sample_context
    end,
    backend_revision = coalesce(excluded.backend_revision, public.edge_error_aggregates.backend_revision),
    -- At most 100 distinct users per row: enough to tell one user from many.
    affected_user_hashes = case
      when p_user_hash is null
        or left(p_user_hash, 32) = any(public.edge_error_aggregates.affected_user_hashes)
        or cardinality(public.edge_error_aggregates.affected_user_hashes) >= 100
      then public.edge_error_aggregates.affected_user_hashes
      else public.edge_error_aggregates.affected_user_hashes || left(p_user_hash, 32)
    end;
end;
$$;
revoke all on function public.record_edge_error_aggregate_v2(timestamptz, text, text, text, text, jsonb, text, text, text, boolean, text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_edge_error_aggregate_v2(timestamptz, text, text, text, text, jsonb, text, text, text, boolean, text, text, text, text) to service_role;

commit;

-- The digest now requires the internal service secret. A job that exists but
-- cannot authenticate would silently stop all alert email, so a missing
-- secret fails this migration instead. Local stacks have no job and no
-- secrets and are left unscheduled, as before.
do $$
begin
  if to_regnamespace('cron') is null or to_regnamespace('vault') is null then
    raise notice 'cron or vault unavailable; edge-error-digest schedule unchanged';
    return;
  end if;
  if not exists (select 1 from vault.decrypted_secrets where name = 'supabase_url')
    or not exists (select 1 from vault.decrypted_secrets where name = 'internal_service_secret') then
    if exists (select 1 from cron.job where jobname = 'edge-error-digest') then
      raise exception 'edge-error-digest needs vault secrets supabase_url and internal_service_secret';
    end if;
    raise notice 'vault secrets missing; edge-error-digest not scheduled';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'edge-error-digest') then
    perform cron.unschedule('edge-error-digest');
  end if;
  perform cron.schedule(
    'edge-error-digest',
    '* * * * *',
    $cron$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1)
          || '/functions/v1/edge-error-digest',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Moneko-Internal-Key',
          (select decrypted_secret from vault.decrypted_secrets where name = 'internal_service_secret' limit 1)
        ) || coalesce((
          select jsonb_build_object('Authorization', 'Bearer ' || decrypted_secret, 'apikey', decrypted_secret)
          from vault.decrypted_secrets where name = 'service_role_key' limit 1
        ), '{}'::jsonb),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000
      );
    $cron$
  );
end $$;
