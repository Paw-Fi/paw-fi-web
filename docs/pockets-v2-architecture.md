# Pockets V2 — architecture decisions and client contract

Status: implemented on `feat/pockets-v2`, inactive until activation rows exist. Not deployed.

## Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Why                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Monthly `budgets`/`budget_envelopes` rows remain the **effective-dated configuration store and the historical record**. The configuration of anchor month M is M's saved row; with persistence active, a missing month ≥ activation is **continued server-side** from the nearest earlier saved month (same semantics as "copy last month": lineage, name, presentation, allocation, categories, rollover and currency policy kept; opening carry and carry override cleared). | Every released client, bot, widget, report and the rollover engine already read these rows. Continued rows are ordinary rows, so older clients see persistent Pockets with no code change. No second source of truth, no backfill. |
| D2  | Stable Pocket identity = `budget_envelopes.rollover_group_id` (NOT NULL since 20260702), exposed as `pocket_id`. Per-period instance = `budget_envelopes.id`.                                                                                                                                                                                                                                                                                                                  | The reverted 2026-09-09 attempt added a parallel `pocket_lineages` table kept in sync by triggers on the legacy table; those triggers could reject legacy writes. One identity, no triggers on legacy writers.                     |
| D3  | Continuation boundaries: never before the activation month; never after the reader's current financial-cycle anchor month; never from a source month without Pockets; never over an existing row (including legacy custom-date keyed rows); idempotent under the same advisory lock as `save_pockets_month_v1`; failures never fail the read.                                                                                                                                  | Historical periods and explicit removals keep their meaning; future months are not invented; concurrent devices/Space members converge.                                                                                            |
| D4  | Current-period edits propagate into later **continued and untouched** months only (`continued_revision` equals the month revision). Explicitly saved later months and historical edits never propagate.                                                                                                                                                                                                                                                                        | Shared-Space members with different cycle start days can be in different anchor months; this keeps "applies to current and future periods" without overwriting explicit configurations.                                            |
| D5  | `pocket_transaction_assignments(expense_id, pocket_id, state include/exclude/automatic)` stores **explicit decisions only**. Automatic category membership is never materialised. Writes only through `set_pocket_transaction_assignments_v1`.                                                                                                                                                                                                                                 | No backfill; legacy writers cannot touch it; survives month copies, renames, per-month deletes and cycle-day changes.                                                                                                              |
| D6  | `budget_envelopes.currency_tracking` nullable: null/`base` = legacy native-only, `all` = every currency converted into the Pocket currency. No column default. Direct table writes of the column are blocked; snapshot saves without the key keep it.                                                                                                                                                                                                                          | Older clients keep creating native-only Pockets and can never reset the policy.                                                                                                                                                    |
| D7  | Transaction-date conversion from a new append-only `currency_rate_daily` (captured by trigger from `currency_rate_snapshots`).                                                                                                                                                                                                                                                                                                                                                 | The existing infrastructure keeps only the latest snapshot; historical Pocket totals must not move with today's rate.                                                                                                              |
| D8  | Legacy-state Pockets (no explicit assignment for their lineage, base tracking) keep the **exact pre-V2 expressions** in `get_pockets_month_v3` and `get_pocket_rollover_cycles_v2`. V2-state Pockets use the shared core (`pocket_envelope_members_v1`).                                                                                                                                                                                                                       | The regression invariant is enforced structurally and proven byte-for-byte in PGlite. Legacy quirks (e.g. duplicate normalised links double counting) are preserved for legacy Pockets and corrected for V2 Pockets only.          |
| D9  | Server-side admission: assignment writes and enabling `currency_tracking='all'` require the feature to be active for the scope, writes enabled, and — in shared Spaces — every current member to have registered client capability ≥ 1.                                                                                                                                                                                                                                        | Older clients recompute Pocket spend locally by category and native currency and cannot represent the new state.                                                                                                                   |

## Membership precedence (authoritative)

