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

## Release-candidate QA (customer journeys) — 2026-12-16 (afternoon)

Seven domain agents (AI logging, editing/categories, offline sync, Pockets,
wallets/transfers, integrated Mobile+Desktop journeys, file import), two
independent reviews, real Edge Functions + Postgres + Storage on the local
stack; AI providers stubbed at handler level (no live credentials locally).
Release revisions: Web `9315611e`, Mobile `641921e4`, Desktop `501601e`.

Historical complaints:

- "We couldn't check the transaction details" (5.1.0): reachable causes were
  inputs the AI flow cannot record (unknown card/app wallet, own-wallet
  transfer, reminder) and a remembered wallet that no longer exists. Now 422
  `AI_INPUT_NOT_RECORDABLE` with an explanation, and the "save without a
  wallet?" question. Genuine model disagreement stays the retryable 503.
- Category reverted Savings → Taxes (5.1.0): 5.1.0 always sent
  `category_icon_key`; `update-expense` refused it (400), the outbox retried 8
  times and restored the old row. Fixed by deploying `update-expense`
  (`bcdcbb24`); edits already cancelled on devices are not recoverable.
- "데이터 불러오기 오류" (Pockets): 5.1.0 gave up queued edits after 8 attempts
  (fixed in 6.0.0, `6c3be403`) and a refused category→Pocket link fell into the
  transaction branch (fixed).

| Severity | Defect                                                                                                                                                   | Fix                                                                                            |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| High     | Bot/assistant/email/wallet-capture saves rewrote existing (previous-catalog/custom) categories to `other`                                                | save-time acceptance of supported/custom keys                                                  |
| High     | Pockets linked to old broad keys stopped counting new spending                                                                                           | `20261219111000` successor links (broad splits + renames/pair merges only; no double counting) |
| High     | First AI Pocket plan 502 on old categories; duplicate Pocket names lost a Pocket                                                                         | evidence categories allowed, one corrected retry, duplicate names rejected                     |
| High     | Batch edits of bank rows undone by the next bank update                                                                                                  | `20261219112000`                                                                               |
| High     | "Set balance" used the server's UTC day (off for Asia/Americas)                                                                                          | `shared/wallet-ledger-today.ts`                                                                |
| High     | File import dropped different purchases (non-Latin text, payee-only) and stored wrong currencies (RMB→MYR, bare `$`→USD, 美元→CNY, unknown→default)      | dedupe identity; currency only from explicit evidence, else review                             |
| Medium   | Retried create resurrected a deleted transfer; split/settled fee → retryable 500                                                                         | `20261219115000` 410 `TRANSFER_DELETED`; 422 refusals                                          |
| Medium   | Retried recurring override overwrote a later category                                                                                                    | `20261219112100`                                                                               |
| Medium   | Offline Space save deleted after removal from the Space (Mobile)                                                                                         | kept for review: Save to Personal / Discard                                                    |
| Medium   | Identical rows in one import file collapsed (Mobile); Desktop never used the server duplicate check                                                      | server per occurrence; same-key groups never split                                             |
| Medium   | Offline Pockets month without cache showed ₩0; Desktop raw "non-2xx" toasts                                                                              | error state; localized messages                                                                |
| Low      | Schema-14 upgrade hid own Space rows; `is_recurring` 500; lost import race raw 23505; error echo; SMS/Telegram/WhatsApp/email logs with personal content | fixed                                                                                          |

Open (not fixed): Desktop still deletes an offline Space save refused after
removal (needs UI); Mobile held draft unreachable if the 8 s notice is missed;
Mobile/Desktop error and Pocket copy English-only for Korean (pre-existing,
translation pipeline); direct writes accept `amount_cents <= 0` (trigger
recommended later); import server key ignores payee (narrow); Desktop `$` via
a wallet of another currency goes to review; Desktop `4,500원` not parsed
(row fails visibly); Mobile wallet card rounding with several currencies.
Product decisions: payment method in typed text as a wallet; first AI plan
rarely reachable (no entry point without earlier Pockets).

