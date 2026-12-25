/**
 * Idempotency Utilities - Production Ready
 *
 * Handles idempotent operations for Stripe API calls and webhook processing
 * Prevents duplicate operations and race conditions
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

/**
 * Generate an idempotency key for Stripe API requests
 * Format: {operation}:{identifier}:{timestamp}
 */
export function generateIdempotencyKey(
  operation: string,
  identifier: string,
): string {
  const timestamp = Date.now();
  return `${operation}:${identifier}:${timestamp}`;
}

/**
 * Check if a webhook event has already been processed
 * Returns true if event was already processed, false otherwise
 */
export async function isWebhookEventProcessed(
  supabase: SupabaseClient,
  eventId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("webhook_events")
    .select("id")
    .eq("stripe_event_id", eventId)
    .maybeSingle();

  if (error) {
    console.error("Error checking webhook event:", error);
    // In case of error, assume not processed to avoid missing events
    return false;
  }

  return !!data;
}

/**
 * Mark a webhook event as processed
 * Stores the event ID and metadata for audit trail
 */
export async function markWebhookEventProcessed(
  supabase: SupabaseClient,
  eventId: string,
  eventType: string,
  eventData?: Record<string, any>,
): Promise<boolean> {
  const { error } = await supabase.from("webhook_events").insert({
    stripe_event_id: eventId,
    event_type: eventType,
    event_data: eventData || {},
    processed_at: new Date().toISOString(),
  });

  if (error) {
    // A concurrent delivery of the same event recorded it first: the event
    // is recorded, which is what the caller needs (not a failure to retry).
    if (error.code === "23505") {
      console.log(
        `Webhook event ${eventId} already processed (duplicate delivery)`,
      );
      return true;
    }

    console.error("Error marking webhook event as processed:", error);
    return false;
  }

  return true;
}
