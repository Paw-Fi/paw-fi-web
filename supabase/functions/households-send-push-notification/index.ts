import { deliverFileImportPush } from "../shared/file-import-push.ts";
import { fileImportMessage } from "../shared/file-import-message.ts";
import {
  createNotificationTranslator,
  localizeNotificationCategory,
} from "../shared/notification-localization.ts";
import { createEmailTranslator } from "../shared/automated-email-localization.ts";
/// <reference lib="deno.ns" />

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import {
  formatMoney,
  formatMoneyNumber,
  getCurrencySymbol,
} from "../shared/currency-symbols.ts";
import { sendUserEmail } from "../shared/email-service.ts";
import { notificationTemplate } from "../shared/email-templates.ts";
import {
  getInviteReminderDelivery,
  isInviteReminder,
} from "../shared/invite-reminders.ts";
import { buildLogExpenseReminderMessage } from "../shared/log-expense-reminder.ts";
import { buildRecurringReminderNotification } from "../shared/recurring-reminder-notification.ts";
import { getLocalTimeMinutes, isInQuietHours } from "../shared/timezone.ts";
import { resolveUserDisplayName as resolveEmailDisplayName } from "../shared/user-display-name.ts";
import {
  buildFcmDeliveryContent,
  buildNotificationDeepLink,
  isServiceRoleRequest,
  shouldSkipPushEvent,
} from "../shared/notification-delivery.ts";
import {
  buildSpecialNotificationMessage,
  getSettlementNote,
} from "../shared/notification-special-messages.ts";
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

async function sendPocketsMonthReviewEmail({
  userId,
  notificationEventId,
  cycleLabel,
}: {
  userId: string;
  notificationEventId: string;
  cycleLabel: string;
}): Promise<boolean> {
  const { data: user, error } = await supabase
    .from("users")
    .select("email, full_name")
    .eq("id", userId)
    .maybeSingle();

  const email = typeof user?.email === "string" ? user.email.trim() : "";
  if (error || !email) {
    console.warn("[send-push] Pocket review email skipped: no recipient", {
      notificationEventId,
      userId,
      error: error?.message,
    });
    return false;
  }

  const displayName = resolveEmailDisplayName(user?.full_name, email, "");
  const pocketsLink = "moneko://pockets";
  const localizedCopy = (language: string) => {
    const { t } = createEmailTranslator(language);
    return {
      subject: t("Your new budget cycle starts today ✨"),
      preheader: t(
        "See how last cycle went and let Moneko AI plan your next one.",
      ),
      title: t`A fresh start for ${cycleLabel} ✨`,
      message: t(
        "Your new budget cycle is here! Moneko AI can review how you did last cycle, spot where your money went, and help you build personalized Pockets and budgets for the weeks ahead.",
      ),
      actionUrl: pocketsLink,
      actionText: t("Build My New Plan"),
      supportingMessage: t(
        "Start with what worked, adjust what didn’t, and make this cycle even better.",
      ),
      priority: "medium" as const,
    };
  };
  const template = notificationTemplate({
    name: displayName,
    ...localizedCopy("en"),
    localizedCopy,
  });
  const result = await sendUserEmail(
    email,
    displayName,
    template,
    `pockets-month-review:${notificationEventId}`,
  );

  if (!result.success) {
    console.error("[send-push] Pocket review email failed", {
      notificationEventId,
      userId,
      error: result.error,
    });
  }
  return result.success;
}

interface NotificationPayload {
  notification_event_id: string;
  household_id: string;
  user_id: string;
  event_type: string;
  payload: Record<string, any>;
}

interface FCMv1Message {
  message: {
    token: string;
    notification?: {
      title: string;
      body: string;
      image?: string;
    };
    data?: Record<string, string>;
    android?: {
      priority: string;
      notification: {
        sound: string;
        color?: string;
        click_action?: string;
        channel_id?: string;
      };
    };
    apns?: {
      headers?: Record<string, string>;
      payload: {
        aps: {
          sound: string;
          ["mutable-content"]?: number;
          badge?: number;
          category?: string;
          alert?: {
            title: string;
            body: string;
          };
        };
        deep_link?: string;
        click_action?: string;
      };
      // Note: apns.fcm_options does NOT support `link`. Use WebPush only.
      // Keeping type for allowed fields per FCM v1 schema.
      fcm_options?: {
        analytics_label?: string;
        image?: string;
      };
    };
    webpush?: {
      headers?: Record<string, string>;
      data?: Record<string, string>;
    };
  };
}

type RecipientSplitContext = {
  isSplitForRecipient: boolean;
  shareCents: number | null;
  totalCents: number | null;
  currency: string | null;
};

type SettlementNoteLookup = {
  householdId: string;
  actorUserId: string;
  otherUserId: string;
  amountCents?: number | null;
  currency?: string | null;
};

async function getRecipientSplitContext(
  expenseId: string,
  targetUserId: string,
): Promise<RecipientSplitContext> {
  try {
    // Get split group id and expense totals
    const { data: group } = await supabase
      .from("expense_split_groups")
      .select("id, currency, total_amount_cents, expense_id")
      .eq("expense_id", expenseId)
      .maybeSingle();

    if (!group) {
      return {
        isSplitForRecipient: false,
        shareCents: null,
        totalCents: null,
        currency: null,
      };
    }

    const { data: line } = await supabase
      .from("expense_split_lines")
      .select("amount_cents")
      .eq("split_group_id", group.id)
      .eq("user_id", targetUserId)
      .maybeSingle();

    const share = line?.amount_cents ?? 0;
    return {
      isSplitForRecipient: share > 0,
      shareCents: share,
      totalCents: group.total_amount_cents ?? null,
      currency: group.currency ?? null,
    };
  } catch (_) {
    return {
      isSplitForRecipient: false,
      shareCents: null,
      totalCents: null,
      currency: null,
    };
  }
}

