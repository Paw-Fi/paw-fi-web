# Phase 3 final independent migration audit

December 16, 2026 · Europe/Dublin

**Overall verdict — NO-GO for Production deployment.** The final 48-file chain passed both the clean and uninterrupted populated PostgreSQL 15.8 rehearsals. Dev still has 16 pending versions and the protected Dev command cannot accept two independently verified applied migrations under its current trust model. The release needs verified ordering for the existing and new backend handlers, including a disposition for the already unavailable Web export endpoint.

| Decision | Result |
|---|---|
| Ready for manual Dev deployment | **Hold.** The live ledger and the independent CLI dry run align. The existing operational wrapper blocks on missing trusted records, and the final first-party command and guard need to recognize the audited evidence. |
| Production SQL rehearsed on restored data | **Pass.** One uninterrupted CLI push applied all 47 pending files in 8.849 seconds, with final ledger and repeat checks clean. Three preserved expense exceptions have documented visibility and balance behavior. |
| Production ready for authorized deployment | **No.** Requires verified manual Dev deployment, closing the mixed-version release gates, a fresh backup and preflight, and the owner’s specific Production authorization. |

## Source and live ledger integrity

The migration manifest is `3a8c142dcc7b25d0d6ab85c0120073edc8677ae43fe6d5786c98a5ff2bc623f4`. Every current filename and SHA-256 matched the published 48-file manifest and the isolated copy. The 425 archived files match the Git blobs in `f683c679`. Both earlier timeout-workaround drafts are absent from this release. The two versions added since the previous 46-file inventory are the continuation guard `20261215120100` and the wallet settled-expense check `20261217103000`. The two changed existing files are Unified Pockets and its previously undeployed follow-up. The follow-up computes timezone conversions once per distinct stored timezone and reuses them across affected owners and members. [Pinned migration manifest](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/published-manifest.sha256) · [Unified Pockets](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261215120000_pockets_unified_system.sql) · [Optimized follow-up](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261215123000_pockets_unified_followup.sql) · [Continuation guard](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261215120100_pockets_unified_continuation_guard.sql)

| Checkout | HEAD | Changed paths at pin |
|---|---|---:|
| Mobile, `main` | `c109dcedec3619f50a11e44d131555641819b775` | 72 |
| Desktop, `main` | `4c22b885d52f76434f6601d9fb9e798a48cab9f7` | 49 |
| Web, `production` | `6c59dc3d32dd8ad7a1ef355a115c61cf530b7cd2` | 110 |

Those counts include existing staged, unstaged and untracked work, including the earlier readiness report. Verified source and changed-file hashes were recorded locally. The development-agent Mobile and Desktop pass counts remain reported results because there is no corresponding signed, complete three-repository worktree manifest at integrated QA time. The migration manifest itself matches exactly. Independent focused checks passed for the Mobile editor and assignment code (39), Desktop Pocket and transfer contracts (41), backend Pocket contracts (45), and transfer and single-save Edge handler contracts (44). The native-currency-only Mobile edit behavior passed the exact editor tests. Desktop currently imports the untracked mascot image, so release packaging must include it. [Mobile editor test](/Users/charles/side-projects/Moneko/moneko-mobile/test/features/pockets/presentation/widgets/edit_pocket_envelope_sheet_v2_test.dart:302) · [Desktop asset import](/Users/charles/side-projects/Moneko/moneko-desktop/src/features/pockets/pages/pockets-page.tsx:128) · [Mobile output](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/mobile-pocket-tests.txt) · [Desktop output](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/desktop-contract-tests.txt) · [Handler output](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/backend-transition-handler-tests.txt) [Worktree pins](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/worktree-pins.txt) · [Pocket regression log](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/native-api-pocket-regression-deno.txt)

**Dev `qbuynyxyemigtnvdujts`.** There are 32 canonical ledger rows including the ledger-adopted baseline, which explains the development report of 31 forward migrations. All 32 stored statement sequences matched the source when independently parsed into PostgreSQL statements, including all 19 Unified Pockets statements and all three Siri statements. The 30 earlier files also retain trusted Phase 2 checksums. The current tool labels the Siri and Unified Pockets rows `Unverified` because its trust store knows only Phase 2 evidence and its own verified deployment records. It did not classify them as hash conflicts. The existing wrapper still rejects the protected dry run. A separate read-only CLI invocation, after exact ledger statement verification, listed the expected 16 files and performed no writes. [Statement comparison](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/ledger-integrity.txt) · [Wrapper result](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-dev-cli-dry-run.txt) · [Read-only CLI check](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-dev-independent-dry-run.txt)