1. Eligible: not deleted, not a recurring template, `analytics_is_final`, multiplier ≠ 0 (refunds negative), inside the financial cycle, in the Pocket's scope, visible to the reader (own, or `full`/`balances_only`), and in the Pocket currency unless `currency_tracking = 'all'`.
2. Explicit `exclude` → not a member.
3. Automatic category match → member (`membership = category`), counted once.
4. Explicit `include` → member (`membership = manual`). Projected recurring rows never use explicit assignments.
5. Otherwise not a member.

Removing a row from a Pocket: `category` member → `exclude`; `manual` member → `automatic`. Adding: `include` (or `automatic` if an `exclude` exists and the category already matches).

## Conversion

`contribution_cents = round(amount_cents × rate_to / rate_from)` once, symmetric half away from zero (Postgres numeric `round`), from USD-based rates captured for the transaction date. Status: `native`, `converted` (rate of that date, or nearest earlier date when a later capture proves a gap — final), `provisional` (latest capture predates the date; may change once), `estimated` (date precedes history; earliest capture; final), `missing` (excluded from the total, counted in `fx_missing_count`, never 1:1, never zero). Amounts use the existing uniform two-decimal `amount_cents` unit.

## Read contract (additive; older clients ignore unknown keys)

`get_pockets_month_v4` / `v3` payload additions:

- `envelopes[].pocket_id`, `currency_tracking` (`base`|`all`), `calculation_mode` (`legacy`|`v2`); for `v2`: `manual_member_count`, `fx_missing_count`, `fx_estimated_count`, `fx_provisional_count`. For `v2` envelopes, `spent_cents`/`remaining_cents` and the top-level `spent_by_envelope` are the authoritative V2 values.
- `budget.continued_from_budget_id`, `budget.is_continuation`.
- `pocket_features`: `persistent_pockets`, `transaction_assignments`, `multi_currency_pockets`, `members_capable`, `required_client_capability`.
- `pocket_assignments`: explicit decisions for this scope's Pockets whose transaction falls in the cycle.
- When any Pocket of the scope is V2-state, `uncategorized_totals`/`uncategorized_expenses` contain the eligible rows of this currency view that belong to **no** Pocket of the scope in any currency.

`get_pocket_period_members_v1(user, scope, household, budget_month, pocket_id, include_projected)` → `{pocket_id, envelope_id, currency, currency_tracking, calculation_mode, period_start, period_end, spent_cents, fx_*_count, members[{row_id, expense_id, recurring_id, is_projected, date, category, currency, amount_cents, contribution_cents, fx_rate, fx_rate_date, fx_status, membership}], excluded[{expense_id, date, category, currency, amount_cents, revision, updated_at}]}`. Use the month payload's `spent_cents` for the header of `legacy` Pockets.

`get_pocket_assignment_delta_v1(user, since, since_id, limit)` → `{assignments[], tombstones[], has_more}`; keep a small overlap window.

## Write contract

- `set_pocket_transaction_assignments_v1(user, mutation_id, changes[{expenseId | clientSaveKey, pocketId, state}])` → `{success, assignments[{expenseId, pocketId, state, revision, updatedAt}]}` or `{success:false, code, retryable}` with `TRANSACTION_PENDING` (retryable), `NOT_FOUND`, `INELIGIBLE`, `FEATURE_NOT_ACTIVE`, `CLIENT_UPGRADE_REQUIRED`, `POCKET_NOT_FOUND`, `CURRENCY_POLICY` (terminal). All-or-nothing; idempotent by mutation id; reused id with a different payload raises `22023`.
- `save_pockets_month_v1` accepts optional per-Pocket `currencyTracking` (`base`|`all`|null). Enabling `all` raises `POCKET_FEATURE_NOT_ACTIVE` / `POCKET_CLIENT_UPGRADE_REQUIRED` (`P0001`, terminal) when not admitted. Responses may include `propagatedMonths`.
- `register_pocket_client_capability_v1(capability, platform, app_version)` — call once per session from capable clients before offering V2 writes.

## Compatibility matrix

