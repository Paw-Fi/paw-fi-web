-- Rollback for the 2026-12-11 mobile read release. Not a migration: run by
-- hand, one numbered block at a time, only for the step being rolled back.
-- Blocks are ordered newest step first. None of them deletes a transaction.
--
-- Before block 2 or 3, make sure no released app build depends on what the
-- block removes: lower app_version_config.latest_version (or clear
-- force_update) first if the new build must be withdrawn.

-- Running the whole file does nothing: copy the block you need.
\echo 'mobile_sync_rollback.sql: nothing was executed. Run one block by hand.'
\quit

-- 1. after_forced_update/drop_legacy_mobile_reads.sql, once pushed as a
--    migration after the forced update.
--    The dropped functions and indexes are recreated by re-running, in this
--    order, the function definitions in:
--      20260507120000_mobile_delta_v1.sql
--      20260719104623_mobile_delta_v2_classification_fields.sql
--      20260719151000_plaid_recurring_transaction_badges.sql
--      20260722122000_surface_parent_recurring_id_in_mobile_feeds.sql
--      20260726140000_recurring_occurrence_transaction_feed_v5.sql
--      20261001121000_account_transfer_time_read_sync.sql
--      20260916130005_include_merchant_identity_in_user_analytics.sql
--      20261210130000_transaction_save_key_read_payloads.sql
--    and then 20261212120000_mobile_read_privacy_parity.sql again, so the
--    recreated delta and page functions keep the privacy rule.
--    20261210130000 redefines get_user_transactions_page_v6 as the old
--    wrapper: re-run 20261212131000 afterwards unless block 2 is intended.

-- 2. 20261212131000_transaction_read_contract.sql
--    Restores the previous page and summary: re-run the definitions of
--    get_user_transactions_page_v6 from 20261210130000 and
--    get_user_transactions_summary_v2 from 20260815120000 (the layers under
--    v6 must exist: do this before block 1's drop, or after restoring them).
--    Then:
-- drop function if exists public.get_user_profile_snapshot_v1(uuid);
-- drop function if exists public.transaction_matches_search(text, text, text, text, bigint);

-- 3. 20261212130000_mobile_sync_revisions.sql
--    Only once no released build calls mobile_sync_pull_v1.
begin;
select cron.unschedule('prune-mobile-sync-tombstones');
drop trigger if exists mobile_sync_stamp_revision on public.expenses;
drop trigger if exists mobile_sync_record_delete on public.expenses;
drop trigger if exists mobile_sync_record_scope_change on public.expenses;
drop trigger if exists mobile_sync_stamp_revision on public.account_transfers;
drop trigger if exists mobile_sync_stamp_revision on public.account_transfer_sync_tombstones;
drop function if exists public.mobile_sync_pull_v1(uuid, bigint, bigint, uuid, integer, boolean);
drop function if exists public.mobile_sync_index_v1(uuid, text, uuid, uuid, integer);
drop function if exists public.mobile_sync_rows_v1(uuid, text, uuid[]);
drop function if exists public.mobile_sync_transaction_json(public.expenses, uuid);
drop function if exists public.mobile_sync_transfer_json(public.account_transfers);
drop function if exists public.mobile_sync_visible_expenses(uuid);
drop function if exists public.mobile_sync_visible_transfers(uuid);
drop function if exists public.mobile_sync_epoch();
drop function if exists public.prune_mobile_sync_tombstones(interval);
drop function if exists public.record_expense_sync_scope_exit();
drop function if exists public.mobile_sync_stamp_revision();
drop table if exists public.expense_sync_tombstones;
-- Dropping a column drops the indexes built on it.
alter table public.expenses drop column if exists sync_revision;
alter table public.account_transfers drop column if exists sync_revision;
alter table public.account_transfer_sync_tombstones drop column if exists sync_revision;
notify pgrst, 'reload schema';
commit;

-- 4. 20261212121000_normalize_contact_owned_expenses.sql
--    Stops further normalization. Owners already set stay set: each was taken
--    from the row's own contact link, and the mobile app that shipped before
--    this release could not store a row without one.
-- begin;
-- drop trigger if exists normalize_expenses_of_linked_contact on public.user_contacts;
-- drop trigger if exists set_contact_owned_expense_owner on public.expenses;
-- drop function if exists public.normalize_expenses_of_linked_contact();
-- drop function if exists public.normalize_contact_owned_expenses(uuid);
-- drop function if exists public.set_contact_owned_expense_owner();
-- commit;

-- 5. 20261212120000_mobile_read_privacy_parity.sql
--    Do not roll back: it would let members read each other's restricted
--    transactions again. If one of its functions misbehaves, fix forward.
