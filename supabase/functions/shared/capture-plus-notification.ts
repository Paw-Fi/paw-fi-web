import { PRICING_URL } from "./plus-entitlement.ts";
import { normalizeWalletCaptureSource } from "./wallet-capture.ts";

export const CAPTURE_PLUS_REQUIRED_EVENT = "capture_plus_required";

/**
 * Says why a captured payment was not added. The phone goes on sending every
 * payment, so this is said once a week at most.
 */
export async function queueCapturePlusRequiredNotification(params: {
  supabase: any;
  userId: string;
  captureSource?: string | null;
}): Promise<void> {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const { data: recent, error: recentError } = await params.supabase
    .from("notification_events")
    .select("id")
    .eq("user_id", params.userId)
    .eq("event_type", CAPTURE_PLUS_REQUIRED_EVENT)
    .gte("created_at", weekAgo.toISOString())
    .limit(1);
  if (recentError) throw recentError;
  if (recent?.length) return;

  const captureSource =
    normalizeWalletCaptureSource(params.captureSource) ?? "unknown";
  const { error } = await params.supabase.from("notification_events").insert({
    user_id: params.userId,
    household_id: null,
    event_type: CAPTURE_PLUS_REQUIRED_EVENT,
    payload: {
      capture_source: captureSource,
      pricing_url: PRICING_URL,
    },
  });
  if (error) throw error;
}
