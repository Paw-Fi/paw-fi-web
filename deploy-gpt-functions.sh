#!/bin/bash

# GPT Functions Deployment Script
# Project: Moneko
# Project Dev Ref: qbuynyxyemigtnvdujts
# Project Prod Ref: pbopcsmrcykdzbilpilf

set -e  # Exit on any error

PROJECT_REF="${1:-qbuynyxyemigtnvdujts}"  # Can override with arg

echo "════════════════════════════════════════════════════════════"
echo "  🤖 Deploying GPT Functions"
echo "  Project: $PROJECT_REF"
echo "════════════════════════════════════════════════════════════"
echo ""

echo "📦 [1/5] Deploying analyze-expense function..."
supabase functions deploy analyze-expense --project-ref $PROJECT_REF
echo "✅ analyze-expense deployed"
echo ""

echo "📦 [2/5] Deploying list-expenses function..."
supabase functions deploy list-expenses --project-ref $PROJECT_REF
echo "✅ list-expenses deployed"
echo ""

echo "📦 [3/5] Deploying save-expense function..."
supabase functions deploy save-expense --project-ref $PROJECT_REF
echo "✅ save-expense deployed"
echo ""

echo "📦 [4/5] Deploying delete-expense function..."
supabase functions deploy delete-expense --project-ref $PROJECT_REF
echo "✅ delete-expense deployed"
echo ""

echo "📦 [5/5] Deploying update-expense function..."
supabase functions deploy update-expense --project-ref $PROJECT_REF
echo "✅ update-expense deployed"
echo ""

echo "════════════════════════════════════════════════════════════"
echo "  ✅ All GPT functions deployed successfully!"
echo "════════════════════════════════════════════════════════════"
echo ""