/// <reference lib="deno.ns" />
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";
import Stripe from "https://esm.sh/stripe@13.10.0";
import {
  Environment,
  type JWSTransactionDecodedPayload,
} from "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  ensureAppStoreOwnership,
  getAppStoreOwnershipBinding,
  hasAppStoreOwnershipConflict,
  normalizeAppStoreInAppOwnershipType,
  shouldEnforceAppStoreOwnershipBinding,
  shouldUseAppStoreOwnershipBindingForNotificationResolution,
} from "../shared/iap-ownership.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import {
  AppStoreApiError,
  findAppStoreSubscriptionStatusWithEnvironmentFallback,
  findAppStoreTransactionWithEnvironmentFallback,
  getValidatedAppStorePrivateKey as getValidatedSharedAppStorePrivateKey,
  isAppStoreServerApiConfigured as isSharedAppStoreServerApiConfigured,
  matchesVerifiedAppStoreTransaction,
} from "../shared/app-store-api.ts";
import { resolveAppStoreSubscriptionLifecycle } from "../shared/app-store-subscription-state.ts";
import {
  isEarlyCommitmentTermination,
  resolveAnnualCommitmentSnapshot,
} from "../shared/subscription-commitment.ts";
import { decideSubscriptionEntitlementMutation } from "../shared/subscription-entitlement-policy.ts";
import { isSystemGrantedTrial } from "../shared/system-granted-trial.ts";
import {
  type AppStoreCandidateUserSource,
  shouldReportMissingCandidateUser,
} from "../shared/app-store-user-resolution.ts";

type AppStoreEnvironment = "sandbox" | "production";

interface AppStoreNotificationDecodedPayload {
  notificationType?: string;
  subtype?: string;
  data?: {
    signedTransactionInfo?: string;
    environment?: string;
    bundleId?: string;
  };
}

const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const appStoreBundleId = Deno.env.get("APPLE_BUNDLE_ID") || "";
const appStoreAppId = Deno.env.get("APPLE_APP_ID") || "";
const appStoreIssuerId = Deno.env.get("APPLE_APP_STORE_ISSUER_ID") || "";
const appStoreKeyId = Deno.env.get("APPLE_APP_STORE_KEY_ID") || "";
const appStorePrivateKeyRaw = Deno.env.get("APPLE_APP_STORE_PRIVATE_KEY") || "";
const stripeSecretKey = Deno.env.get("STRIPE_SECRET_KEY") || "";
const appStoreNotificationsRuntimeRevision = "2026-03-26-webcrypto-manual-v2";
const appStoreAuthStrategy = "webcrypto_manual_es256";

if (!supabaseUrl || !supabaseServiceRoleKey) {
  throw new Error("Missing required SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
}

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

const stripe = stripeSecretKey
  ? new Stripe(stripeSecretKey, {
    httpClient: Stripe.createFetchHttpClient(),
  })
  : null;

function readBooleanEnv(name: string, defaultValue: boolean): boolean {
  const raw = Deno.env.get(name);
  if (!raw) return defaultValue;
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

const iapOwnershipBindingEnabled = readBooleanEnv(
  "IAP_OWNERSHIP_BINDING_ENABLED",
  true,
);
const iapOwnershipLegacyFallbackEnabled = readBooleanEnv(
  "IAP_OWNERSHIP_LEGACY_FALLBACK_ENABLED",
  true,
);

const appStoreApiConfig = {
  issuerId: appStoreIssuerId,
  keyId: appStoreKeyId,
  bundleId: appStoreBundleId,
  privateKey: appStorePrivateKeyRaw,
};

function normalizePrivateKey(value: string): string {
  if (!value) return "";

  let normalized = value.trim();

  if (
    (normalized.startsWith('"') && normalized.endsWith('"')) ||
    (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1);
  }

  normalized = normalized
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\n/g, "\n")
    .replace(/\r/g, "")
    .trim();

  const compactValue = normalized.replace(/\s+/g, "");

  if (!normalized.includes("-----BEGIN") && compactValue.length > 0) {
    const decodeCandidates = [
      normalized,
      compactValue,
      compactValue.replace(/-/g, "+").replace(/_/g, "/"),
    ];

    for (const candidate of decodeCandidates) {
      try {
        const decoded = atob(candidate);
        if (decoded.includes("-----BEGIN") && decoded.includes("PRIVATE KEY")) {
          normalized = decoded.trim();
          break;
        }
      } catch {
        // Try next candidate.
      }
    }
  }

  if (normalized.includes("-----BEGIN") && normalized.includes("-----END")) {
    normalized = normalized.replace(/\r/g, "");

    const beginMarker = normalized.includes("-----BEGIN PRIVATE KEY-----")
      ? "-----BEGIN PRIVATE KEY-----"
      : normalized.includes("-----BEGIN EC PRIVATE KEY-----")
      ? "-----BEGIN EC PRIVATE KEY-----"
      : null;

    const endMarker = normalized.includes("-----END PRIVATE KEY-----")
      ? "-----END PRIVATE KEY-----"
      : normalized.includes("-----END EC PRIVATE KEY-----")
      ? "-----END EC PRIVATE KEY-----"
      : null;

    if (beginMarker && endMarker) {
      const beginIndex = normalized.indexOf(beginMarker);
      const endIndex = normalized.indexOf(endMarker);
      const bodyStart = beginIndex + beginMarker.length;
      const bodyRaw = normalized.slice(bodyStart, endIndex).replace(/\s+/g, "");
      const bodyLines = bodyRaw.match(/.{1,64}/g)?.join("\n") ?? "";
      normalized = `${beginMarker}\n${bodyLines}\n${endMarker}`.trim();
    }
  }

  return normalized;
}

function summarizePrivateKeyMaterial(
  raw: string,
  normalized: string,
): Record<string, unknown> {
  return {
    rawLength: raw.length,
    normalizedLength: normalized.length,
    rawHasBegin: raw.includes("-----BEGIN"),
    rawHasEnd: raw.includes("-----END"),
    normalizedHasBegin: normalized.includes("-----BEGIN"),
    normalizedHasEnd: normalized.includes("-----END"),
    normalizedHasPrivateKeyMarker: normalized.includes("PRIVATE KEY"),
    rawHasEscapedNewline: raw.includes("\\n"),
    normalizedLineCount: normalized.length > 0
      ? normalized.split("\n").length
      : 0,
  };
}

// Errors reported where they occurred; the request-level catch answers 500
// (Apple redelivers) without reporting them a second time.
const reportedAppStoreErrors = new WeakSet<object>();

function markAppStoreErrorReported<T>(error: T): T {
  if (error !== null && typeof error === "object") {
    reportedAppStoreErrors.add(error);
  }
  return error;
}

function wasAppStoreErrorReported(error: unknown): boolean {
  return error !== null && typeof error === "object" &&
    reportedAppStoreErrors.has(error);
}

function getAppStoreDiagnosticsContext(
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    runtimeRevision: appStoreNotificationsRuntimeRevision,
    authStrategy: appStoreAuthStrategy,
    ...extra,
  };
}

function getValidatedApplePrivateKey(): string {
  return getValidatedSharedAppStorePrivateKey(appStorePrivateKeyRaw);
}

function isAppleServerApiConfigured(): boolean {
  return (
    Boolean(appStoreAppId) &&
    isSharedAppStoreServerApiConfigured(appStoreApiConfig)
  );
}

