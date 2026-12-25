import { getLocalTimeMinutes, isInQuietHours } from "./timezone.ts";

// deno-lint-ignore no-explicit-any
type Client = { from: (table: string) => any };

interface RemindedInvite {
  id: string;
  household_id: string;
  inviter_id: string;
  invited_email: string;
  created_at: string;
}

export interface InvitedAccount {
  id: string;
  email: string | null;
  unsubscribed_from_newsletter: boolean | null;
}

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

/** How accounts store an address; null when the text is not an address. */
export function normalizeAddress(value: string | null): string | null {
  const address = (value ?? "").trim().toLowerCase();
  return address.includes("@") ? address : null;
}

/**
 * The accounts with the invited address: one, or several that differ only in
 * upper and lower case. `invited_user_id` is empty until somebody accepts.
 */
export async function findInvitedAccounts(
  client: Client,
  invite: RemindedInvite,
): Promise<InvitedAccount[]> {
  const address = normalizeAddress(invite.invited_email)!;
  const { data, error } = await client
    .from("users")
    .select("id, email, unsubscribed_from_newsletter")
    // "_" and "%" match any letter here; the exact comparison is below.
    .ilike("email", address);
  if (error) {
    throw new Error(`Failed to look up the invited account: ${error.message}`);
  }
  return (data || []).filter(
    (user: InvitedAccount) => normalizeAddress(user.email) === address,
  );
}

/** Why nobody is reminded of this invite although it is due, or null. */
export async function findReasonForSilence(
  client: Client,
  invite: RemindedInvite,
  accounts: InvitedAccount[],
): Promise<string | null> {
  const [members, others, acceptances] = await Promise.all([
    client
      .from("household_members")
      .select("user_id, created_at")
      .eq("household_id", invite.household_id),
    client
      .from("invites")
      .select(
        "id, status, invited_email, invited_user_id, accepted_at, expires_at, created_at",
      )
      .eq("household_id", invite.household_id)
      .neq("id", invite.id),
    // The only trace of somebody who joined through a general link and left.
    client
      .from("notification_events")
      .select("payload")
      .eq("household_id", invite.household_id)
      .eq("event_type", "invite_accepted")
      .gt("created_at", invite.created_at),
  ]);
  const error = members.error ?? others.error ?? acceptances.error;
  if (error) {
    throw new Error(`Failed to check the Space of an invite: ${error.message}`);
  }

  const sentAt = Date.parse(invite.created_at);
  const address = normalizeAddress(invite.invited_email);
  const memberIds = new Set((members.data || []).map((m: any) => m.user_id));
  const accepted = (others.data || []).filter(
    (other: any) => other.status === "accepted",
  );
  const acceptedHere = accepted.filter(
    (other: any) => normalizeAddress(other.invited_email) === address,
  );

  // Many people join with an account under another address: whoever accepted
  // an invite to this address is the invited person too.
  if (
    accounts.some((account) => memberIds.has(account.id)) ||
    acceptedHere.some((other: any) => memberIds.has(other.invited_user_id))
  ) {
    return "The invited person is already in the Space";
  }
  if (
    acceptedHere.some((other: any) => Date.parse(other.accepted_at) > sentAt)
  ) {
    return "Another invite to this address was accepted since";
  }
  const isNewer = (other: any) => {
    const difference = Date.parse(other.created_at) - sentAt;
    return difference > 0 || (difference === 0 && other.id > invite.id);
  };
  if (
    (others.data || []).some(
      (other: any) =>
        other.status === "pending" &&
        normalizeAddress(other.invited_email) === address &&
        (!other.expires_at || Date.parse(other.expires_at) > Date.now()) &&
        isNewer(other),
    )
  ) {
    return "There is a newer open invite to this address";
  }

  // Joined since through a link that names nobody: it may have been them. The
  // inviter's own membership says nothing, whenever it began.
  const named = accepted.filter(
    (other: any) => normalizeAddress(other.invited_email) !== null,
  );
  const isNamed = (member: any) =>
    named.some(
      (other: any) =>
        other.invited_user_id === member.user_id &&
        Date.parse(other.accepted_at) >= Date.parse(member.created_at),
    );
  if (
    (members.data || []).some(
      (member: any) =>
        member.user_id !== invite.inviter_id &&
        Date.parse(member.created_at) > sentAt &&
        !isNamed(member),
    ) ||
    (acceptances.data || []).some(
      (event: any) =>
        !named.some((other: any) => other.id === event.payload?.invite_id),
    )
  ) {
    return "Somebody joined through a general link since";
  }
  return null;
}

/**
 * A stored reminder can reach the phone up to a day later. By then nobody may
 * need it any more ("closed"), or it may be night ("night").
 */
export async function getInviteReminderDelivery(
  client: Client,
  inviteId: string,
  recipientTimeZone: string | null | undefined,
): Promise<"send" | "closed" | "night"> {
  const { data: invite, error } = await client
    .from("invites")
    .select(
      "id, household_id, inviter_id, invited_email, status, expires_at, created_at",
    )
    .eq("id", inviteId)
    .maybeSingle();
  if (error) throw new Error("The invitation of a reminder cannot be read");
  if (
    invite?.status !== "pending" ||
    (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) ||
    (await findReasonForSilence(
      client,
      invite,
      await findInvitedAccounts(client, invite),
    )) !== null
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
