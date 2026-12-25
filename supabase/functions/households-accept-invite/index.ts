import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { sendEmail } from "../shared/email-service.ts";
import {
  hasActiveHouseholdSubscriptionAccess,
  hasReachedHouseholdSubscriptionGrantLimit,
  HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT,
} from "../shared/household-subscription-sharing.ts";
import { afterAnswer } from "../shared/round-trips.ts";
import { resolveUserDisplayName } from "../shared/user-display-name.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = supabaseSecretKey()!;

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

interface AcceptInviteRequest {
  token: string;
}

interface AcceptInviteResponse {
  success: boolean;
  household_id?: string;
  member_id?: string;
  error?: string;
}

/** The new member uses the Plus access of the Space's owner. */
interface SharedAccess {
  plan: string | null;
  grantOwnerUserId: string;
  /** Before this member. */
  grantedUserCount: number;
}

interface SubscriptionBindingEmailContext {
  plan: string;
  grantOwnerUserId: string;
  grantedUserCount: number;
  remainingGrantCount: number;
  isOwnerTrialing: boolean;
}

serve(withEdgeErrorReporting("households-accept-invite", async (req) => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Only allow POST requests
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get the authorization header
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "No authorization header" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Get the user from the JWT token
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace("Bearer ", ""));

    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: "Invalid or expired token" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    recordEdgeErrorAffectedUser(user.id);

    // Parse request body
    const body: AcceptInviteRequest = await req.json();
    const { token } = body;

    if (typeof token !== "string" || !token.trim()) {
      return new Response(JSON.stringify({ error: "Token is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: acceptance, error: acceptanceError } = await supabase.rpc(
      "households_accept_invite_v1",
      { p_token: token, p_user_id: user.id },
    );
    if (acceptanceError || !acceptance) {
      console.error("Error accepting household invitation:", acceptanceError);
      await reportEdgeFunctionError({
        functionName: "households-accept-invite",
        error: acceptanceError ?? new Error("Invite acceptance returned no result"),
        code: "INVITE_ACCEPT_RPC_FAILED",
        phase: "accept_invite",
        persistence: "unknown",
        userId: user.id,
      });
      return new Response(
        JSON.stringify({ error: "Failed to join household" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    if (!acceptance.success) {
      const errors: Record<string, { status: number; message: string }> = {
        NOT_FOUND: { status: 404, message: "Invalid invitation token" },
        ACCEPTED: {
          status: 409,
          message: "This invitation has already been accepted",
        },
        REVOKED: { status: 410, message: "This invitation has been revoked" },
        EXPIRED: { status: 410, message: "This invitation has expired" },
        INVALID_STATUS: {
          status: 409,
          message: "This invitation is no longer valid",
        },
        PRIVATE_SPACE: {
          status: 400,
          message: "Private spaces cannot have invite links",
        },
        INVALID_REQUEST: {
          status: 400,
          message: "Token and authenticated user are required",
        },
      };
      const mapped = errors[acceptance.error_code];
      if (!mapped) {
        await reportEdgeFunctionError({
          functionName: "households-accept-invite",
          error: new Error("Unmapped invite acceptance error code"),
          code: "INVITE_ACCEPT_UNMAPPED_CODE",
          phase: "accept_invite",
          userId: user.id,
          context: { errorCode: String(acceptance.error_code ?? "") },
        });
      }
      return new Response(
        JSON.stringify({
          error: mapped?.message ?? "Failed to join household",
          error_code: mapped ? acceptance.error_code : undefined,
        }),
        {
          status: mapped?.status ?? 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    if (!acceptance.member_created) {
      return new Response(
        JSON.stringify({
          success: true,
          household_id: acceptance.household_id,
          member_id: acceptance.member_id,
        } as AcceptInviteResponse),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    const invite = {
      id: acceptance.invite_id,
      household_id: acceptance.household_id,
    };
    const newMember = { id: acceptance.member_id };
    const inviterUserId = acceptance.inviter_id ?? null;
    const readSpace = () =>
      supabase
        .from("households")
        .select("name, owner_id")
        .eq("id", invite.household_id)
        .single();

    // The Space's own currency applies on its screens. The new member's personal
    // currency stays unset until they choose one.
    let space: { name: string | null; owner_id: string } | null = null;
    let sharedAccess: SharedAccess | null = null;

    // 3. Bind user to household owner's subscription if applicable
    console.log(
      `[accept-invite] Attempting to bind user ${user.id} to household ${invite.household_id} subscription`,
    );

    try {
      // Get household owner to check their subscription
      const { data: household, error: householdError } = await readSpace();
      space = household;

      if (householdError || !household) {
        console.error(
          "[accept-invite] Error fetching household:",
          householdError,
        );
        await reportSubscriptionBindingFailure(
          householdError ?? new Error("Household not found after acceptance"),
          "load_household",
          user.id,
          invite.id,
        );
      } else {
        console.log(`[accept-invite] Household owner: ${household.owner_id}`);

        // Check owner's subscription
        const { data: ownerSub, error: ownerSubError } = await supabase
          .from("subscriptions")
          .select(
            "plan, status, user_id, bound_to_user_id, stripe_customer_id, billing_interval, current_period_end, trial_start, trial_end",
          )
          .eq("user_id", household.owner_id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (ownerSubError) {
          console.error(
            "[accept-invite] Error checking owner subscription:",
            ownerSubError,
          );
          await reportSubscriptionBindingFailure(
            ownerSubError,
            "load_owner_subscription",
            user.id,
            invite.id,
          );
        } else if (!ownerSub) {
          console.log(
            "[accept-invite] Owner has no subscription - member will not get bound access",
          );
        } else {
          console.log(`[accept-invite] Owner subscription:`, {
            plan: ownerSub.plan,
            status: ownerSub.status,
            billing_interval: ownerSub.billing_interval,
            stripe_customer_id: ownerSub.stripe_customer_id,
            bound_to_user_id: ownerSub.bound_to_user_id,
            trial_start: ownerSub.trial_start,
            trial_end: ownerSub.trial_end,
            current_period_end: ownerSub.current_period_end,
          });

          // Check if owner has active subscription
          const ownerHasActiveSubscription =
            hasActiveHouseholdSubscriptionAccess(ownerSub);

          if (ownerHasActiveSubscription) {
            console.log(
              "[accept-invite] Owner has active subscription - binding new member",
            );

            const subscriptionGrantOwnerId =
              ownerSub.bound_to_user_id ?? household.owner_id;

            const [
              { count: grantedUserCount, error: grantCountError },
              { data: existingGrantedSub, error: existingGrantError },
            ] = await Promise.all([
              supabase
                .from("subscriptions")
                .select("id", { count: "exact", head: true })
                .eq("bound_to_user_id", subscriptionGrantOwnerId)
                .neq("user_id", user.id),
              supabase
                .from("subscriptions")
                .select("id")
                .eq("user_id", user.id)
                .eq("bound_to_user_id", subscriptionGrantOwnerId)
                .maybeSingle(),
            ]);

            if (grantCountError) {
              console.error(
                "[accept-invite] Error checking subscription grant count:",
                grantCountError,
              );
            }

            if (existingGrantError) {
              console.error(
                "[accept-invite] Error checking existing subscription grant:",
                existingGrantError,
              );
            }

            const shouldSkipBindingForGrantCheckError = Boolean(
              grantCountError || existingGrantError,
            );

            const hasReachedGrantLimit =
              !shouldSkipBindingForGrantCheckError &&
              hasReachedHouseholdSubscriptionGrantLimit(
                grantedUserCount ?? 0,
                Boolean(existingGrantedSub),
              );

            if (shouldSkipBindingForGrantCheckError) {
              console.warn(
                "[accept-invite] Skipping subscription binding because grant limit check failed",
              );
              await reportSubscriptionBindingFailure(
                grantCountError ?? existingGrantError,
                "check_grant_limit",
                user.id,
                invite.id,
              );
            } else if (hasReachedGrantLimit) {
              console.log(
                `[accept-invite] Subscription grant limit reached for owner ${subscriptionGrantOwnerId}; invitee will join without shared subscription access (limit: ${HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT})`,
              );
            } else {
              // Call RPC to bind
              const { data: bindResult, error: bindError } = await supabase.rpc(
                "bind_user_to_household_subscription",
                {
                  p_user_id: user.id,
                  p_household_id: invite.household_id,
                },
              );

              if (bindError) {
                console.error(
                  "[accept-invite] RPC Error binding user:",
                  bindError,
                );
                console.error("[accept-invite] Error details:", {
                  message: bindError.message,
                  code: bindError.code,
                  details: bindError.details,
                  hint: bindError.hint,
                });
                await reportSubscriptionBindingFailure(
                  bindError,
                  "bind_subscription",
                  user.id,
                  invite.id,
                );
              } else if (bindResult) {
                console.log(
                  `✅ [accept-invite] User ${user.id} successfully bound to household subscription`,
                );

                sharedAccess = {
                  plan: ownerSub.plan,
                  grantOwnerUserId: subscriptionGrantOwnerId,
                  grantedUserCount: grantedUserCount ?? 0,
                };
              } else {
                console.log(
                  `ℹ️  [accept-invite] RPC returned false - no binding created`,
                );
              }
            }
          } else {
            console.log(
              "[accept-invite] Owner subscription not active - member will not get bound access",
            );
          }
        }
      }
    } catch (error) {
      const errorStack = error instanceof Error ? error.stack : undefined;
      console.error(
        "[accept-invite] Unexpected error during subscription binding:",
        error,
      );
      console.error("[accept-invite] Error stack:", errorStack);
      // Don't fail the invite acceptance, but record the failure
      await reportSubscriptionBindingFailure(
        error,
        "bind_subscription_unexpected",
        user.id,
        invite.id,
      );
    }

    // 4. Joining doesn't need the rest, so it runs after the answer: telling
    // ALL household members, then the mails.
    await afterAnswer("households-accept-invite", async () => {
      try {
        console.log("[accept-invite] Step 4: Preparing notifications");

        const [
          { data: household, error: householdNameError },
          { data: joiningUser, error: userError },
          { data: allMembers, error: membersError },
        ] = await Promise.all([
          space ? { data: space, error: null } : readSpace(),
          supabase
            .from("users")
            .select("id, email, full_name")
            .eq("id", user.id)
            .single(),
          supabase
            .from("household_members")
            .select("user_id")
            .eq("household_id", invite.household_id),
        ]);

        if (householdNameError) {
          console.error(
            "[accept-invite] Error fetching household name:",
            householdNameError,
          );
        }

        if (userError) {
          console.error(
            "[accept-invite] Error fetching joining user data:",
            userError,
          );
        }

        // Determine member name (prefer full_name, fallback to email local part)
        let memberName = joiningUser?.full_name?.trim();
        if (!memberName || memberName === "") {
          const email = joiningUser?.email || user.email;
          memberName = email ? email.split("@")[0] : "Someone";
        }

        console.log("[accept-invite] Joining member name:", memberName);

        if (membersError) {
          console.error(
            "[accept-invite] Error fetching household members:",
            membersError,
          );
          // Existing members are not told about the new member.
          await reportEdgeFunctionError({
            functionName: "households-accept-invite",
            error: membersError,
            code: "MEMBER_JOINED_NOTIFICATION_FAILED",
            phase: "load_members_for_notifications",
            persistence: "not_persisted",
            userId: user.id,
            context: { inviteId: invite.id },
          });
        }

        const notifications: Array<{
          household_id: string;
          user_id: string;
          event_type: string;
          payload: Record<string, any>;
          is_sent: boolean;
        }> = [];

        // 4a. Create member_joined notifications for all existing members (exclude new member)
        if (allMembers && allMembers.length > 0) {
          const memberJoinedPayload = {
            member_id: newMember.id,
            member_email: user.email,
            member_name: memberName,
            household_id: invite.household_id,
            household_name: household?.name || "your household",
          };

          const memberJoinedEvents = allMembers
            .filter((m) => m.user_id !== user.id && m.user_id !== inviterUserId)
            .map((member) => ({
              household_id: invite.household_id,
              user_id: member.user_id,
              event_type: "member_joined",
              payload: memberJoinedPayload,
              is_sent: false,
            }));

          notifications.push(...memberJoinedEvents);
          console.log(
            `[accept-invite] Prepared ${memberJoinedEvents.length} member_joined notifications`,
          );
        }

        // 4b. Create invite_accepted notification for the inviter (if not the new member)
        if (inviterUserId && inviterUserId !== user.id) {
          const inviteAcceptedPayload = {
            invite_id: invite.id,
            member_id: newMember.id,
            member_email: user.email,
            member_name: memberName,
            household_id: invite.household_id,
            household_name: household?.name || "your household",
            inviter_user_id: inviterUserId,
          };

          notifications.push({
            household_id: invite.household_id,
            user_id: inviterUserId,
            event_type: "invite_accepted",
            payload: inviteAcceptedPayload,
            is_sent: false,
          });

          console.log(
            `[accept-invite] Prepared invite_accepted notification for inviter ${inviterUserId}`,
          );
        }

        // 4c. Insert all notifications with error handling
        if (notifications.length > 0) {
          console.log(
            `[accept-invite] Inserting ${notifications.length} total notifications into notification_events table`,
          );

          const { data: insertedEvents, error: notificationError } = await supabase
            .from("notification_events")
            .insert(notifications)
            .select();

          if (notificationError) {
            console.error(
              "[accept-invite] ❌ CRITICAL: Failed to insert notification events!",
            );
            console.error("[accept-invite] Error:", notificationError);
            console.error("[accept-invite] Error details:", {
              message: notificationError.message,
              code: notificationError.code,
              details: notificationError.details,
              hint: notificationError.hint,
            });
            // Don't fail the invite acceptance, but record it for investigation
            await reportEdgeFunctionError({
              functionName: "households-accept-invite",
              error: notificationError,
              code: "MEMBER_JOINED_NOTIFICATION_FAILED",
              phase: "insert_notifications",
              persistence: "not_persisted",
              userId: user.id,
              context: {
                inviteId: invite.id,
                notificationCount: notifications.length,
              },
            });
          } else {
            console.log(
              `[accept-invite] ✅ Successfully inserted ${
                insertedEvents?.length || 0
              } notification events`,
            );
          }
        } else {
          console.log(
            "[accept-invite] No notifications to send (possibly inviting self or no other members)",
          );
        }

        // 5. Two mails, one after the other, about the shared subscription
        const binding = sharedAccess &&
          (await checkSharedAccess(sharedAccess, user.id, invite.id, inviterUserId));
        if (binding) {
          await sendSubscriptionBindingEmails({
            inviterUserId,
            inviteeEmail: joiningUser?.email || user.email || null,
            inviteeName: memberName,
            householdName: household?.name || "your household",
            binding,
          });
        }
      } catch (error) {
        await reportEdgeFunctionError({
          functionName: "households-accept-invite",
          error,
          code: "UNHANDLED_EXCEPTION",
          phase: "after_answer",
          persistence: "unknown",
          userId: user.id,
          context: { inviteId: invite.id },
        });
      }
    });

    const response: AcceptInviteResponse = {
      success: true,
      household_id: invite.household_id,
      member_id: newMember.id,
    };

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Unexpected error:", error);
    await reportEdgeFunctionError({
      functionName: "households-accept-invite",
      error,
      code: "UNHANDLED_EXCEPTION",
      phase: "handler",
      persistence: "unknown",
    });
    return new Response(
      JSON.stringify({ error: "An unexpected error occurred" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));

/** The member joined; shared Plus access may be missing. */
async function reportSubscriptionBindingFailure(
  error: unknown,
  phase: string,
  userId: string,
  inviteId: string,
) {
  await reportEdgeFunctionError({
    functionName: "households-accept-invite",
    error,
    code: "SUBSCRIPTION_BINDING_FAILED",
    phase,
    persistence: "not_persisted",
    userId,
    context: { inviteId },
  });
}

/** Verifies the new subscription row; returns what the mails say about it. */
async function checkSharedAccess(
  access: SharedAccess,
  userId: string,
  inviteId: string,
  inviterUserId: string | null,
): Promise<SubscriptionBindingEmailContext | null> {
  const [{ data: newSubCheck }, { count: updatedGrantedUserCount }] =
    await Promise.all([
      supabase
        .from("subscriptions")
        .select(
          "plan, status, bound_to_user_id, bound_to_household_id, stripe_customer_id, billing_interval, current_period_end, trial_start, trial_end",
        )
        .eq("user_id", userId)
        .maybeSingle(),
      supabase
        .from("subscriptions")
        .select("id", { count: "exact", head: true })
        .eq("bound_to_user_id", access.grantOwnerUserId),
    ]);

  if (!newSubCheck) {
    console.warn(
      "[accept-invite] WARNING: RPC returned true but no subscription found!",
    );
    await reportSubscriptionBindingFailure(
      new Error("Bound subscription not found after binding"),
      "verify_binding",
      userId,
      inviteId,
    );
    return null;
  }
  console.log(
    "[accept-invite] ✅ Verification - Bound subscription created:",
    newSubCheck,
  );
  if (inviterUserId !== access.grantOwnerUserId) {
    console.log(
      "[accept-invite] Skipping subscription binding emails because grant owner is not inviter",
    );
    return null;
  }

  const grantedUserCount = Math.min(
    updatedGrantedUserCount ?? access.grantedUserCount + 1,
    HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT,
  );
  return {
    plan: String(newSubCheck.plan ?? access.plan ?? "plus"),
    grantOwnerUserId: access.grantOwnerUserId,
    grantedUserCount,
    remainingGrantCount: Math.max(
      HOUSEHOLD_SUBSCRIPTION_GRANT_LIMIT - grantedUserCount,
      0,
    ),
    isOwnerTrialing: String(newSubCheck.status).toLowerCase() === "trialing",
  };
}

async function sendSubscriptionBindingEmails(params: {
  inviterUserId: string | null;
  inviteeEmail: string | null;
  inviteeName: string;
  householdName: string;
  binding: SubscriptionBindingEmailContext;
}) {
  const planName = formatPlanName(params.binding.plan);

  try {
    const {
      buildInviteeSubscriptionBindingEmail,
      buildInviterSubscriptionBindingEmail,
    } = await import("./subscription-binding-emails.ts");
    const [inviterProfileResult, grantOwnerProfileResult, inviterAuthResult] =
      await Promise.all([
        params.inviterUserId
          ? supabase
              .from("users")
              .select("email, full_name")
              .eq("id", params.inviterUserId)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        supabase
          .from("users")
          .select("email, full_name")
          .eq("id", params.binding.grantOwnerUserId)
          .maybeSingle(),
        params.inviterUserId
          ? supabase.auth.admin.getUserById(params.inviterUserId)
          : Promise.resolve({ data: { user: null }, error: null }),
      ]);

    const inviterProfile = inviterProfileResult.data as {
      email?: string | null;
      full_name?: string | null;
    } | null;
    const grantOwnerProfile = grantOwnerProfileResult.data as {
      email?: string | null;
      full_name?: string | null;
    } | null;
    const inviterAuthUser = inviterAuthResult.data.user;
    const inviterEmail =
      inviterProfile?.email || inviterAuthUser?.email || null;
    const inviterName = resolveUserDisplayName(
      inviterProfile?.full_name,
      inviterEmail,
      "there",
    );
    const grantOwnerName = resolveUserDisplayName(
      grantOwnerProfile?.full_name,
      grantOwnerProfile?.email || null,
      "the subscription owner",
    );
    const isInviterGrantOwner =
      params.inviterUserId === params.binding.grantOwnerUserId;

    if (inviterEmail) {
      const inviterTemplate = buildInviterSubscriptionBindingEmail({
        inviterName,
        inviteeName: params.inviteeName,
        householdName: params.householdName,
        planName,
        grantedUserCount: params.binding.grantedUserCount,
        remainingGrantCount: params.binding.remainingGrantCount,
        grantOwnerName,
        isInviterGrantOwner,
        isOwnerTrialing: params.binding.isOwnerTrialing,
      });
      const inviterSend = await sendEmail({
        to: inviterEmail,
        subject: inviterTemplate.subject,
        html: inviterTemplate.html,
        text: inviterTemplate.text,
        localize: inviterTemplate.localize,
      });
      if (!inviterSend.success) {
        console.error(
          "[accept-invite] Failed to send inviter subscription binding email:",
          inviterSend.error,
        );
      }
    }

    if (params.inviteeEmail) {
      const inviteeTemplate = buildInviteeSubscriptionBindingEmail({
        inviteeName: params.inviteeName,
        householdName: params.householdName,
        planName,
        grantOwnerName,
      });
      const inviteeSend = await sendEmail({
        to: params.inviteeEmail,
        subject: inviteeTemplate.subject,
        html: inviteeTemplate.html,
        text: inviteeTemplate.text,
        localize: inviteeTemplate.localize,
      });
      if (!inviteeSend.success) {
        console.error(
          "[accept-invite] Failed to send invitee subscription binding email:",
          inviteeSend.error,
        );
      }
    }
  } catch (error) {
    console.error(
      "[accept-invite] Unexpected error sending subscription binding emails:",
      error,
    );
  }
}

function formatPlanName(plan: string): string {
  const normalized = plan.trim().toLowerCase();
  if (normalized === "lifetime") return "Moneko Lifetime";
  if (normalized === "plus") return "Moneko Plus";
  if (normalized === "premium") return "Moneko Premium";
  return `Moneko ${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
}
