import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { createHouseholdInvite } from "../shared/household-invites.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = supabaseSecretKey()!;
const appUrl = Deno.env.get("APP_URL") || "https://moneko.io";
const resendApiKey = Deno.env.get("RESEND_API_KEY");
const resendFrom = Deno.env.get("RESEND_FROM") || "Moneko <no-reply@moneko.io>";

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

interface CreateInviteRequest {
  household_id: string;
  invited_email?: string | null;
  personal_message?: string;
  inviter_name?: string;
  household_name?: string;
  expires_in_days?: number;
  is_reusable?: boolean;
  invited_role?: "admin" | "member";
}

serve(withEdgeErrorReporting("households-create-invite", async (req) => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, corsHeaders);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return jsonResponse(
        { error: "No authorization header" },
        401,
        corsHeaders,
      );
    }

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace("Bearer ", ""));

    if (authError || !user) {
      return jsonResponse(
        { error: "Invalid or expired token" },
        401,
        corsHeaders,
      );
    }
    recordEdgeErrorAffectedUser(user.id);

    const body: CreateInviteRequest = await req.json();
    // Only a mailed invitation names the inviter; a link doesn't.
    const { data: actorProfile, error: actorProfileError } =
      body.invited_email
        ? await supabase
          .from("users")
          .select("full_name, email")
          .eq("id", user.id)
          .maybeSingle()
        : { data: null, error: null };

    if (actorProfileError) {
      console.error("Failed to load inviter profile:", actorProfileError);
    }

    const inviterName =
      actorProfile?.full_name?.trim() ||
      actorProfile?.email?.split("@")[0] ||
      user.email?.split("@")[0];
    const result = await createHouseholdInvite({
      supabase,
      appUrl,
      resendApiKey,
      resendFrom,
      householdId: body.household_id,
      actorUserId: user.id,
      invitedEmail: body.invited_email,
      personalMessage: body.personal_message,
      inviterName,
      householdName: body.household_name,
      expiresInDays: body.expires_in_days,
      isReusable: body.is_reusable,
      invitedRole: body.invited_role,
      // The invitation is saved by then and its link works: the apps show it.
      failOnEmailError: false,
    });

    if (!result.success) {
      return jsonResponse({ error: result.error }, result.status, corsHeaders);
    }

    return jsonResponse(
      {
        invite_url: result.invite_url,
        token: result.token,
        expires_at: result.expires_at,
        is_reusable: result.is_reusable,
        invited_role: result.invited_role,
        email_sent: result.email_sent,
      },
      200,
      corsHeaders,
    );
  } catch (error) {
    console.error("Unexpected error:", error);
    await reportEdgeFunctionError({
      functionName: "households-create-invite",
      error,
      code: "UNHANDLED_EXCEPTION",
      phase: "handler",
      persistence: "unknown",
    });
    return jsonResponse(
      { error: "An unexpected error occurred" },
      500,
      corsHeaders,
    );
  }
}));

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
