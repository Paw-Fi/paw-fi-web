# Local backend verification

The runner stages the checkout's active migrations, Edge Function source, and
local config into a new temporary directory for each run. Each gets a distinct
Supabase project ID and port block. It uses synthetic email/password users with
Auth-issued sessions, and does not pass a service-role key to the clients.
Everything in the test stack is disposable. The runner stops that stack and
removes the staging directory on exit, including after a failed test. It
binds published Docker ports to loopback through a private adapter, then checks
the actual bindings after startup and after the historical reset. After stop,
it checks for any containers still labelled for that disposable project before
removing the staging directory.
See the [coverage audit](AUDIT.md) for what the checks cover and what remains open.

## Run on an approved local test host

The workspace OpenCode rules prohibit running Docker and Supabase commands.
Run the runner on an approved local terminal or CI runner outside the workspace.
The OpenCode exceptions are limited to the exact disposable `all`, `regression`,
`migrations`, and `inventory` invocations; raw Docker and Supabase commands remain denied.

Prerequisites: official Supabase CLI v2 with support for this repo's `[inbucket]`
config, local Docker Engine/Desktop (allow at least 7 GB of service memory), Node
22, the Web checkout's installed dependencies, and `psql` on `PATH` for
regression, migration and live inventory tasks. Use a runner with no network route to
private environments. Container images and Edge module imports may need public
registry access. On Docker Desktop, set `DOCKER_HOST` to its local `unix:///…`
socket if the default socket is not available; the runner deliberately ignores
Docker contexts, cloud credentials, provider keys and local `.env` files.

Run from a directory outside the Moneko workspace:

```sh
node /path/to/moneko-web/supabase/tests/local/local-backend.mjs all
```

On this workstation the verified invocation is (arm64 Node 22, Homebrew `libpq`,
Docker Desktop socket, and the `pg` package used by the native contention
fixtures; without `MONEKO_TEST_PG_MODULE` those fixtures are reported as skipped):

```sh
export PATH="$HOME/.nvm/versions/node/v22.18.0/bin:/usr/local/opt/libpq/bin:$PATH" \
  DOCKER_HOST=unix://$HOME/.docker/run/docker.sock \
  MONEKO_TEST_PG_MODULE=/usr/local/lib/node_modules/firebase-tools/node_modules/pg
node /path/to/moneko-web/supabase/tests/local/local-backend.mjs all
```

Each run generates random values for the staged `[edge_runtime.secrets]`
(`INTERNAL_SERVICE_SECRET`, `MONEKO_INTERNAL_API_KEY`) so suites can call
scheduler-only routes the way a cron job would. Only `supabase` CLI calls and
the live suites receive them (`MONEKO_LOCAL_INTERNAL_SECRET`, also staged as
`SECRET_SUPABASE_SERVICE_ROLE_API_KEY` so one Edge Function can call another);
Flutter/Bun client contracts never do. The only provider configured is Plaid,
with random synthetic credentials, pointed at the run's loopback stub
(`plaid-stub.mjs`, signed ES256 webhooks) through the fail-closed seam in
`shared/plaid-client.ts` (honoured only in sandbox mode inside the local CLI
stack for a `host.docker.internal` origin). Nothing can reach Stripe, real
Plaid, Gemini, Twilio, Resend or Telegram. When any check fails, the runner
prints the last 600 lines of the disposable Edge runtime log before removing
the stack.

Every Edge entry point builds with `deno cache --frozen` (120/120) and boots
locally. Do not boot Stripe handlers from a live suite: they validate Stripe
configuration at module load and their start-up failure stops the shared Edge
event loop. Provider-fed routes (`analyze-expense`, the Telegram/WhatsApp bots,
`resend-inbound-webhook`, `twilio-sms-receiver`) boot and fail closed without a
provider; their provider paths stay covered by handler tests with deterministic
stubs (`tests/email-import-fanout.test.mjs`,
`tests/stripe-webhook-verification.test.mjs`, the bot `_tests`).