function base64UrlDecode(input: string): string {
  let base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = base64.length % 4;
  if (padding) {
    base64 += "=".repeat(4 - padding);
  }
  return atob(base64);
}

function decodeJwsPayload<T>(jws: string): T {
  const parts = jws.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid JWS format: expected 3 parts");
  }

  const payloadJson = base64UrlDecode(parts[1]);
  return JSON.parse(payloadJson) as T;
}

function toAppStoreEnvironmentLabel(value: string | null): AppStoreEnvironment {
  return value?.toLowerCase() === "sandbox" ? "sandbox" : "production";
}

function toAppleEnvironment(value: string | null): Environment {
  return value?.toLowerCase() === "sandbox"
    ? Environment.SANDBOX
    : Environment.PRODUCTION;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function appStoreSubscriptionStatusMatchesProduct(
  subscriptionStatus: {
    transaction?: { productId?: string } | null;
    renewalInfo?: {
      productId?: string;
      autoRenewProductId?: string;
    } | null;
  },
  storeProductId: string,
): boolean {
  return [
    asString(subscriptionStatus.transaction?.productId),
    asString(subscriptionStatus.renewalInfo?.productId),
    asString(subscriptionStatus.renewalInfo?.autoRenewProductId),
  ].includes(storeProductId);
}

function asIsoMillis(value: string | null): string | null {
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const date = new Date(n);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function asIsoMillisUnknown(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    return asIsoMillis(value);
  }
  return null;
}

function isUuid(value: string): boolean {
  return /^[0-9a-fA-F-]{36}$/.test(value);
}

function deriveStatus(transaction: JWSTransactionDecodedPayload): string {
  if (transaction.revocationDate) {
    return "canceled";
  }

  if (transaction.expiresDate) {
    const expiresMs = Number(transaction.expiresDate);
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
      return "canceled";
    }
  }

  return "active";
}

function deriveLifecycleStatus(
  transaction: JWSTransactionDecodedPayload,
): "active" | "trialing" | "canceled" {
  const baseStatus = deriveStatus(transaction);
  if (baseStatus === "canceled") return "canceled";

  const offerDiscountType = typeof transaction.offerDiscountType === "string"
    ? transaction.offerDiscountType.toUpperCase()
    : "";
  const offerIdentifier =
    asString(transaction.offerIdentifier)?.toLowerCase() ?? "";
  const offerType = Number(transaction.offerType);
  const isTrialLike = offerDiscountType === "FREE_TRIAL" ||
    (offerType === 1 && offerIdentifier.includes("trial"));

  return isTrialLike ? "trialing" : "active";
}

function isFreeTrialTransaction(
  transaction: Pick<
    JWSTransactionDecodedPayload,
    "offerDiscountType" | "offerType" | "offerIdentifier"
  >,
): boolean {
  const offerDiscountType = typeof transaction.offerDiscountType === "string"
    ? transaction.offerDiscountType.toUpperCase()
    : "";
  const offerIdentifier =
    asString(transaction.offerIdentifier)?.toLowerCase() ?? "";
  const offerType = Number(transaction.offerType);

  return (
    offerDiscountType === "FREE_TRIAL" ||
    (offerType === 1 && offerIdentifier.includes("trial"))
  );
}

function toStoredAppStoreEnvironment(value: AppStoreEnvironment): string {
  return value === "sandbox" ? "Sandbox" : "Production";
}

function resolveAppStoreCommitmentTerms(
  transaction: JWSTransactionDecodedPayload,
): { months: 12; end: string } | null {
  const transactionRecord = transaction as Record<string, unknown>;
  const billingPlanType = String(
    transactionRecord.billingPlanType ?? "",
  ).toUpperCase();
  const commitmentInfo = transactionRecord.commitmentInfo as
    | Record<string, unknown>
    | null
    | undefined;
  const commitmentExpiresDate = Number(commitmentInfo?.commitmentExpiresDate);
  if (
    billingPlanType !== "MONTHLY" ||
    Number(commitmentInfo?.totalBillingPeriods) !== 12 ||
    !Number.isFinite(commitmentExpiresDate)
  ) {
    return null;
  }

  const end = new Date(commitmentExpiresDate);
  if (Number.isNaN(end.getTime())) return null;
  return { months: 12, end: end.toISOString() };
}

function looksLikeStripeSubscriptionId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("sub_");
}

async function authUserExists(userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("users")
    .select("id")
    .eq("id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Failed to verify auth user existence: ${error.message ?? String(error)}`,
    );
  }

  return Boolean(data?.id);
}

async function resolveVerifiedUserId(params: {
  candidateUserId: string | null;
  candidateSource: AppStoreCandidateUserSource;
  originalTransactionId: string;
  transactionId: string | null;
  environment: AppStoreEnvironment;
}): Promise<string | null> {
  if (!params.candidateUserId) return null;

  try {
    const exists = await authUserExists(params.candidateUserId);
    if (exists) {
      return params.candidateUserId;
    }

    const context = getAppStoreDiagnosticsContext({
      phase: "candidate_user_not_found",
      targetUserId: params.candidateUserId,
      candidateUserSource: params.candidateSource,
      originalTransactionId: params.originalTransactionId,
      transactionId: params.transactionId,
      environment: params.environment,
    });

    if (shouldReportMissingCandidateUser(params.candidateSource)) {
      reportEdgeFunctionErrorInBackground({
        functionName: "app-store-notifications",
        error: new Error(
          "Candidate App Store user does not exist in public.users",
        ),
        context,
      });
    } else {
      console.warn(
        "Ignoring App Store notification candidate for deleted app account",
        context,
      );
    }
    return null;
  } catch (error) {
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error,
      context: getAppStoreDiagnosticsContext({
        phase: "verify_candidate_user",
        targetUserId: params.candidateUserId,
        candidateUserSource: params.candidateSource,
        originalTransactionId: params.originalTransactionId,
        transactionId: params.transactionId,
        environment: params.environment,
      }),
    });
    throw markAppStoreErrorReported(error);
  }
}

async function cancelStripeSubscriptionIfPresent(
  userId: string,
): Promise<void> {
  if (!stripe) return;

  const { data: existing, error: existingError } = await supabase
    .from("subscriptions")
    .select("provider, stripe_subscription_id")
    .eq("user_id", userId)
    .maybeSingle();

  if (existingError) {
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error: existingError,
      context: {
        phase: "load_existing_subscription_for_stripe_cancel",
        userId,
      },
    });
    return;
  }

  const provider = typeof existing?.provider === "string"
    ? existing.provider
    : null;
  const stripeSubscriptionId = existing?.stripe_subscription_id;

  const shouldCancelStripe = provider === "stripe" ||
    (provider == null && looksLikeStripeSubscriptionId(stripeSubscriptionId));

  if (!shouldCancelStripe) return;
  if (!looksLikeStripeSubscriptionId(stripeSubscriptionId)) return;

  try {
    await stripe.subscriptions.cancel(stripeSubscriptionId, { prorate: false });
  } catch (error) {
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error,
      context: {
        phase: "cancel_stripe_subscription_if_present",
        userId,
        stripeSubscriptionId,
      },
    });
    const msg = error instanceof Error ? error.message : String(error);
    console.error(
      "Warning: failed to cancel Stripe subscription during App Store update",
      {
        userId,
        stripeSubscriptionId,
        error: msg,
      },
    );
  }
}

