# Classification learning: rollout and verification runbook

Owner-run steps for deploying and verifying the transaction classification and learning work. Architecture: `moneko-obsidian-vault/architecture/transactions-and-entry-points.md#Classification Learning and Precedence`.

## What ships where

| Repository                   | Branch                            | Base         |
| ---------------------------- | --------------------------------- | ------------ |
| `moneko-web` (backend)       | `feat/classification-learning`    | `production` |
| `moneko-web` (security only) | `fix/save-expense-assistant-auth` | `production` |
| `moneko-mobile`              | `feat/classification-learning`    | `main`       |
| `moneko-desktop`             | `feat/classification-learning`    | `main`       |

The security branch is a strict subset of the backend branch (same two commits, cherry-picked). It can be deployed first and on its own.

## Migrations, in order

| #   | File                                            | When                                           |
| --- | ----------------------------------------------- | ---------------------------------------------- |
| 1   | `20261209120000_user_category_choices.sql`      | Before any function                            |
| 2   | `20261209130000_category_learning.sql`          | Before any function                            |
| 3   | `20261209135000_reset_category_learning.sql`    | With 1 and 2                                   |
| 4   | `20261209140000_hold_legacy_category_rules.sql` | Only when the new mobile app is in both stores |

Every file has its exact rollback statements in its header. Roll back in reverse order; never roll back 2 while 4 is applied (every old-app rule write would then fail). Migration 3 fails on purpose if the installed reset function differs from the repository; do not force it, compare the function first.

## Edge Functions

Security branch alone (10): `save-expense`, `list-expenses`, `expenses-summary`, `get-budget`, `set-budget`, `finance-update`, `process-expenses`, `twilio-whatsapp-fallback`, `update-expense`, `delete-expense` (the last two only import a changed shared module).

Feature branch (34). Edited directly: `analyze-expense`, `expenses-summary`, `finance-update`, `get-budget`, `list-expenses`, `manage-user-categories`, `process-expenses`, `save-expense`, `save-income`, `save-recurring-occurrence-override`, `save-transactions-batch`, `save-wallet-transaction`, `set-budget`, `telegram-ai-bot`, `twilio-whatsapp-ai-bot`, `twilio-whatsapp-fallback`, `update-expense`, `update-transactions-batch`. Through shared modules: `bank-sync-processor`, `chat_stream`, `classify-notification-capture`, `delete-expense`, `delete-wallet`, `email-import-review-submit`, `generate-pocket-month-review`, `list-income`, `plaid-create-link-token`, `plaid-exchange-public-token`, `plaid-item-control`, `plaid-maintenance`, `plaid-sync-transactions`, `plaid-user-offboarding-cleanup`, `plaid-webhook`, `resend-inbound-webhook`.

## Configuration

| Setting                                                                                    | Values              | Default     | Notes                                                         |
| ------------------------------------------------------------------------------------------ | ------------------- | ----------- | ------------------------------------------------------------- |
| `CATEGORY_CHOICE_RECORDING_ENABLED`                                                        | `true`              | unset (off) | Records explicit user choices                                 |
| `CATEGORY_RESOLVER_MODE`                                                                   | `off`, `flag`, `on` | unset (off) | `flag` reads `feature_flags` key `category_resolver` per user |
| `TWILIO_AUTH_TOKEN`                                                                        | secret              | must be set | The WhatsApp fallback now refuses unsigned requests           |
| Internal service key (`SECRET_SUPABASE_SERVICE_ROLE_API_KEY` or `INTERNAL_SERVICE_SECRET`) | secret              | must be set | `process-expenses` now calls `finance-update` with it         |

Live on deploy regardless of switches: the security fixes; exact-code bank category mapping (existing bank rows whose category came from the old guess are corrected on their next sync unless the user edited them); `categoryHintVerified` trusted only from the internal service; the bot category guide listing names as stored; category delete removing rules that pointed at the deleted category; sanitised category names on occurrence overrides and bulk updates; the optional `categorySource` request field; token usage on classifier attempts.

## Deployment sequence

