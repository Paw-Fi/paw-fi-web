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
the live suites receive them (`MONEKO_LOCAL_INTERNAL_SECRET`); Flutter/Bun
client contracts never do. No provider key is configured, so nothing can reach
Stripe, Plaid, Gemini, Twilio, Resend or Telegram. When any check fails, the
runner prints the last 600 lines of the disposable Edge runtime log before
removing the stack.

Do not boot these entry points from a live suite: the local runtime shares one
event loop, and their start-up failure stops it for every later request.
`stripe-webhook` and other Stripe handlers validate Stripe configuration at
module load; `analyze-expense`, `save-wallet-transaction`,
`email-import-review-submit`, `telegram-ai-bot`, `twilio-whatsapp-ai-bot`,
`verify-iap-purchase`, `app-store-notifications`,
`creator-user-lookup`, `resend-inbound-webhook` and the Gemini-based routes fail
the committed `supabase/functions/deno.lock` integrity check (esm.sh now serves
different bytes for `pako`, `@google/generative-ai`, `jsonwebtoken` and
`@stablelib/base64`). Cover them with handler tests and deterministic provider
stubs (for example `tests/stripe-webhook-verification.test.mjs`) until the lock
is refreshed.

| Mode          | Checks                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `all`         | Database, integration, all three client contracts, live catalog counts and Edge execution evidence, then historical upgrade                                                          |
| `database`    | pgTAP checks for chat rollback and grants, recurring, wallet capture, household, settlement, merchant, Pockets and contacts                                                          |
| `integration` | Auth, Edge HTTP, PostgREST, RPC, Storage, and cross-feature scenarios                                                                                                                |
| `contracts`   | API-level Auth, currency, pagination, Shared Space and Storage contracts                                                                                                       |
| `regression`  | Controlled contention for transfers, batch edits and settlements; Pocket assignment/FX; recurring confirmation, undo and skip; wallet, feed and delta recovery                       |
| `clients`     | Mobile feed and outbox recovery, Desktop feed and settlement repositories against the same seed                                                                             |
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
  `dashboards-and-profiles` (creator health).
  Shared helpers for new suites: `edge-http.mjs`.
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

