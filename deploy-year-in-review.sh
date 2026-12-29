#!/bin/bash

# The functions of the Year in Review.
#
# Run from the moneko-web repository root, right AFTER these migrations:
#   supabase/migrations/20261231100000_year_in_review.sql
#   supabase/migrations/20261231101000_year_in_review_yearly_run.sql
#
#   ./deploy-year-in-review.sh --prod
#   (--dev targets the development project instead)
#
# Nothing becomes visible and no email leaves: both are switched on in the
# table year_review_control, step by step. The second migration says how.
#
#   year-review              the apps, with a user's session
#   year-review-worker       the schedule and operators, with the internal key
#   year-review-unsubscribe  the link in the email, with its random token
#
# All three check their caller themselves (supabase/config.toml).
# Needed secrets, already set for other functions: RESEND_API_KEY and
# INTERNAL_SERVICE_SECRET. In the Vault: supabase_url, internal_service_secret.

set -euo pipefail

case "${1:-}" in
  --prod) PROJECT_REF="pbopcsmrcykdzbilpilf" ;;
  --dev) PROJECT_REF="qbuynyxyemigtnvdujts" ;;
  *) echo "Usage: $0 --prod|--dev" >&2; exit 2 ;;
esac

cd "$(dirname "$0")"

if [[ "$1" == "--prod" ]]; then
  read -r -p "Type 'deploy' to deploy to PRODUCTION: " CONFIRM
  if [[ "$CONFIRM" != "deploy" ]]; then
    echo "Cancelled."
    exit 1
  fi
fi

# The worker first: the test switch on Dev calls it through year-review.
for NAME in year-review-worker year-review-unsubscribe year-review; do
  supabase functions deploy "$NAME" --project-ref "$PROJECT_REF" --no-verify-jwt
done
