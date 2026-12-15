-- Holds category rules written straight to the table by older app versions.
-- Apply only once the app version that manages rules through the
-- manage-user-categories function is in the stores. Requires
-- 20261209130000_category_learning.sql (the held column).
--
-- Older apps created a rule from a prompt shown after a single edit. Such a
-- rule is kept and shown to the user as held, but is not applied until the
-- user activates it. The write itself always succeeds, so an older app never
-- sees an error for it.
--
-- Rollback (rules already held stay held until the user activates or removes
-- them):
--   drop trigger if exists hold_legacy_category_rule on public.user_category_remaps;
--   drop function if exists public.hold_legacy_category_rule();
begin;
set local lock_timeout = '5s';

create function public.hold_legacy_category_rule() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_client text;
begin
  -- Moneko edge functions name themselves in this header, as the trigger
  -- capture_legacy_transaction_save already relies on. Anything else is a
  -- direct client write. Unreadable headers count as a direct client write
  -- instead of failing it.
  begin
    v_client := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb
      ->> 'x-client-info';
  exception when others then
    v_client := null;
  end;
  if v_client in ('moneko-manage-user-categories', 'moneko-update-expense') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.held := true;
  else
    new.to_category_name := old.to_category_name;
    new.held := old.held;
  end if;
  return new;
end;
$$;
revoke all on function public.hold_legacy_category_rule() from public, anon, authenticated;

create trigger hold_legacy_category_rule
  before insert or update on public.user_category_remaps
  for each row execute function public.hold_legacy_category_rule();

commit;