Final verification (exact release revisions, clean git worktrees): `all` exit
1 only because the worktree lacked generated Mobile localizations — **228 live
scenarios / 0 failed / 0 skipped**, 115 pgTAP, fresh + historical upgrade of
59 migrations, Desktop contracts 5/5, 86/120 Edge verified live; rerun after
`flutter gen-l10n` on the final revisions: 35 live / 0 failed, Mobile
contracts 23/23, Desktop 5/5. Node 1,804 / 1 (editorial) / 12 skip; Deno
1,602 / 0; frozen cache 120/120 (lock unchanged); PGlite Pockets 47 / 0;
Mobile 4,633 / 0, analyzer 0 errors/warnings; Desktop build OK, tsc 0,
1,944 / 2 (worktree-path assertions; pass in the main checkout).

## Final pre-production QA (multi-agent) — 2026-12-16

Eight domain agents (transactions, wallets/transfers, Pockets, Spaces/settlements,
bank sync, recurring, automated logging, offline/multi-device), a lifecycle
implementer and one independent review. Only external providers are stubbed:
Plaid by `plaid-stub.mjs` (signed ES256 webhooks, scripted pages and faults);
AI/messaging/email providers stay at handler level (no stub possible without a
production change).

New live coverage: `bank-sync-journeys` (9), `spaces-boundaries` (6),
`lifecycle-journeys` (3 multi-month users, hand-derived values),
`financial-sequences` (3 seeds × 60 steps of valid/invalid operations, an
independent model, two-device row-lock contention; a planted model error fails
all seeds), plus extensions of every domain suite and Mobile/Desktop contracts
(`sync_convergence_contract_test`, `local-sync-conflict-contract`).

| Severity    | Defect (all with failing-before regressions)                                                                                                 | Fix                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| High        | `list_mobile_bank_accounts()` STABLE but writes → 25006/405 for every caller (Mobile, Desktop)                                               | `20261219110000` VOLATILE                                   |
| High        | Mobile: a refused queued or direct series edit restored a stale snapshot as confirmed (ghost row after another device's delete, stale value) | `reconcileRefusedTransactionEdits` after terminal rollbacks |
| High        | Category rename/delete with long Pocket history: URI too long after expenses were relabelled → Pocket totals silently dropped                | `20261219102000` + `manage-user-categories`                 |
| Medium–High | Wallet deletion could remove a transfer an overlapping edit had just moved off it; transfer/fee/wallet deadlocks (retryable 500)             | `20261219101000` one lock order: wallets → fee → transfer   |
| Medium      | Mobile confirmed replies never recorded `sync_revision` → older pull page reverted them                                                      | `moneko_database.dart`                                      |
| Medium      | Refused `save-wallet`/`update-wallet` left a currency without a default wallet                                                               | restore demoted defaults                                    |
| Medium      | In-flight Plaid sync re-enabled a bank account disabled by wallet deletion                                                                   | `20261219104000`                                            |
| Medium      | Wallet capture stored a guessed USD when nothing named a currency; Portfolio capture wrote into a Space left during the claim                | `save-wallet-transaction` refusal + membership re-check     |
| Low–Medium  | Configured recurring reminders counted the lead from UTC midnight (LA a day early, Kolkata 5.5 h late)                                       | `20261219105000` owner's local day                          |
| Low–Medium  | Import request key unique across all users (one user's import could block another's)                                                         | `20261219100000` per user                                   |
| Low         | Email retry after a partial save counted earlier saves as duplicates; exchange → processor kick missing gateway header (local only)          | `resend-inbound-webhook`, `plaid-exchange-public-token`     |

Open (not fixed, Low): `save-transactions-batch` reports a lost import race as a
raw duplicate-key failure (row stored once); `update-expense` `is_recurring:true`
→ 500 instead of 400; direct DB writes accept non-positive `amount_cents`;
`bank-sync-processor` immediate follow-up resync is swallowed by its own unique
index (converges later); an old app's fee edit racing deletion of the transfer's
destination wallet can still deadlock (retryable); create-transfer retry after
the wallet is archived returns 404; `save-wallet` has no idempotency key;
`twilio-sms-receiver` (unused) logs SMS bodies. Product decisions:
pending invites outlive the inviter's role (decided 2026-12-22: an invite is
refused with `INVALID_STATUS` once its creator is no longer a Space owner or
admin, `20261222164500`); creator/admin/owner may hide a paid split
expense; whole-Space deletion with settlement history; plain members may change
another member's Pocket assignment; Plaid `bank_fee` rows count 0 in Pockets.

