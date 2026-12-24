#!/bin/bash

# Edge Functions of release 6.0.5.
#
# Run from the moneko-web repository root at the release commit, right AFTER
# every migration of the repository is applied (LOCAL and REMOTE identical):
#
#   ./deploy-release-6.0.5.sh --prod --dry-run
#   ./deploy-release-6.0.5.sh --prod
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

# Every function whose own code or imported shared modules differ from the last
# release (`git diff production` before the merge, followed through the imports).
FUNCTIONS=(
  ai-scenario-planner
  analyze-expense
  app-store-notifications
  classify-notification-capture
  confirm-recurring-occurrence
  create-checkout-session
  create-checkout-session-by-email
  create-wallet-transfer
  currency-rates
  delete-expense
  delete-wallet-transfer
  email-import-review-submit
  email-import-sender-verify
  email-import-settings
  expenses-summary
  file-import-maintenance
  generate-pocket-month-review
  get-budget
  households-accept-invite
  households-compute-splits
  households-create-invite
  households-process-invite-reminders
  households-process-notifications
  households-send-push-notification
  households-summary
  households-validate-invite
  list-expenses
  list-income
  list-wallets
  plaid-create-link-token
  plaid-exchange-public-token
  plaid-item-control
  plaid-maintenance
  plaid-sync-transactions
  process-subscription-followup-emails
  recurring-lifecycle
  resend-inbound-webhook
  reset-financial-storage-cleanup
  save-expense
  save-income
  save-transactions-batch
  save-wallet-transaction
  send-email
  send-email-raw
  set-budget
  siri-assistant
  stripe-webhook
  telegram-ai-bot
  twilio-whatsapp-ai-bot
  update-expense
  update-preferred-currency
  update-transactions-batch
  update-wallet-balance
  update-wallet-transfer
  verify-iap-purchase
  wallets-overview
)

# Functions deployed with --no-verify-jwt: Production's settings of 16 December
# 2026 and, for delete-expense, deploy-release-2026-12-transaction-loading.sh.
# Each checks its caller itself: a user's session, an internal key, a provider's
# signature or a secret link; app-store-notifications looks the purchase up at Apple.
NO_VERIFY_JWT=(
  app-store-notifications
  create-checkout-session-by-email
  delete-expense
  email-import-review-submit
  email-import-sender-verify
  households-process-notifications
  households-send-push-notification
  households-validate-invite
  list-wallets
  plaid-maintenance
  plaid-sync-transactions
  process-subscription-followup-emails
  resend-inbound-webhook
  save-expense
  save-income
  save-transactions-batch
  save-wallet-transaction
  send-email
  stripe-webhook
  telegram-ai-bot
  twilio-whatsapp-ai-bot
  update-expense
  update-transactions-batch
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
echo "All ${#FUNCTIONS[@]} functions deployed. Next: the import worker (moneko-mobile/server/file_import)."
any