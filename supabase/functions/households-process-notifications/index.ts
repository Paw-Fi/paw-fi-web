import { deliverFileImportPush } from "../shared/file-import-push.ts";
/// <reference lib="deno.ns" />

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import {
  getInviteReminderDelivery,
  isInviteReminder,
} from "../shared/invite-reminders.ts";
import { loadNotificationDetails } from "../shared/notification-details.ts";
import { buildNotificationMessage } from "../shared/notification-messages.ts";
import { getLocalTimeMinutes } from "../shared/timezone.ts";
import {
  buildFcmDeliveryContent,
  buildPushLifetime,
  isServiceRoleRequest,
} from "../shared/notification-delivery.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = supabaseSecretKey()!;
const supabaseSecretKeys = Deno.env.get("SUPABASE_SECRET_KEYS");
const iosBundleId = Deno.env.get("IOS_BUNDLE_ID") || "com.moneko.mobile";

// Firebase Cloud Messaging V1 API - Modern approach (2025)
// Requires Service Account JSON from Firebase Console
const firebaseServiceAccount = Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON");
const firebaseProjectId = Deno.env.get("FIREBASE_PROJECT_ID");

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);
const firebaseProjectIdEnv = firebaseProjectId || "";
const androidNotificationChannelId = "household_updates";
const androidNotificationClickAction = "FLUTTER_NOTIFICATION_CLICK";

function redact(v?: string) {
  if (!v) return v;
  if (v.length <= 6) return "***";
  return v.slice(0, 4) + "***" + v.slice(-4);
}

function getServiceAccountMeta() {
  try {
    if (!firebaseServiceAccount) return null;
    const sa = JSON.parse(firebaseServiceAccount);
    return {
      project_id: sa.project_id as string | undefined,
      client_email: sa.client_email as string | undefined,
      private_key_id: sa.private_key_id as string | undefined,
    };
  } catch {
    return null;
  }
}

interface ProcessNotificationsResponse {
  success: boolean;
  processed: number;
  sent: number;
  failed: number;
  errors: string[];
}

/**
 * Get OAuth 2.0 access token using Service Account credentials
 * Firebase Cloud Messaging API V1 requires OAuth tokens, not legacy server keys
 * Token is valid for 1 hour and should be cached
 */
async function getAccessToken(): Promise<string | null> {
  if (!firebaseServiceAccount) {
    console.warn("[fcm-v1] FIREBASE_SERVICE_ACCOUNT_JSON not configured");
    return null;
  }

  try {
    const serviceAccount = JSON.parse(firebaseServiceAccount);

    const header = {
      alg: "RS256",
      typ: "JWT",
      kid: serviceAccount.private_key_id,
    };

    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: serviceAccount.client_email,
      sub: serviceAccount.client_email,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    };

    const encoder = new TextEncoder();
    const encodedHeader = btoa(JSON.stringify(header))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const encodedClaims = btoa(JSON.stringify(claims))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const unsignedToken = `${encodedHeader}.${encodedClaims}`;

    let privateKeyPem: string = serviceAccount.private_key as string;
    if (!privateKeyPem) {
      console.error("[fcm-v1] Service account missing private_key");
      return null;
    }
    privateKeyPem = privateKeyPem.replace(/\\n/g, "\n").trim();
    const match = privateKeyPem.match(
      /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/,
    );
    if (!match || !match[1]) {
      console.error("[fcm-v1] Invalid private key format");
      return null;
    }
    const pemBody = match[1].replace(/\r|\n/g, "");
    const binaryKey = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));

    const key = await crypto.subtle.importKey(
      "pkcs8",
      binaryKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      encoder.encode(unsignedToken),
    );

    const encodedSignature = btoa(
      String.fromCharCode(...new Uint8Array(signature)),
    )
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

    const jwt = `${unsignedToken}.${encodedSignature}`;

    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });

    if (!tokenResponse.ok) {
      const error = await tokenResponse.text();
      console.error("[fcm-v1] Token exchange failed:", error);
      return null;
    }

    const tokenData = await tokenResponse.json();
    return tokenData.access_token;
  } catch (error) {
    console.error("[fcm-v1] Error getting access token:", error);
    return null;
  }
}

