# Moneko Phase 3 production migration readiness

Independent audit · December 16, 2026 · Europe/Dublin

| Decision | Verdict |
|---|---|
| Ready for manual Dev database deployment | **GO.** The installed, guarded wrapper verifies the target and the exact 16 pending files. The full isolated integration run passed. Follow the quiet-window and postflight procedure below. |
| Production technical preparation | **FAIL for the complete application release.** The database chain passed both rehearsals. The existing Edge release script fails on required first-time publications and omits required functions. Verify the corrected Edge release plan and agreed first-publish settings on Dev before Production. |
| Production deployment authorization | **LOCKED.** The owner must complete and verify Dev and explicitly authorize Production. |

The audit performed only read-only inspections of persistent projects. All migration pushes, ledger repairs, job manipulations and simulated writes used disposable databases. All source and tooling changes remain local.

## Release pin and ledger

The authoritative checkout has **48 unique active migrations**. This audit rebuilt the SHA-256 manifest from all current files. The result is `3a8c142dcc7b25d0d6ab85c0120073edc8677ae43fe6d5786c98a5ff2bc623f4`. It matches the final Pocket-agent manifest byte-for-byte. The baseline and all 425 archived files match their original fingerprints. There is no obsolete timezone-cache migration. The added wallet migration is `20261217103000_wallet_settled_expense_check.sql`, covered by the native Spaces wallet-deletion regression. [Complete migration manifest](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/published-manifest.sha256) · [Ledger and archive integrity](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/ledger-integrity.txt)

| Source | Commit | Worktree status at pin |
|---|---|---:|
| Mobile, `main` | `c109dcedec3619f50a11e44d131555641819b775` | 72 changed paths |
| Desktop, `main` | `4c22b885d52f76434f6601d9fb9e798a48cab9f7` | 49 changed paths |
| Web/backend, `production` | `6c59dc3d32dd8ad7a1ef355a115c61cf530b7cd2` | 111 changed paths |

The private worktree manifests pin exact changed-file bytes, including untracked files. They are the source evidence for the audited snapshot. The application release still needs reviewed commits matching those pins. Include Desktop's untracked `src/assets/mascots/moneko-saving.png` in the release build because the Pocket page imports it. [Worktree pin summary](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/worktree-pins.txt) · [Mobile working-tree manifest](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/moneko-mobile-working-tree.json) · [Desktop working-tree manifest](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/moneko-desktop-working-tree.json) · [Web/backend working-tree manifest](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/moneko-web-working-tree.json)

| Project | Verified live ledger | Exact pending |
|---|---|---|
| Dev `qbuynyxyemigtnvdujts` | 32 matching entries, including the adopted baseline and 31 forward versions | **16** · [Full expected list](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/dev-expected.txt) |
| Production `pbopcsmrcykdzbilpilf` | 19 legacy entries, zero canonical entries | **47 after ledger-only baseline adoption** · [Full expected list](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/prod-expected.txt) |

Dev's 32 stored statement sequences match the pinned SQL. The Production schema comparison found the same 131 public relations, 1,646 columns and 570 constraints as the baseline-equivalent snapshot. The pending follow-up `20261215123000` is absent from both current and earlier captured ledgers, including Dev and Production before the edit. The known partial Production budget policy effects still require their canonical migration. [Exact Dev and Production migration inventory](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/final-inventory.json)

## Original Pocket blockers

