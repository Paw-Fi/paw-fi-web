-- After 20261226080000. Two iOS reports with no app identity cannot
-- establish two independent reporting channels. Constrain just that pair,
-- after the exact-event replay path and before selecting a pending or saved
-- match. Retain the existing locks, alias checks, ownership and grants.
do $migration$
declare
  fn regprocedure := 'public.claim_wallet_capture_event_v3(uuid,text,uuid,boolean,uuid,text,text,text,text,text,text,text,integer,text,date,timestamptz,text,text,boolean,boolean,integer,text,text)'::regprocedure;
  anchor constant text := $old$      -- Every iOS notification shares one package, so its app label identifies
      -- the channel; an unidentified app may still match once per expense.$old$;
  pairing constant text := $new$      -- Unlabelled iOS pairs need complementary kinds and the same
      -- native charge within 30 seconds of original capture, in either order.
      and (
        p_capture_source <> 'ios_notification_shortcut'
        or w.capture_source <> 'ios_notification_shortcut'
        or v_label is not null
        or nullif(btrim(w.source_app_label), '') is not null
        or (
          evidence.kind = 'same_amount'
          and w.household_id is not distinct from p_household_id
          and w.is_portfolio is not distinct from p_is_portfolio
          and w.account_id is not distinct from p_account_id
          and w.report_kind <> v_kind
          and w.notification_posted_at between p_notification_posted_at - interval '30 seconds'
                                           and p_notification_posted_at + interval '30 seconds'
        )
      )$new$;
  ddl text := pg_get_functiondef(fn);
begin
  if position(pairing in ddl) > 0 then return; end if;
  if cardinality(string_to_array(ddl, anchor)) <> 2 then
    raise exception 'Unexpected wallet capture claim definition for %', fn;
  end if;
  execute replace(ddl, anchor, pairing);
end;
$migration$;
