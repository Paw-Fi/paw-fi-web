import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import type Stripe from "https://esm.sh/stripe@13.10.0";
import { getCorsHeaders } from "../shared/cors.ts";
import { authenticateUser } from "../shared/auth.ts";
import { isSystemGrantedTrial } from "../shared/system-granted-trial.ts";
import { readPlusPlanPrices } from "../shared/regional-stripe-price.ts";
import { stripeAmountToNumber } from "../shared/stripe-amount.ts";
import {
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { startRead } from "../shared/round-trips.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

// Loaded with the first subscriber who has a Stripe customer: most have none,
// and the library is half of what this function loads.
let stripeClient: Promise<Stripe> | null = null;
function loadStripe(): Promise<Stripe> {
  stripeClient ??= import("https://esm.sh/stripe@13.10.0").then(
    ({ default: StripeClient }) =>
      new StripeClient(Deno.env.get("STRIPE_SECRET_KEY") || "", {
        httpClient: StripeClient.createFetchHttpClient(),
      }),
  ).catch((error) => {
    // The next request tries again.
    stripeClient = null;
    throw error;
  });
  return stripeClient;
}

// Initialize Supabase client
const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
const supabaseKey = supabaseSecretKey() || "";
const supabase = createClient(supabaseUrl, supabaseKey);

function hasRemainingCommitmentPayments(
  subscription: Record<string, any>,
): boolean {
  if (subscription.provider !== "app_store") return false;
  if (subscription.commitment_months !== 12) return false;
  const commitmentEnd = Date.parse(String(subscription.commitment_end || ""));
  const currentPeriodEnd = Date.parse(
    String(subscription.current_period_end || ""),
  );
  return Number.isFinite(commitmentEnd) &&
    commitmentEnd > Date.now() &&
    Number.isFinite(currentPeriodEnd) &&
    currentPeriodEnd < commitmentEnd;
}

serve(withEdgeErrorReporting("get-subscription", async (req: Request) => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);

  try {
    // Handle CORS preflight OPTIONS request
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Only allow GET requests
    if (req.method !== "GET") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Authenticate user from JWT token - NEVER trust userId from query/body
    const authResult = await authenticateUser(req, supabase);

    if (!authResult.success) {
      return new Response(JSON.stringify({ error: authResult.error }), {
        status: authResult.statusCode || 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userId = authResult.userId!;

    // The phone shows the plan and its dates only. The invoices, the payment
    // method and the prices (all from Stripe) and the plan's features are for
    // the membership page of the dashboard.
    const planOnly = new URL(req.url).searchParams.get("details") === "plan";

    // The newest row of the user, and the subscription the database settles on.
    const [
      { data: directSubscription, error: directError },
      { data: subscription, error: subscriptionError },
    ] = await Promise.all([
      supabase
        .from("subscriptions")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase.rpc("get_user_subscription", { p_user_id: userId }),
    ]);

    if (directError) {
      console.error("Error loading direct subscription:", directError);
    }

    if (subscriptionError) {
      console.error("Error getting subscription:", subscriptionError);
      return new Response(
        JSON.stringify({ error: "Failed to get subscription" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // If the RPC function returns no data but we found a subscription directly, use that instead
    // IMPORTANT: RPC functions return arrays, so we need to extract the first element
    let finalSubscription = Array.isArray(subscription)
      ? subscription[0]
      : subscription;

    if (!finalSubscription && directSubscription) {
      // Map the direct subscription to match the expected format
      finalSubscription = {
        id: directSubscription.id,
        provider: directSubscription.provider,
        plan: directSubscription.plan,
        status: directSubscription.status,
        billing_interval: directSubscription.billing_interval,
        payment_interval: directSubscription.payment_interval,
        commitment_months: directSubscription.provider === "app_store"
          ? directSubscription.commitment_months
          : null,
        commitment_end: directSubscription.provider === "app_store"
          ? directSubscription.commitment_end
          : null,
        current_period_end: directSubscription.current_period_end,
        next_payment_date: !directSubscription.cancel_at_period_end ||
            hasRemainingCommitmentPayments(directSubscription)
          ? directSubscription.current_period_end
          : null,
        cancel_at_period_end: directSubscription.cancel_at_period_end,
        stripe_subscription_id: directSubscription.stripe_subscription_id,
        stripe_customer_id: directSubscription.stripe_customer_id,
        bound_to_user_id: directSubscription.bound_to_user_id,
        bound_to_household_id: directSubscription.bound_to_household_id,
        store_product_id: directSubscription.store_product_id,
        app_store_in_app_ownership_type:
          directSubscription.app_store_in_app_ownership_type,
        created_at: directSubscription.created_at,
        updated_at: directSubscription.updated_at,
      };
    } else if (finalSubscription && directSubscription) {
      // get_user_subscription returns neither the provider nor the billing
      // interval. Mobile matches a Stripe purchase to its plan option by
      // billing_interval, so without it no Android purchase ever confirms.
      finalSubscription.billing_interval ??=
        directSubscription.billing_interval;
      finalSubscription.provider ??= directSubscription.provider;
      finalSubscription.store_product_id ??=
        directSubscription.store_product_id;
      finalSubscription.app_store_in_app_ownership_type ??=
        directSubscription.app_store_in_app_ownership_type;
      finalSubscription.bound_to_user_id ??=
        directSubscription.bound_to_user_id;
      finalSubscription.bound_to_household_id ??=
        directSubscription.bound_to_household_id;
      finalSubscription.payment_interval ??=
        directSubscription.payment_interval;
      finalSubscription.commitment_months =
        directSubscription.provider === "app_store"
          ? directSubscription.commitment_months
          : null;
      finalSubscription.commitment_end =
        directSubscription.provider === "app_store"
          ? directSubscription.commitment_end
          : null;
      finalSubscription.cancel_at_period_end =
        directSubscription.cancel_at_period_end;
      finalSubscription.next_payment_date =
        !directSubscription.cancel_at_period_end ||
          hasRemainingCommitmentPayments(directSubscription)
          ? directSubscription.current_period_end
          : null;
    }

    // If no subscription found, return free tier info
    if (!finalSubscription) {
      return new Response(
        JSON.stringify({
          subscription: null,
          plan: "free",
          status: "none",
          current_period_end: null,
          cancel_at_period_end: false,
          payment_method: null,
          invoices: [],
          next_payment_date: null,
          days_until_next_payment: null,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const featuresRead = planOnly ? null : startRead(() =>
      supabase.rpc("get_subscription_plan_features", {
        p_plan: finalSubscription.plan,
      }),
    );

    // Get additional details from Stripe if this is a Stripe subscription
    let paymentMethod: any = null;
    let invoices: any[] = [];
    // What Stripe charges this subscriber per billing period, in the
    // subscription's own currency. The membership page shows these.
    let planPrices: Awaited<ReturnType<typeof readPlusPlanPrices>> = null;

    const provider = (finalSubscription as any).provider || "stripe";
    const isBorrowedHouseholdSubscription = Boolean(
      (finalSubscription as any).bound_to_user_id,
    );
    const systemGrantedTrial = !directError &&
      isSystemGrantedTrial(directSubscription);
    const responseSubscription = isBorrowedHouseholdSubscription
      ? {
        ...finalSubscription,
        stripe_subscription_id: null,
        stripe_customer_id: null,
        is_system_granted_trial: false,
      }
      : {
        ...finalSubscription,
        is_system_granted_trial: systemGrantedTrial,
      };

    // Only direct Stripe subscriptions expose Stripe invoices/payment method.
    // Bound household members may have legacy rows with the owner's copied
    // customer ID, but they must not see the owner's billing artifacts.
    if (
      !planOnly &&
      provider === "stripe" &&
      finalSubscription.stripe_customer_id &&
      !isBorrowedHouseholdSubscription
    ) {
      try {
        const stripe = await loadStripe();
        const subscriptionId = finalSubscription.stripe_subscription_id;
        // The payment method is shown only together with the invoices.
        const stripeSubscriptionRead = subscriptionId
          ? startRead<Stripe.Subscription>(() =>
              stripe.subscriptions.retrieve(subscriptionId, {
                expand: ["default_payment_method"],
              }),
            )
          : null;

        // Get all invoices for the customer (works for both Lifetime and recurring)
        // Lifetime: invoice_creation enabled in checkout creates official invoices
        // Recurring: invoices created automatically by subscription
        const invoiceList = await stripe.invoices.list({
          customer: finalSubscription.stripe_customer_id,
          limit: 20,
        });

        invoices = invoiceList.data.map((invoice: Stripe.Invoice) => ({
          id: invoice.id,
          // In the currency's own unit: cents become dollars, yen stay yen.
          amount_paid: stripeAmountToNumber(
            invoice.amount_paid,
            invoice.currency,
          ),
          currency: invoice.currency,
          status: invoice.status,
          created: new Date(invoice.created * 1000).toISOString(),
          hosted_invoice_url: invoice.hosted_invoice_url,
          pdf: invoice.invoice_pdf,
        }));

        if (stripeSubscriptionRead) {
          const stripeSubscription = await stripeSubscriptionRead;

          // Extract payment method details if available
          if (stripeSubscription.default_payment_method) {
            const pm = stripeSubscription.default_payment_method;
            paymentMethod = pm.card
              ? {
                id: pm.id,
                brand: pm.card.brand,
                last4: pm.card.last4,
                exp_month: pm.card.exp_month,
                exp_year: pm.card.exp_year,
              }
              : null;
          }

          if (finalSubscription.plan === "plus") {
            planPrices = await readPlusPlanPrices(stripe, stripeSubscription);
          }
        }
      } catch (error) {
        console.error("Error fetching Stripe details:", error);
        // Continue with the data we have from the database
      }
    }

    const { data: features, error: featuresError } = featuresRead
      ? await featuresRead
      : { data: null, error: null };
    if (featuresError) {
      reportEdgeFunctionErrorInBackground({
        functionName: "get-subscription",
        error: featuresError,
        severity: "warning",
        recovery: "degraded",
        code: "PLAN_FEATURES_UNAVAILABLE",
        phase: "load_plan_features",
        userId,
      });
      console.error("Error getting features:", featuresError);
    }

    // Calculate days until next payment
    // Lifetime plan: No next payment (one-time purchase)
    const now = new Date();
    let daysUntilNextPayment: number | null = null;

    if (finalSubscription.plan === "lifetime") {
      // Lifetime never has a next payment
      daysUntilNextPayment = null;
    } else if (
      finalSubscription.status === "active" &&
      (!finalSubscription.cancel_at_period_end ||
        hasRemainingCommitmentPayments(finalSubscription)) &&
      finalSubscription.current_period_end
    ) {
      // Recurring plans: Calculate days until period end
      daysUntilNextPayment = Math.ceil(
        (new Date(finalSubscription.current_period_end).getTime() -
          now.getTime()) /
          (1000 * 60 * 60 * 24),
      );
    }

    // Return the subscription details
    return new Response(
      JSON.stringify({
        subscription: responseSubscription,
        features,
        payment_method: paymentMethod,
        invoices,
        days_until_next_payment: daysUntilNextPayment,
        plan_prices: planPrices,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Error in get-subscription:", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
}));