1. **Applied SQL integrity.** The restored Unified Pockets file has SHA-256 `ef99d8794bc39b51ca5ea05beb332418e582526b946962c620521d683fc8d52a`. All 19 raw recorded statements match in byte order, and all gaps consist of statement separators and whitespace. The live rollout record was created at 09:02:21 UTC on December 15. The first conflicting Git blob is in `5c8a4d36` at 09:10:16 UTC and changes the Portfolio predicate. The development report supplies the intermediate tool-write times. The independent timeline can establish the database commit and Git commit, while the finer tool timestamps remain attributed to that report. In Dev, the owner-versus-Space predicate found zero Portfolio budget scopes with another owner or a non-member. The same condition held in the Production data and no rollout existed on live Production. The obsolete routine is retired, so no corrective migration for its predicate is needed. [Byte-level proof and commit provenance](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/unified-pockets-verified-provenance.json) · [Development timeline](/Users/charles/side-projects/Moneko/moneko-web/docs/releases/2026-12-pockets-migration-blockers.md:31)
2. **Timeout.** The new `20261215123000` materializes the latest-contact timezone values, resolves their wall date once per distinct value, and still computes each user's financial-cycle start day independently. A shared scope uses the latest member boundary. The original native run reached the 60-second timeout. In this native run the entire replacement took **3.970 seconds**, preserving that timeout. The verified archive contains 6,989 eligible readers and **216** distinct timezone inputs. All **8,224** boundaries match the reference algorithm. Nine native timezone vectors passed, covering DST spring and fall transitions, east and west fixed offsets, null and invalid inputs. The 100.6/2.9-second pair is the earlier PGlite result. [Optimized SQL](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261215123000_pockets_unified_followup.sql:50) · [Native timings](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/populated/push-timings.json) · [Distinct input count](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/backup-zone-cardinality.txt) · [Supplemental native data checks](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/supplement/result.json)
3. **Hourly continuation and saved-ahead protection.** The next version unschedules only `continue-pocket-months` and drops its routine before committing. It then finds and terminates any remaining session executing the exact scheduled SQL and fails if that SQL is still active. The native test used a non-superuser migration role and an executing worker that held a write lock after an insert. The guard terminated the worker, the uncommitted insert rolled back, and the unrelated scheduled job stayed active. Native full replay showed no successful run of the transient job. In the live Dev snapshot there were **22 successful runs and one timeout**. The audit found the same **68** December continuation rows as the earlier capture, with zero §5.1–§5.4 predicate violations and no indication that a saved-ahead month was overridden. Attribution uses the job timestamps and creation windows. Dev's job remains active until the owner runs the first pending migration. [Retirement SQL](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261215120100_pockets_unified_continuation_guard.sql:175) · [Native job and rollback proof](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/guard-probe-result.txt) · [Dev job history](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/live-dev-pocket-jobs.txt)
4. **Historical orphans.** Every original field fingerprint matched for **5,537 orphan allocations** and **22,180 orphan category links**. Both foreign keys were still `NOT VALID`. The current Pocket reads and mutation/persistence paths resolve the parent envelope before selecting its children. The tested delete cascades from an existing envelope to its own children. Preserve all orphans and leave both constraints unvalidated. [Native orphan evidence](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/supplement/result.json) · [Canonical link and rollover predicates](/Users/charles/side-projects/Moneko/moneko-web/supabase/migrations/20261211102000_pockets_v2_calculations.sql:147)

## Rehearsal and financial data

The original 274,655,080-byte logical archive rehashed to `6248f6e39f8141bf9193c3196d30b275b79d340f6c2e77a239361a6241898ab3`. PostgreSQL **15.8**, Supabase CLI **2.113.0**, an internal Docker network, a loopback proxy and disabled cron workers isolated the restore. Vault and outbound integration state were excluded. The restore emitted zero errors. Local ledger reconciliation removed only the 19 legacy ledger entries and recorded the baseline without running its SQL. One uninterrupted CLI push applied all **47** forward files in **9.464 seconds**, including CLI overhead. The resulting 48-version ledger and schema matched. Repeated dry run and push both returned zero pending. A separate clean replay also completed all 48 on the same PostgreSQL release with the stock container's hosted Auth and Storage prerequisites supplied before the push. [Private archive verification](/Users/charles/.local/share/moneko-db/phase3-private-prod/20261215T152901.767601Z/backup-evidence.json) · [Populated result, ledger and checks](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/populated/result.json) · [All 47 timings](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/populated/push-timings.json) · [Populated repeat result](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/populated/repeat.txt) · [Clean replay result](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/clean-postflight.txt) · [Clean repeat result](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/clean-repeat-push.txt)

