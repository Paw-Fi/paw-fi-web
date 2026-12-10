-- A financial data reset also clears what Moneko learned from the user's
-- category choices, as it already clears their older remembered descriptions.
-- Category rules and custom categories are settings and are kept. Account
-- deletion already removes everything through foreign keys.
--
-- Both reset entry points (the job worker and the direct RPC) run through
-- reset_user_financial_data_for_actor, so the cleanup is added there, next to
-- the existing remembered-description cleanup, in the same transaction. The
-- function body is edited in place, the way 20261120100000 created it, so its
-- owner, security, search_path and grants are unchanged.
--
-- Apply after 20261209130000_category_learning.sql.
--
-- Rollback:
--   do $rollback$
--   declare
--     fn regprocedure := 'public.reset_user_financial_data_for_actor(uuid)'::regprocedure;
--     addition constant text := E'  delete from public.user_classification_preferences learned\n  where learned.user_id = current_user_id;\n  delete from public.user_category_choices choice\n  where choice.user_id = current_user_id;\n';
--     src text;
--     ddl text;
--   begin
--     select p.prosrc, pg_get_functiondef(p.oid) into strict src, ddl
--       from pg_proc p where p.oid = fn;
--     if position(addition in src) > 0 then
--       execute replace(ddl, src, replace(src, addition, ''));
--     end if;
--   end;
--   $rollback$;

do $migration$
declare
  fn regprocedure := 'public.reset_user_financial_data_for_actor(uuid)'::regprocedure;
  anchor constant text := E'  delete from public.user_category_preferences preference\n  where preference.user_id = current_user_id;\n';
  addition constant text := E'  delete from public.user_classification_preferences learned\n  where learned.user_id = current_user_id;\n  delete from public.user_category_choices choice\n  where choice.user_id = current_user_id;\n';
  src text;
  ddl text;
begin
  select p.prosrc, pg_get_functiondef(p.oid) into strict src, ddl
    from pg_proc p where p.oid = fn;
  -- Applied already: nothing to do.
  if position(addition in src) > 0 then
    return;
  end if;
  -- Fail the migration rather than silently leave learning data behind.
  if position(anchor in src) = 0 then
    raise exception 'Unexpected reset function definition: %', fn;
  end if;
  execute replace(ddl, src, replace(src, anchor, anchor || addition));
end;
$migration$;
