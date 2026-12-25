import { getLocalTimeMinutes, isInQuietHours } from "./timezone.ts";

/**
 * Invite reminders leave only between 8:00 and 22:00 for everybody in `zones`.
 * Somebody whose time zone is not known counts as being where the others are.
 */
export function isInviteReminderHour(
  zones: Array<string | null | undefined>,
  now = new Date(),
): boolean {
  const known = zones.filter((zone) => zone?.trim());
  return (known.length > 0 ? known : ["UTC"]).every(
    (zone) => !isInQuietHours(getLocalTimeMinutes(zone, now), 22, 8),
  );
}

export function isInviteReminder(eventType: string): boolean {
  return (
    eventType === "invite_reminder_inviter" ||
    eventType === "invite_reminder_invitee"
  );
}

/**
 * A stored reminder can reach the phone up to a day later. By then the
 * invitation may be closed ("closed"), or it may be night ("night").
 */
export async function getInviteReminderDelivery(
  // deno-lint-ignore no-explicit-any
  client: { from: (table: string) => any },
  inviteId: string,
  recipientTimeZone: string | null | undefined,
): Promise<"send" | "closed" | "night"> {
  const { data: invite, error } = await client
    .from("invites")
    .select("status, expires_at, inviter_id")
    .eq("id", inviteId)
    .maybeSingle();
  if (error) throw new Error("The invitation of a reminder cannot be read");
  if (
    invite?.status !== "pending" ||
    (invite.expires_at && Date.parse(invite.expires_at) <= Date.now())
  ) {
    return "closed";
  }

  let timeZone = recipientTimeZone;
  if (!timeZone) {
    // Somebody whose zone is not known counts as being where the inviter is.
    const { data: inviter } = await client
      .from("user_contacts")
      .select("preferred_timezone")
      .eq("user_id", invite.inviter_id)
      .limit(1)
      .maybeSingle();
    timeZone = inviter?.preferred_timezone;
  }
  return !timeZone || isInviteReminderHour([timeZone]) ? "send" : "night";
}
