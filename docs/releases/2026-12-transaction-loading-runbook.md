# Transaction-loading release and integration audit (2026-12): deployment runbook

This is the only deployment instruction for the transaction-loading initiative and the integration audit that followed it. It covers, from the first performance change to the end of the audit:
- mobile transaction loading and sync by revision;
- the privacy, settlement, late-edit and authorization hardening;
- the frontend-to-backend contract fixes of the audit.

It supersedes every earlier report, checklist and instruction for them. Nothing in it has been run against production yet.

**[M]** marks mandatory steps and **[O]** optional diagnostics. Work through the sections in order, and never continue past a stop condition (§2). The audit's contract matrix is in `docs/releases/2026-12-contract-audit-matrix.md`.

**Current Dev workflow.** For routine Dev migrations, follow the [one-command Dev workflow](2026-12-production-migration-readiness.md#routine-dev-migration-workflow). The release-specific steps below are historical. For the first Production database deployment, use the [current guarded operator runbook](2026-12-production-migration-readiness.md#16-december-operator-handoff-for-the-55-migration-database-release). Ordinary Production writes remain locked.

## 0. What is released

| Part | Source | What ships |
|---|---|---|
| Backend | `moneko-web`, branch `production`, at or after the commit that adds this version of the file | **14 migrations (§A1):** the 9 of the transaction-loading release and 5 from the audit. Before them, an online index script. **57 Edge Functions (§A4).** **Later:** one cleanup migration, after the forced update (§14). Every other workstream's pending migration (§A2) is applied by the same push (§5) |
| Mobile app | `moneko-mobile`, branch `main` | One iOS and one Android build, then the forced update |
| Desktop app | `moneko-desktop`, branch `main` | Settlement and late-edit fixes and the audit fixes; own schedule, no forced update |
| Web frontend (`moneko-web/src`) | — | Nothing to deploy. Its direct `expenses` writes now require membership of the row's Space (§17) |

**Order:**
1. Backend (§4–§9).
2. Smoke tests (§10).
3. Device validation (§11).
4. App releases (§12).
5. Forced update (§13).
6. Legacy cleanup, weeks later (§14).

**Compatibility:**
- **Installed apps until §14.** The installed mobile build (5.1.0+280) and the current desktop and web apps keep working against the new backend at every step. Several audit fixes reach them without an app update:
  - category changes with an icon are accepted;
  - an unchanged merchant keeps its identity;
  - batch-edit failures carry the right status;
  - Android Stripe activation;
  - UTC timezones;
  - replayed transfer deletes;
  - the privacy fixes.
- **New mobile build:** it needs the new backend (§7–§8). It calls `mobile_sync_pull_v1` and page v6 with `p_include_transfers`, sends edit baselines and transfer `clientRecordId`s, and requests several recurring series at once.
- **New desktop build:** ship it after §8, because several of its fixes need the new backend:
  - transfer baselines;
  - "No wallet" on a recorded payment;
  - Plaid reconnect;
  - the AI Pocket plan's cycle start;
  - export reading receipts through public URLs.

## 1. Preparation [M]

Tools on the machine that deploys:

- `psql` and `pg_dump`, at the server's major version or newer (`select version();`). Also `git`, `jq` and `curl`.
- The Supabase CLI, logged in. The commands below use `--project-ref`; a CLI version that only accepts `--remote` needs those flags renamed.

```bash
export PROJECT_REF=pbopcsmrcykdzbilpilf          # production
export DATABASE_URL='postgresql://postgres:<password>@db.pbopcsmrcykdzbilpilf.supabase.co:5432/postgres'
    # The direct connection. Without IPv6, use the SESSION pooler (port 5432 on the pooler host).
    # Never the transaction pooler (port 6543): the index prebuild needs a session.
export SUPABASE_ACCESS_TOKEN='<personal access token>'

cd moneko-web
git checkout production
git log -1 --oneline                             # the commit that adds this file, or later
git status --porcelain -- supabase               # must print nothing
supabase link --project-ref "$PROJECT_REF"       # if this checkout is not linked yet
mkdir -p ../release-2026-12 && export RELEASE_DIR="$(cd ../release-2026-12 && pwd)"
```

Pick a low-traffic window, and deploy nothing else to the project during the release.

## 2. Stop conditions [M]

Stop and do not continue if any of these happens:

1. Preflight check 1 shows a migration of §A1 already applied, unless an earlier attempt of this runbook applied it.
2. `supabase migration list` or the dry run shows a local-only migration that is in neither §A1 nor §A2, or any remote-only version.
3. After §7, `supabase migration list` still shows a local-only version. The 57 functions include other workstreams' code that needs their migrations, so every repository migration must be applied before §8.
4. Any of these CLI errors appears:
   - "Found local migration files to be inserted before the last migration on remote database". Never use `--include-all` for this release.
   - "Remote migration versions not found in local migrations directory".
5. `pg_cron` is not installed (§4.2).
6. Preflight check 8 shows a transaction running for minutes. Let it finish or resolve it before §6 and §7.
7. Preflight check 2b shows `present = f` or `accepts_app_arguments = f` for an object the apps use (§4.1).
8. An index is still invalid after one rebuild (§6).
9. The push fails, or waits on a lock for more than a minute (§7). Cancel it and investigate; do not retry blindly.
10. The deploy script prints `STOP:` (§8).
11. A post-deploy check differs from §9.
12. A smoke test fails in money, sync, privacy, settlement or sign-in flows (§10).
13. Device validation shows a regression (§11).
14. Forced update: both store builds are not yet live and verified. Legacy cleanup: the old reads are still in use (§14).

## 3. Backups [M]

1. Confirm a restorable backup, either point-in-time recovery or a daily backup in the Supabase dashboard, and note its restore point.
2. Save the schema, the version table, the migration history and the live function settings:
   ```bash
   pg_dump "$DATABASE_URL" --schema-only --no-owner -f "$RELEASE_DIR/schema-before.sql"
   pg_dump "$DATABASE_URL" --data-only --table=public.app_version_config -f "$RELEASE_DIR/app-version-config-before.sql"
   psql "$DATABASE_URL" -X -c "\copy (select version, name from supabase_migrations.schema_migrations order by version) to '$RELEASE_DIR/migrations-before.csv' csv header"
   psql "$DATABASE_URL" -X -c "\copy (select schemaname, tablename, policyname, cmd, qual, with_check from pg_policies order by 1,2,3) to '$RELEASE_DIR/policies-before.csv' csv header"
   curl -fsS -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
     "https://api.supabase.com/v1/projects/$PROJECT_REF/functions" > "$RELEASE_DIR/functions-before.json"
   ```
3. Download the live source of the 57 functions (the `FUNCTIONS` list of the deploy script) into the release directory. Never download inside the repository: that overwrites `supabase/functions/<name>`.
   ```bash
   mkdir -p "$RELEASE_DIR/functions-before/supabase"
   cp supabase/config.toml "$RELEASE_DIR/functions-before/supabase/"
   for f in $(sed -n '/^FUNCTIONS=(/,/^)/p' deploy-release-2026-12-transaction-loading.sh | sed -e '1d' -e '$d'); do
     supabase functions download "$f" --project-ref "$PROJECT_REF" --workdir "$RELEASE_DIR/functions-before"   # add --use-api without Docker
   done
   ```

## 4. Preflight [M]

### 4.1 Read-only checks

```bash
psql "$DATABASE_URL" -X -f supabase/scripts/mobile_read_diagnostics/07_release_preflight.sql | tee "$RELEASE_DIR/preflight-before.txt"
```

The script only reads. Checks 9–11 read objects the push creates, so before the push they fail and `psql` skips the rest. That is expected.

| Check                                                                                                                      | Expected before the push                                   | Action                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1 Applied migrations from `20261201000000`                                                                                 | None of the 14 migrations of §A1                        | Stop condition 1. If `20261201120000` is not listed, the push applies it (§5): migrations `130000` and `131000` need its `category_icon_key`                                  |
| 2 Prerequisites `20261210120000`, `20261210130000`, `20261211100000`, `20261211101000`, `20261211102000`, `20261212090000` | `applied = true`                                           | A `false` means the push applies it now; review it in §5                                                              |
| 2b Objects the apps use that no migration creates (`app_version_config`, onboarding analytics, `upsert_onboarding_flow_session_checkpoint`; `update_dashboard_with_widgets` for the web dashboard) | `present = t` on every row; `accepts_app_arguments = t` | Stop condition 7. `update_dashboard_with_widgets` affects only the web dashboard: report it, it does not block the release |
| 3 Shared-Space rows with no privacy scope                                                                                  | 0                                                          | Non-zero is allowed: those rows become hidden from other members, as the row policy already does. Record the count |
| 4 Contact-saved rows without an owner                                                                                      | Counts by `contact_linked`                                 | Rows with `contact_linked = true` are what migration `121000` backfills (§A1)                                      |
| 5 Split groups by parent privacy                                                                                           | Counts                                                     | Informational: settlements redact non-`full` parents after the push                                                |
| 6 Scans of the 12 indexes the cleanup drops                                                                                | Only the old delta and month-over-month reads use them     | Baseline for §14                                                                                                   |
| 7 Calls of the functions the cleanup drops                                                                                 | Baseline counts. Empty unless `track_functions = pl` (§16) | Keep the output for §14                                                                                            |
| 8 Transactions holding an id                                                                                               | None running for minutes; `prepared_transactions = 0`      | Stop condition 6                                                                                                   |
| 8b `bulk_update_transactions`                                                                                              | One 6-argument signature, `fails_every_call = true`        | A `false` means it was changed outside the migrations: investigate before §7                                       |
| 8c What clients reach past row-level security                                                                              | A long list                                                | Informational before the push                                                                                      |

### 4.2 Extensions

```bash
psql "$DATABASE_URL" -X -c "select extname, extversion from pg_extension where extname in ('pg_cron','pg_net') order by 1"
```

Both must be present. Migration `130000` schedules a job with `cron.schedule` (stop condition 5).

## 5. Reconcile pending migrations [M]

```bash
supabase migration list | tee "$RELEASE_DIR/migration-list-before.txt"
```

`db push` applies every pending migration in version order, and this release requires all of them: the 57 functions (§A4) carry other workstreams' merged code, and that code needs their migrations. Every local-only version (empty REMOTE column) must therefore be either one of the 14 migrations of §A1, or one of the other workstreams' migrations in §A2.

Review the pending §A2 migrations with their owners before the push. They are part of this release now:
- the mobile build (§12.1) contains their features: Pockets V2 and explicit selection, classification learning, category icons, issue reporting, QR invitations;
- the functions ship their code.

A local-only version outside §A1 and §A2, or any remote-only version, means stop (conditions 2 and 4). The CLI may print "Skipping migration …" for five old files without a version prefix (`ai_scenario_planner.sql`, `create_avatar_storage.sql`, `create_chat_tables.sql`, `create_tables.sql`, `whatsapp_context.sql`). That is unrelated and expected.

## 6. Online index prebuild [M]

```bash
PGOPTIONS='-c statement_timeout=0 -c lock_timeout=10s' \
  psql "$DATABASE_URL" -X -f supabase/scripts/mobile_sync_prebuild_indexes.sql | tee "$RELEASE_DIR/prebuild.txt"
```

The script adds the three `sync_revision` columns (a metadata-only change) and builds seven indexes with `create index concurrently`, without blocking writes.

- **Outside a transaction:** never use `psql -1` or the SQL editor.
- **Expected result:** the last query lists 7 indexes with `is_valid = t`:
  - `expenses_sync_user_idx`, `expenses_sync_contact_idx`, `expenses_sync_household_idx`;
  - `account_transfers_sync_personal_idx`, `account_transfers_sync_household_idx`;
  - `account_transfer_tombstones_sync_personal_idx`, `account_transfer_tombstones_sync_household_idx`.
- **Lock timeout:** if a statement fails on it, run the file again; every statement can be repeated.
- **Invalid index:** drop it, then run the file again:
  ```bash
  psql "$DATABASE_URL" -X -c "drop index concurrently public.<name>"
  ```

## 7. Migrations [M]

```bash
supabase db push --dry-run     # pending §A2 migrations, then the 14 of §A1
supabase db push
supabase migration list        # LOCAL and REMOTE now match (stop condition 3)
```

The initiative's part of the dry run, in this order. Pending §A2 migrations come before it:

```text
20261212120000_mobile_read_privacy_parity.sql
20261212121000_normalize_contact_owned_expenses.sql
20261212122000_settlement_privacy.sql
20261212123000_notification_privacy.sql
20261212123500_authorization_hardening.sql
20261212124000_transaction_edit_baselines.sql
20261212130000_mobile_sync_revisions.sql
20261212131000_transaction_read_contract.sql
20261212140000_wallet_ledger_totals.sql
20261212150000_receipt_reads_own_folder.sql
20261212151000_personal_budgets_stay_personal.sql
20261212160000_recurring_confirmation_drops_series_import_key.sql
20261212161000_recurring_occurrence_edit_can_unassign_wallet.sql
20261212162000_bank_connection_list_keeps_logo_url.sql
```

**How the push behaves:**
- Each migration runs in its own transaction, takes short locks on `public.expenses` and related tables, and can be applied again.
- `121000` backfills owners of contact-saved rows during the push (§A1).
- If the push stops at one file, the earlier files stay applied and the failing one rolls back. Read the error, fix forward, then run `supabase db push` again; it continues with the remaining files.

**If the push waits on a lock** (stop condition 9), find the blocker:
```bash
psql "$DATABASE_URL" -X -c "select pid, now()-xact_start as running, state, wait_event_type, left(query,80) from pg_stat_activity where state <> 'idle' order by xact_start"
```

Deploy the Edge Functions (§8) right after the push. The functions now live keep working on the new schema in between. For example, the old `update-transactions-batch` resolves the new batch function through its default argument, and the old `update-recurring-occurrence` resolves the new occurrence function through its default `p_clear_account`.

## 8. Edge Functions [M]

```bash
./deploy-release-2026-12-transaction-loading.sh --prod --dry-run
./deploy-release-2026-12-transaction-loading.sh --prod          # type 'deploy' to confirm
```

**What the script does:**
- deploys the 57 functions of §A4 from the committed tree, and stops if `supabase/functions` has uncommitted changes;
- reads each function's live JWT verification setting and deploys it with that same setting;
- stops if a function isn't deployed live, or if a function that `config.toml` marks `verify_jwt = false` is `true` live (deploying would switch it off).

**Before confirming, check the dry run:**
- The seven `config.toml` functions show `false`: `email-import-review-inspect`, `email-import-review-submit`, `households-process-notifications`, `households-send-nudge`, `households-send-push-notification`, `list-wallets`, `save-wallet-transaction`.
- The public webhooks also show `false`: `resend-inbound-webhook`, `telegram-ai-bot`, `twilio-whatsapp-ai-bot`, `plaid-webhook`. A `true` there means that webhook is already rejected today: check before deploying.
- `categories` now accepts only Moneko's internal-service secret. No app, website, bot, worker, cron job or GPT action calls it. If an automation outside the repositories still calls it, it will get 403 after the deploy. Confirm none does, or accept that.

**Order:** the script must run after §7, because these functions need migrations:
- `list-wallets` and `update-wallet-balance` need `140000`;
- `update-transactions-batch` needs `124000`;
- `update-recurring-occurrence` needs `161000`;
- the functions carrying other workstreams' code need their §A2 migrations.

A function ships its whole current source, including other workstreams' merged changes in its files. Functions changed only by other workstreams (§A5) are not deployed by this script.

## 9. Post-deployment verification [M]

```bash
psql "$DATABASE_URL" -X -f supabase/scripts/mobile_read_diagnostics/07_release_preflight.sql | tee "$RELEASE_DIR/preflight-after.txt"
psql "$DATABASE_URL" -X -c "select reason, count(*) from public.expense_owner_normalization_issues group by 1"
psql "$DATABASE_URL" -X -c "select tablename, policyname, cmd from pg_policies where schemaname='public' and tablename in ('notification_events','shared_budgets') order by 1,2"
psql "$DATABASE_URL" -X -c "select policyname, cmd from pg_policies where schemaname='storage' and tablename='objects' and policyname ilike '%receipt%' order by 1"
psql "$DATABASE_URL" -X -c "select pg_get_function_identity_arguments('public.update_recurring_occurrence_v1'::regproc) as args"
psql "$DATABASE_URL" -X -c "select public.sanitize_bank_connection_metadata('{\"institution_logo_url\":\"https://example.com/logo.png\"}'::jsonb) as kept"
```

| Check | Expected after the push |
|---|---|
| 1 | All 14 migrations of §A1 listed |
| 2b | Unchanged from §4: every row `present = t` |
| 3 | Same as before |
| 4 | Rows with `contact_linked = true`: 0, apart from rows listed in `expense_owner_normalization_issues` |
| 8b | One 7-argument `bulk_update_transactions`, `fails_every_call = false` |
| 8c | Exactly these: views `high_performing_seo_pages` and `seo_optimization_opportunities`; functions `is_admin_or_owner_of_household`, `is_member_of_household`, `is_owner_of_household` and `track_download_attribution_session`. Anything else was created outside the migrations: review it before the mobile release |
| 9 | One row `prune-mobile-sync-tombstones`, schedule `41 3 * * *`, `active = t`, in this database |
| 10 | Note counts ≥ 0; `pruned_through` empty until the first prune |
| 11 | Informational: rows still at revision 0 |
| Normalization issues | No rows |
| `notification_events` policies | Exactly `Recipients can view their notifications` and `Reminder senders can view their reminders during the cooldown` |
| `shared_budgets` policies | Exactly the four type-aware ones: `Users can view budgets for their households and personal budgets`, `Owners/admins can create household budgets and users can create personal budgets`, `Owners/admins can update household budgets and users can update their personal budgets`, `Owners/admins can delete household budgets and users can delete their personal budgets` |
| Receipt storage policies | `Users can view their own receipts` (SELECT), plus the existing upload and delete policies of one's own receipts. No `Authenticated users can view all receipts` |
| `update_recurring_occurrence_v1` | Its argument list ends with `p_clear_account boolean` |
| `sanitize_bank_connection_metadata` | Returns `{"institution_logo_url": "https://example.com/logo.png"}` |

A row in `expense_owner_normalization_issues` is one the backfill could not update. Its `reason` is the SQLSTATE (`23505`: another row of that account already holds the same save key) and its `detail` the message. Resolve those rows by hand; `select public.normalize_contact_owned_expenses();` can safely be run again.

**[O] Read timings** for one large account; pick it with `03_history_size_per_account.sql`. Run twice and keep the second run:
```bash
psql "$DATABASE_URL" -X
\set user_id '<uuid>'
\i supabase/scripts/mobile_read_diagnostics/05_read_timings.sql
```

**[O] Transportation categories** created by the bug fixed in `58ff1a95`: each Transport save before the deploy created a custom "transportation" category. On desktop, deleting that row moves the user's Transport expenses to "other". Find the rows:
```sql
select c.id, c.user_id, c.created_at, (c.color_argb is null and c.icon_key is null) as auto_created,
  (select count(*) from public.expenses e where e.user_id = c.user_id and e.category = 'transportation' and e.deleted_at is null) as expenses
from public.user_transaction_categories c
where lower(btrim(c.name)) = 'transportation' and c.transaction_type = 'expense';
```
Whether to remove auto-created rows is a product decision (§17).

## 10. Smoke tests [M]

Use real test accounts in production: one personal, and one Shared Space with two members where one member has a private transaction. This section uses the apps users have now. The new builds are tested in §11 and before §12.

| Client | Test | Expected |
|---|---|---|
| Installed mobile 5.1.0 | Sign in; home feed, wallets and Pockets load; add an expense; edit its amount and note; delete it; open a settlement | Works as before. Another member's private row appears only as a redacted settlement row ("Expense" / "Other") |
| Installed mobile 5.1.0 | Change a transaction's category to a custom category with an icon, and to a built-in one | Saved, with the category's icon. This failed before the release with "Unsupported update field: category_icon_key" |
| Installed mobile 5.1.0 | Acknowledge a Shared-Space income | Works. A non-member, or another member's private income, gets 404 |
| Installed mobile 5.1.0 | Set the timezone to UTC in Settings | Saved |
| Installed mobile 5.1.0 | Another member's personal budget | Not listed |
| Desktop (current build) | Edit a transaction's amount only, where its merchant shows a logo | Saved; the merchant and its logo stay |
| Desktop (current build) | Member details and settle up for a pair where you owe | Works |
| Desktop (current build) | "Edit amount" on a manual wallet with many transactions | The wallet shows exactly the amount typed |
| Desktop (current build) | Member details for a pair with an owed-to-you row | Fails with "invalid breakdown row". This predates the release (the backend has always sent `they_owe_you`), and the new desktop build fixes it |
| Web dashboard | Creator analytics (as a creator); add a category; envelope spending view; assistant chat; re-categorise a transaction | Analytics load for creators only; the category is added; envelope spending shows only rows you may see; the transaction is saved |
| WhatsApp bot | Bind a number (initiate and verify); log an expense by message | Binding works; the expense is saved, and the push names its category in the user's language |
| Telegram bot | Log an expense | Saved |
| Siri | Ask for this month's spending in a Shared Space | The total counts spending only (no income or transfers) and excludes other members' private rows |
| Email import | Forward a receipt; submit the review twice in a row | Imported; the second submission reports the items as saved, not duplicate |
| GPT actions | Save and list an expense through the assistant | Works. `analyzeExpense` answers 401: known, see §17 |
| Pushes | Add a `full` Shared-Space expense and a private one | Members are notified of the `full` one only |
| Batch edit | Bulk-change several rows wherever a client offers it | Saved (this failed before the release) |
| Recurring | Confirm a payment of a series created by a mobile statement import | Confirmed (this failed and retried forever before) |
| Cron | Next runs of `expense-daily-nudges`, the recurring reminders and `prune-mobile-sync-tombstones` | No errors in the function logs or `cron.job_run_details` |

## 11. Mobile real-device validation [M before §12.1]

Build from `moneko-mobile` `main` in profile mode, with the app's usual environment files:

```bash
flutter run --profile -d <device-id> --dart-define=MONEKO_PERFORMANCE_TRACE=true
```

**Where to read the timings:** open the DevTools link that `flutter run` prints, then Performance. The traced spans are:
- `sync.pass`, `sync.pull-page`, `sync.pull-page-rows`, `sync.compare-and-repair`, `sync.recovery-sweep`;
- `sqlite.feed.page`, `sqlite.feed.summary`, `sqlite.feed.count`, `sqlite.ledger-read`;
- `shell.*` and `wallet.*`.

**Devices:** a mid-range Android and an older iPhone, each signed in to an account with 10k–100k transactions.

**Scenarios:**
1. Install 5.1.0, sign in, upgrade to the new build and cold start. Record the time to the first feed page, `sync.pass` and memory.
2. Warm start: no full-history read.
3. Feed scroll; search in Latin and non-Latin scripts (for example Thai, Arabic, Chinese); month and all-time summaries.
4. Wallets (`sqlite.ledger-read`), Pockets, monthly report and recurring (several series at once).
5. Edit a transaction offline while another device edits it, then reconnect. The other device's change stays, and the "changed elsewhere" notice appears.
6. Shared Space settlement screens: another member's private transaction shows as "Private transaction", with only your share.
7. Point a test build at the development project, with `app_version_config` set to `force_update = true` and a higher version. The update screen appears.
8. **Audit fixes, with the network off and on:**
   - A transfer, a wallet rename and an archive made offline: all reach the server in order after about 5 minutes offline.
   - A transfer retried after the reply was lost is stored once.
   - A second edit of a queued transfer: no false "updated".
   - Complete a reminder.
   - Edit the note of a transaction without a wallet: it stays without a wallet.
   - Edit a shared wallet whose logo another member uploaded.
   - Pocket details list an expense added from another currency.
   - An AI Pocket plan refused for Plus opens the Plus sheet.
   - "Sync bank" on an expired bank login offers Reconnect.
   - On iOS, a Siri capture into a Space you left is reported as refused and doesn't block later captures.

Record p50/p95 per span over about 10 runs. `moneko-mobile/PERFORMANCE_AUDIT.md` holds synthetic Mac baselines; compare those only as ratios.

## 12. Application releases

### 12.1 Mobile [M]

1. Raise the version name in `moneko-mobile/pubspec.yaml` (now `5.1.0+280`), for example to `5.2.0+281`. The forced update compares version names only, so raising only the build number would not force anyone to update.
2. Commit on `main` and build both platforms from that commit.
3. Release only after §9–§11 pass. A phased rollout is recommended.
4. **New copy:** the build has five English-only strings with code fallbacks: `walletChangeNotSaved`, `transferChangeNotSaved`, `pocketsAiNeedsSpendingHistory`, `pocketsAiTooManyPockets`, `bankRefreshNeedsReconnect`. Export the translation catalogue before the release if other languages should have them.

### 12.2 Desktop [M]

1. **Contents:** desktop `main` holds the release hardening (chained queued edits carry their baseline) and the audit fixes:
   - Pocket category links, and caches from the previous version not restored;
   - bank linking and Reconnect;
   - transfer editor wallets and baselines;
   - terminal 409s;
   - the AI Pocket plan cycle start;
   - Archive hidden on the default wallet;
   - email review processing;
   - receipts exported through public URLs.
2. **Push only after §8.** If Firebase App Hosting (`apphosting.yaml`) rolls out automatically from `main`, pushing `main` deploys the browser dashboard. So push desktop `main` only after the backend is deployed.
3. **Build and publish.** Raise `version` in `package.json` (now `0.1.0`). Build with `bun run build:desktop` on each target OS. Upload all generated installers and update metadata to the update feed, as described in `moneko-desktop/README.md`.
4. **Upgrade behaviour:**
   - Pocket months cached by the previous version are not restored, and the page refetches them.
   - Pocket saves queued by it replay without replacing categories, so they cannot erase links. A category removal merged into such a queued save is not applied (§17).
5. **Optional:** enforce the release through the `desktop` row of `public.app_version_config`.

### 12.3 Web frontend

No deployment for this initiative.

## 13. Forced update [M, only after both store builds are live]

```sql
select platform, latest_version, force_update, update_message from public.app_version_config order by platform;
update public.app_version_config
set latest_version = '<new version name, e.g. 5.2.0>', force_update = true
where platform in ('ios', 'android');
```

**Version format:** `latest_version` is the version name only, numbers separated by dots. Never append `+build`: the app compares the parts as integers.

**Verify** on one device still on 5.1.0: the update screen appears at launch and on resume. When the device can't reach the server, the check fails open.

Undo:

```sql
update public.app_version_config set force_update = false where platform in ('ios', 'android');
```

## 14. Legacy cleanup after adoption [M, later]

Do this only when all of the following hold:

- The forced update has been active for an agreed period, for example 14 days.
- Check 7, rerun with `track_functions = pl` (§16), shows no growth across that period in calls of: `get_mobile_delta_v*`, `get_mobile_transfer_delta_v1`, `get_user_analytics*`, `get_user_transactions_page_v1`–`v5` and `get_home_mom_transactions_v*`.
- Check 6 shows no new scans of the 12 indexes.

```bash
cd moneko-web
supabase migration new drop_legacy_mobile_reads
# Paste supabase/scripts/after_forced_update/drop_legacy_mobile_reads.sql into the new file,
# without its first comment block ("NOT A MIGRATION YET ..."), then:
supabase db push --dry-run      # exactly this one new migration
supabase db push
```

This drops the superseded reads and their 12 indexes. App installs older than this release stop syncing afterwards, which is why it waits for the forced update.

## 15. Rollback and recovery

### 15.1 Database

`supabase/scripts/mobile_sync_rollback.sql` holds one block per step of the transaction-loading release, newest first. Running the whole file does nothing; copy the block you need. The audit's migrations (blocks 11–15 below) are fix-forward only; their notes say what reverting would reopen.

Before block 3 or 4, withdraw the new app build: set `force_update = false` and halt the store rollout.

| Block | Step | Rollback |
|---|---|---|
| 1 | Legacy cleanup (§14) | Re-run the listed old function definitions, then `20261212120000` and `20261212131000` again |
| 2 | `140000` wallet totals | First restore `list-wallets` from its backup (§15.2); its old version pages the ledger. `update-wallet-balance` also reads the totals: redeploy it from the release commit only after re-creating them. Then drop `get_wallet_ledger_totals_v1` |
| 3 | `131000` read contract | a. Drop the 17-argument page v6. b. Restore the 16-argument page v6 from `20261210130000` and the summary from `20260815120000`. c. Drop the two helpers. Tested on PostgreSQL 17 |
| 4 | `130000` sync revisions | Only once no released build calls `mobile_sync_pull_v1`. Tested on PostgreSQL 17 |
| 5 | `124000` edit baselines | Fix forward: the previous batch function failed on every call |
| 6 | `123500` authorization | Fix forward. If a legitimate caller of a now service-only function appears, re-grant that one function to that one role |
| 7 | `123000` notifications | Fix forward |
| 8 | `122000` settlement privacy | Fix forward |
| 9 | `121000` contact owners | Drop its triggers and functions; owners already set stay |
| 10 | `120000` read privacy | Fix forward |
| 11 | `150000` receipt reads | Fix forward. Re-creating `Authenticated users can view all receipts` would let every user list everyone's receipts again |
| 12 | `151000` personal budgets | Fix forward. Re-creating the four Space-wide policies of `20251021` would expose members' personal budgets again |
| 13 | `160000` recurring confirmation | Fix forward. The previous definition breaks every confirmation of an imported series |
| 14 | `161000` occurrence wallet | Fix forward. To revert, first restore `update-recurring-occurrence`, then re-run the function from `20261210120000` and drop the 8-argument version |
| 15 | `162000` bank logo | Re-running the definition from `20260517120000` is harmless: logos stop showing |

### 15.2 Edge Functions

Fix forward by default. A backup from §3 may be restored only where the last column of §A4 allows it:
```bash
supabase functions deploy <name> --project-ref "$PROJECT_REF" --workdir "$RELEASE_DIR/functions-before" [--no-verify-jwt]
```
Use the JWT setting recorded in `functions-before.json`.

**Never restore** a function whose old version carries a security, privacy or money defect that this release fixes. §A4 marks these "No":
- `acknowledge-income`, `categories`, `delete-expense`, `email-import-review-submit`, `feature-flags-check`;
- `households-compute-splits`, `list-expenses`, `list-income`, `resend-inbound-webhook`, `save-income`;
- `save-transactions-batch`, `siri-assistant`, `update-expense`, `update-transactions-batch`, `update-wallet-balance`, `update_guest_session`.

**Two exceptions:**
- `list-recurring-occurrences`: keep it while the new mobile build is live; that build requests several series at once.
- The late-edit checks act only on requests that carry a `baseline`, which only the new mobile and desktop builds send. If they misbehave, halt those builds and fix forward.

### 15.3 Apps and data

- **Mobile:** halt the phased rollout and set `force_update = false`. Builds from before this release keep working until §14.
- **Desktop:** re-upload the previous installers and metadata to the update feed, and roll the browser dashboard back to its previous App Hosting rollout.
- **Device data:** a device whose sync cursor is older than the pruned history resyncs by itself; its queued changes are kept.
- **Last resort:** restore the §3 backup. Everything written after the restore point is lost.

## 16. Optional diagnostics [O]

| Script (`supabase/scripts/mobile_read_diagnostics/`) | Purpose                                                |
| ---------------------------------------------------- | ------------------------------------------------------ |
| `01_restricted_rows_exposed.sql`                     | Restricted rows the old reads exposed to other members |
| `02_rows_without_an_owner.sql`                       | Contact-saved rows without an owner                    |
| `03_history_size_per_account.sql`                    | Large accounts for §9 and §11                          |
| `04_expenses_index_usage.sql`                        | Index usage on `expenses`                              |
| `05_read_timings.sql`                                | Server read timings for one account (§9)               |
| `06_slowest_statements.sql`                          | Slowest statements (needs `pg_stat_statements`)        |
| `07_release_preflight.sql`                           | §4 and §9                                              |

Check 7 needs function statistics. Turning them on changes a live database setting, so that is your call:

```sql
alter database postgres set track_functions = 'pl';
```

## 17. Known issues this release does not fix

The audit's contract matrix (`docs/releases/2026-12-contract-audit-matrix.md`) lists every interaction and finding with its evidence. These remain open.

### 17.1 Product decisions needed
1. **GPT action `analyzeExpense`.** It always answers 401: `analyze-expense` dropped its GPT branch in `94311e99` (2025-11). The other seven actions work. Either remove the action from `docs/gpt-actions-schema.json` or restore a guest path.
2. **Plaid review for a Space admin.** An admin who reconnects a bank another member linked cannot open the review page: its reads are the creator's only. Either let admins read them, or skip the page for them.
3. **What `balances_only` counts in totals.**
   - `households-summary` and the Space totals count other members' `balances_only` amounts.
   - Siri, and the unused `list-income` summary, now count only `full` rows.
   Decide whether Siri should count `balances_only` amounts too.
4. **Removing a member.** On mobile, only the owner is now offered Remove, because the database lets only the owner delete another member. If admins should remove members, a backend policy is needed.
5. **Legacy categories:**
   - auto-created "transportation" categories (§9 query);
   - `manage-user-categories` delete also moves expenses filed under a built-in name.
6. **Desktop `Home production callback regression: manual-wallet`:** resolved by test correction (approved). A new manual draft starts from the default category, as on mobile.

### 17.2 Remaining defects (not fixed in this release)
- **Mobile, other queue kinds still cancelled after 8 attempts even when offline:** recurring template and series edits and deletes, shared budgets, scenario history. Cancellation is visible, not silent.
  - Wallet and transfer changes are no longer cancelled this way, except balance changes, which keep the 8-attempt limit on purpose: their absolute target must not apply hours late. A balance baseline would need a backend contract change.
- **Mobile, outbox gap from before this work:** if the app is killed between cancelling a transfer's create and cancelling its queued edits, the leftover edits have no create to wait for and stall the drain until they are cleared.
- **Mobile, wallets:**
  - a wallet create retried after a lost reply can create a duplicate (`save-wallet` has no idempotency key);
  - edits to a wallet whose create is still queued are rejected;
  - queued wallet changes are not tied to the account, so after an account switch on one device they are sent with the new account's session;
  - offline wallet renames are not shown after an app restart until they sync;
  - a transfer whose note is literally "Transfer in" or "Transfer out" reads back as having no note.
- **Mobile, other:**
  - a multi-select delete where one row fails gets `200 success:false` and is retried;
  - the series delete is sent both directly and from the outbox;
  - editing a recurring payment from the transaction-detail fallback route sends amount 0;
  - after an edit syncs, the local row loses its wallet name until the next sync;
  - the instant spending preview for "debt payments" and "bank fees" differs from the server until sync;
  - `ErrorHandler` turns every 409 into "This item changed recently" (still on bank disconnect);
  - a refused App Store commitment shows a raw error;
  - a member reminder's 403/429 shows a generic message.
- **Desktop:**
  - "Edit amount" is offered on bank-linked wallets (refused with the server's reason);
  - a category removal merged into a Pocket save queued by the previous version is not applied;
  - every edit sends the current Space, so on a Space with auto-split on, an edit of an unsplit shared transaction creates a split;
  - calendar settings read `user_contacts` with `maybeSingle`, which fails for a user with duplicate rows.
- **Backend:**
  - batch merchant edits on bank rows are not recorded as user overrides, so the next Plaid update can restore the bank's merchant;
  - a category name with a double space is normalised differently by category management and by saves;
  - an invalid category name is refused on create but stored as "other" on edit;
  - `update-preferred-timezone` stores "UTC+0800" as "UTC+0800:00";
  - `siri-assistant`'s expense read is capped at 1,000 rows;
  - a removed member's pairwise balance cannot be opened or settled;
  - an admin's edit of another member's personal budget is now refused (intended);
  - a user's rename updates `household_members.user_name` only where they are an admin (needs a SECURITY DEFINER function);
  - `list_mobile_bank_connections` shows a logo only for connections saved with `institution_logo_url`.
- **Release mechanics:**
  - 21 Edge Function files import `supabase-js@2` without a minor version, so type checks and deploys use whatever 2.x esm.sh serves that day.
- On 2026-12-13, `deno check --no-lock` passes for 41 of the 61 functions in §A4. The other 20 have type errors with exactly the same counts on the unchanged base, so none is new. Several of them passed on 2026-12-12: the unpinned import changed under them. Deploys do not type-check.
  - Functions with errors: `analyze-expense`, `bank-sync-processor`, `delete-expense`, `email-import-review-inspect`, `email-import-review-submit`, `email-import-settings`, `feature-flags-check`, `households-compute-splits`, `households-process-notifications`, `households-send-nudge`, `households-send-push-notification`, `list-income`, `plaid-maintenance`, `plaid-user-offboarding-cleanup`, `plaid-webhook`, `resend-inbound-webhook`, `save-expense`, `save-transactions-batch`, `save-wallet-transaction`, `update-expense`.
  - Pinning those imports is a separate change that needs its own testing.

### 17.3 Suspected, needs production data to confirm
- Three Plaid cron jobs may still call functions that never existed (`plaid-lifecycle-enforcer`, `plaid-retention-cleaner`): check `cron.job`.
- The email trigger of `20250827_update_email_trigger.sql` reads settings that may not exist.
- Deleted functions (`twilio-whatsapp-fallback`, `finance-update`, `process-expenses`) may still be deployed and set as Twilio's fallback URL.
- `edge-error-digest` accepts unauthenticated calls.
- The invite-reminder cron uses the legacy JWT service key.
- Dashboard v1 reads (recent, calendar, currency summaries, user activity) still accept Personal rows saved through the caller's contact. After `121000`'s normalisation, only rows listed in `expense_owner_normalization_issues` can remain.
- Production row policies on `account_transfers` let a member who left a Space change their old transfers there (no client does).
- Restoring a wallet skips the free plan's two-wallet limit.

### 17.4 Open security items (from before this initiative)
- The learning functions trust user ids sent in the request body: `get-user-xp`, `get-user-courses`, `get-user-completed-lessons`, `unlock-next-lesson`, `store-course-from-ai`, `verify-and-reward`, `user-activities`.
- The abandoned goal functions are still deployed.
- The `subscription-founder-followup` webhook is unauthenticated.
- The two-argument `is_member_of_household` is callable with the public key (check 8c).
- The app shows the 18 default category names in English, while pushes use localized labels.

### 17.5 Last-writer-wins by design
Recurring-series edits, deletes after a newer edit, and single edits arriving within milliseconds of each other.

## Appendix A. Inventory (from git history and the final branches)

### A1. Migrations of this initiative (14, plus 1 held back)

All are in `moneko-web/supabase/migrations`. None has been verified as deployed; confirm with `supabase migration list`.

| Order | File                                                                | Purpose                                                                                                                                                                                                                                            | Depends on                                                 | When                                                         |
| ----- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| 1     | `20261212120000_mobile_read_privacy_parity.sql`                     | Every SECURITY DEFINER transaction read (old delta v1–v2, page v2, dashboard recent and calendar v1, by-id v1) hides other members' restricted rows                                                                                                | The old read functions                                     | Initial push                                                 |
| 2     | `20261212121000_normalize_contact_owned_expenses.sql`               | A row saved through a linked contact gets that contact's account as owner. **One-time backfill** of existing rows during the push; triggers keep later rows owned; failures recorded in `expense_owner_normalization_issues`                       | —                                                          | Initial push                                                 |
| 3     | `20261212122000_settlement_privacy.sql`                             | Settlement breakdown and split snapshot redact other members' private transactions; settlement history readable by the pair only; direct split-group inserts removed                                                                               | Settlement functions from 2026-07 and 2026-10              | Initial push                                                 |
| 4     | `20261212123000_notification_privacy.sql`                           | `notification_events` recipient-only with the transaction rule; `notify_household_members_expense`, `acknowledge_transaction` and the three daily-nudge helpers service-only; row-level security on the reminder log and the email queue           | —                                                          | Initial push                                                 |
| 5     | `20261212123500_authorization_hardening.sql`                        | 44 SECURITY DEFINER functions service-only and 14 signed-in only; `whatsapp_verifications`, `cron_job_logs`, `expense_categories` and `chat_*` protected; subscriber views service-only; `v_envelope_monthly_spend` reads with the caller's rights | Skips objects a database lacks                             | Initial push                                                 |
| 6     | `20261212124000_transaction_edit_baselines.sql`                     | `bulk_update_transactions` works again (it had failed on every call since 2026-09-16), stays private, compares per-row baselines and locks rows                                                                                                    | `20260923150000`                                           | Initial push, before `update-transactions-batch` is deployed |
| 7     | `20261212130000_mobile_sync_revisions.sql`                          | Sync revisions, removal notes, retention watermark and the daily `prune-mobile-sync-tombstones` job; sync pull, index and rows reads                                                                                                               | `pg_cron`; §6 prebuild; `20261001121000`; `20261201120000` | Initial push                                                 |
| 8     | `20261212131000_transaction_read_contract.sql`                      | One page v6 (adds `p_include_transfers`); shared search rule; ownership rule in page and summary; `get_user_profile_snapshot_v1`                                                                                                                   | `20261210130000`; `20261201120000`                         | Initial push                                                 |
| 9     | `20261212140000_wallet_ledger_totals.sql`                           | `get_wallet_ledger_totals_v1` for `list-wallets`                                                                                                                                                                                                   | —                                                          | Initial push, before `list-wallets` is deployed              |
| 10 | `20261212150000_receipt_reads_own_folder.sql` | The storage API lists and reads only the caller's own receipts (`receipts/{uid}/…`); Space members keep seeing receipts through the stored public URLs | — | Initial push. Desktop export of another member's receipt works from the new desktop build |
| 11 | `20261212151000_personal_budgets_stay_personal.sql` | Drops the four Space-wide `shared_budgets` policies of `20251021`; recreates the four type-aware ones of `20250122`: personal budgets are their owner's | `20261004120000` | Initial push |
| 12 | `20261212160000_recurring_confirmation_drops_series_import_key.sql` | `confirm_recurring_occurrence_v1` no longer copies the series' `import_request_key`, so confirming an imported series works | `20261210120000` | Initial push |
| 13 | `20261212161000_recurring_occurrence_edit_can_unassign_wallet.sql` | `update_recurring_occurrence_v1` gains `p_clear_account` ("No wallet") | `20261210120000` | Initial push, before `update-recurring-occurrence` is deployed |
| 14 | `20261212162000_bank_connection_list_keeps_logo_url.sql` | `sanitize_bank_connection_metadata` keeps `institution_logo_url` (https only) | `20260517120000` | Initial push |
| later | `supabase/scripts/after_forced_update/drop_legacy_mobile_reads.sql` | Drops the superseded reads and 12 indexes                                                                                                                                                                                                          | The forced update adopted                                  | **Separately, after the forced update** (§14)                |

**Scripts that are not migrations:**

| Script                                                              | Purpose             | When                               |
| ------------------------------------------------------------------- | ------------------- | ---------------------------------- |
| `supabase/scripts/mobile_sync_prebuild_indexes.sql`                 | Online index builds | Before the push (§6)               |
| `supabase/scripts/mobile_read_diagnostics/07_release_preflight.sql` | Read-only checks    | Before and after the push (§4, §9) |
| `supabase/scripts/mobile_sync_rollback.sql`                         | Rollback blocks     | Only if needed (§15)               |

**Scheduled job:** `prune-mobile-sync-tombstones` runs daily at 03:41 UTC and keeps removal notes for 90 days. Migration 7 creates it.

### A2. Other workstreams' migrations on the same branch (not this initiative)

Their deployment status is unknown. The push must apply every one still pending, together with A1 (§5, stop condition 3): the functions of §A4 ship code that needs them.

| File                                                            | Workstream                    | Note                                               |
| --------------------------------------------------------------- | ----------------------------- | -------------------------------------------------- |
| `20261201120000_transaction_category_icon.sql`                  | Category icons                | **Required by A1 #7 and #8** (`category_icon_key`) |
| `20261201130000_wallet_capture_channel_dedup.sql`               | Wallet capture                |                                                    |
| `20261203141500_pocket_carry_override_and_rollover_actuals.sql` | Pockets                       |                                                    |
| `20261203150000_fix_household_delete_settlement_cleanup.sql`    | Settlements                   |                                                    |
| `20261204120000_daily_app_activity.sql`                         | App activity                  |                                                    |
| `20261209120000_user_category_choices.sql`                      | Classification learning       |                                                    |
| `20261209130000_category_learning.sql`                          | Classification learning       |                                                    |
| `20261209135000_reset_category_learning.sql`                    | Classification learning       |                                                    |
| `20261209140000_hold_legacy_category_rules.sql`                 | Classification learning       |                                                    |
| `20261210120000_recurring_lifecycle.sql`                        | Recurring lifecycle           | Preflight check 2                                  |
| `20261210130000_transaction_save_key_read_payloads.sql`         | Save keys                     | Preflight check 2; A1 #8 builds on it              |
| `20261210140000_shared_subscription_seat_availability.sql`      | Shared subscription seats     |                                                    |
| `20261211100000_pockets_v2_foundation.sql`                      | Pockets V2                    | Preflight check 2                                  |
| `20261211101000_pockets_v2_persistence.sql`                     | Pockets V2                    | Preflight check 2                                  |
| `20261211102000_pockets_v2_calculations.sql`                    | Pockets V2                    | Preflight check 2                                  |
| `20261212090000_pockets_v2_explicit_selection.sql`              | Pockets V2 explicit selection | Preflight check 2                                  |

### A3. Database objects changed by A1

| Migration | Functions created or replaced                                                                                                                                                                                                                                                                                                                                  | Tables, columns, indexes, triggers, jobs                                                                                                                                                                                                                                                                                                                                                                                                                               | Policies and grants                                                                                                                                                                                                                                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 120000    | `get_mobile_delta_v1`, `get_mobile_delta_v2`, `get_user_transactions_page_v2`, `get_dashboard_recent_transactions_v1`, `get_dashboard_calendar_transactions_v1`, `get_user_expense_by_id_v1`                                                                                                                                                                   | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Grants unchanged                                                                                                                                                                                                                                               |
| 121000    | `set_contact_owned_expense_owner`, `normalize_contact_owned_expenses`, `normalize_expenses_of_linked_contact`                                                                                                                                                                                                                                                  | Table `expense_owner_normalization_issues` (row-level security, no client access); triggers `set_contact_owned_expense_owner` on `expenses` and `normalize_expenses_of_linked_contact` on `user_contacts`; backfill of existing rows                                                                                                                                                                                                                                   | Functions revoked from clients                                                                                                                                                                                                                                 |
| 122000    | `households_get_settlement_breakdown_v2`, `households_get_split_groups_snapshot_v1`                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Pair-only SELECT policies on `household_settlement_events`, `household_settlement_event_allocations_v2` and `household_settlement_event_allocation_status_v2`; policy `Members can create split groups` dropped                                                |
| 123000    | `acknowledge_transaction`, `notification_payload_visible_v1`                                                                                                                                                                                                                                                                                                   | Row-level security on `notification_events`, `recurring_transaction_reminders_sent`, `subscription_followup_email_queue`                                                                                                                                                                                                                                                                                                                                               | All `notification_events` policies replaced by two; clients SELECT only; `notify_household_members_expense`, `acknowledge_transaction`, `get_last_expense_per_user`, `get_recent_log_expense_reminder_users` and `get_log_expense_reminder_stats` service-only |
| 123500    | `calculate_budget_spending` (service-only, scoped check)                                                                                                                                                                                                                                                                                                       | Row-level security on `whatsapp_verifications`, `cron_job_logs`, `expense_categories` (and `chat_sessions`/`chat_messages` where present)                                                                                                                                                                                                                                                                                                                              | Every existing policy on `expense_categories` and `chat_*` replaced; by exact signature, 44 functions service-only and 14 signed-in only; `active_subscriptions` and `invitation_reminder_stats` service-only; `v_envelope_monthly_spend` `security_invoker`   |
| 124000    | `transaction_edit_value_same`, `transaction_edit_group_stale`, `bulk_update_transactions` (7 arguments; the 6-argument version is dropped)                                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Client roles revoked; `service_role` granted                                                                                                                                                                                                                   |
| 130000    | `mobile_sync_stamp_revision`, `record_expense_sync_scope_exit`, `record_account_transfer_sync_delete`, `prune_mobile_sync_tombstones`, `mobile_sync_visible_expenses`, `mobile_sync_visible_transfers`, `mobile_sync_transaction_json`, `mobile_sync_transfer_json`, `mobile_sync_epoch`, `mobile_sync_pull_v1`, `mobile_sync_index_v1`, `mobile_sync_rows_v1` | Columns: `sync_revision` on `expenses`, `account_transfers` and `account_transfer_sync_tombstones`; `seq` (new primary key) on `account_transfer_sync_tombstones`. Tables `expense_sync_tombstones` and `mobile_sync_retention`. 11 indexes, 7 of them prebuilt in §6. Triggers `mobile_sync_stamp_revision` (3 tables), `mobile_sync_record_delete`, `mobile_sync_record_scope_change`, `account_transfer_sync_scope_change`. Cron job `prune-mobile-sync-tombstones` | Only the pull, index and rows reads are callable by clients                                                                                                                                                                                                    |
| 131000    | `transaction_matches_search`, `get_user_transactions_page_v6` (17 arguments; the 16-argument version is dropped), `get_user_transactions_summary_v2`, `get_user_profile_snapshot_v1`                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Explicit grants                                                                                                                                                                                                                                                |
| 140000    | `get_wallet_ledger_totals_v1`                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Explicit grants                                                                                                                                                                                                                                                |
| 150000 | — | — | Storage policy `Users can view their own receipts` (SELECT, own folder) replaces `Authenticated users can view all receipts` |
| 151000 | — | — | `shared_budgets`: four Space-wide policies dropped; four type-aware policies (re)created |
| 160000 | `confirm_recurring_occurrence_v1` | — | Grants unchanged |
| 161000 | `update_recurring_occurrence_v1` (adds `p_clear_account`; the previous signature is dropped) | — | Grants unchanged |
| 162000 | `sanitize_bank_connection_metadata` | — | Revoke unchanged |

### A4. Edge Functions to deploy (57)

**How the list was found:** from git, every function whose relative-import closure contains a file this initiative changed, in the transaction-loading release or in the audit. That includes the shared modules `accounts.ts`, `category-colors.ts`, `ai-category-classifier.ts`, `transaction-privacy.ts`, `transaction-edit-baseline.ts`, `recurring-occurrence-errors.ts` and `email-import-review.ts`.

**Not deployed, by design:** no other function needs redeploying for a changed RPC contract or authorization rule.
- Every Edge Function that calls a now service-only RPC already uses the service-role client.
- The batch and page RPCs keep defaults compatible with older callers.

**Configuration:** no function needs a new secret or environment variable, and `config.toml` did not change.

**JWT setting:** every function keeps its live value, which the deploy script enforces.

**No known caller:** `wallets-overview` and `households-send-nudge`. They are deployed only because they import changed shared modules.

| Function | Why it is deployed | `config.toml` verify_jwt | Restore its backup in a rollback (§15.2)? |
|---|---|---|---|
| `acknowledge-income` | Caller from the login token; private, other-user and non-member incomes get 404. also: privacy rule | not set | No |
| `analyze-expense` | Shared: Transportation built in; classifier ignores malformed learned choices | not set | Yes |
| `archive-wallet` | Shared: a failed wallet read is a 500 | not set | Yes |
| `bank-sync-processor` | Shared: Transportation built in | not set | Yes |
| `categories` | Internal-service secret required: it acted on any phone number for anyone with the public key | not set | No |
| `classify-notification-capture` | Shared: a failed wallet read is a 500; Transportation built in | not set | Yes |
| `confirm-recurring-occurrence` | Duplicate-record answer is a final 400 (with migration 160000: imported series confirm again). also: duplicate record is a final 400 | not set | Yes |
| `create-wallet-transfer` | Shared: a failed wallet read is a 500 | not set | Yes |
| `delete-expense` | Privacy guard; no notifications about private rows. also: privacy rule | not set | No |
| `delete-wallet` | Shared: a failed wallet read is a 500; Transportation built in | not set | Yes |
| `delete-wallet-transfer` | A delete replayed after a lost reply succeeds. also: a failed wallet read is a 500 | not set | Yes |
| `email-import-review-inspect` | Shared: review replays counted as saved | `false` | Yes |
| `email-import-review-submit` | Batch save handler; a retried review counts its earlier saves as saved. also: privacy rule; a failed wallet read is a 500; Transportation built in; classifier ignores malformed learned choices; push category labels; review replays counted as saved; imports the batch save handler | `false` | No |
| `email-import-settings` | Shared: a failed wallet read is a 500 | not set | Yes |
| `expenses-summary` | Shared: Transportation built in | not set | Yes |
| `feature-flags-check` | A body user_id must be the caller | not set | No |
| `file-import-maintenance` | Push category labels | not set | Yes |
| `generate-pocket-month-review` | A wrong cycle start is a 400 with a code, not a 500. also: Transportation built in | not set | Yes |
| `get-subscription` | Returns billing_interval: Android Stripe purchases activate | not set | Yes |
| `households-compute-splits` | Privacy guard; no notifications about private rows. also: privacy rule | not set | No |
| `households-process-notifications` | Push category labels | `false` | Yes |
| `households-send-nudge` | Push category labels | `false` | Yes |
| `households-send-push-notification` | Push category labels | `false` | Yes |
| `list-expenses` | Hides other members' restricted rows. also: privacy rule; Transportation built in | not set | No |
| `list-income` | Hides other members' restricted rows. also: privacy rule; Transportation built in | not set | No |
| `list-recurring-occurrences` | recurringIds: up to 50 series per request | not set | Not while the new mobile build is live |
| `list-wallets` | Ledger totals from get_wallet_ledger_totals_v1 (needs migration 140000). also: a failed wallet read is a 500 | `false` | Yes; required before rollback block 2 |
| `manage-user-categories` | Shared: Transportation built in | not set | Yes |
| `plaid-create-link-token` | Shared: Transportation built in | not set | Yes |
| `plaid-exchange-public-token` | Shared: Transportation built in | not set | Yes |
| `plaid-item-control` | Sync bank on an expired login: 409 reconnect_required and the connection marked. also: a failed wallet read is a 500; Transportation built in | not set | Yes |
| `plaid-maintenance` | Shared: Transportation built in | not set | Yes |
| `plaid-sync-transactions` | Shared: a failed wallet read is a 500; Transportation built in | not set | Yes |
| `plaid-user-offboarding-cleanup` | Shared: Transportation built in | not set | Yes |
| `plaid-webhook` | Shared: Transportation built in | not set (public webhook) | Yes |
| `recurring-lifecycle` | Shared: duplicate record is a final 400 | not set | Yes |
| `resend-inbound-webhook` | Batch save handler, labels, privacy. also: privacy rule; a failed wallet read is a 500; Transportation built in; classifier ignores malformed learned choices; push category labels; review replays counted as saved; imports the batch save handler | not set (public webhook) | No |
| `restore-wallet` | Shared: a failed wallet read is a 500 | not set | Yes |
| `save-expense` | Push category labels. also: a failed wallet read is a 500; Transportation built in; duplicate record is a final 400 | not set | Yes |
| `save-income` | Restricted incomes not announced; labels. also: privacy rule; a failed wallet read is a 500; Transportation built in; push category labels; duplicate record is a final 400 | not set | No |
| `save-recurring-occurrence-override` | Duplicate-record answer is a final 400. also: Transportation built in; duplicate record is a final 400 | not set | Yes |
| `save-transactions-batch` | Restricted rows neither described nor counted; labels. also: privacy rule; a failed wallet read is a 500; Transportation built in; push category labels; imports the batch save handler | not set | No |
| `save-wallet` | Shared: a failed wallet read is a 500 | not set | Yes |
| `save-wallet-transaction` | Push category labels. also: a failed wallet read is a 500; Transportation built in; classifier ignores malformed learned choices | `false` | Yes |
| `siri-assistant` | Hides other members' restricted rows; the spoken total counts spending only. also: privacy rule | not set | No |
| `skip-recurring-occurrence` | Shared: duplicate record is a final 400 | not set | Yes |
| `telegram-ai-bot` | Push category labels. also: Transportation built in; classifier ignores malformed learned choices | not set (public webhook) | Yes |
| `twilio-whatsapp-ai-bot` | Push category labels. also: Transportation built in; classifier ignores malformed learned choices | not set (public webhook) | Yes |
| `unconfirm-recurring-occurrence` | Shared: duplicate record is a final 400 | not set | Yes |
| `update-expense` | Accepts category_icon_key; an unchanged merchant keeps its identity; privacy guard; late-edit baselines. also: privacy rule; a failed wallet read is a 500; Transportation built in; duplicate record is a final 400 | not set | No |
| `update-preferred-timezone` | UTC and IANA names accepted (validated with Intl) | not set | Yes |
| `update-recurring-occurrence` | "No wallet" unassigns a recorded payment (needs migration 161000). also: duplicate record is a final 400 | not set | Only before migration 161000 is rolled back |
| `update-transactions-batch` | Privacy, baselines; failures say retry or not (needs migration 124000). also: Transportation built in; late-edit baselines | not set | No |
| `update-wallet` | Shared: a failed wallet read is a 500 | not set | Yes |
| `update-wallet-balance` | Balance from the ledger total, like list-wallets (needs migration 140000). also: a failed wallet read is a 500 | not set | No |
| `update-wallet-transfer` | Transfer baseline, applied:false. also: a failed wallet read is a 500; late-edit baselines | not set | Yes |
| `wallets-overview` | Shared: a failed wallet read is a 500 | not set | Yes |

### A5. Functions changed only by other workstreams (not deployed by this release)

Their import closures hold other workstreams' changes made since the initiative began; this initiative changed nothing in them. Check their status with their owners, especially before the mobile release, whose build contains those features:

`ai-scenario-planner`, `get-budget`, `merchant-logo-bootstrap`, `merchant-resolution-worker`, `merchant-user-search`, `recurring-read`.

### A6. Changed but not deployed

These have no deployment step:
- **Backend tests:**
  - `tests/*.test.mjs`, including the new `frontend-backend-contract.test.mjs` (every Edge Function, RPC with its arguments, table and bucket the apps use exists), and `supabase/functions/_tests/*`.
  - **Diagnostics:** `supabase/scripts/mobile_read_diagnostics/01`–`06`. `07` gained check 2b.
- **Release documents:** this runbook, `docs/releases/2026-12-contract-audit-matrix.md` and `deploy-release-2026-12-transaction-loading.sh`.
- **Mobile and desktop source, tests, the benchmark and `PERFORMANCE_AUDIT.md`:** they ship with the app builds (§12).
- **Not changed by this initiative:** `supabase/config.toml`, the existing `deploy-*.sh` scripts, environment variables and secrets, and the web frontend.

### A7. Commit inventory

Taken from git history: the commits each primary branch received from this initiative. First the transaction-loading release (93 commits: the release merges, the four commits fast-forwarded onto mobile `main` after the merge, the commit made directly on web `production`, and desktop's release hardening). Then the integration audit (66 commits, merged with `--no-ff`; this file's own commit follows them).

#### Transaction-loading release

##### Mobile (moneko-mobile, merged into main): 51 commits, starting from 3edede88

- `6586cb1c` 2026-12-10 test: add a synthetic benchmark for the local transaction store
- `c06cb8c8` 2026-12-10 perf: skip unchanged server rows when caching transactions
- `0d829549` 2026-12-11 perf: read the index-backed delta and stop a single row aborting sync
- `1227bb48` 2026-12-11 feat: verify that the local copy of each Space is complete
- `66b80063` 2026-12-11 perf: read verified Spaces from the device and trim the resync
- `c83f671d` 2026-12-11 perf: compute the local feed summary in one pass
- `19665520` 2026-12-11 perf: serve analytics transactions from the verified local copy
- `8a3f54e7` 2026-12-11 perf: share recurring occurrence reads and load series concurrently
- `deb0c20b` 2026-12-11 perf: read the wallet ledger once instead of once per end date
- `a570a57c` 2026-12-11 perf: start independent startup steps together
- `a3ee2dd7` 2026-12-11 fix: make local feed filters list what the server lists
- `a0dbf4c2` 2026-12-11 fix: keep a verified Space's newest rows current for joined fields
- `5fd20d0c` 2026-12-11 docs: record the third performance pass in the mobile audit
- `104d064a` 2026-12-11 fix: time Space verification with one clock
- `5176e1b4` 2026-12-11 perf: sync transactions by server revision and verify each Space by digest
- `fdc879bc` 2026-12-11 fix: search and category matching follow the server rule in every script
- `1249e8be` 2026-12-11 perf: answer currency totals and the first-transaction check from a verified local copy
- `028315f5` 2026-12-11 perf(pockets): drop the recurring reads whose result was discarded; one reload per burst
- `18475f6f` 2026-12-11 perf(insights): a monthly report recomputes only for changes that can reach it
- `e9eca53b` 2026-12-11 perf(wallets): net worth history in one pass over the ledger
- `ad7f1694` 2026-12-11 fix: ask for the required app version again on every resume
- `d6c3b3bf` 2026-12-11 test: benchmark reports p50/p95/p99 over repeated runs, up to 100k rows
- `0f338dc6` 2026-12-11 perf(recurring): occurrence ledgers of many series travel in one request
- `44acd881` 2026-12-11 fix: refreshing a verified Space pulls server changes
- `7785f445` 2026-12-11 perf: analytics no longer holds the transaction history in memory
- `4e006607` 2026-12-11 test: benchmark a search that matches nothing
- `39e2d78b` 2026-12-11 docs: record the fourth performance pass and its measurements
- `d20902b5` 2026-12-12 fix(sync): recover after pruned removal notes; sync never undoes itself
- `bd170795` 2026-12-12 fix: an account's period selection follows only its own month start day
- `1619ac0b` 2026-12-12 fix: no extra haptic when an AI receipt appears
- `20cc991c` 2026-12-12 fix(recurring): occurrence progress shows its values in the right places
- `abf4cf00` 2026-12-12 fix: budget bubble height accounts for its border
- `c06d603d` 2026-12-12 fix(pockets): recurring forecasts count the same with or without other spending
- `5d6329e9` 2026-12-12 fix: server pages list the same transfers as local reads
- `07893d95` 2026-12-12 perf: lighter wallet ledger read and search folding, same results
- `583e1be2` 2026-12-12 fix(import): duplicates are found before anything can be imported
- `2bd26798` 2026-12-12 chore: trace sync passes, pull pages, repair, recovery and the ledger read
- `1c66b298` 2026-12-12 chore: remove dead providers and the unreachable month-over-month path
- `c58089be` 2026-12-12 fix(privacy): settlement screens show private rows without their details
- `8d7769b4` 2026-12-12 chore: refer to the renamed release migrations
- `09a2089c` 2026-12-12 test: let the held-save check finish before expecting the details sheet
- `b2b3940e` 2026-12-12 fix(privacy): cached settlement history is purged with the other derived caches
- `6dc8705c` 2026-12-12 test: benchmark the wallet ledger read; record the fifth pass
- `f622bc26` 2026-12-12 fix(settlements): a locally deleted split moves the net by its pair share
- `944dad16` 2026-12-12 fix(sync): queued edits never undo a newer confirmed change
- `d5eaae7e` 2026-12-12 fix(wallets): a late transfer edit never undoes a newer one
- `f19b4117` 2026-12-12 fix(wallets): a kept-newer transfer clears this edit's optimistic balances
- `f0b74351` 2026-12-12 fix(outbox): queued work keeps its order within one millisecond
- `21e4103e` 2026-12-12 fix(sync): an edit's baseline names the field that goes with it
- `9aa70a2e` 2026-12-12 fix(sync): chained queued edits keep what another device changed
- `fb069b45` 2026-12-12 fix(sync): edit baselines follow what the screen showed and the server applied

##### Backend and web (moneko-web, merged into production): 37 commits, starting from 1a768241

- `60d8469b` 2026-12-10 fix: hide other members' restricted transactions from mobile delta and page reads
- `f731dd97` 2026-12-10 feat: add index-backed mobile delta v7 and sync completeness reads
- `9615a435` 2026-12-11 test: record server feed results for the mobile device-parity test
- `f8c23d9b` 2026-12-11 chore: add read-only diagnostics for the mobile transaction reads
- `71bba96d` 2026-12-11 perf: compute wallet balances with one aggregate statement
- `73f9bc1a` 2026-12-11 perf: mobile sync by server revision; one-function transaction page
- `8c901f84` 2026-12-11 fix: close three more definer reads to restricted rows; name the owner of contact-saved rows
- `4d024e3a` 2026-12-11 feat: profile snapshot read without the transaction history
- `cdb21fd3` 2026-12-11 chore: migration that drops the superseded mobile reads and their indexes
- `86a08cb7` 2026-12-11 perf: list-recurring-occurrences reads many series in one request
- `ae8ccd21` 2026-12-11 chore: hand-run rollback steps for the mobile read release
- `fab6a2f5` 2026-12-11 chore: make the rollback file inert when run whole
- `d746295f` 2026-12-12 fix(sync): removal history that survives pruning, account deletion and moves
- `3f8a79a9` 2026-12-12 feat: the transaction page lists a Space's transfers when asked
- `e4daa608` 2026-12-12 chore(list-wallets): no row-by-row fallback for the ledger aggregate
- `80f285ac` 2026-12-12 fix: definer reads hide a row with no privacy scope, as the row policy does
- `f6767331` 2026-12-12 chore: read-only preflight checks for the mobile read release
- `a5002d24` 2026-12-12 test: repair fixtures that fell behind the code
- `f1de2761` 2026-12-12 fix(privacy): splits and settlements no longer disclose private transactions
- `061fbd21` 2026-12-12 chore: date the release migrations after the latest production migration
- `7db96bb4` 2026-12-12 test: the wallet notification fixture answers the explicit-Pocket check
- `bc317eca` 2026-12-12 chore(release): keep the post-update cleanup out of the release push
- `81e97911` 2026-12-12 fix(rollback): restore the old page read without an ambiguous overload
- `bb29c69b` 2026-12-12 chore: preflight names the migrations instead of old step numbers
- `0bf62f73` 2026-12-12 fix(notifications): pushes name the default categories in the reader's language
- `8bbe5722` 2026-12-12 fix(update-expense): a late edit never undoes a newer confirmed change
- `e0980d85` 2026-12-12 fix(batch edits): work at all, stay private, and never undo newer changes
- `387a1204` 2026-12-12 fix(update-wallet-transfer): a late transfer edit never undoes a newer one
- `c7046052` 2026-12-12 test: wallet notification localization reads the functions where they live
- `5e68e2fd` 2026-12-12 chore(release): batch-edit migration in the release test, preflight and rollback
- `00228a6b` 2026-12-12 fix(security): notifications only reach and show what their reader may see
- `9d83b939` 2026-12-12 fix(security): close what the public key could reach past row level security
- `c093547d` 2026-12-12 fix(batch edits): grant the batch function to the service role explicitly
- `6d2c9bda` 2026-12-12 chore(release): rollback entries for the notification and authorization migrations
- `b9d71ac5` 2026-12-12 fix(update-expense): a merchant kept as stored teaches no merchant mapping
- `9d41200b` 2026-12-12 fix(batch edits): compare a row's latest version, not the one before a lock
- `daf9fb92` 2026-12-12 fix(security): close the review's findings on the authorization changes

##### Desktop (moneko-desktop): 5 commits, starting from 730032c

- `0934d13` 2026-12-12 fix(settlements): the desktop reads the server's settlement breakdown
- `1c66452` 2026-12-12 fix(transactions): a queued desktop edit never undoes a newer confirmed change
- `9bbb600` 2026-12-12 fix(transactions): an edit's baseline names the field that goes with it
- `a23185a` 2026-12-12 fix(transactions): chained desktop edits carry their baseline forward
- `d28b059` 2026-12-12 fix(transactions): a failed baseline hand-on never counts as a failed edit

#### Integration audit

##### Mobile (moneko-mobile, merged into main): 26 commits after `fb069b45`

- `83a45427` 2026-12-12 fix(recurring): completing a reminder on mobile syncs again
- `15d8bc8b` 2026-12-12 fix(recurring): an unsynced series no longer hides other series' ledgers
- `806f8a33` 2026-12-12 fix(households): only the Space owner is offered Remove, and a refused removal is reported
- `f4870a1d` 2026-12-12 fix(transactions): editing a transaction without a wallet no longer binds one
- `bd5e5401` 2026-12-13 fix(households): an already-used invitation no longer shows "Welcome aboard"
- `ca139b62` 2026-12-13 fix(wallets): queued wallet and transfer changes survive offline and say when rejected
- `1b048297` 2026-12-13 fix(wallets): a retried transfer is stored once, even after a lost reply
- `f3d5590a` 2026-12-13 fix(ios): a capture refused for its Space no longer blocks the Siri and Wallet queue
- `d0a68d65` 2026-12-13 fix(wallets): every queued change of a wallet is kept and sent in order
- `7d499afb` 2026-12-13 fix(pockets): a server Plus denial for AI plans opens the Plus sheet, and refusals say why
- `96c5aef9` 2026-12-13 fix(wallets): a Space member can edit a wallet whose logo someone else uploaded
- `a061bd22` 2026-12-13 fix(wallets): a refused bank refresh says why, and paid-only opens the Plus sheet
- `1585756c` 2026-12-13 fix(wallets): a second transfer edit is applied after the first, never reported saved when kept
- `3614ac16` 2026-12-13 fix(settings): Telegram, WhatsApp, checkout and support refusals show the server's reason
- `5cf07cf2` 2026-12-13 test: Supabase-backed tests skip deep-link detection and wait longer for replies
- `0217ed39` 2026-12-13 fix(capture): a server Plus denial when enabling capture opens the Plus sheet
- `b1915503` 2026-12-13 fix(sync): a queued receipt uploaded before a failed save is reused on retry
- `38d54ad9` 2026-12-13 fix(pockets): Pocket details list expenses added from another currency
- `ffd06096` 2026-12-13 fix(plaid): linking an already connected bank opens that connection
- `09a55854` 2026-12-13 fix(onboarding): starter Pockets never rewrite another currency's budget
- `2f1bedaa` 2026-12-13 fix(wallets): "Sync bank" on an expired bank login offers to reconnect
- `029b0eaf` 2026-12-13 fix(import): rows an earlier attempt already saved count as imported
- `e5809783` 2026-12-13 fix(wallets): an edit of an unsynced transfer no longer holds up the outbox
- `4a587c51` 2026-12-13 fix(recurring): reminder completions queued by 5.1.0 sync after the upgrade
- `12fb6221` 2026-12-13 fix(wallets): a change sent from the screen survives an expired session
- `e484eb54` 2026-12-13 fix(wallets): a queued balance change can no longer apply hours late

##### Web (moneko-web, merged into production): 28 commits after `80280ed7`

- `44aa2e84` 2026-12-12 fix(classification): malformed learned choices count as no evidence instead of failing classification
- `196b86c1` 2026-12-12 test: align classification tests with the saver push and the reduced catalogue
- `54ca70b2` 2026-12-12 test: every backend object the apps reach exists, with the arguments they pass
- `bcdcbb24` 2026-12-12 fix(update-expense): accept the category icon sent with a category change
- `aefc33d1` 2026-12-12 fix(batch-edit): a batch moves transactions only into a Space the actor belongs to
- `c6bfa3b7` 2026-12-12 fix(authorization): a transaction written with a user's token lands only in the writer's Spaces
- `350a8186` 2026-12-12 fix(read-contract): page rows carry the bank account and transfer wallet label the sync delivers
- `97940b78` 2026-12-12 fix(get-subscription): Android Stripe purchases confirm instead of ending in "not activated"
- `e8f762fc` 2026-12-12 fix(update-preferred-timezone): choosing UTC saves instead of failing
- `781b3a98` 2026-12-13 fix(update-wallet-balance): "Edit amount" lands on the typed balance
- `1a82e3b9` 2026-12-13 fix(update-expense): resending an unchanged merchant keeps the merchant's identity
- `fd1361ef` 2026-12-13 fix(batch-edit): failures say whether a retry can succeed, without database detail
- `81273df1` 2026-12-13 fix(privacy): Space reads by list-income, list-expenses and Siri hide members' restricted rows
- `052f1010` 2026-12-13 fix(storage): users list and read only their own receipts through the storage API
- `695909e6` 2026-12-13 fix(recurring): payments of imported or batch-saved series can be confirmed
- `6886a660` 2026-12-13 fix(budgets): a member's personal budget is theirs alone
- `58ff1a95` 2026-12-13 fix(categories): saving a Transport transaction no longer creates a custom category
- `3a934c52` 2026-12-13 fix(siri-assistant): the spoken spending total counts spending only
- `64cee2e9` 2026-12-13 fix(plaid-item-control): "Sync bank" on an expired bank login asks to reconnect
- `c4cd066b` 2026-12-13 fix(recurring): "No wallet" on a recorded payment takes it out of the wallet
- `d072014c` 2026-12-13 fix(generate-pocket-month-review): a wrong cycle start is a 400, not a 500
- `f1a8e9d3` 2026-12-13 fix(bank connections): mobile connection cards show the institution logo
- `743fa2de` 2026-12-13 fix(email-import-review-submit): a retried review counts its earlier saves as saved
- `ca236fe1` 2026-12-13 fix(update-expense): drop the future-date check that compared nothing
- `728eaba9` 2026-12-13 fix(wallets): a failed wallet read is a server error, not a missing wallet
- `c98ac8de` 2026-12-13 fix(delete-wallet-transfer): a delete replayed after a lost reply succeeds
- `de8bca19` 2026-12-13 fix(categories): only Moneko's own services may call the legacy categories function
- `8840d60a` 2026-12-13 fix(budgets): the personal-budget migration creates the rules it relies on

##### Desktop (moneko-desktop, merged into main): 12 commits after `aba9124`

- `6ccc5c8` 2026-12-12 test: a new manual draft starts from the default category
- `809d2c8` 2026-12-12 fix(pockets): read each Pocket's categories from the month's category links
- `45f4111` 2026-12-12 fix(wallets): desktop can link a new bank and review new accounts again
- `edfc708` 2026-12-12 fix(pockets): desktop AI Pocket plan works for custom financial-month start days
- `6b24b99` 2026-12-12 fix(wallets): transfer edit/delete and the transfer dialog load the Space's wallets again
- `241027d` 2026-12-12 fix(wallets): refused balance edits and transfers roll back with the server's reason
- `db54221` 2026-12-13 fix(export): read receipts through their public URL
- `6799124` 2026-12-13 fix(wallets): a late desktop transfer edit no longer undoes a newer change
- `d036e9c` 2026-12-13 fix(wallets): desktop no longer offers Archive on the default wallet
- `3fe9d83` 2026-12-13 fix(import): an email review still being processed waits for its result
- `3c24288` 2026-12-13 fix(wallets): "Sync bank" on an expired bank login offers Reconnect
- `0a650cf` 2026-12-13 fix(pockets): Pocket months cached by the previous version are not restored
