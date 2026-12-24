-- A user gets only a few wrong bot verification codes (release audit H-4).
--
-- Before: verify-whatsapp-binding and verify-telegram-binding checked a code
-- as often as a signed-in user sent one. A code has six digits and belongs to
-- whoever wrote to the bot, so a code could be guessed.
--
-- Now every check of a code first takes one of the user's tries
-- (begin_bot_link_attempt_v1). The function gives the try back when the code
-- was right, by deleting its row; a wrong code keeps it. After 5 wrong codes
-- within 15 minutes, WhatsApp and Telegram together, the user is refused until
-- the oldest of them is 15 minutes old. The tries are rows in a table, so the
-- limit survives restarts, and a user's tries are taken one at a time, so
-- parallel requests cannot check more codes than the limit.
--
-- New: table bot_link_attempts and function begin_bot_link_attempt_v1(uuid),
-- both for the server only. No existing object and no existing row is
-- changed. Safe to run twice.

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public.bot_link_attempts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists idx_bot_link_attempts_user_created
  on public.bot_link_attempts (user_id, created_at);
alter table public.bot_link_attempts enable row level security;
revoke all on table public.bot_link_attempts from public, anon, authenticated;
grant select, insert, delete on table public.bot_link_attempts to service_role;

create or replace function public.begin_bot_link_attempt_v1(p_user_id uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_limit constant integer := 5;
  v_window constant interval := interval '15 minutes';
  v_now timestamptz;
  v_count integer;
  v_oldest timestamptz;
  v_attempt_id uuid;
begin
  if p_user_id is null then
    raise exception 'p_user_id is required' using errcode = '22004';
  end if;

  -- One at a time per user: parallel requests must not each see a free try.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('bot_link_attempt:' || p_user_id::text, 0)
  );
  -- After waiting for the lock, the time of the transaction's start is old.
  v_now := pg_catalog.clock_timestamp();

  delete from public.bot_link_attempts
  where user_id = p_user_id
    and created_at <= v_now - v_window;

  select count(*), min(created_at)
  into v_count, v_oldest
  from public.bot_link_attempts
  where user_id = p_user_id;

  if v_count >= v_limit then
    return jsonb_build_object(
      'attempt_id', null,
      'retry_after_seconds',
      greatest(1, ceil(extract(epoch from (v_oldest + v_window - v_now)))::integer)
    );
  end if;

  insert into public.bot_link_attempts (user_id, created_at)
  values (p_user_id, v_now)
  returning id into v_attempt_id;

  return jsonb_build_object('attempt_id', v_attempt_id, 'retry_after_seconds', 0);
end;
$$;

revoke all on function public.begin_bot_link_attempt_v1(uuid) from public, anon, authenticated;
grant execute on function public.begin_bot_link_attempt_v1(uuid) to service_role;

commit;
