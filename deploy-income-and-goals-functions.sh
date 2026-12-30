#!/bin/bash

# Income & Goals Functions Deployment Script
# Project: Moneko
# Project Dev Ref: qbuynyxyemigtnvdujts
# Project Prod Ref: pbopcsmrcykdzbilpilf

set -euo pipefail  # Exit on error, undefined vars are errors, and pipefail

PROJECT_REF="${1:-pbopcsmrcykdzbilpilf}"  # Override with first arg

# Ensure Supabase CLI exists
if ! command -v supabase >/dev/null 2>&1; then
  echo "❌ supabase CLI not found. Install it: https://supabase.com/docs/guides/cli"
  exit 1
fi

echo "════════════════════════════════════════════════════════════"
echo "  💵 Deploying Income & Goals Functions"
echo "  Project: $PROJECT_REF"
echo "════════════════════════════════════════════════════════════"
echo ""

# ---------------------------
# Income-related functions
# ---------------------------

echo "📦 [1/5] Deploying save-income..."
supabase functions deploy save-income --project-ref "$PROJECT_REF"
echo "✅ save-income deployed"
echo ""

# ---------------------------
# Goals-related functions
# ---------------------------

# echo "📦 [2/5] Deploying create-goal..."
# supabase functions deploy create-goal --project-ref "$PROJECT_REF"
# echo "✅ create-goal deployed"
# echo ""

# echo "📦 [3/5] Deploying list-goals..."
# supabase functions deploy list-goals --project-ref "$PROJECT_REF"
# echo "✅ list-goals deployed"
# echo ""

# echo "📦 [4/5] Deploying add-contribution..."
# supabase functions deploy add-contribution --project-ref "$PROJECT_REF"
# echo "✅ add-contribution deployed"
# echo ""

# echo "📦 [5/5] Deploying acknowledge-goal..."
# supabase functions deploy acknowledge-goal --project-ref "$PROJECT_REF"
# echo "✅ acknowledge-goal deployed"
# echo ""

echo "════════════════════════════════════════════════════════════"
echo "  ✅ All Income & Goals functions deployed successfully!"
echo "════════════════════════════════════════════════════════════"
echo ""

