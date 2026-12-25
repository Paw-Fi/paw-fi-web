import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authenticateInternalSecret } from "../shared/auth.ts";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import {
  inviteReminderInviteeTemplate,
  inviteReminderInviterTemplate,
} from "../shared/email-templates.ts";
import { sendEmail } from "../shared/email-service.ts";
import { isInviteReminderHour } from "../shared/invite-reminders.ts";
import { resolveUserDisplayName } from "../shared/user-display-name.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = supabaseSecretKey()!;
const appUrl = Deno.env.get("APP_URL") || "https://moneko.io";

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

interface ProcessInviteRemindersRequest {
  source?: string; // 'cron' or 'manual'
  max_batch_size?: number; // Maximum invites to remind about in one run
}

interface ProcessingResult {
  success: boolean;
  processed: number;
  skipped: number;
  errors: Array<{
    invite_id: string;
    error: string;
  }>;
  notifications_created: {
    inviter: number;
    invitee: number;
  };
  execution_time_ms: number;
}

interface EligibleInvite {
  id: string;
  token: string;
  household_id: string;
  household_name: string;
  inviter_id: string;
  inviter_name: string;
  inviter_email: string | null;
  invited_email: string;
  expires_at: string | null;
  created_at: string;
  reminder_count: number;
  reminder_tier: 1 | 2 | 3;
  personal_message: string | null;
}

interface UserProfile {
  id: string;
  email: string | null;
  full_name: string | null;
  unsubscribed_from_newsletter: boolean | null;
}

type InvitedAccount = Pick<
  UserProfile,
  "id" | "email" | "unsubscribed_from_newsletter"
>;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Determines the reminder tier for an invite based on its age and reminder count
 * Tier 1: 3 days old, no reminders yet
 * Tier 2: 7 days old, only 1 reminder sent
 * Tier 3: Expiring soon (2 days before expiration)
 */
function determineReminderTier(
  invite: Pick<EligibleInvite, "created_at" | "expires_at" | "reminder_count">,
): 1 | 2 | 3 | null {
  const now = new Date();
  const createdAt = new Date(invite.created_at);
  const daysSinceCreated =
    (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24);

  // Tier 3: Expiring soon (2 days before expiration)
  if (invite.expires_at) {
    const expiresAt = new Date(invite.expires_at);
    const daysUntilExpiry =
      (expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24);

    if (daysUntilExpiry > 0 && daysUntilExpiry <= 2) {
      return 3;
    }
  }

  // Tier 2: 7 days old, only 1 reminder sent
  if (daysSinceCreated >= 7 && invite.reminder_count === 1) {
    return 2;
  }

  // Tier 1: 3 days old, no reminders yet
  if (daysSinceCreated >= 3 && invite.reminder_count === 0) {
    return 1;
  }

  return null;
}

/**
 * Checks if enough time has passed since the last reminder (minimum 72 hours)
 */
function canSendReminder(lastReminderSentAt: string | null): boolean {
  if (!lastReminderSentAt) {
    return true; // No reminder sent yet
  }

  const now = new Date();
  const lastSent = new Date(lastReminderSentAt);
  const hoursSinceLastReminder =
    (now.getTime() - lastSent.getTime()) / (1000 * 60 * 60);

  return hoursSinceLastReminder >= 72;
}

/** How accounts store an address; null when the text is not an address. */
function normalizeAddress(value: string | null): string | null {
  const address = (value ?? "").trim().toLowerCase();
  return address.includes("@") ? address : null;
}

/**
 * Queries the database for invites that are due for a reminder, oldest first.
 * Without a limit: an invite nobody may be reminded of must not keep the
 * others from their turn.
 */
