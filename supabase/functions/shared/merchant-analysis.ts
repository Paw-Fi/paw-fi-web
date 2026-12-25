import { searchLogoDevCandidates } from "./logo-dev-discovery.ts";
import { type LogoDevCandidate } from "./merchant-resolution.ts";
import {
  AI_ANALYSIS_EVIDENCE_CONTEXT,
  canonicalMerchantDomain,
  type InternalMerchantResolution,
  isUserConfirmedMerchantSource,
  persistCanonicalMerchant,
  readCachedLogoDevCandidates,
  resolveMerchant,
  resolveMerchantInternally,
} from "./merchant-resolver.ts";
import { selectMerchantCandidateByRegionalContext } from "./merchant-regional-selection.ts";
import type { MerchantSourceVerdict } from "./merchant-source-verification.ts";
import { blockAnalyzedMerchantIdentity } from "./merchant-auto-resolution-policy.ts";

interface CanonicalMerchantIdentity {
  id: string;
  canonical_name: string;
  domain: string;
}

export interface MerchantAnalysisContext {
  supabase: any;
  userId: string;
  logoDevSecretKey?: string;
  preferredTimezone?: string;
  autoResolveCandidates?: boolean;
}

interface MerchantAnalysisDependencies {
  discoverCandidates?: (
    merchant: string,
    secretKey: string,
  ) => Promise<LogoDevCandidate[]>;
  selectCandidate?: typeof selectMerchantCandidateByRegionalContext;
}

export interface AnalyzedMerchantIdentity {
  merchantId: string;
  merchantDomain: string | null;
  merchantStructuredName: string | null;
  merchantResolutionSource: string | null;
}

async function loadCanonicalMerchant(
  supabase: MerchantAnalysisContext["supabase"],
  merchantId: string | null,
): Promise<CanonicalMerchantIdentity | null> {
  if (!merchantId) return null;
  const { data, error } = await supabase
    .from("merchants")
    .select("id, canonical_name, domain")
    .eq("id", merchantId)
    .maybeSingle();
  if (error || !data?.id || !data?.canonical_name || !data?.domain) return null;
  return data as CanonicalMerchantIdentity;
}

