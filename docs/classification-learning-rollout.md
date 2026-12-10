# Classification learning: rollout and verification runbook

Owner-run steps for deploying and verifying the transaction classification and learning work. Architecture: `moneko-obsidian-vault/architecture/transactions-and-entry-points.md#Classification Learning and Precedence`.

## Before anything else: exposed service key

`docs/gpt-actions-schema.json` sets a default `apikey` header on the assistant actions whose token has the `service_role` role for the project ref `deploy-gpt-functions.sh` labels production. That key bypasses row-level security. It is in this repository's history and in the assistant's action configuration. Rotate it (Supabase project API keys), update the server-side secrets that use it, give the assistant actions a non-privileged key, and remove the value from the file. None of the work below depends on it, and none of it was changed.

## What ships where

| Repository                   | Branch                            | Base         |
| ---------------------------- | --------------------------------- | ------------ |
| `moneko-web` (backend)       | `feat/classification-learning`    | `production` |
| `moneko-web` (security only) | `fix/save-expense-assistant-auth` | `production` |
| `moneko-mobile`              | `feat/classification-learning`    | `main`       |
| `moneko-desktop`             | `feat/classification-learning`    | `main`       |

The security branch carries the same two security commits as the backend branch and can be deployed first and on its own.

## Migrations, in order

| #   | File                                            | When                                           |
| --- | ----------------------------------------------- | ---------------------------------------------- |
| 1   | `20261209120000_user_category_choices.sql`      | Before any function                            |
| 2   | `20261209130000_category_learning.sql`          | Before any function                            |
| 3   | `20261209135000_reset_category_learning.sql`    | With 1 and 2                                   |
| 4   | `20261209140000_hold_legacy_category_rules.sql` | Only when the new mobile app is in both stores |

Every file has its exact rollback statements in its header. Roll back in reverse order; never roll back 2 while 4 is applied (every old-app rule write would then fail). Migration 3 fails on purpose if the installed reset function differs from the repository; do not force it, compare the function first.

## Edge Functions

**Security branch alone (10):** `save-expense`, `list-expenses`, `expenses-summary`, `get-budget`, `set-budget`, `finance-update`, `process-expenses`, `twilio-whatsapp-fallback`, `update-expense`, `delete-expense` (the last two only import a changed shared module).

**Feature branch, deploy (31).** Edited directly: `analyze-expense`, `expenses-summary`, `get-budget`, `list-expenses`, `manage-user-categories`, `save-expense`, `save-income`, `save-recurring-occurrence-override`, `save-transactions-batch`, `save-wallet-transaction`, `set-budget`, `telegram-ai-bot`, `twilio-whatsapp-ai-bot`, `update-expense`, `update-transactions-batch`. Through shared modules: `bank-sync-processor`, `chat_stream`, `classify-notification-capture`, `delete-expense`, `delete-wallet`, `email-import-review-submit`, `generate-pocket-month-review`, `list-income`, `plaid-create-link-token`, `plaid-exchange-public-token`, `plaid-item-control`, `plaid-maintenance`, `plaid-sync-transactions`, `plaid-user-offboarding-cleanup`, `plaid-webhook`, `resend-inbound-webhook`.

**Feature branch, delete from the project (3):** `process-expenses`, `finance-update`, `twilio-whatsapp-fallback`. No app, Edge Function, database trigger or scheduled job calls them. The only possible caller is a Twilio webhook setting: before deleting, open the Twilio console for the WhatsApp sender and confirm its Fallback URL does not point to `twilio-whatsapp-fallback` (clear it if it does). `deploy-budgeting-functions.sh` no longer deploys them. `get-budget` and `set-budget` are kept because the assistant actions call them.

## Configuration

| Setting                                                                                    | Values              | Default                                                                        | Notes                                                         |
| ------------------------------------------------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `CATEGORY_CHOICE_RECORDING_ENABLED`                                                        | `true`              | unset (off)                                                                    | Records explicit user choices                                 |
| `CATEGORY_RESOLVER_MODE`                                                                   | `off`, `flag`, `on` | unset (off)                                                                    | `flag` reads `feature_flags` key `category_resolver` per user |
| `TWILIO_AUTH_TOKEN`                                                                        | secret              | must be set while the security branch's `twilio-whatsapp-fallback` is deployed | It now refuses unsigned requests                              |
| Internal service key (`SECRET_SUPABASE_SERVICE_ROLE_API_KEY` or `INTERNAL_SERVICE_SECRET`) | secret              | must be set while the security branch's `process-expenses` is deployed         | It calls `finance-update` with it                             |

Live on deploy regardless of switches: the security fixes; exact-code bank category mapping (existing bank rows whose category came from the old guess are corrected on their next sync unless the user edited them); `categoryHintVerified` trusted only from the internal service; the bot category guide listing names as stored; category delete removing rules that pointed at the deleted category; sanitised category names on occurrence overrides and bulk updates; the optional `categorySource` request field; token usage on classifier attempts.

## Deployment sequence

1. Deploy the security branch (10 functions) after confirming the two secrets above. Verify: a request to `list-expenses` with the anon key and another user's `userId` is refused; the app's own reads still work.
2. Merge the feature branch. Apply migrations 1, 2, 3. Deploy the 31 functions. Check the Twilio fallback URL, then delete the 3 legacy functions. Both switches stay unset: behaviour is unchanged apart from the always-on items above.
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

6. Release mobile and desktop. The backend must be deployed first: against an older backend, Yes on "Remember this category?" and rule edits are rejected and rolled back with the existing "Could not update preference" message.
7. When the new app is in both stores, apply migration 4, then set `force_update` in `app_version_config` for builds older than the new release.
8. Later: drop the client INSERT and UPDATE policies on `user_category_remaps` (no migration is included for this).

