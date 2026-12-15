# Moneko test coverage audit — 2026-12-15

Scope: `moneko-mobile` and `moneko-desktop` on `main`, and `moneko-web` on
`production`, including `supabase/`. Sibling feature branches, archived migration
history, and deployed environments were outside the execution scope.
See [Local backend verification](README.md) for commands, isolation and suite selection.

## Baseline

| Checkout | Existing test layers and gaps                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mobile   | 443 Dart test files under `test/` plus five device integration files. Riverpod, SQLite, outbox/replay, transaction projection, notifications and UI already have substantial tests. Device integrations did not exercise a disposable Supabase stack. The November 29 LCOV artifact recorded 56,567 / 161,817 lines (34.96%), including generated localization. It predates this checkout; it is not a same-revision baseline. No pre-change branch, statement or function data was available. |
| Desktop  | Bun unit, UI/React, repository/transport, Electron lifecycle, packaging and server tests. Most backend interactions use scripted transport. Existing read, pending-mutation, and transfer-draft fixtures remain in use. No baseline coverage artifact was found.                                                                                                                                                                                                                               |
| Web      | 107 Node test files for routes/content, contracts, pricing, backend handlers and SQL. The existing Mobile/Desktop scanner verifies discoverable literal Edge calls, RPC names and argument names, relations and buckets; dynamic calls and response types need behavioral checks. The Dec 14 handoff recorded 1,388 pass, 2 fail and 12 skips for the existing Web Node suite.                                                                                                                 |
| Supabase | 194 Deno test files in `functions/_tests`, 16 Node Edge test files, and 18 SQL files under `supabase/tests/` (including fixtures and diagnostics). Existing tests use handler-level transport stubs, PGlite fixture schemas, pgTAP, or opt-in native PostgreSQL. There was no unified disposable-stack workflow exercising the current active chain plus the actual HTTP gateway, Auth and database.                                                                                           |

The old Deno household HTTP suite uses environment-provided URLs and keys, and
has scenarios that require additional setup or do not make a substantive
assertion. It is not the local default. The older `households_rls_tests.sql`
fixture inserts a Space without the current required `currency` field, and
does not provision the Auth users that current foreign keys expect. It was not
silently treated as current access-control coverage or run against a hosted
environment. The new suite creates real local users and verifies actual reads
before acceptance and after removal.

## Financial reliability continuation — 2026-12-15

The official loopback stack applied **34 active migrations** and upgraded the
seeded production baseline. `20261215122000_pocket_period_privacy_result_type.sql`
preserves the existing Pocket RPC signature, privileges and privacy predicates.
The historical upgrade check now also reads the preserved linked expense
through the Pocket row function as its owner.

| What the local runs established     | Result                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transfer before the fix             | Both authenticated edits waited on the same row; both subsequently reported success (4 pass, 1 fail across the reproduction run).                                                                                                                                                                                                                                                                              |
| Transfer after the fix              | Only one incompatible edit applies; the other receives the stored row and `amount_cents` conflict. Both ledger legs and the zero analytics effect are checked.                                                                                                                                                                                                                                                 |
| Pocket before the forward migration | A signed-in month read returned PostgreSQL `42804`: column 10 returned `public.privacy_scope` where the function declares `text`.                                                                                                                                                                                                                                                                              |
| Pocket after the migration          | Synthetic dated FX produces EUR 9.26 for USD 12.34. An explicit assignment counts once; a rejected batch writes nothing; clearing the assignment keeps the opt-out until automatic tracking is restored. Edit and deletion reconcile with the USD wallet and native feed. Actual and projected Pocket rows are exercised.                                                                                      |
| Batch/settlement contention         | Real requests are queued on a database lock. One batch edit keeps the new value and one conflicts. One EUR 4.34 settlement applies, the competing snapshot is rejected, and replay cannot add a second event.                                                                                                                                                                                                  |
| Recurring lifecycle                 | Concurrent confirm creates one actual and one debit; a confirmed slot cannot be skipped; non-owner undo is refused; undo restores projection and balance; duplicate skip leaves one skipped row.                                                                                                                                                                                                               |
| Official `all` run                  | 114 pgTAP assertions passed (9 files, 2.40s); 11 of 12 HTTP cases passed; three real clients passed (4.76s / 0.30s / 0.33s); fresh ledger and historical upgrade passed (37.05s). The only local failure was the settlement fixture expecting bank-payment direction in the ledger's original expense-payer field. Corrected the assertion against the stored split contract and ran the affected group again. |

