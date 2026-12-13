#!/bin/bash

# Edge Functions of the 2026-12 transaction-loading release.
# Runbook: docs/releases/2026-12-transaction-loading-runbook.md (section 8).
#
# Run from the moneko-web repository root, on branch `production` at the
# release commit, AFTER every migration of the repository is applied (runbook
# section 7: LOCAL and REMOTE identical).
#
#   SUPABASE_ACCESS_TOKEN=... ./deploy-release-2026-12-transaction-loading.sh --prod --dry-run
#   SUPABASE_ACCESS_TOKEN=... ./deploy-release-2026-12-transaction-loading.sh --prod
#   (--dev targets the development project instead)
#
# Every function is deployed with the JWT verification it has live, read from
# the Management API, because the repository's deploy scripts disagree about
# several of them. Functions that supabase/config.toml marks `verify_jwt =
# false` must already be false live: the CLI applies config.toml, so deploying
# one that is live `true` would switch it off. The script stops in that case,
# and when a function is not deployed live at all.
#
# LIVE_VERIFY_JWT_FILE=<file> (lines "slug<TAB>true|false") replaces the
# Management API read, for testing the script without a project.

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
  chat_stream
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
  premium-dashboard-summary
  premium-export-center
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
  update_guest_session
  wallets-overview
)

# supabase/config.toml sets verify_jwt = false for these.
CONFIG_JWT_OFF=(
  email-import-review-inspect
  email-import-review-submit
  households-process-notifications
  households-send-nudge
  households-send-push-notification
  list-wallets
  save-wallet-transaction
)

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

LIVE_FILE="$(mktemp)"
trap 'rm -f "$LIVE_FILE"' EXIT
if [[ -n "${LIVE_VERIFY_JWT_FILE:-}" ]]; then
  cp "$LIVE_VERIFY_JWT_FILE" "$LIVE_FILE"
else
  if [[ -z "${SUPABASE_ACCESS_TOKEN:-}" ]]; then
    echo "STOP: set SUPABASE_ACCESS_TOKEN (a personal access token) to read live settings." >&2
    exit 1
  fi
  curl -fsS -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
    "https://api.supabase.com/v1/projects/$PROJECT_REF/functions" |
    jq -r '.[] | "\(.slug)\t\(.verify_jwt)"' >"$LIVE_FILE"
fi

live_setting() {
  awk -F '\t' -v name="$1" '$1 == name { print $2 }' "$LIVE_FILE"
}

failed=0
for name in "${FUNCTIONS[@]}"; do
  value="$(live_setting "$name")"
  if [[ "$value" != "true" && "$value" != "false" ]]; then
    echo "STOP: $name has no live JWT setting (not deployed, or unreadable: '${value}')." >&2
    failed=1
  fi
done
for name in "${CONFIG_JWT_OFF[@]}"; do
  if [[ "$(live_setting "$name")" == "true" ]]; then
    echo "STOP: $name is verify_jwt=true live but false in config.toml; deploying would turn it off. Decide first." >&2
    failed=1
  fi
done
if [[ "$failed" != 0 ]]; then
  exit 1
fi

echo
echo "Function                             live verify_jwt -> deploy command"
for name in "${FUNCTIONS[@]}"; do
  value="$(live_setting "$name")"
  if [[ "$value" == "false" ]]; then
    printf '%-36s %-5s -> supabase functions deploy %s --project-ref %s --no-verify-jwt\n' "$name" "$value" "$name" "$PROJECT_REF"
  else
    printf '%-36s %-5s -> supabase functions deploy %s --project-ref %s\n' "$name" "$value" "$name" "$PROJECT_REF"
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
  if [[ "$(live_setting "$name")" == "false" ]]; then
    supabase functions deploy "$name" --project-ref "$PROJECT_REF" --no-verify-jwt
  else
    supabase functions deploy "$name" --project-ref "$PROJECT_REF"
  fi
  echo "deployed $name"
done
echo
echo "All ${#FUNCTIONS[@]} functions deployed. Continue with the runbook's section 9 (verification)."