| Mode          | Checks                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `all`         | Database, integration, all three client contracts, live catalog counts and Edge execution evidence, then historical upgrade                                                          |
| `database`    | pgTAP checks for chat rollback and grants, recurring, wallet capture, household, settlement, merchant, Pockets and contacts                                                          |
| `integration` | Auth, Edge HTTP, PostgREST, RPC, Storage, and cross-feature scenarios                                                                                                                |
| `contracts`   | API-level Auth, currency, pagination, Shared Space and Storage contracts                                                                                                             |
| `regression`  | Controlled contention for transfers, batch edits and settlements; Pocket assignment/FX; recurring confirmation, undo and skip; wallet, feed and delta recovery                       |
| `clients`     | Mobile feed and outbox recovery, Desktop feed and settlement repositories against the same seed                                                                                      |
| `migrations`  | Fresh active-chain application, then reset to the production schema baseline, seed, upgrade, verify preserved records plus migration ledger                                          |
| `inventory`   | JSON of Edge endpoints and the live database catalogue (relations, columns, routines and grants, triggers, constraints, indexes, policies, storage buckets and Realtime publication) |

`clients` and `all` additionally require Flutter, an already prepared Mobile
checkout (`flutter pub get`), Bun and installed Desktop dependencies in
sibling checkouts. Mobile uses the host test VM; a simulator is unnecessary.
The runner continues to independent checks if one suite or client fails.
The old Web dashboard's chat, premium, dashboard-view, learning and
health-profile Edge Functions were removed on 2026-12-15 (the chat tables and
their pgTAP invariants remain because the bots and creator pages use them).

The contention fixtures use `psql` only against the verified disposable
database to hold a row or advisory lock. They check `pg_blocking_pids` before
releasing it, while actual authenticated requests perform the financial
operations. The sync fixture also holds an uncommitted edit while another
device pulls the delta, then checks resumed delivery and rollback. The Pocket
fixture seeds a synthetic dated rate instead of calling an exchange-rate provider.
These tests never pass privileged credentials to a frontend client.

The runner has no attach or remote commands. Run it again for a fresh state.
If cleanup fails or the process is killed without running its cleanup, use
the exact retained temporary project directory and stop **that** stack with
`supabase stop --workdir /path/to/moneko-test-… --no-backup` on the approved host.
Avoid running legacy SQL scripts or the older household HTTP test against a
shared database. Some old SQL tests require historical fixtures or separate
destructive-operation opt-ins; only the listed suites participate by default.

## Fast checks and coverage

Run from each checkout using its existing tooling:

| Checkout                        | Commands                                                                                                                                                                                                                                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mobile                          | `flutter test --coverage --branch-coverage` and `flutter analyze`                                                                                                                                                                                                                                     |
| Desktop                         | `bun test --coverage` and `bun run typecheck`                                                                                                                                                                                                                                                         |
| Web                             | `node --experimental-strip-types --experimental-vm-modules --experimental-test-coverage --test tests/*.test.mjs supabase/functions/_tests/*_test.mjs`                                                                                                                                                 |
| Edge helper tests               | `deno test --config=supabase/functions/deno.json --no-lock --no-check --allow-read --allow-env --ignore='supabase/functions/_tests/*_test.mjs,supabase/functions/_tests/households_edge_functions_test.ts,supabase/functions/_tests/bot_reply_grounding_live_eval_test.ts' supabase/functions/_tests` |
| Edge inventory without services | `node supabase/tests/local/backend-inventory.mjs`                                                                                                                                                                                                                                                     |

Set `MONEKO_CONTRACT_INVENTORY=1` when running
`node tests/frontend-backend-contract.test.mjs` to print the static call sites
and known RPC argument names from all three clients and the Edge Functions.

The Deno command selects TypeScript fixtures for Deno; the Node command runs
the `.mjs` fixtures, including embedded PostgreSQL regressions. The Deno
command excludes the old environment-driven household HTTP suite and the
opt-in paid model evaluation and does not grant network access to test code.
Registry access for module resolution is separate. Use a Node 22 binary that
matches the architecture of installed Web dependencies (for example, arm64 on
Apple Silicon); an x64 binary cannot load arm64 Rollup. Some Node suites
require native PostgreSQL or an opt-in import worker and report skips when
those prerequisites are missing. PGlite runs PostgreSQL logic in-process with
fixture schemas; it does not prove that the local Supabase stack starts.

