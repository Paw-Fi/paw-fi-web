-- "How was getting started?" at the end of first-run setup. One row per
-- submitted answer; a skipped screen writes nothing.
--
-- `feedback` is one JSON object: the rating, the reasons picked from the list,
-- the optional text and the answers the user selected during setup, e.g.
--   {"rating": 3, "reasons": ["budget_fit", "too_long"], "reason": "…",
--    "answers": {"intent": "make_budget", "currency": "EUR",
--    "monthly_spending_limit": 1500}}
-- The apps own the list, so only the shape of `reasons` is checked here.
--
-- Clients write only through submit_onboarding_feedback_v1, which takes the
-- owner from the session and the time from the server. The client keeps one
-- submission id per screen, so a repeated tap or a retry after a lost reply
-- lands on the same row, with the answer as last sent. The key includes the
-- owner, so an id can neither match nor reveal another account's row.
-- Additive; no stored data is changed.

begin;

set local lock_timeout = '10s';

create table public.onboarding_feedback_responses (
  user_id uuid not null references auth.users (id) on delete cascade,
  submission_id uuid not null,
  feedback jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, submission_id),
  constraint onboarding_feedback_is_object check (jsonb_typeof(feedback) = 'object')
);

alter table public.onboarding_feedback_responses enable row level security;
revoke all on table public.onboarding_feedback_responses
  from public, anon, authenticated;
grant select, delete on table public.onboarding_feedback_responses to service_role;

create function public.submit_onboarding_feedback_v1(
  p_submission_id uuid,
  p_feedback jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_rating jsonb := p_feedback -> 'rating';
  v_reasons jsonb := coalesce(p_feedback -> 'reasons', '[]'::jsonb);
  v_reason jsonb := coalesce(p_feedback -> 'reason', 'null'::jsonb);
  v_answers jsonb := p_feedback -> 'answers';
begin
  if v_user_id is null then
    raise exception 'AUTHENTICATION_REQUIRED' using errcode = '42501';
  end if;
  if p_submission_id is null
    or jsonb_typeof(p_feedback) is distinct from 'object'
    or p_feedback - array['rating', 'reasons', 'reason', 'answers'] <> '{}'::jsonb then
    raise exception 'INVALID_ONBOARDING_FEEDBACK' using errcode = '22023';
  end if;
  -- Compared as JSON values: "4", 4.5, 0 and 6 are all refused.
  if v_rating is null
    or not (v_rating = any (array['1', '2', '3', '4', '5']::jsonb[])) then
    raise exception 'INVALID_ONBOARDING_RATING' using errcode = '22023';
  end if;
  if jsonb_typeof(v_reasons) <> 'array' then
    raise exception 'INVALID_ONBOARDING_REASONS' using errcode = '22023';
  end if;
  if jsonb_array_length(v_reasons) > (case when v_rating = '5'::jsonb then 0 else 20 end)
    or exists (
      select 1 from jsonb_array_elements(v_reasons) as picked (id)
      where jsonb_typeof(picked.id) <> 'string'
        or char_length(picked.id #>> '{}') not between 1 and 64)
    or (select count(distinct picked.id) from jsonb_array_elements(v_reasons) as picked (id))
      <> jsonb_array_length(v_reasons) then
    raise exception 'INVALID_ONBOARDING_REASONS' using errcode = '22023';
  end if;
  if jsonb_typeof(v_reason) not in ('null', 'string')
    or (jsonb_typeof(v_reason) = 'string' and (
      v_rating = '5'::jsonb
      or btrim(v_reason #>> '{}') = ''
      or char_length(v_reason #>> '{}') > 2000)) then
    raise exception 'INVALID_ONBOARDING_REASON' using errcode = '22023';
  end if;
  if jsonb_typeof(v_answers) is distinct from 'object'
    or coalesce(v_answers ->> 'intent', '') not in (
      'make_budget', 'track_spending', 'split_expenses', 'join_space')
    or octet_length(v_answers::text) > 8192 then
    raise exception 'INVALID_ONBOARDING_ANSWERS' using errcode = '22023';
  end if;

  insert into public.onboarding_feedback_responses as response
    (user_id, submission_id, feedback)
  values (v_user_id, p_submission_id, jsonb_build_object(
    'rating', v_rating, 'reasons', v_reasons, 'reason', v_reason, 'answers', v_answers))
  on conflict (user_id, submission_id)
    do update set feedback = excluded.feedback;
end;
$$;

revoke all on function public.submit_onboarding_feedback_v1(uuid, jsonb)
  from public, anon;
grant execute on function public.submit_onboarding_feedback_v1(uuid, jsonb)
  to authenticated;

commit;