1. Deploy the security branch (10 functions) after confirming the two secrets above. Verify: a request to `list-expenses` with the anon key and another user's `userId` returns 401/403; the app's own reads still work; a WhatsApp fallback message from Twilio still saves.
2. Merge the feature branch. Apply migrations 1, 2, 3. Deploy the 34 functions. Both switches stay unset: behaviour is unchanged apart from the always-on items above.
3. Run the live evaluation, old and new (below). This gates step 5.
4. Set `CATEGORY_CHOICE_RECORDING_ENABLED=true`. After a week, measure the correction rate (query below).
5. Set `CATEGORY_RESOLVER_MODE=flag`, enable `category_resolver` for an internal cohort, then a percentage. Compare correction rates with the non-cohort. Then `on`. No migration creates the flag:

   ```sql
   insert into public.feature_flags
     (key, enabled, description, rollout_percentage, user_whitelist, environment)
   values
     ('category_resolver', true, 'Shared transaction category resolver', 0,
      array['<internal user id>']::uuid[], 'production');
   -- widen later: update public.feature_flags set rollout_percentage = 10 where key = 'category_resolver';
   ```

6. Release mobile and desktop. The backend must be deployed first: against an older backend, "Always" and rule edits are rejected and rolled back with an error message.
7. When the new app is in both stores, apply migration 4, then set `force_update` in `app_version_config` for builds older than the new release.
8. Later: drop the client INSERT and UPDATE policies on `user_category_remaps` (no migration is included for this).

## Live evaluation (blocked locally on credentials)

Run from the backend worktree with the Vertex environment set:

```
deno run --no-lock --allow-read --allow-write --allow-env --allow-net \
  supabase/functions/_evals/ai-category-quality.ts \
  --label=old --out=eval-classifier-only.json

deno run --no-lock --allow-read --allow-write --allow-env --allow-net \
  supabase/functions/_evals/ai-category-quality.ts \
  --with-history --label=new --out=eval-with-history.json
```

The two reports are comparable only if their `configuration` blocks match apart from `pipeline`, `label` and the history count (models, temperature, thinking levels, budget, policy and category-list hashes, case hash).

Acceptance criteria for enabling the resolver:

- Overall `accuracy` with history is not lower than without, and no script slice in `byScript` drops by more than one case.
- `historyCases.matched` (cases where the user's history calls for a different answer) improves over the classifier-only run.
- Every `injection` group case passes in both runs.
- No case in the `context` group whose history is unrelated (`*-unrelated-history`, `*-details-override-history`) changes answer because of the history.
- `latencyMs.p95` with history is within 10% of without; `tokens.perCase` increase is reported and accepted by the owner; `calls.perCase` is not higher.

## Production metrics

Correction rate (run before step 4 for a baseline from edits only, then weekly):

```sql
select source,
       count(*) as choices,
       count(distinct user_id) as users
from public.user_category_choices
where chosen_at >= now() - interval '7 days'
group by 1;
```

Rules still being created by older apps after migration 4 (should trend to zero):

```sql
select count(*) filter (where held) as held,
       count(*) filter (where not held and created_at >= now() - interval '7 days') as active_new
from public.user_category_remaps;
```

Resolver outcomes are logged per capture as `[save-wallet-transaction] Category resolution:` with `categoryResolutionOrigin` (`explicit`, `preference`, `remembered_description`, `ai`, `rule`, `fallback`); logs carry ids, counts and codes only.

## Device verification (not possible locally)

On a real iOS and Android device with the new app against the deployed backend, as one user with a personal Space and one shared Space:

1. Edit a captured transaction's category. The prompt shows the merchant name in the device language; "Just this one" saves only that transaction; "Always" appears under Settings → Category → Remembered categories for that Space only.
2. The next Apple Pay / notification capture from that merchant in that Space gets the remembered category; in the other Space it does not.
3. Change and remove the remembered category; the next capture follows the change.
4. Edit the category in airplane mode, choose "Always", reconnect: the item shows pending, then synced. Force a server rejection (delete the category on another device first): the change rolls back with the error message.
5. Settings → rules list shows "All Spaces" and the explanatory line. With an older app build, create a rule after migration 4: the new app shows it as created in an older version with Activate and Remove.
6. Manual entry: leaving the category untouched sends `default`; picking one sends `user`; a merchant with a remembered category pre-fills it visibly before saving.
7. Check all 15 languages render the prompt and settings without truncation, including Urdu with a Latin merchant name.

Translations flagged for native review: Urdu (all 13 strings), Thai (empty state, rules explanation, save-failed message), Dutch ("Onthouden categorieën"), the "Always" button in Japanese, both Chinese variants and Vietnamese, and "Just this one" in Russian, Ukrainian, French and Italian.

## Rollback

| Change                      | How to undo                                                                                                 | What stays                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Resolver                    | Unset `CATEGORY_RESOLVER_MODE` or disable the flag                                                          | Categories already saved                                                                                           |
| Recording                   | Unset `CATEGORY_CHOICE_RECORDING_ENABLED`                                                                   | Recorded rows (unused)                                                                                             |
| Feature flag cohort         | `update feature_flags set enabled = false where key = 'category_resolver'` (or reduce `rollout_percentage`) | Nothing else                                                                                                       |
| Migration 4 (rule hold)     | Header rollback (drops the trigger)                                                                         | Rules already held stay held; activate them in the app or `update user_category_remaps set held = false where ...` |
| Migration 3 (reset cleanup) | Header rollback (restores the reset function body exactly)                                                  | Data already reset                                                                                                 |
| Migrations 1–2              | Header rollbacks, after 4                                                                                   | Pre-existing rules and remembered descriptions are untouched                                                       |
| Forced update               | Set `force_update = false`                                                                                  | Users who already updated                                                                                          |
| Always-on fixes             | Redeploy the previous function versions                                                                     | Bank rows already corrected by a sync                                                                              |
| Mobile and desktop          | Previous store and desktop builds                                                                           | Queued preference edits fail and roll back on an older backend                                                     |

## Local test results (2026-12-10)

| Suite                                   | Command                                                                                       | Result                                           |
| --------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Backend node                            | `node --experimental-strip-types --experimental-vm-modules --test tests/*.test.mjs`           | 1201 tests: 1197 pass, 2 fail, 1 skipped, 1 todo |
| Backend `_tests` node                   | same runner on `supabase/functions/_tests/*.mjs`                                              | 335 of 335 pass                                  |
| Backend Deno (174 files, one at a time) | `deno test --no-check --no-lock --allow-read --allow-env --allow-net=esm.sh,deno.land <file>` | 1358 pass, 24 fail                               |
| Mobile                                  | `flutter test`                                                                                | 3779 pass, 0 fail                                |
| Desktop                                 | `bun --no-install test` (placeholder `VITE_SUPABASE_*`), `tsc --noEmit`                       | 1636 of 1638 pass; type check clean              |

Every remaining failure also fails on the untouched base commit:

- Node: `tests/november-blogs.test.mjs` (missing native Rollup module locally), `tests/seo-geo-pages.test.mjs` (three pages' `updatedAt` is older than 120 days).
- Node `todo`: `tests/e2e-handler-paths.test.mjs` "an outbox replay of an older edit". `update-expense` has no version check, so an older edit arriving after a newer one wins (last write by arrival). One device's serial outbox cannot reorder its own edits; across devices it needs a revision protocol. Evidence follows what the row finally holds.
- Deno, environment: `households_edge_functions_test.ts` (15, needs a running local stack), `web_financial_reads_e2e_test.ts` (5, needs the import map).
- Deno, owner decision: `currency_support_test.ts`, `plus_entitlement_test.ts`, `merchant-structured-persistence_contract_test.ts`, `shared/bot/transaction-tool.golden_test.ts` (see below).
- Desktop: two tests that need the real `node_modules` path and a production build output.

What the local tests cannot establish: live model accuracy, real Postgres/PostgREST behaviour (all SQL ran on PGlite 17 with one connection, so concurrency was tested as every statement ordering, not simultaneous transactions), and device behaviour.

## Open decisions for the owner

- Desktop recurring editor defaults a new recurring expense to "Bills", which is not a category anywhere else. Options: `rent` (as mobile), `other`, or require a choice.
- The assistant (`openai-conversation-id`) integration has no credential of its own; a conversation id selects its guest account. Recommended: an action credential checked server-side.
- Legacy endpoints `process-expenses`, `finance-update`, `get-budget`, `set-budget` and the WhatsApp fallback have no current app callers; consider retiring them.
- The private-space flag is still taken from the request body in save paths (after membership is verified); reading it from `households.is_portfolio` would change split behaviour for any client that sends it wrongly.
- Bot edits through `update-expense` store the chat model's label after sanitising only. They never become learning data; validating them would need a bot UX for unknown categories.
- Concurrent edits from two devices: `update-expense` is last-write-by-arrival with no revision check (pre-existing). A revision protocol would let the server reject an older edit.
- Pre-existing failing tests outside this work: `currency_support_test.ts` (Iraqi dinar test disagrees with the resolver), `plus_entitlement_test.ts` (pricing link copy), `merchant-structured-persistence_contract_test.ts` (income structured name), `shared/bot/transaction-tool.golden_test.ts` (merchant identity), `tests/seo-geo-pages.test.mjs` (content dates).