Inventories distinguish passed live suites, failed or unexecuted suites, and
static source references. An endpoint gets a verified status only when its
registered, unfiltered suite passes in that run. `inventory` alone does not
execute those suites. Runner
coverage includes only instrumented app/helper code; invocations and calls
through PostgreSQL, externally hosted runtimes, and functions never loaded by
a suite need separate behavioral evidence.

## Select checks by dependency

- Expense/income saves, transaction feeds, wallet ledger, Pockets assignments and
  batch edits: `regression`, `contracts`, and `clients` for read-contract changes.
- Suites by domain (all in this folder, registered in `backend-inventory.mjs`):
  `transactions` (saves, edits, transfers, contention, delta sync, settlements,
  recurring confirm/undo/skip), `recurring-wallets` (recurring reads, stop,
  template deletion, balance correction, wallet capture entitlement),
  `households` (summary privacy, splits and split contention, reminders,
  devices, settled-split protection), `financial-reads` (wallet overview vs
  ledger, premium summary gating and privacy), `growth-support` (referrals,
  support tickets), `reference-data` (FX snapshot, store catalog, subscription
  status), `internal-endpoints` (scheduler/webhook refusal, financial reset and
  storage cleanup), `database-privileges` (client-callable definer functions
  called with another user's id), `activity-realtime` (owner-only reads and Realtime
  recovery on `user_activities`), `preferences`, `public-growth-content`,
  `merchants-and-categories`, `invites-and-imports`, `bank-and-wallet-controls`,
  `dashboards-and-profiles` (creator health), `bank-sync-journeys` (real Plaid
  Edge Functions against the stub), `spaces-boundaries` (invite authority,
  settlement races, every Space entry point as a stranger and a removed member),
  `lifecycle-journeys` (three multi-month cross-domain users with hand-derived
  values), `financial-sequences` (seeded stateful sequences; reproduce with
  `MONEKO_SEQUENCE_SEEDS=<seed> MONEKO_SEQUENCE_STEPS=<n>`).
  Shared helpers for new suites: `edge-http.mjs`, `contention.mjs` (row-lock
  barrier that releases only after `pg_blocking_pids` shows every request
  queued), `plaid-stub.mjs`.
- Space membership, private transactions, invitations and receipts: `contracts`,
  plus the database suite for policies, triggers or grants.
- Recurrence or settlement SQL, capture idempotency and merchant claims:
  `database` plus the corresponding helper tests. Add a live scenario when the
  changed workflow crosses Auth, Edge HTTP and the database.
- Migration changes: `migrations` plus the affected behavioral scenario.
  Add historical shape and preserved-data assertions when a migration rewrites
  persistent data. Historical deployment SQL stays untouched.
- External integrations: use deterministic provider fixtures in handler tests;
  run sandbox provider tests separately. The local suite does not call paid AI,
  payment, banking, or messaging APIs.

## Operation-to-dependency matrix

Before changing an operation, run every suite in its row (focused while
developing: `MONEKO_LOCAL_SUITES=a.local.mjs,b.local.mjs` before the command
above, or `mobile` / `desktop` for client contracts; it queues behind any other
local stack run). Final verification is always the full `all` run. Titles are
the scenario names inside each suite.