## Live evaluation (blocked locally on credentials)

Run from the backend repository with the Vertex environment set:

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

1. Edit a captured transaction's category. "Remember this category?" appears with Yes / No and one line naming the merchant and the new category in the device language. No saves only that transaction; Yes adds it under Settings → Category → Remembered categories for that Space only.
2. The next Apple Pay / notification capture from that merchant in that Space gets the remembered category; in the other Space it does not.
3. Edit and delete the remembered category; the next capture follows the change. With nothing remembered, the Remembered categories section does not appear.
4. Answer Yes in airplane mode, reconnect: the row shows Pending, then settles. Force a server rejection (delete the category on another device first): the change rolls back with "Could not update preference".
5. The AI mappings list looks as before. With an older app build, create a rule after migration 4: it does not appear in the new app and does not apply.
6. Manual entry: leaving the category untouched sends `default`; picking one sends `user`; a merchant with a remembered category pre-fills it visibly before saving.
7. Check the prompt and settings in all 15 languages without truncation, including Urdu with a Latin merchant name.

New wording for native review (written without a translator): the prompt body "{label} will be saved as {category} from now on." in all 14 non-English languages, and every string in Urdu.

## Local test results (2026-12-10)

| Suite                                   | Command                                                                                       | Result                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Backend node                            | `node --experimental-strip-types --experimental-vm-modules --test tests/*.test.mjs`           | 1190 tests: 1186 pass, 2 fail, 1 skipped, 1 todo                                                  |
| Backend `_tests` node                   | same runner on `supabase/functions/_tests/*.mjs`                                              | 335 of 335 pass                                                                                   |
| Backend Deno (174 files, one at a time) | `deno test --no-check --no-lock --allow-read --allow-env --allow-net=esm.sh,deno.land <file>` | 1358 pass, 24 fail; last run before the final legacy-endpoint removal, which touched no Deno test |
| Mobile                                  | `flutter test`                                                                                | 3765 pass, 0 fail                                                                                 |
| Desktop                                 | `bun --no-install test` (placeholder `VITE_SUPABASE_*`), `tsc --noEmit`                       | 1636 of 1638 pass; type check clean                                                               |

Every remaining failure also fails on the untouched base commit:

- Node: `tests/november-blogs.test.mjs` (missing native Rollup module locally), `tests/seo-geo-pages.test.mjs` (three pages' `updatedAt` is older than 120 days).
- Node `todo`: `tests/e2e-handler-paths.test.mjs` "an outbox replay of an older edit" (known limitation below).
- Deno, environment: `households_edge_functions_test.ts` (15, needs a running local stack), `web_financial_reads_e2e_test.ts` (5, needs the import map).
- Deno, left unchanged by decision: `currency_support_test.ts`, `plus_entitlement_test.ts`, `merchant-structured-persistence_contract_test.ts`, `shared/bot/transaction-tool.golden_test.ts`.
- Desktop: two tests that need the real `node_modules` path and a production build output.

## Rollback

| Change                      | How to undo                                                                                                        | What stays                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Resolver                    | Unset `CATEGORY_RESOLVER_MODE` or disable the flag                                                                 | Categories already saved                                                                                             |
| Recording                   | Unset `CATEGORY_CHOICE_RECORDING_ENABLED`                                                                          | Recorded rows (unused)                                                                                               |
| Feature flag cohort         | `update public.feature_flags set enabled = false where key = 'category_resolver'` (or reduce `rollout_percentage`) | Nothing else                                                                                                         |
| Migration 4 (rule hold)     | Header rollback (drops the trigger)                                                                                | Rules already held stay held: `update public.user_category_remaps set held = false where ...` to restore chosen ones |
| Migration 3 (reset cleanup) | Header rollback (restores the reset function body exactly)                                                         | Data already reset                                                                                                   |
| Migrations 1–2              | Header rollbacks, after 4                                                                                          | Pre-existing rules and remembered descriptions are untouched                                                         |
| Deleted legacy functions    | Redeploy them from `fix/save-expense-assistant-auth`                                                               | Nothing else depends on them                                                                                         |
| Forced update               | Set `force_update = false`                                                                                         | Users who already updated                                                                                            |
| Always-on fixes             | Redeploy the previous function versions                                                                            | Bank rows already corrected by a sync                                                                                |
| Mobile and desktop          | Previous store and desktop builds                                                                                  | Queued preference edits fail and roll back on an older backend                                                       |

## Known limitations and deferred items

- Concurrent edits from two devices: `update-expense` is last-write-by-arrival with no revision check (pre-existing). Evidence follows what the row finally holds.
- Real database concurrency: verified on single-connection PGlite only (every statement ordering, not simultaneous transactions). Safety rests on unique indexes with upserts and row-state guards.
- Performance: new lookups are bounded at 2 seconds and come out of wallet capture's existing 6-second budget; no further optimisation in this release.
- Assistant authentication: the assistant (`openai-conversation-id`) integration has no credential of its own; deferred to a separate task.
- Desktop recurring editor keeps its "Bills" default.
- Four pre-existing failing tests are left unchanged: `currency_support_test.ts`, `plus_entitlement_test.ts`, `merchant-structured-persistence_contract_test.ts`, `shared/bot/transaction-tool.golden_test.ts`.
- Bot edits through `update-expense` store the chat model's label after sanitising only; they never become learning data.
- The private-space flag is still taken from the request body in save paths after membership is verified.
