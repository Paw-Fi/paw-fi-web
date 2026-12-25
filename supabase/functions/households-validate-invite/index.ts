import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { startRead } from "../shared/round-trips.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = supabaseSecretKey()!;

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

interface ValidateInviteRequest {
  token: string;
}

interface ValidateInviteResponse {
  valid: boolean;
  household?: {
    id: string;
    name: string;
    cover_image_url?: string | null; // Changed from emoji
    is_portfolio?: boolean | null;
  };
  inviter?: {
    id: string;
    email: string;
    full_name?: string;
    avatar_url?: string | null;
  };
  expires_at?: string | null;
  status?: string;
  invite?: {
    personal_message?: string | null;
    is_reusable: boolean;
    invited_role: "admin" | "member";
  };
  error?: string;
  error_code?:
    | "EXPIRED"
    | "REVOKED"
    | "ACCEPTED"
    | "NOT_FOUND"
    | "ALREADY_MEMBER"
    | "INVALID_STATUS";
}

serve(withEdgeErrorReporting("households-validate-invite", async (req) => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Allow both GET and POST
    if (req.method !== "POST" && req.method !== "GET") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get token from body (POST) or query params (GET)
    let token: string | null = null;

    if (req.method === "POST") {
      const body: ValidateInviteRequest = await req.json();
      token = body.token;
    } else {
      const url = new URL(req.url);
      token = url.searchParams.get("token");
    }

    if (typeof token !== "string" || !token.trim()) {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "Token is required",
          error_code: "NOT_FOUND",
        } as ValidateInviteResponse),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const authHeader = req.headers.get("Authorization");
    const userRead = authHeader
      ? startRead(() =>
        supabase.auth.getUser(authHeader.replace("Bearer ", ""))
      )
      : null;

    // Find the invite
    const { data: invite, error: inviteError } = await supabase
      .from("invites")
      .select(
        `
        id,
        household_id,
        inviter_id,
        invited_user_id,
        status,
        expires_at,
        personal_message,
        is_reusable,
        invited_role,
          households:household_id (
          id,
          name,
          cover_image_url,
          is_portfolio
        )
      `,
      )
      .eq("token", token)
      .single();

    // PGRST116 is .single() finding no row; any other error is a failed read,
    // not an invalid token.
    if (inviteError && inviteError.code !== "PGRST116") {
      await reportEdgeFunctionError({
        functionName: "households-validate-invite",
        error: inviteError,
        code: "INVITE_LOOKUP_FAILED",
        phase: "load_invite",
        retryable: true,
      });
      return new Response(
        JSON.stringify({
          valid: false,
          error: "Failed to validate invitation",
        } as ValidateInviteResponse),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (inviteError || !invite) {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "Invalid invitation token",
          error_code: "NOT_FOUND",
        } as ValidateInviteResponse),
        {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const inviteMetadata = {
      personal_message: invite.personal_message ?? null,
      is_reusable: invite.is_reusable,
      invited_role: invite.invited_role,
    };

    // A failed read is retryable, never a verdict about the invite.
    const lookupFailed = async (error: unknown, code: string) => {
      await reportEdgeFunctionError({
        functionName: "households-validate-invite",
        error,
        code,
        phase: "load_membership",
        retryable: true,
      });
      return new Response(
        JSON.stringify({
          valid: false,
          error: "Failed to validate invitation",
        } as ValidateInviteResponse),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    };

    // Same rule as households_accept_invite_v1: only a current Space owner or
    // admin may invite, so an invite whose creator was demoted, was removed or
    // left is no longer valid.
    const creatorRead = startRead(() =>
      supabase
        .from("household_members")
        .select("id")
        .eq("household_id", invite.household_id)
        .eq("user_id", invite.inviter_id)
        .in("role", ["owner", "admin"])
        .maybeSingle()
    );
    // User-visible inviter details come exclusively from the profile record.
    const inviterRead = startRead(() =>
      supabase
        .from("users")
        .select("email, full_name, avatar_url")
        .eq("id", invite.inviter_id)
        .maybeSingle()
    );

    // Membership is answered before the invite's own status: a current member
    // reopening a used, cancelled or expired link still gets their Space. A
    // removed member has no membership row and sees the refusal below.
    if (userRead) {
      const {
        data: { user },
        error: userError,
      } = await userRead;
      // Any other error is a token that names nobody: an anonymous preview.
      if (userError?.name === "AuthRetryableFetchError") {
        return await lookupFailed(userError, "INVITE_USER_LOOKUP_FAILED");
      }

      if (user) {
        recordEdgeErrorAffectedUser(user.id);
        const { data: existingMember, error: memberError } = await supabase
          .from("household_members")
          .select("id")
          .eq("household_id", invite.household_id)
          .eq("user_id", user.id)
          .maybeSingle();
        if (memberError) {
          return await lookupFailed(memberError, "INVITE_MEMBER_LOOKUP_FAILED");
        }

        if (existingMember) {
          return new Response(
            JSON.stringify({
              valid: false,
              error: "You are already a member of this household",
              error_code: "ALREADY_MEMBER",
              household: invite.households as any,
              status: invite.status,
              expires_at: invite.expires_at,
              invite: inviteMetadata,
            } as ValidateInviteResponse),
            {
              status: 409,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      }
    }

    // Check if invite is already accepted
    if (invite.status === "accepted") {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "This invitation has already been accepted",
          error_code: "ACCEPTED",
          status: invite.status,
        } as ValidateInviteResponse),
        {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Check if invite is revoked
    if (invite.status === "revoked") {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "This invitation has been revoked",
          error_code: "REVOKED",
          status: invite.status,
        } as ValidateInviteResponse),
        {
          status: 410,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Check if invite is expired (null = unlimited)
    if (
      invite.status === "expired" ||
      (invite.expires_at && new Date(invite.expires_at) <= new Date())
    ) {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "This invitation has expired",
          error_code: "EXPIRED",
          status: "expired",
          expires_at: invite.expires_at,
        } as ValidateInviteResponse),
        {
          status: 410,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (invite.status !== "pending") {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "This invitation is no longer valid",
          error_code: "INVALID_STATUS",
        } as ValidateInviteResponse),
        {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { data: creatorMembership, error: creatorMembershipError } =
      await creatorRead;

    if (creatorMembershipError) {
      return await lookupFailed(
        creatorMembershipError,
        "INVITE_CREATOR_LOOKUP_FAILED",
      );
    }

    if (!creatorMembership) {
      return new Response(
        JSON.stringify({
          valid: false,
          error: "This invitation is no longer valid",
          error_code: "INVALID_STATUS",
        } as ValidateInviteResponse),
        {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { data: inviterProfile } = await inviterRead;

    // Invitation is valid
    const response: ValidateInviteResponse = {
      valid: true,
      household: invite.households as any,
      inviter: inviterProfile
        ? {
            id: invite.inviter_id,
            email: inviterProfile.email || "",
            full_name: inviterProfile.full_name || undefined,
            avatar_url: inviterProfile.avatar_url || null,
          }
        : undefined,
      expires_at: invite.expires_at,
      status: invite.status,
      invite: inviteMetadata,
    };

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Unexpected error:", error);
    await reportEdgeFunctionError({
      functionName: "households-validate-invite",
      error,
      code: "UNHANDLED_EXCEPTION",
      phase: "handler",
    });
    return new Response(
      JSON.stringify({
        valid: false,
        error: "An unexpected error occurred",
      } as ValidateInviteResponse),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));
