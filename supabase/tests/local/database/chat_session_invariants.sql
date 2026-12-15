begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(9);

insert into auth.users (id, email)
values ('d1150000-0000-4000-8000-000000000021', 'chat-db-fixture@example.test');

select ok(has_function_privilege('service_role',
  'public.write_chat_session_v1(uuid,uuid,jsonb,jsonb)', 'execute'), 'Edge can execute the chat RPC');
select ok(not has_function_privilege('anon',
  'public.write_chat_session_v1(uuid,uuid,jsonb,jsonb)', 'execute'), 'anon cannot execute the chat RPC');
select ok(not has_function_privilege('authenticated',
  'public.write_chat_session_v1(uuid,uuid,jsonb,jsonb)', 'execute'), 'authenticated cannot execute the chat RPC');

select throws_ok($$
  select public.write_chat_session_v1(
    'd1150000-0000-4000-8000-000000000021', null,
    '{"session_id":"rejected","model":"financial_advisor"}',
    '[{"role":"user","content":"first"},{"content":"rejected"}]'
  )
$$, '23502', null, 'a database-side message failure rejects session creation');
select is((select count(*) from public.chat_sessions where session_id = 'rejected'),
  0::bigint, 'failed creation did not leave an empty session');

insert into public.chat_sessions (id, user_id, session_id)
values ('d1150000-0000-4000-8000-000000000022',
  'd1150000-0000-4000-8000-000000000021', 'existing');
insert into public.chat_messages (chat_session_id, role, content)
values ('d1150000-0000-4000-8000-000000000022', 'user', 'existing message');

select throws_ok($$
  select public.write_chat_session_v1(
    'd1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000022',
    '{"is_active":false}', '[{"role":"assistant","content":"first"},{"content":"rejected"}]'
  )
$$, '23502', null, 'a database-side message failure rejects the session update');
select is((select is_active from public.chat_sessions where id = 'd1150000-0000-4000-8000-000000000022'),
  true, 'failed append preserved the previous session state');
select results_eq($$
  select content from public.chat_messages where chat_session_id = 'd1150000-0000-4000-8000-000000000022'
$$, $$ values ('existing message'::text) $$, 'failed append did not leave partial or altered messages');

delete from public.chat_sessions where id = 'd1150000-0000-4000-8000-000000000022';
select is((select count(*) from public.chat_messages
  where chat_session_id = 'd1150000-0000-4000-8000-000000000022'),
  0::bigint, 'removing the session also removes its messages');

select * from finish();
rollback;
