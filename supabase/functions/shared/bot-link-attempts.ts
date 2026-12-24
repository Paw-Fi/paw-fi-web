// A signed-in user gets only a few wrong bot verification codes per time
// window. The database keeps the count (begin_bot_link_attempt_v1), so it
// survives restarts and holds for parallel requests. Every check of a code
// takes a try first; a right code gives it back, a wrong code keeps it.

import { reportEdgeFunctionError } from "./edge-error-alert.ts";

export type BotLinkAttempt =
  | { allowed: true; attemptId: string }
  | { allowed: false; retryAfterSeconds: number };

/** Takes one of the user's tries. Throws when the tries cannot be counted. */
export async function beginBotLinkAttempt(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
): Promise<BotLinkAttempt> {
  const { data, error } = await supabase.rpc("begin_bot_link_attempt_v1", {
    p_user_id: userId,
  });
  if (error) throw error;
  const attemptId = data?.attempt_id;
  if (typeof attemptId === "string" && attemptId) {
    return { allowed: true, attemptId };
  }
  return {
    allowed: false,
    retryAfterSeconds: Number(data?.retry_after_seconds) || 0,
  };
}

/**
 * Gives a try back: the code was right, or the failure was not the user's.
 * If this fails the try stays counted, which only makes the limit stricter.
 */
export async function returnBotLinkAttempt(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  attemptId: string,
  functionName: string,
): Promise<void> {
  const { error } = await supabase
    .from("bot_link_attempts")
    .delete()
    .eq("id", attemptId);
  if (error) {
    await reportEdgeFunctionError({
      functionName,
      error,
      phase: "bot_link_attempt_return",
    });
  }
}

/** The answer for a user who used up the tries. */
export function tooManyBotLinkAttemptsResponse(
  retryAfterSeconds: number,
  cors: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({
      error: "Too many attempts. Try again shortly.",
      code: "TOO_MANY_ATTEMPTS",
      retryAfterSeconds,
    }),
    {
      status: 429,
      headers: {
        ...cors,
        "Content-Type": "application/json",
        "Retry-After": String(retryAfterSeconds),
      },
    },
  );
}
