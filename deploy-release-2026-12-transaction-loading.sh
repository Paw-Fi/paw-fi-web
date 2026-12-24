#!/bin/bash

# Edge Functions of the 2026-12 transaction-loading release.
# Runbook: docs/releases/2026-12-transaction-loading-runbook.md (section 8).
#
# Run from the moneko-web repository root, on branch `production` at the
# release commit, AFTER every migration of the repository is applied (runbook
# section 7: LOCAL and REMOTE identical).
#
#   ./deploy-release-2026-12-transaction-loading.sh --prod --dry-run
#   ./deploy-release-2026-12-transaction-loading.sh --prod
#   (--dev targets the development project instead)
#
# The script deploys functions only, authenticating through the Supabase CLI's
# own login like every other deploy script of the repository; no Management
# API token is needed. Each function's verify_jwt intent is hardcoded in
# NO_VERIFY_JWT below: the CLI would otherwise reset it to true on a plain
# deploy, breaking public webhooks and internal service-to-service calls.

set -euo pipefail

DEV_PROJECT_REF="qbuynyxyemigtnvdujts"
PROD_PROJECT_REF="pbopcsmrcykdzbilpilf"

# Every function whose own code or imported shared modules the initiative
# changed: the transaction-loading release and the integration audit (closure
# audited from git; runbook appendix A4).
FUNCTIONS=(
  acknowledge-income
  analyze-expense
  archive-wallet
  bank-sync-processor
  categories
  classify-notification-capture
  confirm-recurring-occurrence
  create-wallet-transfer
  delete-expense
  delete-wallet
  delete-wallet-transfer
  email-import-review-inspect
  email-import-review-submit
  email-import-settings
  expenses-summary
  feature-flags-check
  file-import-maintenance
  generate-pocket-month-review
  get-subscription
  households-compute-splits
  households-process-notifications
  households-send-nudge
  households-send-push-notification
  list-expenses
  list-income
  list-recurring-occurrences
  list-wallets
  manage-user-categories
  plaid-create-link-token
  plaid-exchange-public-token
  plaid-item-control
  plaid-maintenance
  plaid-sync-transactions
  plaid-user-offboarding-cleanup
  plaid-webhook
  recurring-lifecycle
  resend-inbound-webhook
  restore-wallet
  save-expense
  save-income
  save-recurring-occurrence-override
  save-transactions-batch
  save-wallet
  save-wallet-transaction
  siri-assistant
  skip-recurring-occurrence
  telegram-ai-bot
  twilio-whatsapp-ai-bot
  unconfirm-recurring-occurrence
  update-expense
  update-preferred-timezone
  update-recurring-occurrence
  update-transactions-batch
  update-wallet
  update-wallet-balance
  update-wallet-transfer
  wallets-overview
)

# Functions deployed with --no-verify-jwt. Sources:
# 1. supabase/config.toml entries with verify_jwt = false.
# 2. Public provider webhooks (telegram, whatsapp, plaid, resend inbound):
#    no user JWT exists at invocation time.
# 3. Internal service/cron functions called with the internal function key
#    rather than a user JWT (deploy-bank-sync-functions.sh,
#    deploy-category-functions.sh, deploy-merchant-logo-functions.sh,
#    deploy-telegram-functions.sh; telegram-ai-bot calls its siblings through
#    resolveInternalFunctionKey, so they cannot require a user JWT).
NO_VERIFY_JWT=(
  # config.toml
  email-import-review-inspect
  email-import-review-submit
  households-process-notifications
  households-send-nudge
  households-send-push-notification
  list-wallets
  save-wallet-transaction
  # public webhooks
  telegram-ai-bot
  twilio-whatsapp-ai-bot
  plaid-webhook
  resend-inbound-webhook
  # internal service / cron
  bank-sync-processor
  plaid-maintenance
  plaid-sync-transactions
  # internal tool calls (telegram/whatsapp AI bots, batch importers)
  save-expense
  save-income
  save-transactions-batch
  update-transactions-batch
  update-expense
  delete-expense
  edge-error-digest
)

jwt_off() {
  local name="$1" entry
  for entry in "${NO_VERIFY_JWT[@]}"; do
    [[ "$entry" == "$name" ]] && return 0
  done
  return 1
}

TARGET=""
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --prod) TARGET="prod" ;;
    --dev) TARGET="dev" ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done
if [[ -z "$TARGET" ]]; then
  echo "Usage: $0 --prod|--dev [--dry-run]" >&2
  exit 2
fi
if [[ "$TARGET" == "prod" ]]; then
  PROJECT_REF="$PROD_PROJECT_REF"
else
  PROJECT_REF="$DEV_PROJECT_REF"
fi

cd "$(dirname "$0")"

# Deploy exactly what is committed.
if [[ -n "$(git status --porcelain -- supabase/functions)" ]]; then
  echo "STOP: supabase/functions has uncommitted changes; deploy only committed code." >&2
  git status --short -- supabase/functions >&2
  exit 1
fi
echo "Repository: $(git rev-parse --abbrev-ref HEAD) at $(git rev-parse --short HEAD)"
echo "Project:    $TARGET ($PROJECT_REF)"

echo
echo "Function                             deploy command"
for name in "${FUNCTIONS[@]}"; do
  if jwt_off "$name"; then
    printf '%-36s supabase functions deploy %s --project-ref %s --no-verify-jwt\n' "$name" "$name" "$PROJECT_REF"
  else
    printf '%-36s supabase functions deploy %s --project-ref %s\n' "$name" "$name" "$PROJECT_REF"
  fi
done

if [[ "$DRY_RUN" == 1 ]]; then
  echo
  echo "Dry run: nothing deployed."
  exit 0
fi

if [[ "$TARGET" == "prod" ]]; then
  echo
  read -r -p "Type 'deploy' to deploy these ${#FUNCTIONS[@]} functions to PRODUCTION: " confirm
  if [[ "$confirm" != "deploy" ]]; then
    echo "Cancelled."
    exit 1
  fi
fi

for name in "${FUNCTIONS[@]}"; do
  if jwt_off "$name"; then
    supabase functions deploy "$name" --project-ref "$PROJECT_REF" --no-verify-jwt
  else
    supabase functions deploy "$name" --project-ref "$PROJECT_REF"
  fi
  echo "deployed $name"
done
echo
echo "All ${#FUNCTIONS[@]} functions deployed. Continue with the runbook's section 9 (verification)."
any