function getSettlementAmountCents(payload: Record<string, any>): number | null {
  const rawAmount =
    payload.amount_cents ?? payload.amounts_before?.net_pay_cents;
  const amount = Number(rawAmount);
  if (!Number.isFinite(amount)) return null;
  const normalized = Math.abs(amount);
  return normalized > 0 ? normalized : null;
}


async function resolveUserDisplayName(userId?: string): Promise<string | null> {
  if (!userId || userId.trim().length === 0) return null;
  try {
    const { data, error } = await supabase
      .from("users")
      .select("full_name, email")
      .eq("id", userId)
      .maybeSingle();
    if (error) return null;
    const fullName =
      typeof data?.full_name === "string" ? data.full_name.trim() : "";
    if (fullName.length > 0) return fullName;
    const email = typeof data?.email === "string" ? data.email.trim() : "";
    return email.length > 0 ? email : null;
  } catch (_) {
    return null;
  }
}

async function resolveSettlementNote(
  lookup: SettlementNoteLookup,
): Promise<string | null> {
  try {
    let query = supabase
      .from("household_settlement_events")
      .select("settlement_note")
      .eq("household_id", lookup.householdId)
      .eq("actor_user_id", lookup.actorUserId)
      .or(
        `payer_user_id.eq.${lookup.otherUserId},participant_user_id.eq.${lookup.otherUserId}`,
      );

    if (lookup.amountCents && lookup.amountCents > 0) {
      query = query.eq("amount_cents", lookup.amountCents);
    }
    if (lookup.currency && lookup.currency.trim().length > 0) {
      query = query.eq("currency", lookup.currency.trim().toUpperCase());
    }

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return null;
    const note =
      typeof data?.settlement_note === "string"
        ? data.settlement_note.trim()
        : "";
    return note.length > 0 ? note : null;
  } catch (_) {
    return null;
  }
}

async function enrichSettlementPayload(
  payload: Record<string, any>,
  householdId?: string,
): Promise<Record<string, any>> {
  const actorId =
    payload.actor_user_id || payload.from_user_id || payload.settled_by_user_id;
  const otherUserId = payload.to_user_id;
  const rawActorName =
    typeof payload.actor_name === "string" ? payload.actor_name.trim() : "";
  const existingActorName =
    rawActorName && rawActorName.toLowerCase() !== "someone"
      ? rawActorName
      : "";
  const existingNote = getSettlementNote(payload);

  let actorName = existingActorName;
  let settlementNote = existingNote;

  if (!actorName && typeof actorId === "string") {
    const resolved = await resolveUserDisplayName(actorId);
    if (resolved) actorName = resolved;
  }

  if (
    !settlementNote &&
    householdId &&
    typeof actorId === "string" &&
    typeof otherUserId === "string"
  ) {
    const amountCents = getSettlementAmountCents(payload);
    const currency =
      typeof payload.currency === "string" ? payload.currency : null;
    const resolved = await resolveSettlementNote({
      householdId,
      actorUserId: actorId,
      otherUserId,
      amountCents,
      currency,
    });
    if (resolved) settlementNote = resolved;
  }

  if (!actorName && !settlementNote) return payload;

  return {
    ...payload,
    ...(actorName ? { actor_name: actorName } : {}),
    ...(settlementNote ? { settlement_note: settlementNote } : {}),
  };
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
    // Parse service account JSON
    const serviceAccount = JSON.parse(firebaseServiceAccount);

    // JWT header
    const header = {
      alg: "RS256",
      typ: "JWT",
      kid: serviceAccount.private_key_id,
    };

    // JWT claims
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: serviceAccount.client_email,
      sub: serviceAccount.client_email,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600, // 1 hour
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    };

    // Create JWT using Web Crypto API (Deno native)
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

    // Import private key (robustly handle escaped newlines and PEM parsing)
    let privateKeyPem: string = serviceAccount.private_key as string;
    if (!privateKeyPem) {
      console.error("[fcm-v1] Service account missing private_key");
      return null;
    }
    // Convert literal \n to real newlines if needed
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

    // Sign the JWT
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

    // Exchange JWT for access token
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
 * Includes deep linking for direct navigation to specific screens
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
    // Build deep link for navigation
    const deepLink =
      data.deep_link || buildNotificationDeepLink(data.event_type, data);
    const isWeb =
      typeof platform === "string" &&
      /^(web|webpush|web_push|browser)$/i.test(platform);

    // Enhanced data payload with deep link and click action
    const enhancedData = {
      ...data,
      click_action: "FLUTTER_NOTIFICATION_CLICK",
      deep_link: deepLink || "/home",
    };

    const deliveryContent = buildFcmDeliveryContent(
      title,
      body,
      enhancedData,
      isWeb,
      imageUrl,
    );
    const message: FCMv1Message = {
      message: {
        token: deviceToken,
        ...deliveryContent,
        android: {
          priority: "high",
          notification: {
            sound: "default",
            // Brand accent color (affects small icon/accents on many Android versions)
            ...(data.event_type === "file_import_status" ? { tag: data.notification_id } : {}),
            color: "#7458FF",
            // Android: click_action triggers intent filter in AndroidManifest
            click_action: "FLUTTER_NOTIFICATION_CLICK",
            // channel_id for notification channels (Android 8+)
            channel_id: "household_updates",
          },
        },
        apns: {
          headers: {
            ...(data.event_type === "file_import_status" ? { "apns-collapse-id": data.notification_id } : {}),
            "apns-topic": iosBundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
          },
          payload: {
            aps: {
              sound: "default",
              // iOS: category for notification actions
              category: "EXPENSE_NOTIFICATION",
              ...(imageUrl ? { ["mutable-content"]: 1 } : {}),
              // Alert dictionary for rich notifications
              alert: {
                title,
                body,
              },
            },
            // Custom data for deep linking (accessible in Flutter)
            deep_link: deepLink || "/home",
            click_action: "FLUTTER_NOTIFICATION_CLICK",
          },
          // iOS: Only allowed fields; no `link`. Use image if provided and set mutable-content above.
          fcm_options: imageUrl ? { image: imageUrl } : undefined,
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

      // Handle specific errors
      // Deactivate token ONLY for actual token issues (UNREGISTERED/NOT_FOUND), not for generic INVALID_ARGUMENT
      let isTokenRejected = false;
      try {
        const parsed = JSON.parse(errorText);
        const status = parsed?.error?.status || "";
        const message = parsed?.error?.message || "";
        const details = parsed?.error?.details || [];
        const hasUnregistered =
          status === "NOT_FOUND" ||
          details?.some((d: any) => d?.errorCode === "UNREGISTERED") ||
          /UNREGISTERED/i.test(message) ||
          /No matching registration token/i.test(message) ||
          /Requested entity was not found/i.test(message);
        if (hasUnregistered) {
          isTokenRejected = true;
          console.warn(
            "[fcm-v1] Invalid or expired device token - deactivating",
          );
          try {
            let deactivateQuery = supabase
              .from("devices")
              .update({
                is_active: false,
                updated_at: new Date().toISOString(),
              })
              .eq("push_token", deviceToken);
            if (targetUserId) {
              deactivateQuery = deactivateQuery.eq("user_id", targetUserId);
            }
            await deactivateQuery;
          } catch (e) {
            console.error("[fcm-v1] Failed to deactivate device token:", e);
          }
        }
      } catch (_) {
        // If parsing fails, do not deactivate blindly
      }

      if (!isTokenRejected) onProviderFailure?.();
      return false;
    }
  } catch (error) {
    console.error("[fcm-v1] Error sending notification:", error);
    onProviderFailure?.();
    return false;
  }
}

