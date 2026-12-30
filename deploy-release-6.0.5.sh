#!/bin/bash

# Edge Functions of release 6.0.5: every function the release needs.
#
# Run from the moneko-web repository root at the release commit, right AFTER
# every migration of the repository is applied (LOCAL and REMOTE identical):
#
#   ./deploy-release-6.0.5.sh --prod --dry-run
#   ./deploy-release-6.0.5.sh --prod
#   (--dev targets the development project instead)
#
# All 113 functions are deployed, not only the changed ones: from this release
# on every function reads the Supabase keys through shared/supabase-keys.ts,
# so every one of them is new. Left out on purpose, although they are in the
# repository: the abandoned Goals functions, associate-recurring-series,
# app-store-reviews and twilio-sms-receiver. The functions this release
# retires are removed by ./delete-retired-functions-6.0.5.sh, once the apps
# are updated.
#
# The script deploys functions only, authenticating through the Supabase CLI's
# own login like every other deploy script of the repository; no Management
# API token is needed.
#
# Gateway JWT check: supabase/config.toml states it for every function and
# NO_VERIFY_JWT repeats it here, so the setting does not depend on where the
# CLI is started. tests/release-deploy-scripts.test.mjs keeps the two equal.
# These functions check their caller themselves: a user's session, the
# internal key, a provider's signature, or a secret link or code. The new
# Supabase keys are not JWTs, so the gateway cannot check them.
#
# Order: CALLERS come last. They send only the internal key to other
# functions, so every function they call must already run without the
# gateway's check when they arrive. bank-sync-processor is deployed before
# plaid-exchange-public-token, which calls it.

set -euo pipefail

DEV_PROJECT_REF="qbuynyxyemigtnvdujts"
PROD_PROJECT_REF="pbopcsmrcykdzbilpilf"

FUNCTIONS=(
  accept-referral
  acknowledge-income
  ai-scenario-planner
  analyze-expense
  app-store-notifications
  archive-wallet
  categories
  check-user-claim
  confirm-recurring-occurrence
  create-checkout-session
  create-checkout-session-by-email
  create-portal-session
  create-wallet-transfer
  creator-notification-delivery-health
  creator-user-lookup
  currency-rates
  delete-expense
  delete-recurring-template
  delete-wallet
  delete-wallet-transfer
  edge-error-digest
  email-import-review-inspect
  email-import-sender-verify
  email-import-settings
  expense-daily-nudges
  feature-flags-check
  file-import-maintenance
  generate-pocket-month-review
  get-referral-code
  get-subscription
  get-subscription-products
  households-accept-invite
  households-compute-splits
  households-create-invite
  households-process-invite-reminders
  households-process-notifications
  households-register-device
  households-remind-member
  households-revoke-invite
  households-send-nudge
  households-send-push-notification
  households-summary
  households-validate-invite
  income-summary
  list-expenses
  list-income
  list-recurring-occurrences
  list-wallets
  manage-payment-method
  manage-user-categories
  merchant-logo-bootstrap
  merchant-resolution-worker
  merchant-user-search
  plaid-create-link-token
  plaid-item-control
  plaid-maintenance
  plaid-sync-transactions
  plaid-user-offboarding-cleanup
  plaid-webhook
  pockets-month-review-notifications
  preview-subscription-change
  process-subscription-followup-emails
  pseo-manager
  recurring-lifecycle
  recurring-read
  reset-financial-storage-cleanup
  restore-wallet
  save-expense
  save-income
  save-recurring-occurrence-override
  save-transactions-batch
  save-wallet
  save-wallet-transaction
  send-email
  send-email-raw
  siri-assistant
  sitemap-generator
  skip-recurring-occurrence
  sort-bank-payments
  stripe-user-offboarding-cleanup
  stripe-webhook
  subscription-founder-followup
  support-ticket-create
  unconfirm-recurring-occurrence
  update-expense
  update-financial-month-start-day
  update-preferred-currency
  update-preferred-language
  update-preferred-platform
  update-preferred-timezone
  update-recurring-occurrence
  update-subscription
  update-transactions-batch
  update-wallet
  update-wallet-balance
  update-wallet-capture-setting
  update-wallet-transfer
  validate-referral-code
  verify-iap-purchase
  verify-payment
  verify-telegram-binding
  verify-whatsapp-binding
  wallets-overview
  year-review-unsubscribe
  year-review-worker
)

# Functions that call other functions with the internal key. Deployed last.
CALLERS=(
  bank-sync-processor
  plaid-exchange-public-token
  classify-notification-capture
  email-import-review-submit
  resend-inbound-webhook
  telegram-ai-bot
  twilio-whatsapp-ai-bot
  year-review
)

NO_VERIFY_JWT=(
  analyze-expense
  app-store-notifications
  bank-sync-processor
  confirm-recurring-occurrence
  create-checkout-session-by-email
  create-wallet-transfer
  currency-rates
  delete-expense
  delete-recurring-template
  edge-error-digest
  email-import-review-inspect
  email-import-review-submit
  email-import-sender-verify
  expense-daily-nudges
  file-import-maintenance
  households-process-invite-reminders
  households-process-notifications
  households-send-nudge
  households-send-push-notification
  households-validate-invite
  list-recurring-occurrences
  list-wallets
  merchant-resolution-worker
  plaid-maintenance
  plaid-sync-transactions
  plaid-user-offboarding-cleanup
  plaid-webhook
  pockets-month-review-notifications
  process-subscription-followup-emails
  recurring-lifecycle
  recurring-read
  resend-inbound-webhook
  reset-financial-storage-cleanup
  save-expense
  save-income
  save-transactions-batch
  save-wallet
  save-wallet-transaction
  send-email
  skip-recurring-occurrence
  sort-bank-payments
  stripe-user-offboarding-cleanup
  stripe-webhook
  subscription-founder-followup
  telegram-ai-bot
  twilio-whatsapp-ai-bot
  unconfirm-recurring-occurrence
  update-expense
  update-preferred-language
  update-recurring-occurrence
  update-transactions-batch
  update-wallet
  validate-referral-code
  verify-payment
  wallets-overview
  year-review
  year-review-unsubscribe
  year-review-worker
)

ALL=("${FUNCTIONS[@]}" "${CALLERS[@]}")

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
if [[ -n "$(git status --porcelain -- supabase/functions supabase/config.toml)" ]]; then
  echo "STOP: supabase/functions or supabase/config.toml has uncommitted changes; deploy only committed code." >&2
  git status --short -- supabase/functions supabase/config.toml >&2
  exit 1
fi
echo "Repository: $(git rev-parse --abbrev-ref HEAD) at $(git rev-parse --short HEAD)"
echo "Project:    $TARGET ($PROJECT_REF)"

echo
echo "Function                             deploy command"
for name in "${ALL[@]}"; do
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
  read -r -p "Type 'deploy' to deploy these ${#ALL[@]} functions to PRODUCTION: " confirm
  if [[ "$confirm" != "deploy" ]]; then
    echo "Cancelled."
    exit 1
  fi
fi

for name in "${ALL[@]}"; do
  if jwt_off "$name"; then
    supabase functions deploy "$name" --project-ref "$PROJECT_REF" --no-verify-jwt
  else
    supabase functions deploy "$name" --project-ref "$PROJECT_REF"
  fi
  echo "deployed $name"
done
echo
echo "All ${#ALL[@]} functions deployed. Next: the import worker (moneko-mobile/server/file_import)."