The populated run compared the original columns of **3,186,331 rows across 134 tables**. The archive had **297,821 expenses and income, 11,004 wallets, 1,006 transfers, 8,074 recurring occurrences, 16,387 budgets and 35,799 envelopes**. It also checked Auth users, Storage receipt metadata, shared memberships, splits, settlements, subscriptions and referrals. No original tracked record disappeared. Only 96 existing expense rows changed, in `user_id` and the derived import semantic key. Actual amounts, currency, dates, wallet links and relationships were preserved. All 1,006 destination principals mirrored the source principal at rate 1, and all original transfer fields and 165 tombstones stayed intact. The original transfers gained zero fees and remained v1. The updated Pocket calculations wrote 6,924 personal and 1,300 shared boundaries, kept V2 activation rows empty by design, and preserved original budget data. The live read-only sample had 298,201 expenses and income, 11,013 wallets and 1,008 transfers. Dev had 9,520 expenses and income, 272 wallets, 48 transfers and 35 completed-no-transaction recurring occurrences. Refresh the fingerprints and backup immediately before cutover. [Live Production fingerprints](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/live-prod-financial-fingerprints.txt) · [Live Dev fingerprints](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/live-dev-financial-fingerprints.txt) [Populated fingerprints](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/populated/result.json) · [Targeted transfers and expense checks](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/supplement/result.json) · [Financial fingerprint queries](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/financial-postflight.sql)

**Disposition of three ownership exceptions.** Keep the original three expense rows and their issue records. Native queries returned all three through the linked user's unfiltered personal feed and zero through the wallet-currency-filtered feed. Their stored currencies fail the existing three-letter validator and differ from the linked wallet currency. All three belong to one wallet, whose opening balance and computed expense, income and transfer totals were unchanged. Their visibility and financial effect are unchanged by this release. They are **not a migration blocker**. Correcting a denomination later requires reliable source evidence and separate authorization. [Exact exception and wallet checks](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/supplement/result.json)

**Pocket calculation behavior.** The native sample included 112 authenticated month reads across 55 deliberately stratified Spaces, with no errors and no changes in nonzero per-Pocket spend. Twenty reads gained zero entries. The whole-snapshot native aggregate found 11,724 envelopes without links and exactly five affected budget-months across five Spaces, with 24 as the upper bound on the candidate expenses. An expense counted in another currency budget's Pocket stays out of Unassigned for the Space. These are intended behaviors and Pocket monetary totals remain intact. The native regression suite covered idempotent on-read continuation, carry, future/saved month intent, actual expense-date FX, native-only tracking, temporary kill-switch behavior, explicit assignment and automatic tracking, and Shared Space authorization. Native data checks excluded orphan rows from live parent joins. The supplemental aggregate checks completed successfully. Its first synthetic rollback probe hit a fixture schema permission error, then the separate non-superuser probe passed with a correctly owned test table. [Native sample and complete data fingerprints](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/populated/result.json) · [Whole-snapshot scope check](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/supplement/result.json)

## Required integration verification

The documented full Local Supabase `all` run passed, including **9/9 `pockets-journeys`** and **13/13 `transactions`** scenarios, native PostgreSQL contention fixtures, DB tests, cross-device Mobile and Desktop contracts, wallet v2 transfer and fee checks, recurring confirm/undo and due terms, Shared Space and former-member settlement protections, grants, the clean migration ledger and the synthetic historical migration upgrade. Existing isolated contract evidence for Siri and atomic chat remains applicable to the unchanged release files. The isolated backend handler and client tests from the earlier audit also remain applicable to their identical source checksums. A frozen dependency graph pass covered all **64** Edge candidates in the exact rollout inventory. [Full Local Supabase output](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/local-supabase-all.log) · [Prior focused tests and audit](/Users/charles/side-projects/Moneko/moneko-web/docs/releases/2026-12-production-migration-final-audit.md) · [Edge dependency check](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/edge-frozen-cache-summary.txt)