| Operation (entry points)                                                                                   | Features it can break                                                                                                                                                                                                                                                                                                                                                                                                        | Suites to run                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save expense / income (`save-expense`, `save-income`, `save-transactions-batch`, Siri, email review, bots) | feed and summaries, wallet balance, Pocket spend (automatic/explicit), Space visibility and splits, sync deltas, idempotency                                                                                                                                                                                                                                                                                                , seeded sequences against an independent model, wallet capture refuses a capture with no currency basis and re-checks Space membership before a direct insert | `transactions`, `transactions-journeys`, `wallets-journeys`, `pockets-journeys`, `automation-journeys`, `spaces-journeys`, clients, `financial-sequences`, `lifecycle-journeys`, `category-catalog-compat`, `qa-installed-clients` |
| Edit expense (`update-expense`, `update-transactions-batch`)                                               | both wallets on a move, currency/wallet binding, Pocket membership on category/date change, settled-split protection, stale-baseline merge, deltas, a transfer fee edited as an expense, Space edit rights (creator/owner/admin only, 403 `SPACE_ROLE_REQUIRED`)                                                                                                                                                            , Personal↔Space moves (wallet rebinding, split rebuild, explicit Pocket cleared), two-device same-baseline edits under a row lock | `transactions`, `transactions-journeys`, `recurring-journeys` (template edits), `wallets-journeys`, `pockets-journeys`, `spaces-journeys`, `households`, `transfers-journeys`, clients, `financial-sequences`, `lifecycle-journeys`, clients (`sync_convergence_contract_test`, `local-sync-conflict-contract`), `qa-category-edits` (5.1.0 edit payload; batch edits of bank rows keep user overrides, `20261219112000`), `qa-installed-clients` |
| Delete expense (`delete-expense`, batch)                                                                   | balances, Pockets, settlement history (allocations keep the payment), recurring actuals, tombstones in deltas, a deleted transfer fee, settled-expense refusal (422 `SETTLED_EXPENSE_LOCKED`, trigger on direct deletes), Space delete rights                                                                                                                                                                               , direct PostgREST/accounts deletes of a paid expense, settle-vs-delete in both queue orders | `transactions-journeys`, `spaces-journeys`, `recurring-journeys`, `transfers-journeys`, clients (`outbox_offline_lifecycle`), `households`, `spaces-boundaries`, `financial-sequences`, clients (`local-sync-conflict-contract`) |
| Wallet create/update/archive/restore/delete, balance correction                                            | history kept, archived wallet refuses new money, default handover, recurring templates and paid occurrences, Pockets, free-plan wallet limit, bank-linked balance ownership, transfer fees of deleted wallets, a wallet holding settled shared expenses refuses deletion (422 `SETTLED_EXPENSE_LOCKED`, `account_has_settled_expenses_v1`), legacy invalid-currency rows are unbound as stored (`ensure_expense_account_id`), a refused `save-wallet`/`update-wallet` keeps the previous default (demoted defaults are restored), wallet deletion takes locks in the shared order (wallet → fee expense → transfer), deleting a bank-linked wallet during a running sync keeps its bank account disabled (`20261219104000`) | `wallets-journeys`, `recurring-wallets`, `bank-and-wallet-controls`, `financial-reads`, `transfers-journeys`, `spaces-journeys`, `bank-sync-journeys`, `lifecycle-journeys`, `qa-wallet-accuracy` (balance correction counts the user's own day) |
| Financial data reset, account deletion (`reset_user_financial_data`, `delete_user_account`)                | only the caller's rows, wallets and storage; legacy owner-less rows linked to the caller's contact on their personal wallets (`financial_reset_legacy_contact_expense_ids_v1`), never other users' or Shared Space rows                                                                                                                                                                                                      | `internal-endpoints`, `wallets-journeys`, `database-privileges`                                                                                                                        |
| Transfers (`create-`/`update-`/`delete-wallet-transfer`, `mutate_wallet_transfer_v2`)                      | both ledger legs in their own currencies, received principal and rate (v2), the fee as one ordinary expense (Pockets, overview, feed), version 1 stays same-currency, idempotency, edit conflicts, delta sync of legs and fee, wallet deletion, Mobile local fee link (`transfer_fee_transfer_id`, SQLite v17)                                                                                                              , one lock order shared by `mutate_wallet_transfer_v2`, the fee-edit trigger and wallet deletion (`20261219101000`; barrier tests), edits across wallets/currencies/months keep bystander rows byte-identical | `transactions`, `wallets-journeys`, `transfers-journeys`, `pockets-journeys`, clients, `financial-sequences`, `lifecycle-journeys`, `qa-wallet-accuracy` (create replayed after deletion → 410 `TRANSFER_DELETED`, `20261219115000`; settled/split fee → 422) |
| FX (`currency-rates`, `currency_rate_daily`)                                                               | dated conversion in Pockets and aggregates; rows stay native                                                                                                                                                                                                                                                                                                                                                                 | `wallets-journeys`, `pockets-journeys`, `transactions`                                                                                                                                 |
| Pocket month save / assignments (`save_pockets_month_v1`, assignment RPCs)                                 | totals, unassigned list, carry-over, history boundary, revision conflicts, Space privacy, projected recurring, single explicit Pocket per transaction; Track automatically clears decisions, months continue on read (`ensure_pocket_months_*`; no cron job), per-Space persistence boundary, unassigned list across the whole Space                                                                                        , two devices choosing/restoring one expense and a continuing read vs a month save under real lock barriers, deleted and legacy explicit Pockets, bank-origin rows (pending/transfer/`bank_fee` count 0) | `pockets-journeys`, `transactions`, PGlite `supabase/tests/pockets_v2_*_test.ts`, `financial-sequences`, `lifecycle-journeys`, `qa-pockets` (custom cycles, PHP/KRW conversion, first-plan apply), PGlite `supabase/tests/pocket_successor_category_links_postgres_test.ts` (`20261219111000`) |
| Financial month start day (`update-financial-month-start-day`)                                             | Pocket cycles, saved month keys, recurring due slots                                                                                                                                                                                                                                                                                                                                                                         | `pockets-journeys`, `recurring-journeys`, `preferences`                                                                                                                                |
| Preferred timezone (`update-preferred-timezone`, `user_wall_time_v1`)                                      | recurring due cutoff, confirm/list/Stop, reminder delivery, Pocket current cycle                                                                                                                                                                                                                                                                                                                                            , configured recurring reminders (`check_recurring_reminders` counts the lead from the owner's local day, `20261219105000`), overdue nudges per recipient timezone | `recurring-journeys`, `preferences`, `pockets-journeys` |
| Category rename/delete (`manage-user-categories`)                                                          | rows and Pocket tracking, recurring templates and their recorded slot terms                                                                                                                                                                                                                                                                                                                                                 , Pocket category links in every saved month (`remap_envelope_category_links_v1`, one RPC; `20261219102000`) | `transactions-journeys`, `recurring-journeys`, `pockets-journeys`, Node `manage-user-categories-learning`, `verify-switches-off`, `category-catalog-compat`, `qa-category-edits` |
| Recurring create/confirm/edit/skip/undo/stop/replace/delete                                                | exactly one actual, wallet and Pocket effects, template edits apply after the due cutoff (due slots keep their terms, also in Spaces and Pockets), Space splits and settlement lock, timezone due cutoff                                                                                                                                                                                                                    , exactly one actual under lock-controlled confirm/skip/undo contention, month-end and leap-day schedule agreement, Space template split edits, cycle-boundary lineage, Mobile refused series edits reconcile with the server | `recurring-journeys`, `transactions`, `recurring-wallets`, `pockets-journeys`, `lifecycle-journeys`, Mobile `recurring_transaction_save_local_first_test`, `qa-category-edits` (a retried paid-occurrence override keeps a later category, `20261219112100`) |
| Space membership, roles, invites                                                                           | RLS on rows, private/balances_only visibility, role and owner integrity triggers, removed-member access, former members keep only pair-settlement access                                                                                                                                                                                                                                                                    , invite creation/token visibility, single-use invite races, accept vs revoke, every Space entry point as a stranger and a removed member | `spaces-journeys`, `households`, `invites-and-imports`, `transactions`, `database-privileges`, `spaces-boundaries`, `lifecycle-journeys` |
| Splits and settlements (`households-compute-splits`, settle RPCs)                                          | obligations from every side, idempotent payments, snapshot conflicts, settled-split immutability (400), who may split (owner/admin), former-member pair settlement (`households_get_former_space_balances_v1`, pair scope in `is_member_of_household`)                                                                                                                                                                      , same-key concurrent payments, settle vs re-split and vs delete in both queue orders, direct writes on paid expenses for creator/admin/owner | `spaces-journeys`, `households`, `transactions`, Desktop settlement contract, `database-privileges`, `spaces-boundaries`, `lifecycle-journeys` |
| AI / automated logging (analyze, notification capture, Siri, email import, bots)                           | persistence path above, currency never guessed, wallet currency match, Space authorization, dedup, email import into an unavailable Space asks for a destination; more than 100 review items rejects the whole import before any save (`EMAIL_IMPORT_TOO_MANY_TO_REVIEW`)                                                                                                                                                   , `email-import-review-submit` stores only answered items once and reports only stored ids, leaving the Space mid-save keeps the review pending, wallet capture (`save-wallet-transaction`) never stores a guessed currency and never writes into a Space the user left during the claim, retries of the same inbound email count earlier saves as saved | `automation-journeys`, handler tests in `tests/` and `supabase/functions/_tests`, `tests/email-import-fanout.test.mjs`, Deno `interactive_unrecordable_input_test.ts` (422 `AI_INPUT_NOT_RECORDABLE`, wallet-unavailable question), `category-catalog-compat` (internal saves keep existing categories) |
| Client outbox, restart, delta, Realtime                                                                    | no lost or duplicated rows, newer edits win, terminal 400 rollback, session loss keeps queue                                                                                                                                                                                                                                                                                                                                , a refused queued or direct series edit re-reads the server (no ghost row after another device's delete, no stale restore), confirmed replies record `sync_revision` (older pull pages cannot revert them), paged pull resumes across a restart and converges; neither app subscribes to Realtime | clients (`mobile`, `desktop`), `activity-realtime`, `transactions` (delta), Mobile `sync_convergence_contract_test`, `rejected_edit_reconciliation_test`, `confirmed_save_revision_test`, Desktop `local-sync-conflict-contract`, Mobile `schema14_upgrade_contract_test`, `space_membership_sync_contract_test` (refused Space save kept for review), `cross_client_journey_contract_test` (Mobile + Desktop on one account) |
| File import (`begin_file_import`/`accept_file_import`/`retry_file_import`, `file-imports` Storage, worker `moneko-mobile/server/file_import`, `save-transactions-batch` with `manualImportMode`, Mobile and Desktop wizards) | request key unique per user (`20261219100000`), refused rows write nothing, the server skips stored duplicates per occurrence (apps send every row; identical rows in one file are kept; pending-only local matches withheld; same-key groups never split across requests), different purchases never collapse (all scripts, payee fallback), currency only from explicit evidence (ambiguous markers resolve to the chosen wallet/import currency only if written with them, else review; never USD by default), job lifecycle and owner isolation, resumable upload, Space imports split per member and bind only Space wallets | `qa-file-import`, `transactions-journeys`, Mobile `tool/local_backend/file_import_upload_contract_test.dart`, Mobile `test/features/import` + `test/features/utils`, worker `dart run server/file_import/test/formats.dart`, Desktop `import-*.test.ts` |
| Plaid link, sync, webhook, item control, offboarding (`plaid-*`, `bank-sync-processor`, `apply_plaid_sync_batch_v2*`) | exactly-once import and cursor (never past unpersisted pages), pending→posted identity, user edits on bank rows, linked-wallet balance, Pocket spend, Mobile deltas, wallet deletion during a sync, entitlement and link limits, user isolation, signed webhooks | `bank-sync-journeys`, `bank-and-wallet-controls`, `wallets-journeys`, `pockets-journeys`, `lifecycle-journeys` |
| Bank reads (`list_mobile_bank_accounts`, `list_mobile_bank_connections`) | Mobile/Desktop bank account and connection lists (must be VOLATILE: they record feature use; `20261219110000`), owner-only visibility | `lifecycle-journeys`, `bank-sync-journeys` |
| Grants / SECURITY DEFINER functions / migrations                                                           | cross-user access, fresh and historical upgrade                                                                                                                                                                                                                                                                                                                                                                              | `database-privileges`, `database`, `migrations`                                                                                                                                        |
| Edge dependencies (`deno.json`, `import_map.json`, `deno.lock`)                                            | integrity of every remote module, frozen build of every entry point, pinned sub-packages of old supabase-js builds                                                                                                                                                                                                                                                                                                           | `deno cache --config=deno.json --frozen <fn>/index.ts` for every function, Deno suite, the affected functions' handler tests                                                           |
| Mobile local schema (`moneko_database.dart` version)                                                       | upgrade keeps every row, queued outbox operations still drain, interrupted upgrade resumes, fresh install                                                                                                                                                                                                                                                                                                                    | Mobile `test/core/local_data/schema_v17_upgrade_test.dart` pattern (one per version), full `flutter test`, Mobile `tool/local_backend/schema14_upgrade_contract_test.dart` (real 5.1.0 database), `test/core/local_data/schema14_upgrade_owner_rows_test.dart` |