/**
 * Send push notification using Firebase Cloud Messaging API V1
 * Modern API endpoint: https://fcm.googleapis.com/v1/projects/{project_id}/messages:send
 */
async function sendFCMv1Notification(
  deviceToken: string,
  title: string,
  body: string,
  data: Record<string, string>,
  accessToken: string,
  imageUrl?: string,
  platform?: string,
  targetUserId?: string,
  onProviderFailure?: () => void,
): Promise<boolean> {
  if (!firebaseProjectId) {
    console.error("[fcm-v1] FIREBASE_PROJECT_ID not configured");
    onProviderFailure?.();
    return false;
  }

  try {
    const isWeb =
      typeof platform === "string" &&
      /^(web|webpush|web_push|browser)$/i.test(platform);

    const lifetime = buildPushLifetime(data);
    const message = {
      message: {
        token: deviceToken,
        ...buildFcmDeliveryContent(title, body, data, isWeb, imageUrl),
        android: {
          priority: "high",
          ...lifetime?.android,
          notification: {
            // Delivered twice, it still shows once.
            tag: data.notification_id,
            channel_id: androidNotificationChannelId,
            click_action: androidNotificationClickAction,
            notification_priority: "PRIORITY_HIGH",
            proxy: "DENY",
            sound: "default",
          },
        },
        apns: {
          headers: {
            "apns-collapse-id": data.notification_id,
            ...lifetime?.apnsHeaders,
            "apns-topic": iosBundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
          },
          payload: {
            ...data,
            aps: {
              sound: "default",
              ...(imageUrl ? { ["mutable-content"]: 1 } : {}),
              badge: 1,
            },
          },
        },
      },
    };

    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${firebaseProjectId}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(message),
      },
    );

    if (response.ok) {
      console.log("[fcm-v1] Push notification sent successfully");
      return true;
    } else {
      const errorText = await response.text();
      console.error("[fcm-v1] FCM API error:", response.status, errorText);
      if (response.status === 401 && errorText.includes("APNS")) {
        console.error(
          "[fcm-v1] Hint: Verify APNs auth key (p8) + Key ID + Team ID, bundle id/topic",
          iosBundleId,
          "and iOS entitlements (aps-environment). Ensure the device token belongs to this Firebase project.",
        );
      }

      if (!errorText.includes("UNREGISTERED")) onProviderFailure?.();
      if (errorText.includes("UNREGISTERED")) {
        console.warn("[fcm-v1] Invalid or expired device token - deactivating");
        try {
          let deactivateQuery = supabase
            .from("devices")
            .update({ is_active: false, updated_at: new Date().toISOString() })
            .eq("push_token", deviceToken);
          if (targetUserId) {
            deactivateQuery = deactivateQuery.eq("user_id", targetUserId);
          }
          await deactivateQuery;
        } catch (e) {
          console.error("[fcm-v1] Failed to deactivate device token:", e);
        }
      }

      return false;
    }
  } catch (error) {
    console.error("[fcm-v1] Error sending notification:", error);
    onProviderFailure?.();
    return false;
  }
}

/**
 * Process unsent notification events and send push notifications
 *
 * This function:
 * 1. Fetches unsent notification_events (created in last 24h)
 * 2. Gets active devices for target users
 * 3. Respects user preferences (quiet hours, nudge opt-out)
 * 4. Sends push notifications via FCM
 * 5. Updates events as sent/failed
 *
 * Can be called:
 * - Manually via POST for testing
 * - Via pg_cron scheduler (every 5 minutes)
 * - Via webhook/trigger on notification_events insert
 */
