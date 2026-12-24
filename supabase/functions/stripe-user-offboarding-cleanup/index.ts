import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import Stripe from "https://esm.sh/stripe@13.10.0";
import { authenticateInternalSecret } from "../shared/auth.ts";
import { corsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

/**
 * Cancels the Stripe subscriptions of deleted accounts.
 *
 * delete_user_account() queues one stripe_offboarding_jobs row per
 * subscription, in its own transaction, and wakes this function; a schedule
 * calls it every 5 minutes for the retries. The subscription ends at once,
 * without refund, proration credit or final invoice (owner decision,
 * 2026-12-24).
 *
 * Safe to call at any time and more than once: a job is claimed by one run
 * only, and a subscription Stripe has already ended, or does not know, counts
 * as done. A job that keeps failing ends as "failed" with its last error and
 * is reported once as critical.
 */
const FUNCTION_NAME = "stripe-user-offboarding-cleanup";
const JOBS = "stripe_offboarding_jobs";
/** One at a time, so a run that is stopped leaves at most one job claimed. */
const MAX_JOBS_PER_RUN = 20;
/** No new job after this; the last one still fits into the shortest run limit. */
const RUN_BUDGET_MS = 60_000;
const BACKOFF_MINUTES = [5, 15, 60, 360, 720, 1440, 1440];
const ENDED_STATUSES = new Set(["canceled", "incomplete_expired"]);

interface StripeOffboardingJob {
  id: string;
  user_id: string;
  stripe_subscription_id: string;
  stripe_customer_id: string | null;
  attempt_count: number;
  max_attempts: number;
  last_error?: string | null;
}

type Outcome = "canceled" | "already_ended";

interface StripeSubscriptions {
  subscriptions: {
    cancel(
      id: string,
      params: { prorate: boolean; invoice_now: boolean },
    ): Promise<unknown>;
    retrieve(id: string): Promise<{ status: string }>;
  };
}

Deno.serve(
  withEdgeErrorReporting(FUNCTION_NAME, async (req) => {
    const internalAuth = await authenticateInternalSecret(req);
    if (!internalAuth.success) {
      return jsonResponse(
        { error: "Unauthorized" },
        internalAuth.statusCode || 401,
      );
    }
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKey = supabaseSecretKey();
    const stripeSecretKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!supabaseUrl || !secretKey || !stripeSecretKey) {
      // Nothing is claimed, so no attempt is used up while this is fixed.
      return jsonResponse({ error: "Server configuration error" }, 500);
    }

    const supabase = createClient(supabaseUrl, secretKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    });
    const stripe: StripeSubscriptions = new Stripe(stripeSecretKey, {
      httpClient: Stripe.createFetchHttpClient(),
      timeout: 20_000,
      maxNetworkRetries: 1,
    });

    const startedAt = Date.now();
    const counts = { canceled: 0, alreadyEnded: 0, failed: 0 };
    for (let handled = 0; handled < MAX_JOBS_PER_RUN; handled++) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      const { data: claimed, error: claimError } = await supabase.rpc(
        "claim_pending_stripe_offboarding_jobs",
        { p_batch_size: 1 },
      );
      if (claimError) throw claimError;
      const job = (claimed as StripeOffboardingJob[] | null)?.[0];
      if (!job) break;

      try {
        const outcome = await processJob(supabase, stripe, job);
        if (outcome === "canceled") counts.canceled += 1;
        else if (outcome === "already_ended") counts.alreadyEnded += 1;
        else counts.failed += 1;
      } catch (error) {
        // The result could not be recorded. The job stays claimed and is handed
        // out again after 15 minutes; cancelling twice does no harm.
        counts.failed += 1;
        await reportEdgeFunctionError({
          functionName: FUNCTION_NAME,
          error,
          code: "STRIPE_OFFBOARDING_RESULT_NOT_RECORDED",
          phase: "record_result",
          retryable: true,
          recovery: "retrying",
          persistence: "unknown",
          userId: job.user_id,
          context: {
            jobId: job.id,
            stripeSubscriptionId: job.stripe_subscription_id,
          },
        });
      }
    }

    await reportFailedJobs(supabase);
    return jsonResponse({ success: counts.failed === 0, ...counts });
  }),
);