interface ResolvedNotificationUser {
  userId: string | null;
  userIdSource:
    | "ownership_binding"
    | "app_account_token"
    | "legacy_subscription"
    | null;
  hasLegacyOwnershipConflict: boolean;
}

async function enqueuePendingNotification(params: {
  originalTransactionId: string;
  transactionId: string | null;
  storeProductId: string | null;
  environment: AppStoreEnvironment;
  appAccountToken: string | null;
  userIdSource:
    | "ownership_binding"
    | "app_account_token"
    | "legacy_subscription"
    | null;
  lastError: string;
}): Promise<void> {
  const payload = {
    provider: "app_store",
    original_transaction_id: params.originalTransactionId,
    transaction_id: params.transactionId,
    store_product_id: params.storeProductId,
    notification_environment: toStoredAppStoreEnvironment(params.environment),
    candidate_app_account_token: params.appAccountToken,
    user_id_source: params.userIdSource,
    pending_attempts: 1,
    first_seen_at: new Date().toISOString(),
    last_seen_at: new Date().toISOString(),
    last_error: params.lastError,
    updated_at: new Date().toISOString(),
  };

  const { error } = await supabase
    .from("app_store_notification_backlog")
    .upsert(payload, {
      onConflict: "provider,original_transaction_id,transaction_key",
    });

  if (error) {
    throw new Error(
      `Failed to queue pending App Store notification: ${
        error.message ?? error.code ?? String(error)
      }`,
    );
  }
}

async function resolveNotificationUser(params: {
  originalTransactionId: string;
  transactionId: string | null;
  appAccountToken: string | null;
  environment: AppStoreEnvironment;
  inAppOwnershipType: "FAMILY_SHARED" | "PURCHASED" | null;
}): Promise<ResolvedNotificationUser> {
  let userId: string | null = null;
  let userIdSource:
    | "ownership_binding"
    | "app_account_token"
    | "legacy_subscription"
    | null = null;
  let hasLegacyOwnershipConflict = false;

  const canUseOwnershipBinding =
    shouldUseAppStoreOwnershipBindingForNotificationResolution(
      params.inAppOwnershipType,
    );

  if (iapOwnershipBindingEnabled && canUseOwnershipBinding) {
    const existingBinding = await getAppStoreOwnershipBinding({
      supabase,
      originalTransactionId: params.originalTransactionId,
    });
    const verifiedBindingUserId = await resolveVerifiedUserId({
      candidateUserId: existingBinding?.user_id ?? null,
      candidateSource: "ownership_binding",
      originalTransactionId: params.originalTransactionId,
      transactionId: params.transactionId,
      environment: params.environment,
    });
    userId = verifiedBindingUserId;
    if (verifiedBindingUserId) {
      userIdSource = "ownership_binding";
    }

    if (userId == null) {
      hasLegacyOwnershipConflict = await hasAppStoreOwnershipConflict({
        supabase,
        originalTransactionId: params.originalTransactionId,
      });
    }
  }

  if (!userId && params.appAccountToken && isUuid(params.appAccountToken)) {
    userId = await resolveVerifiedUserId({
      candidateUserId: params.appAccountToken,
      candidateSource: "app_account_token",
      originalTransactionId: params.originalTransactionId,
      transactionId: params.transactionId,
      environment: params.environment,
    });
    if (userId) {
      userIdSource = "app_account_token";
    }
  }

  if (!userId && iapOwnershipLegacyFallbackEnabled && canUseOwnershipBinding) {
    const orFilters = [
      `app_store_original_transaction_id.eq.${params.originalTransactionId}`,
    ];
    if (params.transactionId) {
      orFilters.push(`app_store_transaction_id.eq.${params.transactionId}`);
    }

    const { data: existingSub, error: existingSubError } = await supabase
      .from("subscriptions")
      .select("user_id")
      .or(orFilters.join(","))
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingSubError) {
      throw Object.assign(existingSubError, {
        phase: "load_legacy_subscription_mapping",
      });
    }

    userId = await resolveVerifiedUserId({
      candidateUserId: asString(existingSub?.user_id),
      candidateSource: "legacy_subscription",
      originalTransactionId: params.originalTransactionId,
      transactionId: params.transactionId,
      environment: params.environment,
    });
    if (userId) {
      userIdSource = "legacy_subscription";
    }
  }

  return {
    userId,
    userIdSource,
    hasLegacyOwnershipConflict,
  };
}