The final targeted `regression` run passed **9 scenarios, 0 failed, 0 skipped**
in **8.83s**, including the corrected settlement and the new Mobile delta case.
Together with four unchanged HTTP contracts, this verifies 13 unique live
scenarios. For delta recovery, a second session sees a later committed edit,
reconnects at its saved cursor, and receives the earlier edit after it commits.
A rolled-back edit never reaches the delta, and the reconstructed cache equals
the authoritative feed. This verifies the server contract without mounting
the app or running its outbox.

Two additional entry points have verified live behavior:
`unconfirm-recurring-occurrence` and `skip-recurring-occurrence`. The cumulative
149-entry inventory now has **21 live**, **12 isolated only**, **1 retired**
(`acknowledge-goal`, isolated `410` regression), **57 static references awaiting
classification**, and **58 with no identified behavioral evidence**. The
per-endpoint evidence is in `finance-edge-evidence.json` under the approved
`moneko-qa.PiFqE4` scratch directory. It combines the `all` inventory with the
final targeted regression log; a failed suite is conservatively unverified in
that `all` run's output alone. Both stacks checked loopback bindings and removed
their own containers. No hosted testing or deployment was performed.

Final arm64 Node 22.18.0 verification: **1,747 passed / 1 failed / 12 skipped**
in **45.77s**, versus 1,743 / 2 / 12 in the prior revision. The remaining
failure is the editorial freshness assertion: the source remains dated
July 15, 2026 and requires editorial revalidation. The native runners'
11 tests and large import test remain opt-in and skipped. The official-stack
fixtures independently cover the overlap invariant from the skipped batch
test and the late-commit/rollback invariants from two skipped sync tests;
the original skipped tests themselves did not execute. Mobile 4,399 pass,
Desktop 1,819 pass, and Deno 1,588 pass are reused; the three actual local
client contracts were rerun as part of the migration verification.

The Web Goal acknowledgement route is inert and the RPC contract scanner
passes without an exemption. The Web financial profile and Essentials modules
now load successfully without backend calls: removed an undefined default
export and an unused nonexistent import. There is still an unrelated typed
navigation error on Essentials. The new route smoke test exercises module
loading, not mounted UI or profile writes.

Web `tsc --noEmit`: **364 diagnostics**, down from 366. Of those, 184 are in
Supabase (84 TS5097 import-extension diagnostics, 77 missing Deno globals/names,
19 unresolved modules and four other issues); 180 are in Web `src`, primarily
59 assignment, 22 missing property, 18 missing export diagnostics and
36 unknown/nullable diagnostics across TS18046–TS18049. No new diagnostic was
introduced. The project still needs separate runtime-aligned type checks
and repair of remaining application contracts; no settings were relaxed.

| Comparable instrumented scope                  | Before (lines / branches / functions) | After                    |
| ---------------------------------------------- | ------------------------------------- | ------------------------ |
| Node Edge handler/helper source, same 44 files | 60.68% / 37.29% / 65.75%              | 60.83% / 37.42% / 66.03% |
| Node Edge shared source, same 148 files        | 42.49% / 62.17% / 52.81%              | 42.42% / 62.17% / 52.81% |
| Web source, same 2 application files           | 98.51% / 80.00% / 100.00%             | unchanged                |
| Generated Web pricing module, one file         | 100.00% / 85.71% / 100.00%            | unchanged                |
| Mobile application code (reused)               | 57.49% / 49.51% / —                   | unchanged                |
| Desktop application and Electron (reused)      | 64.69% / — / 83.23%                   | unchanged                |

The retired handler brings Node Edge source to 45 instrumented files in the
expanded scope. The Vite smoke test does not produce source-mapped Web coverage
in the existing Node reporter. `finance-web-coverage-inventory.json` lists all
767 tracked TypeScript/TSX files and their presence in both LCOV files: two
measured source modules, 762 unmeasured ones, one generated pricing module, and
two declaration files. The percentages are not repository-wide coverage.
No new statement coverage measurement was produced.

