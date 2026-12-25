import { deliverFileImportPush } from "../shared/file-import-push.ts";
import { fileImportMessage } from "../shared/file-import-message.ts";
import {
  createNotificationTranslator,
  localizeNotificationCategory,
} from "../shared/notification-localization.ts";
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
import { buildLogExpenseReminderMessage } from "../shared/log-expense-reminder.ts";
import { buildRecurringReminderNotification } from "../shared/recurring-reminder-notification.ts";
import { getLocalTimeMinutes, isInQuietHours } from "../shared/timezone.ts";
import {
  buildFcmDeliveryContent,
  isServiceRoleRequest,
} from "../shared/notification-delivery.ts";
import { buildSpecialNotificationMessage } from "../shared/notification-special-messages.ts";
import { formatMoney } from "../shared/currency-symbols.ts";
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
    const deepLink = data.deep_link || buildDeepLink(data.event_type, data);
    const isWeb =
      typeof platform === "string" &&
      /^(web|webpush|web_push|browser)$/i.test(platform);

    const message = {
      message: {
        token: deviceToken,
        ...buildFcmDeliveryContent(
          title, body, { ...data, deep_link: deepLink }, isWeb, imageUrl,
        ),
        android: {
          priority: "high",
          notification: {
            ...(data.event_type === "file_import_status" ? { tag: data.event_id } : {}),
            channel_id: androidNotificationChannelId,
            click_action: androidNotificationClickAction,
            notification_priority: "PRIORITY_HIGH",
            proxy: "DENY",
            sound: "default",
          },
        },
        apns: {
          headers: {
            ...(data.event_type === "file_import_status" ? { "apns-collapse-id": data.event_id } : {}),
            "apns-topic": iosBundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
          },
          payload: {
            ...data,
            deep_link: deepLink,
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

function buildDeepLink(
  eventType: string | undefined,
  data: Record<string, string>,
): string {
  const appScheme = "moneko://";

  switch (eventType) {
    case "expense_added":
    case "expense_edited":
    case "income_added":
    case "income_edited":
    case "income_acknowledged":
      if (data.expense_id) {
        return `${appScheme}expense/${data.expense_id}`;
      }
      if (data.household_id) {
        return `${appScheme}household/${data.household_id}`;
      }
      return `${appScheme}home`;

    case "expense_deleted":
      return data.household_id
        ? `${appScheme}household/${data.household_id}`
        : `${appScheme}home`;

    case "budget_warn":
    case "budget_alert":
      return data.budget_id
        ? `${appScheme}budget/${data.budget_id}`
        : `${appScheme}pockets`;

    case "split_created":
      if (data.split_group_id) {
        return `${appScheme}split/${data.split_group_id}`;
      }
      if (data.split_id) {
        return `${appScheme}split/${data.split_id}`;
      }
      if (data.household_id) {
        return `${appScheme}household/${data.household_id}`;
      }
      return `${appScheme}home`;

    case "split_settled":
    case "settlement_completed":
    case "invite_accepted":
    case "member_joined":
    case "member_left":
    case "member_removed":
    case "member_reminded":
      return data.household_id
        ? `${appScheme}household/${data.household_id}`
        : `${appScheme}home`;

    case "invite_reminder_inviter":
      return data.household_id
        ? `${appScheme}household/${data.household_id}/settings?tab=2`
        : `${appScheme}home`;

    case "invite_reminder_invitee":
      return data.invite_token
        ? `${appScheme}households/join?token=${encodeURIComponent(
            data.invite_token,
          )}`
        : `${appScheme}home`;

    case "recurring_reminder":
      return data.recurring_id
        ? `${appScheme}recurring/${data.recurring_id}`
        : data.expense_id
          ? `${appScheme}recurring/${data.expense_id}`
          : `${appScheme}recurring`;

    case "log_expense_reminder":
      return `${appScheme}expenses/log`;

    default:
      return `${appScheme}home`;
  }
}

function normalizeNotificationPayloadData(
  payloadData: Record<string, string>,
  messageData: Record<string, string>,
): Record<string, string> {
  const merged = {
    ...payloadData,
    ...messageData,
  };

  const parseObject = (value: string | undefined): Record<string, unknown> => {
    if (!value) return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };

  const nestedExpenseData = parseObject(merged.expense_data);
  const nestedPayload = parseObject(merged.payload);

  const readValue = (...keys: string[]): string | null => {
    for (const key of keys) {
      const direct = merged[key];
      if (typeof direct === "string" && direct.trim().length > 0) {
        return direct.trim();
      }

      const fromExpense = nestedExpenseData[key];
      if (fromExpense != null && String(fromExpense).trim().length > 0) {
        return String(fromExpense).trim();
      }

      const fromPayload = nestedPayload[key];
      if (fromPayload != null && String(fromPayload).trim().length > 0) {
        return String(fromPayload).trim();
      }
    }
    return null;
  };

  const normalized = { ...merged };
  const expenseId = readValue("expense_id", "transaction_id", "id");
  const splitGroupId = readValue("split_group_id", "split_id");
  const recurringId = readValue("recurring_id", "expense_id");
  const budgetId = readValue("budget_id");
  const inviteToken = readValue("invite_token");
  const householdId = readValue("household_id");

  if (expenseId) normalized.expense_id = expenseId;
  if (splitGroupId) {
    normalized.split_group_id = splitGroupId;
    if (!normalized.split_id || normalized.split_id.trim().length === 0) {
      normalized.split_id = splitGroupId;
    }
  }
  if (recurringId) {
    normalized.recurring_id = recurringId;
  }
  if (budgetId) normalized.budget_id = budgetId;
  if (inviteToken) normalized.invite_token = inviteToken;
  if (householdId) normalized.household_id = householdId;

  return normalized;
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
      .order("created_at", { ascending: true })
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
        const { data: claimed, error: claimError } = await supabase.rpc(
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

        if (event.event_type === "recurring_reminder") {
          // Resolved, stopped, unscheduled or no-longer-authorized occurrences
          // are not delivered; the database owns that decision.
          const { data: deliverable, error: deliverableError } = await supabase
            .rpc("is_recurring_reminder_deliverable_v1", {
              p_event_id: event.id,
            });
          if (deliverableError) throw deliverableError;
          if (deliverable !== true) {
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
        const messageNow = new Date();
        const { data: messageData } = buildQueuedNotificationMessage(
          event, "en", messageNow,
        );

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
          case "capture_plus_required":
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
                    error_message: "Invitation no longer open",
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
        const isLogExpenseReminder =
          event.event_type === "log_expense_reminder";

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
            if (isLogExpenseReminder) {
              const quietStart = Number.isFinite(
                  Number(event.payload?.quiet_start),
                )
                ? Number(event.payload.quiet_start)
                : 22;
              const quietEnd = Number.isFinite(Number(event.payload?.quiet_end))
                ? Number(event.payload.quiet_end)
                : 8;
              const timezone = event.payload?.timezone as string | undefined;
              const localMinutes = getLocalTimeMinutes(timezone, currentTime);
              if (isInQuietHours(localMinutes, quietStart, quietEnd)) {
                return false;
              }
            } else if (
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

        // Fetch household cover image for richer notifications
        let imageUrl: string | undefined = undefined;
        if (event.household_id) {
          try {
            const { data: hh } = await supabase
              .from("households")
              .select("cover_image_url")
              .eq("id", event.household_id)
              .maybeSingle();
            if (
              hh?.cover_image_url &&
              /^https?:\/\//i.test(hh.cover_image_url)
            ) {
              imageUrl = hh.cover_image_url as string;
            }
          } catch (_) {}
        }

        // Send push notifications using FCM V1 API
        let eventSentCount = 0;
        let eventFailedCount = 0;

        const payloadData = event.payload &&
            typeof event.payload === "object" &&
            !Array.isArray(event.payload)
          ? Object.fromEntries(
            Object.entries(event.payload).map(([k, v]) => [
              k,
              v != null && typeof v === "object"
                ? JSON.stringify(v)
                : String(v),
            ]),
          )
          : {};
        const normalizedPayloadData = normalizeNotificationPayloadData(
          payloadData,
          messageData,
        );
        const mergedData = {
          ...normalizedPayloadData,
          deep_link: payloadData.deep_link ||
            messageData.deep_link ||
            buildDeepLink(event.event_type, {
              ...normalizedPayloadData,
            }),
        };

        const pushPromises = devices.map(async (device) => {
          const contact = contacts?.find((row) =>
            row.user_id === device.user_id
          );
          const { title, body } = buildQueuedNotificationMessage(
            event,
            contact?.preferred_language,
            messageNow,
            contact?.preferred_timezone,
          );
          const send = () => sendFCMv1Notification(
            device.push_token,
            title,
            body,
            {
              event_type: event.event_type,
              household_id: event.household_id || "",
              event_id: event.id,
              ...mergedData,
            },
            accessToken,
            imageUrl,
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

function buildQueuedNotificationMessage(
  event: {
    event_type: string;
    payload: Record<string, unknown> & {
      expense_data?: Record<string, unknown>;
    };
  },
  language = "en",
  now = new Date(),
  timezone?: string | null,
) {
  const { t } = createNotificationTranslator(language);
  let title = "";
  let body = "";
  let messageData: Record<string, string> = {};
  const payloadExpenseData = event.payload?.expense_data &&
      typeof event.payload.expense_data === "object" &&
      !Array.isArray(event.payload.expense_data)
    ? event.payload.expense_data
    : {};
  const isRecurringEvent = event.payload?.is_recurring === true ||
    payloadExpenseData.is_recurring === true;
  switch (event.event_type) {
    case "file_import_status": {
      const message = fileImportMessage(event.payload, language);
      return { ...message, data: { deep_link: "moneko://import" } };
    }
    case "invite_accepted":
    case "member_joined": {
      const memberName = (event.payload?.member_name ||
        t("Someone")) as string;
      title = t("🎉 New Member!");
      body = t`${memberName} just joined your household "${
        event.payload.household_name || t("household")
      }"`;
      // Target all household members except the joiner
      break;
    }
    case "member_left":
    case "member_removed": {
      const memberName = (event.payload?.member_name ||
        t("A member")) as string;
      title = t("👋 Member Left");
      body = t`${memberName} has left "${
        event.payload.household_name || t("household")
      }"`;
      break;
    }
    case "member_reminded": {
      const senderName = (event.payload?.sender_name ||
        t("A member")) as string;
      const householdName = (event.payload?.household_name ||
        t("your household")) as string;
      const customMessage = (event.payload?.message || "") as string;

      title = t("🔔 Household Reminder");
      body = customMessage.trim().length > 0
        ? t`${senderName} reminded you in "${householdName}": ${customMessage.trim()}`
        : t`${senderName} reminded you about "${householdName}"`;
      break;
    }
    case "split_created":
      title = t("💰 New Expense Split");
      body = t`A new expense has been split in "${
        event.payload.household_name || t("household")
      }"`;
      break;
    case "capture_plus_required":
    case "settlement_completed":
      return buildSpecialNotificationMessage(
        event.event_type, event.payload, language,
      );
    case "split_settled":
      title = t("✅ Split Settled");
      body = t`An expense split has been marked as settled`;
      break;
    case "expense_added":
      {
        const batchCount = Number(event.payload?.batch_count ?? 0);
        const recurringCount = Number(
          event.payload?.recurring_count ?? 0,
        );
        const isRecurring = isRecurringEvent;
        if (batchCount > 1) {
          title = t("💸 Expenses Added");
          const recurringSuffix = recurringCount > 0
            ? recurringCount === batchCount
              ? t(" (all recurring)")
              : t` (${recurringCount} recurring)`
            : "";
          body =
            t`${batchCount} expenses were added in your household${recurringSuffix}`;
        } else {
          title = isRecurring
            ? t("🔁 New Recurring Expense Added")
            : t("💸 New Expense Added");
          body = isRecurring
            ? t`A new recurring expense was added in your household`
            : t`A new expense was added in your household`;
        }
      }
      break;
    case "expense_edited":
      if (isRecurringEvent) {
        title = t("🔁 Recurring Expense Updated");
        body = t`A recurring expense was modified in your household`;
      } else {
        title = t("✏️ Expense Updated");
        body = t`An expense was modified in your household`;
      }
      break;
    case "expense_deleted":
      {
        const batchCount = Number(event.payload?.batch_count ?? 0);
        const recurringCount = Number(
          event.payload?.recurring_count ?? 0,
        );
        const isRecurring = isRecurringEvent;
        if (batchCount > 1) {
          title = t("🗑️ Expenses Deleted");
          const recurringSuffix = recurringCount > 0
            ? recurringCount === batchCount
              ? t(" (all recurring)")
              : t` (${recurringCount} recurring)`
            : "";
          body =
            t`${batchCount} expenses were deleted in your household${recurringSuffix}`;
        } else {
          title = isRecurring
            ? t("🔁 Recurring Expense Deleted")
            : t("🗑️ Expense Deleted");
          body = isRecurring
            ? t`A recurring expense was deleted in your household`
            : t`An expense was deleted in your household`;
        }
      }
      break;
    case "income_added": {
      const batchCount = Number(event.payload?.batch_count ?? 0);
      const recurringCount = Number(event.payload?.recurring_count ?? 0);
      const isRecurring = isRecurringEvent;
      if (batchCount > 1) {
        title = t("💰 Income Added");
        const recurringSuffix = recurringCount > 0
          ? recurringCount === batchCount
            ? t(" (all recurring)")
            : t` (${recurringCount} recurring)`
          : "";
        body =
          t`${batchCount} income entries were added in your household${recurringSuffix}`;
      } else {
        title = isRecurring
          ? t("🔁 Recurring Income Added")
          : t("💰 Income Added");
        body = isRecurring
          ? t`A new recurring income entry was added in your household`
          : t`A new income entry was added in your household`;
      }
      break;
    }
    case "income_edited":
      if (isRecurringEvent) {
        title = t("🔁 Recurring Income Updated");
        body = t`A recurring income entry was modified in your household`;
      } else {
        title = t("✏️ Income Updated");
        body = t`An income entry was modified in your household`;
      }
      break;
    case "income_acknowledged": {
      const acknowledgerName = String(
        payloadExpenseData.acknowledger_name || t("Someone"),
      );
      const amount = formatMoney(
        Number(payloadExpenseData.amount_cents ?? 0),
        payloadExpenseData.currency as string | undefined,
      );
      const rawCategory = String(payloadExpenseData.category || t("income"));
      const category = localizeNotificationCategory(rawCategory, language) ?? rawCategory;
      title = acknowledgerName;
      body = t`acknowledged your ${amount} ${category} income`;
      break;
    }
    case "recurring_reminder": {
      const recurringReminder = buildRecurringReminderNotification(
        event.payload ?? {},
        now,
        language,
        timezone,
      );
      title = recurringReminder.title;
      body = recurringReminder.body;
      messageData = recurringReminder.data;
      break;
    }
    case "invite_reminder_inviter": {
      const householdName = (event.payload?.household_name ||
        t("your household")) as string;
      const inviteeName = (event.payload?.invitee_name ||
        event.payload?.invited_email ||
        t("your invitee")) as string;

      title = t("⏰ Invitation Reminder");
      body = t`${inviteeName} has not joined "${householdName}" yet`;
      break;
    }
    case "invite_reminder_invitee": {
      const householdName = (event.payload?.household_name ||
        t("a household")) as string;
      const inviterName = (event.payload?.inviter_name ||
        t("Someone")) as string;

      title = t("📨 Invitation Reminder");
      body = t`${inviterName} invited you to join "${householdName}"`;
      break;
    }
    case "log_expense_reminder": {
      const reminderMessage = buildLogExpenseReminderMessage(
        event.payload ?? {},
        language,
        now,
      );
      title = reminderMessage.title;
      body = reminderMessage.body;
      messageData = reminderMessage.data;
      break;
    }
    case "pockets_month_review": {
      const cycleLabel = String(
        event.payload?.financial_cycle_label || t("this cycle"),
      );
      title = t`Review your ${cycleLabel} plan`;
      body = t("Review and update your pockets whenever you are ready.");
      messageData = {
        type: "openPocketsPage",
        action: "openPocketsPage",
        cycle_start: String(event.payload?.cycle_start || ""),
        deep_link: "moneko://pockets",
      };
      break;
    }
    case "budget_warn":
    case "budget_alert": {
      const percentage = Number(event.payload?.percentage_used ?? 0);
      title = event.event_type === "budget_alert"
        ? t("Purr-suasive Nudge! 😸")
        : t("Budget Boop! 🐾");
      body = event.event_type === "budget_alert"
        ? t`Your ${
          String(
            event.payload?.currency || "",
          )
        } budget has reached ${
          percentage.toFixed(
            0,
          )
        }%. Time to pause and review!`
        : t`Your ${
          String(
            event.payload?.currency || "",
          )
        } budget has used ${
          percentage.toFixed(
            0,
          )
        }%. Keep an eye on spending!`;
      break;
    }
  }
  return { title, body, data: messageData };
}