Final verification (integrated code incl. the other session's uncommitted
category-catalog work): `all` exit 0 — **198 live scenarios, 0 failed, 0 skipped**,
Mobile contracts 17/17, Desktop contracts 5/5, 115 pgTAP, fresh + historical
upgrade of 55 migrations, 86/120 Edge entry points verified live; Node 1,798 /
1 (editorial) / 12 skip; Deno 1,585 / 0; frozen cache 120/120 (lock unchanged);
PGlite Pockets 45 / 0; Mobile 4,589 / 0, analyzer 0 errors/warnings; Desktop
build OK, 1,917 / 8 — all 8 in the other session's in-progress category files
(`transaction-category-options.tsx`, `category-registry.ts`); Desktop typecheck
not run (denied by workspace permissions).

## Business-logic decisions and release integration — 2026-12-16

The "Open decisions" of the evening section are resolved by owner decision
(rules in root `AGENTS.md`, "Decided Business Invariants"; affected suites in
README.md "Operation-to-dependency matrix").

| Decision                                                                          | Implementation                                                                                                                                                                                     | Regression                                                                                                                                           |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only creator / Space owner / admin edit or delete another member's shared expense | `shared/space-expense-permissions.ts`; update-expense, delete-expense, update-transactions-batch (403 `SPACE_ROLE_REQUIRED`); `20261217100000` (DELETE policy); read-only UI on both clients       | `spaces-journeys`, handler tests (plain member refused, no learning row)                                                                             |
| Settled expenses cannot be deleted; no reversal workflow yet (owner: not now)     | `20261217101000` trigger, 422 `SETTLED_EXPENSE_LOCKED`; wallet deletion refused up front (`20261217103000`, delete-wallet)                                                                         | `spaces-journeys` (expense, batch, wallet; nothing changed)                                                                                          |
| Removed members settle only historical pair debts                                 | `20261217102000` (transaction-local pair scope, `households_get_former_space_balances_v1`); both clients                                                                                           | `spaces-journeys`, `database-privileges`, Desktop settlement contract                                                                                |
| Email import to an unavailable Space asks for a destination                       | `shared/email-import-review.ts`, inspect/submit, `resend-inbound-webhook`; chosen Space's own Portfolio flag; >100 review items rejected whole before any save (`EMAIL_IMPORT_TOO_MANY_TO_REVIEW`) | `automation-journeys`, webhook/submit handler tests (102 items, redelivery, already-saved items)                                                     |
| Cross-currency transfers (v2)                                                     | `20261217110000`, `mutate_wallet_transfer_v2`, `shared/wallet-transfer-mutation.ts`; Desktop; Mobile SQLite 17 (`transfer_fee_transfer_id`)                                                        | `transfers-journeys`, Desktop and Mobile transfer contracts, `schema_v17_upgrade_test.dart` (rows, outbox drain, interrupted upgrade, fresh install) |
| One east-positive timezone reading; template edits only affect future slots       | `20261217140000`–`142000`; update-preferred-timezone, manage-user-categories                                                                                                                       | `recurring-journeys`, `preferences`                                                                                                                  |
| Single explicit Pocket; Track automatically clears decisions                      | `20261217120000`, `20261217120100`; single-select pickers (Desktop copy singular)                                                                                                                  | `pockets-journeys`, PGlite `pockets_v2_*`                                                                                                            |

