-- Whether somebody lets Moneko send their data to AI. It counts for all their
-- devices and for everything Moneko does for them, so it is kept here and every
-- function that calls AI reads it (functions/shared/ai-processing-choice.ts).
-- Without a row they have never been asked. Banks sync with every answer.

begin;
set local lock_timeout = '10s';

create table public.ai_processing_choices (
  user_id uuid primary key references auth.users (id) on delete cascade,
  is_allowed boolean not null,
  -- Which explanation they were shown.
  disclosure_version text not null check (disclosure_version <> ''),
  decided_at timestamptz not null default now()
);

alter table public.ai_processing_choices enable row level security;

create policy "Users can view their own AI choice"
  on public.ai_processing_choices for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on table public.ai_processing_choices from public, anon, authenticated, service_role;
grant select on table public.ai_processing_choices to authenticated, service_role;

-- The server dates the choice, so clients cannot write the table.
create function public.set_ai_processing_choice_v1(p_is_allowed boolean, p_disclosure_version text)
returns public.ai_processing_choices
language plpgsql security definer set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_choice public.ai_processing_choices;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_is_allowed is null or coalesce(p_disclosure_version, '') = '' then
    raise exception 'A choice is required' using errcode = '22004';
  end if;
  insert into public.ai_processing_choices as choice (user_id, is_allowed, disclosure_version)
  values (v_user_id, p_is_allowed, p_disclosure_version)
  on conflict (user_id) do update
    set is_allowed = excluded.is_allowed,
      disclosure_version = excluded.disclosure_version,
      decided_at = now()
  returning * into v_choice;
  return v_choice;
end;
$$;

revoke all on function public.set_ai_processing_choice_v1(boolean, text) from public, anon;
grant execute on function public.set_ai_processing_choice_v1(boolean, text) to authenticated;

-- Tells whoever turned AI off that their captured notifications are not read.
alter type public.notification_event_type add value if not exists 'capture_ai_off';

commit;
