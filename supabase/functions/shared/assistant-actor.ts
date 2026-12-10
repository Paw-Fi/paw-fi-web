/**
 * An assistant request carries no proof of who is calling. Its actor must be
 * resolved from the conversation, so a user id sent in the body is never the
 * actor: it is only a claim that the caller must check against the account
 * resolved for that conversation.
 */
export function separateAssistantActorClaim(
  isAssistantRequest: boolean,
  bodyUserId: string | null,
): { actorUserId: string | null; claimedUserId: string | null } {
  return isAssistantRequest
    ? { actorUserId: null, claimedUserId: bodyUserId }
    : { actorUserId: bodyUserId, claimedUserId: null };
}
