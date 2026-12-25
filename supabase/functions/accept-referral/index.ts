import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import Stripe from "https://esm.sh/stripe@14.21.0";
import { getCorsHeaders } from "../shared/cors.ts";
import { authenticateUser } from "../shared/auth.ts";
import { getPriceId } from "../shared/stripe-subscription-prices.ts";
import { createCheckoutSessionWithRetry } from "../shared/stripe-retry.ts";
import { isSystemGrantedTrial } from "../shared/system-granted-trial.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  supabaseSecretKey() ?? "",
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  },
);

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  httpClient: Stripe.createFetchHttpClient(),
});

const APP_URL = Deno.env.get("APP_URL") || "https://moneko.io";
const REFERRAL_PROMO_CODE = "LIFETIME50";

serve(withEdgeErrorReporting("accept-referral", async (req) => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);
  // Failures below throw to the catch, which reports them once with the
  // phase that failed.
  let phase = "authenticate";
  let reportUserId: string | null = null;

  try {
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 200, headers: corsHeaders });
    }

    // Only allow POST requests
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Authenticate user (this is the referee)
    const authResult = await authenticateUser(req, supabase);

    if (!authResult.success) {
      return new Response(JSON.stringify({ error: authResult.error }), {
        status: authResult.statusCode || 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const refereeUserId = authResult.userId!;
    reportUserId = refereeUserId;

    const { code } = (await req.json().catch(() => null)) ?? {};

    if (!code || typeof code !== "string") {
      return new Response(JSON.stringify({ error: "Invalid code parameter" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log("Processing referral acceptance:", { code, refereeUserId });

    // Look up the referral code
    const { data: referralCode, error: codeError } = await supabase
      .from("referral_codes")
      .select("id, user_id, code, is_active")
      .eq("code", code.toUpperCase())
      .maybeSingle();

    if (codeError) {
      await reportEdgeFunctionError({
        functionName: "accept-referral",
        error: codeError,
        code: "REFERRAL_CODE_LOOKUP_FAILED",
        phase: "lookup_referral_code",
        userId: refereeUserId,
      });
    }
    if (codeError || !referralCode) {
      console.error("Error looking up referral code:", codeError);
      return new Response(JSON.stringify({ error: "Invalid referral code" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!referralCode.is_active) {
      return new Response(
        JSON.stringify({ error: "This referral code is no longer active" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const referrerUserId = referralCode.user_id;

    if (!referrerUserId) {
      return new Response(
        JSON.stringify({
          error: "Invalid referral code configuration",
          details: "Referral code is missing an associated referrer",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Prevent user from using their own referral code
    if (referrerUserId === refereeUserId) {
      return new Response(
        JSON.stringify({ error: "You cannot use your own referral code" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    phase = "fetch_referee_contact";
    const { data: refereeContact, error: refereeContactError } = await supabase
      .from("user_contacts")
      .select("id, preferred_currency")
      .eq("user_id", refereeUserId)
      .maybeSingle();

    if (refereeContactError) {
      console.error("Error fetching referee contact:", refereeContactError);
      throw refereeContactError;
    }

    if (
      refereeContact &&
      refereeContact.preferred_currency == null &&
      referrerUserId
    ) {
      const refereeContactId = refereeContact.id;
      phase = "fetch_referrer_contact";
      const { data: referrerContact, error: referrerContactError } =
        await supabase
          .from("user_contacts")
          .select("preferred_currency")
          .eq("user_id", referrerUserId)
          .maybeSingle();

      if (referrerContactError) {
        console.error("Error fetching referrer contact:", referrerContactError);
        throw referrerContactError;
      }

      if (referrerContact?.preferred_currency) {
        phase = "update_referee_preferred_currency";
        const { error: updateContactError } = await supabase
          .from("user_contacts")
          .update({ preferred_currency: referrerContact.preferred_currency })
          .eq("id", refereeContactId)
          .is("preferred_currency", null); // race condition guard

        if (updateContactError) {
          console.error(
            "Error updating referee preferred currency:",
            updateContactError,
          );
          throw updateContactError;
        }
      }
    }

    // Eligibility: Block users who already have premium/lifetime
    phase = "check_eligibility";
    const { data: existingSub, error: existingSubError } = await supabase
      .from("subscriptions")
      .select(
        "plan, status, provider, stripe_subscription_id, stripe_customer_id, store_product_id, bound_to_user_id, bound_to_household_id",
      )
      .eq("user_id", refereeUserId)
      .maybeSingle();
    if (existingSubError) {
      // The eligibility guard below cannot run without the subscription row.
      await reportEdgeFunctionError({
        functionName: "accept-referral",
        error: existingSubError,
        code: "REFERRAL_ELIGIBILITY_LOOKUP_FAILED",
        phase,
        recovery: "degraded",
        severity: "error",
        userId: refereeUserId,
      });
    }

    // The 7-day trial Moneko gives every new account is no purchase, so it
    // does not count as premium access here. Neither does the free plan: a row
    // stays "active" after the Plus somebody shared has ended.
    if (
      existingSub &&
      existingSub.plan !== "free" &&
      !isSystemGrantedTrial(existingSub) &&
      (existingSub.plan === "lifetime" ||
        ["active", "trialing"].includes((existingSub as any).status))
    ) {
      return new Response(
        JSON.stringify({
          error:
            "Referral is only available for new users without premium access",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Get referee details
    const { data: referee, error: refereeError } = await supabase
      .from("users")
      .select("id, email, full_name")
      .eq("id", refereeUserId)
      .single();

    if (refereeError || !referee) {
      console.error("Error fetching referee:", refereeError);
      if (refereeError && refereeError.code !== "PGRST116") {
        await reportEdgeFunctionError({
          functionName: "accept-referral",
          error: refereeError,
          code: "REFERRAL_REFEREE_LOOKUP_FAILED",
          phase: "fetch_referee",
          userId: refereeUserId,
        });
      }
      return new Response(JSON.stringify({ error: "User not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get or create Stripe customer for referee (verify mapping and existence)
    const { data: mappingData } = await supabase
      .from("user_stripe_mapping")
      .select("stripe_customer_id")
      .eq("user_id", refereeUserId)
      .maybeSingle();

    let customerId = mappingData?.stripe_customer_id;

    // If we have a mapped customer, ensure it still exists in Stripe
    if (customerId) {
      try {
        const existing = await stripe.customers.retrieve(customerId);
        // If Stripe returns a deleted customer object, treat as missing
        // deno-lint-ignore no-explicit-any
        if ((existing as any)?.deleted) {
          console.warn(
            "Mapped Stripe customer is deleted. Will recreate:",
            customerId,
          );
          customerId = undefined;
        }
      } catch (e) {
        // Handle resource missing -> recreate below
        console.warn(
          "Mapped Stripe customer not found. Will recreate:",
          customerId,
        );
        customerId = undefined;
      }
    }

    if (!customerId) {
      console.log("Creating new Stripe customer for referee:", refereeUserId);
      phase = "create_stripe_customer";

      const customer = await stripe.customers.create({
        email: referee.email,
        name: referee.full_name || undefined,
        metadata: {
          userId: refereeUserId,
        },
      });

      customerId = customer.id;

      const { error: mappingError } = await supabase
        .from("user_stripe_mapping")
        .upsert(
          {
            user_id: refereeUserId,
            stripe_customer_id: customerId,
          },
          { onConflict: "user_id" },
        );
      if (mappingError) {
        // Checkout still works; a later checkout creates another customer.
        await reportEdgeFunctionError({
          functionName: "accept-referral",
          error: mappingError,
          code: "STRIPE_CUSTOMER_MAPPING_NOT_SAVED",
          phase: "save_stripe_customer_mapping",
          recovery: "degraded",
          userId: refereeUserId,
        });
      }
    }

    // Prevent same email between referrer and referee (even if different user IDs)
    const { data: referrerUser, error: referrerUserError } = await supabase
      .from("users")
      .select("id, email")
      .eq("id", referrerUserId)
      .maybeSingle();

    if (referrerUserError) {
      console.error("Error fetching referrer:", referrerUserError);
      await reportEdgeFunctionError({
        functionName: "accept-referral",
        error: referrerUserError,
        code: "REFERRAL_REFERRER_LOOKUP_FAILED",
        phase: "fetch_referrer",
        userId: refereeUserId,
      });
      return new Response(JSON.stringify({ error: "Referrer not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (
      referrerUser?.email &&
      referee.email &&
      referrerUser.email.trim().toLowerCase() ===
        referee.email.trim().toLowerCase()
    ) {
      return new Response(
        JSON.stringify({
          error:
            "You cannot accept an invite using the same email as the inviter",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Get lifetime price ID
    const priceId = getPriceId("lifetime");

    console.log("Creating referral checkout session:", {
      refereeUserId,
      referrerUserId,
      priceId,
      promoCode: REFERRAL_PROMO_CODE,
    });

    let promotionCodeId: string | null = null;
    try {
      const promotionCodes = await stripe.promotionCodes.list({
        code: REFERRAL_PROMO_CODE,
        active: true,
        limit: 1,
      });

      if (promotionCodes.data.length === 0) {
        // Configuration problem: every referral checkout is refused until the
        // promotion code exists and is active in Stripe again.
        await reportEdgeFunctionError({
          functionName: "accept-referral",
          error: new Error("Referral promotion code is missing or inactive"),
          code: "REFERRAL_PROMO_CODE_UNAVAILABLE",
          phase: "lookup_promotion_code",
          userId: refereeUserId,
        });
        return new Response(
          JSON.stringify({
            error: "Referral discount unavailable",
            details: `The promotion code '${REFERRAL_PROMO_CODE}' is not valid or has expired.`,
          }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      const promotionCode = promotionCodes.data[0];

      if (!promotionCode?.id) {
        return new Response(
          JSON.stringify({
            error: "Referral discount unavailable",
            details: "Promotion code record is invalid.",
          }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      promotionCodeId = promotionCode.id;
    } catch (promoError) {
      console.error("Error looking up referral promotion code:", promoError);
      await reportEdgeFunctionError({
        functionName: "accept-referral",
        error: promoError,
        code: "STRIPE_PROMO_CODE_LOOKUP_FAILED",
        phase: "lookup_promotion_code",
        userId: refereeUserId,
      });
      return new Response(
        JSON.stringify({
          error: "Referral discount unavailable",
          details: `Could not validate the promotion code '${REFERRAL_PROMO_CODE}'.`,
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const successUrl = `${APP_URL}/referral/${code}?status=success&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${APP_URL}/referral/${code}?status=canceled`;

    const sessionConfig: Stripe.Checkout.SessionCreateParams = {
      customer: customerId,
      client_reference_id: refereeUserId,
      payment_method_types: ["card"],
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      mode: "payment",
      success_url: successUrl,
      cancel_url: cancelUrl,
      // Enable invoice creation
      invoice_creation: {
        enabled: true,
      },
      // CRITICAL: Add referral metadata
      payment_intent_data: {
        metadata: {
          user_id: refereeUserId,
          plan: "lifetime",
          checkout_type: "referral_acceptance",
          referral_code_id: referralCode.id,
          referrer_user_id: referrerUserId,
          referee_user_id: refereeUserId,
          referral_code: code,
        },
        receipt_email: referee.email,
      },
      metadata: {
        user_id: refereeUserId,
        plan: "lifetime",
        checkout_type: "referral_acceptance",
        referral_code_id: referralCode.id,
        referrer_user_id: referrerUserId,
        referee_user_id: refereeUserId,
        referral_code: code,
      },
      // Automatically apply the referral discount code at checkout.
      discounts: [
        {
          promotion_code: promotionCodeId,
        },
      ],
    };

    // Create checkout session with retry. If stored customer is stale (deleted), recreate and retry.
    let session;
    phase = "create_checkout_session";
    try {
      session = await createCheckoutSessionWithRetry(stripe, sessionConfig);
    } catch (sessionError) {
      // Handle missing customer (stale mapping) by recreating customer and retrying
      // Stripe error shape: { code: 'resource_missing', message: 'No such customer: ...' }
      // Using message includes check for robustness across SDK versions
      // deno-lint-ignore no-explicit-any
      const err: any = sessionError;
      if (
        err?.code === "resource_missing" &&
        typeof err?.message === "string" &&
        err.message.includes("customer")
      ) {
        console.log(
          "Customer not found during referral checkout, recreating customer for user:",
          refereeUserId,
        );
        const newCustomer = await stripe.customers.create({
          email: referee.email,
          name: referee.full_name || undefined,
          metadata: { userId: refereeUserId },
        });
        customerId = newCustomer.id;
        const { error: retryMappingError } = await supabase
          .from("user_stripe_mapping")
          .upsert(
            { user_id: refereeUserId, stripe_customer_id: customerId },
            { onConflict: "user_id" },
          );
        if (retryMappingError) {
          await reportEdgeFunctionError({
            functionName: "accept-referral",
            error: retryMappingError,
            code: "STRIPE_CUSTOMER_MAPPING_NOT_SAVED",
            phase: "save_stripe_customer_mapping",
            recovery: "degraded",
            userId: refereeUserId,
          });
        }
        // Update config with new customer and retry
        sessionConfig.customer = customerId;
        session = await createCheckoutSessionWithRetry(stripe, sessionConfig);
      } else {
        throw sessionError;
      }
    }

    if (!session?.id || !session.url) {
      throw new Error(
        "Stripe checkout session was not created correctly (missing id or url)",
      );
    }

    console.log("Checkout session created:", session.id);

    // Create referral acceptance record using UPSERT for idempotency
    const { error: acceptanceError } = await supabase
      .from("referral_acceptances")
      .upsert(
        {
          referral_code_id: referralCode.id,
          referrer_user_id: referrerUserId,
          referee_user_id: refereeUserId,
          referral_code_text: code.toUpperCase(),
          status: "pending",
          stripe_checkout_session_id: session.id,
          created_at: new Date().toISOString(),
        },
        {
          onConflict: "referee_user_id,referral_code_id",
          ignoreDuplicates: false,
        },
      );

    if (acceptanceError) {
      console.error("Error creating referral acceptance:", acceptanceError);
      // Don't fail - session is already created. The Stripe webhook only
      // completes referrals that have this row, so the referral is lost.
      await reportEdgeFunctionError({
        functionName: "accept-referral",
        error: acceptanceError,
        code: "REFERRAL_ACCEPTANCE_NOT_PERSISTED",
        phase: "save_referral_acceptance",
        persistence: "not_persisted",
        userId: refereeUserId,
        context: { checkoutSessionId: session.id },
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        checkoutUrl: session.url,
        sessionId: session.id,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error: any) {
    console.error("Error in accept-referral:", error);
    await reportEdgeFunctionError({
      functionName: "accept-referral",
      error,
      code: "REFERRAL_ACCEPT_FAILED",
      phase,
      userId: reportUserId,
    });
    return new Response(
      JSON.stringify({
        error: "Internal server error",
        details: error?.message ?? "Unknown error",
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));