Independent review findings fixed: wallet deletion with a settled expense
returned a retryable 500; a chosen email-import Space inherited the left
Space's Portfolio flag; held imports over 100 items failed without review (now
rejected whole, see above). Pockets rollout (other session, audited together):
`20261215120000` restored to the SQL Dev recorded; `20261215120100` retires the
hourly job (its termination block first collects matching sessions only);
`20261215123000` rewritten. Its documented "clients first" order would drop
transfer fees and Pocket choices; the order is now migrations → Edge Functions
→ clients and minimum versions.

Dependencies: 9 esm.sh hashes refreshed with provenance; 16 `import_map.json`
pins to already-locked sub-packages (supabase-js 2.7.1/2.20.0/2.39.3,
get-intrinsic 1.3.0) and 2 verified lock entries; 46 unverified floating entries
written by an unknown non-frozen run were pruned. `deno cache --frozen`: 120/120
entry points. 5 of the 19 previously unbuildable functions have pre-existing
`deno check` type errors in their own `index.ts`.

Final verification on the combined code (after all edits): `all` exit 0 — 30/30
runner checks, **130 live scenarios, 0 failed, 0 skipped**, Mobile contracts
12/12, Desktop contracts 4/4, 115 pgTAP, fresh install and historical upgrade
of all 48 migrations, cleanup verified; Edge 81/120 live. Node 1,789 / 1 fail
(editorial freshness, content maintenance) / 12 skip; Deno 1,582 / 0; PGlite
Pockets 33 / 0; Mobile 4,553 / 0, analyzer 0 errors/warnings (816 framework
deprecation infos); Desktop 1,924 / 0 after `bun run build`, typecheck clean.

Remaining (updated by the hardening round below): no settlement reversal
workflow (owner); the Mobile Pocket envelope editor currency switch was
restored by the Pockets session and is covered by the final Mobile run; the
populated rehearsal of the chain passed (Phase 3 final audit), Dev deployment
still pending.

### Final hardening — 2026-12-16

| Item                                                                  | Finding                                                                                                                                             | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Legacy owner-less expenses with an invalid currency (3 in Production) | Not editable (403, by ownership); deleting their wallet always 500 (23514 on unbind); the linked user's financial reset and account deletion failed | Owner-approved `20261218130000`: currency check skipped only on UPDATE with the unchanged legacy value (inserts, real changes and binding stay strict); reset/account deletion also remove owner-less rows linked to the actor's contact, outside Spaces, without splits/settlements, unbound or on the actor's own personal wallet. No data changed. Review found the copy dropped the `20261209135000` learning cleanup (High) — restored and now asserted live |
| Mobile CSV import amounts                                             | `100.000` VND stored as 100.00 (÷1,000); German `1.234` EUR as 1.23                                                                                 | Row (or import default) currency decides: lone `.`/`,` + 3 digits = grouping for 0/2-decimal currencies; 3-decimal currencies unchanged                                                                                                                                                                                                                                                                                                                           |
| Mobile wallet month snapshot                                          | Queued transfer edits/deletes missing; after the create synced with an edit still queued, the edit counted twice                                    | Overlay includes them; renamed optimistic keys recognised; 11 overlay tests                                                                                                                                                                                                                                                                                                                                                                                       |
| Split recurring "settled" false positive                              | Already fixed by `20261216140000`                                                                                                                   | Live scenario proves both directions and unchanged stored state after refusals                                                                                                                                                                                                                                                                                                                                                                                    |
| Transfer retry differing only in date/time                            | Correct (409 for any difference, one transfer)                                                                                                      | Live scenario with persisted-state checks                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Edge type errors (4 functions)                                        | Type-only                                                                                                                                           | 8 lines; `goal-tracker-ai` (abandoned) untouched                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Currency precision                                                    | Consistent ×100 scale everywhere; client/server transfer rounding agree                                                                             | 3-decimal currencies lose ≤0.005 per row (documented limitation; refused by AI/Siri/notification paths, rounded by manual/bank)                                                                                                                                                                                                                                                                                                                                   |

