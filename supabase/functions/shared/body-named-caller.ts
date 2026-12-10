import { separateAssistantActorClaim } from "./assistant-actor.ts";
import { authenticateUserOrInternalSecret } from "./auth.ts";

/**
 * Who may act on an endpoint that historically named its user in the body.
 *
 * - An assistant request proves nothing: it acts only as its conversation's
 *   guest, resolved by the caller, and a body user id is only a claim.
 * - The internal service may name the user it acts for.
 * - A signed-in user acts as themselves; a body user id must be theirs.
 */
export type BodyNamedCaller =
  | { ok: true; kind: "assistant"; userId: null; claimedUserId: string | null }
  | { ok: true; kind: "internal"; userId: string | null; claimedUserId: null }
  | { ok: true; kind: "user"; userId: string; claimedUserId: null }
  | { ok: false; status: number; error: string };

export async function resolveBodyNamedCaller(
  req: Request,
  supabase: Parameters<typeof authenticateUserOrInternalSecret>[1],
  params: { isAssistantRequest: boolean; bodyUserId: string | null },
): Promise<BodyNamedCaller> {
  if (params.isAssistantRequest) {
    const { claimedUserId } = separateAssistantActorClaim(
      true,
      params.bodyUserId,
    );
    return { ok: true, kind: "assistant", userId: null, claimedUserId };
  }

  const auth = await authenticateUserOrInternalSecret(req, supabase);
  if (!auth.success) {
    return {
      ok: false,
      status: auth.statusCode ?? 401,
      error: auth.error ?? "Unauthorized",
    };
  }
  if (auth.isInternalService) {
    return {
      ok: true,
      kind: "internal",
      userId: params.bodyUserId,
      claimedUserId: null,
    };
  }
  if (!auth.userId) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  if (
    params.bodyUserId &&
    params.bodyUserId.toLowerCase() !== auth.userId.toLowerCase()
  ) {
    return {
      ok: false,
      status: 403,
      error: "userId does not match the signed-in user",
    };
  }
  return { ok: true, kind: "user", userId: auth.userId, claimedUserId: null };
}

/** True when an assistant's claimed user id, if any, is its own guest. */
export function assistantClaimMatches(
  claimedUserId: string | null,
  guestUserId: string,
): boolean {
  return !claimedUserId ||
    claimedUserId.toLowerCase() === guestUserId.toLowerCase();
}