async function resolveNotificationUserWithRetry(params: {
  originalTransactionId: string;
  transactionId: string | null;
  appAccountToken: string | null;
  environment: AppStoreEnvironment;
  inAppOwnershipType: "FAMILY_SHARED" | "PURCHASED" | null;
}): Promise<ResolvedNotificationUser> {
  const retryDelaysMs = [1500, 3000, 5000];

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    const result = await resolveNotificationUser(params);

    if (result.userId || result.hasLegacyOwnershipConflict) {
      if (attempt > 0) {
        console.log(
          "[app-store-notifications] resolved user mapping after retry",
          {
            originalTransactionId: params.originalTransactionId,
            transactionId: params.transactionId,
            attempt: attempt + 1,
            userId: result.userId,
            userIdSource: result.userIdSource,
          },
        );
      }
      return result;
    }

    if (attempt === retryDelaysMs.length) {
      return result;
    }

    const delayMs = retryDelaysMs[attempt];
    console.log(
      "[app-store-notifications] user mapping not found yet, retrying",
      {
        originalTransactionId: params.originalTransactionId,
        transactionId: params.transactionId,
        attempt: attempt + 1,
        nextDelayMs: delayMs,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  return {
    userId: null,
    userIdSource: null,
    hasLegacyOwnershipConflict: false,
  };
}

async function decodeNotification(signedPayload: string): Promise<
  | {
    kind: "test";
    notificationType: string;
    subtype: string | null;
    environment: AppStoreEnvironment;
  }
  | {
    kind: "transaction";
    notificationType: string;
    subtype: string | null;
    transaction: JWSTransactionDecodedPayload;
    environment: AppStoreEnvironment;
  }
> {
  if (!isAppleServerApiConfigured()) {
    throw new Error(
      "Missing APPLE_APP_STORE_ISSUER_ID / APPLE_APP_STORE_KEY_ID / APPLE_APP_STORE_PRIVATE_KEY",
    );
  }

  let privateKey: string;
  try {
    privateKey = getValidatedApplePrivateKey();
  } catch (error) {
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error,
      severity: "critical",
      code: "APP_STORE_PRIVATE_KEY_INVALID",
      context: {
        ...getAppStoreDiagnosticsContext({
          phase: "private_key_validation",
        }),
        keyDiagnostics: summarizePrivateKeyMaterial(
          appStorePrivateKeyRaw,
          normalizePrivateKey(appStorePrivateKeyRaw),
        ),
      },
    });
    throw markAppStoreErrorReported(error);
  }

  const decoded = decodeJwsPayload<AppStoreNotificationDecodedPayload>(
    signedPayload,
  );

  const notificationType = asString(decoded.notificationType) ?? "UNKNOWN";
  const subtype = asString(decoded.subtype);

  if (notificationType === "TEST") {
    return {
      kind: "test",
      notificationType,
      subtype,
      environment: toAppStoreEnvironmentLabel(
        asString(decoded.data?.environment),
      ),
    };
  }

  const signedTransaction = asString(decoded.data?.signedTransactionInfo);
  if (!signedTransaction) {
    throw new Error("Notification missing signedTransactionInfo");
  }

  const transactionHint = decodeJwsPayload<JWSTransactionDecodedPayload>(
    signedTransaction,
  );
  const envHint = toAppleEnvironment(
    asString(transactionHint.environment) ??
      asString(decoded.data?.environment),
  );

  const transactionId = asString(transactionHint.transactionId);
  const originalTransactionId = asString(transactionHint.originalTransactionId);
  let verifiedTransaction: JWSTransactionDecodedPayload | null = null;
  let transactionLookupFailureReported = false;

  try {
    const transactionLookup =
      await findAppStoreTransactionWithEnvironmentFallback({
        config: {
          ...appStoreApiConfig,
          privateKey,
        },
        environmentHint: envHint,
        transactionId,
        originalTransactionId,
      });
    verifiedTransaction = transactionLookup.transaction;
  } catch (error) {
    console.error("[AppStoreValidationTrace]", {
      functionName: "app-store-notifications",
      phase: "transaction_lookup_failed",
      environmentHint: envHint === Environment.SANDBOX
        ? "sandbox"
        : "production",
      transactionId,
      originalTransactionId,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
      status: error instanceof AppStoreApiError ? error.status : null,
      path: error instanceof AppStoreApiError ? error.path : null,
      responseBody: error instanceof AppStoreApiError
        ? error.responseBody.slice(0, 1000)
        : null,
    });
    transactionLookupFailureReported = true;
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error,
      severity: "warning",
      code: "APP_STORE_TRANSACTION_LOOKUP_FAILED",
      retryable: true,
      recovery: "retrying",
      context: {
        ...getAppStoreDiagnosticsContext(),
        phase: "lookup_notification_transaction",
        environment: envHint === Environment.SANDBOX ? "sandbox" : "production",
        transactionId,
        originalTransactionId,
        keyDiagnostics: summarizePrivateKeyMaterial(
          appStorePrivateKeyRaw,
          privateKey,
        ),
      },
    });
  }

  if (!verifiedTransaction) {
    console.error("[AppStoreValidationTrace]", {
      functionName: "app-store-notifications",
      phase: "transaction_not_found",
      environmentHint: envHint === Environment.SANDBOX
        ? "sandbox"
        : "production",
      fallbackEnvironment: envHint === Environment.SANDBOX
        ? "production"
        : "sandbox",
      transactionId,
      originalTransactionId,
    });
    const unvalidated = new Error(
      "Unable to validate App Store transaction via server API",
    );
    throw transactionLookupFailureReported
      ? markAppStoreErrorReported(unvalidated)
      : unvalidated;
  }

  if (
    transactionId &&
    !matchesVerifiedAppStoreTransaction({
      hint: {
        transactionId,
        originalTransactionId: originalTransactionId ?? undefined,
        bundleId: transactionHint.bundleId,
      },
      verified: {
        transactionId: verifiedTransaction.transactionId,
        originalTransactionId: verifiedTransaction.originalTransactionId ??
          undefined,
        bundleId: verifiedTransaction.bundleId,
      },
    })
  ) {
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error: new Error(
        "Notification transaction does not match verified App Store transaction",
      ),
      context: getAppStoreDiagnosticsContext({
        phase: "notification_transaction_mismatch",
        transactionId,
        originalTransactionId,
        verifiedTransactionId: verifiedTransaction.transactionId ?? null,
        verifiedOriginalTransactionId:
          verifiedTransaction.originalTransactionId ?? null,
      }),
    });
    throw markAppStoreErrorReported(
      new Error(
        "Notification transaction does not match verified App Store transaction",
      ),
    );
  }

  if (verifiedTransaction.bundleId !== appStoreBundleId) {
    await reportEdgeFunctionError({
      functionName: "app-store-notifications",
      error: new Error("App Store bundleId mismatch"),
      context: getAppStoreDiagnosticsContext({
        phase: "notification_bundle_id_mismatch",
        transactionId,
        originalTransactionId,
        expectedBundleId: appStoreBundleId,
        receivedBundleId: verifiedTransaction.bundleId ?? null,
      }),
    });
    throw markAppStoreErrorReported(new Error("App Store bundleId mismatch"));
  }

  return {
    kind: "transaction",
    notificationType,
    subtype,
    transaction: verifiedTransaction,
    environment: toAppStoreEnvironmentLabel(
      asString(verifiedTransaction.environment),
    ),
  };
}

