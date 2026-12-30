-- The history of several recurring series in one call (performance after 6.0.5).
--
-- list-recurring-occurrences gets up to 50 series per request and called
-- list_recurring_occurrences_v2 once for each, all at the same time. This
-- reads them in one call. Each series is still read by that function, with its
-- own check whether the actor may see it, and one that is refused doesn't take
-- the others with it.
--
-- One reply per series, in the order asked: {"data": ...} or
-- {"error": {"code", "message", "details", "hint"}}.
--
-- Rollback (after list-recurring-occurrences runs its previous version):
--   drop function public.list_recurring_occurrences_batch_v1(uuid, uuid[], integer);

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.list_recurring_occurrences_batch_v1(
  p_actor_user_id uuid, p_recurring_ids uuid[], p_limit integer default 50
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_id uuid;
  v_replies jsonb[] := '{}';
  v_code text;
  v_message text;
  v_details text;
  v_hint text;
begin
  if coalesce(cardinality(p_recurring_ids), 0) not between 1 and 50 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  foreach v_id in array p_recurring_ids loop
    begin
      v_replies := v_replies || jsonb_build_object(
        'data', public.list_recurring_occurrences_v2(p_actor_user_id, v_id, null, p_limit));
    exception when others then
      get stacked diagnostics v_code = returned_sqlstate, v_message = message_text,
        v_details = pg_exception_detail, v_hint = pg_exception_hint;
      v_replies := v_replies || jsonb_build_object('error', jsonb_build_object(
        'code', v_code, 'message', v_message,
        'details', nullif(v_details, ''), 'hint', nullif(v_hint, '')));
    end;
  end loop;
  return to_jsonb(v_replies);
end;
$$;

revoke all on function public.list_recurring_occurrences_batch_v1(uuid, uuid[], integer)
  from public, anon, authenticated;
grant execute on function public.list_recurring_occurrences_batch_v1(uuid, uuid[], integer) to service_role;

commit;