Owner decisions: email re-forward duplicates deferred (users can delete);
same-destination semantic duplicate skipping kept; old Web `/dashboard` left
untouched, so the removed functions it calls must stay deployed (the deployed
`dashboard-views`, `get-financial-health-profile`, `premium-dashboard-summary`
are the pre-fix versions).

Final verification (Web `b6147aa1`, Desktop `5639dcc`, Mobile `aeea0c80`):
`all` exit 0 — **135 live scenarios, 0 failed**, Mobile contracts 12/12,
Desktop 4/4, 115 pgTAP, fresh + historical upgrade of 49 migrations; Node
1,789 / 1 (editorial) / 12 skip; Mobile 4,575 / 0 on the committed code,
analyzer 0 errors/warnings. Reused (unchanged code): Deno 1,582 / 0 and frozen
cache 120/120 after the type fixes; PGlite Pockets 33 / 0; Desktop 1,924 / 0.

## Cross-feature journeys — 2026-12-15 (evening)

Seven domain agents added live journey suites (`transactions-journeys`,
`wallets-journeys`, `pockets-journeys`, `spaces-journeys`, `recurring-journeys`,
`automation-journeys`) and client contracts (Mobile `outbox_offline_lifecycle`,
`outbox_ordering_session`; Desktop `local-offline-queue-contract.ts`). Each
operation's affected features and suites are in README.md
"Operation-to-dependency matrix". The runner gained a focused mode
(`MONEKO_LOCAL_SUITES`), a host-wide stack lock, and runs every Desktop
`local-*-contract.ts`.

Final `all` run (`all-10`, exit 0): **120 live scenarios in 23 suites, 0 failed,
0 skipped**; Mobile contracts 11/11; Desktop contracts 3/3; 115 pgTAP; 11 native
fixtures; fresh install + historical upgrade including the two new migrations;
cleanup verified. Edge entry points (120): 81 live (was 73 of 122), 16 isolated,
1 retired, 4 abandoned Goals, 18 without evidence (Stripe checkout/portal/
payment/subscription changes, App Store/IAP, Telegram/WhatsApp binding,
`creator-user-lookup` and `resend-inbound-webhook` blocked by `deno.lock`,
`ai-scenario-planner`, `edge-error-digest`, `twilio-sms-receiver`,
`app-store-reviews`). Node 1,758 / 1 fail (editorial date) / 12 skip; Deno
1,581 / 0; Mobile 4,483 / 0 (lines 57.96 %, branches 50.33 %); Desktop 1,904 /
2 fail (lines 66.38 %, functions 84.57 %) — both Desktop failures come from
another workstream's uncommitted `pockets-page.tsx` / locale edits
(`pocketsPersistentAnnouncement*` missing in 14 locales; `max-w-[480px]`
production-style contract).

| Severity | Defect fixed                                                                                                                   | Where                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| High     | Space admins could promote themselves to owner, rewrite a membership's user, or take `households.owner_id`                     | migration `20261216130000_space_membership_write_guards.sql`                                 |
| High     | Missing/unknown currency silently saved (or edited) as USD                                                                     | `parseSupportedCurrency`; save-expense, save-income, save-transactions-batch, update-expense |
| Medium   | Any Space member could split another member's expense and create a debt for them                                               | households-compute-splits (owner or Space owner/admin)                                       |
| Medium   | Keyless save naming a foreign Space was stored as Personal                                                                     | save-expense, save-income (403)                                                              |
| Medium   | Undo/repricing of any split recurring payment refused as "settled"; re-confirm after undo always failed in Spaces              | migration `20261216140000_recurring_occurrence_undo_fixes.sql`                               |
| Medium   | `wallets-overview` counted other members' private rows, ignored transfers in past months, reported all-time totals as monthly  | wallets-overview                                                                             |
| Medium   | Free 2-wallet limit bypassed via archive → create → restore                                                                    | restore-wallet (+ Mobile/Desktop Plus sheet)                                                 |
| Medium   | `update-wallet` could change a bank-linked wallet's opening balance                                                            | update-wallet (409 on change only)                                                           |
| Low      | Batch edits accepted zero/negative/fractional amounts; 0.004 stored as 0 cents                                                 | update-transactions-batch, save-transactions-batch                                           |
| Low      | archive/restore revealed default/existing wallets to outsiders; Pocket month review returned retryable 500 for a foreign Space | archive-wallet, restore-wallet, generate-pocket-month-review                                 |