Before remote Dev deployment, verification §3 confirms that the job is expected to exist, the rollout is already on, and current runs and preserved months are inventoried. §5.1–§5.3 were checked directly, and §5.4 was computed with the equivalent pre-migration boundary formula. The new job-absence, boundary, service-role grant and post-push §3.2 execution gates remain pending on hosted Dev. The provided postflight runs the native sections only after all 48 ledger rows are present. [Current Dev read-only checks](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/live-dev-pocket-jobs.txt) · [Repository verification SQL](/Users/charles/side-projects/Moneko/moneko-web/supabase/verification/pockets_unified_system_checks.sql) · [Project-pinned postflight tool](/Users/charles/side-projects/Moneko/tools/moneko-db/phase3-pocket-postflight.py)

## Safe transition and Edge deployment plan

**Database, then compatible Edge handlers, then client distribution and the forced update.** Keep current mobile/desktop builds, Web release and minimum-version controls in place through backend verification. The existing deployed `save-expense` does not read `pocketId`, and the old wallet transfer endpoints do not honor v2 destination and fee fields. A new client can appear to save a financial transaction while its requested Pocket/fee is omitted if it reaches those handlers too early. Current version-1 clients still use the same validated database transfer defaults. The new expense handler saves the Pocket with the expense in one transaction. Explicit assignment refusals keep the draft available for review and the new receipt names its Pocket only after server confirmation. [New atomic save path](/Users/charles/side-projects/Moneko/moneko-web/supabase/functions/save-expense/index.ts:547) · [Transfer handler contract](/Users/charles/side-projects/Moneko/moneko-web/supabase/functions/shared/wallet-transfer-mutation.ts:9)

- Before cutover, stop affected Dev testers and close distribution of new Production capable builds and canaries. Verify that no already-installed preview or external agent can send Pocket-on-save or transfer-v2 payloads to the old handlers. If any can, keep that traffic behind a verified, pre-write retryable maintenance gate on the actual endpoint or hold the cutover. A frontend banner, feature activation row count, or database write kill switch alone cannot protect a request whose field is ignored by an old handler.
- Run the database push as one operation, away from minutes :15–:30 where practical. The cancellation migration remains the safeguard if execution overlaps. Record the time and check the job history before opening writers.
- After the database and grants pass, update transaction and transfer writers first. Then update the Pocket readers, automation consumers, recurring, wallet and settlement dependencies. Test a Pocket-selected save, repeat the same idempotency key, confirm its returned and stored assignment, check a rejected selection preserves its draft, and confirm both transfer legs and one linked fee. Test old-client requests too. Open new client traffic only after these checks, then apply the minimum-version policy after the builds are available.
- Preserve the currently deployed `chat_stream` and `chat_sessions` while the Web dashboard still calls them. The reachable Premium Export route invokes `premium-export-center`, already absent from Production. Treat the unavailable route as a Web-owner release issue. [Web export route](/Users/charles/side-projects/Moneko/moneko-web/src/routes/dashboard/export/index.tsx:6) · [Conversation service](/Users/charles/side-projects/Moneko/moneko-web/src/services/conversation-service.ts:114)

**Exact Pocket-required functions (11):** `analyze-expense`, `email-import-review-submit`, `get-budget`, `resend-inbound-webhook`, `save-expense`, `save-income`, `save-transactions-batch`, `save-wallet-transaction`, `siri-assistant`, `telegram-ai-bot`, and `twilio-whatsapp-ai-bot`. The complete 64-function plan is staged in the TSV with exact slugs, phases, source presence, configuration and distinct live Dev/Production JWT settings. It includes the existing release script's 57 and the additional paths required by the inspected contracts, including `recurring-read` and `pockets-month-review-notifications`. [Full Edge rollout sequence and target settings](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/edge-release-order.tsv) · [Dev operator command list](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/edge-dev-operator-commands.txt) · [Production operator command list](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/edge-prod-operator-commands.txt)

