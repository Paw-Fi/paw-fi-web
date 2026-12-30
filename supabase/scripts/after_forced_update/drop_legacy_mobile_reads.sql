-- NOT A MIGRATION YET. Kept out of supabase/migrations so that the release's
-- migration push cannot apply it together with the rest. Once the forced
-- update has been adopted (see 07_release_preflight.sql, check 7), copy it
-- into supabase/migrations with a timestamp later than every migration
-- applied by then, and push it on its own.
--
-- Remove the transaction reads that only superseded mobile versions called.
--
-- Run this LAST, after the minimum app version has been raised and old
-- installs have had time to update: an install older than the forced version
-- that is still running will get "function not found" from its background
-- sync and its analytics load once this is applied. Nothing here is called by
-- the current mobile app, the desktop app, the web app, the bots or any Edge
-- Function (checked against every caller in the four codebases); the
-- wrappers below call only each other.
--
-- Removing them is also the last privacy step: after this, no function that
-- an old client could call returns transaction rows in bulk.
--
-- Four of the timestamp indexes on expenses serve only the old delta, and two
-- more only the month-over-month read. Every transaction write has to maintain
-- them. supabase/scripts/mobile_read_diagnostics/07_release_preflight.sql shows
-- how often each was scanned; run it first.
--
-- Two indexes named after the old delta stay, because today's reads use them
-- (Production, 24 to 25 December 2026): idx_expenses_mobile_delta_user_changed
-- 40,932 times, idx_expenses_mobile_delta_household_changed 677 times.
--
-- A function in the list that is already gone (20261230200000 drops some of
-- them) is skipped.
begin;

do $$
declare
  v_function record;
begin
  for v_function in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = any (array[
        -- Timestamp delta and its wrappers; replaced by mobile_sync_pull_v1.
        'get_mobile_delta_v1', 'get_mobile_delta_v2', 'get_mobile_delta_v3',
        'get_mobile_delta_v4', 'get_mobile_delta_v5', 'get_mobile_delta_v6',
        'get_mobile_transfer_delta_v1',
        -- Layers under the transaction page; v6 is one function now.
        'get_user_transactions_page_v1', 'get_user_transactions_page_v2',
        'get_user_transactions_page_v3', 'get_user_transactions_page_v4',
        'get_user_transactions_page_v5', 'get_bounded_transactions_page_v1',
        'get_user_transactions_summary_v1',
        -- The whole personal history in one reply; replaced by the synced
        -- local copy and get_user_profile_snapshot_v1.
        'get_user_analytics', 'get_user_analytics_v2',
        -- Superseded versions nothing calls, and the month-over-month read
        -- whose only caller (an unreachable mobile widget) was removed.
        'get_home_mom_transactions_v1', 'get_home_mom_transactions_v2',
        'get_home_mom_transactions_v3', 'get_home_mom_transactions_v4',
        'get_home_mom_transactions_v5',
        'list_recurring_occurrences_v1',
        -- Helpers of the functions above.
        'enrich_wallet_transfer_time_items', 'enrich_transaction_save_key_items'
      ])
  loop
    execute 'drop function ' || v_function.signature;
  end loop;
end;
$$;

drop index if exists public.idx_expenses_mobile_delta_contact_changed;
drop index if exists public.idx_expenses_mobile_delta_user_deleted_changed;
drop index if exists public.idx_expenses_mobile_delta_contact_deleted_changed;
drop index if exists public.idx_expenses_mobile_delta_household_deleted_changed;
drop index if exists public.idx_account_transfers_personal_delta;
drop index if exists public.idx_account_transfers_household_delta;
drop index if exists public.idx_account_transfer_tombstones_personal_delta;
drop index if exists public.idx_account_transfer_tombstones_household_delta;
-- Built for the month-over-month read above.
drop index if exists public.idx_expenses_home_owned_user_date;
drop index if exists public.idx_expenses_home_owned_contact_date;

notify pgrst, 'reload schema';

commit;