export async function enrichAnalyzedMerchantItems(params: {
  items: any[];
  supabase: MerchantAnalysisContext["supabase"];
  userId: string;
  logoDevSecretKey?: string;
  preferredTimezone?: string;
  autoResolveCandidates?: boolean;
  dependencies?: MerchantAnalysisDependencies;
  sourceVerdicts?: readonly (MerchantSourceVerdict | null)[];
  /**
   * "cached" never starts an external discovery request: an item that would
   * need one is returned unchanged with MERCHANT_DISCOVERY_DEFERRED set, so
   * the caller can finish it off the critical path. Default "full".
   */
  discovery?: "full" | "cached";
  /** Internal resolutions a caller already started for these merchant texts. */
  internalLookup?: (merchant: string) => Promise<InternalMerchantLookup>;
}): Promise<any[]> {
  const cachedOnly = params.discovery === "cached";
  return await Promise.all(
    params.items.map(async (item: any, itemIndex: number) => {
      const { merchantCountry: extractedCountry, ...originalItem } = item;
      const sourceVerdict = params.sourceVerdicts?.[itemIndex];
      const sourceGated = params.sourceVerdicts !== undefined;
      const publicItem = sourceGated
        ? Object.fromEntries(
            Object.entries(originalItem).filter(
              ([field]) =>
                ![
                  "merchant_id",
                  "merchant_domain",
                  "merchant_structured_name",
                  "merchant_resolution_source",
                  "merchant_candidates",
                  "merchant_logo_url",
                  "merchant_auto_resolution_blocked",
                ].includes(field),
            ),
          )
        : originalItem;
      const blockedItem = blockAnalyzedMerchantIdentity(publicItem);
      const merchant =
        typeof item?.merchant === "string" ? item.merchant.trim() : "";
      if (
        sourceGated &&
        (sourceVerdict?.approved !== true ||
          sourceVerdict.merchant !== merchant)
      )
        return blockedItem;
      if (!merchant) return publicItem;
      const merchantCountry = sourceGated
        ? sourceVerdict?.merchantCountry
        : extractedCountry;

      try {
        const evidencedDomain = canonicalMerchantDomain(
          sourceGated
            ? sourceVerdict?.merchantUrl
            : typeof item?.merchantUrl === "string"
              ? item.merchantUrl
              : null,
        );
        // A prefetched lookup has no evidenced domain, so it is only reused
        // when this item has none either.
        const known = evidencedDomain == null && params.internalLookup
          ? await params.internalLookup(merchant).catch(() => null)
          : null;
        let key = known?.resolution ? known.descriptorKey : null;
        if (!key) {
          const { data, error: keyError } = await params.supabase.rpc(
            "merchant_resolution_descriptor_key",
            {
              p_merchant: merchant,
              p_raw_text: null,
              p_raw_text_is_merchant_descriptor: false,
            },
          );
          if (keyError || typeof data !== "string" || !data)
            return sourceGated ? blockedItem : publicItem;
          key = data;
        }
        const resolved = await resolveMerchant({
          supabase: params.supabase,
          input: {
            userId: params.userId,
            descriptorKey: key,
            evidenceContextKey: "merchant_text",
            structuredKey: key,
            merchantDomain: evidencedDomain,
            mode: "INTERACTIVE_ANALYZE",
          },
          ...(known?.resolution ? { internal: known.resolution } : {}),
          persistUnknownDomain: evidencedDomain != null,
          safeDiscoveryQuery: evidencedDomain == null ? key : null,
          beforeExternalFetch: async () => {
            const { data: allowed, error } = await params.supabase.rpc(
              "consume_merchant_search_quota",
              { p_user_id: params.userId, p_daily_limit: 20 },
            );
            if (error) throw error;
            if (allowed !== true) {
              throw new Error("MERCHANT_SEARCH_QUOTA_EXCEEDED");
            }
          },
          discover:
            !cachedOnly && evidencedDomain == null && params.logoDevSecretKey
              ? () =>
                  params.dependencies?.discoverCandidates
                    ? params.dependencies.discoverCandidates(
                        merchant,
                        params.logoDevSecretKey!,
                      )
                    : searchLogoDevCandidates(
                        merchant,
                        params.logoDevSecretKey!,
                        params.autoResolveCandidates === true ? 4_000 : 8_000,
                      )
              : undefined,
        });

        let resolution = resolved;
        if (
          cachedOnly &&
          !resolved.merchantId &&
          !resolved.suppressed &&
          evidencedDomain == null &&
          params.logoDevSecretKey
        ) {
          const cached = await readCachedLogoDevCandidates(
            params.supabase,
            key,
          );
          if (cached == null) {
            return { ...publicItem, [MERCHANT_DISCOVERY_DEFERRED]: true };
          }
          resolution = { ...resolved, candidates: cached, cacheHit: true };
        }

        let canonicalMerchant = await loadCanonicalMerchant(
          params.supabase,
          resolution.merchantId,
        );
        // Only an identity the user confirmed skips the regional check;
        // automatically recorded evidence is verified like any other.
        if (
          sourceGated &&
          canonicalMerchant &&
          !isUserConfirmedMerchantSource(resolution.source)
        ) {
          const selected = await (
            params.dependencies?.selectCandidate ??
            selectMerchantCandidateByRegionalContext
          )({
            merchant,
            candidates: [
              {
                name: canonicalMerchant.canonical_name,
                domain: canonicalMerchant.domain,
              },
            ],
            sourceEvidence: sourceVerdict?.evidence,
            merchantCountry,
            preferredTimezone: params.preferredTimezone,
            transactionCurrency:
              typeof item.currency === "string" ? item.currency : null,
          });
          if (!selected || selected.domain !== canonicalMerchant.domain)
            canonicalMerchant = null;
        }
        if (
          !canonicalMerchant &&
          !evidencedDomain &&
          resolution.candidates.length > 0 &&
          (params.autoResolveCandidates === true ||
            (resolution.candidates.length > 1 &&
              (params.preferredTimezone || merchantCountry)))
        ) {
          try {
            const selectCandidate =
              params.dependencies?.selectCandidate ??
              selectMerchantCandidateByRegionalContext;
            const selected = await selectCandidate({
              merchant,
              candidates: resolution.candidates,
              preferredTimezone: params.preferredTimezone,
              merchantCountry,
              transactionCurrency:
                typeof item?.currency === "string" ? item.currency : null,
              ...(sourceGated
                ? { sourceEvidence: sourceVerdict?.evidence }
                : {}),
              ...(params.autoResolveCandidates === true
                ? { timeoutMs: 5_000 }
                : {}),
            });
            console.log("[merchant-enrichment] candidate_selection_result", {
              itemIndex,
              candidateCount: resolution.candidates.length,
              selected: selected != null,
              selectedDomain: selected?.domain ?? null,
            });
            if (selected) {
              const { data: normalizedName, error: normalizedNameError } =
                await params.supabase.rpc(
                  "merchant_resolution_descriptor_key",
                  {
                    p_merchant: selected.name,
                    p_raw_text: null,
                    p_raw_text_is_merchant_descriptor: false,
                  },
                );
              if (
                !normalizedNameError &&
                typeof normalizedName === "string" &&
                normalizedName
              ) {
                canonicalMerchant = await persistCanonicalMerchant({
                  supabase: params.supabase,
                  canonicalName: selected.name,
                  normalizedName,
                  canonicalDomain: selected.domain,
                  verificationStatus: "automatic",
                  resolutionSource: "logo_dev_search",
                  confidence: 0.75,
                });
              } else {
                console.warn(
                  "[merchant-enrichment] candidate_normalization_failed",
                  {
                    itemIndex,
                    selectedDomain: selected.domain,
                    hasNormalizedName:
                      typeof normalizedName === "string" &&
                      normalizedName.length > 0,
                    hasError: Boolean(normalizedNameError),
                  },
                );
              }
            }
          } catch (error) {
            console.warn(
              "[merchant-resolution] AI candidate selection failed",
              {
                errorName: error instanceof Error ? error.name : "UnknownError",
                errorCode:
                  typeof (error as { code?: unknown })?.code === "string"
                    ? (error as { code: string }).code
                    : null,
              },
            );
          }
        }

        console.log(
          "[merchant-resolution]",
          JSON.stringify({
            outcome: resolution.suppressed
              ? "suppressed"
              : resolution.merchantId
                ? "internal_hit"
                : canonicalMerchant
                  ? "ai_selected"
                  : resolution.cacheHit
                    ? "cache_hit"
                    : resolution.candidates.length
                      ? "candidate_ambiguous"
                      : "unresolved",
            mode: "INTERACTIVE_ANALYZE",
            candidateCount: resolution.candidates.length,
          }),
        );

        return {
          ...publicItem,
          ...(sourceGated && !canonicalMerchant
            ? { merchant_auto_resolution_blocked: true }
            : {}),
          ...(canonicalMerchant
            ? {
                merchant_id: canonicalMerchant.id,
                merchant_domain: canonicalMerchant.domain,
                merchant_structured_name: canonicalMerchant.canonical_name,
                merchant_resolution_source: resolution.merchantId
                  ? resolution.source
                  : params.autoResolveCandidates === true
                    ? "headless_ai_candidate"
                    : "timezone_regional_ai",
              }
            : !sourceGated && resolution.merchantId
              ? { merchant_id: resolution.merchantId }
              : {}),
          ...(!canonicalMerchant && resolution.candidates.length
            ? { merchant_candidates: resolution.candidates }
            : {}),
        };
      } catch (error) {
        if (!sourceGated) throw error;
        return blockedItem;
      }
    }),
  );
}

