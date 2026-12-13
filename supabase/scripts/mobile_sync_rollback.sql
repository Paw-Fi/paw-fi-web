-- Rollback for the 2026-12-11 mobile read release. Not a migration: run by
-- hand, one numbered block at a time, only for the step being rolled back.
-- Blocks are ordered newest step first. None of them deletes a transaction.
--
-- Before block 3 or 4, make sure no released app build depends on what the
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
--    wrapper: re-run 20261212131000 afterwards unless block 3 is intended.

-- 2. 20261212140000_wallet_ledger_totals.sql
--    The list-wallets of this release calls the function and has no
--    fallback: first redeploy the list-wallets from before commit e4daa608,
--    which reads the ledger in pages when the function is missing. Then:
-- drop function if exists public.get_wallet_ledger_totals_v1(uuid, uuid, uuid[], text, date);

-- 3. 20261212131000_transaction_read_contract.sql
--    Restores the previous page and summary, in this order. The layers under
--    v6 must exist: do this before block 1's drop, or after restoring them.
--    a. Drop the release's page first: its 17th argument has a default, so
--       next to the old 16-argument page every call would be ambiguous.
-- drop function if exists public.get_user_transactions_page_v6(
--   uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
--   date, date, integer, date, timestamptz, text, boolean);
--    b. Re-run from 20261210130000_transaction_save_key_read_payloads.sql
--       the get_user_transactions_page_v6 definition with its revoke and
--       grant (lines 58-93), and from 20260815120000 the
--       get_user_transactions_summary_v2 definition (same signature: it
--       replaces in place and keeps its grants).
--    c. Then:
-- drop function if exists public.get_user_profile_snapshot_v1(uuid);
-- drop function if exists public.transaction_matches_search(text, text, text, text, bigint);

-- 4. 20261212130000_mobile_sync_revisions.sql
--    Only once no released build calls mobile_sync_pull_v1.
--    The transfer removal notes keep their new shape (no account foreign
--    key, nullable creator, appended rows, the scope-change trigger and the
--    rewritten record_account_transfer_sync_delete): the old function
--    upserted on an id key that appended notes no longer satisfy. The old
--    reader, get_mobile_transfer_delta_v1, reads them unchanged; a repeated
--    id is a repeated removal.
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
drop table if exists public.mobile_sync_retention;
-- Dropping a column drops the indexes built on it.
alter table public.expenses drop column if exists sync_revision;
alter table public.account_transfers drop column if exists sync_revision;
alter table public.account_transfer_sync_tombstones drop column if exists sync_revision;
notify pgrst, 'reload schema';
commit;

-- 5. 20261212124000_transaction_edit_baselines.sql
--    Do not roll back: the previous bulk_update_transactions failed on every
--    call (`return query select unnest(...)` does not match setof
--    public.expenses) and let a batch reach another member's private
--    transaction. Fix forward. The late-edit checks in update-expense,
--    update-transactions-batch and update-wallet-transfer act only on
--    requests that carry a `baseline`, which only this release's mobile and
--    desktop builds send: if they misbehave, halt those builds and fix
--    forward. Do not redeploy the previous update-expense or
--    update-transactions-batch to remove them: the same deployments carry
--    the privacy fixes of block 8 (for the batch, in the same commit).

-- 6. 20261212123500_authorization_hardening.sql (and the feature-flags-check,
--    update_guest_session and save-transactions-batch changes)
--    Do not roll back: it would let anyone holding the public key read
--    binding codes, link a phone to any account, read other users'
--    subscriptions, chats and envelope spending, and run maintenance jobs.
--    If a legitimate caller of a function that is now service-role only
--    turns up, re-grant that one function to that one role, for example:
-- grant execute on function public.get_subscription_plan_features(text) to authenticated;
--    and record why. Never re-grant to anon without the same review.

-- 7. 20261212123000_notification_privacy.sql and acknowledge-income
--    Do not roll back: notification rows would again show every member other
--    pairs' settlement balances and private transactions, and any client
--    could write pushed notifications into any Space. Redeploying the
--    previous acknowledge-income reopens its body-named user: fix forward.

-- 8. 20261212122000_settlement_privacy.sql and the Edge Function guards
--    (update-expense, delete-expense, households-compute-splits, save-income)
--    Do not roll back: it would show members other members' private
--    transactions through splits, settlements and notifications again, and
--    let them edit or delete them. If a function misbehaves, fix forward.
--    If a client turns out to insert split groups directly, recreate only
--    the "Members can create split groups" policy from
--    20251021_households_joint_accounts.sql.

-- 9. 20261212121000_normalize_contact_owned_expenses.sql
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

-- 10. 20261212120000_mobile_read_privacy_parity.sql
--    Do not roll back: it would let members read each other's restricted
--    transactions again. If one of its functions misbehaves, fix forward.
