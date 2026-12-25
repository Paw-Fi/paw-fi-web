#!/bin/bash

# Removes the Edge Functions that release 6.0.5 (24) and the release after it
# (9) retire.
#
# Run it last: after the migrations, after ./deploy-release.sh, and after the
# website and the apps are updated (an old app or page may still call one of
# them until then).
#
#   ./delete-retired-functions-6.0.5.sh --prod --dry-run
#   ./delete-retired-functions-6.0.5.sh --prod
#   (--dev targets the development project instead)
#
# Only the functions named in RETIRED are touched. The script first reads
# which of them are still deployed, shows the list, and asks once. A function
# that is already gone is skipped. A deleted function cannot be brought back
# by this script: for one that is still in the repository's history, check
# out that commit and deploy it again.
#
# twilio-whatsapp-webhook gets a question of its own: Twilio sends every
# WhatsApp message to the address set for a number or for the sandbox. If one
# of them still points to this function, its messages are lost once the
# function is gone. Look in the Twilio console first (Messaging > Senders >
# WhatsApp senders, and Messaging > Try it out > WhatsApp sandbox settings):
# every address must end in /functions/v1/twilio-whatsapp-ai-bot.

set -euo pipefail

DEV_PROJECT_REF="qbuynyxyemigtnvdujts"
PROD_PROJECT_REF="pbopcsmrcykdzbilpilf"

RETIRED=(
  finance-update
  process-expenses
  twilio-whatsapp-fallback
  twilio-whatsapp-webhook
  initiate-whatsapp-binding
  get-budget
  set-budget
  expenses-summary
  goal-tracker-ai
  goal-insights-generator
  goal-milestone-manager
  goal-progress-tracker
  goal-timeline-manager
  chat_stream
  chat_sessions
  chat_messages
  dashboard-views
  dashboard-templates
  early-access
  newsletter-subscription
  predict-user-responses
  store-course-from-ai
  unlock-next-lesson
  update_guest_session
  # After 6.0.5: no app from 6.0.1 on calls them.
  acknowledge-income
  check-user-claim
  feature-flags-check
  households-compute-splits
  households-send-nudge
  income-summary
  list-expenses
  list-income
  merchant-logo-bootstrap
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

echo "Project: $TARGET ($PROJECT_REF)"

# What is deployed now. Reading only; nothing is changed here.
if ! listing="$(supabase functions list --project-ref "$PROJECT_REF")"; then
  echo "STOP: could not read the deployed functions; nothing was deleted." >&2
  exit 1
fi
# Every name in the listing as a word of its own, whatever the layout.
words="$(printf '%s\n' "$listing" | tr -c 'A-Za-z0-9_\n-' ' ')"
if ! printf '%s\n' "$words" | awk '{ for (i = 1; i <= NF; i++) if ($i == "send-email") found = 1 } END { exit !found }'; then
  echo "STOP: the listing does not look like this project's functions (send-email is missing); nothing was deleted." >&2
  exit 1
fi
is_deployed() {
  printf '%s\n' "$words" | awk -v name="$1" '{ for (i = 1; i <= NF; i++) if ($i == name) found = 1 } END { exit !found }'
}

PRESENT=()
echo
echo "Function                             state"
for name in "${RETIRED[@]}"; do
  if is_deployed "$name"; then
    PRESENT+=("$name")
    printf '%-36s deployed: will be deleted\n' "$name"
  else
    printf '%-36s already gone: skipped\n' "$name"
  fi
done

if [[ "${#PRESENT[@]}" == 0 ]]; then
  echo
  echo "Nothing to delete."
  exit 0
fi

if [[ "$DRY_RUN" == 1 ]]; then
  echo
  echo "Dry run: nothing deleted."
  exit 0
fi

echo
read -r -p "Type 'delete' to delete these ${#PRESENT[@]} functions from $TARGET ($PROJECT_REF): " confirm
if [[ "$confirm" != "delete" ]]; then
  echo "Cancelled."
  exit 1
fi

KEEP_TWILIO=0
for name in "${PRESENT[@]}"; do
  if [[ "$name" == "twilio-whatsapp-webhook" ]]; then
    echo
    echo "twilio-whatsapp-webhook: a Twilio number or the WhatsApp sandbox that still"
    echo "sends to this function loses its messages once it is deleted."
    read -r -p "Type 'no twilio number' if none points to it; anything else keeps the function: " twilio
    if [[ "$twilio" != "no twilio number" ]]; then
      KEEP_TWILIO=1
    fi
  fi
done

deleted=0
for name in "${PRESENT[@]}"; do
  if [[ "$name" == "twilio-whatsapp-webhook" && "$KEEP_TWILIO" == 1 ]]; then
    echo "kept twilio-whatsapp-webhook"
    continue
  fi
  supabase functions delete "$name" --project-ref "$PROJECT_REF"
  echo "deleted $name"
  deleted=$((deleted + 1))
done
echo
echo "$deleted functions deleted."