Removed: `newsletter-subscription` (no live caller) and the retired
`log-dev-env-values` stub; `/early-access` dropped from `sitemap-generator`
(owner: page retired; the Web page/sitemap files still reference it).

Open decisions: members may edit/delete each other's shared expenses (clients
allow it; RLS allows only owner/admin for direct updates); deleting a settled
expense leaves the settlement calculation and `households-summary` disagreeing;
debts with a removed member cannot be settled; email-import review keeps a
Space-refused review pending; "Track automatically" kept explicit Pocket
inclusions (resolved 2026-12-15 by owner decision: the restore now clears
every decision of the expense, `20261217120000`); template amount edits
re-price due-but-unrecorded slots; transfer v2 (cross-currency) described in
AGENTS.md is not implemented in the backend; `UTC+5:30`-style timezones are read
with opposite signs by different recurring SQL paths; future-dated transfers
count in today's balance.

## Coverage and defect continuation — 2026-12-15 (afternoon)

Final official-stack `all` run (`all-8`, exit 0): 115 pgTAP assertions (9 files),
11 native PostgreSQL contention/release fixtures, **73 live HTTP scenarios in
18 suites, 0 failed, 0 skipped**, four real client contracts (Mobile feed,
Mobile outbox edit recovery, Mobile lost-reply create recovery, Desktop feed,
Desktop settlement, Web conversation), fresh install plus historical upgrade of
all 34 migrations, loopback bindings and cleanup verified. No hosted project was
contacted; no provider key is configured. One earlier run reached Stripe's
public API without a key through `accept-referral`; that path was removed from
the suite.

| Edge entry points (149)                                         | Start of day |                                     Now |
| --------------------------------------------------------------- | -----------: | --------------------------------------: |
| Verified live (official stack)                                  |           21 | 83 (incl. retired `log-dev-env-values`) |
| Verified isolated only (Node/Deno handler tests, passing today) |           12 |   26 (incl. retired `acknowledge-goal`) |
| Abandoned Goals (not tested by policy)                          |            — |                                       9 |
| No behavioral evidence                                          |          115 |                                      31 |

The 31 without evidence are Stripe checkout/portal/payment, App Store/IAP,
Gemini-based routes, Telegram/WhatsApp binding, learning/XP, `siri-assistant`,
`ai-scenario-planner`, `premium-export-center`, `edge-error-digest`,
`twilio-sms-receiver`, `app-store-reviews` and the two lock-broken email
import routes. They need provider fixtures at handler level or a refreshed
`deno.lock` (below). `edge-classification.json` in the session scratchpad
lists every endpoint.

Runner changes: per-run random `[edge_runtime.secrets]` for internal routes
(never given to client contracts), every suite receives the disposable DB URL,
filtered modes pick suites that declare matching scenarios, the Edge runtime
log is printed when a check fails, and `edge-http.mjs` provides shared helpers.
`database-privileges` calls every client-executable SECURITY DEFINER function
that takes a user id with another user's id: none returned the victim's data.

### Defects found and fixed (all with live or isolated regressions)