serve(withEdgeErrorReporting("app-store-notifications", async (req: Request): Promise<Response> => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);
  let notificationLogContext: Record<string, unknown> =
    getAppStoreDiagnosticsContext({
      phase: "request_start",
      method: req.method,
      path: new URL(req.url).pathname,
    });

  try {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 200, headers: corsHeaders });
    }

    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!appStoreBundleId || !appStoreAppId) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: new Error("App Store identifiers not configured"),
        severity: "critical",
        code: "APP_STORE_CONFIG_MISSING",
        context: getAppStoreDiagnosticsContext({
          phase: "configuration_validation",
          hasBundleId: Boolean(appStoreBundleId),
          hasAppStoreAppId: Boolean(appStoreAppId),
        }),
      });
      return new Response(
        JSON.stringify({ error: "App Store identifiers not configured" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const body = (await req.json().catch(() => null)) as {
      signedPayload?: string;
    } | null;

    const signedPayload = asString(body?.signedPayload);
    if (!signedPayload) {
      return new Response(JSON.stringify({ error: "Missing signedPayload" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log("[app-store-notifications] request received", {
      signedPayloadLength: signedPayload.length,
      signedPayloadPrefix: signedPayload.slice(0, 12),
    });

    const decodedNotification = await decodeNotification(signedPayload);

    if (decodedNotification.kind === "test") {
      return new Response(
        JSON.stringify({
          status: "ok",
          notificationType: decodedNotification.notificationType,
          subtype: decodedNotification.subtype,
          environment: decodedNotification.environment,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { notificationType, subtype, transaction, environment } =
      decodedNotification;
    const storeProductId = asString(transaction.productId);
    const originalTransactionId = asString(transaction.originalTransactionId);
    const transactionId = asString(transaction.transactionId);
    const inAppOwnershipType = normalizeAppStoreInAppOwnershipType(
      (transaction as Record<string, unknown>).inAppOwnershipType,
    );
    const submittedCommitmentTerms = resolveAppStoreCommitmentTerms(
      transaction,
    );
    let commitmentMonths = submittedCommitmentTerms?.months ?? null;
    let commitmentEnd = submittedCommitmentTerms?.end ?? null;
    notificationLogContext = getAppStoreDiagnosticsContext({
      phase: "decoded_notification",
      notificationType,
      subtype,
      environment,
      storeProductId,
      originalTransactionId,
      transactionId,
      inAppOwnershipType,
    });

    console.log("[app-store-notifications] decoded notification", {
      notificationType,
      subtype,
      storeProductId,
      originalTransactionId,
      transactionId,
      environment,
      inAppOwnershipType,
      offerType: transaction.offerType ?? null,
      offerDiscountType: transaction.offerDiscountType ?? null,
      offerIdentifier: transaction.offerIdentifier ?? null,
      expiresDate: transaction.expiresDate ?? null,
      revocationDate: transaction.revocationDate ?? null,
    });

    if (!storeProductId || !originalTransactionId) {
      return new Response(
        JSON.stringify({
          status: "ignored",
          reason: "Missing transaction identifiers",
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { data: catalogProduct, error: catalogProductError } = await supabase
      .from("subscription_products")
      .select("plan, billing_interval")
      .eq("platform", "ios")
      .eq("store_product_id", storeProductId)
      .eq("is_active", true)
      .maybeSingle();

    if (catalogProductError) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: catalogProductError,
        context: getAppStoreDiagnosticsContext({
          phase: "load_subscription_product",
          storeProductId,
          originalTransactionId,
          transactionId,
          environment,
        }),
      });
      return new Response(
        JSON.stringify({ error: "Failed to load subscription product" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (!catalogProduct) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: new Error("Unknown App Store product in notification"),
        context: getAppStoreDiagnosticsContext({
          phase: "unknown_product",
          storeProductId,
          originalTransactionId,
          transactionId,
          environment,
        }),
      });
      console.error("Unknown App Store product:", storeProductId);
      return new Response(
        JSON.stringify({ status: "ignored", reason: "Unknown product" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const appAccountToken = asString(transaction.appAccountToken);
    const resolvedNotificationUser = await resolveNotificationUserWithRetry({
      originalTransactionId,
      transactionId,
      appAccountToken,
      environment,
      inAppOwnershipType,
    });
    const userId = resolvedNotificationUser.userId;
    const userIdSource = resolvedNotificationUser.userIdSource;
    const hasLegacyOwnershipConflict =
      resolvedNotificationUser.hasLegacyOwnershipConflict;

    if (hasLegacyOwnershipConflict && !userId) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: new Error(
          "App Store notification blocked by ownership conflict",
        ),
        context: getAppStoreDiagnosticsContext({
          phase: "ownership_conflict",
          originalTransactionId,
          transactionId,
          environment,
        }),
      });
      console.warn(
        "Ignoring App Store notification for unresolved legacy ownership conflict",
        {
          originalTransactionId,
          transactionId,
        },
      );
      return new Response(
        JSON.stringify({
          status: "ignored",
          reason: "Ownership conflict requires review",
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (!userId) {
      await enqueuePendingNotification({
        originalTransactionId,
        transactionId,
        storeProductId,
        environment,
        appAccountToken: appAccountToken && isUuid(appAccountToken)
          ? appAccountToken
          : null,
        userIdSource,
        lastError: "unknown_user_mapping",
      });
      console.warn("App Store notification queued for later reconciliation", {
        originalTransactionId,
        transactionId,
        userIdSource,
        environment,
      });
      return new Response(
        JSON.stringify({ status: "queued", reason: "Pending user mapping" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const shouldEnforceOwnershipBinding = shouldEnforceAppStoreOwnershipBinding(
      inAppOwnershipType,
    );

    const bindingDecision =
      iapOwnershipBindingEnabled && shouldEnforceOwnershipBinding
        ? await ensureAppStoreOwnership({
          supabase,
          provider: "app_store",
          originalTransactionId,
          currentUserId: userId,
          transactionId,
          storeProductId,
          environment,
          claimSource: "app_store_notification",
        })
        : null;

    if (iapOwnershipBindingEnabled && !shouldEnforceOwnershipBinding) {
      console.log(
        "Skipping App Store notification ownership binding for family-shared entitlement",
        {
          originalTransactionId,
          transactionId,
          userId,
          inAppOwnershipType,
        },
      );
    }

    if (bindingDecision?.kind === "owned_by_another_user") {
      console.warn("App Store notification resolved to existing owner", {
        originalTransactionId,
        transactionId,
        candidateUserId: userId,
        ownerUserId: bindingDecision.binding.user_id,
      });
    }

    const resolvedUserId = bindingDecision?.binding.user_id ?? userId;

    const { data: existingSubscription, error: existingSubscriptionError } =
      await supabase
        .from("subscriptions")
        .select(
          "provider, plan, current_period_end, status, billing_interval, payment_interval, commitment_months, commitment_end, cancel_at_period_end, store_product_id, stripe_subscription_id, stripe_customer_id, app_store_original_transaction_id, bound_to_user_id, bound_to_household_id, trial_start, trial_end, lifetime_source, lifetime_source_id",
        )
        .eq("user_id", resolvedUserId)
        .maybeSingle();

    if (existingSubscriptionError) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: existingSubscriptionError,
        context: getAppStoreDiagnosticsContext({
          phase: "load_existing_subscription",
          userId: resolvedUserId,
          storeProductId,
          originalTransactionId,
          transactionId,
          environment,
        }),
      });
      return new Response(
        JSON.stringify({ error: "Failed to load existing subscription" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const systemGrantedTrial = isSystemGrantedTrial(existingSubscription);

    let effectiveTransaction = transaction;
    let periodEndSource = "notification_transaction";
    let resolvedEnvironment = environment;
    let resolvedExpiresIso = asIsoMillisUnknown(
      effectiveTransaction.expiresDate,
    );
    if (!resolvedExpiresIso && effectiveTransaction.revocationDate) {
      resolvedExpiresIso =
        asIsoMillisUnknown(effectiveTransaction.revocationDate) ??
          new Date().toISOString();
      periodEndSource = "revocation_date";
    }
    let resolvedLifecycleStatus: string | null = null;
    let resolvedCancelAtPeriodEnd: boolean | null = null;
    let resolvedAuthoritativeLifecycle = false;

    let statusLookupFailureReported = false;
    if (catalogProduct.plan !== "lifetime" && transactionId) {
      try {
        const subscriptionStatusLookup =
          await findAppStoreSubscriptionStatusWithEnvironmentFallback({
            config: {
              ...appStoreApiConfig,
              privateKey: getValidatedApplePrivateKey(),
            },
            environmentHint: toAppleEnvironment(environment),
            transactionId,
            originalTransactionId,
            productId: storeProductId,
          });

        const subscriptionStatus = subscriptionStatusLookup.subscription;
        console.log("[AppStoreValidationTrace]", {
          functionName: "app-store-notifications",
          phase: "subscription_status_lookup_resolved",
          notificationType,
          subtype,
          storeProductId,
          originalTransactionId,
          transactionId,
          lookupEnvironment:
            subscriptionStatusLookup.environment === Environment.SANDBOX
              ? "sandbox"
              : "production",
          hasSubscriptionStatus: Boolean(subscriptionStatus),
          subscriptionStatus: subscriptionStatus?.status ?? null,
          statusTransactionId: subscriptionStatus?.transaction?.transactionId ??
            null,
          statusTransactionProductId:
            subscriptionStatus?.transaction?.productId ?? null,
          statusTransactionExpiresDate:
            subscriptionStatus?.transaction?.expiresDate ?? null,
          renewalProductId: subscriptionStatus?.renewalInfo?.productId ?? null,
          renewalDate: subscriptionStatus?.renewalInfo?.renewalDate ?? null,
          autoRenewStatus: subscriptionStatus?.renewalInfo?.autoRenewStatus ??
            null,
        });
        if (
          subscriptionStatus &&
          appStoreSubscriptionStatusMatchesProduct(
            subscriptionStatus,
            storeProductId,
          )
        ) {
          const lifecycle = resolveAppStoreSubscriptionLifecycle({
            transaction: effectiveTransaction,
            statusTransaction: subscriptionStatus.transaction,
            renewalInfo: subscriptionStatus.renewalInfo,
            subscriptionStatus: subscriptionStatus.status,
            nowMs: Date.now(),
          });

          resolvedLifecycleStatus = lifecycle.status;
          resolvedCancelAtPeriodEnd = lifecycle.cancelAtPeriodEnd;
          resolvedAuthoritativeLifecycle = true;
          if (lifecycle.currentPeriodEnd) {
            resolvedExpiresIso = lifecycle.currentPeriodEnd;
            periodEndSource = "subscription_status";
          }
          if (subscriptionStatus.transaction) {
            effectiveTransaction = subscriptionStatus.transaction;
          }
          resolvedEnvironment =
            subscriptionStatusLookup.environment === Environment.SANDBOX
              ? "sandbox"
              : "production";
        } else if (subscriptionStatus) {
          console.warn(
            "[app-store-notifications] ignoring subscription status for different product",
            {
              userId: resolvedUserId,
              storeProductId,
              statusTransactionProductId:
                subscriptionStatus.transaction?.productId ?? null,
              renewalProductId: subscriptionStatus.renewalInfo?.productId ??
                null,
              autoRenewProductId:
                subscriptionStatus.renewalInfo?.autoRenewProductId ?? null,
            },
          );
        }
      } catch (error) {
        console.error("[AppStoreValidationTrace]", {
          functionName: "app-store-notifications",
          phase: "subscription_status_lookup_failed",
          notificationType,
          subtype,
          storeProductId,
          originalTransactionId,
          transactionId,
          environmentHint: environment,
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
          status: error instanceof AppStoreApiError ? error.status : null,
          path: error instanceof AppStoreApiError ? error.path : null,
          responseBody: error instanceof AppStoreApiError
            ? error.responseBody.slice(0, 1000)
            : null,
        });
        statusLookupFailureReported = true;
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error,
          severity: "warning",
          code: "APP_STORE_STATUS_LOOKUP_FAILED",
          recovery: "degraded",
          userId: resolvedUserId,
          context: getAppStoreDiagnosticsContext({
            phase: "resolve_subscription_status_lifecycle",
            userId: resolvedUserId,
            storeProductId,
            originalTransactionId,
            transactionId,
            environment,
          }),
        });
      }
    }

    const statusSensitiveNotificationTypes = new Set([
      "DID_CHANGE_RENEWAL_PREF",
      "DID_CHANGE_RENEWAL_STATUS",
      "DID_FAIL_TO_RENEW",
      "DID_RENEW",
      "EXPIRED",
      "GRACE_PERIOD_EXPIRED",
      "PRICE_INCREASE",
      "RENEWAL_EXTENDED",
      "RENEWAL_EXTENSION",
      "SUBSCRIBED",
    ]);
    if (
      catalogProduct.plan !== "lifetime" &&
      statusSensitiveNotificationTypes.has(notificationType) &&
      !resolvedAuthoritativeLifecycle
    ) {
      console.error("[AppStoreValidationTrace]", {
        functionName: "app-store-notifications",
        phase: "authoritative_lifecycle_unresolved",
        notificationType,
        subtype,
        storeProductId,
        originalTransactionId,
        transactionId,
        environmentHint: environment,
      });
      const unresolved = new Error(
        `Unable to resolve authoritative App Store lifecycle for ${notificationType}`,
      );
      throw statusLookupFailureReported
        ? markAppStoreErrorReported(unresolved)
        : unresolved;
    }

    if (catalogProduct.plan !== "lifetime" && !resolvedExpiresIso) {
      try {
        const reconciledTransactionLookup =
          await findAppStoreTransactionWithEnvironmentFallback({
            config: {
              ...appStoreApiConfig,
              privateKey: getValidatedApplePrivateKey(),
            },
            environmentHint: toAppleEnvironment(environment),
            transactionId,
            originalTransactionId,
          });

        if (
          reconciledTransactionLookup.transaction &&
          (!transactionId ||
            matchesVerifiedAppStoreTransaction({
              hint: {
                transactionId,
                originalTransactionId,
                bundleId: transaction.bundleId,
              },
              verified: {
                transactionId:
                  reconciledTransactionLookup.transaction.transactionId,
                originalTransactionId:
                  reconciledTransactionLookup.transaction.originalTransactionId,
                bundleId: reconciledTransactionLookup.transaction.bundleId,
              },
            }))
        ) {
          effectiveTransaction = reconciledTransactionLookup.transaction;
          resolvedEnvironment =
            reconciledTransactionLookup.environment === Environment.SANDBOX
              ? "sandbox"
              : "production";
          resolvedExpiresIso = asIsoMillisUnknown(
            reconciledTransactionLookup.transaction.expiresDate,
          );
          if (resolvedExpiresIso) {
            periodEndSource = "matched_notification_transaction";
          }
        }
      } catch (error) {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error,
          severity: "warning",
          recovery: "degraded",
          userId: resolvedUserId,
          context: getAppStoreDiagnosticsContext({
            phase: "resolve_notification_period_end",
            userId: resolvedUserId,
            storeProductId,
            originalTransactionId,
            transactionId,
            environment,
          }),
        });
      }
    }

    if (catalogProduct.plan !== "lifetime" && !resolvedExpiresIso) {
      const existingPeriodEnd = asString(
        existingSubscription?.current_period_end,
      );
      const existingPeriodEndMs = existingPeriodEnd
        ? Date.parse(existingPeriodEnd)
        : Number.NaN;
      if (
        existingSubscription?.provider === "app_store" &&
        existingPeriodEnd &&
        existingSubscription?.store_product_id === storeProductId &&
        existingSubscription?.billing_interval ===
          catalogProduct.billing_interval &&
        existingSubscription?.app_store_original_transaction_id ===
          originalTransactionId &&
        Number.isFinite(existingPeriodEndMs) &&
        existingPeriodEndMs > Date.now()
      ) {
        resolvedExpiresIso = existingPeriodEnd;
        periodEndSource = "existing_subscription";
      } else {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error: new Error(
            "Non-lifetime App Store notification missing resolvable expiry",
          ),
          context: getAppStoreDiagnosticsContext({
            phase: "missing_notification_expiry",
            userId: resolvedUserId,
            storeProductId,
            originalTransactionId,
            transactionId,
            environment: resolvedEnvironment,
            existingCurrentPeriodEnd:
              existingSubscription?.current_period_end ?? null,
            existingStatus: existingSubscription?.status ?? null,
          }),
        });
        return new Response(
          JSON.stringify({ error: "Failed to resolve subscription expiry" }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
    }

    const status = resolvedLifecycleStatus ??
      deriveLifecycleStatus(effectiveTransaction);
    const effectiveCommitmentTerms = resolveAppStoreCommitmentTerms(
      effectiveTransaction,
    );
    if (effectiveCommitmentTerms) {
      commitmentMonths = effectiveCommitmentTerms.months;
      commitmentEnd = effectiveCommitmentTerms.end;
    }
    const isSameAppStoreSubscription =
      existingSubscription?.provider === "app_store" &&
      existingSubscription?.store_product_id === storeProductId &&
      existingSubscription?.app_store_original_transaction_id ===
        originalTransactionId;
    const commitmentSnapshot = resolveAnnualCommitmentSnapshot({
      incomingMonths: commitmentMonths,
      incomingEnd: commitmentEnd,
      existingMonths: existingSubscription?.commitment_months,
      existingEnd: existingSubscription?.commitment_end,
      sameSubscription: isSameAppStoreSubscription,
      renews: (status === "active" || status === "trialing") &&
        resolvedCancelAtPeriodEnd === false,
      subscriptionStartUnixSeconds:
        (Number(effectiveTransaction.purchaseDate) || Date.now()) / 1000,
    });
    commitmentMonths = commitmentSnapshot?.months ?? null;
    commitmentEnd = commitmentSnapshot?.end ?? null;
    const cancelAtPeriodEnd = status === "canceled"
      ? false
      : resolvedCancelAtPeriodEnd ??
        (isSameAppStoreSubscription
          ? Boolean(existingSubscription?.cancel_at_period_end)
          : false);
    const isSameAppStoreLineage =
      existingSubscription?.provider === "app_store" &&
      existingSubscription?.app_store_original_transaction_id ===
        originalTransactionId;
    const existingTrialStart = isSameAppStoreLineage
      ? asString(existingSubscription?.trial_start)
      : null;
    const existingTrialEnd = isSameAppStoreLineage
      ? asString(existingSubscription?.trial_end)
      : null;
    let trialStartIso = status === "trialing"
      ? asIsoMillisUnknown(effectiveTransaction.purchaseDate)
      : existingTrialStart;
    let trialEndIso = status === "trialing"
      ? resolvedExpiresIso
      : existingTrialEnd;

    if (
      status !== "trialing" &&
      originalTransactionId &&
      !trialStartIso &&
      !trialEndIso
    ) {
      try {
        const originalTransactionLookup =
          await findAppStoreTransactionWithEnvironmentFallback({
            config: {
              ...appStoreApiConfig,
              privateKey: getValidatedApplePrivateKey(),
            },
            environmentHint: toAppleEnvironment(resolvedEnvironment),
            transactionId: originalTransactionId,
            originalTransactionId,
          });
        const originalTransaction = originalTransactionLookup.transaction;
        if (
          originalTransaction &&
          isFreeTrialTransaction(originalTransaction)
        ) {
          trialStartIso = asIsoMillisUnknown(originalTransaction.purchaseDate);
          trialEndIso = asIsoMillisUnknown(originalTransaction.expiresDate);
          console.log(
            "[app-store-notifications] recovered original trial history",
            {
              userId: resolvedUserId,
              originalTransactionId,
              recoveredTrialStart: trialStartIso,
              recoveredTrialEnd: trialEndIso,
            },
          );
        }
      } catch (error) {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error,
          severity: "warning",
          recovery: "degraded",
          userId: resolvedUserId,
          context: getAppStoreDiagnosticsContext({
            phase: "recover_original_trial_history",
            userId: resolvedUserId,
            originalTransactionId,
            transactionId,
            environment: resolvedEnvironment,
          }),
        });
      }
    }

    console.log("[app-store-notifications] resolved subscription payload", {
      userId: resolvedUserId,
      storeProductId,
      originalTransactionId,
      transactionId,
      status,
      resolvedEnvironment,
      resolvedExpiresIso,
      periodEndSource,
      transactionExpiresDate: effectiveTransaction.expiresDate ?? null,
      offerType: effectiveTransaction.offerType ?? null,
      offerDiscountType: effectiveTransaction.offerDiscountType ?? null,
      offerIdentifier: effectiveTransaction.offerIdentifier ?? null,
      billingPlanType:
        (effectiveTransaction as Record<string, unknown>).billingPlanType ??
          null,
      commitmentMonths,
      commitmentEnd,
      trialStartIso,
      trialEndIso,
      replacingSystemGrantedTrial: systemGrantedTrial,
    });

    const existingIsActiveLifetime =
      existingSubscription?.plan === "lifetime" &&
      existingSubscription?.status === "active";
    const incomingRevokesLifetime = catalogProduct.plan === "lifetime" &&
      status === "canceled";

    if (existingIsActiveLifetime && incomingRevokesLifetime) {
      const { data: revoked, error: revocationError } = await supabase.rpc(
        "revoke_lifetime_entitlement_v1",
        {
          p_user_id: resolvedUserId,
          p_source: "app_store",
          p_source_id: originalTransactionId,
          p_event_id: `app_store_revoke:${
            transactionId ?? originalTransactionId
          }`,
        },
      );
      if (revocationError) {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error: revocationError,
          code: "APP_STORE_LIFETIME_REVOCATION_FAILED",
          phase: "revoke_lifetime_entitlement",
          retryable: true,
          persistence: "not_persisted",
          userId: resolvedUserId,
          context: { originalTransactionId, transactionId },
        });
        throw markAppStoreErrorReported(
          new Error(
            `Failed to apply source-verified App Store Lifetime revocation: ${revocationError.message}`,
          ),
        );
      }
      if (revoked === true) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (
      status === "canceled" &&
      isSameAppStoreSubscription &&
      existingSubscription?.status !== "canceled" &&
      isEarlyCommitmentTermination({
        commitmentMonths: existingSubscription?.commitment_months,
        commitmentEnd: existingSubscription?.commitment_end,
        terminatedAt: new Date(),
      })
    ) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: new Error(
          "App Store annual commitment terminated before commitment end",
        ),
        context: getAppStoreDiagnosticsContext({
          phase: "early_commitment_termination",
          userId: resolvedUserId,
          storeProductId,
          originalTransactionId,
          transactionId,
          commitmentEnd: existingSubscription?.commitment_end ?? null,
          status,
        }),
      });
    }

    const entitlementDecision = decideSubscriptionEntitlementMutation(
      existingSubscription
        ? {
          provider: existingSubscription.provider,
          plan: existingSubscription.plan,
          status: existingSubscription.status,
          stripeSubscriptionId: existingSubscription.stripe_subscription_id,
          appStoreOriginalTransactionId:
            existingSubscription.app_store_original_transaction_id,
        }
        : null,
      {
        provider: "app_store",
        plan: catalogProduct.plan,
        status,
        appStoreOriginalTransactionId: originalTransactionId,
        allowProviderSwitch: systemGrantedTrial,
      },
    );
    const verifiedTransactionRecord = transaction as Record<string, unknown>;
    const verifiedCommitmentInfo = verifiedTransactionRecord.commitmentInfo as
      | Record<string, unknown>
      | null
      | undefined;
    const effectiveTransactionRecord = effectiveTransaction as Record<
      string,
      unknown
    >;
    const effectiveCommitmentInfo = effectiveTransactionRecord.commitmentInfo as
      | Record<string, unknown>
      | null
      | undefined;

    console.log("[AppStoreCommitmentTrace]", {
      phase: "decision",
      notificationType,
      subtype,
      userId: resolvedUserId,
      storeProductId,
      originalTransactionId,
      transactionId,
      environment: resolvedEnvironment,
      incomingStatus: status,
      currentPeriodEnd: resolvedExpiresIso,
      verifiedBillingPlanType: verifiedTransactionRecord.billingPlanType ??
        null,
      verifiedTotalBillingPeriods:
        verifiedCommitmentInfo?.totalBillingPeriods ?? null,
      verifiedBillingPeriodNumber:
        verifiedCommitmentInfo?.billingPeriodNumber ?? null,
      verifiedCommitmentExpiresDate:
        verifiedCommitmentInfo?.commitmentExpiresDate ?? null,
      effectiveBillingPlanType: effectiveTransactionRecord.billingPlanType ??
        null,
      effectiveTotalBillingPeriods:
        effectiveCommitmentInfo?.totalBillingPeriods ?? null,
      effectiveBillingPeriodNumber:
        effectiveCommitmentInfo?.billingPeriodNumber ?? null,
      effectiveCommitmentExpiresDate:
        effectiveCommitmentInfo?.commitmentExpiresDate ?? null,
      resolvedCommitmentMonths: commitmentMonths,
      resolvedCommitmentEnd: commitmentEnd,
      existingProvider: existingSubscription?.provider ?? null,
      existingStatus: existingSubscription?.status ?? null,
      existingHasStripeSubscriptionId: Boolean(
        existingSubscription?.stripe_subscription_id,
      ),
      systemGrantedTrial,
      entitlementDecision: entitlementDecision.kind,
      entitlementDecisionReason: entitlementDecision.kind === "preserve"
        ? entitlementDecision.reason
        : null,
    });

    if (entitlementDecision.kind === "preserve") {
      const isUnrepresentedLifetimeGrant = catalogProduct.plan === "lifetime" &&
        status === "active" &&
        existingSubscription?.plan === "lifetime" &&
        existingSubscription?.status === "active" &&
        !(
          existingSubscription?.lifetime_source === "app_store" &&
          existingSubscription?.lifetime_source_id === originalTransactionId
        );
      if (isUnrepresentedLifetimeGrant) {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error: new Error(
            "App Store Lifetime grant cannot be represented alongside the current active Lifetime grant",
          ),
          context: getAppStoreDiagnosticsContext({
            phase: "multiple_active_lifetime_grants_detected",
            userId: resolvedUserId,
            storeProductId,
            originalTransactionId,
            transactionId,
            environment: resolvedEnvironment,
            currentLifetimeSource: existingSubscription?.lifetime_source ??
              null,
          }),
        });
      }
      console.log(
        "[app-store-notifications] preserving higher-priority/current entitlement",
        {
          userId: resolvedUserId,
          reason: entitlementDecision.reason,
          existingProvider: existingSubscription?.provider ?? null,
          existingPlan: existingSubscription?.plan ?? null,
          existingStatus: existingSubscription?.status ?? null,
          incomingPlan: catalogProduct.plan,
          incomingStatus: status,
          originalTransactionId,
        },
      );
      return new Response(
        JSON.stringify({
          status: "ignored",
          reason: entitlementDecision.reason,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Switching from an active Stripe recurring purchase to a verified,
    // access-granting App Store purchase is intentional. Terminal or stale App
    // Store events never cancel Stripe as a side effect.
    if (status === "active" || status === "trialing" || status === "past_due") {
      await cancelStripeSubscriptionIfPresent(resolvedUserId);
    }

    const subscriptionUpdate: Record<string, unknown> = {
      user_id: resolvedUserId,
      provider: "app_store",
      store_product_id: storeProductId,
      plan: catalogProduct.plan,
      status,
      billing_interval: catalogProduct.billing_interval,
      payment_interval: commitmentMonths === 12
        ? "monthly"
        : catalogProduct.billing_interval,
      commitment_months: commitmentMonths,
      commitment_end: commitmentEnd,
      current_period_end: catalogProduct.plan === "lifetime"
        ? null
        : resolvedExpiresIso,
      trial_start: trialStartIso,
      trial_end: trialEndIso,
      ended_at: status === "canceled" ? new Date().toISOString() : null,
      cancel_at_period_end: cancelAtPeriodEnd,
      bound_to_user_id: null,
      bound_to_household_id: null,
      stripe_customer_id: null,
      stripe_subscription_id: null,
      play_purchase_token: null,
      play_order_id: null,
      play_package_name: null,
      app_store_transaction_id: transactionId,
      app_store_original_transaction_id: originalTransactionId,
      app_store_environment: toStoredAppStoreEnvironment(resolvedEnvironment),
      app_store_in_app_ownership_type: inAppOwnershipType,
      lifetime_source: catalogProduct.plan === "lifetime" ? "app_store" : null,
      lifetime_source_id: catalogProduct.plan === "lifetime"
        ? originalTransactionId
        : null,
      updated_at: new Date().toISOString(),
    };

    const { error: upsertError } = await supabase
      .from("subscriptions")
      .upsert(subscriptionUpdate, { onConflict: "user_id" });

    if (upsertError) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error: upsertError,
        code: "APP_STORE_ENTITLEMENT_WRITE_FAILED",
        retryable: true,
        persistence: "not_persisted",
        userId: resolvedUserId,
        context: getAppStoreDiagnosticsContext({
          phase: "upsert_subscription",
          userId: resolvedUserId,
          storeProductId,
          originalTransactionId,
          transactionId,
          environment,
        }),
      });
      console.error(
        "Failed to upsert subscription from App Store notification:",
        upsertError,
      );
      return new Response(
        JSON.stringify({ error: "Failed to update subscription" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    console.log("[AppStoreCommitmentTrace]", {
      phase: "persisted",
      userId: resolvedUserId,
      storeProductId,
      originalTransactionId,
      transactionId,
      provider: subscriptionUpdate.provider,
      status: subscriptionUpdate.status,
      billingInterval: subscriptionUpdate.billing_interval,
      paymentInterval: subscriptionUpdate.payment_interval,
      commitmentMonths: subscriptionUpdate.commitment_months,
      commitmentEnd: subscriptionUpdate.commitment_end,
      currentPeriodEnd: subscriptionUpdate.current_period_end,
    });

    try {
      const rpcName = status === "canceled"
        ? "cascade_subscription_cancellation"
        : "cascade_subscription_upgrade";
      const rpcParams = status === "canceled"
        ? { p_owner_user_id: resolvedUserId }
        : {
          p_owner_user_id: resolvedUserId,
          p_new_plan: catalogProduct.plan,
          p_new_status: status,
        };
      const { data: cascadeResult, error: cascadeError } = await supabase.rpc(
        rpcName,
        rpcParams,
      );

      if (cascadeError) {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error: cascadeError,
          context: getAppStoreDiagnosticsContext({
            phase: "cascade_household_subscription_update",
            userId: resolvedUserId,
            storeProductId,
            originalTransactionId,
            transactionId,
            environment: resolvedEnvironment,
          }),
        });
        throw markAppStoreErrorReported(
          new Error(
            `Failed to cascade App Store subscription update: ${cascadeError.message}`,
          ),
        );
      } else if (cascadeResult && cascadeResult > 0) {
        console.log(
          `[app-store-notifications] cascaded subscription update to ${cascadeResult} household members`,
          {
            userId: resolvedUserId,
            status,
            plan: catalogProduct.plan,
          },
        );
      }
    } catch (cascadeError) {
      if (!wasAppStoreErrorReported(cascadeError)) {
        await reportEdgeFunctionError({
          functionName: "app-store-notifications",
          error: cascadeError,
          context: getAppStoreDiagnosticsContext({
            phase: "cascade_household_subscription_update_unexpected",
            userId: resolvedUserId,
            storeProductId,
            originalTransactionId,
            transactionId,
            environment: resolvedEnvironment,
          }),
        });
      }
      throw markAppStoreErrorReported(cascadeError);
    }

    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    if (!wasAppStoreErrorReported(error)) {
      await reportEdgeFunctionError({
        functionName: "app-store-notifications",
        error,
        context: {
          ...notificationLogContext,
          phase: "serve_handler",
        },
      });
    }
    console.error("app-store-notifications error:", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
}));