/** Cancels one claimed job's subscription and records what happened. */
async function processJob(
  supabase: any,
  stripe: StripeSubscriptions,
  job: StripeOffboardingJob,
): Promise<Outcome | "failed"> {
  const subscriptionId = job.stripe_subscription_id;
  // Stripe answers "no such subscription" for any other kind of ID, which
  // would count as cancelled while the real subscription goes on.
  if (!subscriptionId.startsWith("sub_")) {
    await recordFailure(
      supabase,
      job,
      "Not a Stripe subscription ID; cancel it by hand",
      true,
    );
    return "failed";
  }

  let outcome: Outcome;
  try {
    await stripe.subscriptions.cancel(subscriptionId, {
      prorate: false,
      invoice_now: false,
    });
    outcome = "canceled";
  } catch (cancelError) {
    if (!(await hasEndedAtStripe(stripe, subscriptionId, cancelError))) {
      const failedForGood = await recordFailure(
        supabase,
        job,
        errorMessage(cancelError),
        false,
      );
      if (!failedForGood) {
        // The owner hears of the first failure, not only of the last.
        await reportEdgeFunctionError({
          functionName: FUNCTION_NAME,
          error: cancelError,
          code: "STRIPE_OFFBOARDING_CANCEL_FAILED",
          phase: "cancel_subscription",
          retryable: true,
          recovery: "retrying",
          persistence: "not_persisted",
          userId: job.user_id,
          context: {
            jobId: job.id,
            stripeSubscriptionId: subscriptionId,
            attempt: job.attempt_count,
          },
        });
      }
      return "failed";
    }
    outcome = "already_ended";
  }

  const now = new Date().toISOString();
  const { error } = await claimedJob(supabase, job).update({
    status: "completed",
    outcome,
    processing_started_at: null,
    next_attempt_at: null,
    last_error: null,
    last_error_at: null,
    processed_at: now,
    updated_at: now,
  });
  if (error) throw error;
  return outcome;
}

/**
 * Whether Stripe has nothing left to cancel after a failed cancel call: it
 * does not know the subscription, or it has already ended (an earlier attempt
 * whose answer was lost, or it ended by itself).
 */
async function hasEndedAtStripe(
  stripe: StripeSubscriptions,
  subscriptionId: string,
  cancelError: unknown,
): Promise<boolean> {
  if (errorCode(cancelError) === "resource_missing") return true;
  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    return ENDED_STATUSES.has(subscription.status);
  } catch (retrieveError) {
    return errorCode(retrieveError) === "resource_missing";
  }
}

/**
 * Puts the job back for a later attempt, or ends it as failed when no attempt
 * is left or another one cannot help. Returns whether it failed for good.
 */
async function recordFailure(
  supabase: any,
  job: StripeOffboardingJob,
  message: string,
  cannotSucceed: boolean,
): Promise<boolean> {
  const failedForGood = cannotSucceed || job.attempt_count >= job.max_attempts;
  const now = new Date();
  const backoffMinutes = BACKOFF_MINUTES[
    Math.min(Math.max(job.attempt_count, 1), BACKOFF_MINUTES.length) - 1
  ];
  const { error } = await claimedJob(supabase, job).update({
    status: failedForGood ? "failed" : "pending",
    processing_started_at: null,
    next_attempt_at: failedForGood
      ? null
      : new Date(now.getTime() + backoffMinutes * 60_000).toISOString(),
    last_error: message.slice(0, 1000),
    last_error_at: now.toISOString(),
    processed_at: failedForGood ? now.toISOString() : null,
    updated_at: now.toISOString(),
  });
  if (error) throw error;
  return failedForGood;
}

/**
 * Reports every job that failed for good, once: those this run gave up on and
 * those the claim found out of attempts. Reported before it is marked, so a
 * report that could not be stored is sent again by the next run.
 */
async function reportFailedJobs(supabase: any): Promise<void> {
  const { data: failedJobs, error } = await supabase
    .from(JOBS)
    .select(
      "id, user_id, stripe_subscription_id, stripe_customer_id, attempt_count, last_error",
    )
    .eq("status", "failed")
    .is("alerted_at", null)
    .order("created_at")
    .limit(50);
  if (error) throw error;

  for (const job of (failedJobs ?? []) as StripeOffboardingJob[]) {
    const reported = await reportEdgeFunctionError({
      functionName: FUNCTION_NAME,
      error: new Error(
        job.last_error ||
          "Stripe subscription of a deleted account not canceled",
      ),
      // The card of an account that no longer exists keeps being charged.
      severity: "critical",
      code: "STRIPE_OFFBOARDING_CANCEL_FAILED_FOR_GOOD",
      phase: "cancel_subscription_failed",
      retryable: false,
      recovery: "failed",
      persistence: "not_persisted",
      userId: job.user_id,
      context: {
        jobId: job.id,
        stripeSubscriptionId: job.stripe_subscription_id,
        stripeCustomerId: job.stripe_customer_id,
        attempts: job.attempt_count,
      },
    });
    if (!reported) continue;
    const { error: markError } = await supabase
      .from(JOBS)
      .update({ alerted_at: new Date().toISOString() })
      .eq("id", job.id)
      .is("alerted_at", null);
    if (markError) throw markError;
  }
}

/** The job as this run claimed it: a later claim by another run is not overwritten. */
function claimedJob(supabase: any, job: StripeOffboardingJob) {
  return {
    update: (values: Record<string, unknown>) =>
      supabase
        .from(JOBS)
        .update(values)
        .eq("id", job.id)
        .eq("status", "processing")
        .eq("attempt_count", job.attempt_count),
  };
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function errorMessage(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : String(error);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