**Production `pbopcsmrcykdzbilpilf`.** Fresh project-pinned, TLS-verified read-only inspection found 19 legacy ledger versions and zero canonical versions. The current public catalog matches the verified baseline snapshot at all 131 relations, 1,646 columns and 570 constraints. Current legacy ledger tracking must be reconciled before the normal CLI dry run can show the forward list. The baseline is a ledger-only adoption candidate. The existing broad budget policies still require the canonical cleanup even where some type-aware policies already exist. Dev-specific prep remains excluded. [Exact inventory](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/final-inventory.json) · [Production read-only capture](/Users/charles/.local/share/moneko-db/phase3-private-prod/20261216T072024.560089Z/verified-target.txt) · [Supabase CLI migration reference](https://supabase.com/docs/reference/cli/supabase-migration-list)

### Exact active versions, current status and observed timings

Production's `Pending` column is the expected CLI disposition after the verified baseline is adopted and the legacy ledger is reconciled. Timing is elapsed wall-clock between successive CLI announcements, so it includes execution and per-file CLI overhead. Baseline timing is omitted because it was adopted in the populated restore.

| Canonical file | Live Dev | Live Production | Populated elapsed |
|---|---|---|---:|
| `20261205000000_production_schema_baseline.sql` | Recorded, 3838/3838 statements | Ledger-only baseline adoption | — |
| `20261209120000_user_category_choices.sql` | Recorded, 9/9 statements | Pending | 49 ms |
| `20261209130000_category_learning.sql` | Recorded, 20/20 statements | Pending | 111 ms |
| `20261209135000_reset_category_learning.sql` | Recorded, 1/1 statements | Pending | 16 ms |
| `20261209140000_hold_legacy_category_rules.sql` | Recorded, 6/6 statements | Pending | 16 ms |
| `20261210120000_recurring_lifecycle.sql` | Recorded, 92/92 statements | Pending | 270 ms |
| `20261210130000_transaction_save_key_read_payloads.sql` | Recorded, 13/13 statements | Pending | 28 ms |
| `20261210140000_shared_subscription_seat_availability.sql` | Recorded, 4/4 statements | Pending | 9 ms |
| `20261211100000_pockets_v2_foundation.sql` | Recorded, 96/96 statements | Pending | 154 ms |
| `20261211101000_pockets_v2_persistence.sql` | Recorded, 17/17 statements | Pending | 122 ms |
| `20261211102000_pockets_v2_calculations.sql` | Recorded, 18/18 statements | Pending | 117 ms |
| `20261212090000_pockets_v2_explicit_selection.sql` | Recorded, 29/29 statements | Pending | 200 ms |
| `20261212120000_mobile_read_privacy_parity.sql` | Recorded, 14/14 statements | Pending | 66 ms |
| `20261212121000_normalize_contact_owned_expenses.sql` | Recorded, 16/16 statements | Pending | 261 ms |
| `20261212122000_settlement_privacy.sql` | Recorded, 19/19 statements | Pending | 36 ms |
| `20261212123000_notification_privacy.sql` | Recorded, 29/29 statements | Pending | 52 ms |
| `20261212123500_authorization_hardening.sql` | Recorded, 26/26 statements | Pending | 76 ms |
| `20261212124000_transaction_edit_baselines.sql` | Recorded, 11/11 statements | Pending | 70 ms |
| `20261212130000_mobile_sync_revisions.sql` | Recorded, 69/69 statements | Pending | 448 ms |
| `20261212131000_transaction_read_contract.sql` | Recorded, 16/16 statements | Pending | 147 ms |
| `20261212140000_wallet_ledger_totals.sql` | Recorded, 6/6 statements | Pending | 10 ms |
| `20261212150000_receipt_reads_own_folder.sql` | Recorded, 5/5 statements | Pending | 10 ms |
| `20261212151000_personal_budgets_stay_personal.sql` | Recorded, 18/18 statements | Partial effects, pending | 27 ms |
| `20261212153000_desktop_app_version_platform.sql` | Recorded, 5/5 statements | Pending | 10 ms |
| `20261212154000_homepage_testimonials_contract.sql` | Recorded, 12/12 statements | Pending | 14 ms |
| `20261212155000_pocket_envelope_child_foreign_keys.sql` | Recorded, 5/5 statements | Pending | 8 ms |
| `20261212160000_recurring_confirmation_drops_series_import_key.sql` | Recorded, 3/3 statements | Pending | 107 ms |
| `20261212161000_recurring_occurrence_edit_can_unassign_wallet.sql` | Recorded, 4/4 statements | Pending | 16 ms |
| `20261212162000_bank_connection_list_keeps_logo_url.sql` | Recorded, 2/2 statements | Pending | 11 ms |
| `20261212163000_referral_acceptance_count_contract.sql` | Recorded, 4/4 statements | Pending | 7 ms |
| `20261214120000_siri_spending_snapshot.sql` | Recorded, 3/3 statements | Pending | 5 ms |
| `20261215120000_pockets_unified_system.sql` | Recorded, 19/19 statements | Pending | 38 ms |
| `20261215120100_pockets_unified_continuation_guard.sql` | Pending | Pending | 15 ms |
| `20261215121000_atomic_chat_session_writes.sql` | Pending | Pending | 11 ms |
| `20261215122000_pocket_period_privacy_result_type.sql` | Pending | Pending | 22 ms |
| `20261215123000_pockets_unified_followup.sql` | Pending | Pending | 3,808 ms |
| `20261216130000_space_membership_write_guards.sql` | Pending | Pending | 14 ms |
| `20261216140000_recurring_occurrence_undo_fixes.sql` | Pending | Pending | 146 ms |
| `20261217100000_space_expense_manager_permissions.sql` | Pending | Pending | 10 ms |
| `20261217101000_settled_expense_delete_guard.sql` | Pending | Pending | 12 ms |
| `20261217102000_former_member_settlement_pair.sql` | Pending | Pending | 32 ms |
| `20261217103000_wallet_settled_expense_check.sql` | Pending | Pending | 10 ms |
| `20261217110000_wallet_transfer_v2.sql` | Pending | Pending | 312 ms |
| `20261217120000_pocket_track_automatically_clears_decisions.sql` | Pending | Pending | 79 ms |
| `20261217120100_pocket_explicit_selection_single_pocket.sql` | Pending | Pending | 92 ms |
| `20261217140000_recurring_timezone_interpretation.sql` | Pending | Pending | 93 ms |
| `20261217141000_recurring_template_edits_keep_due_terms.sql` | Pending | Pending | 82 ms |
| `20261217142000_recurring_template_split_owns_amount.sql` | Pending | Pending | 137 ms |

### The 19 Production legacy ledger entries

- `20250929091358` — `create_tables`
- `20250929091412` — `add_avatar_customization`
- `20250929091513` — `add_chat_rls_policies`
- `20250929093220` — `add_service_role_chat_policies`
- `20250929094613` — `create_ai_coaching_sessions`
- `20250929095202` — `restore_missing_tables_batch_1`
- `20250929095217` — `restore_missing_tables_batch_2`
- `20250929095233` — `restore_missing_tables_batch_3`
- `20250929095247` — `restore_missing_tables_batch_4`
- `20250929095304` — `restore_missing_tables_batch_5`
- `20250929100253` — `revert_restore_tables`
- `20250929102217` — `add_missing_user_status_field`
- `20250929102343` — `remove_unnecessary_status_field`
- `20250929102414` — `remove_problematic_user_triggers`
- `20250929102640` — `fix_users_table_match_dev`
- `20250929102705` — `disable_rls_on_users_to_match_dev`
- `20250929102719` — `disable_rls_on_chat_tables_to_match_dev`
- `20250929102745` — `remove_all_rls_policies_to_match_dev`
- `20250929103052` — `add_missing_pg_cron_extension`

## Uninterrupted PostgreSQL 15.8 rehearsal

The previously verified private 274,655,080-byte archive was rehashed to `6248f6e39f8141bf9193c3196d30b275b79d340f6c2e77a239361a6241898ab3` and restored from scratch on `public.ecr.aws/supabase/postgres:15.8.1.085` with CLI 2.113.0. The Docker network was internal, the database route was loopback through the local proxy, cron workers were disabled, and outbound hooks, Vault data and related integration queues were excluded. The restore emitted zero errors. The local-only sequence verified and reconciled exactly 19 legacy entries, adopted only the baseline, checked all 47 pending filenames, and applied them in one push. The checkout SQL and 60-second timeout were unchanged. The Pocket follow-up took **3.808 seconds**. Final ledger count was **48**, and both dry run and repeat push returned `upToDate: true, migrations: []`. The disposable database and network were removed after evidence capture. [Backup verification](/Users/charles/.local/share/moneko-db/phase3-private-prod/20261215T152901.767601Z/backup-evidence.json) · [Populated audit evidence](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/populated/result.json) · [All per-migration timings](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/populated/push-timings.json) · [Post-push ledger and repeat commands](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/populated/repeat.txt)

The separate clean replay started from an empty application database, applied all 48 files and ended at `20261217142000`. An initial stock-image attempt exposed that managed Auth and Storage were incompletely provisioned. The fresh successful fixture supplied the hosted Auth helper and Storage metadata columns before running the unchanged migration pin. Both repeat commands reported zero pending. [Clean setup SQL](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/clean-managed.sql) · [Clean replay ledger](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/clean-ledger.txt) · [Clean repeat push](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/clean-repeat-push.txt)

This was private logical recovery for database contents and metadata. Hosted disaster recovery, Storage object bytes, and recovery time on the hosted platform remain outside the verified restore.

## Financial data and historical exceptions

The populated audit fingerprinted all original columns across 134 tables and 3,186,331 rows, spanning the public schema and selected Auth and Storage tables. It found zero removed original tracked rows. The live snapshot already had 298,186 expenses and income, 11,013 wallets and 1,008 transfers, so use fresh counts at cutover. The fresh Production backfill check found zero invalid transfer principals, zero timezone rewrites and zero Shared Space owner alignment changes. [Latest aggregate preflight](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-prod-release-gates.txt)

Original expenses, income, wallets, transfer principals, 165 tombstones, recurring occurrences, budgets, Pockets, household membership, settlement tables, subscriptions, referrals and Storage metadata were checked. Ninety-six existing expense rows changed, each only in the intended `user_id` and the rebuild of its derived `import_semantic_key`. The transfer migration added 1,006 equal destination principals with the source currency and rate 1. It added zero fees and changed no original transfer fields. All 165 tombstones retained their original fields. The cap, permission and privacy changes required no data cleanup. The Pocket decision rewrites started from the empty new decision tables, the known FX source had one day with no conflicts, and the app version configuration kept its original records. New columns and tables were checked with targeted probes. Expense dates, amounts, currencies, scope and wallet relationships were preserved.

| Restored records | Quantity |
|---|---:|
| Expenses and income | 297,821 |
| Wallets | 11,004 |
| Legacy transfers | 1,006 |
| Recurring occurrences | 8,074 |
| Budgets and envelopes | 16,387 and 35,799 |
| Pocket allocation and category-link rows | 41,170 and 163,259 |
| Historic allocation and category-link orphans | 5,537 and 22,180 |

All three linked ownership exceptions kept their original records and issue rows. The migration recorded SQLSTATE `23514` because all three existing currencies fail the three-letter requirement and differ from the linked wallet currency. Preserve the currencies and their financial records. The wallet ledger filters expenses by matching currency, so these rows are excluded from that wallet-currency amount under both definitions. Legacy linked-contact transaction reads still have an explicit visibility path. In the supplemental native SQL test, the linked user’s unfiltered personal transaction page returned all three records. The wallet-currency-filtered page returned zero. All three pointed to the same wallet, whose opening balance and expense, income and transfer totals exactly matched the earlier ledger formula. The retained records stayed visible in the unfiltered feed and left the wallet’s established currency totals unchanged. [Supplemental SQL and results](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/supplement/result.json) These are pre-existing historical exceptions. Retaining them is safe for this migration because the rows and their existing visibility and wallet behavior are preserved. Correcting their amounts, currency or ownership would require source evidence and separate approval.

The Pocket orphan rows were preserved. Both new FKs remained `NOT VALID`. Pocket calculation joins through existing, matched envelopes and budget scope. An orphan child has no valid envelope to join and cannot contribute to current totals. Keep the constraints in their verified state during cutover. [Financial and data-state evidence](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/populated/result.json) · [Legacy wallet currency filter](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261212140000_wallet_ledger_totals.sql:56) · [Current wallet ledger](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261217110000_wallet_transfer_v2.sql:689)

## Pockets rollout and the interim hourly job

The final state defaults to Unified Pockets. The sampled decision and multi-currency start dates were `-infinity` even with zero activation rows. All **8,224** persistence boundaries matched the independent per-user reference, including 6,924 personal and 1,300 shared. §3 and §5 of the production verification SQL returned the expected role-grant outcomes and zero inappropriate continued months, duplicates, earlier-than-saved-ahead fills, or skipped boundaries. Across 112 authenticated month reads in 55 Spaces, no errors or nonzero Pocket spend differences were observed. The 20 changes were zero-ledger presentation entries and all 112 reads were under eight seconds on the isolated sample. The native supplemental rollback-only test verified the assignment and persistence kill switches. Both turned off and on-read continuation returned zero while disabled. The 45 PGlite contract regressions cover dated explicit FX, automatic category/currency tracking, mutual exclusivity, native-currency policy, continuation and permission paths. [Repository verification SQL](/Users/charles/side-projects/Moneko/moneko-web/supabase/verification/pockets_unified_system_checks.sql) · [Pocket regression log](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/native-api-pocket-regression-deno.txt)

Dev’s scheduled job `43`, `continue-pocket-months`, was active at the 07:20 UTC capture. The last inspected history had **22 runs**, 21 successful and one timeout. **68 December continuation rows** fell in those execution windows, including 64 personal, three Shared and one Portfolio. Time-window attribution is strong circumstantial evidence because copied rows use the transaction time. The source ledger, all §5 consistency checks and the inferred 79 Dev boundaries showed no malformed continuation effects. Preserve those budgets and keep the hourly job removal as the first pending Dev migration. The Production restore recorded no execution of that job and ended with both job and function absent. Retiring it after `120000` and before `121000` reduces the window to adjacent migration commits. A separate local executing-command test observed the exact pg_cron query running under the migration role. The pinned guard ended it and removed the job and function in 731 milliseconds. [Executing-job test](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/supplement/result.json) [Dev read-only job evidence](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-dev-pocket-jobs.txt) · [Exact guard SQL](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261215120100_pockets_unified_continuation_guard.sql)

## Compatibility and release sequence

**Do not expose new write payloads until the compatible handlers have passed smoke checks.** The downloaded live Production `save-expense` v166 and `save-income` v132 do not consume `pocketId`. The inspected wallet create v69 and update v27 directly write the old transfer columns and do not implement transfer v2 fields or fee creation. A new client reaching those handlers during the gap can save an expense without its intended Pocket or omit transfer information. The database provides version-1 transfer defaults to the old writers. The new handlers and current mutation RPC provide the v2 fee and destination contract. The existing recurring confirmation handler v18 calls the legacy RPC by its existing named arguments. Keep that request compatible and recheck confirmation, undo and template due-term edits in the Dev smoke matrix. [Pinned deployed-bundle probes](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/deployed-contracts.txt) · [Upcoming expense handler](/Users/charles/side-projects/Moneko/moneko-web/supabase/functions/save-expense/index.ts:547) · [Version-1 transfer defaults](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261217110000_wallet_transfer_v2.sql:101)

Use the owner’s order. Apply the database changes with old clients and compatible old endpoints still available. After verifying the ledger and schema, release compatible backend handlers and run the actual mixed-version checks for older clients and the new versions. Release the supported client builds afterwards and enforce a minimum version only once all required platforms can install and smoke tests pass. Present app version settings show a current iOS/Android `5.1.0` minimum. Preserve the settings during migration. The Pocket rollout begins when the database version commits, so scheduling the new clients before the verified backend would leave a write-loss window even while activation rows are empty.

### Web and backend workstream handoff

| Removed source endpoint | Current reachable path and action |
|---|---|
| `premium-dashboard-summary` | Dormant. The premium summary hook exists and its dashboard home import and render are commented out. The linked route renders an under-development screen. Already absent from Production. |
| `premium-export-center` | Reachable from `/dashboard/export/` for entitled users. The manager loads jobs and allows export and download through the removed endpoint. Already absent from Production. Owner disposition and smoke testing are required before promising this path in the release. |
| `chat_stream` | Reachable from the dashboard advisor and educator send flows. The source removal has left deployed Production v134 available. Keep it until the replacement path is verified. |
| `update_guest_session` | Present in an exported conversation-service helper with no active caller found. Production v77 is still deployed. Check older app bundles before retirement. |
| Other removed-source paths | Signed-in dashboard chat uses `chat_sessions` v119. A deprecated, uncalled direct-message helper references `chat_messages` v121. Portfolio and settings use `dashboard-views` and `dashboard-templates`, both active v82. The source also registers onboarding and financial-profile routes whose three old endpoints are already absent from Production. Preserve the active dependencies and have the Web owner triage the unavailable paths. |

No deletion of deployed functions is part of the migration procedure. A fresh authentication smoke test for retained old routes belongs in Dev and in the controlled Production cutover before frontend changes. For the backend owner, confirm ready-to-deploy builds for `save-expense`, `save-income`, transfer create/update/delete, expense edits, split authorization, recurring operations, notifications and older active Web chat before promoting clients. Source inspection establishes the payload mismatch and path reachability. It leaves hosted authentication, active client behavior through the cutover and app-store availability unverified. [Dashboard Chat wiring](/Users/charles/side-projects/Moneko/moneko-web/src/components/performance/dashboard-route-component.tsx:961) · [Conversation functions](/Users/charles/side-projects/Moneko/moneko-web/src/services/conversation-service.ts:114) · [Export manager route](/Users/charles/side-projects/Moneko/moneko-web/src/routes/dashboard/export/index.tsx:6) · [Guest-session helper](/Users/charles/side-projects/Moneko/moneko-web/src/services/conversation-service.ts:380) · [Disabled premium dashboard route](/Users/charles/side-projects/Moneko/moneko-web/src/components/performance/dashboard-home-route-component.tsx:5) · [Onboarding route](/Users/charles/side-projects/Moneko/moneko-web/src/routes/onboarding/index.tsx:168)

## Manual Dev procedure

**Current stop.** The operator may run the read-only commands now. The guarded write path needs an auditable trust record for the two verified source hashes and applied SQL comparisons. The installed `supabase-dev` function supports list and dry run only. Its exact guarded write form is `moneko-db deploy dev`. Keep that guard. The separate read-only check in this audit did not add trust records, fabricate a deployment event, or turn the guarded deploy on. Any operational change to the wrapper should delegate `supabase-dev db push` to the guarded command and re-run its tests. The guard adds its own session lock/ledger-check statement to the CLI stage. Review that instrumentation and compare the underlying pending SQL against the published source hashes.

1. Run the wrapper from outside the application checkout. Reverify target `qbuynyxyemigtnvdujts`, the full published manifest and all applied SQL proofs. Refresh a private Dev backup and the read-only ledger, check shared-space and fee-related writers, Pocket controls and the continuation job. Record the current number and correctness of any continued budget months for post-push comparison.
2. Run the existing read-only commands and require exactly the 16 filenames in the table or companion file. The first is `20261215120100_pockets_unified_continuation_guard.sql`; the last is `20261217142000_recurring_template_split_owns_amount.sql`. There is no Dev migration repair.

```bash
supabase-dev migration list
supabase-dev db push --dry-run
```

3. After the tool recognizes the verified evidence, personally start the reviewed guard-protected deployment and confirm only after checking the ref and exact list. The requested alias form becomes usable only if the existing shell function is wired to that guard.

```bash
moneko-db deploy dev
# Guarded alias if installed later
# supabase-dev db push
```

4. Verify 48 matching rows and zero pending with another `supabase-dev migration list` and `supabase-dev db push --dry-run`. Re-run the Pocket verification §3/§5, confirm the old hourly job and routine are gone, and compare the preflight data preservation checks. Pass the new/old handler and role smoke tests. Stop on any unexpected filenames, checksums, ledger state or data differences. [Dev pending file list](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/dev-expected.txt)

## Manual Production procedure — future owner execution

**Current stop.** The existing `supabase-prod` wrapper keeps all write forms locked, and the wrapper dry run requires an already recorded baseline. Use this sequence only after the owner has verified Dev and explicitly authorized Production. An eventual Production write gate must bind the job to the verified project `pbopcsmrcykdzbilpilf`, the complete approved migration pin and the exact expected pending list. No temporary audit directory is required to resolve the target or credentials. [Verified Production wrapper result](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-prod-wrapper-dry-run.txt)

1. Run the wrapper from outside the application checkout. Capture current catalog, ledger, scheduler and data gates via a verified read-only connection. Take and decode a fresh private logical backup, compare the ledger and baseline against this report, and confirm the hosted restore point. Verify the input pin under the authoritative checkout and check for added files as well as digest changes.

```bash
supabase-prod migration list
"$HOME/side-projects/Moneko/tools/moneko-db/phase3-capture.py" prod --backup
```

2. Coordinate a quiet window with wallet, transaction, recurring, Pocket, bank and file import writers. The live preflight sample found no queued affected jobs. Fresh read-only checks must cover `bank-sync-processor`, `file-import-worker`, `process-financial-data-reset`, recurring reminder and Pocket review jobs and queued work. Pause only the jobs and incoming writers that intersect the migration window and data gates, preserve queued work, and recheck in-flight runs. Capture the selected jobs’ IDs, active state and command hash before pausing and restore only the original state. Keep the whole push outside the interim hourly minute-23 trigger slot when practical. The migration removes that new interim job itself. [Live Production job evidence](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-prod-release-facts.txt) · [Hosted role settings](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/live-prod-roles.txt)

Run the following inspection during the approved window. Record the original command hashes and statuses. The operator-only pause and resume take the minimum selected job IDs and preserve the original schedule and command.

```sql
SELECT jobid,jobname,schedule,active,md5(command) AS command_hash
FROM cron.job
WHERE jobname IN ('bank-sync-processor','file-import-worker','check-recurring-reminders',
 'enqueue-recurring-overdue-confirmation-nudges','pockets-month-review-notifications',
 'process-financial-data-reset','process-notification-events')
ORDER BY jobname;

-- Only the operator sets these psql variables at the authorized window.
SELECT cron.alter_job(jobid, active => false) FROM cron.job
WHERE active AND jobid = ANY (:'approved_pause_job_ids'::bigint[]);

-- Resume only the job IDs that were originally active and paused by this window.
SELECT cron.alter_job(jobid, active => true) FROM cron.job
WHERE NOT active AND jobid = ANY (:'originally_active_job_ids'::bigint[]);
```

3. After the original legacy ledger has been exported and the verified baseline equivalents rechecked, the authorized operator runs exactly these ledger-only operations. The 19-version archive stays outside active deployment.

```bash
# Future owner execution only. The Production wrapper currently blocks these forms.
supabase-prod migration repair 20250929091358 20250929091412 20250929091513 20250929093220 20250929094613 \
  20250929095202 20250929095217 20250929095233 20250929095247 20250929095304 \
  20250929100253 20250929102217 20250929102343 20250929102414 20250929102640 \
  20250929102705 20250929102719 20250929102745 20250929103052 \
  --status reverted
supabase-prod migration repair 20261205000000 --status applied
```

4. Require the exact 47-file dry-run output. Before any future operator write, verify the expected project from the private target loader and the source manifest. A matching list begins at `20261209120000_user_category_choices.sql` and ends at `20261217142000_recurring_template_split_owns_amount.sql`. The baseline SQL, the archived SQL and the obsolete draft pair are excluded. [Production pending file list](/Users/charles/.local/share/moneko-db/phase3-final/independent-20261216/prod-expected.txt)

```bash
supabase-prod migration list
supabase-prod db push --dry-run
supabase-prod db push
supabase-prod migration list
supabase-prod db push --dry-run
```

5. Expect a 48-version matching ledger and zero pending. Re-run the read-only data, cron and §3/§5 proofs. Confirm baseline stayed ledger-only, the three legacy issues remain as explicitly agreed, no original money/ID/relationship loss, fees behave with the new backend and no hourly job ran. Only after a matching no-op dry run, the optional repeated operator push must report zero pending.

6. On failure stop the release and keep queued writers in an appropriate paused state. Preserve the failure trace. Export the live ledger and exact schema/data affected by the last committed version. Inspect SQL that uses explicit commits such as the continuation guard because the earlier transaction can have committed before a later statement fails. Match recorded and observed effects before resuming. Use an independently reviewed forward correction or the operator-approved recovery procedure if needed. Avoid blanket ledger repair or repeating a failed migration without an exact state comparison.

## Remaining decisions and evidence

- The protected Dev entry point must accept the two genuine applied-version proofs without weakening its checksum controls, and Dev must pass the pinned manual deployment and postflight.
- Retain the three legacy invalid-currency records and their issue entries. Any later correction needs evidence of the original denomination and a separate approval.
- The Web and backend team must keep the active deployed compatibility routes and verify the database → backend → clients transition. This audit did not redeploy any handlers, change rollout controls, or exercise store clients against the live Production database.
- The initial independent worktree inventory captured late intentional changes on all three projects. Release pins and checks must reflect the actual commit and dirty-file hashes being released. The current audit report and evidence are local artifacts, and the official migration pin remains the 48-file manifest above.