**Production release blocker.** The existing script first refuses a dirty Edge tree, then rejects slugs without a live JWT setting. `recurring-lifecycle` is not deployed in either inventory and is reachable from current Mobile and Desktop recurring flows. Its handler requires the authenticated actor. `plaid-user-offboarding-cleanup` is also absent in both projects and has a different internal-secret contract. Confirm the already-configured scheduler route and review explicit first-publication JWT decisions. Dev has six other first publications in the candidate plan, including `get-budget` and `generate-pocket-month-review`. The existing script also omits `get-budget` and other required slugs. The backend owner must complete the script's exact set and first-publication plan and verify the ordinary commands on Dev before the complete Production release can pass. The independent frozen graph, local behavioral tests and exact ordered list are ready. [Existing script guard](/Users/charles/side-projects/Moneko/moneko-web/deploy-release-2026-12-transaction-loading.sh:126) · [Mobile recurring caller](/Users/charles/side-projects/Moneko/moneko-mobile/lib/features/recurring/presentation/widgets/add_recurring_sheet.dart:914) · [Actor check](/Users/charles/side-projects/Moneko/moneko-web/supabase/functions/recurring-lifecycle/index.ts:27) · [Internal-only offboarding handler](/Users/charles/side-projects/Moneko/moneko-web/supabase/functions/plaid-user-offboarding-cleanup/index.ts:53)

For already deployed entries in the verified TSV, the operator uses the ordered slug with `supabase functions deploy <slug> --project-ref <verified-ref>`. Preserve the live JWT setting and require source configuration to agree. `--no-verify-jwt` applies only where it was already false or explicitly approved for a first publication with verified internal authorization. Stop at an absent setting or mismatched release file. No production function deletion is part of this migration.

## Manual Dev migration procedure

1. In a terminal outside the application checkout, confirm the Development project reference and take and verify a fresh private backup. Run the existing preflight including the job history, and capture the financial fingerprints before writes. Do not copy the postflight to the remote database as SQL migration source.

```bash
cd /private/tmp
supabase-dev release check
"$HOME/side-projects/Moneko/tools/moneko-db/phase3-capture.py" dev --backup
supabase-dev migration list
supabase-dev db push --dry-run
```

The expected dry run is **16** files, beginning with `20261215120100_pockets_unified_continuation_guard.sql` and ending with `20261217142000_recurring_template_split_owns_amount.sql`. It prints the source and staged execution checksums. The locally installed alias now uses the guarded tool, and the tool recognizes the two independently verified Dev ledger records. It verifies the exact source pin and target and uses an executor-session advisory lock plus the expected ledger in each staged migration. The audited canonical files themselves stay unchanged. [Exact installed dry-run output](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/installed-dev-dry-run.txt) · [Exact Dev list](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/dev-expected.txt) · [Tool rejection checks](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/tool-negative-checks.txt)

2. With the writer window confirmed, record the UTC watermark and personally run the Dev deployment. Confirm only `DEPLOY qbuynyxyemigtnvdujts` after the fresh preview matches. Dev needs no ledger repair.

```bash
moneko_dev_cutover_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
supabase-dev db push
```

3. Require a 48-row matched ledger, a zero-pending dry run, and the full Pocket postflight. The installed postflight verifies exact ledger versions, old job and function absence, no completed job after the watermark, the unvalidated FKs, and §3 and §5. Compare the private before-and-after financial fingerprints and recheck any active Dev continuation rows and allocation contracts. Exercise the app smoke tests listed above after the matching backend handlers are available.

```bash
supabase-dev migration list
supabase-dev db push --dry-run
"$HOME/side-projects/Moneko/tools/moneko-db/phase3-pocket-postflight.py" dev --cutover-utc "$moneko_dev_cutover_utc"
```

## Manual Production migration procedure — future owner execution