async function getEligibleInvites(): Promise<EligibleInvite[]> {
  const now = Date.now();
  const { data: openInvites, error } = await supabase
    .from("invites")
    .select(
      `
      id,
      token,
      household_id,
      inviter_id,
      invited_email,
      expires_at,
      created_at,
      reminder_count,
      last_reminder_sent_at,
      personal_message,
       households!inner(name, is_portfolio)
    `,
    )
    .eq("status", "pending")
    .eq("is_reusable", false)
    .not("invited_email", "is", null)
    .lt("reminder_count", 3)
    // Never in the first 24 hours, and never once it is older than 30 days.
    .lte("created_at", new Date(now - DAY_MS).toISOString())
    .gte("created_at", new Date(now - 30 * DAY_MS).toISOString())
    .or(`expires_at.is.null,expires_at.gt.${new Date(now).toISOString()}`)
    .order("created_at");

  if (error) {
    console.error("Error fetching eligible invites:", error);
    throw new Error(`Failed to fetch eligible invites: ${error.message}`);
  }

  const data = (openInvites || [])
    .map((invite: any) => ({
      ...invite,
      reminder_tier: determineReminderTier(invite),
    }))
    .filter(
      (invite: any) =>
        invite.reminder_tier !== null &&
        canSendReminder(invite.last_reminder_sent_at) &&
        normalizeAddress(invite.invited_email) !== null &&
        !invite.households?.is_portfolio,
    );

  // An invite is refused once its creator is no longer a Space owner or admin
  // (households_accept_invite_v1), so nobody is reminded to use it.
  const { data: creators, error: creatorsError } = data.length
    ? await supabase
        .from("household_members")
        .select("household_id, user_id")
        .in("household_id", [...new Set(data.map((i: any) => i.household_id))])
        .in("user_id", [...new Set(data.map((i: any) => i.inviter_id))])
        .in("role", ["owner", "admin"])
    : { data: [], error: null };

  if (creatorsError) {
    console.error("Error fetching invite creators:", creatorsError);
    throw new Error(`Failed to fetch invite creators: ${creatorsError.message}`);
  }

  const mayInvite = new Set(
    (creators || []).map((m: any) => `${m.household_id}:${m.user_id}`),
  );
  const usableInvites = data.filter((invite: any) =>
    mayInvite.has(`${invite.household_id}:${invite.inviter_id}`),
  );

  const userIds = [
    ...new Set(usableInvites.map((invite: any) => invite.inviter_id)),
  ];
  const { data: profiles, error: profilesError } =
    userIds.length > 0
      ? await supabase
          .from("users")
          .select("id, email, full_name, unsubscribed_from_newsletter")
          .in("id", userIds)
      : { data: [], error: null };

  if (profilesError) {
    console.error("Error fetching invite reminder profiles:", profilesError);
    throw new Error(`Failed to fetch user profiles: ${profilesError.message}`);
  }

  const profilesById = new Map<string, UserProfile>(
    (profiles || []).map(
      (profile: UserProfile) => [profile.id, profile] as const,
    ),
  );

  // Transform the data to a cleaner structure
  return usableInvites.map((invite: any) => {
    const inviter = profilesById.get(invite.inviter_id);
    return {
      id: invite.id,
      token: invite.token,
      household_id: invite.household_id,
      household_name: invite.households?.name || "Unknown Household",
      inviter_id: invite.inviter_id,
      inviter_name: resolveUserDisplayName(
        inviter?.full_name,
        inviter?.email,
        "Someone",
      ),
      inviter_email: inviter?.unsubscribed_from_newsletter
        ? null
        : inviter?.email || null,
      invited_email: invite.invited_email.trim(),
      expires_at: invite.expires_at,
      created_at: invite.created_at,
      reminder_count: invite.reminder_count,
      reminder_tier: invite.reminder_tier,
      personal_message: invite.personal_message,
    };
  });
}

/**
 * The accounts with the invited address: one, or several that differ only in
 * upper and lower case. `invited_user_id` is empty until somebody accepts.
 */