Independent read-only review completed after the earlier quota block. It
found no material defects in atomic chat POST/PUT, timestamp validation,
ownership/RLS and RPC grants, legacy message writes, transfer contention,
the Pocket migration or the corresponding tests. It identified one existing,
unused Web `deleteConversation` helper sending DELETE without the session ID
in the path; the current chat consumer does not call it. The review did not
repeat the test runs or inspect installed-client versions.

## Prior official local-stack baseline

The official CLI 2.113.0 applied all 33 active migrations without a registry
override. The runner checked loopback bindings before testing and after the
historical reset. It verified the exact ledger for a fresh installation and
for an upgrade of baseline PostgreSQL fixtures, including historical wallet
and expense amounts, ownership, and an existing chat message with microsecond
precision. Previously applied and archived migrations were left intact.

| Executed on the official stack                   | Passed | Failed | Skipped |               Duration |
| ------------------------------------------------ | -----: | -----: | ------: | ---------------------: |
| pgTAP (9 files, including 8 new chat assertions) |    114 |      0 |       0 |                  4.12s |
| HTTP/PostgREST scenarios (`all`)                 |      8 |      0 |       0 | 9.61s across two files |
| Real client contracts (Mobile, Desktop, Web)     |      3 |      0 |       0 | 11.08s / 1.30s / 0.76s |
| Fresh ledger and historical upgrade              |      1 |      0 |       0 |                 58.02s |
| Follow-up filtered `regression` run              |      4 |      0 |       0 |                  5.12s |

The four follow-up cases are part of the original eight, with new assertions
for single-expense and transfer edits. Later Web changes only added null-safe
access to one assertion; `tsc` confirmed it introduced no diagnostics.
Both local runs exited successfully and confirmed no labelled project
containers remained and the staging directory was removed. Integration traffic
used loopback endpoints, synthetic records, and local Auth keys; no hosted
Supabase environment was contacted, modified, or deployed to.

| Live Edge evidence                                                | Before this audit |             After |
| ----------------------------------------------------------------- | ----------------: | ----------------: |
| Endpoints with passing behavioral scenarios on the official stack |           0 / 149 | 19 / 149 (12.75%) |
| Endpoints without a passing live scenario                         |         149 / 149 |         130 / 149 |

The earlier continuation had verified 16 endpoints. The current `all` run
verified 17; the targeted `regression` run added two more. The live scenarios
exercised `archive-wallet`, `chat_messages`, `chat_sessions`,
`confirm-recurring-occurrence`, `create-wallet-transfer`,
`delete-expense`, `delete-wallet`, `delete-wallet-transfer`,
`households-accept-invite`, `households-create-invite`, `list-wallets`,
`restore-wallet`, `save-expense`, `save-income`, `save-wallet`,
`update-expense`, `update-transactions-batch`, `update-wallet`, and
`update-wallet-transfer`.

The 130 endpoints without live evidence include 12 independently identifiable
isolated handler checks (listed below), 59 with static test references still
to be classified, and 59 with no identified evidence. Counts are conservative:
static references and instrumented lines do not establish that an endpoint's
contract was exercised. The `all` output lists the status of each endpoint.
No registered live suite failed or was blocked in the completed runs.

| Verified isolated handlers (no live claim)                                                                                           | Passing source                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `analyze-expense`, `associate-recurring-series`, `classify-notification-capture`                                                     | Node Edge handler suites for interactive expense analysis, series association, and notification capture |
| `acknowledge-income`, `list-expenses`, `expenses-summary`, `get-budget`, `set-budget`, `feature-flags-check`, `update_guest_session` | Node `security-*-handler.test.mjs` paths with test actors and scripted transport                        |
| `save-transactions-batch`                                                                                                            | Node `save-transactions-batch-privacy-handler.test.mjs`                                                 |
| `generate-pocket-month-review`                                                                                                       | Deno `pocket_month_review_proposals_test.ts`                                                            |

All three client contracts passed through the real loopback gateway: the
Mobile and Desktop transaction feed services returned the seeded, paginated EUR
rows and the Web conversation service persisted epoch and ISO message times
through both chat endpoints.

