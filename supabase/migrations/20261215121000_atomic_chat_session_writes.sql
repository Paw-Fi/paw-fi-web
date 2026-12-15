-- Keep the session and its messages in one PostgreSQL transaction. The Edge
-- handler supplies the caller from Auth; clients cannot execute this RPC.
begin;

create function public.write_chat_session_v1(
  p_actor_user_id uuid,
  p_existing_id uuid,
  p_changes jsonb,
  p_messages jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_session public.chat_sessions;
  v_changes public.chat_sessions;
begin
  v_changes := jsonb_populate_record(null::public.chat_sessions, p_changes);

  if p_existing_id is null then
    insert into public.chat_sessions (user_id, session_id, model, is_active)
    values (p_actor_user_id, v_changes.session_id, v_changes.model, true)
    returning * into v_session;
  else
    update public.chat_sessions
    set model = case when p_changes ? 'model' then v_changes.model else model end,
        session_id = case when p_changes ? 'session_id' then v_changes.session_id else session_id end,
        system_prompt = case when p_changes ? 'system_prompt' then v_changes.system_prompt else system_prompt end,
        is_active = case when p_changes ? 'is_active' then v_changes.is_active else is_active end,
        channel = case when p_changes ? 'channel' then v_changes.channel else channel end,
        updated_at = now()
    where id = p_existing_id and user_id = p_actor_user_id
    returning * into v_session;

    if not found then return null; end if;
  end if;

  insert into public.chat_messages (chat_session_id, content, role, timestamp)
  select v_session.id, message.content, message.role, message.timestamp
  from jsonb_to_recordset(p_messages) as message(content text, role text, timestamp timestamptz);

  return to_jsonb(v_session);
end;
$$;

revoke all on function public.write_chat_session_v1(uuid, uuid, jsonb, jsonb)
from public, anon, authenticated;
grant execute on function public.write_chat_session_v1(uuid, uuid, jsonb, jsonb)
to service_role;

commit;