| Client                                                 | Persistent Pockets                                                                                     | Assignments / multi-currency state present                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Released mobile (category + native local recompute)    | Fully supported (continued rows are ordinary rows; copy prompt no longer appears for continued months) | Not representable: local card/detail values follow category + native rules. Server admission blocks creating this state in shared Spaces until every member registers a capable client; same-user old devices are a documented limitation → minimum-version enforcement recommended before broad activation. |
| Released Desktop                                       | Fully supported                                                                                        | Header totals correct (server), pending-row overlays and detail lists category-only. Same mitigation.                                                                                                                                                                                                        |
| Bots, Android widget worker, AI review (v3/v4 readers) | Supported (read-only callers skip continuation safely)                                                 | Server values authoritative; AI review uses the V2 activity aggregates.                                                                                                                                                                                                                                      |
| V2 clients                                             | Supported                                                                                              | Supported.                                                                                                                                                                                                                                                                                                   |

## Rollout and rollback

1. Deploy migrations (inactive). 2. Release capable clients (read support first). 3. Verify adoption (`pocket_client_capabilities`). 4. Activate per scope (`pocket_feature_activations`), persistence first, then assignments, then multi-currency. 5. Expand.
   Rollback after activation: set `pocket_feature_controls.writes_enabled = false` (stops continuation, assignment writes and enabling conversion; existing state keeps being read correctly). Never drop the new tables once state exists. Deleting activation rows stops continuation and new writes but V2-state Pockets keep their V2 calculation.

## Vault notes to update at merge

`moneko-obsidian-vault/architecture/recurring-and-pockets.md` (Tab 2: Pockets, Mutation Model, Pocket Carry-over), `synchronization-and-mutation-reliability.md` (new outbox operation and assignment delta), index scope guardrail entry.

## Consumer coverage

| Consumer | Status |
|---|---|
| `get_pockets_month_v2/v3/v4` (all clients, bots via `read_chat_finance_v1`, Android widget worker) | V2-aware (legacy Pockets byte-identical). Read-only callers skip continuation safely. |
| Rollover history/breakdown/carry (`get_pocket_rollover_cycles_v2`) | V2-aware; reduces exactly to the previous predicate for legacy Pockets. |
| Pocket details (`get_pocket_period_members_v1`) | New authoritative member list (mobile + Desktop). |
| AI review (`generate-pocket-month-review`) | Uses V2 activity aggregates and the server unassigned list for V2 Pockets. |
| Siri status / bot Pocket tools (`getBudgetStatusDirect`) | V2 Pockets use `pocket_envelope_members_v1`; legacy unchanged. |
| Mobile Pockets page, Home ring/companion, widgets | Use `PocketsState` (V2 path for V2 Pockets). |
| Mobile monthly report drill-down | V2 membership for V2 Pockets. |
| Desktop month/detail projections, editor, transaction details, unassigned dialog | Shared TS predicate (legacy mode = previous matching). |
| Wallet-capture push insight (`shared/wallet-pocket-notification.ts`) | V2 Pockets use `loadPocketV2SpentCents` (authoritative members); legacy Pockets keep the category sum. Only Pockets whose base currency equals the transaction currency are considered (unchanged lookup). |
| `premium-dashboard-summary`, Desktop Insights "unbudgeted" | **Unchanged**: pre-existing Pocket-name matching bug; separate correction. |

## Known limitations

- Released clients recompute Pocket cards locally by category and native currency; they cannot show assignments or conversions. Server admission requires every Space member to register a capable client before V2 state is written in shared Spaces, but an old device of a capable user still shows legacy values → enforce a minimum app version before broad activation.
- Mobile shows pending local changes in Pocket spending immediately, but the unassigned list follows the server and updates after sync.
- Multi-currency Pockets in a mobile single-currency view only see foreign rows that are loaded; their server value is authoritative and local edits to foreign rows show after sync.
- Transaction-date rates start at the first captured `currency_rate_daily` row; earlier transactions are converted at the earliest capture and flagged `estimated`.
- Assignment delta sync is cursor-based on `updated_at`; clients should keep an overlap window (commit order can differ from timestamp order). The month read also returns the cycle's assignments.
- Mobile on legacy Pockets excludes server forecasts from locally recomputed Pocket totals when actual rows exist (pre-existing: client projection is inert); V2 Pockets include server forecasts. Fixing the legacy path changes current numbers and needs separate approval.