The live catalog reported 153 relations, 1,809 columns, 499 routines, 637
constraints, 131 triggers, 222 RLS policies, 259 unique indexes, seven Storage
buckets, and zero tables in the local Realtime publication. These are inventory
counts, not tested-object counts.

## Inventories and what they measure

- **Edge:** `node supabase/tests/local/backend-inventory.mjs` lists all 149
  `index.ts` entry points, each explicit `verify_jwt` override, registered live
  scenarios, and test references. 82 have at least one match in the existing
  Node/Deno test sources. Text matches do not establish behavioral coverage.
  Live execution evidence is printed separately by `all`.
- **Database:** the active directory has 33 migrations. The production schema
  baseline alone declares 131 public tables, 421 public function signatures,
  114 triggers, 376 `ADD CONSTRAINT` statements, and 219 policies. These are
  counts of baseline declarations, not the resulting catalog. The `inventory`
  command queries the migrated catalog for table/column metadata, RPC overloads
  and role grants, constraints (including unique indexes), triggers, RLS
  policies, Storage buckets and Realtime publication. It deliberately omits
  extension internals.
- **Clients:** the static contract inventory emits source call sites and known
  parameter names from Mobile, Desktop, Web and Edge code. It misses calls
  assembled at runtime and does not infer a production response from source
  types. The opt-in `clients` group exercises the actual Mobile
  `SupabaseTransactionsFeedService`, Desktop `fetchTransactionsPage`, and Web
  conversation service. Mobile and Desktop use the same seeded paginated data,
  including a row excluded by currency and real null wallet bindings.

| Static consumer | Edge functions | RPC names | Relations | Storage buckets |
| --------------- | -------------: | --------: | --------: | --------------: |
| Mobile          |             64 |        44 |        29 |               3 |
| Desktop         |             28 |        23 |        18 |               2 |
| Web             |             46 |        13 |        22 |               2 |
| Edge Functions  |             18 |       122 |        99 |               4 |

These are unique literal candidates per consumer. A name match does not establish
runtime usage, grants, or a request/response contract.

## Prior full-suite baseline

| Check                                         | Passed | Failed | Skipped | Duration / notes                                                              |
| --------------------------------------------- | -----: | -----: | ------: | ----------------------------------------------------------------------------- |
| Mobile, Flutter with line and branch coverage |  4,399 |      0 |       0 | 4m13s; initial run was 4,395 pass, 4 fail                                     |
| Desktop, Bun coverage (reused)                |  1,819 |      0 |       0 | 18.42s, 267 test files; Desktop source was unchanged                          |
| Web and Node Edge, arm64 Node 22.18.0         |  1,743 |      2 |      12 | 51.46s; includes embedded chat rollback/grant and runner infrastructure tests |
| Deno Edge                                     |  1,588 |      0 |       0 | 2m35s; initial run was 1,583 pass, 4 fail; two opt-in files were not selected |

Mobile's historical failures were one migration scanner that still expected a
pre-baseline layout and three assertions that used stale English copy instead of
the runtime localization. The later budget-card failure passed on the current
Mobile checkout after commit `98af5343` landed. The five QA-related Dart files
reported zero analyzer errors or warnings and three existing `material.dart`
deprecation infos in tests. A format check flagged an unrelated, unchanged
long-press test block. The earlier project-wide analyzer reported 0 errors,
53 warnings, and 745 infos; it was not rerun here.

Deno's four initial failures were corrected in the inherited tests: the Plaid
enqueue RPC is defined in the active baseline; OCR falls back without currency
evidence and accepts documented IQD when corroborated; income structured
merchant persistence prefers explicit evidence before its fallback; and Plus
copy links to the current canonical pricing hostname. The live chat sources
also passed `deno check`.

The two final Node failures are:

- `every database function the Edge Functions call exists and accepts the arguments passed`:
  the legacy `acknowledge-goal` handler references `acknowledge_goal`, which is
  missing from the active migration chain. Goals is abandoned; retire the
  handler and dormant Mobile call in a coordinated cleanup rather than restore
  the RPC or exempt it from the scanner.
- `commercial-intent pages have distinct editorial ownership`: three pages
  retain a July 15, 2026 editorial verification date and fail the 120-day age
  assertion. Revalidate the content before advancing the date. The test and
  source were preserved.

