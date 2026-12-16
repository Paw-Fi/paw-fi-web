# Pockets — Production migration blockers, resolution report

Date: 2026-12-16. Scope: Pocket-related findings of
`docs/releases/2026-12-production-migration-readiness.md`. Nothing was deployed, pushed, committed or
merged, and no persistent database was read or written. All changes are uncommitted in
`/Users/charles/side-projects/Moneko/moneko-web` (branch `production`, HEAD `6c59dc3d`). This report
does not claim Production readiness; that decision belongs to the Phase 3 audit.

## 1. Verdict

**PASS for the Pocket blockers.** Three gates remain open for the final audit. Each is a check I
could not run here, not a known defect:

1. A native, uninterrupted populated rehearsal of the full chain on PostgreSQL 15.8 with the
   Supabase CLI. Docker and Supabase commands are forbidden in this workspace, so my rehearsal used
   real Production rows in PGlite.
2. The Local Supabase suites `pockets-journeys` and `transactions`, from
   `supabase/tests/local/README.md` row "Pocket month save / assignments".
3. The read-only checks §3 and §5 of `supabase/verification/pockets_unified_system_checks.sql` on
   Dev, before and after Dev applies the pending files.

## 2. Original issues and root causes

| Issue                                                                         | Root cause                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `20261215120000` differs from Dev's ledger in 1 of 19 statements              | The file was copied into this checkout at 08:58:09 UTC on 2026-12-15 and applied to Dev before 09:05:10. At 09:05:10 a code-review fix (Space-wide "already has a budget" check for Portfolio Spaces in `continue_due_pocket_months_v1`) was edited into the same file, without knowing it had been deployed minutes earlier. Commit `5c8a4d36` (09:10:16) captured the edited file. |
| `20261215123000` timed out (SQLSTATE 57014, statement 10) at Production scale | The boundary backfill called `recurring_recipient_wall_now_v1` once per budget owner and per Space member (about 9,000 calls). That baseline helper runs `EXISTS (… pg_timezone_names …)` on every call, which loads every zone file: 17.7 ms native, 14.4 ms in PGlite. The Pocket PGlite fixture stubbed this helper, so no test ever measured it.                                 |
| 5,537 orphan allocations and 22,180 orphan category links                     | Historical. Before `20261212155000` there were no foreign keys, so deleting envelopes left their child rows behind.                                                                                                                                                                                                                                                                  |
| Hourly job `continue-pocket-months` live between `120000` and its removal     | `120000` (applied in Dev, immutable) schedules it. Its removal was in `123000`, which runs after two unrelated migrations and commits only at its own end.                                                                                                                                                                                                                           |

## 3. Migration integrity: resolution

**Provenance.** I reconstructed the exact pre-09:05 file from the local OpenCode session record, read-only:

- the 08:52:30 write;
- the 08:52:44 and 08:52:45 edits;
- the 08:58:09 move into this checkout, which made no content change.

Two independent checks confirm it:

- **Dev ledger:** all 19 statements stored by Dev for version `20261215120000` (both captures in
  `~/.local/share/moneko-db/phase3-private-dev/*/ledger.json`, which are identical) appear in the
  reconstruction in order. Nothing but `;` and line breaks lies between them.
- **Committed file:** applying the recorded 09:05:10 edit to the reconstruction reproduces the
  committed file byte for byte (SHA-256 `2742a485…2143953`).

**Restored.** `supabase/migrations/20261215120000_pockets_unified_system.sql` now holds the deployed
bytes (SHA-256 `ef99d8794bc39b51ca5ea05beb332418e582526b946962c620521d683fc8d52a`). The diff
against `HEAD` is the two predicate lines and the two comment lines added after deployment. No
ledger was repaired.

**Which behavior is correct.** The Space-wide check matches the architecture: Space budgets are
unique per Space, currency and month (`budgets_household_unique`). The deployed owner-specific
check gives identical results whenever a Portfolio Space's budgets have one owner who is its member.
Portfolio Spaces refuse invitations (`PRIVATE_SPACE`).

**Data condition.** In the Production backup, no Portfolio Space has budgets from more than one owner
or from a non-member (0 of 0; 2 Portfolio Spaces have two members, but each has a single budget
owner).