| Severity | Defect                                                                                                                                               | Fix                                                                                                                                        |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Critical | `log-dev-env-values` returned every provider secret (Stripe, Plaid, Apple key, Telegram, internal secret…) to any JWT, including the public anon key | Retired to an inert 410 that reads no environment. **Owner: check whether it was ever deployed; undeploy and rotate those secrets if so.** |
| High     | `send-email` relayed arbitrary HTML to any address from the Moneko sender for any anon-key caller                                                    | Service-role callers only; its trigger already sends the service-role bearer                                                               |
| High     | `dashboard-views` trusted the body `userId`: any user could read/rename/delete another user's views; delete always threw (500)                       | Actions bound to the caller (403 otherwise); missing `.select` added                                                                       |
| High     | `get-financial-health-profile` had no auth: anyone could read any user's financial-health answers                                                    | Owner-only                                                                                                                                 |
| High     | `premium-dashboard-summary` added other Space members' **private** rows to totals (and searches)                                                     | Same visibility rule as the wallet ledger                                                                                                  |
| Medium   | Re-splitting a settled Space expense returned a retryable 500 (v2 settlements write allocations, never `is_settled`), so clients retried forever     | Settlement refusals from the split RPCs map to terminal 400 `VALIDATION_ERROR` (Mobile and Desktop both stop on it)                        |
| Medium   | Two members splitting the same expense concurrently: loser got 500                                                                                   | 409 conflict; one split stored                                                                                                             |
| Medium   | `get-referral-code` used an invalid select, so referrers never saw accepted referrals                                                                | Select fixed; regression added                                                                                                             |
| Medium   | `newsletter-subscription` could not boot (`@deno-types` pulled an esm.sh v135 type graph with a bare `events` import)                                | Type-only directive removed                                                                                                                |
| Medium   | `merchant-user-search` wrote to the shared merchant catalogue before checking the caller owns the transaction                                        | Ownership checked first                                                                                                                    |
| Low      | `support-ticket-create` inserted the ticket before rejecting an oversize attachment (500, duplicate tickets on retry)                                | Validated before insert                                                                                                                    |
| Low      | `pseo-manager` logged every request header, including bearer tokens                                                                                  | Removed                                                                                                                                    |

### Removed Edge Functions (owner decision, 2026-12-15)

27 entry points used only by the old Web dashboard were deleted from the repo
after a caller map (Mobile `lib`/iOS/Android, Desktop `src`/electron, Edge,
migrations, scripts): `premium-dashboard-summary`, `premium-export-center`,
`chat_sessions`, `chat_messages`, `chat_stream`, `update_guest_session`,
`predict-user-responses`, `store-course-from-ai`, `dashboard-views`,
`dashboard-templates`, `financial-health-profile`, `get-financial-health-profile`,
`ai-onboarding-coach`, `fix-mermaid-code`, `get-user-courses`,
`get-user-completed-lessons`, `get-user-xp`, `unlock-next-lesson`,
`verify-and-reward`, `early-access`, `couple-budgeting-waitlist`,
`user-activities` and five Goals routes. The creator admin dashboard's
functions (`creator-user-lookup`, `creator-notification-delivery-health`,
`send-email-raw`) are kept. Six orphaned shared modules and their tests were
removed; tables, migrations and DB-level tests are unchanged. **They remain
deployed until the owner runs `supabase functions delete` for each**. The
deploy scripts no longer list them (`deploy-premium-functions.sh`, which
deployed only removed functions, was deleted). `goal-tracker-ai` and `shared/activity-logger.ts`
still call removed names and now fail gracefully. Further deletion candidates
with no live caller: `newsletter-subscription`, `pseo-manager`,
`app-store-reviews`, `categories`, `check-user-claim`, `log-dev-env-values`,
`households-send-nudge`, `wallets-overview`, `initiate-whatsapp-binding`,
`goal-tracker-ai`.

After removal and a fresh `all` run (`all-9`, exit 0: 63 live scenarios in
17 suites, 115 pgTAP, 11 native fixtures, Mobile and Desktop contracts,
migrations, cleanup), the **122** remaining entry points are: 73 verified live,
23 verified isolated, 2 retired (both tested), 4 abandoned Goals, and 20 without
behavioral evidence (Stripe checkout/portal/payment/subscription updates, App
Store/IAP, `creator-user-lookup` and `email-import-review-submit` / `resend-inbound-webhook`
blocked by `deno.lock`, Telegram/WhatsApp binding, `siri-assistant`,
`ai-scenario-planner`, `edge-error-digest`, `twilio-sms-receiver`,
`app-store-reviews`). Node after removal: 1,752 / 1 fail (editorial) / 12 skip;
Deno 1,581 / 0.

