import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

/** The user has turned AI off. The apps know this code, too. */
export const AI_PROCESSING_OFF = "AI_PROCESSING_OFF";

/**
 * Whether the user lets Moneko send their data to AI: null while they have
 * never been asked. Every function that calls AI reads it before it sends
 * anything. False stops it. What the user did not start themselves, like
 * sorting their bank payments, needs true.
 *
 * It throws when the choice cannot be read: without it nothing is sent.
 */
export async function readAiProcessingChoice(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
): Promise<boolean | null> {
  const { data, error } = await supabase
    .from("ai_processing_choices")
    .select("is_allowed")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data?.is_allowed ?? null;
}

export function aiProcessingOffBody() {
  return {
    success: false,
    code: AI_PROCESSING_OFF,
    error: "AI processing is turned off for this account.",
  };
}