The x64 Node attempt also failed to load arm64 Rollup
(`@rollup/rollup-darwin-x64` missing). The November-blogs test passed in a
targeted arm64 run and in the final suite. Of the 12 reported skips, 11 need the
opt-in native PostgreSQL contention fixtures, and one needs the large import
worker fixture. The legacy environment-driven Deno HTTP suite and paid model
evaluation were excluded from the selected Deno run.

Web `tsc --noEmit` still reports exactly 366 baseline diagnostics: 101 in
`supabase/functions`, 83 in `supabase/tests`, 81 in `src/components`, 63 in
`src/routes`, 33 in `src/hooks`, and five elsewhere. Sorted diagnostic output
matches the inherited run; none is in the new contract code. Desktop's
inherited typecheck passed in 20s. Independent review was requested, but the
reviewer returned a session quota error; only the author review completed.

## Prior instrumented coverage detail

Percentages below reflect the reported instrumented code. SQL routines,
unloaded Web UI, provider integrations, device platforms and the live Edge
runtime are not implicit in those denominators. Statement coverage was not
exported. Flutter did not export function counters.

| Scope                                                     |                     Lines |                 Branches |              Functions |
| --------------------------------------------------------- | ------------------------: | -----------------------: | ---------------------: |
| Mobile total, including generated localization (final)    | 40.07% (69,622 / 173,745) | 22.56% (19,490 / 86,386) |                      — |
| Mobile application code (excludes generated localization) | 57.49% (65,658 / 114,214) | 49.51% (15,785 / 31,883) |                      — |
| Mobile core                                               |                    62.02% |                   54.10% |                      — |
| Mobile home/transactions                                  |                    58.62% |                   50.89% |                      — |
| Mobile wallets                                            |                    73.97% |                   60.85% |                      — |
| Mobile Pockets                                            |                    58.45% |                   50.83% |                      — |
| Mobile recurring                                          |                    69.12% |                   55.69% |                      — |
| Mobile Shared Spaces                                      |                    63.17% |                   53.68% |                      — |
| Mobile import                                             |                    61.42% |                   53.23% |                      — |
| Mobile subscriptions                                      |                    42.95% |                   34.63% |                      — |
| Mobile auth                                               |                     9.90% |                   13.16% |                      — |
| Mobile shared widgets/utilities                           |                    71.02% |                   62.34% |                      — |
| Mobile generated localization                             |                     6.66% |                    6.80% |                      — |
| Web `src/` (3 instrumented files)                         |                    99.83% |                   83.33% |                100.00% |
| Supabase Edge handlers and helpers in Node (44 files)     |                    60.68% |                   37.29% |                 65.75% |
| Supabase Edge shared source in Node (148 files)           |                    42.49% |                   62.17% |                 52.81% |
| Desktop                                                   |  64.69% (37,962 / 58,682) |                        — | 83.23% (2,957 / 3,553) |

On the same Mobile application-only scope the initial numbers were 57.49% lines
(65,661 / 114,217) and 49.50% branches (15,783 / 31,883). The initial full Mobile
artifact was 69,625 / 173,748 lines and 19,488 / 86,386 branches. Desktop module
lines/functions: transactions 82.01%/91.71%, wallets 64.78%/82.86%, Pockets
53.03%/81.18%, recurring 52.22%/87.82%, Home 58.46%/82.20%, import
91.31%/93.06%, Electron 94.83%/88.89%. No comparable Desktop pre-change artifact
was found.

Deno entry points (17 files) measured 32.03% lines, 39.34% branches, and
60.59% functions, unchanged in this scope. Deno's 15 adjacent endpoint helpers
measured 72.75% / 88.81% / 86.15%. Shared Deno modules (218 files) moved from
55.23% / 68.96% / 75.43% to 55.25% / 68.96% / 75.55%.

The comparable Node baseline for the same 44 Edge handler/helper files was
61.22% / 37.29% / 65.75%; shared code went from 42.15% to 42.49% lines,
with unchanged branch and function percentages. Node's final combined
68.71% / 75.52% / 79.09% includes test and tooling code. The Web `src/`
measurement covers three instrumented files. Files absent from LCOV, SQL
routine branches, and the live Edge runtime remain unmeasured.