**Effect if it had differed.** The insert in `pocket_copy_period_v1` is
`on conflict do nothing`, so a clash with an existing month writes nothing. In the worst case a
legacy mid-month row could coexist; check §5.1/§5.2 detects that.

**No corrective migration.** The routine is retired (section 4), and the deployed body has no
remaining effect that differs from on-read continuation.

## 4. Old continuation routine: no remaining side effects

- **Retirement position.** The new `20261215120100_pockets_unified_continuation_guard.sql`
  directly follows `120000`. It:

  - unschedules the job and drops the function, then commits;
  - after that commit, terminates any backend still running the exact scheduled command
    `select public.continue_due_pocket_months_v1(200);`, refreshes `pg_stat_activity` and stops the
    push only if one is still there.

  A run is one transaction, so terminating it rolls back everything it wrote. After the commit no
  run can start, because the function is gone.

- **Run duration.** A run cannot write before its due-scan completes. That scan uses
  `order by random() limit 200`, so it needs every reader's anchor month first.
  - On the Production rows, the anchor computation alone for the 6,989 readers took **81.9 s**
    (PGlite).
  - The full deployed run had not finished after about **2 hours** and never reached a write.
- **Production push.** The job exists only between two consecutive commits of one push
  (milliseconds). A run started in that interval is ended before it can write.
- **Saved-ahead protection.** `120100` also installs the protection for months saved ahead before
  the rollout (moved from `123000`, body unchanged), so `120000`'s continuation rules are live only
  for those milliseconds.
- **Dev.** The job has run hourly since `120000` was applied. Its months are ordinary continuation
  rows (the same function, sources and copies as an app read). Dev-specific residue is measured by
  §5 (read-only):

  - **5.1:** Portfolio predicate data;
  - **5.2:** duplicated continued months;
  - **5.3:** continued months in front of a month saved ahead;
  - **5.4:** continued months after an unfilled boundary.

  §3.2 lists the job's run history.

- **Required gate after the Production push:** §3.2 must show no `succeeded` run of the job.

## 5. Timeout: the solution, and why it was chosen

`20261215123000` was never applied to any persistent environment (Dev ledger and Production ledger
checked), so it was changed in place.

**Removed:**

- the per-user helper `pocket_anchor_month_at_v1`, used only by this backfill;
- the job retirement and the saved-ahead protection, both moved to `120100`.

**Replaced:** the two per-user INSERTs became one set-based INSERT. Each user's time zone is read
from the latest contact row, in the helper's own order. The real helper then runs **once per
distinct value**, through a representative user, in a `MATERIALIZED` CTE. Start day and the anchor
rule (`pocket_current_anchor_month_v1`) stay per user, and a shared Space takes its latest member.
The semantics are exactly those of the original backfill:

- named zones, daylight saving and fixed offsets go through the same helper;
- null, blank and missing contacts are read as UTC, as before.

**Not adopted: the audit drafts** (`20261215122500_materialize_pocket_boundary_timezone_names.sql`,
`20261217143000_retire_pocket_boundary_timezone_names.sql`). They are left untouched in the audit's
evidence directory. Compared with them, this fix:

- adds no migration, schema or temporary object;
- does not replace the recurring helper `recurring_recipient_wall_now_v1` for the duration of the
  push (that helper is used by recurring confirmation and due paths);
- has no retirement step that depends on `20261217140000`;
- has no lingering object if a push stops midway.

No timeout was raised.

## 6. Timings

| Measurement                                       | Before                                                | After                         |
| ------------------------------------------------- | ----------------------------------------------------- | ----------------------------- |
| Native PostgreSQL 15.8, populated push (audit)    | `123000` cancelled at the 60 s timeout                | not run here (gate 1)         |
| PGlite, Production rows, whole `123000` file      | 100.6 s (PGlite does not enforce `statement_timeout`) | **2.9 s**                     |
| Wall-clock helper calls                           | per user (8,224 Spaces; per-user algorithm 100.1 s)   | **216** (distinct time zones) |
| Native estimate of the helper cost (17.7 ms/call) | ~9,000 calls, about 160 s                             | about 3.8 s                   |

Other Pocket files in PGlite: `100000` 91 ms, `101000` 15 ms, `102000` 10 ms, `090000` 30 ms, `155000` 5 ms,
`120000` 14 ms, `120100` 19 ms, `122000` 2 ms, `20261217120000` 17 ms, `20261217120100` 5 ms.

