-- Several Pocket months in one request (performance after 6.0.5).
--
-- The apps read one month per scope, month and currency: about 95 requests per
-- person and day, most of them with the answer the app already had. This call
-- reads up to 24 months at once. Each month is calculated by
-- get_pockets_month_v4, every time and with the caller's rights. Only the
-- transport is shorter:
--
-- * 'tag' is a checksum of the answer. The app sends the tag it has as 'known';
--   if the month calculated now is the same, the reply is the tag alone.
-- * 'actual_expenses' stays out: no app reads it, and it is more than half of
--   the bytes. The apps show the entries of their own store.
--
-- One reply per month, in the order asked:
--   {"tag", "month"}    the month
--   {"tag"}             the month is exactly the one with the tag in 'known'
--   {"error": {"code", "message"}}  this month failed; the others don't
--   {"later": true}     not read: the call was already running for two seconds,
--                       and one statement may take eight. Ask again.
--
-- get_pockets_month_v4 stays for the versions before 6.0.6.
--
-- Rollback: drop function public.read_pocket_months_v1(uuid, jsonb);

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.read_pocket_months_v1(p_user_id uuid, p_months jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_asked record;
  v_month jsonb;
  v_tag text;
  v_replies jsonb[];
  v_code text;
  v_message text;
begin
  if jsonb_typeof(p_months) is distinct from 'array'
     or jsonb_array_length(p_months) not between 1 and 24 then
    raise exception 'Ask for 1 to 24 Pocket months' using errcode = '22023';
  end if;

  -- The first read of a new month writes it under a lock per Space. Everyone
  -- takes these locks in the same order, so two members cannot block each other.
  for v_asked in
    select asked.value as month, asked.ordinality as position
    from jsonb_array_elements(p_months) with ordinality asked
    order by asked.value ->> 'household_id' nulls first, asked.ordinality
  loop
    if clock_timestamp() - statement_timestamp() > interval '2 seconds' then
      v_replies[v_asked.position] := jsonb_build_object('later', true);
      continue;
    end if;
    begin
      v_month := public.get_pockets_month_v4(
        p_user_id => p_user_id,
        p_scope => v_asked.month ->> 'scope',
        p_budget_month => (v_asked.month ->> 'budget_month')::date,
        p_household_id => (v_asked.month ->> 'household_id')::uuid,
        p_currency => v_asked.month ->> 'currency',
        p_include_projected_recurring => false,
        p_allow_currency_fallback => coalesce((v_asked.month ->> 'allow_currency_fallback')::boolean, false)
      ) - 'actual_expenses';
      v_tag := md5(v_month::text);
      v_replies[v_asked.position] := jsonb_build_object('tag', v_tag)
        || case when v_tag = v_asked.month ->> 'known' then '{}'::jsonb
          else jsonb_build_object('month', v_month) end;
    exception when others then
      get stacked diagnostics v_code = returned_sqlstate, v_message = message_text;
      v_replies[v_asked.position] := jsonb_build_object(
        'error', jsonb_build_object('code', v_code, 'message', v_message)
      );
    end;
  end loop;
  return to_jsonb(v_replies);
end;
$$;

revoke all on function public.read_pocket_months_v1(uuid, jsonb) from public, anon;
grant execute on function public.read_pocket_months_v1(uuid, jsonb) to authenticated, service_role;

commit;