## Regression protection

| Invariant                                             | Existing protection reused                                                   | Added live check                                                                                                                                      |
| ----------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manual transactions survive retry without duplicates  | Mobile owner lifecycle/receipt/outbox tests and backend save-receipt tests   | Concurrent identical Edge saves, owner-visible canonical ID, one wallet debit, and feed save key available for reconciliation                         |
| A delayed edit does not overwrite a newer amount      | `bulk-transaction-edit-postgres.test.mjs` and opt-in native contention suite | Batch and individual HTTP writes and stale replays, canonical amount, wallet balance, feed and monotonic Mobile delta through deletion                |
| Transfer principal is not spending or income          | Existing transfer parser and ledger tests                                    | Same-currency persistence, idempotent create/delete, edit of both wallet legs, stale replay and cross-user denial, feed analytics flags               |
| A recurring confirmation materializes one payment     | Existing scheduling, guard and recurrence tests                              | Concurrent confirmation of one dated slot, exactly one linked expense, exclusion of the template and one wallet debit                                 |
| Membership controls visibility everywhere             | Existing privacy and receipt-storage PostgreSQL tests                        | Invite, join, persisted role, full/private reads, removal, and receipt folder listing using ordinary signed-in users                                  |
| Upgrades preserve existing financial and chat records | Existing migration regression fixtures                                       | Baseline-to-head chain with linked and unlinked contact-owned expenses, precise money, an authenticated post-upgrade feed and a preserved chat thread |
| Chat writes are atomic and owner-scoped               | Embedded PostgreSQL chat session regression                                  | Owner and non-owner tokens, direct read policy and RPC grants, real SQL rollback, and Web writes through both endpoints                               |

## Application findings and remaining gaps

- **High — chat writes and ownership:** PostgreSQL JSON record conversion
  reproduced SQLSTATE `22008` for the previous numeric `timestamptz` input.
  The old session insert could survive a message failure. PUT forwarded the
  `messages` array as a session column and targeted nonexistent message
  columns. `20261215121000_atomic_chat_session_writes.sql` uses a service-only,
  owner-scoped RPC for atomic POST/PUT, and Web now sends PUT to the row-ID
  route. Both chat handlers accept epoch milliseconds and zoned ISO timestamps
  and reject malformed input, including calendar dates JavaScript would roll
  forward. The legacy handler no longer logs request headers or message bodies.
  Before-fix evidence is the database conversion error; no before-fix HTTP
  response was captured. Official PostgreSQL and HTTP verify the fixed paths.
- **Low — legacy Web contract drift:** `sendMessageOptimized` references
  `chat_optimized`, absent from this checkout. No caller of the exported wrapper
  was found in the repository. Hosted deployment state was not checked.
- **Existing high-priority review item:** the Obsidian release notes already
  track caller ownership checks in Learning Edge Functions. This audit found
  that item still present in the checkout; deployed behavior was not verified.
- The new scenarios do not certify every role, entitlement, RLS operation or
  function. Priority gaps include Pocket carry and multi-cycle recomputation,
  cross-currency transfer V2 (the current handler still requires the same
  currency), settlement-to-transaction conversion, mounted offline/outbox
  recovery, Realtime delivery, and actual expired-token handling. Web declares
  Postgres change subscriptions, but the canonical local publication has no
  tables. Hosted publication state was not checked.
- The guarded update closes the reproduced wallet transfer race. The ordinary
  single-expense path in `update-expense/index.ts` still has a separate baseline
  read and write; its sequential stale-edit regression does not certify
  overlapping edits on the same row. Its shared settlement, series, and
  split-aware write paths need separate impact analysis before changing them.
- Remaining endpoint families include bank and billing, reports/export, imports,
  onboarding, receipt/OCR, push and messaging integrations, and multilingual AI
  processing. Existing deterministic model fixtures remain useful, but a full
  local HTTP → Edge → deterministic provider → persisted outcome matrix is
  missing. Device/system integration tests require their native platforms.
- The database inventory is not a policy-by-policy test matrix. Additional
  targeted upgrade fixtures, concurrency, RLS CRUD, constraints, and backfill
  assertions remain needed. The coverage targets are not supported by the
  current evidence.
