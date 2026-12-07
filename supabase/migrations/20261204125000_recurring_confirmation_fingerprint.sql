do $$
declare
  v_definition text;
  v_declaration text := '  v_fingerprint text;';
  v_assignment text := '  v_fingerprint := md5';
  v_match text := 'if v_occurrence.request_fingerprint = v_fingerprint';
  v_boundary text := E'  select * into v_occurrence from public.recurring_occurrences\n';
begin
  v_definition := pg_get_functiondef(
    'public.confirm_recurring_occurrence_v1(uuid,uuid,date,date,bigint,uuid,text,text,jsonb,uuid,boolean,uuid,text)'::regprocedure);
  if position(v_declaration in v_definition) = 0 or position(v_assignment in v_definition) = 0
    or position(v_match in v_definition) = 0 or position(v_boundary in v_definition) = 0 then
    raise exception 'Unexpected financial recurring confirmation definition';
  end if;

  v_definition := replace(v_definition, v_declaration,
    v_declaration || E'\n  v_legacy_fingerprint text;');
  v_definition := replace(v_definition, v_assignment, '  v_legacy_fingerprint := md5');
  v_definition := replace(v_definition, v_boundary,
    E'  v_fingerprint := ''v2:'' || md5(jsonb_build_array(v_legacy_fingerprint, p_actor_user_id, coalesce(p_update_future_amount, false))::text);\n'
    || v_boundary);
  -- Historical fingerprints do not record the actor or future-amount intent.
  -- Replay can only return the old result; it never re-applies a template edit.
  v_definition := replace(v_definition, v_match,
    'if v_occurrence.request_fingerprint = v_fingerprint'
    || ' or (v_occurrence.request_fingerprint = v_legacy_fingerprint'
    || ' and v_occurrence.confirmed_by_user_id = p_actor_user_id'
    || ' and not coalesce(p_update_future_amount, false))');
  execute v_definition;
end;
$$;
