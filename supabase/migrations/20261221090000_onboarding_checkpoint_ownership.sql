-- upsert_onboarding_flow_session_checkpoint runs as definer and so skipped the
-- onboarding_flow_sessions policies: a signed-in caller could take over another
-- account's session by replaying its id, and an anonymous caller could file a
-- session under any user id. Same body and signature as the baseline, with the
-- table's ownership rule applied: anonymous checkpoints stay unowned, and only
-- unowned or the caller's own sessions are updated. Grants are unchanged.
-- Guard: tests/local/app-start.local.mjs ("onboarding checkpoints cannot be
-- attributed to, or taken over from, another account").

CREATE OR REPLACE FUNCTION public.upsert_onboarding_flow_session_checkpoint(p_session_id text, p_anonymous_id text DEFAULT NULL::text, p_user_id uuid DEFAULT NULL::uuid, p_flow_name text DEFAULT 'onboarding_funnel'::text, p_current_page_id text DEFAULT NULL::text, p_current_step_index integer DEFAULT NULL::integer, p_classification text DEFAULT 'in_app_new_user'::text, p_excluded_from_metrics boolean DEFAULT false, p_acquisition_source text DEFAULT 'app_onboarding'::text, p_platform text DEFAULT 'mobile'::text, p_app_version text DEFAULT NULL::text, p_last_seen_at timestamp with time zone DEFAULT timezone('utc'::text, now()), p_completed_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_last_event_name text DEFAULT NULL::text, p_last_transition_to text DEFAULT NULL::text, p_max_stage_rank integer DEFAULT 0, p_properties jsonb DEFAULT '{}'::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_auth_user_id uuid := auth.uid();
  v_owner_id uuid;
begin
  if p_session_id is null or length(trim(p_session_id)) = 0 then
    return;
  end if;

  if v_auth_user_id is not null and p_user_id is not null and p_user_id <> v_auth_user_id then
    raise exception 'invalid_user_id';
  end if;

  -- Only a signed-in caller can own a session (and only as themselves): an
  -- anonymous caller's p_user_id is not trusted and the row stays unowned
  -- until the user signs in, as the table's anon policies require.
  v_owner_id := case when v_auth_user_id is null then null else coalesce(p_user_id, v_auth_user_id) end;

  insert into public.onboarding_flow_sessions (
    session_id,
    anonymous_id,
    user_id,
    flow_name,
    current_page_id,
    current_step_index,
    classification,
    excluded_from_metrics,
    acquisition_source,
    platform,
    app_version,
    first_seen_at,
    last_seen_at,
    completed_at,
    last_event_name,
    last_transition_to,
    max_stage_rank,
    properties
  ) values (
    p_session_id,
    p_anonymous_id,
    v_owner_id,
    p_flow_name,
    p_current_page_id,
    p_current_step_index,
    p_classification,
    coalesce(p_excluded_from_metrics, false),
    p_acquisition_source,
    p_platform,
    p_app_version,
    coalesce(p_last_seen_at, timezone('utc'::text, now())),
    coalesce(p_last_seen_at, timezone('utc'::text, now())),
    p_completed_at,
    p_last_event_name,
    p_last_transition_to,
    coalesce(p_max_stage_rank, 0),
    coalesce(p_properties, '{}'::jsonb)
  )
  on conflict (session_id) do update
  set
    anonymous_id = coalesce(excluded.anonymous_id, public.onboarding_flow_sessions.anonymous_id),
    user_id = coalesce(excluded.user_id, public.onboarding_flow_sessions.user_id),
    flow_name = excluded.flow_name,
    current_page_id = excluded.current_page_id,
    current_step_index = excluded.current_step_index,
    classification = excluded.classification,
    excluded_from_metrics = excluded.excluded_from_metrics,
    acquisition_source = excluded.acquisition_source,
    platform = excluded.platform,
    app_version = excluded.app_version,
    last_seen_at = greatest(public.onboarding_flow_sessions.last_seen_at, excluded.last_seen_at),
    completed_at = coalesce(excluded.completed_at, public.onboarding_flow_sessions.completed_at),
    last_event_name = excluded.last_event_name,
    last_transition_to = excluded.last_transition_to,
    max_stage_rank = greatest(public.onboarding_flow_sessions.max_stage_rank, excluded.max_stage_rank),
    properties = coalesce(public.onboarding_flow_sessions.properties, '{}'::jsonb) || coalesce(excluded.properties, '{}'::jsonb)
  -- Another account's session is never updated or taken over (same rule as
  -- the onboarding_flow_sessions update policies). Analytics only: a refused
  -- checkpoint is dropped silently so onboarding never fails on it.
  where public.onboarding_flow_sessions.user_id is null
     or public.onboarding_flow_sessions.user_id = v_auth_user_id;
end;
$$;

