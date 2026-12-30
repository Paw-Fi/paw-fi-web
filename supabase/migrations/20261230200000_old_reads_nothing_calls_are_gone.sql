-- Old versions of reads that nothing calls any more (clean-up after 6.0.5).
--
-- No app from 6.0.0 on, no Edge Function (6.0.3 and 6.0.5), no other database
-- function, trigger, policy, view or scheduled job uses them, and Production
-- counted no call from 24 to 25 December 2026:
--
--   get_user_transactions_page_v2 to _v5    the apps read ..._v6, which no longer
--                                           stands on the older ones
--   get_wallets_month_snapshot_v1 to _v3    the apps work a month out from its
--                                           entries; these still counted recurring
--                                           payments nobody had confirmed
--   get_home_mom_transactions_v1 and _v3    superseded by _v5
--   get_household_income_summary            superseded by _v2
--   list_recurring_occurrences_v1           superseded by _v2
--   enrich_wallet_transfer_time_items       helper of an older ..._page_v6
--
-- What apps before 6.0.0 still call stays until they are gone, see
-- supabase/scripts/after_forced_update/drop_legacy_mobile_reads.sql.
--
-- Rollback: create them again from the newest migration that has them:
-- 20261217110000 (..._page_v2, ..._snapshot_v1, enrich_wallet_transfer_time_items)
-- and 20261205000000 (the others).

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop function if exists public.get_user_transactions_page_v5(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text
);
drop function if exists public.get_user_transactions_page_v4(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text
);
drop function if exists public.get_user_transactions_page_v3(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text
);
drop function if exists public.get_user_transactions_page_v2(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text
);

drop function if exists public.get_wallets_month_snapshot_v3(
  uuid, uuid, text, date, boolean, integer
);
drop function if exists public.get_wallets_month_snapshot_v3_legacy(
  uuid, uuid, text, date, boolean, integer
);
drop function if exists public.get_wallets_month_snapshot_v2(
  uuid, uuid, text, date, boolean
);
drop function if exists public.get_wallets_month_snapshot_v1(
  uuid, uuid, text, date, boolean
);

drop function if exists public.get_home_mom_transactions_v3(
  uuid, date, date, date, timestamptz, uuid, integer
);
drop function if exists public.get_home_mom_transactions_v1(
  uuid, date, date, date, timestamptz, uuid, integer
);

drop function if exists public.get_household_income_summary(uuid, date, date, varchar);
drop function if exists public.list_recurring_occurrences_v1(uuid, uuid, date, integer);
drop function if exists public.enrich_wallet_transfer_time_items(jsonb);

notify pgrst, 'reload schema';

commit;