serve(withEdgeErrorReporting("households-send-push-notification", async (req: Request) => {
  const url = new URL(req.url);
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);
  let activeNotificationEventId: string | undefined;
  // The recipient, once the stored event is loaded: the affected user of a
  // failed delivery (unknown while the event itself cannot be read).
  let activeRecipientUserId: string | undefined;

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // Health check endpoint for quick verification
  if (req.method === "GET" && url.pathname.endsWith("/health")) {
    return new Response(
      JSON.stringify({
        ok: true,
        service: "households-send-push-notification",
        ts: new Date().toISOString(),
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  try {
    // Only allow POST requests
    if (req.method !== "POST") {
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

    // Database Webhooks include the inserted row, while legacy callers send the id.
    // Always reload the event so request data cannot override its recipient or payload.
    const raw = await req.json();

    // Database Webhooks envelope detection
    const isDbWebhook =
      raw && typeof raw === "object" && "type" in raw && "record" in raw;

    const requestedEventId = isDbWebhook
      ? raw.record?.id
      : raw.notification_event_id;
    activeNotificationEventId = requestedEventId;

    if (!requestedEventId) {
      return new Response(
        JSON.stringify({ error: "Missing notification_event_id" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { data: storedEvent, error: storedEventError } = await supabase
      .from("notification_events")
      .select("id, household_id, user_id, event_type, payload, is_sent")
      .eq("id", requestedEventId)
      .maybeSingle();

    if (storedEventError) {
      await reportEdgeFunctionError({
        functionName: "households-send-push-notification",
        error: storedEventError,
        code: "NOTIFICATION_EVENT_READ_FAILED",
        phase: "load_event",
        retryable: true,
        context: { eventId: requestedEventId },
      });
      return new Response(
        JSON.stringify({ error: "Failed to load notification event" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    if (!storedEvent) {
      return new Response(
        JSON.stringify({ error: "Notification event not found" }),
        {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const body: NotificationPayload = {
      notification_event_id: storedEvent.id,
      household_id: storedEvent.household_id,
      user_id: storedEvent.user_id,
      event_type: storedEvent.event_type,
      payload: storedEvent.payload ?? {},
    };

    const {
      notification_event_id,
      household_id,
      user_id,
      event_type,
      payload,
    } = body;
    activeRecipientUserId = user_id;

    console.log("[send-push] Incoming request", {
      method: req.method,
      path: url.pathname,
      source: isDbWebhook ? "database-webhook" : "direct",
      id: notification_event_id,
      user: user_id,
      household: household_id,
      type: event_type,
    });

    // Diagnostic: environment alignment
    const saMeta = getServiceAccountMeta();
    console.log("[send-push] Config diag", {
      firebaseProjectId: firebaseProjectIdEnv,
      serviceAccountProjectId: saMeta?.project_id,
      serviceAccountEmail: redact(saMeta?.client_email),
      serviceAccountKeyId: redact(saMeta?.private_key_id),
      apnsTopic: iosBundleId,
    });

    // Validate required fields
    if (!notification_event_id || !user_id || !event_type) {
      return new Response(
        JSON.stringify({ error: "Missing required fields" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (storedEvent.is_sent) {
      console.log(
        "[send-push] Event already sent; skipping duplicate delivery",
        notification_event_id,
      );
      return new Response(
        JSON.stringify({ success: true, skipped: "already_sent" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const expiresAt =
      event_type === "pockets_month_review" &&
      typeof payload.expires_at === "string"
        ? Date.parse(payload.expires_at)
        : Number.NaN;
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
      await supabase
        .from("notification_events")
        .update({
          is_sent: true,
          sent_at: new Date().toISOString(),
          delivery_error: "Pocket month review expired before delivery",
        })
        .eq("id", notification_event_id);
      return new Response(
        JSON.stringify({ success: true, skipped: "expired" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (shouldSkipPushEvent(event_type)) {
      await supabase
        .from("notification_events")
        .update({
          is_sent: true,
          sent_at: new Date().toISOString(),
          delivery_error: "Push not applicable for this event type",
        })
        .eq("id", notification_event_id);
      return new Response(
        JSON.stringify({ success: true, skipped: "non_push_event" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { data: claimed, error: claimError } = await supabase.rpc(
      "claim_notification_event",
      { p_event_id: notification_event_id },
    );
    if (claimError) {
      throw claimError;
    }
    if (claimed !== true) {
      return new Response(
        JSON.stringify({ success: true, skipped: "already_processing" }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // This reminder has an email counterpart. Send it after claiming the event
    // so retries share the event-scoped idempotency key, even when no device is
    // registered or Firebase delivery needs the fallback worker.
    const pocketReviewEmailSent =
      event_type === "pockets_month_review"
        ? await sendPocketsMonthReviewEmail({
            userId: user_id,
            notificationEventId: notification_event_id,
            cycleLabel: String(payload.financial_cycle_label || "this cycle"),
          })
        : false;

    // Check if FCM is configured
    if (!firebaseServiceAccount || !firebaseProjectId) {
      console.warn(
        "[send-push] Firebase not configured (missing FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID)",
      );
      await reportEdgeFunctionError({
        functionName: "households-send-push-notification",
        error: new Error("Firebase not configured"),
        code: "FCM_NOT_CONFIGURED",
        phase: "check_configuration",
        userId: user_id,
        context: { eventId: notification_event_id, eventType: event_type },
      });

      await supabase
        .from("notification_events")
        .update({
          last_retry_at: new Date().toISOString(),
          processing_started_at: null,
          delivery_error: "Firebase not configured",
        })
        .eq("id", notification_event_id);

      return new Response(
        JSON.stringify({
          success: false,
          error: "Firebase not configured",
          pocket_review_email_sent: pocketReviewEmailSent,
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Get OAuth access token
    const accessToken = await getAccessToken();
    if (!accessToken) {
      console.error("[send-push] Failed to obtain access token");
      await reportEdgeFunctionError({
        functionName: "households-send-push-notification",
        error: new Error("Failed to obtain FCM access token"),
        code: "FCM_AUTH_FAILED",
        phase: "get_access_token",
        retryable: true,
        userId: user_id,
        context: {
          step: "get_access_token",
          notification_event_id,
          event_type,
        },
      });

      await supabase
        .from("notification_events")
        .update({
          retry_count: 1,
          last_retry_at: new Date().toISOString(),
          processing_started_at: null,
          delivery_error: "Failed to obtain access token",
        })
        .eq("id", notification_event_id);

      return new Response(
        JSON.stringify({
          success: false,
          error: "Authentication failed",
          pocket_review_email_sent: pocketReviewEmailSent,
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const isImmediateTransactionEvent =
      event_type === "expense_added" ||
      event_type === "expense_edited" ||
      event_type === "expense_deleted" ||
      event_type === "income_added" ||
      event_type === "income_edited" ||
      event_type === "income_acknowledged";
    const isLogExpenseReminder = event_type === "log_expense_reminder";

    // Get user's notification preferences
    let prefsQuery = supabase
      .from("sharing_prefs")
      .select("enable_nudges, nudge_quiet_hours_start, nudge_quiet_hours_end")
      .eq("user_id", user_id);
    prefsQuery = household_id
      ? prefsQuery.eq("household_id", household_id)
      : prefsQuery.is("household_id", null);
    const { data: prefs, error: prefsError } = await prefsQuery.maybeSingle();
    if (prefsError && event_type === "file_import_status") {
      throw new Error("Import notification preferences unavailable");
    }
    const { data: contact, error: contactError } = await supabase
      .from("user_contacts")
      .select("preferred_timezone, preferred_language")
      .eq("user_id", user_id)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (contactError) {
      throw new Error("Failed to load notification language preference");
    }

    // Check if notifications are disabled for this user
    if (!isImmediateTransactionEvent && prefs && !prefs.enable_nudges) {
      console.log("[send-push] User has disabled notifications");
      await supabase
        .from("notification_events")
        .update({
          is_sent: true,
          sent_at: new Date().toISOString(),
          processing_started_at: null,
        })
        .eq("id", notification_event_id);

      return new Response(
        JSON.stringify({
          success: true,
          skipped: "User disabled notifications",
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Check quiet hours (skip for immediate transaction events)
    if (!isImmediateTransactionEvent) {
      if (isLogExpenseReminder) {
        const now = new Date();
        const quietStart = Number.isFinite(Number(payload.quiet_start))
          ? Number(payload.quiet_start)
          : 22;
        const quietEnd = Number.isFinite(Number(payload.quiet_end))
          ? Number(payload.quiet_end)
          : 8;
        const timezone = payload.timezone as string | undefined;
        const localMinutes = getLocalTimeMinutes(timezone, now);
        if (isInQuietHours(localMinutes, quietStart, quietEnd)) {
          console.log(
            "[send-push] Log expense reminder in quiet hours, will retry later",
          );
          await supabase
            .from("notification_events")
            .update({
              retry_count: 1,
              last_retry_at: new Date().toISOString(),
              processing_started_at: null,
            })
            .eq("id", notification_event_id);

          return new Response(
            JSON.stringify({ success: true, skipped: "Quiet hours" }),
            {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      } else if (
        prefs &&
        prefs.nudge_quiet_hours_start &&
        prefs.nudge_quiet_hours_end
      ) {
        const now = new Date();
        const currentTime = getLocalTimeMinutes(
          contact?.preferred_timezone as string | undefined,
          now,
        );

        const startParts = prefs.nudge_quiet_hours_start.split(":");
        const endParts = prefs.nudge_quiet_hours_end.split(":");

        const startMinutes =
          parseInt(startParts[0]) * 60 + parseInt(startParts[1]);
        const endMinutes = parseInt(endParts[0]) * 60 + parseInt(endParts[1]);

        const inQuietHours =
          startMinutes < endMinutes
            ? currentTime >= startMinutes && currentTime < endMinutes
            : currentTime >= startMinutes || currentTime < endMinutes;

        if (inQuietHours) {
          console.log("[send-push] Currently in quiet hours, will retry later");
          await supabase
            .from("notification_events")
            .update({
              retry_count: 1,
              last_retry_at: new Date().toISOString(),
              processing_started_at: null,
            })
            .eq("id", notification_event_id);

          return new Response(
            JSON.stringify({ success: true, skipped: "Quiet hours" }),
            {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
      }
    }

    // Get active devices for this user (treat NULL as active to avoid legacy rows being skipped)
    const { data: devices, error: devicesError } = await supabase
      .from("devices")
      .select("id, push_token, platform, is_active")
      .eq("user_id", user_id)
      .or("is_active.is.true,is_active.is.null");

    if (devicesError) throw devicesError;
    if (!devices || devices.length === 0) {
      // Debug: check if user has devices but all inactive
      const { data: existingDevices } = await supabase
        .from("devices")
        .select("id, is_active, platform")
        .eq("user_id", user_id);

      const inactiveCount = existingDevices?.length
        ? existingDevices.filter((d: any) => d && d.is_active === false).length
        : 0;
      console.log(
        "[send-push] No active devices found for user:",
        user_id,
        "existing:",
        existingDevices?.length || 0,
        "inactive:",
        inactiveCount,
      );

      await supabase
        .from("notification_events")
        .update({
          is_sent: true,
          sent_at: new Date().toISOString(),
          processing_started_at: null,
          delivery_error: existingDevices?.length
            ? `No active devices (inactive: ${inactiveCount}/${existingDevices.length})`
            : "No active devices",
        })
        .eq("id", notification_event_id);

      return new Response(
        JSON.stringify({
          success: false,
          error: "No active devices",
          pocket_review_email_sent: pocketReviewEmailSent,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    console.log("[send-push] Sending to devices:", devices.length, {
      tokens: devices.map((d: any) =>
        d.push_token
          ? `${d.push_token.slice(0, 8)}...${d.push_token.slice(-6)}`
          : "null",
      ),
      platform: devices.map((d: any) => d.platform),
    });

    // Fetch household image (cover)
    let imageUrl: string | undefined = undefined;
    if (household_id) {
      try {
        const { data: hh } = await supabase
          .from("households")
          .select("cover_image_url")
          .eq("id", household_id)
          .maybeSingle();
        if (hh?.cover_image_url && /^https?:\/\//i.test(hh.cover_image_url)) {
          imageUrl = hh.cover_image_url as string;
        }
      } catch (_) {}
    }

    // Build notification message based on event type (with per-recipient split context)
    let recipientSplit: RecipientSplitContext | undefined = undefined;
    const capturedSplit = payload.recipient_split;
    const hasCapturedSplit = capturedSplit?.version === 1 &&
      capturedSplit.recipient_user_id === user_id &&
      typeof capturedSplit.has_split === "boolean" &&
      Number.isSafeInteger(capturedSplit.share_cents) &&
      capturedSplit.share_cents >= 0;
    if (event_type === "expense_added" && hasCapturedSplit) {
      if (capturedSplit.has_split) {
        recipientSplit = {
          isSplitForRecipient: capturedSplit.share_cents > 0,
          // A zero-share payer is financially involved. The activity message
          // describes the expense total rather than claiming they owe zero.
          shareCents: capturedSplit.share_cents > 0
            ? capturedSplit.share_cents
            : null,
          totalCents: capturedSplit.total_cents,
          currency: capturedSplit.currency,
        };
      }
    } else if (
      event_type === "expense_added" &&
      (payload.expense_id || payload?.expense_data?.expense_id)
    ) {
      const expId = (payload.expense_id ||
        payload?.expense_data?.expense_id) as string;
      recipientSplit = await getRecipientSplitContext(expId, user_id);
    }
    const hydratedPayload =
      event_type === "settlement_completed" || event_type === "split_settled"
        ? await enrichSettlementPayload(payload, household_id)
        : payload;
    const notificationMessage = buildNotificationMessage(
      event_type,
      hydratedPayload,
      recipientSplit,
      contact?.preferred_language,
      contact?.preferred_timezone,
    );

    if (event_type === "recurring_reminder") {
      // Resolved, stopped, unscheduled or no-longer-authorized occurrences are
      // not delivered; the database owns that decision.
      const { data: deliverable, error: deliverableError } = await supabase
        .rpc("is_recurring_reminder_deliverable_v1", {
          p_event_id: notification_event_id,
        });
      if (deliverableError) throw deliverableError;
      if (deliverable !== true) {
        await supabase
          .from("notification_events")
          .update({
            is_sent: true,
            sent_at: new Date().toISOString(),
            processing_started_at: null,
            delivery_error: "Recurring occurrence no longer deliverable",
          })
          .eq("id", notification_event_id);
        return new Response(
          JSON.stringify({
            success: true,
            skipped: "recurring_no_longer_deliverable",
          }),
          {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
    }

    if (isInviteReminder(event_type)) {
      const delivery = await getInviteReminderDelivery(
        supabase,
        payload.invite_id,
        contact?.preferred_timezone,
      );
      if (delivery !== "send") {
        const now = new Date().toISOString();
        await supabase
          .from("notification_events")
          .update({
            processing_started_at: null,
            ...(delivery === "closed"
              ? {
                  is_sent: true,
                  sent_at: now,
                  delivery_error: "Invitation no longer open",
                }
              : { retry_count: 1, last_retry_at: now }),
          })
          .eq("id", notification_event_id);
        return new Response(
          JSON.stringify({
            success: true,
            skipped:
              delivery === "closed" ? "invitation_closed" : "Quiet hours",
          }),
          {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
    }

    // Send push notification to all active devices using FCM V1 API
    let sentCount = 0;
    let failedCount = 0;
    let providerFailures = 0;

    for (const device of devices) {
      const send = () => sendFCMv1Notification(
        device.push_token,
        notificationMessage.title,
        notificationMessage.body,
        {
          event_type,
          household_id: household_id || "",
          notification_id: notification_event_id,
          ...notificationMessage.data,
        },
        accessToken,
        imageUrl,
        device.platform,
        user_id,
        () => {
          providerFailures++;
        },
      );

      const success = event_type === "file_import_status"
        ? await deliverFileImportPush(supabase, notification_event_id, device.id, send)
        : await send();

      if (success) {
        sentCount++;
      } else {
        failedCount++;
      }
    }

    const delivered = sentCount > 0 && (event_type !== "file_import_status" || failedCount === 0);
    // Update notification event status
    const { error: statusUpdateError } = await supabase
      .from("notification_events")
      .update({
        is_sent: delivered,
        sent_at: delivered ? new Date().toISOString() : null,
        processing_started_at: null,
        delivery_error:
          failedCount > 0
            ? `Sent to ${sentCount}/${devices.length} devices`
            : null,
      })
      .eq("id", notification_event_id);
    if (statusUpdateError) {
      // Delivered, but the event still looks claimed: the fallback worker may
      // deliver it again.
      await reportEdgeFunctionError({
        functionName: "households-send-push-notification",
        error: statusUpdateError,
        code: "NOTIFICATION_STATUS_UPDATE_FAILED",
        phase: "mark_event_delivered",
        userId: user_id,
        context: { eventId: notification_event_id, eventType: event_type },
      });
    }
    if (providerFailures > 0 && sentCount === 0) {
      // Nothing reached the user; the fallback worker retries the event.
      await reportEdgeFunctionError({
        functionName: "households-send-push-notification",
        error: new Error("FCM delivery failed"),
        severity: "warning",
        code: "FCM_DELIVERY_FAILED",
        phase: "send_push",
        retryable: true,
        recovery: "retrying",
        userId: user_id,
        context: {
          eventId: notification_event_id,
          eventType: event_type,
          providerFailures,
          deviceCount: devices.length,
        },
      });
    }

    console.log("[send-push] Result", {
      sent: sentCount,
      failed: failedCount,
      total: devices.length,
    });

    return new Response(
      JSON.stringify({
        success: true,
        sent_count: sentCount,
        failed_count: failedCount,
        total_devices: devices.length,
        pocket_review_email_sent: pocketReviewEmailSent,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("[send-push] Unexpected error:", error);
    await reportEdgeFunctionError({
      functionName: "households-send-push-notification",
      error,
      code: "NOTIFICATION_EVENT_FAILED",
      phase: "handler",
      retryable: true,
      userId: activeRecipientUserId,
      context: {
        step: "unhandled",
        eventId: activeNotificationEventId,
      },
    });

    // Try to mark notification with error
    try {
      if (activeNotificationEventId) {
        await supabase
          .from("notification_events")
          .update({
            retry_count: 1,
            last_retry_at: new Date().toISOString(),
            processing_started_at: null,
            delivery_error:
              error instanceof Error ? error.message : String(error),
          })
          .eq("id", activeNotificationEventId);
      }
    } catch (updateError) {
      console.error(
        "[send-push] Failed to update notification event:",
        updateError,
      );
    }

    return new Response(
      JSON.stringify({ error: "An unexpected error occurred" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));

/**
 * Build notification message based on event type
 * Format: Title = Sender Name, Body = Descriptive action message
 */
function buildNotificationMessage(
  eventType: string,
  payload: Record<string, any>,
  recipientSplit?: RecipientSplitContext,
  language = "en",
  timezone?: string | null,
): {
  title: string;
  body: string;
  data: Record<string, string>;
} {
  const { t } = createNotificationTranslator(language);
  const expenseData = (payload.expense_data || {}) as Record<string, any>;
  const actor = (expenseData.actor_name ||
    payload.actor_name ||
    t("Someone")) as string;
  const householdName = (payload.household_name || t("your household")) as string;
  const isRecurring =
    payload.is_recurring === true || expenseData.is_recurring === true;
  const recurringLabel = isRecurring ? t("recurring ") : "";

  switch (eventType) {
    case "file_import_status":
      return { ...fileImportMessage(payload, language), data: { deep_link: "moneko://import" } };
    case "expense_added": {
      const batchCount = Number(payload.batch_count ?? payload.count ?? 0);
      const recurringCount = Number(payload.recurring_count ?? 0);
      if (batchCount > 1) {
        const recurringSuffix =
          recurringCount > 0
            ? recurringCount === batchCount
              ? t(" (all recurring)")
              : t` (${recurringCount} recurring)`
            : "";
        return {
          title: actor,
          body: t`added ${batchCount} expenses${recurringSuffix} to ${householdName}`,
          data: {
            household_id: payload.household_id || "",
          },
        };
      }
      const note = (expenseData.note || "").toString().trim();
      const code = (recipientSplit?.currency || expenseData.currency) as
        | string
        | undefined;
      const cents = Number(
        recipientSplit?.shareCents ?? expenseData.amount_cents ?? 0,
      );
      const amount = formatMoney(cents, code);
      const isSplit = recipientSplit?.isSplitForRecipient === true;

      const body = isSplit
        ? t`split ${amount} ${recurringLabel}expense with you${
            note ? `: ${note}` : t` in ${householdName}`
          }`
        : t`added ${amount} ${recurringLabel}expense${
            note ? `: ${note}` : t` to ${householdName}`
          }`;

      return {
        title: actor,
        body,
        data: {
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "expense_edited": {
      const fields: string[] = (expenseData.updated_fields || []) as string[];
      const code = (expenseData.currency ||
        payload.currency ||
        expenseData.new_currency) as string | undefined;
      const symbol = getCurrencySymbol(code);

      let body = t`modified a ${recurringLabel}expense in ${householdName}`;

      // Show specific change for single field edits
      if (fields.length === 1) {
        if (fields.indexOf("amount_cents") !== -1) {
          const oldC = Number(expenseData.old_amount_cents ?? 0);
          const newC = Number(expenseData.new_amount_cents ?? 0);
          body = t`changed expense amount from ${symbol}${formatMoneyNumber(
            oldC,
            code,
          )} to ${symbol}${formatMoneyNumber(newC, code)}`;
        } else if (fields.indexOf("category") !== -1) {
          const rawCategory = String(expenseData.new_category ?? "");
          const newCat = localizeNotificationCategory(rawCategory, language) ??
            rawCategory;
          body = t`changed expense category to ${newCat}`;
        } else if (fields.indexOf("currency") !== -1) {
          const newCur = String(expenseData.new_currency ?? "");
          body = t`changed expense currency to ${newCur}`;
        } else if (fields.indexOf("date") !== -1) {
          const newDate = String(expenseData.new_date ?? "");
          body = t`changed expense date to ${newDate}`;
        } else if (fields.indexOf("raw_text") !== -1) {
          const newN = String(expenseData.new_note ?? "").trim();
          body = newN
            ? t`updated expense note: ${newN}`
            : t`removed expense note`;
        }
      }

      return {
        title: actor,
        body,
        data: {
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "expense_deleted": {
      const batchCount = Number(payload.batch_count ?? payload.count ?? 0);
      const recurringCount = Number(payload.recurring_count ?? 0);
      if (batchCount > 1) {
        const recurringSuffix =
          recurringCount > 0
            ? recurringCount === batchCount
              ? t(" (all recurring)")
              : t` (${recurringCount} recurring)`
            : "";
        return {
          title: actor,
          body: t`deleted ${batchCount} expenses${recurringSuffix} from ${householdName}`,
          data: {
            household_id: payload.household_id || "",
          },
        };
      }
      const code = expenseData.currency as string | undefined;
      const cents = Number(expenseData.amount_cents ?? 0);
      const amount = formatMoney(cents, code);
      const body = t`deleted ${amount} ${recurringLabel}expense from ${householdName}`;

      return {
        title: actor,
        body,
        data: {
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "budget_warn": {
      const budgetName = (payload.budget_name || t("Budget")) as string;
      const code = payload.currency as string | undefined;
      const symbol = getCurrencySymbol(code);
      const budgetCents = Number(payload.budget_cents ?? 0);
      const spentCents = Number(payload.spent_cents ?? 0);
      const percentage = Number(payload.percentage_used ?? 0).toFixed(0);

      return {
        title: t`${budgetName} Budget`,
        body: t`⚠️ ${percentage}% used - ${symbol}${formatMoneyNumber(
          spentCents,
          code,
        )} of ${symbol}${formatMoneyNumber(budgetCents, code)} spent in ${householdName}`,
        data: {
          budget_id: payload.budget_id || "",
          budget_name: payload.budget_name || "Budget",
          spent_cents: String(payload.spent_cents ?? 0),
          budget_cents: String(payload.budget_cents ?? 0),
          percentage_used: String(percentage),
        },
      };
    }

    case "budget_alert": {
      const budgetName = (payload.budget_name || t("Budget")) as string;
      const code = payload.currency as string | undefined;
      const symbol = getCurrencySymbol(code);
      const budgetCents = Number(payload.budget_cents ?? 0);
      const spentCents = Number(payload.spent_cents ?? 0);
      const percentage = Number(payload.percentage_used ?? 0).toFixed(0);
      const overAmount = formatMoneyNumber(spentCents - budgetCents, code);

      return {
        title: t`${budgetName} Budget`,
        body: t`🚨 Over budget! ${percentage}% used - ${symbol}${overAmount} over limit in ${householdName}`,
        data: {
          budget_id: payload.budget_id || "",
          budget_name: payload.budget_name || "Budget",
          spent_cents: String(payload.spent_cents ?? 0),
          budget_cents: String(payload.budget_cents ?? 0),
          percentage_used: String(percentage),
        },
      };
    }

    case "invite_accepted": {
      const memberName = (payload.member_name ||
        payload.member_email ||
        t("Someone")) as string;
      return {
        title: memberName,
        body: t`accepted your invitation and joined ${householdName}`,
        data: {
          invite_id: payload.invite_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "member_joined": {
      const memberName = (payload.member_name ||
        payload.member_email ||
        t("Someone")) as string;
      return {
        title: memberName,
        body: t`joined ${householdName}`,
        data: {
          member_id: payload.member_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "split_created": {
      const code = payload.currency as string | undefined;
      const cents = Number(payload.amount_cents ?? 0);
      const amount = formatMoney(cents, code);

      return {
        title: actor,
        body: t`created a ${amount} expense split for you in ${householdName}`,
        data: {
          split_group_id: payload.split_group_id || payload.split_id || "",
          split_id: payload.split_id || payload.split_group_id || "",
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "income_acknowledged": {
      const acknowledgerName = String(
        expenseData.acknowledger_name || payload.acknowledger_name || t("Someone"),
      );
      const code = expenseData.currency as string | undefined;
      const cents = Number(expenseData.amount_cents ?? 0);
      const amount = formatMoney(cents, code);
      const rawCategory = String(expenseData.category || t("income"));
      const category = localizeNotificationCategory(rawCategory, language) ?? rawCategory;
      return {
        title: acknowledgerName,
        body: t`acknowledged your ${amount} ${category} income`,
        data: {
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "income_added": {
      const batchCount = Number(payload.batch_count ?? payload.count ?? 0);
      const recurringCount = Number(payload.recurring_count ?? 0);
      if (batchCount > 1) {
        const recurringSuffix =
          recurringCount > 0
            ? recurringCount === batchCount
              ? t(" (all recurring)")
              : t` (${recurringCount} recurring)`
            : "";
        return {
          title: actor,
          body: t`added ${batchCount} income entries${recurringSuffix} to ${householdName}`,
          data: {
            household_id: payload.household_id || "",
          },
        };
      }

      const code = expenseData.currency as string | undefined;
      const cents = Number(expenseData.amount_cents ?? 0);
      const amount = formatMoney(cents, code);
      const source = String(expenseData.source ?? "").trim();
      const body = source
        ? t`added ${amount} ${recurringLabel}income from ${source} in ${householdName}`
        : t`added ${amount} ${recurringLabel}income in ${householdName}`;

      return {
        title: actor,
        body,
        data: {
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "income_edited": {
      const fields: string[] = (expenseData.updated_fields || []) as string[];
      const code = (expenseData.currency ||
        payload.currency ||
        expenseData.new_currency) as string | undefined;
      const symbol = getCurrencySymbol(code);

      let body = t`modified a ${recurringLabel}income entry in ${householdName}`;

      if (fields.length === 1) {
        if (fields.indexOf("amount_cents") !== -1) {
          const oldC = Number(expenseData.old_amount_cents ?? 0);
          const newC = Number(expenseData.new_amount_cents ?? 0);
          body = t`changed income amount from ${symbol}${formatMoneyNumber(
            oldC,
            code,
          )} to ${symbol}${formatMoneyNumber(newC, code)}`;
        } else if (fields.indexOf("category") !== -1) {
          const rawCategory = String(expenseData.new_category ?? "");
          const newCat = localizeNotificationCategory(rawCategory, language) ??
            rawCategory;
          body = t`changed income category to ${newCat}`;
        } else if (fields.indexOf("currency") !== -1) {
          const newCur = String(expenseData.new_currency ?? "");
          body = t`changed income currency to ${newCur}`;
        } else if (fields.indexOf("date") !== -1) {
          const newDate = String(expenseData.new_date ?? "");
          body = t`changed income date to ${newDate}`;
        } else if (fields.indexOf("raw_text") !== -1) {
          const newN = String(expenseData.new_note ?? "").trim();
          body = newN ? t`updated income note: ${newN}` : t`removed income note`;
        } else if (fields.indexOf("source") !== -1) {
          const newSource = String(expenseData.source ?? "").trim();
          body = newSource
            ? t`changed income source to ${newSource}`
            : t`removed income source`;
        }
      }

      return {
        title: actor,
        body,
        data: {
          expense_id: payload.expense_id || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "member_reminded": {
      const senderName = (payload.sender_name || t("A member")) as string;
      const customMessage = payload.message as string | undefined;

      const body =
        customMessage && customMessage.trim().length > 0
          ? customMessage
          : t`sent you a spending reminder for ${householdName}`;

      return {
        title: senderName,
        body,
        data: {
          sender_id: payload.sender_id || "",
          sender_name: payload.sender_name || "A member",
          message: customMessage || "",
          household_id: payload.household_id || "",
        },
      };
    }

    case "recurring_reminder": {
      return buildRecurringReminderNotification(
        payload,
        undefined,
        language,
        timezone,
      );
    }

    case "log_expense_reminder": {
      return buildLogExpenseReminderMessage(payload, language);
    }

    case "pockets_month_review": {
      const cycleLabel = String(payload.financial_cycle_label || t("this cycle"));
      return {
        title: t`Review your ${cycleLabel} plan`,
        body: t("Review and update your pockets whenever you are ready."),
        data: {
          type: "openPocketsPage",
          action: "openPocketsPage",
          cycle_start: String(payload.cycle_start || ""),
          deep_link: "moneko://pockets",
        },
      };
    }

    case "capture_plus_required":
    case "settlement_completed":
    case "split_settled":
      return buildSpecialNotificationMessage(eventType, payload, language);

    case "invite_reminder_inviter": {
      const inviteeName = (payload.invitee_name ||
        payload.invited_email ||
        t("Your invitee")) as string;
      const title = t("Pending Invitation");
      const body = t`${inviteeName} hasn't joined ${householdName} yet`;

      return {
        title,
        body,
        data: {
          invite_id: payload.invite_id || "",
          household_id: payload.household_id || "",
          deep_link: `moneko://household/${payload.household_id}/settings?tab=2`,
        },
      };
    }

    case "invite_reminder_invitee": {
      const inviterName = (payload.inviter_name || t("Someone")) as string;
      const reminderTier = Number(payload.reminder_tier ?? 1);

      let title: string;
      let body: string;

      if (reminderTier === 3) {
        // Tier 3: Expiring soon - urgency
        title = t("Invitation Expiring Soon");
        body = t`Your invitation to ${householdName} expires in 2 days`;
      } else if (reminderTier === 2) {
        // Tier 2: Follow-up reminder - stronger nudge
        title = t`${inviterName} is waiting`;
        body = t`Accept your invitation to ${householdName} on Moneko`;
      } else {
        // Tier 1: Gentle reminder
        title = t`Invitation from ${inviterName}`;
        body = t`Join ${householdName} on Moneko to track finances together`;
      }

      return {
        title,
        body,
        data: {
          invite_id: payload.invite_id || "",
          invite_token: payload.invite_token || "",
          household_id: payload.household_id || "",
          deep_link: `moneko://households/join?token=${encodeURIComponent(
            String(payload.invite_token || ""),
          )}`,
        },
      };
    }

    default:
      return {
        title: t("Moneko"),
        body: t`New activity in ${householdName}`,
        data: {},
      };
  }
}