async function findInvitedAccounts(
  invite: EligibleInvite,
): Promise<InvitedAccount[]> {
  const address = normalizeAddress(invite.invited_email)!;
  const { data, error } = await supabase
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

/** Whether it is a decent hour for the inviter and the invited person. */
async function isDecentHour(
  invite: EligibleInvite,
  accounts: InvitedAccount[],
): Promise<boolean> {
  const { data, error } = await supabase
    .from("user_contacts")
    .select("preferred_timezone")
    .in("user_id", [invite.inviter_id, ...accounts.map(({ id }) => id)]);
  if (error) {
    throw new Error(`Failed to read the time zones: ${error.message}`);
  }
  return isInviteReminderHour(
    (data || []).map((contact: any) => contact.preferred_timezone),
  );
}

/** Why nobody is reminded of this invite although it is due, or null. */
async function findReasonForSilence(
  invite: EligibleInvite,
  accounts: InvitedAccount[],
): Promise<string | null> {
  const [members, others, acceptances] = await Promise.all([
    supabase
      .from("household_members")
      .select("user_id, created_at")
      .eq("household_id", invite.household_id),
    supabase
      .from("invites")
      .select(
        "id, status, invited_email, invited_user_id, accepted_at, expires_at, created_at",
      )
      .eq("household_id", invite.household_id)
      .neq("id", invite.id),
    // The only trace of somebody who joined through a general link and left.
    supabase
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
  if (acceptedHere.some((other: any) => Date.parse(other.accepted_at) > sentAt)) {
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

  // Joined since through a link that names nobody: it may have been them.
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
        Date.parse(member.created_at) > sentAt && !isNamed(member),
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
 * Counts the reminder before anything is sent. This succeeds only while the
 * invite is open and nobody else has counted: after an acceptance, a
 * revocation or a second run in between, nothing is sent.
 */
async function claimReminder(invite: EligibleInvite): Promise<boolean> {
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("invites")
    .update({
      reminder_count: invite.reminder_count + 1,
      last_reminder_sent_at: now,
    })
    .eq("id", invite.id)
    .eq("status", "pending")
    .eq("reminder_count", invite.reminder_count)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .select("id")
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to count an invite reminder: ${error.message}`);
  }
  return data !== null;
}

/**
 * Stores the pushes and sends the emails of one reminder that is counted
 * already: whatever fails here is reported and never repeated.
 */
async function createReminderNotifications(
  invite: EligibleInvite,
  accounts: InvitedAccount[],
): Promise<void> {
  // Keep push payloads language-neutral; delivery resolves each recipient’s
  // current preferred_language when rendering the queued notification.
  // The inviter reads only what they typed themselves, not whether the address
  // belongs to an account or whose it is.
  const createdAt = new Date().toISOString();
  const payload = {
    invite_id: invite.id,
    household_id: invite.household_id,
    household_name: invite.household_name,
    inviter_id: invite.inviter_id,
    inviter_name: invite.inviter_name,
    invited_email: invite.invited_email,
    expires_at: invite.expires_at,
    reminder_tier: invite.reminder_tier,
  };
  const { error: pushError } = await supabase
    .from("notification_events")
    .insert([
      {
        household_id: invite.household_id,
        user_id: invite.inviter_id,
        event_type: "invite_reminder_inviter",
        payload: {
          ...payload,
          deep_link: `moneko://household/${invite.household_id}/settings?tab=2`,
        },
        created_at: createdAt,
      },
      ...accounts.map((account) => ({
        // Not a row of the Space: it holds the invite's token, and the invited
        // person is no member yet.
        household_id: null,
        user_id: account.id,
        event_type: "invite_reminder_invitee",
        payload: {
          ...payload,
          invite_token: invite.token,
          personal_message: invite.personal_message,
          deep_link: `moneko://households/join?token=${encodeURIComponent(
            invite.token,
          )}`,
        },
        created_at: createdAt,
      })),
    ]);

  const inviteUrl = `${appUrl}/invites/${invite.token}`;
  const daysSinceInvite = Math.max(
    1,
    Math.floor((Date.now() - Date.parse(invite.created_at)) / DAY_MS),
  );
  const emails = [];
  // With an account at every reminder, without one only at the first.
  if (
    accounts.length > 0
      ? !accounts.some((account) => account.unsubscribed_from_newsletter)
      : invite.reminder_count === 0
  ) {
    emails.push({
      to: invite.invited_email,
      recipientUserId: accounts[0]?.id,
      ...inviteReminderInviteeTemplate({
        inviterName: invite.inviter_name,
        householdName: invite.household_name,
        inviteUrl,
        personalMessage: invite.personal_message || undefined,
        daysSinceInvite,
        daysUntilExpiry: invite.expires_at
          ? Math.ceil((Date.parse(invite.expires_at) - Date.now()) / DAY_MS)
          : undefined,
        reminderTier: invite.reminder_tier,
      }),
    });
  }
  if (invite.inviter_email) {
    emails.push({
      to: invite.inviter_email,
      recipientUserId: invite.inviter_id,
      ...inviteReminderInviterTemplate({
        inviterName: invite.inviter_name,
        inviteeName: invite.invited_email,
        householdName: invite.household_name,
        inviteUrl,
        daysSinceInvite,
        reminderTier: invite.reminder_tier,
      }),
    });
  }
  for (const email of emails) {
    // sendEmail has reported a lost email. It is not tried again at the next
    // run: a mistyped address would fail every hour.
    const { success } = await sendEmail(email);
    if (!success) {
      console.error("An invite reminder email was not sent", {
        inviteId: invite.id,
      });
    }
  }

  if (pushError) {
    throw new Error(`Failed to create notifications: ${pushError.message}`);
  }
}

/**
 * Processes a single invite and creates reminder notifications
 */
async function processInvite(invite: EligibleInvite): Promise<{
  success: boolean;
  error?: string;
  failure?: unknown;
  inviterNotified: boolean;
  inviteeNotified: boolean;
}> {
  try {
    const accounts = await findInvitedAccounts(invite);
    const reasonForSilence = !(await isDecentHour(invite, accounts))
      ? "Outside 8:00 to 22:00 for the inviter or the invited person"
      : (await findReasonForSilence(invite, accounts)) ??
        ((await claimReminder(invite))
          ? null
          : "The invite was closed or reminded about in the meantime");
    if (reasonForSilence !== null) {
      return {
        success: false,
        error: reasonForSilence,
        inviterNotified: false,
        inviteeNotified: false,
      };
    }

    await createReminderNotifications(invite, accounts);

    console.log(
      `Successfully processed invite ${invite.id} (Tier ${invite.reminder_tier})`,
    );

    return {
      success: true,
      inviterNotified: true,
      inviteeNotified: accounts.length > 0,
    };
  } catch (error) {
    console.error(`Error processing invite ${invite.id}:`, error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
      failure: error ?? new Error("Unknown error"),
      inviterNotified: false,
      inviteeNotified: false,
    };
  }
}

/**
 * Main handler function
 */
serve(withEdgeErrorReporting("households-process-invite-reminders", async (req: Request) => {
  const startTime = Date.now();
  const origin = req.headers.get("origin") || "";
  const corsHeaders = getCorsHeaders(origin);

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Only allow POST requests
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Only the scheduled job may run this. It sends the internal key; the
    // function is deployed without the gateway's JWT check, so this is the
    // whole caller check.
    const internalAuth = await authenticateInternalSecret(req);
    if (!internalAuth.success) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Parse request body
    const body: ProcessInviteRemindersRequest = await req.json();
    const maxBatchSize = body.max_batch_size || 100;
    const source = body.source || "manual";

    console.log(
      `Starting invitation reminder processing (source: ${source}, max batch: ${maxBatchSize})`,
    );

    // Fetch eligible invites
    const eligibleInvites = await getEligibleInvites();
    console.log(`Found ${eligibleInvites.length} potentially eligible invites`);

    // Process each invite
    const result: ProcessingResult = {
      success: true,
      processed: 0,
      skipped: 0,
      errors: [],
      notifications_created: {
        inviter: 0,
        invitee: 0,
      },
      execution_time_ms: 0,
    };
    let failedInvites = 0;
    let firstFailure: unknown = null;
    let firstFailedInviteId: string | null = null;

    for (const invite of eligibleInvites) {
      if (result.processed >= maxBatchSize) break;
      const processResult = await processInvite(invite);

      if (processResult.success) {
        result.processed++;
        if (processResult.inviterNotified) {
          result.notifications_created.inviter++;
        }
        if (processResult.inviteeNotified) {
          result.notifications_created.invitee++;
        }
      } else {
        result.skipped++;
        if (processResult.failure) {
          failedInvites++;
          if (firstFailedInviteId === null) {
            firstFailure = processResult.failure;
            firstFailedInviteId = invite.id;
          }
        }
        if (processResult.error) {
          result.errors.push({
            invite_id: invite.id,
            error: processResult.error,
          });
        }
      }
    }

    result.execution_time_ms = Date.now() - startTime;

    // One report per run: the cron caller ignores the response body.
    if (failedInvites > 0) {
      await reportEdgeFunctionError({
        functionName: "households-process-invite-reminders",
        error: firstFailure,
        code: "INVITE_REMINDER_FAILED",
        phase: "process_invite",
        retryable: true,
        context: {
          source,
          failedInvites,
          eligibleInvites: eligibleInvites.length,
          firstFailedInviteId,
        },
      });
    }

    console.log(
      `Processing complete: ${result.processed} processed, ${result.skipped} skipped, ${result.errors.length} errors`,
    );
    console.log(
      `Notifications created: ${result.notifications_created.inviter} inviter, ${result.notifications_created.invitee} invitee`,
    );

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Fatal error in invitation reminder processing:", error);
    await reportEdgeFunctionError({
      functionName: "households-process-invite-reminders",
      error,
      code: "INVITE_REMINDER_RUN_FAILED",
      phase: "run",
      retryable: true,
    });

    return new Response(
      JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
        execution_time_ms: Date.now() - startTime,
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));