/**
 * Resolves one already-extracted semantic merchant through the exact same
 * internal, evidenced-domain, and Logo.dev pipeline used by Analyze Expense.
 * Input-specific parsers should converge here after they have identified the
 * merchant; this helper deliberately does not reinterpret raw notification or
 * statement text.
 */
export async function resolveAnalyzedMerchantIdentity(params: {
  merchant: string;
  currency?: string | null;
  merchantUrl?: string | null;
  merchantCountry?: string | null;
  supabase: MerchantAnalysisContext["supabase"];
  userId: string;
  logoDevSecretKey?: string;
  preferredTimezone?: string;
  dependencies?: MerchantAnalysisDependencies;
}): Promise<AnalyzedMerchantIdentity | null> {
  const merchant = params.merchant.trim();
  if (!merchant) return null;

  const [enriched] = await enrichAnalyzedMerchantItems({
    items: [
      {
        merchant,
        ...(params.currency ? { currency: params.currency } : {}),
        ...(params.merchantUrl ? { merchantUrl: params.merchantUrl } : {}),
        ...(params.merchantCountry
          ? { merchantCountry: params.merchantCountry }
          : {}),
      },
    ],
    supabase: params.supabase,
    userId: params.userId,
    logoDevSecretKey: params.logoDevSecretKey,
    preferredTimezone: params.preferredTimezone,
    autoResolveCandidates: true,
    dependencies: params.dependencies,
  });
  const merchantId =
    typeof enriched?.merchant_id === "string"
      ? enriched.merchant_id.trim()
      : "";
  if (!merchantId) return null;

  return {
    merchantId,
    merchantDomain:
      typeof enriched.merchant_domain === "string"
        ? enriched.merchant_domain.trim() || null
        : null,
    merchantStructuredName:
      typeof enriched.merchant_structured_name === "string"
        ? enriched.merchant_structured_name.trim() || null
        : null,
    merchantResolutionSource:
      typeof enriched.merchant_resolution_source === "string"
        ? enriched.merchant_resolution_source.trim() || null
        : null,
  };
}