## 7. SQL files added or modified (all uncommitted)

| File                                                                        | Status                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase/migrations/20261215120000_pockets_unified_system.sql`             | Restored to the bytes deployed in Dev (SHA-256 `ef99d879…fc8d52a`)                                                                                                                                                           |
| `supabase/migrations/20261215120100_pockets_unified_continuation_guard.sql` | **New** (SHA-256 `104b9b6e028cfe0db65737f1922087d61339355ed70eb35348d339ddb8f8a92b`)                                                                                                                                |
| `supabase/migrations/20261215123000_pockets_unified_followup.sql`           | Changed in place; never applied (SHA-256 `58a3a565…080255a`)                                                                                                                                                                 |
| `supabase/verification/pockets_unified_system_checks.sql`                   | 3.2 job runs, 3.4 grants without the removed helper, new read-only §5                                                                                                                                                        |
| `supabase/tests/pockets_v2_postgres_test.ts`                                | `createUserContacts`; new test "boundaries follow each user's own time zone, resolved once per time zone" (real baseline helpers, 18 users and 3 Spaces, equality with the per-user algorithm, 15 helper calls for 18 users) |
| `supabase/tests/pockets_v2_fixture.ts`                                      | `UNIFIED_POCKETS_MIGRATIONS` includes `120100` (other hunks in this file belong to another workstream)                                                                                                                       |
| `docs/pockets-v2-architecture.md`                                           | Five lines naming `120100` and the per-distinct-zone backfill (other hunks belong to another workstream)                                                                                                                     |

Private rehearsal tooling (no data written, aggregate output only):

- **Directory:** `~/.local/share/moneko-db/pockets-rehearsal-20261215/`
- **Scripts:** `rehearsal_full.ts`, `investigate.ts`, `quantify.ts`, `quantify_portfolio.ts`
- **Results:** `result_sample.json`, `investigation.json`
- **Original files, for the before measurements:** `original_20261215123000.sql`,
  `repo_6c59dc3d_20261215120000.sql`

## 8. Data integrity and Pocket calculation (Production rows)

**Setup.** The rehearsal read the private backup (`before.dump`, SHA-256 `6248f6e3…`) directly into
an in-memory PGlite (PostgreSQL 17.5): no network, no cron, nothing written to disk. It uses the
pre-V2 Pocket fixture with the real baseline helpers for time zone and start day, and Production's
lack of foreign keys on the child tables. Rows loaded:

| Table                     |    Rows |
| ------------------------- | ------: |
| `budgets`                 |  16,387 |
| `budget_envelopes`        |  35,799 |
| `envelope_allocations`    |  41,170 |
| `envelope_category_links` | 163,259 |
| `expenses`                | 297,821 |
| `households`              |   1,913 |
| `household_members`       |   2,191 |
| `user_contacts`           |   7,025 |

**Results:**

- **Stored data:** the fingerprints of every pre-existing column in all eight tables are identical
  before and after the full Pocket chain (`storedDataUnchanged: true`). There are zero activation
  rows, one rollout row, and no job function or removed helper.
- **Boundaries:** 6,924 personal and 1,300 shared, equal to the per-user algorithm for all 8,224
  Spaces. At the rehearsal instant (2026-12-16 06:19 UTC) these were 35 personal and 9 shared
  Spaces in November and the rest in December. Production values depend on the deploy instant.
- **Month reads (`get_pockets_month_v3`):** 651 budget-months in 334 Spaces (528 personal, 10
  Portfolio, 113 shared), with forecast on and off, 1,302 reads, 0 errors.
  - **In no read did any Pocket's spent, remaining, available budget or carry change.**
  - 1,094 reads are identical.
  - 206 differ only by `spent_by_envelope` gaining zero entries for Pockets without category links
    (every non-zero value is equal). Mobile and Web treat a missing entry as 0, and the Edge
    Functions read the envelopes list.
  - 2 reads (one budget-month) list 2 fewer Unassigned expenses. Those expenses count in a Pocket
    of the same Space and month whose currency is the expense's but whose budget is another
    currency's. This is the documented rule "unassigned list across the whole Space".
  - Across all Production data this affects **5 budget-months in 5 Spaces, at most 24 expenses**.
    526 envelopes have a currency different from their budget's.
- **The duplicate-link correction changes nothing in Production:** no Pocket links one category
  twice by case or spacing (0).
- **Continuation on read:** the current month of 400 sampled Space/currency pairs was read twice.
  - The first pass created 114 months; the second created 0.
  - 0 duplicates, 0 before a boundary, 0 after the reader's cycle, 0 in front of a month saved
    ahead.
  - Every continued month has the same number of Pockets as its source.
  - §5.1–§5.4 all returned 0.
- **Concurrency.** Months are unique per scope, currency and month (`budgets_personal_unique`,
  `budgets_household_unique`). `pocket_copy_period_v1` inserts `on conflict do nothing` and copies
  Pockets only into the budget it created, under a per-scope advisory lock with a re-check. Retries
  and concurrent readers therefore cannot duplicate a month or its Pockets. This is a code argument
  plus the single-connection rehearsal; true concurrency needs gate 2.

## 9. Historical orphans: safe to keep

- **Counts:** 5,537 orphan allocations and 22,180 orphan category links, identical before and after.
  Both foreign keys are `NOT VALID` (`convalidated = false`). Nothing deletes, rewrites or validates
  them.
- **Every reader reaches child rows through an existing envelope id, so orphans are never read:**
  - **Database:** the core `links` CTE (`envelope_id = any(p_envelope_ids)`), `pocket_copy_period_v1`
    (`l.envelope_id = v_envelope.id`), legacy expressions and rollover (`a.envelope_id = e.id`), and
    `save_pockets_month_v1` (the resolved Pocket id).
  - **Edge Functions:** `wallet-pocket-notification`, `bot/pocket-tools`, `bot/budget-utils` and
    `manage-user-categories` all filter `.in("envelope_id", <existing ids>)`.
  - **Clients:** Mobile, Desktop and Web filter the same way. RLS (`links_select_own`,
    `allocations_select_own`) also requires an existing envelope.
- **Orphans cannot be re-attached:** `save_pockets_month_v1` creates envelopes with server-generated
  ids, and no client inserts envelopes with explicit ids.
- **Creating or deleting a Pocket is unaffected:** new child rows reference existing envelopes.
  Deleting an envelope cascades only to its own child rows. Nothing cascades from budgets or
  envelopes to expenses.
- **Verified results:** with all orphans present, every Pocket total was unchanged and 0 read
  errors occurred.
- **Verdict:** they can remain in Production as they are.

## 10. Rollout behavior and release ordering

**When the unified behavior becomes active.** At the commit of `120000`, independently of any
client. Zero activation rows do not mean disabled.

- **`120000`:**
  - explicit decisions and multi-currency Pockets become available everywhere;
  - every Space member counts as capable;
  - months continue on read from the UTC+14 month;
  - the calculation is unchanged for Pockets without V2 state.
- **`120100`:** the job is gone and saved-ahead months are protected.
- **`123000`:** per-Space boundaries (each earlier than or equal to the UTC+14 month, so the
  interim continuation never creates a month the final rules would not), one calculation, the
  service-role month read, and continuation for bots, Siri and notifications.
- **`20261217120000` / `120100`:** decision semantics. They rewrite nothing in Production, because
  its decision tables are created empty in the same push.

**If the push stops after any Pocket file, the state is consistent.**

**Deployed clients and functions during the transition:**

- **Old clients:** they call the same signatures (`get_pockets_month_v2/v3/v4`,
  `save_pockets_month_v1` exist in Production with identical signatures). They see continued months
  as normal budgets and the unified numbers, and cannot make explicit decisions.
- **New clients against the old database:** both apps treat a missing `pocket_features` as no
  capability (`PocketFeatures.none` / `undefined`) and run in legacy mode, so they can be released
  first.
- **Old deployed Edge Functions:** they keep working; nothing they use is dropped.
- **New Edge Functions:** these 11 call Pocket database functions that exist only after the push,
  so they must be deployed afterwards:

  - `analyze-expense`, `email-import-review-submit`, `get-budget`, `resend-inbound-webhook`
  - `save-expense`, `save-income`, `save-transactions-batch`, `save-wallet-transaction`
  - `siri-assistant`, `telegram-ai-bot`, `twilio-whatsapp-ai-bot`

  `chat_stream` and `premium-dashboard-summary` no longer exist, after `6c59dc3d`.

- **Window between the push and the Edge Function deploy:** new clients see Pocket capabilities from
  `120000` on, but the old `save-expense` ignores `pocketId`. An expense saved with a Pocket in that
  window is saved without it. Both apps name a Pocket only when the server confirms it, so the
  receipt shows none. **Deploy the functions immediately after the push.**

**Order:**

1. Release the new Mobile and Desktop builds.
2. Push the migrations.
3. Deploy the Edge Functions straight away.
4. Run the checks.
5. Enforce the minimum version.

## 11. Tests and rehearsal results

| Check                                                                                                                                                                                                        | Result                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PGlite Pocket suites (`pockets_v2_postgres_test`, `pockets_v2_explicit_selection_test`, `pockets_v2_exclusive_membership_test`, `pocket_carry_audit_regression_test`, `pocket_month_revision_postgres_test`) | **45 passed, 0 failed** (`deno test -A --no-check --no-lock …`)                                                                                                                                                          |
| New regression test                                                                                                                                                                                          | Set-based boundaries equal the per-user algorithm across named, DST, fixed-offset, lowercase, bare-offset, out-of-range, blank, null and missing time zones, and with several contact rows; 15 helper calls for 18 users |
| Independent review (`code-reviewer`)                                                                                                                                                                         | No Critical, High or Medium findings. Low 1 (a false alarm in the termination step) fixed. Low 2 (the guarantee also rests on run duration) turned into the §3.2 gate                                                    |
| Production-row rehearsal                                                                                                                                                                                     | Sections 6 and 8                                                                                                                                                                                                         |
| Not run                                                                                                                                                                                                      | `pockets-journeys` and `transactions` (Local Supabase); native CLI rehearsal; Edge, Node and client suites (no Edge Function or client code changed in this work)                                                        |

A full-coverage read pass over all 16,387 budget-months was attempted. It stalled for hours in its
first read pass and was stopped. The Unassigned and duplicate-link quantification above covers all
Production data through direct SQL.

## 12. Pocket migrations still to deploy

- **Dev (pending):** `20261215120100`, `20261215122000`, `20261215123000`, `20261217120000`,
  `20261217120100`.
- **Production (pending), in order:** `20261211100000`, `20261211101000`, `20261211102000`,
  `20261212090000`, `20261212155000`, `20261215120000`, `20261215120100`, `20261215122000`,
  `20261215123000`, `20261217120000`, `20261217120100`.

**For the audit pin:**

- the directory now holds 48 files (adds `20261215120100` and another workstream's
  `20261217103000_wallet_settled_expense_check.sql`);
- `20261215120000`'s hash changed to the deployed bytes, and the repository now equals Dev's ledger
  19/19;
- `pocket_anchor_month_at_v1` is no longer an expected object of `123000`;
- the two timezone-cache drafts are not part of the chain.

## 13. Unresolved risks and limitations

- **Native PostgreSQL 15.8 not exercised.** PGlite (17.5) does not enforce `statement_timeout`, and
  the full-chain CLI behavior of `120100` (explicit commit followed by a `DO` block) was not run
  (gate 1).
- **Reads are a 4% sample**: 334 Spaces, every month of each. Totals and stored data were checked in
  full.
- **Dev.** Since 2026-12-15 about 09:00 UTC, continuation has run with `120000`'s rules (job and
  reads). Dev may hold months in front of a month saved ahead (§5.3) or after an unfilled boundary
  (§5.4); test data only.
- **Job guarantee.** It rests on removal milliseconds after `120000`, termination of an in-flight
  run, and a run needing more than 80 s before its first write. §3.2 confirms it after the push.
- **Push-to-deploy window** for a Pocket chosen at save (section 10).
- **Boundary time zones.** Boundaries use the time zone interpretation in force when `123000` runs
  (the baseline helper). `20261217140000` changes the interpretation of a few non-canonical values
  later; this matters only for such a user whose cycle starts within hours of the rollout. The audit
  found no offsets needing the canonical rewrite.
- **Visible result changes from the one calculation (approved):**
  - zero entries in `spent_by_envelope`;
  - the Unassigned list in 5 budget-months;
  - no Pocket total changes in Production.
