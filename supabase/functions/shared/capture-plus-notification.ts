import { PRICING_URL } from "./plus-entitlement.ts";
import { normalizeWalletCaptureSource } from "./wallet-capture.ts";

export const CAPTURE_PLUS_REQUIRED_EVENT = "capture_plus_required";
export const CAPTURE_AI_OFF_EVENT = "capture_ai_off";

/**
 * Says why captured payments are not added. The phone goes on sending every
 * payment, so each reason is given once a week at most.
 */
async function queueOnceAWeek(
  supabase: any,
  userId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const { data: recent, error: recentError } = await supabase
    .from("notification_events")
    .select("id")
    .eq("user_id", userId)
    .eq("event_type", eventType)
    .gte("created_at", weekAgo.toISOString())
    .limit(1);
  if (recentError) throw recentError;
  if (recent?.length) return;

  const { error } = await supabase.from("notification_events").insert({
    user_id: userId,
    household_id: null,
    event_type: eventType,
    payload,
  });
  if (error) throw error;
}

export function queueCapturePlusRequiredNotification(params: {
  supabase: any;
  userId: string;
  captureSource?: string | null;
}): Promise<void> {
  return queueOnceAWeek(
    params.supabase,
    params.userId,
    CAPTURE_PLUS_REQUIRED_EVENT,
    {
      capture_source:
        normalizeWalletCaptureSource(params.captureSource) ?? "unknown",
      pricing_url: PRICING_URL,
    },
  );
}

/** AI reads the notifications, and the user has turned it off. */
export function queueCaptureAiOffNotification(params: {
  supabase: any;
  userId: string;
}): Promise<void> {
  return queueOnceAWeek(params.supabase, params.userId, CAPTURE_AI_OFF_EVENT, {});
}