/** Marks an item whose identity needs an external discovery request. */
export const MERCHANT_DISCOVERY_DEFERRED = "merchant_discovery_deferred";

export interface InternalMerchantLookup {
  descriptorKey: string | null;
  resolution: InternalMerchantResolution | null;
}

/**
 * What is already known internally for one merchant text: the user's own
 * corrections and suppressions, trusted aliases and earlier automatic
 * evidence. Reads only: no discovery, no model call and no writes, so it can
 * run before a proposal is approved.
 */
export async function lookupInternalMerchantIdentity(params: {
  supabase: MerchantAnalysisContext["supabase"];
  userId: string;
  merchant: string;
}): Promise<InternalMerchantLookup> {
  const { data: key, error } = await params.supabase.rpc(
    "merchant_resolution_descriptor_key",
    {
      p_merchant: params.merchant,
      p_raw_text: null,
      p_raw_text_is_merchant_descriptor: false,
    },
  );
  if (error) throw error;
  if (typeof key !== "string" || !key) {
    return { descriptorKey: null, resolution: null };
  }
  return {
    descriptorKey: key,
    resolution: await resolveMerchantInternally(params.supabase, {
      userId: params.userId,
      descriptorKey: key,
      evidenceContextKey: "merchant_text",
      structuredKey: key,
      merchantDomain: null,
      mode: "INTERNAL_ONLY",
    }),
  };
}

/**
 * Records an identity inferred by analysis as automatic evidence for this
 * user and merchant text. It lives in its own evidence context, so it can
 * never replace, outrank or be mistaken for a user correction or
 * suppression; the resolver reads it only as its lowest tier.
 */
