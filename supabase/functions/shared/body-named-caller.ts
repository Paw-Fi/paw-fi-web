import { authenticateUserOrInternalSecret } from "./auth.ts";

/**
 * Who may act on an endpoint that historically named its user in the body.
 *
 * - The internal service may name the user it acts for.
 * - A signed-in user acts as themselves; a body user id must be theirs.
 */
export type BodyNamedCaller =
  | { ok: true; kind: "internal"; userId: string | null }
  | { ok: true; kind: "user"; userId: string }
  | { ok: false; status: number; error: string };

export async function resolveBodyNamedCaller(
  req: Request,
  supabase: Parameters<typeof authenticateUserOrInternalSecret>[1],
  params: { bodyUserId: string | null },
): Promise<BodyNamedCaller> {
  const auth = await authenticateUserOrInternalSecret(req, supabase);
  if (!auth.success) {
    return {
      ok: false,
      status: auth.statusCode ?? 401,
      error: auth.error ?? "Unauthorized",
    };
  }
  if (auth.isInternalService) {
    return { ok: true, kind: "internal", userId: params.bodyUserId };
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
  return { ok: true, kind: "user", userId: auth.userId };
}