### Open findings (not fixed)

- **Release blocker — `supabase/functions/deno.lock`:** esm.sh now serves different
  bytes for `pako@1.0.11`, `@google/generative-ai@0.24.1`, `jsonwebtoken@9.0.3`
  and `@stablelib/base64@1.0.1`. 17 entry points fail integrity from a clean
  cache (`analyze-expense`, `save-wallet-transaction`, `email-import-review-submit`,
  `telegram-ai-bot`, `twilio-whatsapp-ai-bot`, `chat_stream`, `verify-iap-purchase`,
  `app-store-notifications`, `creator-user-lookup`, `resend-inbound-webhook`, Gemini
  routes). Locally the failure stops the shared runtime. Redeploying them will
  likely fail until the owner reviews and refreshes those lock entries.
- `stripe-webhook` validates Stripe configuration at module load; covered by
  `tests/stripe-webhook-verification.test.mjs` with a Stripe stub instead.
- Learning/XP routes (`verify-and-reward`, `store-course-from-ai`, …) trust body
  user ids (existing owner decision on guest support). `early-access` and
  `couple-budgeting-waitlist` attach claims to any body `userId`;
  `newsletter-subscription` lets anyone overwrite a known address's consent and
  returns 500 when consent is omitted; `update-wallet` can change the opening
  balance of a bank-linked wallet (`update-wallet-balance` refuses).
- `update-expense`'s `sync_revision` guard protects the single-row update, not
  the split RPC paths (narrow pre-existing lost-update window; review Low).
- `premium-dashboard-summary` filters to the display currency instead of
  converting selected currencies (AGENTS multi-currency rule); premium/plus
  access helpers disagree on `current_period_end`.
- `send-email` assumes the hosted `app.supabase_service_role_key` equals the
  Edge runtime's service-role key (not verifiable locally).
- `recurring_occurrence_has_settlement_activity_v1` may read true for every
  split occurrence (`settlement_ledger_seq` is set on insert) — inferred, not tested.
- Editorial freshness: the three comparison pages still carry a July 15 date;
  they need external re-verification of competitor claims.

### Suites and coverage outside the stack

| Suite                                                | Result                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web/Node Edge (arm64 Node 22.18)                     | 1,755 pass / 1 fail (editorial freshness) / 12 skip (11 native fixtures run by the stack instead, 1 opt-in import worker). An order-dependent category-learning assertion was made order-independent.                                                                                |
| Deno Edge                                            | 1,593 pass / 0 fail                                                                                                                                                                                                                                                                  |
| Mobile (`flutter test --coverage --branch-coverage`) | 4,460 pass / 0 fail; application code (generated localization excluded) lines 57.49 % → 57.85 % (65,947 / 113,996), branches 49.51 % → 50.26 % (15,893 / 31,621); new tests take entitlement parsing, date formatting, recurring reads and onboarding budget sync to 523 / 527 lines |
| Desktop (`bun test --coverage`)                      | 1,895 pass / 0 fail; lines 64.21 % → 66.33 %, functions 83.11 % → 84.47 % (same scope); wallets 64.8 → 75.5 %                                                                                                                                                                        |
| Web `tsc` (src, Web UI now out of scope)             | 364 → 96 (37 abandoned Goals, 59 need behavior/product decisions)                                                                                                                                                                                                                    |

Desktop's 8 pre-existing failures were stale worker mocks (production cannot
receive household data without `members`). Web UI coverage and remaining Web
`src` diagnostics are out of scope by owner decision (the old dashboard will be
abandoned; Desktop is the current dashboard).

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