export async function recordAnalyzedMerchantEvidence(params: {
  supabase: MerchantAnalysisContext["supabase"];
  userId: string;
  descriptorKey: string;
  merchantId: string;
}): Promise<void> {
  const { error } = await params.supabase
    .from("merchant_user_overrides")
    .upsert({
      user_id: params.userId,
      merchant_id: params.merchantId,
      normalized_pattern: params.descriptorKey,
      evidence_context_key: AI_ANALYSIS_EVIDENCE_CONTEXT,
      evidence_type: "automatic_ai_analysis",
      action: "map",
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,normalized_pattern,evidence_context_key" });
  if (error) throw error;
}

/**
 * Gives a saved transaction the identity that was not known yet when it was
 * saved with an abstention. Only while the transaction is as it was saved: one
 * whose merchant was edited, that has an identity by now or that was deleted
 * stays as it is. The database lifts the abstention together with this change.
 */
export async function addIdentityToSavedTransaction(params: {
  supabase: MerchantAnalysisContext["supabase"];
  userId: string;
  transactionId: string;
  /** The merchant text the transaction was stored with. */
  merchant: string;
  merchantId: string;
  structuredName: string;
}): Promise<void> {
  const { error } = await params.supabase
    .from("expenses")
    .update({
      merchant_id: params.merchantId,
      merchant_structured_name: params.structuredName,
      updated_at: new Date().toISOString(),
    })
    .eq("id", params.transactionId)
    .eq("user_id", params.userId)
    .eq("merchant", params.merchant)
    .eq("user_overrides->>merchant_auto_resolution_blocked", "true")
    .is("merchant_id", null)
    .is("deleted_at", null);
  if (error) throw error;
}

/**
 * Applies a finished background analysis to this user's own saved rows for
 * the same merchant text. Ownership is part of the job query itself, so
 * another user's jobs for a popular merchant are never read or counted.
 * "resolved" makes rows the worker already left unresolved claimable again
 * (it then finds the automatic evidence); "abstained" stops the worker from
 * assigning an identity the analysis declined, as a per-row block does. The
 * worker still only fills an empty identity and honours suppressions.
 */
export async function settleDeferredMerchantJobs(params: {
  supabase: MerchantAnalysisContext["supabase"];
  userId: string;
  descriptorKey: string;
  since: string;
  outcome: "resolved" | "abstained";
}): Promise<number> {
  const { data: jobs, error } = await params.supabase
    .from("merchant_resolution_jobs")
    .select("transaction_id, expenses!inner(user_id, merchant_id, deleted_at)")
    .eq("descriptor_key", params.descriptorKey)
    .eq("evidence_context_key", "merchant_text")
    .in(
      "status",
      params.outcome === "resolved" ? ["unresolved"] : ["pending", "unresolved"],
    )
    .gte("created_at", params.since)
    .eq("expenses.user_id", params.userId)
    .is("expenses.merchant_id", null)
    .is("expenses.deleted_at", null)
    .limit(100);
  if (error) throw error;
  const ids = (jobs ?? []).map((job: { transaction_id: string }) =>
    job.transaction_id
  );
  if (!ids.length) return 0;
  const now = new Date().toISOString();
  const update = params.supabase
    .from("merchant_resolution_jobs")
    .update(
      params.outcome === "resolved"
        ? { next_attempt_at: now, updated_at: now }
        : {
          status: "unresolved",
          next_attempt_at: null,
          last_error: "analysis_abstained",
          processed_at: now,
          updated_at: now,
        },
    )
    .in("transaction_id", ids)
    .eq("descriptor_key", params.descriptorKey);
  const { error: updateError } = await (params.outcome === "resolved"
    ? update.eq("status", "unresolved")
    : update.in("status", ["pending", "unresolved"]));
  if (updateError) throw updateError;
  return ids.length;
}