serve(withEdgeErrorReporting("households-process-notifications", async (req) => {
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Allow POST and GET (for cron/webhooks)
    if (req.method !== "POST" && req.method !== "GET") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (
      !isServiceRoleRequest(req, supabaseServiceRoleKey, supabaseSecretKeys)
    ) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Delay fallback processing so the primary Database Webhook has time to finish.
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    const { data: unsentEvents, error: eventsError } = await supabase
      .from("notification_events")
      .select("*")
      .eq("is_sent", false)
      .gte("created_at", oneDayAgo)
      .not("fallback_eligible_at", "is", null)
      .lte("fallback_eligible_at", tenMinutesAgo)
      // Those not tried for the longest time.
      .order("fallback_eligible_at", { ascending: true })
      .limit(100); // Process max 100 at a time to avoid timeouts

    if (eventsError) {
      console.error("Error fetching unsent events:", eventsError);
      await reportEdgeFunctionError({
        functionName: "households-process-notifications",
        error: eventsError,
        context: {
          step: "fetch_unsent_events",
          oneDayAgo,
        },
      });
      return new Response(
        JSON.stringify({ error: "Failed to fetch notification events" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (!unsentEvents || unsentEvents.length === 0) {
      return new Response(
        JSON.stringify({
          success: true,
          processed: 0,
          sent: 0,
          failed: 0,
          errors: [],
        } as ProcessNotificationsResponse),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Get OAuth access token for FCM V1 API (valid for 1 hour)
    const saMeta = getServiceAccountMeta();
    console.log("[process-notifications] Config diag", {
      firebaseProjectId: firebaseProjectIdEnv,
      serviceAccountProjectId: saMeta?.project_id,
      serviceAccountEmail: redact(saMeta?.client_email),
      serviceAccountKeyId: redact(saMeta?.private_key_id),
      apnsTopic: iosBundleId,
    });
    const accessToken = await getAccessToken();
    if (!accessToken) {
      console.error(
        "[process-notifications] Failed to obtain FCM access token",
      );
      // The whole batch stays undelivered until Firebase auth works again.
      await reportEdgeFunctionError({
        functionName: "households-process-notifications",
        error: new Error("Failed to obtain FCM access token"),
        code: "FCM_AUTH_FAILED",
        phase: "get_access_token",
        retryable: true,
        context: { pendingEvents: unsentEvents.length },
      });
      return new Response(
        JSON.stringify({
          success: false,
          processed: 0,
          sent: 0,
          failed: 0,
          errors: ["Failed to authenticate with Firebase"],
        } as ProcessNotificationsResponse),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    let sentCount = 0;
    let failedCount = 0;
    const errors: string[] = [];
    // Run-level delivery health, reported once after the loop.
    let claimFailures = 0;
    let firstClaimError: unknown = null;
    let statusUpdateFailures = 0;
    let firstStatusUpdateError: unknown = null;
    let devicePushesSent = 0;
    let providerFailures = 0;

    // Process each event
    for (const event of unsentEvents) {
      try {
        // Behind all others that are due, whatever comes of it: a hundred that
        // fail or have to wait would keep every later one from its turn.
        const { error: queueError } = await supabase
          .from("notification_events")
          .update({ fallback_eligible_at: tenMinutesAgo })
          .eq("id", event.id);
        const { data: claimed, error: claimError } = queueError
          ? { data: null, error: queueError }
          : await supabase.rpc(
            "claim_notification_event",
            { p_event_id: event.id },
          );
        if (claimError || claimed !== true) {
          if (claimError) {
            errors.push(`Event ${event.id}: Failed to claim for processing`);
            claimFailures++;
            firstClaimError ??= claimError;
          }
          continue;
        }

        let message = event;
        if (event.event_type === "recurring_reminder") {
          // Resolved, stopped, unscheduled or no-longer-authorized occurrences
          // are not delivered; the database owns that decision. The push is about
          // those that are left; the event is stored again below as it was.
          const { data: payments, error: paymentsError } = await supabase
            .rpc("recurring_reminder_payments_v1", {
              p_event_id: event.id,
            });
          if (paymentsError) throw paymentsError;
          message = { ...event, payload: { ...event.payload, payments } };
          if (payments.length === 0) {
            await supabase
              .from("notification_events")
              .update({
                is_sent: true,
                sent_at: new Date().toISOString(),
                processing_started_at: null,
                error_message: "Recurring occurrence already resolved",
              })
              .eq("id", event.id);
            continue;
          }
        }

        // Determine notification content based on event type

        const targetUserId: string | null = event.user_id;

        if (event.event_type === "pockets_month_review") {
          const expiresAt = typeof event.payload?.expires_at === "string"
            ? Date.parse(event.payload.expires_at)
            : Number.NaN;
          if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
            await supabase
              .from("notification_events")
              .update({
                is_sent: true,
                sent_at: new Date().toISOString(),
                processing_started_at: null,
                error_message: "Pocket month review expired before delivery",
              })
              .eq("id", event.id);
            continue;
          }
        }

        switch (event.event_type) {
          case "invite_accepted":
          case "member_joined":
          case "member_left":
          case "member_removed":
          case "member_reminded":
          case "split_created":
          case "split_settled":
          case "settlement_completed":
          case "file_import_status":
          case "bank_sign_in_required":
          case "capture_plus_required":
          case "capture_ai_off":
          case "email_import_review_expiring":
          case "expense_added":
          case "expense_edited":
          case "expense_deleted":
          case "income_added":
          case "income_edited":
          case "income_acknowledged":
          case "recurring_reminder":
          case "invite_reminder_inviter":
          case "invite_reminder_invitee":
          case "log_expense_reminder":
          case "pockets_month_review":
          case "budget_warn":
          case "budget_alert":
            break;
          case "invite_sent":
            await supabase
              .from("notification_events")
              .update({
                is_sent: true,
                sent_at: new Date().toISOString(),
                processing_started_at: null,
                error_message: "Push not applicable for this event type",
              })
              .eq("id", event.id);
            continue;
          case "invite_revoked":
            await supabase
              .from("notification_events")
              .update({
                is_sent: true,
                sent_at: new Date().toISOString(),
                processing_started_at: null,
                error_message: "Push not applicable for this event type",
              })
              .eq("id", event.id);
            continue;
          default:
            console.warn(`Unknown event type: ${event.event_type}`);
            await supabase
              .from("notification_events")
              .update({
                is_sent: true,
                sent_at: new Date().toISOString(),
                processing_started_at: null,
                error_message:
                  `Unsupported push event type: ${event.event_type}`,
              })
              .eq("id", event.id);
            continue;
        }

        // Get target users
        let userIds: string[] = [];

        if (targetUserId) {
          // Single user notification
          userIds = [targetUserId];
        } else if (event.household_id) {
          // Household-wide notification
          const { data: members, error: membersError } = await supabase
            .from("household_members")
            .select("user_id")
            .eq("household_id", event.household_id);
          if (membersError) throw membersError;

          if (members) {
            userIds = members.map((m) => m.user_id);

            // Exclude the user who triggered the event (if in payload)
            if (event.payload.triggered_by_user_id) {
              userIds = userIds.filter(
                (id) => id !== event.payload.triggered_by_user_id,
              );
            }
          }
        }

        if (userIds.length === 0) {
          // Mark as sent (but skipped) to prevent reprocessing
          await supabase
            .from("notification_events")
            .update({
              is_sent: true,
              sent_at: new Date().toISOString(),
              processing_started_at: null,
              error_message: "No target users found",
            })
            .eq("id", event.id);
          continue;
        }

        // Check quiet hours for each user and get their devices
        const currentTime = new Date();
        // Get sharing preferences for all target users
        let preferencesQuery = supabase
          .from("sharing_prefs")
          .select(
            "user_id, enable_nudges, nudge_quiet_hours_start, nudge_quiet_hours_end",
          )
          .in("user_id", userIds);
        if (event.household_id) {
          preferencesQuery = preferencesQuery.eq(
            "household_id",
            event.household_id,
          );
        }
        if (
          // Not about a Space: what they set for one does not apply.
          !event.household_id ||
          event.event_type === "file_import_status" ||
          // Not a member yet: their settings in other Spaces do not apply.
          event.event_type === "invite_reminder_invitee"
        ) {
          preferencesQuery = preferencesQuery.is("household_id", null);
        }
        const { data: preferences, error: preferenceError } = await preferencesQuery;
        if (preferenceError && event.event_type === "file_import_status") {
          throw new Error("Import notification preferences unavailable");
        }
        const { data: contacts, error: contactsError } = await supabase
          .from("user_contacts")
          .select("user_id, preferred_timezone, preferred_language")
          .in("user_id", userIds)
          .order("id", { ascending: false });
        if (contactsError) {
          throw new Error("Failed to load notification language preferences");
        }

        if (isInviteReminder(event.event_type)) {
          const delivery = await getInviteReminderDelivery(
            supabase,
            event.payload?.invite_id,
            contacts?.[0]?.preferred_timezone,
          );
          if (delivery !== "send") {
            await supabase
              .from("notification_events")
              .update({
                processing_started_at: null,
                ...(delivery === "closed"
                  ? {
                    is_sent: true,
                    sent_at: new Date().toISOString(),
                    error_message: "Invite reminder no longer needed",
                  }
                  : {}),
              })
              .eq("id", event.id);
            continue;
          }
        }

        const isImmediateTransactionEvent =
          event.event_type === "expense_added" ||
          event.event_type === "expense_edited" ||
          event.event_type === "expense_deleted" ||
          event.event_type === "income_added" ||
          event.event_type === "income_edited" ||
          event.event_type === "income_acknowledged";

        // Filter users by quiet hours (skip for immediate transaction events)
        const eligibleUserIds = userIds.filter((userId) => {
          const prefs = preferences?.find((p) => p.user_id === userId);
          const timezone = contacts?.find(
            (contact) => contact.user_id === userId,
          )?.preferred_timezone as string | undefined;
          const currentTimeMinutes = getLocalTimeMinutes(timezone, currentTime);

          // Check if notifications are enabled
          if (
            !isImmediateTransactionEvent &&
            prefs &&
            prefs.enable_nudges === false
          ) {
            return false;
          }

          // Check quiet hours unless immediate transaction event
          if (!isImmediateTransactionEvent) {
            if (
              prefs &&
              prefs.nudge_quiet_hours_start &&
              prefs.nudge_quiet_hours_end
            ) {
              const [startHour, startMinute] = prefs.nudge_quiet_hours_start
                .split(":")
                .map(Number);
              const [endHour, endMinute] = prefs.nudge_quiet_hours_end
                .split(":")
                .map(Number);

              const startMinutes = startHour * 60 + startMinute;
              const endMinutes = endHour * 60 + endMinute;

              // Handle quiet hours that span midnight
              if (startMinutes > endMinutes) {
                if (
                  currentTimeMinutes >= startMinutes ||
                  currentTimeMinutes <= endMinutes
                ) {
                  return false; // In quiet hours
                }
              } else {
                if (
                  currentTimeMinutes >= startMinutes &&
                  currentTimeMinutes <= endMinutes
                ) {
                  return false; // In quiet hours
                }
              }
            }
          }

          return true;
        });

        if (eligibleUserIds.length === 0) {
          // All users in quiet hours, retry later
          await supabase
            .from("notification_events")
            .update({ processing_started_at: null })
            .eq("id", event.id);
          continue;
        }

        // Get active devices for eligible users
        const { data: devices, error: devicesError } = await supabase
          .from("devices")
          .select("id, user_id, push_token, platform")
          .in("user_id", eligibleUserIds)
          // Treat NULL as active for legacy rows to avoid dropping deliveries.
          .or("is_active.is.true,is_active.is.null");

        if (devicesError) throw devicesError;
        if (!devices || devices.length === 0) {
          // Mark as sent (but no devices)
          await supabase
            .from("notification_events")
            .update({
              is_sent: true,
              sent_at: new Date().toISOString(),
              processing_started_at: null,
              error_message: "No active devices found",
            })
            .eq("id", event.id);
          continue;
        }

        // Send push notifications using FCM V1 API
        let eventSentCount = 0;
        let eventFailedCount = 0;

        // One text per recipient: names depend on what they may see.
        const pushes = new Map(
          await Promise.all(
            [...new Set<string>(devices.map((device) => device.user_id))].map(
              async (userId) => {
                const contact = contacts?.find((row) => row.user_id === userId);
                const details = await loadNotificationDetails(
                  supabase, message, userId,
                );
                const push = buildNotificationMessage(message, details, {
                  id: userId,
                  language: contact?.preferred_language,
                  timezone: contact?.preferred_timezone,
                });
                return [
                  userId,
                  { ...push, imageUrl: details.space?.coverImageUrl },
                ] as const;
              },
            ),
          ),
        );

        const pushPromises = devices.map(async (device) => {
          const push = pushes.get(device.user_id)!;
          const send = () => sendFCMv1Notification(
            device.push_token,
            push.title,
            push.body,
            push.data,
            accessToken,
            push.imageUrl,
            device.platform,
            device.user_id,
            () => {
              providerFailures++;
            },
          );

          const success = event.event_type === "file_import_status"
            ? await deliverFileImportPush(supabase, event.id, device.id, send)
            : await send();
          if (success) devicePushesSent++;

          return { device, success };
        });

        const results = await Promise.allSettled(pushPromises);

        for (const result of results) {
          if (result.status === "fulfilled" && result.value.success) {
            eventSentCount++;
          } else {
            eventFailedCount++;
          }
        }

        const delivered = eventSentCount > 0 && (event.event_type !== "file_import_status" || eventFailedCount === 0);
        // Update event as sent
        const { error: statusUpdateError } = await supabase
          .from("notification_events")
          .update({
            is_sent: delivered,
            went_out: eventSentCount > 0,
            sent_at: delivered ? new Date().toISOString() : null,
            processing_started_at: null,
            error_message: eventFailedCount > 0
              ? `Failed to send to ${eventFailedCount} devices`
              : null,
            payload: {
              ...event.payload,
              sent_count: eventSentCount,
              failed_count: eventFailedCount,
            },
          })
          .eq("id", event.id);
        if (statusUpdateError) {
          // The push went out but the event still looks claimed/undelivered,
          // so a later run may deliver it again.
          statusUpdateFailures++;
          firstStatusUpdateError ??= statusUpdateError;
        }

        if (eventSentCount > 0) {
          sentCount++;
        } else {
          failedCount++;
          errors.push(`Event ${event.id}: Failed to send to any device`);
        }
      } catch (error: any) {
        console.error(`Error processing event ${event.id}:`, error);
        await reportEdgeFunctionError({
          functionName: "households-process-notifications",
          error,
          code: "NOTIFICATION_EVENT_FAILED",
          phase: "process_single_event",
          retryable: true,
          userId: event.user_id,
          context: {
            step: "process_single_event",
            eventId: event.id,
            eventType: event.event_type,
            householdId: event.household_id,
          },
        });
        failedCount++;
        const errorMessage = error instanceof Error
          ? error.message
          : String(error);
        errors.push(`Event ${event.id}: ${errorMessage}`);

        // Update event with error
        await supabase
          .from("notification_events")
          .update({
            error_message: errorMessage,
            processing_started_at: null,
          })
          .eq("id", event.id);
      }
    }

    if (claimFailures > 0) {
      await reportEdgeFunctionError({
        functionName: "households-process-notifications",
        error: firstClaimError,
        code: "NOTIFICATION_CLAIM_FAILED",
        phase: "claim_event",
        retryable: true,
        context: { claimFailures, pendingEvents: unsentEvents.length },
      });
    }
    if (statusUpdateFailures > 0) {
      await reportEdgeFunctionError({
        functionName: "households-process-notifications",
        error: firstStatusUpdateError,
        code: "NOTIFICATION_STATUS_UPDATE_FAILED",
        phase: "mark_event_delivered",
        context: { statusUpdateFailures },
      });
    }
    if (providerFailures > 0) {
      // Single device failures are routine; a run where nothing reached
      // Firebase points to an outage or a configuration problem.
      await reportEdgeFunctionError({
        functionName: "households-process-notifications",
        error: new Error("FCM delivery failed"),
        severity: devicePushesSent === 0 ? "error" : "warning",
        code: "FCM_DELIVERY_FAILED",
        phase: "send_push",
        retryable: true,
        recovery: devicePushesSent === 0 ? "failed" : "degraded",
        context: { providerFailures, devicePushesSent },
      });
    }

    const response: ProcessNotificationsResponse = {
      success: true,
      processed: unsentEvents.length,
      sent: sentCount,
      failed: failedCount,
      errors: errors.slice(0, 10), // Limit error list to prevent huge responses
    };

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error: any) {
    console.error("Unexpected error:", error);
    await reportEdgeFunctionError({
      functionName: "households-process-notifications",
      error,
      context: {
        step: "unhandled",
      },
    });
    const errorMessage = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({
        success: false,
        processed: 0,
        sent: 0,
        failed: 0,
        errors: [errorMessage],
      } as ProcessNotificationsResponse),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));