| Operation (entry points) | Features it can break | Suites to run |
| --- | --- | --- |
| Save expense / income (`save-expense`, `save-income`, `save-transactions-batch`, Siri, email review, bots) | feed and summaries, wallet balance, Pocket spend (automatic/explicit), Space visibility and splits, sync deltas, idempotency | `transactions`, `transactions-journeys`, `wallets-journeys`, `pockets-journeys`, `automation-journeys`, `spaces-journeys`, clients |
| Edit expense (`update-expense`, `update-transactions-batch`) | both wallets on a move, currency/wallet binding, Pocket membership on category/date change, settled-split protection, stale-baseline merge, deltas, a transfer fee edited as an expense, Space edit rights (creator/owner/admin only, 403 `SPACE_ROLE_REQUIRED`) | `transactions`, `transactions-journeys`, `recurring-journeys` (template edits), `wallets-journeys`, `pockets-journeys`, `spaces-journeys`, `households`, `transfers-journeys`, clients |
| Delete expense (`delete-expense`, batch) | balances, Pockets, settlement history (allocations keep the payment), recurring actuals, tombstones in deltas, a deleted transfer fee, settled-expense refusal (422 `SETTLED_EXPENSE_LOCKED`, trigger on direct deletes), Space delete rights | `transactions-journeys`, `spaces-journeys`, `recurring-journeys`, `transfers-journeys`, clients (`outbox_offline_lifecycle`), `households` |
| Wallet create/update/archive/restore/delete, balance correction | history kept, archived wallet refuses new money, default handover, recurring templates and paid occurrences, Pockets, free-plan wallet limit, bank-linked balance ownership, transfer fees of deleted wallets, a wallet holding settled shared expenses refuses deletion (422 `SETTLED_EXPENSE_LOCKED`, `account_has_settled_expenses_v1`), legacy invalid-currency rows are unbound as stored (`ensure_expense_account_id`) | `wallets-journeys`, `recurring-wallets`, `bank-and-wallet-controls`, `financial-reads`, `transfers-journeys`, `spaces-journeys` |
| Financial data reset, account deletion (`reset_user_financial_data`, `delete_user_account`) | only the caller's rows, wallets and storage; legacy owner-less rows linked to the caller's contact on their personal wallets (`financial_reset_legacy_contact_expense_ids_v1`), never other users' or Shared Space rows | `internal-endpoints`, `wallets-journeys`, `database-privileges` |
| Transfers (`create-`/`update-`/`delete-wallet-transfer`, `mutate_wallet_transfer_v2`) | both ledger legs in their own currencies, received principal and rate (v2), the fee as one ordinary expense (Pockets, overview, feed), version 1 stays same-currency, idempotency, edit conflicts, delta sync of legs and fee, wallet deletion, Mobile local fee link (`transfer_fee_transfer_id`, SQLite v17) | `transactions`, `wallets-journeys`, `transfers-journeys`, `pockets-journeys`, clients |
| FX (`currency-rates`, `currency_rate_daily`) | dated conversion in Pockets and aggregates; rows stay native | `wallets-journeys`, `pockets-journeys`, `transactions` |
| Pocket month save / assignments (`save_pockets_month_v1`, assignment RPCs) | totals, unassigned list, carry-over, history boundary, revision conflicts, Space privacy, projected recurring, single explicit Pocket per transaction; Track automatically clears decisions, months continue on read (`ensure_pocket_months_*`; no cron job), per-Space persistence boundary, unassigned list across the whole Space | `pockets-journeys`, `transactions`, PGlite `supabase/tests/pockets_v2_*_test.ts` |
| Financial month start day (`update-financial-month-start-day`) | Pocket cycles, saved month keys, recurring due slots | `pockets-journeys`, `recurring-journeys`, `preferences` |
| Preferred timezone (`update-preferred-timezone`, `user_wall_time_v1`) | recurring due cutoff, confirm/list/Stop, reminder delivery, Pocket current cycle | `recurring-journeys`, `preferences`, `pockets-journeys` |
| Category rename/delete (`manage-user-categories`) | rows and Pocket tracking, recurring templates and their recorded slot terms | `transactions-journeys`, `recurring-journeys`, `pockets-journeys` |
| Recurring create/confirm/edit/skip/undo/stop/replace/delete | exactly one actual, wallet and Pocket effects, template edits apply after the due cutoff (due slots keep their terms, also in Spaces and Pockets), Space splits and settlement lock, timezone due cutoff | `recurring-journeys`, `transactions`, `recurring-wallets`, `pockets-journeys` |
| Space membership, roles, invites | RLS on rows, private/balances_only visibility, role and owner integrity triggers, removed-member access, former members keep only pair-settlement access | `spaces-journeys`, `households`, `invites-and-imports`, `transactions`, `database-privileges` |
| Splits and settlements (`households-compute-splits`, settle RPCs) | obligations from every side, idempotent payments, snapshot conflicts, settled-split immutability (400), who may split (owner/admin), former-member pair settlement (`households_get_former_space_balances_v1`, pair scope in `is_member_of_household`) | `spaces-journeys`, `households`, `transactions`, Desktop settlement contract, `database-privileges` |
| AI / automated logging (analyze, notification capture, Siri, email import, bots) | persistence path above, currency never guessed, wallet currency match, Space authorization, dedup, email import into an unavailable Space asks for a destination; more than 100 review items rejects the whole import before any save (`EMAIL_IMPORT_TOO_MANY_TO_REVIEW`) | `automation-journeys`, handler tests in `tests/` and `supabase/functions/_tests` |
| Client outbox, restart, delta, Realtime | no lost or duplicated rows, newer edits win, terminal 400 rollback, session loss keeps queue | clients (`mobile`, `desktop`), `activity-realtime`, `transactions` (delta) |
| Grants / SECURITY DEFINER functions / migrations | cross-user access, fresh and historical upgrade | `database-privileges`, `database`, `migrations` |
| Edge dependencies (`deno.json`, `import_map.json`, `deno.lock`) | integrity of every remote module, frozen build of every entry point, pinned sub-packages of old supabase-js builds | `deno cache --config=deno.json --frozen <fn>/index.ts` for every function, Deno suite, the affected functions' handler tests |
| Mobile local schema (`moneko_database.dart` version) | upgrade keeps every row, queued outbox operations still drain, interrupted upgrade resumes, fresh install | Mobile `test/core/local_data/schema_v17_upgrade_test.dart` pattern (one per version), full `flutter test` |