Production writes and ledger commands remain disabled in the installed wrapper. The negative tests rejected a wrong project, changed SQL, an unexpected active file, and both production deploy paths. Normal Production dry run currently exits because the baseline is absent. The forthcoming owner authorization and verified Dev release are required before enabling any Production write path. [Pre-ledger wrapper response](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/installed-prod-dry-run.txt) · [Negative guard tests](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/tool-negative-checks.txt)

1. Verify the target and full release manifest again. Freshly capture private Production catalog, financial fingerprints, scheduler and legacy ledger evidence. The private logical backup must pass archive decode and integrity checks. [Supabase backup scope and recovery](https://supabase.com/docs/guides/platform/backups) Separately confirm the hosted recovery point and Storage byte recovery strategy.

```bash
cd /private/tmp
supabase-prod release check
supabase-prod migration list
"$HOME/side-projects/Moneko/tools/moneko-db/phase3-capture.py" prod --backup
```

In both environments, capture the same financial queries before and after the writer window. Use the existing read-only connection loader, and choose a private output file for each run.

```bash
python3 -B "$HOME/.local/share/moneko-db/phase3-final/readonly.py" prod \
  "$HOME/.local/share/moneko-db/phase3-final/readiness-20261216/financial-postflight.sql" \
  "$moneko_private_output_path"
```

2. Schedule the writer window and stage the reviewed Edge changes. Identify and preserve the original job IDs, active state and command hashes for bank sync, file-import worker, financial reset processing, recurring and Pocket notifications, and stop only work that can interfere. Pause any selected jobs through the authorized host operator, do not discard queued work, and wait for in-flight work to finish. Record the state once more before the push and resume only the preserved IDs once verification passes. Production must finish with zero successful interim Pocket hourly runs across its entire history. [Live Production job and role facts](/Users/charles/.local/share/moneko-db/phase3-final/readiness-20261216/live-prod-release-facts.txt)

3. After the owner authorizes the release and the wrapper is enabled under that authorization, export and retain the original legacy records and run these exact ledger-only reconciliations. The baseline SQL is excluded from the push. [Supabase migration history and repair](https://supabase.com/docs/guides/deployment/database-migrations)

```bash
# Future operator commands after explicit authorization and wrapper enablement.
supabase-prod migration repair 20250929091358 20250929091412 20250929091513 20250929093220 20250929094613 \
  20250929095202 20250929095217 20250929095233 20250929095247 20250929095304 \
  20250929100253 20250929102217 20250929102343 20250929102414 20250929102640 \
  20250929102705 20250929102719 20250929102745 20250929103052 \
  --status reverted
supabase-prod migration repair 20261205000000 --status applied
```

4. Require the exact 47 pending files from the companion list and hash manifest. Start with `20261209120000_user_category_choices.sql` and end at `20261217142000_recurring_template_split_owns_amount.sql`. The obsolete drafts and archived versions must stay out.

```bash
supabase-prod migration list
supabase-prod db push --dry-run
supabase-prod db push
supabase-prod migration list
supabase-prod db push --dry-run
"$HOME/side-projects/Moneko/tools/moneko-db/phase3-pocket-postflight.py" prod
```

5. Expect a matched 48-row ledger and zero pending. Compare the postflight fingerprints and known DML, confirm the old job is absent and never succeeded, and then follow the reviewed Edge sequence. Run the mixed-version smoke checks before distributing clients or forcing an upgrade. Users stay on the compatible existing release through this interval.
6. If a push fails, stop new deployments, preserve queues, verify actual ledger rows and schema through the read-only loader, and isolate the failed SQL and last committed stage. The continuation guard has an explicit commit followed by a termination block, so a failed ledger row alone cannot establish that its earlier changes rolled back. Review actual job removal, activity and effects before retrying or making a forward correction. Use the verified backup only through separately authorized recovery.

## Limits

Hosted data reflects its preflight instant and can change before the owner’s cutover. Hosted post-deployment checks, the final first-publication/JWT decisions, signed client release distribution, Production recovery time, and external Storage object recovery remain unverified. The Production deployment lock remains in place. The archived database repertoire and dirty application worktrees were preserved throughout this audit.

